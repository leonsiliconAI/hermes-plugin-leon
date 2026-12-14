#!/usr/bin/env node
// grok-box-browser broker: one Chrome per task in Leon's Grok Bot cloud computer, which Hermes drives
// over the tailnet through Chrome's DevTools protocol. See ../README.md.
//
// Runs on Node 22+ or Bun with no dependencies. It listens on loopback only; `tailscale serve`
// carries the tailnet port to it.

import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const VERSION = "1.11.0";
/** The start of this file's sha256. up.sh compares it with /health to restart an older broker. */
export const BUILD = (() => {
  try {
    const file = fs.readFileSync(fileURLToPath(import.meta.url));
    return createHash("sha256").update(file).digest("hex").slice(0, 12);
  } catch {
    return "";
  }
})();
const TASK = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SECRET_PATH = /^\/s\/([A-Za-z0-9_-]{24})(\/.*)?$/;
const RECONNECT_PATH = /^\/r\/([A-Za-z0-9_-]{24})\/devtools\/browser\/current$/;
const ACTION_ID = /^[A-Za-z0-9_-]{8,64}$/;
const ACTIONS = [
  "tabs",
  "navigate",
  "snapshot",
  "click",
  "type",
  "press",
  "new_tab",
  "close_tab",
  "logins",
  "screenshot",
];
/** A site for `logins`: a host name of at least two labels, lower case. */
const SITE = /^(?=.{1,253}$)[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const KEY_CODES = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Escape: 27,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
};
// How long one action may take in Chrome, how long its result is kept for the caller to collect,
// and the longest a request waits for it.
const actionLimitMs = 45_000;
const actionKeepMs = 10 * 60_000;
const actionWaitMs = 25_000;
const heartbeatEveryMs = 20_000;

export function heartbeatSettings(home, brokerPath) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(home, "heartbeat.json"), "utf8"));
    const url = new URL(config.url);
    const release = config.release;
    const hash = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    if (
      url.protocol !== "https:" ||
      url.pathname !== "/box/health" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      typeof config.token !== "string" ||
      !config.token ||
      !/^[a-f0-9]{40}$/.test(release.commit) ||
      release.upSha256 !== hash(path.join(path.dirname(brokerPath), "up.sh")) ||
      release.brokerSha256 !== hash(brokerPath)
    )
      return null;
    return {
      url: url.href,
      token: config.token,
      release,
      ...(config.installation ? { installation: config.installation } : {}),
    };
  } catch {
    return null;
  }
}

export function heartbeatTailnetState(status) {
  if (status?.BackendState === "Running" && status.Self?.Online === true) return "online";
  if (status?.BackendState === "NeedsLogin") return "offline";
  return "unknown";
}

function tailnetProof(home) {
  return new Promise((resolve) => {
    const tailnet = path.join(home, "tailscale");
    execFile(
      path.join(tailnet, "bin", "tailscale"),
      [`--socket=${path.join(tailnet, "tailscaled.sock")}`, "status", "--json", "--peers=false"],
      { timeout: 2_000, maxBuffer: 1_048_576 },
      (error, stdout) => {
        // Tailscale can exit nonzero while returning the explicit NeedsLogin state.
        if (error && (error.killed || error.signal || typeof error.code !== "number")) {
          resolve("unknown");
          return;
        }
        try {
          resolve(heartbeatTailnetState(JSON.parse(stdout)));
        } catch {
          resolve("unknown");
        }
      },
    );
  });
}

export async function heartbeatResult(config, brokerHealthy, tailnet, send = fetch) {
  const response = await send(config.url, {
    method: "POST",
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      release: config.release,
      brokerHealthy,
      tailnet,
      ...(config.installation ? { installation: config.installation, sampledAt: Date.now() } : {}),
    }),
    signal: AbortSignal.timeout(5_000),
    redirect: "error",
  });
  await response.body?.cancel();
  return response.status === 204 ? "accepted" : response.status === 410 ? "retired" : "refused";
}

export async function sendHeartbeat(config, brokerHealthy, tailnet, send = fetch) {
  return (await heartbeatResult(config, brokerHealthy, tailnet, send)) === "accepted";
}

export function heartbeatDelay(failures) {
  return Math.min(15 * 60_000, heartbeatEveryMs * 2 ** Math.min(6, failures));
}

// A wall clock this far ahead of a one-second timer means the sandbox was frozen and thawed.
const thawGapMs = 5_000;
const keeperEveryMs = 1_000;
// A caller that is using the box says how long the keeper should wait for its next call. This is
// the longest it may ask for. For a caller that stays silent tailscaled is replaced once a minute,
// three times: after that the caller has gone, or is cut off on its own side.
const holdLimitMs = 60_000;
const silentEveryMs = 60_000;
const silentTries = 3;
// After a new tailscaled the caller's own has to find it again, which took 2 to 3 seconds
// (2026-12-08). It is given this long before its silence counts.
const startGraceMs = 30_000;
// up.sh may be starting tailscaled at this moment: only one that stays gone is started again.
const missingTicks = 15;

/** tailscaled's command line. up.sh starts it the same way on a first run: keep the two alike. */
function tailscaledArgs(tailnet) {
  return [
    "--tun=userspace-networking",
    `--statedir=${path.join(tailnet, "state")}`,
    `--socket=${path.join(tailnet, "tailscaled.sock")}`,
    "--port=0",
  ];
}

/** The box's own tailscaled as the keeper sees it: find, stop, start, and wait for it. */
function tailscaledProcess(home, port, log) {
  const tailnet = path.join(home, "tailscale");
  const pidFile = path.join(tailnet, "tailscaled.pid");
  const binary = path.join(tailnet, "bin", "tailscaled");
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  function alive(pid) {
    try {
      // A recycled pid belongs to another program: never signal one that is not tailscaled.
      return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[0] === binary;
    } catch {
      return false;
    }
  }
  return {
    pid() {
      try {
        const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
        if (Number.isSafeInteger(pid) && pid > 1 && alive(pid)) return pid;
      } catch {}
      // The pid file is gone or stale: a second tailscaled on the same state would only fail.
      try {
        for (const name of fs.readdirSync("/proc"))
          if (/^\d+$/.test(name) && alive(Number(name))) return Number(name);
      } catch {}
      return 0;
    },
    async stop(pid) {
      for (const [signal, waitMs] of [
        ["SIGTERM", 3_000],
        ["SIGKILL", 2_000],
      ]) {
        try {
          process.kill(pid, signal);
        } catch {}
        for (const until = Date.now() + waitMs; Date.now() < until; await pause(100))
          if (!alive(pid)) return;
      }
    },
    start() {
      fs.mkdirSync(path.join(home, "logs"), { recursive: true });
      const output = fs.openSync(path.join(home, "logs", "tailscaled.log"), "a");
      try {
        const child = spawn(binary, tailscaledArgs(tailnet), {
          detached: true,
          stdio: ["ignore", output, output],
        });
        child.on("error", (error) =>
          log("warn", "tailscaled did not start", { error: error.code }),
        );
        child.unref();
        if (child.pid) fs.writeFileSync(pidFile, String(child.pid), { mode: 0o600 });
      } finally {
        fs.closeSync(output);
      }
    },
    async ready(timeoutMs = 20_000) {
      for (const until = Date.now() + timeoutMs; Date.now() < until; await pause(500))
        if ((await tailnetProof(home)) === "online") break;
      // tailscaled keeps what it serves in its state. Publishing the port again costs nothing, and
      // a box whose port is not served can be reached by nobody.
      const served = await new Promise((resolve) =>
        execFile(
          path.join(tailnet, "bin", "tailscale"),
          [
            `--socket=${path.join(tailnet, "tailscaled.sock")}`,
            ...["serve", "--bg", `--tcp=${port}`, `tcp://127.0.0.1:${port}`],
          ],
          { timeout: 10_000 },
          (error) => resolve(!error),
        ),
      );
      return served && (await tailnetProof(home)) === "online";
    },
  };
}

/**
 * Keeps the box reachable over the tailnet. Grok Bot hibernates its sandbox every two and a half
 * minutes unless a bot is running, and a freeze leaves the connections tailscaled held dead, which
 * it takes minutes to notice (measured 2026-12-08: 289 thaws in 14 hours, median 83 s each without
 * a relay connection). A new tailscaled connects in seconds, so the keeper replaces it after every
 * thaw, and starts one whenever none is running.
 *
 * Nothing the box can ask from inside tells whether others still reach it. On 2026-12-08 a
 * tailscaled that got an answer to `tailscale ping` from its peers was out of their reach for
 * fifteen minutes: the answer to a ping comes back over the connection the ping opened. Only a call
 * that arrives proves the way in. So a caller that is using the box says when its next call is due
 * (`hold`), and the keeper replaces tailscaled when that call does not come: at most once a minute,
 * and three times for a caller that stays silent. That covers a freeze too short to see, and a
 * tailscaled that failed without one.
 *
 * Call `tick` every `keeperEveryMs`.
 */
