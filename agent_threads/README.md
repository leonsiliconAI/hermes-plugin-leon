# Agent conversations in Slack

Hermes opens a top-level conversation in the task's Slack channel for each Muse, Grok Bot, Codex or Orca handoff. The parent links to the request that started it. Use the agent conversation for follow-ups and the task's progress message for Leon's updates.

| Slack app                                               | What the thread connects to                       | Credential                                                  |
| ------------------------------------------------------- | ------------------------------------------------- | ----------------------------------------------------------- |
| [Muse](../hermes22muse/@assets/slack-app-manifest.json) | A Muse side chat                                  | `SLACK22MUSE_BOT_TOKEN` in the Hermes profile               |
| [Grok Bot](@assets/grok-slack-app.json)                 | The Grok task bot named for the thread            | `SLACK22GROK_BOT_TOKEN` in Slack Puppet's Infisical folder  |
| [Codex](@assets/codex-slack-app.json)                   | A Codex session started through Silicon Dot       | `SLACK22CODEX_BOT_TOKEN` in Slack Puppet's Infisical folder |
| [Orca](@assets/orca-slack-app.json)                     | The Codex session Orca opens on the selected host | `SLACK22ORCA_BOT_TOKEN` in the Hermes profile               |

Create and install the apps from their Slack manifests in Hermes's workspace. Invite the relevant app into any private task channel. For Grok Bot and Codex, Slack Puppet uses `SLACK_HERMES_USER_ID` to mention Hermes in replies. Hermes's Slack configuration must allow explicitly mentioned bot messages for those mentions to wake a turn.

Hermes passes the dedicated thread to the existing Grok and Beeper MCP tools. Their initial arguments can point to the task's root. A Grok follow-up or `grok_task_complete` takes the agent channel and timestamp from the handoff's `slack_identifier`. The Grok daemon starts reading a dedicated conversation from its root, including replies made while the task bot was being created.

Muse and Orca queue Slack replies in SQLite before forwarding them. A Codex reply is queued through Beeper and Silicon Dot once the initial handoff has a delivery receipt. Messages already read through Slack Puppet have the same Slack timestamp in the forwarded message, so Codex can recognize them. The Codex relay needs the current beeperd binary on Hermes Cloud. Override its path with `SLACK22CODEX_BEEPER_BIN`. For one-to-one DMs, start a handoff from the task's issue channel so Hermes and the agent's app can both post there.

Routine projects use their Linear-linked Slack channel. Hermes looks up the schedule-to-channel link through the authenticated AutoLinear endpoint, joins Muse to the channel, and posts due runs using Muse's identity. The existing `#feed-muse` trigger still sends the run to the Watcher. If Linear is still provisioning a Routine channel, the project-channel copy waits for that route.
