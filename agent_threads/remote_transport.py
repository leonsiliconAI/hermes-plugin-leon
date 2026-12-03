"""Bounded, authenticated Streamable HTTP for the Hermes stdio adapter."""

import http.client
import json
import os
import time
import uuid
from threading import Lock
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26")
MAX_JSON = 8 * 1024 * 1024
READS = frozenset(("list_conversations", "get_conversation", "list_messages",
                   "get_message", "inbox_status", "grok_bots", "grok_bot_read"))


def remote_enabled():
    return os.getenv("BEEPER_REMOTE_MCP", "").strip().lower() in ("1", "true", "yes", "on")


class RemoteError(Exception):
    def __init__(self, message, code="unavailable", retry=False, status=None):
        super().__init__(message)
        self.code, self.retry, self.status = code, retry, status


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def json_record(raw):
    try:
        value = json.loads(raw)
        if isinstance(value, dict):
            return value
    except (ValueError, UnicodeError, RecursionError):
        pass
    raise RemoteError("Remote Beeper returned invalid JSON.", retry=True)


def chunks(response, limit, deadline):
    size = 0
    while time.monotonic() < deadline:
        try:
            chunk = response.read1(64 * 1024)
        except (OSError, http.client.HTTPException):
            raise RemoteError("Remote Beeper returned an incomplete response.", retry=True) from None
        if not chunk:
            return
        size += len(chunk)
        if size > limit:
            raise RemoteError("Remote Beeper response exceeded its size limit.")
        yield chunk
    raise RemoteError("Remote Beeper response timed out.", retry=True)


class Endpoint:
    def __init__(self, url, token):
        self.url = urlsplit(url)
        self.token = token
        if (not token or not self.url.hostname or self.url.username is not None
                or self.url.password is not None or self.url.query or self.url.fragment
                or (self.url.scheme != "https" and not (self.url.scheme == "http"
                    and self.url.hostname in ("localhost", "127.0.0.1", "::1")))):
            raise RemoteError("Invalid remote Beeper endpoint configuration.", "bad_configuration")
        self.opener = build_opener(NoRedirect())

    @classmethod
    def from_env(cls, prefix, token_name=None):
        return cls(os.getenv(prefix + "_URL", ""), os.getenv(token_name or prefix + "_TOKEN", ""))

    def request(self, path=None, *, body=None, headers=None, timeout=20):
        headers = {**(headers or {}), "Authorization": "Bearer " + self.token}
        url = self.url.geturl() if path is None else urlunsplit(
            (self.url.scheme, self.url.netloc, path, "", ""),
        )
        try:
            return self.opener.open(Request(url, data=body, headers=headers), timeout=timeout)
        except HTTPError as exc:
            with exc:
                raise RemoteError(
                    f"Remote Beeper returned HTTP {exc.code}.", status=exc.code,
                    retry=exc.code in (502, 503, 504) and not exc.headers.get("Retry-After"),
                ) from None
        except (OSError, URLError, http.client.HTTPException):
            raise RemoteError("The remote Beeper request did not complete.", retry=True) from None

    def dto(self, path, body=None):
        deadline = time.monotonic() + 15
        with self.request(path, body=json.dumps(body).encode() if body is not None else None,
                          headers={"Content-Type": "application/json"}, timeout=15) as response:
            return json_record(b"".join(chunks(response, MAX_JSON, deadline)))


def sse_result(response, rpc_id, deadline):
    line = b""
    fields = []
    for chunk in chunks(response, MAX_JSON, deadline):
        lines = (line + chunk).split(b"\n")
        line = lines.pop()
        for raw in lines:
            raw = raw.removesuffix(b"\r")
            if raw.startswith(b"data:"):
                fields.append(raw[5:].removeprefix(b" "))
            if not raw and fields:
                message = json_record(b"\n".join(fields))
                if message.get("id") == rpc_id:
                    return message
                fields.clear()
    raise RemoteError("Remote MCP closed before returning the request result.", retry=True)


class Mcp:
    def __init__(self, endpoint):
        self.endpoint = endpoint
        self.session = None
        self.lock = Lock()

    def _post(self, method, params, session=None, key=None, timeout=20, notify=False):
        headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
        if session:
            headers["MCP-Protocol-Version"] = session[0]
            if session[1]:
                headers["Mcp-Session-Id"] = session[1]
        if key:
            headers["Idempotency-Key"] = key
        request = {"jsonrpc": "2.0", "method": method, "params": params}
        if not notify:
            request["id"] = uuid.uuid4().hex
        deadline = time.monotonic() + timeout
        with self.endpoint.request(body=json.dumps(request).encode(), headers=headers, timeout=timeout) as response:
            if notify:
                return {}, None
            content_type = response.headers.get_content_type()
            if content_type == "text/event-stream":
                reply = sse_result(response, request["id"], deadline)
            elif content_type == "application/json":
                reply = json_record(b"".join(chunks(response, MAX_JSON, deadline)))
            else:
                raise RemoteError("Remote MCP returned an unsupported content type.")
            result = reply.get("result")
            if (reply.get("id") != request["id"] or reply.get("jsonrpc") != "2.0"
                    or "error" in reply or not isinstance(result, dict)):
                raise RemoteError("Remote MCP returned a JSON-RPC error or invalid request result.")
            return result, response.headers.get("Mcp-Session-Id")

    def initialize(self):
        with self.lock:
            if self.session is None:
                result, session_id = self._post("initialize", {
                    "protocolVersion": VERSIONS[0], "capabilities": {},
                    "clientInfo": {"name": "leon-hermes-stdio", "version": "1.0.0"},
                })
                version = result.get("protocolVersion")
                if version not in VERSIONS:
                    raise RemoteError("Remote MCP selected an unsupported protocol version.")
                session = version, session_id, result
                self._post("notifications/initialized", {}, session, notify=True)
                self.session = session
            return self.session

    def request(self, method, params, *, read=False, key=None, timeout=20):
        for attempt in range(2):
            session = None
            try:
                session = self.initialize()
                return self._post(method, params, session, key, timeout)[0]
            except RemoteError as exc:
                expired = bool(session and session[1] and exc.status == 404)
                if expired:
                    with self.lock:
                        if self.session is session:
                            self.session = None
                if attempt == 0 and (read or not session) and (exc.retry or expired):
                    continue
                if session and not read and (exc.status is None or exc.status >= 500 or exc.status == 429):
                    raise RemoteError(
                        f"The remote tool outcome is unknown. Retry with idempotency key {key} to check its receipt."
                        if key else "The remote tool outcome is unknown. Check its receipt before retrying.", "unknown",
                    ) from None
                raise

    def call(self, name, args, key=None):
        return self.request("tools/call", {"name": name, "arguments": args},
                            read=name in READS, key=key, timeout=175 if name == "grok_bot_send" else 90)


def tool_value(result):
    body = result.get("structuredContent")
    if isinstance(body, dict):
        return body
    for part in result.get("content") or ():
        if isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("text"), str):
            return json_record(part["text"])
    raise RemoteError("Remote MCP returned no tool result.")