export function tailnetKeeper(home, port, deps = {}) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  const tailscaled = deps.tailscaled ?? tailscaledProcess(home, port, log);
  // lastStartMs: how long the last start took to come online, the box's time out of reach after a thaw.
  // silences: how often tailscaled was replaced because a caller's next call did not come.
  const vitals = {
    thaws: 0,
    lastThawAt: null,
    tailscaledStarts: 0,
    lastStartMs: null,
    silences: 0,
  };
  let last = now();
  let working = null;
  let queued = null;
  let missing = 0;
  // A caller's next call is due by heldUntil, holdMs after its last one. 0: nobody is waited for.
  let heldUntil = 0;
  let holdMs = 0;
  let silentAt = -Infinity;
  let silentRuns = 0;

  async function replace(reason) {
    const began = now();
    const pid = tailscaled.pid();
    if (pid) await tailscaled.stop(pid);
    tailscaled.start();
    vitals.tailscaledStarts++;
    const ready = await tailscaled.ready();
    vitals.lastStartMs = now() - began;
    log(ready ? "info" : "warn", "tailscaled started", { reason, ready, ms: vitals.lastStartMs });
  }

  function request(reason) {
    // A thaw during a start leaves that start's connections dead too: start once more after it.
    if (working) queued = reason;
    else
      working = replace(reason)
        .catch((error) => log("warn", "tailscaled start failed", { reason, error: String(error) }))
        .finally(() => {
          working = null;
          // Nobody could call during the start: the caller's time begins again.
          if (heldUntil) heldUntil = now() + Math.max(holdMs, startGraceMs);
          const next = queued;
          queued = null;
          if (next) request(next);
        });
    return working;
  }

  function tick() {
    const gap = now() - last - keeperEveryMs;
    last = now();
    if (gap > thawGapMs) {
      vitals.thaws++;
      vitals.lastThawAt = last;
      missing = 0;
      // A caller that is using the box keeps waking it: after a freeze this long none is waited for.
      if (gap > holdLimitMs) heldUntil = 0;
      try {
        deps.thawed?.();
      } catch {}
      return request(`thawed after ${Math.round(gap / 1000)} s`);
    }
    if (working) return working;
    if (heldUntil && last > heldUntil && last - silentAt >= silentEveryMs) {
      silentAt = last;
      vitals.silences++;
      if (++silentRuns >= silentTries) heldUntil = 0;
      return request("its caller went silent");
    }
    missing = tailscaled.pid() ? 0 : missing + 1;
    if (missing < missingTicks) return null;
    missing = 0;
    return request("not running");
  }

  return {
    tick,
    vitals,
    /** A caller's next call is due within `forMs`. 0: it is leaving, and none is due. */
    hold(forMs) {
      holdMs = Math.max(0, Math.min(holdLimitMs, Math.trunc(Number(forMs) || 0)));
      heldUntil = holdMs ? now() + holdMs : 0;
      silentRuns = 0;
      return holdMs;
    },
    held: () => heldUntil !== 0,
  };
}

export function settings(env = process.env) {
  const home = env.GBB_HOME || "/workspace/hermes-browsers";
  const number = (name, fallback) => {
    const value = Number(env[name] ?? fallback);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  return {
    home,
    port: number("GBB_PORT", 9400),
    max: number("GBB_MAX_BROWSERS", 6),
    idleMs: number("GBB_IDLE_MINUTES", 30) * 60_000,
    retainMs: number("GBB_RETAIN_DAYS", 7) * 86_400_000,
    unusedMs: number("GBB_UNUSED_DAYS", 30) * 86_400_000,
    seed: env.GBB_COOKIE_SEED || "/home/box/sand-data/chrome-cookie-seed.json",
    chrome: env.GBB_CHROME || "/usr/bin/google-chrome",
    xvfb: env.GBB_XVFB || "/usr/bin/Xvfb",
    headless: env.GBB_HEADLESS === "1",
    displayBase: number("GBB_DISPLAY_BASE", 100),
    cdpBase: number("GBB_CDP_BASE", 9401),
    // The loopback port of the proxy the Chromes browse through, or 0 for none.
    proxyPort: env.GBB_PROXY_PORT === "0" ? 0 : number("GBB_PROXY_PORT", 9399),
    tokenFile: env.GBB_TOKEN_FILE || path.join(home, "token"),
  };
}

/** A cookie from Grok Bot's seed file (Chrome's `Network.Cookie` shape) as a `Storage.setCookies` param. */
export function cookieParam(cookie, now = Date.now() / 1000) {
  if (!cookie || typeof cookie.name !== "string" || typeof cookie.domain !== "string") return null;
  const expiring = !cookie.session && typeof cookie.expires === "number" && cookie.expires > 0;
  if (expiring && cookie.expires < now) return null;
  const param = {
    name: cookie.name,
    value: typeof cookie.value === "string" ? cookie.value : "",
    domain: cookie.domain,
    path: cookie.path || "/",
    secure: Boolean(cookie.secure),
    httpOnly: Boolean(cookie.httpOnly),
  };
  if (expiring) param.expires = cookie.expires;
  for (const key of ["sameSite", "priority", "sourceScheme", "partitionKey"])
    if (cookie[key] !== undefined) param[key] = cookie[key];
  if (Number.isInteger(cookie.sourcePort)) param.sourcePort = cookie.sourcePort;
  return param;
}

export function seedCookies(text, now) {
  const data = JSON.parse(text);
  const list = Array.isArray(data) ? data : Array.isArray(data?.cookies) ? data.cookies : [];
  return list.map((cookie) => cookieParam(cookie, now)).filter(Boolean);
}

/**
 * Whether a browser sends this cookie to `site` or to a host under it: a cookie of the site, of a
 * host under it, or of a domain above it set for its subdomains (`.office.com` for
 * `outlook.office.com`; a host-only `office.com` cookie is not sent there).
 */
export function cookieOfSite(cookie, site) {
  const domain = cookie.domain.replace(/^\./, "").toLowerCase();
  return (
    domain === site ||
    domain.endsWith(`.${site}`) ||
    (cookie.domain.startsWith(".") && site.endsWith(`.${domain}`))
  );
}

/**
 * The `logins` action: Grok Bot's sign-ins as its browser holds them now, copied into a task's
 * Chrome that is already open. Grok Bot's browser saves its cookies to the seed file every few
 * seconds, and a new profile copies them once, so a login Grok Bot made after the task's Chrome
 * was seeded reaches it only this way. Answers how many cookies and which hosts, never a value.
 */
export async function importLogins(wsUrl, input, readSeed, now, apply = applyCookies) {
  const site = input.site?.toLowerCase();
  let seeded;
  try {
    seeded = seedCookies(readSeed(), now / 1000);
  } catch {
    // A parse error can quote the file, which holds cookie values: say nothing of it.
    throw new Error("Grok Bot's cookie file could not be read. Try logins again in a few seconds.");
  }
  const cookies = seeded.filter((cookie) => !site || cookieOfSite(cookie, site));
  if (!cookies.length)
    throw new Error(
      site
        ? `Grok Bot's browser holds no sign-in for ${site} yet. Ask Grok Bot to sign in to it (grok_bot_send), and call logins again once it says it is signed in.`
        : "Grok Bot's browser holds no sign-ins yet.",
    );
  const applied = await apply(wsUrl, cookies);
  if (!applied)
    throw new Error("Chrome took none of Grok Bot's sign-in cookies. Try logins again.");
  const hosts = [...new Set(cookies.map((cookie) => cookie.domain.replace(/^\./, "")))].sort();
  return { logins: applied, sites: hosts.slice(0, 40) };
}

/**
 * Chrome's /json answers name its own loopback address. Point them at this broker's path for the
 * session, as the client reached it, so a client follows them back through the tunnel.
 */
export function rewriteDiscovery(body, chromePort, publicHost, prefix) {
  const from = `127.0.0.1:${chromePort}/`;
  return body.split(from).join(`${publicHost}${prefix}/`);
}

/** The header block sent to Chrome for a proxied request: its own Host, no Origin (Chrome refuses one). */
export function upstreamHeaders(rawHeaders, chromePort) {
  const lines = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i];
    const lower = name.toLowerCase();
    if (lower === "origin" || lower === "authorization") continue;
    lines.push([name, lower === "host" ? `127.0.0.1:${chromePort}` : rawHeaders[i + 1]]);
  }
  return lines;
}

function bearerMatches(header, token) {
  if (!token || typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice(7));
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "upgrade",
];
const forwarded = (headers) =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => !HOP_BY_HOP.includes(name)));

/**
 * A host's addresses, IPv4 first. The proxy tries them one after another by itself, so a computer
 * without a route for IPv6 does not depend on the runtime trying the other family.
 */
async function addressesOf(host, lookup) {
  if (net.isIP(host)) return [host];
  let timer;
  const found = await Promise.race([
    lookup(host, { all: true }),
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("lookup timed out")), 5_000);
    }),
  ]).finally(() => clearTimeout(timer));
  const list = (Array.isArray(found) ? found : [found]).filter((entry) => entry?.address);
  const ordered = [...list.filter((e) => e.family !== 6), ...list.filter((e) => e.family === 6)];
  if (!ordered.length) throw new Error("no address");
  return ordered.slice(0, 6).map((entry) => entry.address);
}

/** One connection attempt: the connected socket, or null when it failed or took too long. */
function attempt(connect, address, port, track, ms) {
  return new Promise((resolve) => {
    let socket;
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!value) socket?.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => settle(null), ms);
    try {
      socket = track(connect({ host: address, port }));
    } catch {
      settle(null);
      return;
    }
    socket.once("connect", () => settle(socket));
    socket.on("error", () => settle(null));
    socket.once("close", () => settle(null));
  });
}

/**
 * The proxy on loopback that every Chrome here browses through. A thaw leaves each connection a
 * Chrome held to a site dead, and Chrome has no way to tell: a request on one waits ten seconds
 * where the site speaks HTTP/2, and for as long as TCP keeps trying where it does not (measured
 * 2026-12-08: 10.1 s for the site in use, 0.2 s for one never visited). Chrome's connection to this
 * proxy is loopback and lives through a freeze, so `drop` closes every one after a thaw and Chrome
 * opens new ones at its next request. It decrypts nothing: an HTTPS site is a tunnel of bytes.
 */
