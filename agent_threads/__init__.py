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
from .remote_routes import KEY, PRIVATE_ARGS, Handoffs, operation_id
from .remote_transport import RemoteError, remote_enabled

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


async def open_thread(adapter, team, channel, source, agent, key, *, recovery_marker=False):
    if not CHANNEL.fullmatch(channel) or not TS.fullmatch(source):
        raise ValueError("Open agent conversations from a Slack channel or issue channel.")
    client = slack_client(adapter, team, channel)
    text = f"{agent} conversation · {permalink(channel, source)}"
    marker = str(uuid.uuid5(uuid.NAMESPACE_URL, f"{team}/{channel}/{agent}/{key}"))
    blocks = [{"type": "section", "block_id": f"{THREAD_EVENT}/{THREAD_LABELS[agent]}",
               "text": {"type": "mrkdwn", "text": text}}]
    if recovery_marker:
        blocks.append({"type": "context", "block_id": f"{THREAD_EVENT}/{marker}",
                       "elements": [{"type": "mrkdwn", "text": "Opened from this Slack task"}]})
    response = await asyncio.wait_for(client.chat_postMessage(
        channel=channel, text=text, blocks=blocks, client_msg_id=marker,
        unfurl_links=False, unfurl_media=False,
    ), 10)
    root = response.get("ts") or ""
    if not response.get("ok") or response.get("channel") != channel or not TS.fullmatch(root):
        raise RuntimeError("Slack returned no agent thread timestamp.")
    register_thread = getattr(adapter, "_register_mentioned_thread", None)
    if callable(register_thread):
        register_thread(root, team)
    return root


async def recover_thread(adapter, team, channel, source, agent, key):
    client = slack_client(adapter, team, channel)
    own_user = getattr(adapter, "_team_bot_user_ids", {}).get(team)
    info = await asyncio.wait_for(client.conversations_info(channel=channel), 3)
    target = info.get("channel") or {}
    if (not info.get("ok") or not own_user or target.get("id") != channel
            or target.get("context_team_id", team) != team
            or any(target.get(field) for field in
                   ("is_shared", "is_org_shared", "is_ext_shared", "is_pending_ext_shared"))):
        return None
    marker = str(uuid.uuid5(uuid.NAMESPACE_URL, f"{team}/{channel}/{agent}/{key}"))
    required = f"{THREAD_EVENT}/{THREAD_LABELS[agent]}"
    cursor, found, seen = None, None, set()
    for _ in range(4):
        page = await asyncio.wait_for(client.conversations_history(
            channel=channel, oldest=source, limit=50, **({"cursor": cursor} if cursor else {}),
        ), 3)
        if not page.get("ok") or not isinstance(page.get("messages"), list):
            return None
        for message in page["messages"]:
            root = message.get("ts") or ""
            blocks = {block.get("block_id") for block in message.get("blocks") or []}
            if (message.get("user") != own_user or not TS.fullmatch(root) or message.get("thread_ts")
                    or message.get("channel", channel) != channel or required not in blocks
                    or (message.get("client_msg_id") != marker and f"{THREAD_EVENT}/{marker}" not in blocks)):
                continue
            if found:
                return None
            found = root
        cursor = (page.get("response_metadata") or {}).get("next_cursor")
        if not cursor and not page.get("has_more"):
            return found
        if not cursor or cursor in seen:
            return None
        seen.add(cursor)
    return None


async def get_or_open(adapter, team, channel, source, agent, key):
    existing = await find_thread(adapter, team, channel, source, agent)
    return existing or await open_thread(adapter, team, channel, source, agent, key)


async def find_thread(adapter, team, channel, source, agent, *, strict=False):
    client = slack_client(adapter, team, channel)
    history = await asyncio.wait_for(client.conversations_history(
        channel=channel, oldest=source, latest=source, inclusive=True, limit=1,
    ), 8)
    if strict and not history.get("ok"):
        raise RemoteError("Could not read the dedicated Slack thread.")
    own_user = getattr(adapter, "_team_bot_user_ids", {}).get(team)
    for message in history.get("messages") or []:
        if (message.get("ts") == source and own_user and message.get("user") == own_user
                and any(block.get("block_id") == f"{THREAD_EVENT}/{THREAD_LABELS[agent]}"
                        for block in message.get("blocks") or [])):
            return source
    return None


