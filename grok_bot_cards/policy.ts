import { actionPrefix, viewCallback } from "#features/grok_bot_cards";

/** A button that answers a card in one click. */
export interface CardOption {
  id: string;
  label: string;
  style?: "primary" | "danger";
}

/** One value Leon gives in the modal: typed, or picked from `choices`. */
export interface CardField {
  key: string;
  label: string;
  secret?: boolean;
  optional?: boolean;
  multiline?: boolean;
  hint?: string;
  placeholder?: string;
  initial?: string;
  /** A pick list. The answer is the picked `value`s, joined with a newline. */
  choices?: { label: string; value: string }[];
  multiple?: boolean;
}

/** A Grok Bot card as grokbot-admin's `POST /cards` returns it. All text is the bot's: untrusted. */
export interface Card {
  /** `<agent ID>/<entry ID>`. */
  key: string;
  bot: string;
  /** Grok Bot's own name for the kind of card, such as `widget` or `secret-request`. */
  type: string;
  title: string;
  lines?: string[];
  /** A command or request, shown as a code block. */
  code?: string;
  options?: CardOption[];
  fields?: CardField[];
  /** The label of the button that opens the modal for `fields`. */
  input_label?: string;
  /** Approvals that happen somewhere else, such as in 1Password. */
  links?: { label: string; url: string }[];
  state: "pending" | "done";
  /** How it ended, such as `Approved` or `Expired`, once `state` is `done`. */
  outcome?: string;
  /** Why it can't be answered from Slack, when it can't. */
  unsupported?: string;
  asked_at?: number;
  expires_at?: number;
  slack?: { channel: string; thread_ts: string };
}

/** What the plugin remembers of a card it posted. */
export interface Posted {
  channel: string;
  ts: string;
  team: string;
  state: "pending" | "done";
  /** What the message showed, so an unchanged card isn't sent to Slack again. */
  digest: string;
  /** When it was posted, and when it was closed (ms). */
  at: number;
  done_at?: number;
  expires_at?: number;
  /** The card as it was posted, for closing it when Grok Bot no longer lists it. */
  card?: Card;
}

interface Message {
  text: string;
  blocks: unknown[];
}

const SECTION_LIMIT = 2900;
const CODE_LIMIT = 1200;
const BUTTON_LIMIT = 75;
/** A card older than this is history when the plugin first sees it, not something to post. */
export const MAX_AGE_MS = 12 * 3_600_000;
/** A closed card's record is kept this long, so a late poll can't post it again. */
export const KEEP_DONE_MS = 24 * 3_600_000;

const TORONTO_TIME = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Toronto",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

const clip = (text: string, limit: number) =>
  Array.from(text).length > limit
    ? `${Array.from(text)
        .slice(0, limit - 1)
        .join("")}…`
    : text;

/** Slack reads `<…>` as a mention or link, so a bot's text never keeps its own. */
export const escape = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const permalink = (channel: string, ts: string) =>
  `https://app.slack.com/archives/${channel}/p${ts.replace(".", "")}`;

function header(card: Card, owner: string, ping: boolean) {
  const task = card.bot.startsWith("Task slack:");
  const name = task ? "Grok task bot" : escape(clip(card.bot || "Grok Bot", 80));
  const parts = [`🤖 *${name}*`];
  if (card.slack)
    parts.push(`<${permalink(card.slack.channel, card.slack.thread_ts)}|its Slack conversation>`);
  if (ping && owner) parts.push(`<@${owner}> it's waiting for you`);
  return { type: "context", elements: [{ type: "mrkdwn", text: parts.join(" · ") }] };
}

function body(card: Card) {
  const lines = (card.lines ?? []).map((line) => escape(line.trim())).filter(Boolean);
  const text = [`*${escape(card.title.trim() || "Grok Bot is asking")}*`, ...lines].join("\n");
  const blocks: unknown[] = [
    { type: "section", text: { type: "mrkdwn", text: clip(text, SECTION_LIMIT) } },
  ];
  if (card.code?.trim()) {
    const code = clip(card.code.trim(), CODE_LIMIT).replace(/```/g, "ʼʼʼ");
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `\`\`\`${escape(code)}\`\`\`` },
    });
  }
  return blocks;
}

const button = (text: string, id: string, value: string, extra: Record<string, unknown> = {}) => ({
  type: "button",
  text: { type: "plain_text", text: clip(text, BUTTON_LIMIT), emoji: true },
  action_id: `${actionPrefix}${id}`,
  value,
  ...extra,
});