export function forwardProxy(deps = {}) {
  const connect = deps.connect ?? net.connect;
  const lookup = deps.lookup ?? dns.promises.lookup;
  const attemptMs = deps.attemptMs ?? 4_000;
  const sockets = new Set();
  const track = (socket) => {
    if (sockets.has(socket)) return socket;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    return socket;
  };

  // A site without TLS: Chrome sends the whole address, and the request is made again from here.
  const server = http.createServer(async (request, response) => {
    let url;
    try {
      url = new URL(request.url ?? "");
      if (url.protocol !== "http:") throw new Error("not HTTP");
    } catch {
      response.writeHead(400).end();
      return;
    }
    const name = url.hostname.replace(/^\[|\]$/g, "");
    let host = name;
    try {
      [host] = await addressesOf(name, lookup);
    } catch {
      response.writeHead(502).end();
      return;
    }
    if (response.destroyed) return;
    const upstream = http.request(
      {
        host,
        port: url.port || 80,
        method: request.method,
        path: url.pathname + url.search,
        headers: forwarded(request.headers),
        agent: false,
      },
      (answer) => {
        const headers = forwarded(answer.headers);
        delete headers["transfer-encoding"];
        response.writeHead(answer.statusCode ?? 502, answer.statusMessage, headers);
        answer.pipe(response);
        answer.on("error", () => response.destroy());
      },
    );
    upstream.on("socket", track);
    upstream.on("error", () => {
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end();
    });
    request.on("error", () => upstream.destroy());
    response.on("close", () => upstream.destroy());
    request.pipe(upstream);
  });
  server.on("connection", track);
  server.on("clientError", (_error, socket) => socket.destroy());

  // Everything else, HTTPS and WebSockets among it, is a tunnel to the host and port Chrome names.
  server.on("connect", async (request, client, head) => {
    const target = /^(?:\[([0-9a-fA-F:.]+)\]|([^:[\]\s]+)):(\d{1,5})$/.exec(request.url ?? "");
    if (!target || client.destroyed) {
      client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    client.on("error", () => client.destroy());
    let upstream = null;
    try {
      for (const address of await addressesOf(target[1] ?? target[2], lookup)) {
        if (client.destroyed) return;
        upstream = await attempt(connect, address, Number(target[3]), track, attemptMs);
        if (upstream) break;
      }
    } catch {}
    if (!upstream || client.destroyed) {
      upstream?.destroy();
      if (!client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      return;
    }
    const end = () => {
      client.destroy();
      upstream.destroy();
    };
    upstream.on("error", end);
    upstream.once("close", () => client.destroy());
    client.once("close", () => upstream.destroy());
    upstream.setNoDelay(true);
    client.setNoDelay(true);
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head?.length) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });

  return {
    server,
    /** Closes every connection, Chrome's side and the site's, and says how many there were. */
    drop() {
      const count = sockets.size;
      droppedAt = Date.now();
      for (const socket of sockets) socket.destroy();
      return count;
    },
    connections: () => sockets.size,
  };
}

/** When a proxy here last closed its connections: a page load cut by that is made once more. */
let droppedAt = 0;

/**
 * Whether the proxy on `proxyPort` carries a tunnel: no Chrome is sent through one that has not,
 * in this runtime and on this port, because a Chrome behind a proxy that fails reaches nothing.
 */
export function tunnelWorks(proxyPort, timeoutMs = 3_000) {
  return new Promise((resolve) => {
    const granted = "HTTP/1.1 200 Connection Established\r\n\r\n";
    const echo = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.pipe(socket);
    });
    let client;
    const done = (works) => {
      clearTimeout(timer);
      client?.destroy();
      echo.close();
      resolve(works);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    echo.on("error", () => done(false));
    echo.listen(0, "127.0.0.1", () => {
      const target = `127.0.0.1:${echo.address().port}`;
      let heard = "";
      client = net.connect(proxyPort, "127.0.0.1", () =>
        client.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`),
      );
      client.on("error", () => done(false));
      client.on("close", () => done(false));
      client.on("data", (chunk) => {
        heard += chunk;
        if (heard === granted) client.write("through");
        else if (heard === `${granted}through`) done(true);
        else if (!`${granted}through`.startsWith(heard)) done(false);
      });
    });
  });
}

/** Chrome and its X display for one task, started on demand. */
export function chromeLauncher(config, log) {
  return async function launch({ task, slot, profile }) {
    const display = config.displayBase + slot;
    const port = config.cdpBase + slot;
    const processes = [];
    let displayExit = null;
    function track(child) {
      const closed = new Promise((resolve) =>
        child.once("close", (code, signal) => resolve({ code, signal })),
      );
      child.on("error", (error) =>
        log("warn", "browser process failed", { task, error: error.code }),
      );
      processes.push({ child, closed });
      return closed;
    }
    // Chrome aborts when a D-Bus bus it is connected to goes away ("D-Bus connection was
    // disconnected. Aborting."), and the session bus here belongs to the sandbox's desktop, which
    // the provider restarts: every Chrome ended in the same instant, nine times from 2026-11-29 to
    // 2026-12-09. A Chrome that never connected to a bus has none to lose, and needs none.
    const env = {
      ...process.env,
      DBUS_SESSION_BUS_ADDRESS: "disabled:",
      DBUS_SYSTEM_BUS_ADDRESS: "disabled:",
    };
    if (!config.headless) {
      // A display a crashed run left behind keeps its lock file; Xvfb refuses to start over it.
      for (const lock of [`/tmp/.X${display}-lock`, `/tmp/.X11-unix/X${display}`])
        fs.rmSync(lock, { force: true });
      const xvfb = spawn(
        config.xvfb,
        [`:${display}`, "-screen", "0", "1920x1200x24", "-nolisten", "tcp", "-noreset"],
        { detached: true, stdio: "ignore" },
      );
      void track(xvfb).then((exit) => {
        displayExit = exit;
      });
      env.DISPLAY = `:${display}`;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    const args = [
      `--user-data-dir=${profile}`,
      "--remote-debugging-address=127.0.0.1",
      `--remote-debugging-port=${port}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--password-store=basic",
      "--disable-dev-shm-usage",
      "--window-size=1920,1200",
      "--start-maximized",
    ];
    if (config.headless) args.push("--headless=new");
    if (config.proxyServer) args.push(`--proxy-server=${config.proxyServer}`);
    args.push("about:blank");
    // What Chrome writes as it goes is the only word there is on why it went: keep it.
    const said = path.join(config.home, "logs", `chrome-${slot}.log`);
    let stderr = "ignore";
    try {
      fs.mkdirSync(path.dirname(said), { recursive: true });
      if ((fs.statSync(said, { throwIfNoEntry: false })?.size ?? 0) > 1_000_000)
        fs.renameSync(said, `${said}.1`);
      stderr = fs.openSync(said, "a", 0o600);
      fs.writeSync(stderr, `${RUN}${new Date().toISOString()} ${task}\n`);
    } catch {}
    const chrome = spawn(config.chrome, args, {
      detached: true,
      stdio: ["ignore", "ignore", stderr],
      env,
    });
    if (typeof stderr === "number") fs.closeSync(stderr);
    const exited = track(chrome);
    let stopping;
    function signal(name) {
      for (const { child } of processes) {
        if (!child.pid) continue;
        try {
          process.kill(-child.pid, name);
        } catch {}
      }
    }
    log("info", "chrome starting", { task, slot, display, port });
    return {
      port,
      display,
      stop() {
        if (stopping) return stopping;
        signal("SIGTERM");
        const timer = setTimeout(() => signal("SIGKILL"), 2000).unref();
        stopping = Promise.all(processes.map(({ closed }) => closed)).finally(() =>
          clearTimeout(timer),
        );
        return stopping;
      },
      exited,
      /** How the X display ended, if it has: a Chrome without one ends too. */
      displayExit: () => displayExit,
      /** The last lines Chrome wrote to stderr in this run. */
      lastWords() {
        try {
          const text = fs.readFileSync(said, "utf8");
          return text
            .slice(text.lastIndexOf(RUN) + RUN.length)
            .split("\n")
            .slice(1)
            .filter((line) => line.trim())
            .slice(-12)
            .map((line) => redact(line).slice(0, 200));
        } catch {
          return null;
        }
      },
    };
  };
}

const redact = (text) => text.replace(/[A-Za-z0-9_+=.~-]{24,}/g, "<redacted>");
/** Starts each run's part of a slot's Chrome log. */
const RUN = "\n=== ";

/**
 * What may tell why a Chrome ended by itself: the memory left, and the programs started in the
 * last two minutes. Grok Bot's own programs share the box, and one of them may have ended it.
 */
export function boxWitness(
  read = (file) => fs.readFileSync(file, "utf8"),
  list = () => fs.readdirSync("/proc"),
) {
  const witness = {};
  try {
    const available = /MemAvailable:\s+(\d+) kB/.exec(read("/proc/meminfo"));
    if (available) witness.memAvailableMb = Math.round(Number(available[1]) / 1024);
  } catch {}
  try {
    const uptime = Number(read("/proc/uptime").split(" ")[0]);
    const recent = [];
    for (const name of list()) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = read(`/proc/${name}/stat`);
        // A program's name may hold spaces and brackets: the other fields follow its last ")".
        // The 20th of them is its start, in hundredths of a second since boot.
        const started = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]) / 100;
        const age = uptime - started;
        if (!(age >= 0 && age < 120)) continue;
        const command = read(`/proc/${name}/cmdline`).split("\0").join(" ").trim();
        // Chrome's own helpers and this broker's tailscale calls come and go all the time.
        if (!command || / --type=|\/tailscale\/bin\//.test(command)) continue;
        recent.push(`${Math.round(age)}s ${redact(command).slice(0, 160)}`);
      } catch {}
    }
    witness.recent = recent.slice(-30);
  } catch {}
  return witness;
}

