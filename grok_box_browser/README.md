# grok-box-browser

Part of the [leon plugin](../README.md), and a Hermes plugin of its own until 2026-11-26.

Hermes plugin that gives each Linear task its own Chrome in Leon's Grok Bot cloud computer, signed in with the logins Grok Bot's browser has, and makes it the browser behind Hermes's browser tools. Hermes drives it page by page over Chrome's DevTools protocol, with no Grok Bot run per action.

```text
Hermes Cloud                                   Grok Bot cloud computer ("Grok box")
browser tools ─▶ provider grok-box ─▶ 127.0.0.1:19400 ─ tailscale nc ─▶ grok-box:9400 (tailscale serve)
                                                                         └▶ broker 127.0.0.1:9400
                                                                             ├▶ Chrome leon-532 (:9401, display :100)
                                                                             └▶ Chrome leon-540 (:9402, display :101)
```

## How it works

- **One Chrome per task.** A turn in an AutoLinear issue channel (`leon-532-…`) gets the Chrome for `LEON-532`. Elsewhere a turn gets one per Slack conversation, then one per Hermes task. The plugin reads the channel from Hermes's gateway session.
- **Signed in from the start.** Grok Bot keeps the cookies its browser loads into every new Chrome in `/home/box/sand-data/chrome-cookie-seed.json`. The broker copies them into a task's new profile once, with `Storage.setCookies`. Logins made later in a task's Chrome stay in that task's profile and never touch Grok Bot's file. Grok Bot's own browsers are unaffected.
- **Lifetime.** A Chrome closes after 30 idle minutes. Hermes can reconnect using the same DevTools URL, and the broker reopens Chrome with the task's existing profile. This also works after the broker restarts with its state directory intact. Every hour the plugin asks Linear which tasks are done or canceled and retires them. A retired profile is deleted 7 days later, and any profile unused for 30 days goes too. At most 6 Chrome slots are available, including browsers starting or exiting. When all slots are occupied, the broker can reclaim the longest-idle Chrome after it exits. If none is idle, it refuses the request.
- **Reaching the box.** Hermes Cloud has no tailnet route of its own, so a loopback forwarder carries each connection with `tailscale nc` over the userspace Tailscale the [Orca device](../../orcahermes-device/README.md) already runs. The broker listens on loopback in the box, and `tailscale serve` publishes its port to the tailnet. Chrome's DevTools port only accepts a loopback Host, which both ends keep.
- **The broker** ([`box/broker.mjs`](box/broker.mjs), Node 22+ or Bun, no dependencies) starts Xvfb and Chrome per task on ports 9401 and up, outside the 9222 + display range Grok Bot's own Chromes use, and proxies DevTools HTTP and WebSocket traffic under a random per-session path (`/s/<secret>/…`), rewriting Chrome's discovery answers to point back through it.

## Sign in to a new site

