"""Exercise the actual Hermes hook and stdio process against the Node fake Worker."""

import asyncio
import json
import os
import subprocess
import sys
import tempfile
import types
from pathlib import Path
from unittest.mock import AsyncMock

FEATURE = Path(__file__).resolve().parents[1]
STDIO = FEATURE / "remote_stdio.py"
namespace = types.ModuleType("test_leon")
namespace.__path__ = [str(FEATURE.parent)]
sys.modules[namespace.__name__] = namespace

from test_leon import agent_threads


def command(home, origin, service, enabled):
    env = {
        **os.environ,
        "HERMES_HOME": str(home),
        "BEEPERD_HOME": str(home / "beeperd"),
        "BEEPERD_BIN": str(home / "beeperd-stub"),
        "BEEPER_REMOTE_MCP": "true" if enabled else "false",
        "BEEPER_INBOX_MCP_URL": origin + "/inbox",
        "BEEPER_INBOX_MCP_TOKEN": "inbox-token",
        "BEEPER_CODEX_ROUTE_TOKEN": "route-token",
        "SLACK22GROKBOT_MCP_URL": origin + "/grok",
        "SLACK22GROKBOT_MCP_TOKEN": "grok-token",
    }
    return [sys.executable, str(STDIO), service], env


def call(home, origin, service, method, params):
    argv, env = command(home, origin, service, True)
    request = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
    completed = subprocess.run(argv, env=env, input=request + "\n", text=True,
                               capture_output=True, timeout=5)
    assert completed.returncode == 0, completed.stderr
    return json.loads(completed.stdout)["result"]


def tool(home, origin, name, args, service="inbox"):
    result = call(home, origin, service, "tools/call", {"name": name, "arguments": args})
    value = result.get("structuredContent")
    return value if value is not None else json.loads(result["content"][0]["text"])