/** `Storage.setCookies` over Chrome's browser-level DevTools socket, in batches. */
export async function applyCookies(wsUrl, cookies, WebSocketImpl = globalThis.WebSocket) {
  if (!cookies.length) return 0;
  if (typeof WebSocketImpl !== "function") throw new Error("this runtime has no WebSocket client");
  const socket = new WebSocketImpl(wsUrl);
  let next = 0;
  let failure;
  let rejectOpen;
  const pending = new Map();
  const opened = new Promise((resolve, reject) => {
    socket.onopen = resolve;
    rejectOpen = reject;
  });
  function fail(message) {
    if (failure) return;
    failure = new Error(message);
    rejectOpen(failure);
    for (const settle of pending.values()) settle({ error: failure });
    pending.clear();
  }
  socket.onerror = () => fail("couldn't reach Chrome's DevTools socket");
  socket.onclose = () => fail("Chrome's DevTools socket closed during cookie setup");
  const timer = setTimeout(() => fail("Chrome cookie setup timed out"), 15_000);
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data));
    const settle = pending.get(message.id);
    if (!settle) return;
    pending.delete(message.id);
    settle(message);
  };
  const send = (method, params) =>
    new Promise((resolve, reject) => {
      if (failure) return reject(failure);
      const id = ++next;
      pending.set(id, (message) =>
        message.error ? reject(new Error(message.error.message)) : resolve(message.result),
      );
      socket.send(JSON.stringify({ id, method, params }));
    });
  let applied = 0;
  try {
    await opened;
    for (let start = 0; start < cookies.length; start += 200) {
      const batch = cookies.slice(start, start + 200);
      try {
        await send("Storage.setCookies", { cookies: batch });
        applied += batch.length;
      } catch {
        if (failure) throw failure;
        // One malformed cookie fails the whole batch: retry it one cookie at a time.
        for (const cookie of batch) {
          try {
            await send("Storage.setCookies", { cookies: [cookie] });
            applied += 1;
          } catch {}
          if (failure) throw failure;
        }
      }
    }
  } finally {
    clearTimeout(timer);
    socket.close();
  }
  return applied;
}

