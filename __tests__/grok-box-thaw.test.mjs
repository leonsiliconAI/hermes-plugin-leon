import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import { BUILD, createBroker, settings, tailnetKeeper } from "../grok_box_browser/box/broker.mjs";

/** A stand-in tailscaled, and a clock the test moves. */
function world({ running = true, ready = true } = {}) {
  const calls = [];
  const state = { clock: 1_000_000, running, starting: null };
  const tailscaled = {
    pid: () => (state.running ? 4242 : 0),
    async stop(pid) {
      calls.push(`stop ${pid}`);
      state.running = false;
    },
    start() {
      calls.push("start");
      state.running = true;
    },
    ready() {
      calls.push("ready");
      state.starting = Promise.withResolvers();
      return state.starting.promise;
    },
  };
  const keeper = tailnetKeeper("/nowhere", 9400, { now: () => state.clock, tailscaled });
  /** One timer tick, `ms` after the last. */
  const tick = (ms = 1_000) => {
    state.clock += ms;
    return keeper.tick();
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  /** Lets the start under way reach its wait, then ends the wait. */
  const finish = async () => {
    await settle();
    state.starting.resolve(ready);
    await settle();
  };
  return { calls, state, keeper, tick, finish };
}

test("a thaw replaces tailscaled at once, and a steady clock leaves it alone", async () => {
  const w = world();
  for (let i = 0; i < 60; i++) assert.equal(w.tick(), null);
  assert.deepEqual(w.calls, []);

  // The sandbox was frozen for 27 seconds: the next tick comes 28 seconds after the last.
  const replacing = w.tick(28_000);
  await w.finish();
  await replacing;
  assert.deepEqual(w.calls, ["stop 4242", "start", "ready"]);
  assert.equal(w.keeper.vitals.thaws, 1);
  assert.equal(w.keeper.vitals.lastThawAt, w.state.clock);
  assert.equal(w.keeper.vitals.tailscaledStarts, 1);
  assert.equal(w.keeper.vitals.lastStartMs, 0);

  assert.equal(w.tick(), null);
  assert.equal(w.tick(5_500), null, "a slow tick is not a thaw");
  assert.equal(w.calls.length, 3);
});

test("a thaw during a start is followed by one more start", async () => {
  const w = world();
  void w.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(w.calls, ["stop 4242", "start", "ready"]);
  // Frozen twice more while the first start waits: its connections are dead again.
  void w.tick(30_000);
  void w.tick(30_000);
  assert.equal(w.calls.length, 3);
  await w.finish();
  assert.deepEqual(w.calls.slice(3), ["stop 4242", "start", "ready"]);
  await w.finish();
  assert.equal(w.calls.length, 6);
  assert.equal(w.keeper.vitals.thaws, 3);
  assert.equal(w.keeper.vitals.tailscaledStarts, 2);
});

test("a tailscaled that stays gone is started, and one up.sh is starting is not", async () => {
  const w = world({ running: false });
  for (let i = 0; i < 14; i++) assert.equal(w.tick(), null);
  // up.sh brought it up within the wait.
  w.state.running = true;
  assert.equal(w.tick(), null);
  w.state.running = false;
  for (let i = 0; i < 14; i++) assert.equal(w.tick(), null);
  const starting = w.tick();
  await w.finish();
  await starting;
  assert.deepEqual(w.calls, ["start", "ready"]);
});

test("a tailscaled that never comes online is tried again at the next thaw, not in a loop", async () => {
  const w = world({ ready: false });
  void w.tick(40_000);
  await w.finish();
  for (let i = 0; i < 30; i++) w.tick();
  assert.equal(w.keeper.vitals.tailscaledStarts, 1);
});

test("/health names the broker's build and the keeper's counts, without a token", async (t) => {
  const broker = createBroker(settings({ GBB_HOME: "/nowhere" }), {
    token: "t".repeat(32),
    state: { tasks: {} },
    log() {},
    vitals: () => ({ startedAt: 7, thaws: 3, lastThawAt: 9, tailscaledStarts: 4, lastStartMs: 2 }),
  });
  await new Promise((resolve) => broker.server.listen(0, "127.0.0.1", resolve));
  t.after(() => broker.server.close());
  const health = await fetch(`http://127.0.0.1:${broker.server.address().port}/health`);
  assert.match(BUILD, /^[0-9a-f]{12}$/);
  assert.deepEqual(await health.json(), {
    ok: true,
    version: "1.2.0",
    build: BUILD,
    running: 0,
    max: 6,
    startedAt: 7,
    thaws: 3,
    lastThawAt: 9,
    tailscaledStarts: 4,
    lastStartMs: 2,
  });
});

test("the broker's source keeps the marker beeperd's keeper looks for before it upgrades a box", () => {
  // apps/beeperd/internal/grokrelay/box.go, buildMarker: a broker.mjs without it never names a build.
  const source = fs.readFileSync(
    new URL("../grok_box_browser/box/broker.mjs", import.meta.url),
    "utf8",
  );
  assert.ok(source.includes("build: BUILD"));
});
