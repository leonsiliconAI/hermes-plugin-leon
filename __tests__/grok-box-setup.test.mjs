import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const up = fileURLToPath(new URL("../grok_box_browser/box/up.sh", import.meta.url));

for (const { name, enrolled, joinStatus, serveStatus, expectedCalls, expectedStatus, keepsKey } of [
  {
    name: "legacy aborts at a failed keyed join and preserves the key",
    enrolled: false,
    joinStatus: 17,
    serveStatus: 23,
    expectedCalls: ["up"],
    expectedStatus: 17,
    keepsKey: true,
  },
  {
    name: "legacy propagates serve failure after a successful keyed join",
    enrolled: false,
    joinStatus: 0,
    serveStatus: 23,
    expectedCalls: ["up", "serve"],
    expectedStatus: 23,
    keepsKey: false,
  },
  {
    name: "legacy keeps an unused key when already running",
    enrolled: false,
    joinStatus: 0,
    serveStatus: 0,
    expectedCalls: ["serve", "serve"],
    expectedStatus: 0,
    keepsKey: true,
  },
  {
    name: "an enrolled broker can report login and serve failures",
    enrolled: true,
    joinStatus: 17,
    serveStatus: 23,
    expectedCalls: ["up", "serve", "serve"],
    expectedStatus: 0,
    keepsKey: false,
  },
]) {
  test(name, (t) => {
    const home = mkdtempSync(join(tmpdir(), "box-up-"));
    t.after(() => rmSync(home, { force: true, recursive: true }));
    const bin = join(home, "tailscale", "bin");
    mkdirSync(bin, { recursive: true });
    const fake = (name, script) =>
      writeFileSync(join(bin, name), "#!/bin/sh\n" + script, { mode: 0o700 });
    fake(
      "tailscale",
      `
      if [ "$1" = version ]; then echo 1.104.7; exit; fi
      shift
      case "$1" in
        status) printf '{"BackendState":"%s"}' "$BOX_TEST_STATE" ;;
        up) echo up >> "$GBB_HOME/calls"; exit "$BOX_TEST_JOIN" ;;
        serve)
          echo serve >> "$GBB_HOME/calls"
          if [ "$2" != status ]; then exit "$BOX_TEST_SERVE"; fi ;;
      esac
    `,
    );
    fake("curl", 'case "$*" in *http://127.0.0.1:9400/health) echo ready ;; *) exit 99 ;; esac');
    fake("free", "echo 'Mem: 512 128 256 0 0 256'");
    writeFileSync(join(home, "tailscale", "tailscaled.pid"), String(process.pid));
    writeFileSync(join(home, "token"), "offline-token");
    const key = join(home, "tailscale-authkey");
    writeFileSync(key, "offline-key");
    const enrollment = join(home, "enrollment.json");
    writeFileSync(
      enrollment,
      JSON.stringify({
        brokerToken: "offline-token",
        joinKey: "offline-key",
        heartbeat: {},
      }),
    );
    const result = spawnSync("bash", [up, ...(enrolled ? [enrollment] : [])], {
      encoding: "utf8",
      env: {
        PATH: bin + ":" + process.env.PATH,
        GBB_HOME: home,
        BOX_TEST_STATE: expectedCalls[0] === "serve" ? "Running" : "NeedsLogin",
        BOX_TEST_JOIN: String(joinStatus),
        BOX_TEST_SERVE: String(serveStatus),
      },
    });
    assert.equal(result.status, expectedStatus, result.stderr);
    assert.deepEqual(readFileSync(join(home, "calls"), "utf8").trim().split("\n"), expectedCalls);
    assert.equal(existsSync(key), keepsKey);
    if (keepsKey) assert.equal(readFileSync(key, "utf8"), "offline-key");
    if (enrolled) assert.match(result.stdout, /tailscale join failed\ntailscale serve unavailable/);
  });
}