/** The card as Leon sees it while Grok Bot waits. */
export function pendingMessage(card: Card, owner: string): Message {
  const blocks: unknown[] = [header(card, owner, true), ...body(card)];
  const buttons: unknown[] = [];
  (card.links ?? []).slice(0, 3).forEach((link, index) =>
    buttons.push(
      button(link.label, `link_${index}`, card.key, {
        url: link.url,
        ...(index === 0 ? { style: "primary" } : {}),
      }),
    ),
  );
  const options = (card.options ?? [])
    .slice(0, 20)
    .map((option, index) =>
      button(
        option.label,
        `option_${index}`,
        JSON.stringify({ k: card.key, o: option.id }),
        option.style ? { style: option.style } : {},
      ),
    );
  // The form is the card's main button unless a link or a choice already is.
  const main = !card.links?.length && !(card.options ?? []).some((option) => option.style);
  const form = card.fields?.length
    ? [button(card.input_label ?? "Fill in", "open", card.key, main ? { style: "primary" } : {})]
    : [];
  buttons.push(...(main ? [...form, ...options] : [...options, ...form]));
  if (buttons.length) blocks.push({ type: "actions", elements: buttons });
  const notes: string[] = [];
  if (card.unsupported) notes.push(escape(card.unsupported));
  if (card.fields?.some((field) => field.secret))
    notes.push(
      "What you type goes straight to Grok Bot: it isn't posted, logged, or shown to Hermes.",
    );
  if (card.expires_at) {
    const seconds = Math.floor(card.expires_at / 1000);
    // Slack shows the time in the reader's own zone. A Matrix client behind Beeper's bridge (Zami)
    // gets the text after the bar, so that is Leon's time, not UTC.
    notes.push(
      `Expires <!date^${seconds}^{time}|${TORONTO_TIME.format(card.expires_at)} Toronto time>`,
    );
  }
  if (notes.length)
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: notes.join(" · ") }] });
  return { text: `Grok Bot needs you: ${clip(card.title, 200)}`, blocks };
}

/** The same card once it is over: what was asked, and how it ended. No buttons, no ping. */
export function doneMessage(card: Card, outcome: string): Message {
  const mark = /^(den|expir|fail|dismiss|skip|cancel|no longer|the bot)/i.test(outcome)
    ? "⚪"
    : "✅";
  return {
    text: `Grok Bot: ${clip(card.title, 200)} (${outcome})`,
    blocks: [
      header(card, "", false),
      ...body(card),
      { type: "context", elements: [{ type: "mrkdwn", text: `${mark} ${escape(outcome)}` }] },
    ],
  };
}

const digest = (card: Card) =>
  JSON.stringify([
    card.title,
    card.lines ?? [],
    card.code ?? "",
    (card.options ?? []).map((option) => [option.id, option.label]),
    (card.fields ?? []).map((field) => field.key),
    (card.links ?? []).map((link) => link.url),
    card.expires_at ?? 0,
    card.unsupported ?? "",
  ]);

interface PlanInput {
  cards: Card[];
  /** Keys grokbot-admin says are gone for good (their bot was deleted). */
  gone?: string[];
  posted: Record<string, Posted>;
  now: number;
  owner: string;
  /** Where a card without a Slack thread goes. */
  fallback: string;
}

interface Post extends Message {
  key: string;
  channel: string;
  record: Omit<Posted, "channel" | "ts" | "team">;
}

interface Update extends Message {
  key: string;
  channel: string;
  ts: string;
  team: string;
  record: Posted;
}

/**
 * One poll's work: which cards to post, which posted cards to rewrite, and which records to
 * forget. A card is posted once, while it is pending; after that its message only changes.
 */
export function plan({ cards, gone = [], posted, now, owner, fallback }: PlanInput) {
  const posts: Post[] = [];
  const updates: Update[] = [];
  const forget: string[] = [];
  const seen = new Set<string>();
  for (const card of cards) {
    seen.add(card.key);
    const record = posted[card.key];
    if (!record) {
      if (card.state !== "pending") continue;
      if (card.asked_at && now - card.asked_at > MAX_AGE_MS) continue;
      const channel = card.slack?.channel || fallback;
      if (!channel) continue;
      posts.push({
        key: card.key,
        channel,
        ...pendingMessage(card, owner),
        record: {
          state: "pending",
          digest: digest(card),
          at: now,
          ...(card.expires_at ? { expires_at: card.expires_at } : {}),
          card,
        },
      });
      continue;
    }
    if (record.state === "done") continue;
    if (card.state === "done") {
      updates.push({
        key: card.key,
        channel: record.channel,
        ts: record.ts,
        team: record.team,
        ...doneMessage(card, card.outcome || "No longer waiting"),
        record: { ...record, state: "done", done_at: now, card: undefined },
      });
    } else if (digest(card) !== record.digest) {
      updates.push({
        key: card.key,
        channel: record.channel,
        ts: record.ts,
        team: record.team,
        ...pendingMessage(card, owner),
        record: {
          ...record,
          digest: digest(card),
          ...(card.expires_at ? { expires_at: card.expires_at } : {}),
          card,
        },
      });
    }
  }
  for (const [key, record] of Object.entries(posted)) {
    if (record.state === "done") {
      if (now - (record.done_at ?? record.at) > KEEP_DONE_MS) forget.push(key);
      continue;
    }
    if (seen.has(key) || !record.card) continue;
    // Grok Bot no longer lists it: its bot is gone, or it expired while nothing was read.
    const outcome = gone.includes(key)
      ? "The bot was deleted"
      : record.expires_at && now > record.expires_at + 60_000
        ? "Expired"
        : "";
    if (!outcome) continue;
    updates.push({
      key,
      channel: record.channel,
      ts: record.ts,
      team: record.team,
      ...doneMessage(record.card, outcome),
      record: { ...record, state: "done", done_at: now, card: undefined },
    });
  }
  return { posts, updates, forget };
}

