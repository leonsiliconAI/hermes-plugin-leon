"""Inspect or reconcile a fenced agent's private Slack root reservation."""

import argparse
import json
import re
import sqlite3
from contextlib import closing
from pathlib import Path


def reconcile(file, key, receipt=None, absent=False):
    if not re.fullmatch(r"[A-Za-z0-9._:@!#+=-]{1,128}", key):
        raise ValueError("Invalid root operation key.")
    if receipt is not None and not re.fullmatch(r"[0-9]{9,16}\.[0-9]{6}", receipt):
        raise ValueError("Invalid Slack root timestamp.")
    if not file.is_file() or file.name != "remote-opens.db":
        raise ValueError("Use the agent's existing private remote-opens.db.")
    with closing(sqlite3.connect(file, timeout=3)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT root FROM opens WHERE key = ?", (key,)).fetchone()
        if receipt is not None or absent:
            if row != (None,):
                raise ValueError("There is no unresolved root with that key.")
            if absent:
                db.execute("DELETE FROM opens WHERE key = ? AND root IS NULL", (key,))
            else:
                db.execute("UPDATE opens SET root = ? WHERE key = ? AND root IS NULL", (receipt, key))
        return {"key": key, "state": "absent" if absent or row is None else
                "present" if receipt or row[0] else "unresolved", "root": receipt or (row and row[0])}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    parser.add_argument("key")
    result = parser.add_mutually_exclusive_group()
    result.add_argument("--confirmed-root", help="The exact verified top-level Slack timestamp")
    result.add_argument("--confirmed-absent", action="store_true")
    args = parser.parse_args()
    print(json.dumps(reconcile(args.database, args.key, args.confirmed_root, args.confirmed_absent)))


if __name__ == "__main__":
    main()