async def check(home, origin):
    team, channel = "TWORKSPACE", "C0TASKS001"
    root, dot, grok = "1795279999.000001", "1795280000.123456", "1795280000.123457"
    env = {"PLATFORM": "slack", "SCOPE_ID": team, "CHAT_ID": channel, "THREAD_ID": root}
    sys.modules["hermes_constants"] = types.SimpleNamespace(get_hermes_home=lambda: home)
    sys.modules["gateway.session_context"] = types.SimpleNamespace(
        get_session_env=lambda key: env.get(key.removeprefix("HERMES_SESSION_")),
    )
    posts = []

    async def post(**kwargs):
        posts.append(kwargs)
        return {"ok": True, "channel": channel, "ts": dot}

    async def history(**kwargs):
        candidates = {dot: "codex", grok: "grok"}
        ts = kwargs["oldest"]
        messages = ([{"ts": ts, "user": "UAPP", "blocks": [{"block_id": "leonsilicon_agent_thread/" + candidates[ts]}]}]
                    if ts in candidates else [])
        return {"ok": True, "messages": messages}

    slack = types.SimpleNamespace(conversations_history=history, chat_postMessage=post)
    raw = AsyncMock()
    adapter = types.SimpleNamespace(
        _team_clients={team: slack}, _team_bot_user_ids={team: "UAPP"},
        _outbound_blocked=lambda *args: False, _get_client=lambda *args, **kwargs: slack,
        _handle_slack_message_impl=raw, disconnect=AsyncMock(),
    )
    hooks = {}
    ctx = types.SimpleNamespace(
        register_platform_handler=lambda platform, factory: factory(None, adapter),
        register_hook=hooks.__setitem__,
    )
    os.environ["BEEPER_REMOTE_MCP"] = "1"
    agent_threads.register(ctx)
    pre = hooks["pre_tool_call"]
    try:
        args = {"room_id": "!dot:example", "text": "a < b & c",
                "slack_channel": channel, "slack_thread_ts": root}
        routed = await asyncio.to_thread(pre, "mcp_beeper_inbox_send_message", args, "codex-call")
        assert routed["action"] == "modify"
        assert routed["args"]["slack_thread_ts"] == dot
        assert (await asyncio.to_thread(pre, "mcp_beeper_inbox_send_message", args, "codex-call")) == routed
        assert len(posts) == 1
        value = await asyncio.to_thread(tool, home, origin, "send_message", {**args, **routed["args"]})
        assert value["slack_identifier"] == f"slack:{channel}/{dot}"
        assert value["event_id"] == "$dot"
        assert value["codex_session_title"] == f"Task slack:{channel}/{dot}"
        assert not (home / "agent-threads" / "codex.db").exists()
        assert adapter._handle_slack_message_impl is raw

        bypass = await asyncio.to_thread(tool, home, origin, "send_message", {**args, "slack_follow_up": True})
        assert bypass["error"]["code"] == "refused"
        unauthorized = await asyncio.to_thread(tool, home, origin, "send_message", args)
        assert unauthorized["error"]["code"] == "refused"

        browser = {"text": args["text"], "bot": "Grok Bot", "slack_channel": channel, "slack_thread_ts": grok}
        blocked = await asyncio.to_thread(tool, home, origin, "grok_bot_send", browser, "grok")
        assert blocked["error"]["code"] == "refused"
        routed_grok = await asyncio.to_thread(pre, "mcp_grok_grok_bot_send", browser, "grok-call")
        result = await asyncio.to_thread(tool, home, origin, "grok_bot_send",
                                         {**browser, **routed_grok["args"]}, "grok")
        assert result["sent"]["messageID"] == "$grok"
        assert len(posts) == 1

        file = home / "report.pdf"
        file.write_bytes(b"a verified attachment")
        uploaded = await asyncio.to_thread(tool, home, origin, "send_file",
                                           {"room_id": "!muse:example", "path": str(file)})
        assert uploaded["file"] == {"filename": "report.pdf", "path": str(file.resolve())}
        history_result = await asyncio.to_thread(tool, home, origin, "list_messages", {})
        assert history_result == {"messages": [{"text": args["text"]}]}
        downloaded = await asyncio.to_thread(tool, home, origin, "download_attachment",
                                             {"room_id": "!muse:example", "event_id": "$file"})
        assert "download_grant" not in downloaded
        saved = Path(downloaded["path"])
        assert saved.read_bytes() == file.read_bytes()
        assert saved.stat().st_mode & 0o777 == 0o600
    finally:
        await adapter.disconnect()


async def check_root_recovery(home):
    from test_leon.agent_threads.reconcile_open import reconcile
    from test_leon.agent_threads.remote_routes import Handoffs, RemoteError

    root = "1794500001.000001"
    visible = False

    async def post(key):
        assert key == "stable-op"
        raise RuntimeError("committed, then disconnected")

    async def recover(key):
        assert key == "stable-op"
        return root if visible else None

    try:
        await Handoffs(home).open("stable-op", post, recover, "logical-task")
    except RemoteError as exc:
        assert "stable-op" in str(exc)
    else:
        raise AssertionError("ambiguous opening did not raise")

    assert reconcile(Handoffs(home).file, "stable-op")["state"] == "unresolved"
    visible = True
    assert await Handoffs(home).open("new-op", post, recover, "logical-task") == root
    with Handoffs(home).connect() as db:
        db.execute("INSERT INTO opens(key) VALUES ('confirmed-absent')")
    assert reconcile(Handoffs(home).file, "confirmed-absent", absent=True)["state"] == "absent"


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="hermes-beeper-") as directory:
        home = Path(directory).resolve()
        origin = sys.argv[1]
        stub = home / "beeperd-stub"
        stub.write_text('#!/bin/sh\nprintf "%s\\n" "$@"\n')
        stub.chmod(0o700)
        for service, expected in (("inbox", "mcp\n"), ("grok", "mcp\nslack22grokbot\n")):
            argv, env = command(home, origin, service, False)
            assert subprocess.run(argv, env=env, capture_output=True, text=True, timeout=5, check=True).stdout == expected
        stub.write_text("#!/bin/sh\nexit 92\n")
        asyncio.run(check(home, origin))
        asyncio.run(check_root_recovery(home))
        print("Hermes remote and rollback paths passed")