async function waitForChrome(port, timeoutMs = 30_000, fetchImpl = fetch) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetchImpl(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return await response.json();
    } catch {}
    if (Date.now() > deadline) throw new Error(`Chrome didn't open its DevTools port ${port}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

function refusal(message) {
  return Object.assign(new Error(message), { status: 400 });
}

/**
 * Refuses an action Chrome must not be given. The Paperclip plugin checks the same before it sends
 * one (apps/paperclip-plugin-leon/grok-box-action.ts): keep the two alike.
 */
export function checkAction(input) {
  if (!input || typeof input !== "object" || !ACTIONS.includes(input.action))
    throw refusal("Choose a supported browser action.");
  for (const name of ["tab_id", "url", "selector", "text", "key", "site"])
    if (input[name] !== undefined && typeof input[name] !== "string")
      throw refusal(`Pass ${name} as text.`);
  if ((input.text?.length ?? 0) > 100_000)
    throw refusal("Pass at most 100,000 characters of text.");
  if (input.action === "navigate" || (input.action === "new_tab" && input.url !== undefined)) {
    const url = URL.canParse(input.url ?? "") ? new URL(input.url) : null;
    if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password)
      throw refusal("Pass an HTTP or HTTPS URL without embedded credentials.");
  }
  if (input.action === "click" || input.action === "type") {
    if (!input.tab_id) throw refusal("Pass the tab_id from the snapshot or tab list.");
    const hasRef = Number.isSafeInteger(input.ref) && input.ref > 0;
    if ((input.ref !== undefined && !hasRef) || hasRef === Boolean(input.selector?.trim()))
      throw refusal("Pass either a snapshot ref or a CSS selector.");
    if (input.action === "type" && !input.text) throw refusal("Pass the text to type.");
  }
  if (input.action === "press" && !Object.hasOwn(KEY_CODES, input.key ?? ""))
    throw refusal(`Choose a key from ${Object.keys(KEY_CODES).join(", ")}.`);
  if (input.action === "close_tab" && !input.tab_id) throw refusal("Pass the tab_id to close.");
  if (input.action === "logins" && input.site !== undefined && !SITE.test(input.site.toLowerCase()))
    throw refusal("Pass site as a host name, such as utoronto.ca or outlook.office.com.");
}

/** One connection to a Chrome's browser-level DevTools socket. `command` rejects once it is gone. */
function devtools(wsUrl, WebSocketImpl = globalThis.WebSocket) {
  if (typeof WebSocketImpl !== "function") throw new Error("this runtime has no WebSocket client");
  const socket = new WebSocketImpl(wsUrl);
  const pending = new Map();
  const listeners = new Map();
  let next = 0;
  let failure;
  let sessionId;
  const { promise: opened, resolve: open, reject: refuse } = Promise.withResolvers();
  opened.catch(() => {});
  function fail(message) {
    if (failure) return;
    failure = new Error(message);
    refuse(failure);
    for (const settle of pending.values()) settle({ error: failure });
    pending.clear();
  }
  socket.onopen = () => open();
  socket.onerror = () => fail("Chrome's DevTools socket could not be reached.");
  socket.onclose = () => fail("Chrome closed its DevTools socket during the action.");
  socket.onmessage = (event) => {
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (message.method) {
      try {
        listeners.get(message.method)?.(message.params ?? {});
      } catch {}
      return;
    }
    const settle = pending.get(message.id);
    if (!settle) return;
    pending.delete(message.id);
    settle(message);
  };
  return {
    opened,
    /** Calls `handler` with the parameters of each event of this kind Chrome sends. */
    on(method, handler) {
      listeners.set(method, handler);
    },
    /** Sends the commands that follow to one tab. */
    attach(id) {
      sessionId = id;
    },
    command(method, params) {
      return new Promise((resolve, reject) => {
        if (failure) return reject(failure);
        const id = ++next;
        pending.set(id, (message) =>
          message.error ? reject(new Error(message.error.message)) : resolve(message.result),
        );
        socket.send(JSON.stringify({ id, method, params, sessionId }));
      });
    },
    close(message = "The DevTools socket was closed.") {
      fail(message);
      try {
        socket.close();
      } catch {}
    },
  };
}

/**
 * Run on the element about to be clicked: counts the mouse events that reach its page, so a click
 * Chrome accepted and the page never got can be told from one that arrived. (Seen in the cloud
 * computer on 2026-12-08: a click sent in the instant after a thaw was answered and did nothing.)
 * `active` is Chrome's own record of input in the last seconds, which a page cannot hide by
 * stopping the events before they reach these listeners.
 */
const WATCH_CLICK = `function () {
  const view = this.ownerDocument.defaultView;
  const types = ["mousedown", "mouseup", "click"];
  const seen = { mousedown: 0, mouseup: 0, click: 0 };
  const disabled = Boolean(this.closest && this.closest(":disabled"));
  const note = (event) => { if (event.isTrusted) seen[event.type] += 1; };
  for (const type of types) view.addEventListener(type, note, true);
  return {
    read: () => ({ ...seen, disabled, active: Boolean(view.navigator.userActivation && view.navigator.userActivation.isActive) }),
    stop: () => { for (const type of types) view.removeEventListener(type, note, true); return true; },
  };
}`;

/** Carries what a repeated click saw out of the action, where the agent's answer does not show it. */
export const CLICK_REPEATED = Symbol("click repeated");

/**
 * Whether a click that Chrome accepted has not reached the page, in part or at all: no click
 * event, and the press or the release missing. A disabled control receives nothing by design,
 * and a page that Chrome says had input is not clicked again whatever its listeners saw.
 */
export function clickMissing(seen) {
  if (!seen || seen.disabled || seen.click > 0) return false;
  if (seen.mousedown > 0) return seen.mouseup === 0;
  return !seen.active;
}

/** How long after a click or a key the page is watched for what it sends to a site. */
const SENT_WATCH_MS = 250;
const READS = /^(?:GET|HEAD|OPTIONS)$/i;
/** Requests a browser makes by itself or for statistics: not what a click meant to send. */
const QUIET = new Set(["Ping", "CSPViolationReport", "Preflight"]);

/**
 * Starts noting what the tab sends to sites that is not a plain read: a request other than GET
 * (a form, a save, a payment) or a WebSocket message. The function it returns waits until
 * `SENT_WATCH_MS` after `since` and gives what was noted, as "POST host" lines. An action that
 * sent something is not carried out a second time when the sandbox comes back without it: the
 * site may have had it once already. Without events (a Chrome that refuses or does not answer)
 * it notes nothing and does not wait.
 */
async function sends(command, on) {
  const sent = [];
  const note = (line) => {
    if (sent.length < 4 && !sent.includes(line)) sent.push(line);
  };
  // A Chrome that does not answer this is clicked all the same, a second later.
  const watching =
    typeof on === "function" &&
    (await Promise.race([
      command("Network.enable").then(
        () => true,
        () => false,
      ),
      new Promise((resolve) => setTimeout(resolve, 1_000, false)),
    ]));
  if (watching) {
    on("Network.requestWillBeSent", ({ request, type }) => {
      if (!request?.method || READS.test(request.method) || QUIET.has(type)) return;
      const host = URL.canParse(request.url ?? "") ? new URL(request.url).host : "";
      note(`${String(request.method).toUpperCase().slice(0, 10)} ${host.slice(0, 80) || "a site"}`);
    });
    on("Network.webSocketFrameSent", () => note("a WebSocket message"));
  }
  return async (since) => {
    const left = watching ? SENT_WATCH_MS - (Date.now() - since) : 0;
    if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
    return sent.length ? { sent: [...sent] } : {};
  };
}

/**
 * What a snapshot showed, in a few characters: every element's ref, role and name, in order. Two
 * snapshots with the same sum gave the same refs to the same elements.
 */
export function snapshotSum(snapshot) {
  return createHash("sha256")
    .update(JSON.stringify(snapshot.map(({ ref, role, name }) => [ref, role, name ?? ""])))
    .digest("hex")
    .slice(0, 16);
}

async function actionElement(command, input) {
  if (input.ref !== undefined) return { backendNodeId: input.ref };
  const { root } = await command("DOM.getDocument");
  const { nodeIds } = await command("DOM.querySelectorAll", {
    nodeId: root.nodeId,
    selector: input.selector,
  });
  if (nodeIds.length !== 1)
    throw new Error(
      `The CSS selector matched ${nodeIds.length} elements. Use a unique selector or a fresh ref.`,
    );
  return { nodeId: nodeIds[0] };
}

async function tabAction(command, input, on) {
  switch (input.action) {
    // A picture of the tab as it is shown, for the agent to post where Leon can see it. Only the
    // part of the page in the window: a whole long page would be many times the size.
    case "screenshot": {
      await command("Page.bringToFront").catch(() => {});
      const { data } = await command("Page.captureScreenshot", { format: "jpeg", quality: 60 });
      if (typeof data !== "string" || !data)
        throw new Error("Chrome returned no picture of the tab.");
      return { image: data, format: "jpeg" };
    }
    case "navigate": {
      const started = Date.now();
      let { errorText } = await command("Page.navigate", { url: input.url });
      // The proxy closed every connection after a thaw while this page was on its way: once more.
      if (errorText && droppedAt >= started)
        ({ errorText } = await command("Page.navigate", { url: input.url }));
      if (errorText) throw new Error(errorText);
      return { requested_url: input.url };
    }
    // Not an agent's action (`checkAction` refuses it): after this program opened a page again,
    // it waits here until the page has loaded, as it had when the agent went on. Seen 2026-12-09:
    // the agent's snapshot right after a navigation carried out again showed an empty page.
    case "settle": {
      for (let tries = 30; tries > 0; tries--) {
        const { result } = await command("Runtime.evaluate", {
          expression: "document.readyState",
          returnByValue: true,
        }).catch(() => ({}));
        if (result?.value === "complete") break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return {};
    }
    case "snapshot": {
      const { nodes } = await command("Accessibility.getFullAXTree");
      const snapshot = nodes.flatMap(({ ignored, role, name, backendDOMNodeId }) => {
        if (ignored || !role?.value || role.value === "InlineTextBox") return [];
        if (!name?.value && ["none", "generic", "StaticText"].includes(role.value)) return [];
        return [{ role: role.value, name: name?.value?.slice(0, 300), ref: backendDOMNodeId }];
      });
      const offset = Math.max(0, Math.trunc(Number(input.offset) || 0));
      const end = offset + 100;
      return {
        snapshot: snapshot.slice(offset, end),
        next_offset: end < snapshot.length ? end : null,
        sum: snapshotSum(snapshot),
      };
    }
    case "click": {
      const target = await actionElement(command, input);
      await command("DOM.scrollIntoViewIfNeeded", target);
      const { object } = await command("DOM.resolveNode", target);
      const { result } = await command("Runtime.callFunctionOn", {
        objectId: object.objectId,
        functionDeclaration: `function () {
          const rect = this.getBoundingClientRect();
          const x = (Math.max(rect.left, 0) + Math.min(rect.right, innerWidth)) / 2;
          const y = (Math.max(rect.top, 0) + Math.min(rect.bottom, innerHeight)) / 2;
          const hit = this.getRootNode().elementFromPoint(x, y);
          if (this.ownerDocument.defaultView === this.ownerDocument.defaultView.top && this.contains(hit))
            return {x, y};
        }`,
        returnByValue: true,
      });
      if (!result.value) throw new Error("The element cannot be clicked. Take a fresh snapshot.");
      const position = { ...result.value, button: "left", clickCount: 1 };
      const press = () =>
        command("Input.dispatchMouseEvent", { type: "mousePressed", ...position });
      const release = () =>
        command("Input.dispatchMouseEvent", { type: "mouseReleased", ...position });
      // The page says what it received. Without a watcher (Chrome gave none) the click is sent once.
      const watcher = await command("Runtime.callFunctionOn", {
        objectId: object.objectId,
        functionDeclaration: WATCH_CLICK,
      }).then(
        (answer) => answer?.result?.objectId,
        () => undefined,
      );
      const ask = (name) =>
        command("Runtime.callFunctionOn", {
          objectId: watcher,
          functionDeclaration: `function () { return this.${name}(); }`,
          returnByValue: true,
        }).then(
          (answer) => answer?.result?.value ?? null,
          // The page has gone elsewhere, which the click did.
          () => null,
        );
      const sent = await sends(command, on);
      await press();
      await release();
      const released = Date.now();
      if (!watcher) return sent(released);
      let note;
      let first = await ask("read");
      if (clickMissing(first)) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        first = await ask("read");
      }
      if (clickMissing(first)) {
        if (!first.mousedown) await press();
        await release();
        note = { first, second: await ask("read") };
      } else if (first && !first.disabled && first.click === 0) {
        // Not sent again, since the page may have acted on the press. Kept for the log.
        note = { first };
      }
      await ask("stop");
      command("Runtime.releaseObject", { objectId: watcher }).catch(() => {});
      return { ...(note ? { [CLICK_REPEATED]: note } : {}), ...(await sent(released)) };
    }
    case "type":
      await command("DOM.focus", await actionElement(command, input));
      await command("Input.insertText", { text: input.text });
      return {};
    case "press": {
      const event = {
        key: input.key,
        code: input.key,
        windowsVirtualKeyCode: KEY_CODES[input.key],
      };
      const sent = await sends(command, on);
      await command("Input.dispatchKeyEvent", {
        type: "keyDown",
        ...event,
        text: input.key === "Enter" ? "\r" : undefined,
      });
      await command("Input.dispatchKeyEvent", { type: "keyUp", ...event });
      return sent(Date.now());
    }
    default:
      throw new Error("Choose a supported tab action.");
  }
}

/**
 * Runs one browser action over a DevTools connection of its own, which it closes: that detaches
 * from Chrome and leaves the tab open. The connection is loopback, so a frozen sandbox or a lost
 * tailnet connection stops no action halfway.
 */
// What an agent is told with its next action after its Chrome stopped without its asking.
/** How long an answered action's id is known: a caller names its last ones for half this long. */
const FINISHED_KEEP_MS = 12 * 3_600_000;

const LOST =
  "Chrome in the cloud computer stopped and has been started again since this task's last browser action. Its tabs are gone, and so is anything typed and not submitted. Logins are kept. Tab ids and refs from before no longer work: open the page again and take a fresh snapshot.";

/**
 * This process, to a caller: an action answered by another process is not one this one forgot.
 * It lives through a freeze, and so does not change when the computer comes back in an older state.
 */
const EPOCH = randomBytes(6).toString("hex");

/**
 * Actions that change the page, the tabs or the cookies: the ones carried out again when the
 * computer went back. `logins` sends nothing to a site, so it is always safe to carry out again.
 */
const CHANGES = new Set(["navigate", "click", "type", "press", "new_tab", "close_tab", "logins"]);

/**
 * Said with the first action after the computer came back in an older state. Measured 2026-12-09:
 * a hibernation takes its snapshot a few seconds before the computer stops, and an action answered
 * in between is undone by the thaw, in the page and in this program's memory alike.
 */
const wentBack = (actions) =>
  `The cloud computer came back from a pause as it was a few seconds earlier, before your last ${
    actions.length === 1 ? "action" : `${actions.length} actions`
  } (${actions.join(", ")}). ${
    actions.length === 1 ? "It has" : "They have"
  } been carried out again. If one sent something (a form, a message, a payment), check that it was not sent twice.`;

/**
 * A ref is an element id Chrome handed out for a snapshot. One from a snapshot the computer went
 * back over was never handed out in the Chrome that came back, or names another element there
 * (measured 2026-12-09: the first click after a page's first snapshot could not be carried out
 * again). So a ref is used only when its snapshot is known here, or was taken again and showed
 * the same.
 */
const STALE =
  "The snapshot this ref is from did not survive a pause of the cloud computer. Take a fresh snapshot, then go on.";

const SUM = /^[0-9a-f]{16}$/;

/** One "POST host" line of what an action sent, as a caller may say it. */
const SENT = /^[\w .:[\]-]{1,100}$/;

/**
 * Said when an action the computer went back over had sent something to a site: carried out
 * again, a form would be sent twice. `redone` are the actions before it that were carried out
 * again, `rest` the ones after it that were not either.
 */
const heldBack = (redone, held) =>
  `The cloud computer came back from a pause as it was a few seconds earlier${
    redone.length
      ? `. Of your last actions, the first ${redone.length} (${redone.join(", ")}) ${redone.length === 1 ? "was" : "were"} carried out again`
      : ""
  }. Your ${held.action} before the pause had sent data to a site (${held.sent.join(", ")}), so it was not carried out again${
    held.rest.length ? `, nor was what followed it (${held.rest.join(", ")})` : ""
  }: the page is as it was before that ${held.action}, and the site may already have what it sent. Take a snapshot and check whether it went through. Repeat it only if it did not.`;

const GONE =
  /No node (?:found )?(?:for|with) given (?:backend )?id|does not belong to the document|Could not find node with given id|Node is detached from document|Node does not have a layout object|Cannot find context with specified id/;

export async function runAction(wsUrl, input, WebSocketImpl, limitMs = actionLimitMs) {
  const chrome = devtools(wsUrl, WebSocketImpl);
  const command = (method, params) => chrome.command(method, params);
  const limit = setTimeout(
    () =>
      chrome.close(
        `Chrome did not finish the action in ${Math.round(limitMs / 1000)} seconds. Take a snapshot to see where the tab is.`,
      ),
    limitMs,
  );
  try {
    await chrome.opened;
    if (input.action === "new_tab") {
      const { targetId } = await command("Target.createTarget", {
        url: input.url ?? "about:blank",
      });
      return { tab_id: targetId };
    }
    const { targetInfos } = await command("Target.getTargets");
    const tabs = targetInfos
      .filter((target) => target.type === "page")
      .map(({ targetId, title, url }) => ({ tab_id: targetId, title, url }));
    if (input.action === "tabs") return { tabs };
    if (!input.tab_id && tabs.length > 1)
      throw new Error("More than one tab is open. Use tabs and pass the intended tab_id.");
    const tab = input.tab_id ? tabs.find((item) => item.tab_id === input.tab_id) : tabs[0];
    if (!tab) throw new Error("The tab is unavailable. List tabs or open one with new_tab.");
    if (input.action === "close_tab") {
      const { success } = await command("Target.closeTarget", { targetId: tab.tab_id });
      if (!success) throw new Error("Chrome did not close the tab.");
      return { tab_id: tab.tab_id };
    }
    const { sessionId } = await command("Target.attachToTarget", {
      targetId: tab.tab_id,
      flatten: true,
    });
    chrome.attach(sessionId);
    const on = (method, handler) => chrome.on(method, handler);
    const result = await tabAction(command, input, on).catch((error) => {
      // Chrome has several ways of saying that it no longer has the element. The agent needs one.
      if (GONE.test(String(error?.message)))
        throw new Error(
          "The element is no longer on the page or is not shown. Take a fresh snapshot.",
        );
      throw error;
    });
    return input.action === "navigate" ? { tab_id: tab.tab_id, ...result } : { ...tab, ...result };
  } finally {
    clearTimeout(limit);
    chrome.close();
  }
}

/**
 * What an action request says came before it, checked: at most sixteen earlier actions, each with
 * the snapshot its ref is from (`from`), what it showed as a snapshot (`sum`) or what it sent to
 * a site (`sent`), the snapshot the new action's own ref is from, and whether the caller only
 * asks (`ask`).
 */
function followed(body) {
  if (typeof body.epoch !== "string" || !Array.isArray(body.after)) return null;
  const id = (value) => (typeof value === "string" && ACTION_ID.test(value) ? value : undefined);
  const after = body.after.slice(-16).flatMap((earlier) => {
    if (!id(earlier?.id)) return [];
    try {
      checkAction(earlier.action);
    } catch {
      return [];
    }
    return [
      {
        id: earlier.id,
        action: earlier.action,
        from: id(earlier.from),
        sum: typeof earlier.sum === "string" && SUM.test(earlier.sum) ? earlier.sum : undefined,
        sent: Array.isArray(earlier.sent)
          ? earlier.sent.filter((line) => typeof line === "string" && SENT.test(line)).slice(0, 4)
          : [],
      },
    ];
  });
  return { epoch: body.epoch, after, from: id(body.from), ask: body.ask === true };
}

function readState(file) {
  try {
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    return state?.tasks && typeof state.tasks === "object" && !Array.isArray(state.tasks)
      ? state
      : { tasks: {} };
  } catch {
    return { tasks: {} };
  }
}

/**
 * The broker: task sessions, the janitor and the HTTP surface. `launch`, `seed`, `now` and `wait`
 * are injectable for tests.
 */
export function createBroker(config, deps = {}) {
  const log =
    deps.log ??
    ((level, message, fields = {}) =>
      process.stdout.write(
        JSON.stringify({ ts: new Date().toISOString(), level, message, ...fields }) + "\n",
      ));
  const now = deps.now ?? Date.now;
  const launch = deps.launch ?? chromeLauncher(config, log);
  const witness = deps.witness ?? (() => ({}));
  const wait = deps.waitForChrome ?? waitForChrome;
  const readSeed = deps.readSeed ?? (() => fs.readFileSync(config.seed, "utf8"));
  const apply = deps.applyCookies ?? applyCookies;
  const seed = deps.seed ?? (async (wsUrl) => apply(wsUrl, seedCookies(readSeed(), now() / 1000)));
  const browse = deps.act ?? runAction;
  const act = (wsUrl, input) =>
    input.action === "logins"
      ? importLogins(wsUrl, input, readSeed, now(), apply)
      : browse(wsUrl, input);
  const token = deps.token ?? fs.readFileSync(config.tokenFile, "utf8").trim();
  const stateFile = path.join(config.home, "state.json");
  const profiles = path.join(config.home, "profiles");
  const state = deps.state ?? readState(stateFile);
  // A broker before 1.5.0 stopped its Chromes at shutdown without a word. A task it used in its
  // last two minutes had one open.
  for (const entry of Object.values(state.tasks))
    if (!entry.retiredAt && now() - (entry.lastUsed ?? 0) < 120_000) entry.lostAt ??= now();
  const running = new Map(); // task -> session
  const bySecret = new Map(); // secret -> session
  const starting = new Map(); // task -> Promise<session>
  const stopping = new Map(); // task -> Promise of its old browser exiting
  const slots = new Set(); // occupied by a launch, a running browser, or a browser still exiting
  const reconnectTasks = new Map();
  const jobs = new Map(); // `${task}/${id}` -> an action that is running or whose result is kept
  const lines = new Map(); // task -> its last action: a task's actions run one at a time
  const finished = new Map(); // `${task}/${id}` -> when: answered actions, known longer than their results
  const misfit = new Map(); // `${task}/${id}` -> when: snapshots whose refs are not to be used, see `STALE`
  const removing = new Map(); // task -> its old profile being deleted, which a new one waits for
  for (const [task, entry] of Object.entries(state.tasks)) {
    if (
      TASK.test(task) &&
      /^[A-Za-z0-9_-]{24}$/.test(entry.reconnectSecret ?? "") &&
      !entry.retiredAt
    )
      reconnectTasks.set(entry.reconnectSecret, task);
  }

  function save() {
    if (deps.state) return;
    fs.mkdirSync(config.home, { recursive: true });
    const temporary = stateFile + ".tmp";
    fs.writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, stateFile);
  }

  function record(task) {
    if (!Object.hasOwn(state.tasks, task)) state.tasks[task] = { created: now(), lastUsed: now() };
    return state.tasks[task];
  }

  function touch(session) {
    session.lastActive = now();
  }

  function describe(session, reconnect) {
    const info = {
      task: session.task,
      ws: `/s/${session.secret}${session.wsPath}`,
      http: `/s/${session.secret}`,
      seeded: session.seeded,
    };
    if (reconnect) {
      const entry = record(session.task);
      if (!entry.reconnectSecret) {
        entry.reconnectSecret = randomBytes(18).toString("base64url");
        reconnectTasks.set(entry.reconnectSecret, session.task);
        save();
      }
      info.reconnect_ws = `/r/${entry.reconnectSecret}/devtools/browser/current`;
    }
    return info;
  }

  function revokeReconnect(entry) {
    if (!entry?.reconnectSecret) return;
    reconnectTasks.delete(entry.reconnectSecret);
    delete entry.reconnectSecret;
  }

  function stopTask(task, reason, reuseSlot = false) {
    const session = running.get(task);
    if (!session) return false;
    running.delete(task);
    bySecret.delete(session.secret);
    const stopped = (async () => session.handle.stop())().finally(() => {
      if (!reuseSlot) slots.delete(session.slot);
      stopping.delete(task);
    });
    stopping.set(task, stopped);
    const entry = record(task);
    entry.lastUsed = now();
    // The agent did not ask for this stop: its next action is told that its tabs are gone.
    if (reason !== "retired" && reason !== "requested") entry.lostAt = now();
    save();
    log("info", "chrome stopped", { task, reason });
    return stopped.then(() => true);
  }

  async function reserveSlot() {
    for (let slot = 0; slot < config.max; slot++) {
      if (slots.has(slot)) continue;
      slots.add(slot);
      return slot;
    }
    // Full: give the least recently used idle browser's slot to the new task.
    const idle = [...running.values()]
      .filter((session) => now() - session.lastActive > 120_000)
      .sort((a, b) => a.lastActive - b.lastActive)[0];
    if (!idle) return -1;
    await stopTask(idle.task, "evicted", true);
    return idle.slot;
  }

  async function start(task) {
    const slot = await reserveSlot();
    if (slot < 0) {
      const error = new Error(`all ${config.max} browsers are busy`);
      error.status = 503;
      throw error;
    }
    let handle;
    try {
      const profile = path.join(profiles, task);
      await removing.get(task);
      fs.mkdirSync(profile, { recursive: true });
      handle = await launch({ task, slot, profile });
      const version = await wait(handle.port);
      return await attach(task, slot, handle, version);
    } catch (error) {
      try {
        await handle?.stop();
      } finally {
        slots.delete(slot);
      }
      throw error;
    }
  }

  async function attach(task, slot, handle, version) {
    const entry = record(task);
    const wsUrl = String(version.webSocketDebuggerUrl || "");
    const wsPath = wsUrl.replace(/^ws:\/\/[^/]+/, "");
    if (!wsPath.startsWith("/devtools/browser/"))
      throw new Error("Chrome returned no browser endpoint");
    let seeded = 0;
    if (!entry.seededAt) {
      try {
        seeded = await seed(wsUrl);
        entry.seededAt = now();
        log("info", "profile seeded", { task, cookies: seeded });
      } catch (error) {
        log("warn", "couldn't seed the profile's cookies", { task, error: String(error) });
      }
    }
    const session = {
      task,
      slot,
      handle,
      port: handle.port,
      wsPath,
      seeded,
      secret: randomBytes(18).toString("base64url"),
      lastActive: now(),
    };
    delete entry.retiredAt;
    entry.lastUsed = now();
    save();
    running.set(task, session);
    bySecret.set(session.secret, session);
    handle.exited?.then((exit) => {
      if (running.get(task) !== session) return;
      // Nobody here stopped it: the log keeps what may tell why.
      log("warn", "chrome ended by itself", {
        task,
        code: exit?.code ?? null,
        signal: exit?.signal ?? null,
        display: handle.displayExit?.() ?? null,
        said: handle.lastWords?.() ?? null,
        ...witness(),
      });
      void stopTask(task, "chrome exited");
    });
    return session;
  }

  async function open(task, reconnect = false) {
    if (typeof task !== "string" || !TASK.test(task)) {
      const error = new Error("task must be lowercase letters, digits and hyphens");
      error.status = 400;
      throw error;
    }
    if (stopping.has(task)) await stopping.get(task);
    const current = running.get(task);
    if (current) {
      touch(current);
      record(task).lastUsed = now();
      return describe(current, reconnect);
    }
    if (!starting.has(task))
      starting.set(
        task,
        start(task).finally(() => starting.delete(task)),
      );
    return describe(await starting.get(task), reconnect);
  }

  async function closeTask(task, retire = false) {
    if (starting.has(task)) await starting.get(task).catch(() => {});
    const entry = Object.hasOwn(state.tasks, task) ? state.tasks[task] : null;
    if (!entry) return false;
    revokeReconnect(entry);
    if (retire) entry.retiredAt ??= now();
    const closed = stopTask(task, retire ? "retired" : "requested");
    save();
    await (closed || stopping.get(task));
    return retire || Boolean(closed);
  }

  /**
   * Starts the action `id` in the task's Chrome, or returns the one already started under that id.
   * The caller chooses the id and may send it again whenever an answer was lost: the action runs
   * once, and its result waits here to be collected.
   */
  /**
   * `follows` names the task's earlier actions the caller already has answers for, and the process
   * that gave them. One this process has no memory of was undone when the computer came back in an
   * older state: it is carried out again first, under its id, and the action's result says so.
   */
  function submit(task, id, input, follows) {
    const key = `${task}/${id}`;
    const known = jobs.get(key);
    if (known) return known;
    checkAction(input);
    const job = { state: "running", outcome: null, finishedAt: 0, done: null };
    jobs.set(key, job);
    job.done = (lines.get(task) ?? Promise.resolve()).then(async () => {
      // The task's Chrome stopped without its asking since its last action: this action's result
      // says so, once.
      let lost = false;
      let held = null;
      let failed = null;
      const redone = [];
      try {
        await open(task);
        const session = running.get(task);
        if (!session)
          throw new Error("Chrome stopped before the action ran. Try the action again.");
        const entry = record(task);
        lost = Boolean(entry.lostAt);
        if (lost) {
          delete entry.lostAt;
          save();
        }
        const chrome = `ws://127.0.0.1:${session.port}${session.wsPath}`;
        // A Chrome that stopped has lost its tabs: there is nothing to carry out again on.
        const mine = !lost && follows?.epoch === EPOCH;
        const known = (id) => jobs.has(`${task}/${id}`) || finished.has(`${task}/${id}`);
        const undone = mine ? follows.after.filter((earlier) => !known(earlier.id)) : [];
        // Whether a ref may be used: see `STALE`. A caller that does not say where a ref is from
        // is believed, unless the computer has just gone back.
        const fits = (from) =>
          !mine ||
          (from === undefined
            ? undone.length === 0
            : known(from) && !misfit.has(`${task}/${from}`));
        // A caller that asks by itself, with an action that changes nothing, whether the box
        // still has the task's last actions (`ask`): what can be carried out again is. What
        // cannot, or must not, stays unknown here with everything after it, so the agent's own
        // next action finds it and is the one that is told and kept back.
        const asked = follows?.ask === true && !CHANGES.has(input.action);
        let left = 0;
        for (const [index, earlier] of undone.entries()) {
          const kind = earlier.action.action;
          const mark = `${task}/${earlier.id}`;
          // An action that sent something to a site is not carried out a second time. Nothing
          // after it can be, nor after one that could not be carried out again: the page it
          // acted on is not there. It is known from here on, so no later action brings it back.
          const stopped = held ?? failed;
          const holds = Boolean(stopped) || (CHANGES.has(kind) && earlier.sent.length > 0);
          if (holds && asked) {
            left = undone.length - index;
            break;
          }
          const again = { state: "done", outcome: null, finishedAt: now(), done: null };
          jobs.set(mark, again);
          finished.set(mark, now());
          if (holds) {
            again.outcome = {
              ok: false,
              error: "This action was undone by a pause of the cloud computer.",
            };
            if (!stopped) held = { action: kind, sent: earlier.sent, rest: [] };
            else if (CHANGES.has(kind)) stopped.rest.push(kind);
            // A snapshot of a page that is not there: its refs are not to be used.
            else if (kind === "snapshot") misfit.set(mark, now());
            continue;
          }
          if (!CHANGES.has(kind)) {
            again.outcome = { ok: false, error: "This action's result was not kept." };
            if (kind !== "snapshot") continue;
            // Taken again, in its place among the others, Chrome hands out the same element ids
            // again. Whether it did is in the sum: the caller has the first one's.
            const retaken = await act(chrome, earlier.action).catch(() => null);
            if (!earlier.sum || retaken?.sum !== earlier.sum) {
              misfit.set(mark, now());
              log("info", "the computer went back, and a snapshot taken again shows another page", {
                task,
              });
            }
            continue;
          }
          try {
            if (earlier.action.ref !== undefined && !fits(earlier.from)) throw new Error(STALE);
            const { [CLICK_REPEATED]: _seen, ...redo } = await act(chrome, earlier.action);
            again.outcome = { ok: true, ...redo };
            redone.push(kind);
            // What comes next was sent when the page had loaded.
            if (kind === "navigate" || kind === "new_tab")
              await act(chrome, {
                action: "settle",
                tab_id: redo.tab_id ?? earlier.action.tab_id,
              }).catch(() => {});
          } catch (error) {
            if (asked) {
              jobs.delete(mark);
              finished.delete(mark);
              left = undone.length - index;
              break;
            }
            again.outcome = { ok: false, error: String(error?.message ?? error) };
            failed = { action: kind, error: again.outcome.error, rest: [] };
          }
        }
        if (failed) {
          log("warn", "the computer went back, and an action could not be carried out again", {
            task,
            redone,
            failed: failed.action,
            notRedone: failed.rest,
            error: redact(failed.error).slice(0, 300),
          });
          throw new Error(
            `${redone.length ? `${wentBack(redone)} ` : "The cloud computer came back from a pause as it was a few seconds earlier. "}An earlier ${failed.action} could not be carried out again (${failed.error})${
              failed.rest.length ? ` Nor was what followed it (${failed.rest.join(", ")}).` : ""
            } Take a snapshot to see where the page is.`,
            { cause: "went back" },
          );
        }
        if (undone.length)
          log("warn", "the computer went back: earlier actions carried out again", {
            task,
            forgotten: undone.length,
            redone,
            ...(held ? { held: held.action, sent: held.sent, notRedone: held.rest } : {}),
            ...(left ? { leftForTheAgent: left } : {}),
          });
        // What the agent does next was decided on a page that is not there: it looks first.
        if (held && CHANGES.has(input.action))
          throw new Error(`${heldBack(redone, held)} This action was not carried out.`, {
            cause: "went back",
          });
        if (input.ref !== undefined && !fits(follows?.from)) throw new Error(STALE);
        const { [CLICK_REPEATED]: repeated, ...result } = await act(chrome, input);
        if (repeated)
          log(
            repeated.second === undefined ? "info" : "warn",
            repeated.second === undefined
              ? "click made no click event in the page"
              : "click did not reach the page and was sent again",
            { task, ...repeated },
          );
        touch(session);
        job.outcome = {
          ok: true,
          ...result,
          ...(lost
            ? { notice: LOST }
            : held
              ? { notice: heldBack(redone, held) }
              : redone.length
                ? { notice: wentBack(redone) }
                : {}),
        };
      } catch (error) {
        const message =
          error?.status === 503
            ? `All ${config.max} Grok box browsers are busy. Try again shortly.`
            : String(error?.message ?? error);
        const before = lost
          ? LOST
          : redone.length && error?.cause !== "went back"
            ? wentBack(redone)
            : "";
        job.outcome = {
          ok: false,
          error: before ? `${before} This action was not carried out: ${message}` : message,
        };
      }
      job.state = "done";
      job.finishedAt = now();
      finished.set(key, job.finishedAt);
      if (lines.get(task) === job.done) lines.delete(task);
    });
    lines.set(task, job.done);
    return job;
  }

  /** The action's result, once it has one or `waitMs` is over. */
  async function result(job, waitMs) {
    if (job.state !== "done" && waitMs > 0) {
      let timer;
      await Promise.race([
        job.done,
        new Promise((resolve) => (timer = setTimeout(resolve, waitMs))),
      ]);
      clearTimeout(timer);
    }
    return job.state === "done" ? { state: "done", outcome: job.outcome } : { state: "running" };
  }

  function sweep() {
    for (const [key, job] of jobs)
      if (job.state === "done" && now() - job.finishedAt > actionKeepMs) jobs.delete(key);
    for (const [key, at] of finished) if (now() - at > FINISHED_KEEP_MS) finished.delete(key);
    for (const [key, at] of misfit) if (now() - at > FINISHED_KEEP_MS) misfit.delete(key);
    for (const session of running.values())
      if (now() - session.lastActive > config.idleMs) void stopTask(session.task, "idle");
    for (const [task, entry] of Object.entries(state.tasks)) {
      if (running.has(task) || starting.has(task) || stopping.has(task)) continue;
      const retired = entry.retiredAt && now() - entry.retiredAt > config.retainMs;
      const abandoned = now() - (entry.lastUsed ?? entry.created ?? 0) > config.unusedMs;
      if (!retired && !abandoned) continue;
      revokeReconnect(entry);
      // Not in one go: a large profile takes seconds, and while this program waited for it no
      // Chrome could browse and the pause would pass for a thaw.
      const gone = fs.promises
        .rm(path.join(profiles, task), { recursive: true, force: true })
        .catch(() => {})
        .finally(() => {
          if (removing.get(task) === gone) removing.delete(task);
        });
      removing.set(task, gone);
      delete state.tasks[task];
      log("info", "profile deleted", { task, reason: retired ? "retired" : "unused" });
    }
    save();
  }

  function list() {
    return Object.entries(state.tasks).map(([task, entry]) => ({
      task,
      running: running.has(task),
      lastUsed: running.get(task)?.lastActive ?? entry.lastUsed,
      seededAt: entry.seededAt ?? null,
      retiredAt: entry.retiredAt ?? null,
    }));
  }

  function json(response, status, body) {
    const text = JSON.stringify(body);
    response.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(text),
    });
    response.end(text);
  }

  async function readBody(request, limit = 4096) {
    let text = "";
    for await (const chunk of request) {
      text += chunk;
      if (text.length > limit) throw Object.assign(new Error("body too large"), { status: 413 });
    }
    return text ? JSON.parse(text) : {};
  }

  function proxy(request, response, session, rest) {
    touch(session);
    const headers = Object.fromEntries(upstreamHeaders(request.rawHeaders, session.port));
    const upstream = http.request(
      { host: "127.0.0.1", port: session.port, method: request.method, path: rest, headers },
      (answer) => {
        if (!rest.startsWith("/json")) {
          response.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(response);
          return;
        }
        let body = "";
        answer.setEncoding("utf8");
        answer.on("data", (chunk) => (body += chunk));
        answer.on("end", () => {
          const text = rewriteDiscovery(
            body,
            session.port,
            request.headers.host ?? `127.0.0.1:${config.port}`,
            `/s/${session.secret}`,
          );
          const answerHeaders = { ...answer.headers };
          for (const name of ["content-length", "transfer-encoding", "connection"])
            delete answerHeaders[name];
          response.writeHead(answer.statusCode ?? 502, {
            ...answerHeaders,
            "content-length": Buffer.byteLength(text),
          });
          response.end(text);
        });
      },
    );
    upstream.on("error", () => json(response, 502, { error: "chrome_unreachable" }));
    request.pipe(upstream);
  }

  async function handle(request, response) {
    const url = new URL(request.url ?? "/", "http://broker");
    const secret = SECRET_PATH.exec(url.pathname);
    const authorized = bearerMatches(request.headers.authorization, token);
    if (secret) {
      const session = bySecret.get(secret[1]);
      if (!session) return json(response, 404, { error: "unknown_session" });
      return proxy(request, response, session, (secret[2] || "/") + url.search);
    }
    if (url.pathname === "/health")
      return json(response, 200, {
        ok: true,
        version: VERSION,
        build: BUILD,
        running: running.size,
        max: config.max,
        ...deps.vitals?.(),
      });
    if (!authorized) return json(response, 401, { error: "unauthorized" });
    if (request.method === "GET" && url.pathname === "/v1/sessions")
      return json(response, 200, { sessions: list() });
    if (request.method === "POST" && url.pathname === "/v1/hold")
      return json(response, 200, { held_ms: deps.hold?.((await readBody(request))?.for_ms) ?? 0 });
    const route = /^\/v1\/sessions(?:\/([^/]+))?(?:\/(release|retire|actions))?$/.exec(
      url.pathname,
    );
    if (!route) return json(response, 404, { error: "not_found" });
    const [, task, action] = route;
    if (request.method === "POST" && task && action === "actions") {
      const body = await readBody(request, 262_144);
      if (!TASK.test(task)) throw refusal("task must be lowercase letters, digits and hyphens");
      if (typeof body.id !== "string" || !ACTION_ID.test(body.id))
        throw refusal("id must be 8 to 64 letters, digits, hyphens or underscores");
      const waitMs = Math.max(0, Math.min(actionWaitMs, Math.trunc(Number(body.wait_ms) || 0)));
      const job = submit(task, body.id, body.action, followed(body));
      return json(response, 200, { ...(await result(job, waitMs)), epoch: EPOCH });
    }
    if (request.method === "POST" && !task) {
      const body = await readBody(request);
      return json(response, 200, await open(body.task, body.reconnect === true));
    }
    if (request.method === "POST" && task && action === "release") {
      const session = running.get(task);
      if (session) touch(session);
      return json(response, 200, { released: Boolean(session) });
    }
    if (request.method === "POST" && task && action === "retire")
      return json(response, 200, { retired: await closeTask(task, true) });
    if (request.method === "DELETE" && task && !action)
      return json(response, 200, { stopped: await closeTask(task) });
    return json(response, 404, { error: "not_found" });
  }

  async function upgrade(request, socket, head) {
    const url = new URL(request.url ?? "/", "http://broker");
    const secret = SECRET_PATH.exec(url.pathname);
    const reconnect = RECONNECT_PATH.exec(url.pathname);
    let session = secret && bySecret.get(secret[1]);
    let target = secret && (secret[2] || "/") + url.search;
    const task = reconnect && reconnectTasks.get(reconnect[1]);
    if (task) {
      await open(task);
      if (reconnectTasks.get(reconnect[1]) === task) session = running.get(task);
      target = session?.wsPath;
    }
    if (!session) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    if (socket.destroyed) return;
    touch(session);
    const upstream = net.connect(session.port, "127.0.0.1", () => {
      const lines = [`${request.method} ${target} HTTP/1.1`];
      for (const [name, value] of upstreamHeaders(request.rawHeaders, session.port))
        lines.push(`${name}: ${value}`);
      upstream.write(lines.join("\r\n") + "\r\n\r\n");
      if (head?.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    const active = () => touch(session);
    socket.on("data", active);
    upstream.on("data", active);
    const close = () => {
      socket.destroy();
      upstream.destroy();
    };
    // The HTTP server's sockets allow half-open connections: a side that ends closes both.
    for (const side of [socket, upstream])
      for (const event of ["end", "error", "close"]) side.on(event, close);
  }

  const server = http.createServer((request, response) => {
    handle(request, response).catch((error) => {
      if (!response.headersSent)
        json(response, error.status ?? 500, { error: String(error.message ?? error) });
    });
  });
  server.on("upgrade", (request, socket, head) => {
    socket.on("error", () => socket.destroy());
    upgrade(request, socket, head).catch(() => {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
    });
  });

  return {
    server,
    open,
    retire: (task) => closeTask(task, true),
    stop: closeTask,
    sweep,
    list,
    async stopAll() {
      await Promise.allSettled(starting.values());
      await Promise.all([
        ...stopping.values(),
        ...[...running.keys()].map((task) => stopTask(task, "shutdown")),
      ]);
    },
  };
}

async function main() {
  const config = settings();
  const log = (level, message, fields = {}) =>
    process.stdout.write(
      JSON.stringify({ ts: new Date().toISOString(), level, message, ...fields }) + "\n",
    );
  // One request's fault must not end every task's Chrome with this program.
  for (const event of ["uncaughtException", "unhandledRejection"])
    process.on(event, (error) =>
      log("error", event, { error: redact(String(error?.stack ?? error)).slice(0, 800) }),
    );
  const proxy = config.proxyPort ? forwardProxy() : null;
  proxy?.server.on("error", (error) => {
    // Without the proxy the Chromes browse as before, and wait out their dead connections.
    config.proxyServer = undefined;
    log("warn", "proxy unavailable", { error: error.code ?? String(error) });
  });
  proxy?.server.listen(config.proxyPort, "127.0.0.1", async () => {
    const works = await tunnelWorks(config.proxyPort).catch(() => false);
    if (works) config.proxyServer = `http://127.0.0.1:${config.proxyPort}`;
    log(works ? "info" : "warn", works ? "proxy ready" : "proxy unavailable", {
      port: config.proxyPort,
    });
  });
  const keeper = tailnetKeeper(config.home, config.port, {
    log,
    thawed: () => {
      if (!config.proxyServer) return;
      log("info", "connections dropped", { reason: "thawed", count: proxy.drop() });
    },
  });
  const startedAt = Date.now();
  const broker = createBroker(config, {
    log,
    vitals: () => ({
      startedAt,
      ...keeper.vitals,
      held: keeper.held(),
      proxied: Boolean(config.proxyServer),
      runtime: process.versions.bun
        ? `bun ${process.versions.bun}`
        : `node ${process.versions.node}`,
    }),
    witness: boxWitness,
    hold: (forMs) => keeper.hold(forMs),
  });
  const keeping = setInterval(() => void keeper.tick(), keeperEveryMs);
  const heartbeat = heartbeatSettings(config.home, path.resolve(process.argv[1]));
  let pulseTimer;
  let stopping = false;
  let failures = 0;
  async function pulse() {
    try {
      const tailnet = await tailnetProof(config.home);
      if (!broker.server.listening) return;
      const brokerHealthy = await fetch(`http://127.0.0.1:${config.port}/health`, {
        redirect: "error",
        signal: AbortSignal.timeout(2_000),
      })
        .then(async (response) => response.ok && (await response.json()).ok === true)
        .catch(() => false);
      const result = await heartbeatResult(heartbeat, brokerHealthy, tailnet);
      if (result === "retired") {
        process.stderr.write("box heartbeat retired\n");
        return;
      }
      failures = result === "accepted" ? 0 : failures + 1;
      if (result === "refused") process.stderr.write("box heartbeat refused\n");
    } catch {
      failures++;
      process.stderr.write("box heartbeat unavailable\n");
    }
    if (!stopping) pulseTimer = setTimeout(() => void pulse(), heartbeatDelay(failures)).unref();
  }
  const janitor = setInterval(() => broker.sweep(), 60_000);
  const shutdown = () => {
    stopping = true;
    clearInterval(janitor);
    clearInterval(keeping);
    clearTimeout(pulseTimer);
    broker.server.close();
    proxy?.server.close();
    void broker.stopAll().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  broker.server.on("error", (error) => {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exit(1);
  });
  broker.server.listen(config.port, "127.0.0.1", () => {
    process.stdout.write(
      JSON.stringify({
        level: "info",
        message: "broker listening",
        port: config.port,
        version: VERSION,
      }) + "\n",
    );
    if (heartbeat) void pulse();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  main().catch((error) => {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exit(1);
  });
