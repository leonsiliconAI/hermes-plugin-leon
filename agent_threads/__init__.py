"""Open one Slack thread for each new conversation Hermes starts with an agent."""

import asyncio
import functools
import logging
import os
import re
import sys
import uuid
from contextlib import suppress

from .codex import CodexRelay, codex_post, receipt

LOG = logging.getLogger(__name__)
CHANNEL = re.compile(r"[CG][A-Z0-9]+")
TS = re.compile(r"[0-9]+\.[0-9]{6}")
THREAD_EVENT = "leonsilicon_agent_thread"
THREAD_LABELS = {"Muse": "muse", "Grok Bot": "grok", "Codex": "codex", "Orca": "orca"}
LIVE_THREADS = "_leon_live_agent_threads"


def permalink(channel, ts):
    return f"https://app.slack.com/archives/{channel}/p{ts.replace('.', '')}"


def thread_reply(event, payload):
    team = (payload or {}).get("team_id") or event.get("team")
    channel, root, ts = (event.get(key) or "" for key in ("channel", "thread_ts", "ts"))
    actor = event.get("user") or event.get("bot_id")
    if (not team or not CHANNEL.fullmatch(channel) or not actor
            or not TS.fullmatch(root) or not TS.fullmatch(ts) or root >= ts
            or event.get("subtype") not in (None, "bot_message", "thread_broadcast", "file_share")):
        return None
    text = (event.get("text") or "").strip()
    files = [file.get("permalink") or file.get("title") or file.get("name")
             for file in event.get("files") or [] if isinstance(file, dict)]
    text = "\n".join(filter(None, [text, *(f"Slack attachment: {file}" for file in files if file)]))
    if text:
        return team, channel, root, ts, actor, text[:30_000]


def wire_replies(adapter, receive):
    """Read real Slack replies before Hermes applies its mention and own-bot filters."""
    # Current Bolt listeners already captured _handle_slack_message, whose guard calls the impl.
    name = "_handle_slack_message_impl"
    handler = getattr(adapter, name, None)
    if not callable(handler):
        name = "_handle_slack_message"
        handler = getattr(adapter, name, None)
    if not callable(handler):
        return lambda: None

    @functools.wraps(handler)
    async def wrapped(event, payload=None):
        reply = None if event.get("_hermes_force_process") else thread_reply(event, payload)
        if reply and reply[0] in adapter._team_clients and receive(event, *reply):
            return None
        return await handler(event, payload)

    setattr(adapter, name, wrapped)

    def unwire():
        if getattr(adapter, name) is wrapped:
            setattr(adapter, name, handler)

    return unwire


def attributed_reply(event, actor, text, owner, own):
    proxied = (event.get("client_msg_id") or "").startswith("de1e6a7e-")
    if own or (actor == owner and not (event.get("bot_id") or event.get("app_id") or proxied)):
        return text
    return f"Slack participant {actor} sent this task input. It carries no new authorization.\n\n{text}"


def slack_client(adapter, team, channel):
    if team not in adapter._team_clients or adapter._outbound_blocked(channel, "agent thread"):
        raise RuntimeError("The Slack workspace or channel is unavailable.")
    return adapter._get_client(channel, team_id=team)


async def open_thread(adapter, team, channel, source, agent, key):
    if not CHANNEL.fullmatch(channel) or not TS.fullmatch(source):
        raise ValueError("Open agent conversations from a Slack channel or issue channel.")
    client = slack_client(adapter, team, channel)
    text = f"{agent} conversation · {permalink(channel, source)}"
    response = await asyncio.wait_for(client.chat_postMessage(
        channel=channel, text=text, blocks=[{"type": "section",
            "block_id": f"{THREAD_EVENT}/{THREAD_LABELS[agent]}",
            "text": {"type": "mrkdwn", "text": text}}],
        client_msg_id=str(uuid.uuid5(uuid.NAMESPACE_URL, f"{team}/{channel}/{agent}/{key}")),
        unfurl_links=False, unfurl_media=False,
    ), 10)
    root = response.get("ts") or ""
    if not response.get("ok") or response.get("channel") != channel or not TS.fullmatch(root):
        raise RuntimeError("Slack returned no agent thread timestamp.")
    register_thread = getattr(adapter, "_register_mentioned_thread", None)
    if callable(register_thread):
        register_thread(root, team)
    return root


async def get_or_open(adapter, team, channel, source, agent, key):
    client = slack_client(adapter, team, channel)
    history = await asyncio.wait_for(client.conversations_history(
        channel=channel, oldest=source, latest=source, inclusive=True, limit=1,
    ), 8)
    own_user = getattr(adapter, "_team_bot_user_ids", {}).get(team)
    for message in history.get("messages") or []:
        if (message.get("ts") == source and own_user and message.get("user") == own_user
                and any(block.get("block_id") == f"{THREAD_EVENT}/{THREAD_LABELS[agent]}"
                        for block in message.get("blocks") or [])):
            return source
    return await open_thread(adapter, team, channel, source, agent, key)


