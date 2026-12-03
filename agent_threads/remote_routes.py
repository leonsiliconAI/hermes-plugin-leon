"""Store trusted Slack handoffs across the Hermes gateway and its MCP subprocess."""

import hashlib
import json
import re
import sqlite3
from contextlib import closing, contextmanager

if __package__:
    from .remote_transport import Endpoint, RemoteError
else:
    from remote_transport import Endpoint, RemoteError

KEY = re.compile(r"[A-Za-z0-9_.:@!#+=-]{1,128}")
PRIVATE_ARGS = frozenset(("slack_follow_up", "fromGrokRelay", "from_grok_relay", "upload_id"))


def operation_id(tool, args):
    encoded = json.dumps([tool, args], sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(encoded).hexdigest()


class Handoffs:
    def __init__(self, home):
        directory = home / "agent-threads"
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.file = directory / "remote-opens.db"
        with self.connect() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS opens (key TEXT PRIMARY KEY, root TEXT);
                CREATE TABLE IF NOT EXISTS root_intent (intent TEXT PRIMARY KEY, key TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS handoffs (
                    signature TEXT PRIMARY KEY, team TEXT NOT NULL, operation TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS codex_intent (
                    identity TEXT PRIMARY KEY, payload TEXT NOT NULL
                );
            """)

    @contextmanager
    def connect(self):
        with closing(sqlite3.connect(self.file, timeout=3)) as db, db:
            yield db

    async def open(self, key, open_slack, recover=None, logical=None):
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if logical:
                prior = db.execute("SELECT key FROM root_intent WHERE intent = ?", (logical,)).fetchone()
                if prior:
                    key = prior[0]
                else:
                    db.execute("INSERT INTO root_intent VALUES (?, ?)", (logical, key))
            acquired = db.execute("INSERT OR IGNORE INTO opens(key) VALUES (?)", (key,)).rowcount
            root, = db.execute("SELECT root FROM opens WHERE key = ?", (key,)).fetchone()
        if root:
            return root
        if acquired:
            try:
                root = await (open_slack(key) if logical else open_slack())
            except Exception:
                root = None
        if not root and recover:
            try:
                root = await (recover(key) if logical else recover())
            except Exception:
                root = None
        if not root:
            raise RemoteError(f"Slack thread opening {key} is unresolved. Retry with the same operation to check its receipt.", "unknown")
        with self.connect() as db:
            db.execute("UPDATE opens SET root = ? WHERE key = ?", (root, key))
        return root

    def save(self, name, args, team, key):
        signature = operation_id(name, args)
        with self.connect() as db:
            db.execute("INSERT OR IGNORE INTO handoffs VALUES (?, ?, ?)", (signature, team, key))
            current = db.execute("SELECT team FROM handoffs WHERE signature = ?", (signature,)).fetchone()
            if current != (team,):
                raise RemoteError("The Slack handoff is already bound to a different workspace.", "conflict")

    def bind_codex(self, args, key):
        payload = {name: value for name, value in args.items()
                   if name not in ("slack_channel", "slack_thread_ts")}
        identity = operation_id(key, payload.get("room_id"))
        signature = operation_id("send_message", payload)
        with self.connect() as db:
            db.execute("INSERT OR IGNORE INTO codex_intent VALUES (?, ?)", (identity, signature))
            current = db.execute("SELECT payload FROM codex_intent WHERE identity = ?", (identity,)).fetchone()
            if current != (signature,):
                raise RemoteError("That Codex idempotency key already names a different send.", "conflict")

    def load(self, name, args):
        with self.connect() as db:
            return db.execute("SELECT team, operation FROM handoffs WHERE signature = ?",
                              (operation_id(name, args),)).fetchone()


def route_input(team, args, key):
    return dict(team=team, channel=args.get("slack_channel"), root=args.get("slack_thread_ts"),
                roomId=args.get("room_id"), idempotencyKey=key)


def matches(receipt, route):
    identifier = f"slack:{route['channel']}/{route['root']}"
    event, txn = receipt.get("event_id"), receipt.get("txn_id")
    return (receipt.get("status") == "sent" and receipt.get("room_id") == route["roomId"]
            and receipt.get("slack_identifier") == identifier
            and receipt.get("codex_session_title", "Task " + identifier) == "Task " + identifier
            and isinstance(event, str) and bool(re.fullmatch(r"\$.+", event))
            and isinstance(txn, str) and bool(txn))


class Codex:
    def __init__(self):
        self.endpoint = Endpoint.from_env("BEEPER_INBOX_MCP", "BEEPER_CODEX_ROUTE_TOKEN")

    def _decode(self, result, route):
        value, err = result.get("value"), result.get("error")
        if result.get("ok") is False and isinstance(err, dict):
            raise RemoteError(str(err.get("message") or "Codex route refused."), str(err.get("code") or "refused"))
        if result.get("ok") is True and isinstance(value, dict) and isinstance(value.get("routeId"), str):
            state = value.get("state")
            if state == "pending" or (state == "ready" and isinstance(value.get("receipt"), dict)
                                      and matches(value["receipt"], route)):
                return value
        raise RemoteError("Remote Beeper returned an invalid Codex route receipt.")

    def reserve(self, route):
        return self._decode(self.endpoint.dto("/routes/codex", route), route)

    def confirm(self, route, sent):
        if not matches(sent, route):
            raise RemoteError("The send receipt does not match the reserved Codex route.", "unknown")
        ready = self._decode(self.endpoint.dto("/routes/codex/receipt", {**route, "receipt": sent}), route)
        verified = ready.get("receipt") or {}
        if (verified.get("event_id") != sent["event_id"] or verified.get("txn_id") != sent["txn_id"]):
            raise RemoteError("The reserved Codex route is awaiting verification.")
