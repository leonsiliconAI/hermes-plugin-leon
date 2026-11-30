/**
 * The feature's name and its entry in `LEON_PLUGIN_DISABLED`. Its folder is the name with `_` for
 * `-`.
 */
export const featureName = "grok-bot-cards";

/** `.env` settings. All are optional on Hermes Cloud: each falls back to a value already there. */
/** grokbot-admin's bearer token. Unset, the feature reads the one slack22grokbot already has. */
export const tokenEnv = "GROK_BOT_CARDS_TOKEN";
/** grokbot-admin's origin (default `https://grokbot-admin.leonsilicon.ai`). */
export const urlEnv = "GROK_BOT_CARDS_URL";
/** Leon's Slack user ID: the only person who may answer a card. Unset, `AUTOLINEAR_USER_ID`. */
export const userEnv = "GROK_BOT_CARDS_USER_ID";
/** Where a card goes when its bot has no Slack thread. Unset, Leon's DM with Hermes. */
export const channelEnv = "GROK_BOT_CARDS_CHANNEL";

/** Block Kit `action_id`s start with this; the modal's `callback_id` is `viewCallback`. */
export const actionPrefix = "grok_bot_card_";
export const viewCallback = "grok_bot_card_submit";
