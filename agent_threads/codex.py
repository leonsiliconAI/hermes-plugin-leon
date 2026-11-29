"""Deliver replies in a Codex conversation to its existing session through Silicon Dot."""

import asyncio
import json
import logging
import os
import sqlite3
import time
import uuid
from contextlib import closing, contextmanager, suppress

LOG = logging.getLogger(__name__)
POST_MARKER = "de1e6a7e-c0de-"


def codex_post(event):
    client_id = event.get("client_msg_id") or ""
    if client_id.startswith(POST_MARKER):
        return True
    return bool(event.get("bot_id") and any(
        (block.get("block_id") or "").startswith(f"leonsilicon_agent_post/{POST_MARKER}")
        for block in event.get("blocks") or [] if isinstance(block, dict)
    ))


def receipt(raw):
    """Hermes wraps MCP text results. beeperd's local CLI returns the object directly."""
    for _ in range(4):
        if isinstance(raw, str):
            try:
                raw = json.loads(raw)
            except ValueError:
                return {}
        elif isinstance(raw, dict):
            if "slack_identifier" in raw:
                return raw
            raw = raw.get("structuredContent") or raw.get("result")
        else:
            return {}
    return {}


class CodexRelay:
    def __init__(self, directory):
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.path = directory / "codex.db"
        with self.connect() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS routes (
                    team TEXT NOT NULL, channel TEXT NOT NULL, root TEXT NOT NULL,
                    room TEXT NOT NULL, ready INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (team, channel, root)
                );
                CREATE TABLE IF NOT EXISTS replies (
                    team TEXT NOT NULL, channel TEXT NOT NULL, root TEXT NOT NULL, ts TEXT NOT NULL,
                    text TEXT, due REAL NOT NULL DEFAULT 0, PRIMARY KEY (team, channel, root, ts)
                );
            """)

    @contextmanager
    def connect(self):
        with closing(sqlite3.connect(self.path, timeout=3)) as db, db:
            db.row_factory = sqlite3.Row
            yield db

    def route(self, team, channel, root, room):
        with self.connect() as db:
            db.execute("INSERT OR IGNORE INTO routes(team, channel, root, room) VALUES (?, ?, ?, ?)",
                       (team, channel, root, room))
            pinned = db.execute("SELECT room FROM routes WHERE team=? AND channel=? AND root=?",
                                (team, channel, root)).fetchone()
            return pinned["room"] == room

    def accepted(self, channel, root, room):
        with self.connect() as db:
            db.execute("UPDATE routes SET ready=1 WHERE channel=? AND root=? AND room=?",
                       (channel, root, room))

    def enqueue(self, team, channel, root, ts, text):
        with self.connect() as db:
            route = db.execute("SELECT 1 FROM routes WHERE team=? AND channel=? AND root=?",
                               (team, channel, root)).fetchone()
            if route is None:
                return False
            db.execute("INSERT OR IGNORE INTO replies(team, channel, root, ts, text) VALUES (?, ?, ?, ?, ?)",
                       (team, channel, root, ts, text))
            return True

    def pending(self):
        with self.connect() as db:
            return db.execute("""
                SELECT p.*, r.room FROM replies p JOIN routes r USING (team, channel, root)
                WHERE r.ready=1 AND p.text IS NOT NULL AND p.due<=?
                  AND NOT EXISTS (SELECT 1 FROM replies earlier
                    WHERE earlier.team=p.team AND earlier.channel=p.channel AND earlier.root=p.root
                      AND earlier.text IS NOT NULL AND earlier.ts<p.ts)
                ORDER BY p.ts LIMIT 8
            """, (time.time(),)).fetchall()

    def finish(self, row, delivered):
        with self.connect() as db:
            values = (row["team"], row["channel"], row["root"], row["ts"])
            if delivered:
                db.execute("UPDATE replies SET text=NULL WHERE team=? AND channel=? AND root=? AND ts=?", values)
            else:
                db.execute("UPDATE replies SET due=? WHERE team=? AND channel=? AND root=? AND ts=?",
                           (time.time() + 30, *values))

    async def send(self, row):
        channel, root, ts = row["channel"], row["root"], row["ts"]
        key = uuid.uuid5(uuid.NAMESPACE_URL, f"slack22codex/{row['team']}/{channel}/{root}/{ts}")
        arguments = {
            "room_id": row["room"], "slack_channel": channel, "slack_thread_ts": root,
            "idempotency_key": str(key), "slack_follow_up": True,
            "text": f"Slack reply {channel}/{ts}\n\n{row['text'][:8000]}",
        }
        command = os.getenv("SLACK22CODEX_BEEPER_BIN", "/opt/data/beeperd/bin/beeperd")
        proc = await asyncio.create_subprocess_exec(
            command, "tool", "send_message", json.dumps(arguments),
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            stdout, _ = await asyncio.wait_for(proc.communicate(), 175)
        finally:
            if proc.returncode is None:
                with suppress(ProcessLookupError):
                    proc.kill()
                await proc.wait()
        delivered = receipt(stdout.decode()) if proc.returncode == 0 else {}
        return delivered.get("slack_identifier") == f"slack:{channel}/{root}" and bool(delivered.get("event_id"))

    async def deliver(self, row):
        try:
            self.finish(row, await self.send(row))
        except Exception as exc:
            self.finish(row, False)
            LOG.warning("Codex Slack reply delivery failed (%s)", type(exc).__name__)

    async def run(self):
        while True:
            async with asyncio.TaskGroup() as tasks:
                for row in self.pending():
                    tasks.create_task(self.deliver(row))
            await asyncio.sleep(2)