Hermes asks Grok Bot with `grok_bot_send`, which has the primary Grok Bot create a new task bot for the request (never a sign-in in the primary bot's own chat). The task bot opens the exact sign-in page and uses Vault or the existing 1Password connection. When 1Password asks for approval, the request reaches Leon in Zami, which opens it in the 1Password app ([grokbot22zami](../../../packages/ai/leonsilicon/services/grokbot22zami/README.md)). After the task bot verifies sign-in, start a fresh broker profile to pick up the shared session. Profiles that already copied the cookie seed keep their own sign-in state. The requesting agent operates the task browser.

## Security

Anything that reaches a task's DevTools endpoint controls a browser holding Leon's logins. Layers:

1. **Tailnet policy.** The box is `tag:grok-box`. Only `tag:hermes-cloud` may reach it, and only on `tcp:9400`. Nothing grants `tag:grok-box` any access, so a compromised box reaches nothing else on the tailnet.
2. **Bearer token.** The broker's session API needs `GROK_BOX_BROWSER_TOKEN`, kept in Hermes's `.env` and in the box's `token` file (mode 600).
3. **DevTools secret paths.** Direct DevTools URLs use a 144-bit secret that expires when Chrome stops. Hermes requests a separate 144-bit reconnect secret through the authenticated session API. The broker keeps it in its private state file and revokes it when the session is explicitly stopped, retired, or its profile is removed.

Every Grok bot shares the box, and its processes can already read Grok Bot's cookie file, so the box itself is the trust boundary: this plugin adds no access there that a bot doesn't already have.

## Setup

### Tailnet

In the policy file:

```json
"tagOwners": { "tag:grok-box": ["autogroup:admin"] },
"grants": [{ "src": ["tag:hermes-cloud"], "dst": ["tag:grok-box"], "ip": ["tcp:9400"] }],
"tests": [
  { "src": "tag:hermes-cloud", "accept": ["tag:grok-box:9400"], "deny": ["tag:grok-box:22"] },
  { "src": "tag:grok-box", "deny": ["tag:hermes-cloud:6768"] }
]
```

The [repair Worker](../../../packages/ai/leonsilicon/services/grok-box-repair/README.md) can create a one-time, pre-approved auth key tagged `tag:grok-box` after it verifies the box is off the tailnet or unregistered.

### The Grok box

The repair Worker sends a setup command pinned to the approved leon mirror commit and SHA-256 hashes of `box/up.sh` and `box/broker.mjs`. The command verifies both files, redeems its one-use enrollment grant over HTTPS and installs the credentials in mode-600 files. `up.sh` installs pinned Tailscale, joins as `grok-box` when given a one-time key, removes the key file, publishes TCP port 9400 with `tailscale serve` and starts the broker. Profiles, Tailscale state and logs live under `/workspace/hermes-browsers`.

The broker independently checks the two script hashes when it starts. It posts a heartbeat immediately and every 20 seconds to the repair Worker while the process is running. The heartbeat carries only the release proof, local broker health and Tailscale connection state.

**When Grok Bot pauses the box**, the plugin can wake it before opening a session and while a DevTools connection is actively in use. After a failed browser call, the plugin sends its current local health result to the Worker. The Worker wakes the sandbox, gives it up to 30 seconds for a fresh heartbeat and checks again before sending setup. Browser sessions retain their own tailnet forwarder.

### When the sandbox is frozen

Grok Bot's sandbox is frozen and thawed all day, whether or not a bot runs: on 2026-12-08 tailscaled's log in the box showed 289 thaws in 14 hours, one every 2.6 minutes, each after 23 to 38 seconds frozen. A thawed sandbox has a new network address, so every connection made before the freeze is dead. tailscaled took a median 83 seconds (90th percentile 109) to notice and reconnect to its relay, and the box could not be reached for about half of every day. That, not a restart, was behind "the browser connection failed".

- **The broker replaces tailscaled at each thaw.** A one-second timer that fires more than five seconds late means a thaw. The broker stops tailscaled, starts it with the same arguments as `up.sh`, and waits for it to come online, which takes a few seconds. It also starts tailscaled whenever it has been gone for 15 seconds. It then publishes the port with `tailscale serve` again. `GET /health` reports `thaws`, `lastThawAt`, `tailscaledStarts` and `lastStartMs` (how long the last start took to come online), and `logs/broker.log` has a `tailscaled started` line for each.
- **A freeze is a pause, not an outage.** No call can reach the box while it is frozen. The Paperclip plugin answers `pending` and the agent calls again ([paperclip-plugin-leon](../../paperclip-plugin-leon/README.md)). The keeper in beeperd asks several times over more than a minute before it calls the box down, before it sends a repair and when it checks one.
- **`up.sh` replaces an older broker.** `/health` carries `build`, the start of the running `broker.mjs`'s SHA-256. When it differs from the file on disk, `up.sh` stops the broker and starts the new one. Its Chromes close, and their profiles stay. The keeper in beeperd sends that setup by itself: every 10 minutes it compares the `build` the box names with the `broker.mjs` of the plugin checkout it pins (`$HERMES_HOME/plugins/leon`), and when they differ it asks the idle primary `Grok Bot` to run the setup, at most three times per build and an hour apart. So a new broker reaches the box once that checkout is moved to the mirror commit that has it.

**After the box restarts**, the Worker can prefix setup to an outgoing Grok task or request setup from the idle primary `Grok Bot` within its send budget. It checks the broker again five minutes after a confirmed repair send. After two failed verifications, Hermes asks Leon to investigate and uses another browser path for the current work.

### Hermes

Set in the Hermes profile's environment (Hermes Cloud's Keys page):

