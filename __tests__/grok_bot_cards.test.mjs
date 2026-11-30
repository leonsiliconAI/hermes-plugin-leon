import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const policy = require("../grok_bot_cards/policy.cjs");

const NOW = Date.UTC(2026, 10, 30, 12);
const LEON = "U0LEON00001";
const DM = "D0LEONDM01";

const card = (extra = {}) => ({
  key: "agent-1/t1s1",
  bot: "Task slack:C0TASK00001/1796010676.617399",
  type: "widget",
  title: "How should I sign in to Google?",
  lines: [],
  options: [
    { id: "o0", label: "Ask 1Password again", style: "primary" },
    { id: "dismiss", label: "Skip" },
  ],
  fields: [],
  links: [],
  state: "pending",
  asked_at: NOW - 60_000,
  slack: { channel: "C0TASK00001", thread_ts: "1796010676.617399" },
  ...extra,
});
const posted = (extra = {}) => ({
  channel: "C0TASK00001",
  ts: "1796020000.000100",
  team: "T1",
  state: "pending",
  digest: "",
  at: NOW - 30_000,
  ...extra,
});
const plan = (cards, records = {}, extra = {}) =>
  policy.plan({ cards, posted: records, now: NOW, owner: LEON, fallback: DM, ...extra });
const text = (message) => JSON.stringify(message.blocks);
const buttons = (message) =>
  message.blocks.find((block) => block.type === "actions")?.elements ?? [];