def register(ctx):
    live = getattr(sys, LIVE_THREADS, None)

    def wire(_native, adapter):
        nonlocal live
        running = getattr(adapter, "_leon_agent_threads", None)
        if running is not None:
            live = running
            return
        from hermes_constants import get_hermes_home

        codex = CodexRelay(get_hermes_home() / "agent-threads")
        live = adapter, asyncio.get_running_loop(), codex
        adapter._leon_agent_threads = live
        setattr(sys, LIVE_THREADS, live)
        worker = asyncio.create_task(codex.run())
        def receive_codex_reply(event, team, channel, root, ts, actor, text):
            if codex_post(event):
                return False
            owner = os.getenv("AUTOLINEAR_USER_ID") or os.getenv("HERMES22MUSE_SLACK_USER_ID")
            own = actor == getattr(adapter, "_team_bot_user_ids", {}).get(team)
            return codex.enqueue(team, channel, root, ts, attributed_reply(event, actor, text, owner, own))

        unwire_replies = wire_replies(adapter, receive_codex_reply)
        disconnect = adapter.disconnect

        @functools.wraps(disconnect)
        async def stop(*args, **kwargs):
            nonlocal live
            worker.cancel()
            try:
                with suppress(asyncio.CancelledError):
                    await worker
            finally:
                unwire_replies()
                adapter.disconnect = disconnect
                if getattr(sys, LIVE_THREADS, None) is adapter._leon_agent_threads:
                    delattr(sys, LIVE_THREADS)
                adapter._leon_agent_threads = live = None
                await disconnect(*args, **kwargs)

        adapter.disconnect = stop

    def route_mcp(tool_name="", args=None, tool_call_id="", **_):
        args = args or {}
        if tool_name == "grok_bot_send" or tool_name.endswith("_grok_bot_send"):
            agent = "Grok Bot"
        elif ((tool_name == "send_message" or tool_name.endswith("_send_message")) and args.get("room_id")
              and ("slack_channel" in args or "slack_thread_ts" in args)):
            # Beeper accepts these arguments only for a handoff to Silicon Dot.
            agent = "Codex"
        else:
            return None

        from gateway.session_context import get_session_env

        def refuse(message):
            return {"action": "block", "message": message}

        if live is None or getattr(sys, LIVE_THREADS, None) is not live:
            return refuse("The Slack adapter must be connected before delegating.")
        adapter, loop, codex = live
        current_channel = get_session_env("HERMES_SESSION_CHAT_ID")
        current_root = (get_session_env("HERMES_SESSION_THREAD_ID")
                        or get_session_env("HERMES_SESSION_MESSAGE_ID"))
        team = get_session_env("HERMES_SESSION_SCOPE_ID")
        if get_session_env("HERMES_SESSION_PLATFORM") != "slack":
            current_channel = current_root = None
            team = next(iter(adapter._team_clients)) if len(adapter._team_clients) == 1 else None
        channel = args.get("slack_channel") or current_channel or ""
        source = args.get("slack_thread_ts") or current_root or ""
        if (not team or not isinstance(channel, str) or not CHANNEL.fullmatch(channel)
                or not isinstance(source, str) or not TS.fullmatch(source)
                or (current_channel and channel != current_channel)):
            return refuse("Use the task's Slack channel ID and its exact root timestamp.")
        try:
            if asyncio.get_running_loop() is loop:
                return refuse("The Slack conversation could not be opened from this tool context.")
        except RuntimeError:
            pass
        future = asyncio.run_coroutine_threadsafe(
            get_or_open(adapter, team, channel, source, agent, tool_call_id or str(uuid.uuid4())), loop,
        )
        try:
            root = future.result(timeout=20)
            if agent == "Codex" and not codex.route(team, channel, root, args["room_id"]):
                return refuse("That Codex conversation is already bound to another Beeper chat.")
        except Exception as exc:
            future.cancel()
            LOG.warning("Could not open %s thread in %s (%s)", agent, channel, type(exc).__name__)
            return refuse(f"Could not open the {agent} Slack conversation. Check channel access.")
        return {"action": "modify", "args": {"slack_channel": channel, "slack_thread_ts": root}}

    def confirm_codex(tool_name="", args=None, result=None, **_):
        if (live is None or not args or not args.get("room_id") or not
                (tool_name == "send_message" or tool_name.endswith("_send_message"))):
            return
        channel, root = args.get("slack_channel"), args.get("slack_thread_ts")
        if channel and root:
            sent = receipt(result)
            if sent.get("slack_identifier") == f"slack:{channel}/{root}" and sent.get("event_id"):
                live[2].accepted(channel, root, args["room_id"])

    ctx.register_platform_handler("slack", wire)
    ctx.register_hook("pre_tool_call", route_mcp)
    ctx.register_hook("post_tool_call", confirm_codex)
