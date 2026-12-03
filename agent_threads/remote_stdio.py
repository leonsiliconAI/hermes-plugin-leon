"""Hermes MCP entrypoint. Select inbox or grok with the first argument."""

import json
import os
import sys
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import BoundedSemaphore, Lock

if __package__:
    from .remote_media import download, upload
    from .remote_routes import KEY, PRIVATE_ARGS, Codex, Handoffs, matches, route_input
    from .remote_transport import Endpoint, Mcp, RemoteError, VERSIONS, json_record, remote_enabled, tool_value
else:
    from remote_media import download, upload
    from remote_routes import KEY, PRIVATE_ARGS, Codex, Handoffs, matches, route_input
    from remote_transport import Endpoint, Mcp, RemoteError, VERSIONS, json_record, remote_enabled, tool_value

MAX_REQUEST = 1024 * 1024
INBOX_WRITES = frozenset(("send_message", "send_file", "send_reaction"))
GROK_WRITES = frozenset(("grok_bot_send", "grok_task_complete"))


def mcp_value(value, *, error=False):
    result = {"content": [{"type": "text", "text": json.dumps(value, ensure_ascii=False, indent=1)}]}
    if error:
        result["isError"] = True
    else:
        result["structuredContent"] = value
    return result


class Adapter:
    def __init__(self, service, home):
        self.service, self.home = service, home
        self.endpoint = Endpoint.from_env("BEEPER_INBOX_MCP" if service == "inbox" else "SLACK22GROKBOT_MCP")
        self.mcp = Mcp(self.endpoint)

    def call(self, name, params):
        if PRIVATE_ARGS.intersection(params):
            raise RemoteError("Internal relay and upload arguments are reserved.", "refused")
        args = dict(params)
        if self.service == "grok":
            if name in GROK_WRITES:
                handoff = Handoffs(self.home).load(name, params)
                if not handoff:
                    raise RemoteError("Use a verified dedicated Grok Slack thread.", "refused")
                return self.mcp.call(name, args, handoff[1])
            return self.mcp.call(name, args)

        if name not in INBOX_WRITES and name != "download_attachment":
            return self.mcp.call(name, args)
        key = None
        if name in INBOX_WRITES:
            key = args.setdefault("idempotency_key", str(uuid.uuid4()))
            if not isinstance(key, str) or not KEY.fullmatch(key):
                raise RemoteError("Invalid idempotency key.", "bad_argument")
        if name in ("send_message", "send_file"):
            room = self.mcp.call("get_conversation", {"room_id": args.get("room_id")})
            if room.get("isError"):
                return room
            conversation = tool_value(room)
            network = conversation.get("network")
            if not isinstance(network, str) or conversation.get("room_id") != args.get("room_id"):
                raise RemoteError("Could not verify the Beeper conversation.")
            if network == "grok":
                raise RemoteError(
                    "Grok Bot requests must use grok_bot_send. Reply to an existing task bot in its Slack thread.",
                    "refused",
                )
            if name == "send_message":
                has_slack = "slack_channel" in args or "slack_thread_ts" in args
                if network == "chatgpt":
                    handoff = Handoffs(self.home).load(name, args)
                    if not has_slack or not handoff or handoff[1] != key:
                        raise RemoteError("Use a reserved Codex Slack thread for Silicon Dot.", "refused")
                    return self.send_codex(args, route_input(handoff[0], args, key))
                if has_slack:
                    raise RemoteError("Slack coordinates are only for Silicon Dot handoffs.", "bad_argument")
        if name == "send_file":
            args, local = upload(self.endpoint, self.home, args)
            result = self.mcp.call(name, args, key)
            if result.get("isError"):
                return result
            value = tool_value(result)
            if isinstance(value.get("file"), dict):
                value["file"].pop("upload_id", None)
                value["file"]["path"] = local
            return mcp_value(value)
        result = self.mcp.call(name, args, key)
        if name == "download_attachment" and not result.get("isError"):
            return mcp_value(download(self.endpoint, self.home, params, tool_value(result)))
        return result

    def send_codex(self, args, route):
        router = Codex()
        reservation = router.reserve(route)
        if reservation["state"] == "ready":
            return mcp_value(reservation["receipt"])
        result = self.mcp.call("send_message", args, route["idempotencyKey"])
        if result.get("isError"):
            return result
        sent = tool_value(result)
        if not matches(sent, route):
            raise RemoteError("The send receipt does not match the reserved Codex route.", "unknown")
        try:
            router.confirm(route, sent)
        except RemoteError:
            return mcp_value({**sent, "route_pending": True})
        return result

    def answer(self, method, params):
        if method == "initialize":
            result = dict(self.mcp.initialize()[2])
            version = params.get("protocolVersion")
            if version in VERSIONS:
                result["protocolVersion"] = version
            return result
        if method == "ping":
            return {}
        if method == "tools/list":
            result = self.mcp.request(method, params, read=True)
            for tool in result.get("tools", []):
                if tool.get("name") == "send_file":
                    schema = tool["inputSchema"]
                    schema["properties"].pop("upload_id", None)
                    schema["properties"]["path"] = {"type": "string", "description": "Absolute path on Hermes's machine."}
                    schema["required"] = ["path" if key == "upload_id" else key for key in schema["required"]]
            return result
        if method == "tools/call":
            return self.call(params["name"], params.get("arguments") or {})
        return None


def serve(adapter, input_, output):
    lock = Lock()
    capacity = BoundedSemaphore(8)

    def answer(request):
        try:
            id_, method = request["id"], request.get("method")
            response = {"jsonrpc": "2.0", "id": id_}
            try:
                result = adapter.answer(method, request.get("params") or {})
                if result is None:
                    response["error"] = {"code": -32601, "message": "method not found"}
                else:
                    response["result"] = result
            except Exception as error:
                detail = ({"code": error.code, "message": str(error)} if isinstance(error, RemoteError)
                          else {"code": "unavailable", "message": "The remote Beeper operation could not be completed."})
                if method == "tools/call":
                    response["result"] = mcp_value({"error": detail}, error=True)
                else:
                    response["error"] = {"code": -32000, "message": detail["message"]}
            with lock:
                output.write(json.dumps(response) + "\n")
                output.flush()
        finally:
            capacity.release()

    with ThreadPoolExecutor(max_workers=4) as pool:
        while raw := input_.readline(MAX_REQUEST + 1):
            if len(raw) > MAX_REQUEST:
                # Drain the rest of an oversized frame before accepting another request.
                while raw and not raw.endswith(b"\n"):
                    raw = input_.readline(MAX_REQUEST + 1)
                continue
            try:
                request = json_record(raw)
            except RemoteError:
                continue
            if "id" in request:
                capacity.acquire()
                pool.submit(answer, request)


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in ("inbox", "grok"):
        raise SystemExit("usage: remote_stdio.py inbox|grok")
    service = sys.argv[1]
    if not remote_enabled():
        binary = os.getenv("BEEPERD_BIN") or "/opt/data/beeperd/bin/beeperd"
        argv = [binary, "mcp"] + (["slack22grokbot"] if service == "grok" else [])
        os.execv(binary, argv)
    home = Path(os.getenv("HERMES_HOME") or "/opt/data").resolve()
    try:
        adapter = Adapter(service, home)
    except (RemoteError, ValueError):
        raise SystemExit("Remote Beeper MCP endpoint is not configured.")
    serve(adapter, sys.stdin.buffer, sys.stdout)


if __name__ == "__main__":
    main()