test("a waiting card is posted once, in its bot's channel, pinging Leon", () => {
  const { posts, updates } = plan([card()]);
  assert.equal(updates.length, 0);
  assert.equal(posts.length, 1);
  const [post] = posts;
  assert.equal(post.channel, "C0TASK00001");
  assert.equal(post.text, "Grok Bot needs you: How should I sign in to Google?");
  assert.match(text(post), /<@U0LEON00001> it's waiting for you/);
  assert.match(text(post), /archives\/C0TASK00001\/p1796010676617399\|its Slack conversation/);
  assert.deepEqual(
    buttons(post).map((button) => [button.text.text, button.action_id, button.style]),
    [
      ["Ask 1Password again", "grok_bot_card_option_0", "primary"],
      ["Skip", "grok_bot_card_option_1", undefined],
    ],
  );
  assert.equal(post.record.state, "pending");

  // The same card again, now on record: nothing to do.
  const again = plan([card()], { "agent-1/t1s1": posted({ digest: post.record.digest }) });
  assert.deepEqual([again.posts.length, again.updates.length], [0, 0]);
});

test("a card without a Slack thread goes to Leon's DM, and old or finished ones aren't posted", () => {
  const [post] = plan([card({ slack: undefined, bot: "Instagram Bot" })]).posts;
  assert.equal(post.channel, DM);
  assert.match(text(post), /🤖 \*Instagram Bot\*/);
  assert.equal(plan([card({ asked_at: NOW - 13 * 3_600_000 })]).posts.length, 0);
  assert.equal(plan([card({ state: "done", outcome: "Skipped" })]).posts.length, 0);
});

test("a bot's text can't mention anyone or make a link", () => {
  const [post] = plan([
    card({
      title: "Ping <!channel> and <@U0SOMEONE1>",
      lines: ["<https://evil.test|click>"],
      code: "a ``` b",
    }),
  ]).posts;
  const shown = text(post);
  assert.doesNotMatch(shown, /<!channel>|<@U0SOMEONE1>|<https:\/\/evil/);
  assert.match(shown, /&lt;!channel&gt;/);
  assert.doesNotMatch(post.blocks[2].text.text.slice(3, -3), /```/);
});

test("a card that ended, here or elsewhere, is rewritten without buttons or a ping", () => {
  const { updates } = plan(
    [card({ state: "done", outcome: "Answered: Ask 1Password again", options: [] })],
    {
      "agent-1/t1s1": posted(),
    },
  );
  assert.equal(updates.length, 1);
  const [update] = updates;
  assert.deepEqual(
    [update.channel, update.ts, update.team],
    ["C0TASK00001", "1796020000.000100", "T1"],
  );
  assert.equal(update.record.state, "done");
  assert.equal(update.record.done_at, NOW);
  assert.equal(buttons(update).length, 0);
  assert.doesNotMatch(text(update), /<@U0LEON00001>/);
  assert.match(text(update), /✅ Answered: Ask 1Password again/);
  // Once closed it stays closed, whatever a later poll says.
  const later = plan([card()], { "agent-1/t1s1": posted({ state: "done", done_at: NOW }) });
  assert.deepEqual([later.posts.length, later.updates.length], [0, 0]);
});

test("a card Grok Bot stopped listing is closed when its bot is gone or its time ran out", () => {
  const record = posted({ card: card(), expires_at: NOW - 2 * 60_000 });
  const expired = plan([], { "agent-1/t1s1": record });
  assert.match(text(expired.updates[0]), /⚪ Expired/);
  const deleted = plan(
    [],
    { "agent-1/t1s1": posted({ card: card() }) },
    { gone: ["agent-1/t1s1"] },
  );
  assert.match(text(deleted.updates[0]), /⚪ The bot was deleted/);
  // Not listed, not expired, bot still there: leave it.
  assert.equal(plan([], { "agent-1/t1s1": posted({ card: card() }) }).updates.length, 0);
  // A closed card's record is forgotten after a day.
  const old = plan([], {
    "agent-1/t1s1": posted({ state: "done", done_at: NOW - 25 * 3_600_000 }),
  });
  assert.deepEqual(old.forget, ["agent-1/t1s1"]);
});

test("a 1Password request shows its links first and when it expires", () => {
  const [post] = plan([
    card({
      type: "credential-request",
      title: "Sign in to Google Cloud Billing",
      options: [],
      links: [
        {
          label: "Approve in 1Password",
          url: "https://grokbot-admin.leonsilicon.ai/1password#l=x",
        },
        { label: "Approve in a browser", url: "https://cursor.com/bot/1password/approve#a=b" },
      ],
      expires_at: NOW + 600_000,
    }),
  ]).posts;
  assert.deepEqual(
    buttons(post).map((button) => [button.text.text, button.url, button.style]),
    [
      ["Approve in 1Password", "https://grokbot-admin.leonsilicon.ai/1password#l=x", "primary"],
      ["Approve in a browser", "https://cursor.com/bot/1password/approve#a=b", undefined],
    ],
  );
  // Slack draws the time in the reader's zone; Zami, behind Beeper's bridge, gets Toronto's.
  assert.match(
    text(post),
    new RegExp(
      `Expires <!date\\^${(NOW + 600_000) / 1000}\\^\\{time\\}\\|7:10 a\\.m\\. Toronto time>`,
    ),
  );
  assert.deepEqual(policy.readAction("grok_bot_card_link_0", "agent-1/t1s1"), {
    kind: "link",
    key: "agent-1/t1s1",
  });
});

test("a secret opens a modal, and what comes back is keyed by Grok Bot's field names", () => {
  const secret = card({
    type: "secret-request",
    title: "Stripe API key",
    options: [],
    fields: [{ key: "value", label: "Stripe API key", secret: true, multiline: true }],
    input_label: "Enter it",
  });
  const [post] = plan([secret]).posts;
  assert.deepEqual(
    buttons(post).map((button) => [button.text.text, button.action_id, button.value, button.style]),
    [["Enter it", "grok_bot_card_open", "agent-1/t1s1", "primary"]],
  );
  assert.match(text(post), /isn't posted, logged, or shown to Hermes/);
  assert.deepEqual(policy.readAction("grok_bot_card_open", "agent-1/t1s1"), {
    kind: "open",
    key: "agent-1/t1s1",
  });

  const view = policy.modal(secret);
  assert.equal(view.callback_id, "grok_bot_card_submit");
  assert.deepEqual(JSON.parse(view.private_metadata), { k: "agent-1/t1s1", f: ["value"] });
  const input = view.blocks.find((block) => block.type === "input");
  assert.deepEqual(
    [input.block_id, input.element.action_id, input.element.multiline],
    ["f0", "v", true],
  );
  assert.deepEqual(
    policy.readSubmission({
      private_metadata: view.private_metadata,
      state: { values: { f0: { v: { type: "plain_text_input", value: "sk_live_123" } } } },
    }),
    { key: "agent-1/t1s1", values: { value: "sk_live_123" } },
  );
});

test("a form's pick lists become Slack selects, and their picks come back joined", () => {
  const form = card({
    type: "user-form",
    title: "Sign in to Acme",
    options: [],
    input_label: "Fill in",
    fields: [
      { key: "user", label: "Username", initial: "leon", placeholder: "you@acme.test" },
      {
        key: "region",
        label: "Region",
        optional: true,
        choices: [
          { label: "US", value: "0" },
          { label: "EU", value: "1" },
        ],
      },
      {
        key: "tags",
        label: "Tags",
        optional: true,
        multiple: true,
        choices: [
          { label: "A", value: "0" },
          { label: "B", value: "1" },
        ],
      },
    ],
  });
  const view = policy.modal(form);
  const inputs = view.blocks.filter((block) => block.type === "input");
  assert.deepEqual(
    inputs.map((input) => [input.element.type, input.optional]),
    [
      ["plain_text_input", false],
      ["static_select", true],
      ["multi_static_select", true],
    ],
  );
  assert.equal(inputs[0].element.initial_value, "leon");
  assert.deepEqual(
    policy.readSubmission({
      private_metadata: view.private_metadata,
      state: {
        values: {
          f0: { v: { value: "leon" } },
          f1: { v: { selected_option: { value: "1" } } },
          f2: { v: { selected_options: [{ value: "0" }, { value: "1" }] } },
        },
      },
    }).values,
    { user: "leon", region: "1", tags: "0\n1" },
  );
  // An empty field is left out, and a tampered modal names no card.
  assert.deepEqual(
    policy.readSubmission({
      private_metadata: view.private_metadata,
      state: { values: { f0: { v: { value: null } } } },
    }).values,
    {},
  );
  assert.deepEqual(policy.readSubmission({ private_metadata: "not json" }), {
    key: "",
    values: {},
  });
});

test("a button says which card and which choice, and nothing else is read as one", () => {
  const [post] = plan([card()]).posts;
  const [first] = buttons(post);
  assert.deepEqual(policy.readAction(first.action_id, first.value), {
    kind: "option",
    key: "agent-1/t1s1",
    option: "o0",
  });
  assert.equal(policy.readAction("hermes_approve_once", first.value).kind, "unknown");
  assert.equal(policy.readAction("grok_bot_card_option_0", "not json").kind, "unknown");
  assert.equal(policy.answeredOutcome(card(), "o0", false), "Ask 1Password again (from Slack)");
  // What Leon typed is never repeated in the channel.
  assert.equal(policy.answeredOutcome(card(), "submit", true), "Sent from Slack");
});

test("a card that can only be answered in the app says so", () => {
  const [post] = plan([
    card({ options: [], unsupported: "This is a purchase. Answer it in the Grok Bot app." }),
  ]).posts;
  assert.equal(buttons(post).length, 0);
  assert.match(text(post), /This is a purchase\. Answer it in the Grok Bot app\./);
});
