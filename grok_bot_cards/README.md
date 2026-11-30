# grok-bot-cards

Part of the [leon plugin](../README.md).

Shows Grok Bot's cards in Slack and sends Leon's answers back, so a Grok bot that needs him doesn't wait for him to open the Grok Bot app. Leon asked for it on 2026-11-30: two 1Password requests had expired the night before, because nothing outside the app showed them.

A card is what a bot shows when it stops for Leon: a question, an approval of something its safety rules hold back, a secret or a form to fill in, a login to allow.

```text
Grok Bot ◀─ Leon's sign-in ─ grokbot-admin ◀─ POST /cards, /cards/answer ─ Hermes (this feature) ─▶ Slack
```

## What Leon sees

Hermes posts each waiting card once, as a message of its own with buttons:

- **Where.** At the top level of the channel of the bot's Slack thread, with a link to that thread, pinging Leon. A task bot is named for its thread (`Task slack:<channel>/<thread_ts>`); for any other bot it is the thread named in the last handoff it got. A card with no thread, or in a channel Hermes can't post in, goes to Leon's DM with Hermes. It isn't a thread reply, because Slack notifies no one of those.
- **A choice or an approval** is one click.
- **Anything typed** (a secret, a form, a free answer) opens a private Slack form. What Leon types goes from that form to grokbot-admin and on to Grok Bot. It is never posted, written to a log or to disk, or given to Hermes's model. Slack has no masked input, so it shows on his screen while he types.
- **A 1Password request** has two links, because the approval happens in 1Password and nowhere else: _Approve in 1Password_ opens the request in the 1Password app (through grokbot-admin's `/1password` page, since Slack buttons only open web links), and _Approve in a browser_ opens Grok Bot's own web page for it. While the card is up, grokbot-admin has Grok Bot check with 1Password every few seconds, which the app does when its window gets focus.
- **When it ends**, in Slack, in the app, or by running out of time, the message is rewritten to say how, and its buttons and its ping go.

Only Leon's clicks count. Anyone else is told so, privately.

**In Zami**, which reads Slack through Beeper's bridge, a card arrives as text: the bridge turns link buttons into links and names the other buttons with "Use the Slack app to click buttons". So a 1Password request can be approved there too: [zami-plugin-leon](https://github.com/leonsilicon/zami-plugin-leon) draws its two links as buttons and opens the first straight in the 1Password app. The other cards still need Slack for their buttons. A card's expiry is written out in Toronto time rather than as Slack's date token, because the bridge draws that token itself, in UTC.

## What it covers

| Card                                                    | In Slack                                                            |
| ------------------------------------------------------- | ------------------------------------------------------------------- |
| Question (choices, pick any, several steps, free text)  | Buttons, or a form; Skip                                            |
| Approval (auto-review, joining a meeting)               | Approve, Deny                                                       |
| Secret                                                  | A form                                                              |
| Form, a phone call's question                           | A form                                                              |
| App secrets                                             | A form; Decline                                                     |
| Saved login from Vault or a 1Password service account   | Allow, Deny, with the login's title                                 |
| 1Password access request                                | Links to approve it in 1Password                                    |
| Connector                                               | Allow once, Always for this bot, Skip                               |
| Shop Pay approval                                       | A link                                                              |
| Payment by card, permission on one of Leon's computers  | Deny only: approving takes his passkey, or the app on that computer |
| Purchase, rule change, publishing an app, cookie access | Shown with a note to answer it in the app                           |

Email, Slack and iMessage drafts a bot wants sent aren't cards here yet.

The answers go through the Grok Bot API as the desktop app sends them for bots on the `temporal` harness, which all of Leon's bots are. The app answers a `box`-harness bot through the cloud computer's own gateway instead; such a bot's cards would show here, and whether the API takes its answers is untested.

## How it works

- **Polling.** A loop in the gateway asks [grokbot-admin](../../../packages/ai/leonsilicon/services/grok-bot-roster/README.md#cards) for the waiting cards, and for the state of the ones it has on screen: every 4 s while a bot works or a card waits, and for 10 minutes after Hermes calls `grok_bot_send`; every 20 s otherwise. grokbot-admin reads the transcript of each bot that worked in the last half hour.
- **Once each.** `$HERMES_HOME/plugin-data/grok-bot-cards/state.json` records each card's message, so a restart doesn't post it again. A closed card's record goes after a day. A card more than 12 hours old when first seen isn't posted.
- **The policy** ([`policy.ts`](policy.ts)) decides what to post and builds every message and form. A bot's text is escaped, so it can't mention anyone or make a link. [`__init__.py`](__init__.py) does the polling, the Slack calls and the storage.
- **The form's deadline.** Slack closes a form that isn't answered within 3 s. Grok Bot usually answers within one. If it takes longer, the form closes and the answer finishes in the background; if Grok Bot then refuses it, Leon is told privately and the card stays open. When Grok Bot is slow to take an answer (it can be, for a secret, while its cloud computer wakes up), Leon is told that too, and the card closes by itself once Grok Bot has it. These notes show only to Leon, in the card's channel.

## Settings

All optional on Hermes Cloud, which already has what they fall back to:

| Key                      | Value                                                                                                                                                    |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GROK_BOT_CARDS_TOKEN`   | grokbot-admin's bearer token. Unset: `GROK_BOX_WAKE_TOKEN`, then `GROK_BOT_ROSTER_MCP_TOKEN` in `$HERMES_HOME/beeperd/slack22grokbot/slack22grokbot.env` |
| `GROK_BOT_CARDS_USER_ID` | Leon's Slack user ID. Unset: `AUTOLINEAR_USER_ID`                                                                                                        |
| `GROK_BOT_CARDS_CHANNEL` | Where a card without a Slack thread goes. Unset: Leon's DM with Hermes                                                                                   |
| `GROK_BOT_CARDS_URL`     | Default `https://grokbot-admin.leonsilicon.ai`                                                                                                           |

The gateway log shows `grok-bot-cards: Grok Bot's cards go to Slack` when it loaded, and `posted a <type> card in <channel>` for each card. To turn it off, add `grok-bot-cards` to `LEON_PLUGIN_DISABLED` and restart the gateway when it's idle.

## Test

`__tests__/grok_bot_cards.test.mjs` (the policy) and `__tests__/test_grok_bot_cards.py` (polling, clicks and forms against a stand-in Slack and grokbot-admin) in the [leon plugin](../README.md#test). Both run in CI.