def register(ctx):
    live = getattr(sys, LIVE_THREADS, None)
    remote = remote_enabled()

    def wire(_native, adapter):
        nonlocal live
        running = getattr(adapter, "_leon_agent_threads", None)
        if running is not None:
            live = running
            return
        from hermes_constants import get_hermes_home

        home = get_hermes_home()
        codex = Handoffs(home) if remote else CodexRelay(home / "agent-threads")
        live = adapter, asyncio.get_running_loop(), codex
        adapter._leon_agent_threads = live
        setattr(sys, LIVE_THREADS, live)
        worker = None if remote else asyncio.create_task(codex.run())
        def receive_codex_reply(event, team, channel, root, ts, actor, text):
            if codex_post(event):
                return False
            owner = os.getenv("AUTOLINEAR_USER_ID") or os.getenv("HERMES22MUSE_SLACK_USER_ID")
            own = actor == getattr(adapter, "_team_bot_user_ids", {}).get(team)
            return codex.enqueue(team, channel, root, ts, attributed_reply(event, actor, text, owner, own))

        unwire_replies = (lambda: None) if remote else wire_replies(adapter, receive_codex_reply)
        disconnect = adapter.disconnect

        @functools.wraps(disconnect)
        async def stop(*args, **kwargs):
            nonlocal live
            try:
                if worker is not None:
                    worker.cancel()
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
            agent, name = "Grok Bot", "grok_bot_send"
        elif remote and (tool_name == "grok_task_complete" or tool_name.endswith("_grok_task_complete")):
            agent, name = "Grok Bot", "grok_task_complete"
        elif ((tool_name == "send_message" or tool_name.endswith("_send_message")) and args.get("room_id")
              and ("slack_channel" in args or "slack_thread_ts" in args)):
            # Beeper accepts these arguments only for a handoff to Silicon Dot.
            agent, name = "Codex", "send_message"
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
        call_id = tool_call_id or str(uuid.uuid4())
        if remote:
            operation = operation_id(name, [team, channel, source, call_id, args])
            if PRIVATE_ARGS.intersection(args):
                return refuse("Internal relay and upload arguments are reserved.")
            if agent == "Codex":
                key = args.get("idempotency_key", operation)
                if not isinstance(key, str) or not KEY.fullmatch(key):
                    return refuse("Invalid idempotency key.")
                try:
                    codex.bind_codex({**args, "idempotency_key": key}, key)
                except RemoteError as exc:
                    return refuse(str(exc))

            logical = operation_id(name, [team, channel, source, {
                name: value for name, value in args.items() if name != "idempotency_key"
            }])

            async def verified_root():
                existing = await find_thread(adapter, team, channel, source, agent, strict=True)
                if existing:
                    return existing
                if name == "grok_task_complete":
                    raise RemoteError("Use the exact root of the dedicated Grok Slack thread.", "refused")
                return await codex.open(
                    operation,
                    lambda reserved: open_thread(adapter, team, channel, source, agent, reserved,
                                                 recovery_marker=True),
                    lambda reserved: recover_thread(adapter, team, channel, source, agent, reserved),
                    logical,
                )

            pending = verified_root()
        else:
            pending = get_or_open(adapter, team, channel, source, agent, call_id)
        future = asyncio.run_coroutine_threadsafe(pending, loop)
        try:
            root = future.result(timeout=20)
            changed = {"slack_channel": channel, "slack_thread_ts": root}
            if remote:
                if agent == "Codex":
                    changed["idempotency_key"] = key
                    operation = key
                codex.save(name, {**args, **changed}, team, operation)
            elif agent == "Codex" and not codex.route(team, channel, root, args["room_id"]):
                return refuse("That Codex conversation is already bound to another Beeper chat.")
        except RemoteError as exc:
            return refuse(str(exc))
        except Exception as exc:
            future.cancel()
            LOG.warning("Could not open %s thread in %s (%s)", agent, channel, type(exc).__name__)
            return refuse(f"Could not open the {agent} Slack conversation. Check channel access.")
        return {"action": "modify", "args": changed}

    def confirm_codex(tool_name="", args=None, result=None, **_):
        if (remote or live is None or not args or not args.get("room_id") or not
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
