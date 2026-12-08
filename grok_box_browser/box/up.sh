#!/usr/bin/env bash
# Bring up grok-box-browser in Leon's Grok Bot cloud computer: userspace Tailscale on the tailnet as
# tag:grok-box, `tailscale serve` for the broker's port, and the broker. Safe to rerun: after a box
# restart, run it again. Prints a summary without secrets. See ../README.md.
set -euo pipefail

home=${GBB_HOME:-/workspace/hermes-browsers}
port=${GBB_PORT:-9400}
hostname=${GBB_TS_HOSTNAME:-grok-box}
ts_version=1.104.7
ts_dir=$home/tailscale
sock=$ts_dir/tailscaled.sock
logs=$home/logs
here=$(cd "$(dirname "$0")" && pwd)

umask 077
mkdir -p "$home" "$ts_dir/state" "$logs" "$home/profiles"
[ -e "$home/.created" ] || date -u +%FT%TZ > "$home/.created"
reconfigure=
if [ "$#" -gt 0 ]; then
  reconfigure=$(python3 - "$home" "$1" <<'PY'
import json
import os
import pathlib
import sys
import tempfile

home = pathlib.Path(sys.argv[1])
changed = False
try:
    result = json.loads(pathlib.Path(sys.argv[2]).read_bytes())
    for name, value in (("token", result["brokerToken"]), ("heartbeat.json", json.dumps(result["heartbeat"])),
                        ("tailscale-authkey", result.get("joinKey"))):
        if value is None:
            continue
        if not isinstance(value, str) or not value or len(value) > 8192 or "\n" in value or "\0" in value:
            raise ValueError
        file = home / name
        if not file.is_file() or file.read_text() != value:
            with tempfile.NamedTemporaryFile(dir=home, delete=False) as temp:
                temp.write(value.encode())
            os.replace(temp.name, file)
            changed = changed or name != "tailscale-authkey"
except (OSError, ValueError, KeyError, TypeError):
    sys.exit("broker enrollment could not be installed")
print("changed" if changed else "")
PY
)
fi
[ -s "$home/token" ] || { echo "missing $home/token (the broker's bearer token)" >&2; exit 1; }

# Tailscale, from pkgs.tailscale.com with its published sha256.
case "$(uname -m)" in
  x86_64 | amd64) arch=amd64 sum=e56693ff74a64f2591b7e819c280635a100aae1ddfb0ef058fcd052b7cd8d16c ;;
  aarch64 | arm64) arch=arm64 sum=d6bed2720310b328b861f943d7b4016c5358a9bad60575eb51e8143b79068484 ;;
  *) echo "unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac
if ! "$ts_dir/bin/tailscale" version 2>/dev/null | head -1 | grep -qx "$ts_version"; then
  archive=$ts_dir/tailscale_${ts_version}_${arch}.tgz
  curl -fsSL "https://pkgs.tailscale.com/stable/tailscale_${ts_version}_${arch}.tgz" -o "$archive"
  echo "$sum  $archive" | sha256sum -c - >/dev/null
  mkdir -p "$ts_dir/bin"
  tar -xzf "$archive" -C "$ts_dir/bin" --strip-components=1 \
    "tailscale_${ts_version}_${arch}/tailscale" "tailscale_${ts_version}_${arch}/tailscaled"
  rm -f "$archive"
fi
ts() { "$ts_dir/bin/tailscale" --socket="$sock" "$@"; }

running() { [ -s "$1" ] && kill -0 "$(cat "$1")" 2>/dev/null; }

# The broker starts tailscaled again with these arguments at every thaw (tailscaledArgs): keep the two alike.
if ! running "$ts_dir/tailscaled.pid"; then
  nohup "$ts_dir/bin/tailscaled" --tun=userspace-networking --statedir="$ts_dir/state" \
    --socket="$sock" --port=0 >>"$logs/tailscaled.log" 2>&1 &
  echo $! > "$ts_dir/tailscaled.pid"
  for _ in $(seq 1 50); do ts status --json >/dev/null 2>&1 && break; sleep 0.2; done
fi

state() { ts status --json 2>/dev/null | python3 -c 'import json,sys;print(json.load(sys.stdin).get("BackendState",""))' 2>/dev/null || true; }
if [ "$(state)" != Running ]; then
  # The first run joins with the one-time key in tailscale-authkey; after that the login lives in state/.
  key=$home/tailscale-authkey
  if [ -s "$key" ]; then
    join=(up --auth-key="file:$key" --hostname="$hostname" --advertise-tags=tag:grok-box
      --accept-dns=false --accept-routes=false --timeout=60s)
    if [ "$#" -eq 0 ]; then
      ts "${join[@]}"
      rm -f "$key"
    else
      ts "${join[@]}" >/dev/null 2>&1 || echo "tailscale join failed"
    fi
  else
    if [ "$#" -eq 0 ]; then
      ts up --hostname="$hostname" --accept-dns=false --accept-routes=false --timeout=30s || true
    else
      ts up --hostname="$hostname" --accept-dns=false --accept-routes=false --timeout=30s >/dev/null 2>&1 || true
    fi
  fi
fi

if [ "$#" -eq 0 ]; then
  ts serve --bg --tcp="$port" "tcp://127.0.0.1:$port" >/dev/null
else
  rm -f "$home/tailscale-authkey"
  # Let the enrolled broker report NeedsLogin while the tailnet port is unavailable.
  ts serve --bg --tcp="$port" "tcp://127.0.0.1:$port" >/dev/null 2>&1 || echo "tailscale serve unavailable"
fi

# The broker, on Node 22+ (it needs the built-in WebSocket client) or Bun.
runtime=bun
if command -v node >/dev/null && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ]; then runtime=node; fi
# A running broker from an older broker.mjs is replaced: /health names the file it was started from.
want=$(sha256sum "$here/broker.mjs" 2>/dev/null | cut -c1-12 || true)
have=$(curl -fsS -m 2 "http://127.0.0.1:$port/health" 2>/dev/null |
  python3 -c 'import json,sys;print(json.load(sys.stdin).get("build",""))' 2>/dev/null || true)
[ -z "$want" ] || [ "$have" = "$want" ] || reconfigure=changed
if [ -n "$reconfigure" ] && running "$home/broker.pid"; then
  pid=$(cat "$home/broker.pid")
  if [ -r "/proc/$pid/cmdline" ] && tr '\0' '\n' < "/proc/$pid/cmdline" | grep -Fxq "$here/broker.mjs"; then
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 25); do running "$home/broker.pid" || break; sleep 0.2; done
  fi
fi
if ! curl -fsS -m 2 "http://127.0.0.1:$port/health" >/dev/null 2>&1; then
  GBB_HOME=$home GBB_PORT=$port nohup "$runtime" "$here/broker.mjs" >>"$logs/broker.log" 2>&1 &
  echo $! > "$home/broker.pid"
  for _ in $(seq 1 50); do curl -fsS -m 1 "http://127.0.0.1:$port/health" >/dev/null 2>&1 && break; sleep 0.2; done
fi

echo "tailscale: $(state) $(ts ip -4 2>/dev/null | head -1) $hostname"
echo "serve: $(ts serve status 2>/dev/null | tr -s ' \n' ' ' | cut -c1-160)"
echo "broker: $(curl -fsS -m 2 "http://127.0.0.1:$port/health" 2>&1 || echo unreachable) ($runtime $("$runtime" --version 2>/dev/null))"
echo "memory: $(free -m | awk '/^Mem:/{print $2" MB total, "$7" MB available"}')"
echo "home created: $(cat "$home/.created")"
