import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  heartbeatDelay,
  heartbeatResult,
  heartbeatSettings,
  heartbeatTailnetState,
  sendHeartbeat,
} from "../box/broker.mjs";

const digest = (text) => createHash("sha256").update(text).digest("hex");
const release = {
  commit: "7508f60af76104d31450f3b599138d0581ea8179",
  upSha256: digest("up"),
  brokerSha256: digest("broker"),
};

test("the sandbox heartbeat proves both installed script hashes and uses its scoped bearer", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "grok-box-heartbeat-"));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const broker = join(home, "broker.mjs");
  const config = {
    url: "https://grok-box.test/box/health",
    token: "heartbeat-only-test",
    release,
  };
  writeFileSync(join(home, "up.sh"), "up");
  writeFileSync(broker, "broker");
  writeFileSync(join(home, "heartbeat.json"), JSON.stringify(config));
  assert.deepEqual(heartbeatSettings(home, broker), config);
  assert.equal(
    await sendHeartbeat(config, false, "offline", async (input, init) => {
      const request = new Request(input, init);
      assert.equal(request.url, config.url);
      assert.equal(request.redirect, "error");
      assert.equal(request.headers.get("authorization"), "Bearer heartbeat-only-test");
      assert.deepEqual(await request.json(), { release, brokerHealthy: false, tailnet: "offline" });
      return new Response(null, { status: 204 });
    }),
    true,
  );
  writeFileSync(broker, "changed");
  assert.equal(heartbeatSettings(home, broker), null);
  writeFileSync(broker, "broker");
  writeFileSync(join(home, "up.sh"), "changed");
  assert.equal(heartbeatSettings(home, broker), null);
});

test("a broker distinguishes Tailscale online, explicit logout and unknown state", () => {
  assert.equal(
    heartbeatTailnetState({ BackendState: "Running", Self: { Online: true } }),
    "online",
  );
  assert.equal(heartbeatTailnetState({ BackendState: "NeedsLogin" }), "offline");
  assert.equal(
    heartbeatTailnetState({ BackendState: "Running", Self: { Online: false } }),
    "unknown",
  );
  assert.equal(heartbeatTailnetState({ BackendState: "Stopped" }), "unknown");
  assert.equal(heartbeatTailnetState(null), "unknown");
});

test("retired heartbeat stops while refusal delays are bounded", async () => {
  const config = { url: "https://grok-box.test/box/health", token: "fixture", release };
  const read = (status) =>
    heartbeatResult(config, true, "online", async () => new Response(null, { status }));
  assert.equal(await read(410), "retired");
  assert.equal(await read(503), "refused");
  assert.equal(heartbeatDelay(0), 20_000);
  assert.equal(heartbeatDelay(1), 40_000);
  assert.equal(heartbeatDelay(100), 900_000);
});