/** What a clicked button means. `open` asks for the modal; `link` only needs its ack. */
export function readAction(actionId: string, value: string) {
  const name = actionId.startsWith(actionPrefix) ? actionId.slice(actionPrefix.length) : "";
  if (name === "open") return { kind: "open" as const, key: value };
  if (/^link_\d+$/.test(name)) return { kind: "link" as const, key: value };
  if (/^option_\d+$/.test(name)) {
    try {
      const parsed = JSON.parse(value) as { k?: unknown; o?: unknown };
      if (typeof parsed.k === "string" && typeof parsed.o === "string")
        return { kind: "option" as const, key: parsed.k, option: parsed.o };
    } catch {}
  }
  return { kind: "unknown" as const, key: "" };
}

/** The modal that collects a card's fields. Its metadata carries the card and the field keys. */
export function modal(card: Card) {
  const fields = (card.fields ?? []).slice(0, 40);
  const lines = (card.lines ?? []).map((line) => escape(line.trim())).filter(Boolean);
  const blocks: unknown[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: clip([`*${escape(card.title)}*`, ...lines].join("\n"), SECTION_LIMIT),
      },
    },
    ...fields.map((field, index) => ({
      type: "input",
      block_id: `f${index}`,
      optional: Boolean(field.optional),
      label: { type: "plain_text", text: clip(field.label || field.key, 150) },
      ...(field.hint ? { hint: { type: "plain_text", text: clip(field.hint, 150) } } : {}),
      element: field.choices?.length
        ? {
            type: field.multiple ? "multi_static_select" : "static_select",
            action_id: "v",
            options: field.choices.slice(0, 100).map((choice) => ({
              text: { type: "plain_text", text: clip(choice.label || choice.value, 75) },
              value: clip(choice.value, 150),
            })),
          }
        : {
            type: "plain_text_input",
            action_id: "v",
            ...(field.multiline ? { multiline: true } : {}),
            ...(field.placeholder
              ? { placeholder: { type: "plain_text", text: clip(field.placeholder, 150) } }
              : {}),
            ...(field.initial ? { initial_value: clip(field.initial, 3000) } : {}),
          },
    })),
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: "This goes straight to Grok Bot. It isn't posted in Slack, logged, or shown to Hermes.",
        },
      ],
    },
  ];
  return {
    type: "modal",
    callback_id: viewCallback,
    private_metadata: JSON.stringify({ k: card.key, f: fields.map((field) => field.key) }),
    title: { type: "plain_text", text: "Grok Bot" },
    submit: { type: "plain_text", text: "Send" },
    close: { type: "plain_text", text: "Cancel" },
    blocks,
  };
}

interface SubmittedValue {
  value?: string | null;
  selected_option?: { value?: string } | null;
  selected_options?: { value?: string }[] | null;
}

interface SubmittedView {
  private_metadata?: string;
  state?: { values?: Record<string, Record<string, SubmittedValue>> };
}

/** The card and the typed values from a submitted modal, keyed as Grok Bot named the fields. */
export function readSubmission(view: SubmittedView) {
  let key = "";
  let names: string[] = [];
  try {
    const metadata = JSON.parse(view.private_metadata ?? "") as { k?: unknown; f?: unknown };
    if (typeof metadata.k === "string") key = metadata.k;
    if (Array.isArray(metadata.f)) names = metadata.f.filter((name) => typeof name === "string");
  } catch {}
  const values: Record<string, string> = {};
  names.forEach((name, index) => {
    const given = view.state?.values?.[`f${index}`]?.v;
    const picks =
      given?.selected_options ?? (given?.selected_option ? [given.selected_option] : []);
    const value = picks.length
      ? picks.map((pick) => pick.value ?? "").join("\n")
      : (given?.value ?? "");
    if (value !== "") values[name] = value;
  });
  return { key, values };
}

/** The line under a card Leon answered in Slack. A typed value is never repeated. */
export function answeredOutcome(card: Card | undefined, option: string, typed: boolean) {
  if (typed) return "Sent from Slack";
  const label = card?.options?.find((candidate) => candidate.id === option)?.label;
  return label ? `${label} (from Slack)` : "Answered from Slack";
}