| Key                           | Value                                                               |
| ----------------------------- | ------------------------------------------------------------------- |
| `GROK_BOX_BROWSER_TOKEN`      | The broker's token                                                  |
| `GROK_BOX_BROWSER_HOST`       | The box's tailnet name or address (default `grok-box`)              |
| `GROK_BOX_BROWSER_PORT`       | The box's tailnet port (default `9400`)                             |
| `GROK_BOX_BROWSER_LOCAL_PORT` | The loopback forwarder's port on Hermes Cloud (default `19400`)     |
| `GROK_BOX_TAILSCALE`          | Default `$HERMES_HOME/orca-device/tailscale/bin/tailscale`          |
| `GROK_BOX_TAILSCALE_SOCKET`   | Default `$HERMES_HOME/orca-device/tailscale/tailscaled.sock`        |
| `LINEAR_API_KEY`              | Already set; used to find done and canceled tasks                   |
| `SLACK22GROKBOT_REPAIR_URL`   | HTTPS origin of the repair Worker or its full `/repair/request` URL |
| `SLACK22GROKBOT_REPAIR_TOKEN` | Scoped repair request and status bearer                             |
| `GROK_BOX_WAKE_TOKEN`         | Scoped roster bearer for the actively used browser's wake calls     |
| `GROK_BOX_WAKE_URL`           | Default `https://grokbot-admin.leonsilicon.ai/sandbox/ensure`       |

It comes with the [leon plugin](../README.md#install). Set `browser.cloud_provider: grok-box` in `config.yaml` and restart the gateway when it's idle. The log shows `grok-box-browser: provider grok-box registered`.

For a rollback to the Go keeper, clear both Worker repair settings and set `GROK_BOX_SHARED_DIR` to the keeper's shared directory. The legacy roster token file lookup is available when the Worker repair settings are absent.

## Broker API

`GET /health` needs no token. Everything else needs `Authorization: Bearer <token>`.

| Request                            | Does                                                                                                                        |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/sessions {task}`         | Starts or reuses the task's Chrome and returns `ws` and `http`. Hermes passes `reconnect: true` to also get `reconnect_ws`. |
| `POST /v1/sessions/<task>/release` | Hermes is done for now; the Chrome stays until 30 idle minutes                                                              |
| `POST /v1/sessions/<task>/retire`  | Stops the Chrome; its profile is deleted 7 days later unless the task is used again                                         |
| `DELETE /v1/sessions/<task>`       | Stops the Chrome now, keeping the profile                                                                                   |
| `GET /v1/sessions`                 | Every task with a profile: running, last used, seeded, retired                                                              |

Settings are environment variables: `GBB_HOME`, `GBB_PORT`, `GBB_MAX_BROWSERS`, `GBB_IDLE_MINUTES`, `GBB_RETAIN_DAYS`, `GBB_UNUSED_DAYS`, `GBB_COOKIE_SEED`, `GBB_CHROME`, `GBB_XVFB`, `GBB_HEADLESS`, `GBB_DISPLAY_BASE`, `GBB_CDP_BASE`, `GBB_TOKEN_FILE`.

## Test

The tests are `__tests__/grok_box_broker.test.mjs` and `__tests__/test_grok_box_browser.py` in the [leon plugin](../README.md#test), and both run in CI.

The broker tests use a stand-in Chrome. To try the broker against a real one on a Mac, run it with `GBB_HEADLESS=1` and `GBB_CHROME` pointing at Chrome's binary.
