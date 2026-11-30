Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
// grok_bot_cards/feature.ts
/** Block Kit `action_id`s start with this; the modal's `callback_id` is `viewCallback`. */
const actionPrefix = "grok_bot_card_";
const viewCallback = "grok_bot_card_submit";
// grok_bot_cards/policy.ts
const SECTION_LIMIT = 2900;
const CODE_LIMIT = 1200;
const BUTTON_LIMIT = 75;
/** A card older than this is history when the plugin first sees it, not something to post. */
const MAX_AGE_MS = 432e5;
/** A closed card's record is kept this long, so a late poll can't post it again. */
const KEEP_DONE_MS = 864e5;
const TORONTO_TIME = new Intl.DateTimeFormat("en-CA", {
	timeZone: "America/Toronto",
	hour: "numeric",
	minute: "2-digit",
	hour12: true
});
const clip = (text, limit) => Array.from(text).length > limit ? `${Array.from(text).slice(0, limit - 1).join("")}…` : text;
/** Slack reads `<…>` as a mention or link, so a bot's text never keeps its own. */
const escape = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const permalink = (channel, ts) => `https://app.slack.com/archives/${channel}/p${ts.replace(".", "")}`;
function header(card, owner, ping) {
	const parts = [`🤖 *${card.bot.startsWith("Task slack:") ? "Grok task bot" : escape(clip(card.bot || "Grok Bot", 80))}*`];
	if (card.slack) parts.push(`<${permalink(card.slack.channel, card.slack.thread_ts)}|its Slack conversation>`);
	if (ping && owner) parts.push(`<@${owner}> it's waiting for you`);
	return {
		type: "context",
		elements: [{
			type: "mrkdwn",
			text: parts.join(" · ")
		}]
	};
}
function body(card) {
	const lines = (card.lines ?? []).map((line) => escape(line.trim())).filter(Boolean);
	const text = [`*${escape(card.title.trim() || "Grok Bot is asking")}*`, ...lines].join("\n");
	const blocks = [{
		type: "section",
		text: {
			type: "mrkdwn",
			text: clip(text, SECTION_LIMIT)
		}
	}];
	if (card.code?.trim()) {
		const code = clip(card.code.trim(), CODE_LIMIT).replace(/```/g, "ʼʼʼ");
		blocks.push({
			type: "section",
			text: {
				type: "mrkdwn",
				text: `\`\`\`${escape(code)}\`\`\``
			}
		});
	}
	return blocks;
}
const button = (text, id, value, extra = {}) => ({
	type: "button",
	text: {
		type: "plain_text",
		text: clip(text, BUTTON_LIMIT),
		emoji: true
	},
	action_id: `${actionPrefix}${id}`,
	value,
	...extra
});
/** The card as Leon sees it while Grok Bot waits. */
function pendingMessage(card, owner) {
	const blocks = [header(card, owner, true), ...body(card)];
	const buttons = [];
	(card.links ?? []).slice(0, 3).forEach((link, index) => buttons.push(button(link.label, `link_${index}`, card.key, {
		url: link.url,
		...index === 0 ? { style: "primary" } : {}
	})));
	const options = (card.options ?? []).slice(0, 20).map((option, index) => button(option.label, `option_${index}`, JSON.stringify({
		k: card.key,
		o: option.id
	}), option.style ? { style: option.style } : {}));
	const main = !card.links?.length && !(card.options ?? []).some((option) => option.style);
	const form = card.fields?.length ? [button(card.input_label ?? "Fill in", "open", card.key, main ? { style: "primary" } : {})] : [];
	buttons.push(...main ? [...form, ...options] : [...options, ...form]);
	if (buttons.length) blocks.push({
		type: "actions",
		elements: buttons
	});
	const notes = [];
	if (card.unsupported) notes.push(escape(card.unsupported));
	if (card.fields?.some((field) => field.secret)) notes.push("What you type goes straight to Grok Bot: it isn't posted, logged, or shown to Hermes.");
	if (card.expires_at) {
		const seconds = Math.floor(card.expires_at / 1e3);
		notes.push(`Expires <!date^${seconds}^{time}|${TORONTO_TIME.format(card.expires_at)} Toronto time>`);
	}
	if (notes.length) blocks.push({
		type: "context",
		elements: [{
			type: "mrkdwn",
			text: notes.join(" · ")
		}]
	});
	return {
		text: `Grok Bot needs you: ${clip(card.title, 200)}`,
		blocks
	};
}
/** The same card once it is over: what was asked, and how it ended. No buttons, no ping. */
function doneMessage(card, outcome) {
	const mark = /^(den|expir|fail|dismiss|skip|cancel|no longer|the bot)/i.test(outcome) ? "⚪" : "✅";
	return {
		text: `Grok Bot: ${clip(card.title, 200)} (${outcome})`,
		blocks: [
			header(card, "", false),
			...body(card),
			{
				type: "context",
				elements: [{
					type: "mrkdwn",
					text: `${mark} ${escape(outcome)}`
				}]
			}
		]
	};
}
const digest = (card) => JSON.stringify([
	card.title,
	card.lines ?? [],
	card.code ?? "",
	(card.options ?? []).map((option) => [option.id, option.label]),
	(card.fields ?? []).map((field) => field.key),
	(card.links ?? []).map((link) => link.url),
	card.expires_at ?? 0,
	card.unsupported ?? ""
]);
/**
* One poll's work: which cards to post, which posted cards to rewrite, and which records to
* forget. A card is posted once, while it is pending; after that its message only changes.
*/
function plan({ cards, gone = [], posted, now, owner, fallback }) {
	const posts = [];
	const updates = [];
	const forget = [];
	const seen = /* @__PURE__ */ new Set();
	for (const card of cards) {
		seen.add(card.key);
		const record = posted[card.key];
		if (!record) {
			if (card.state !== "pending") continue;
			if (card.asked_at && now - card.asked_at > 432e5) continue;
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
					...card.expires_at ? { expires_at: card.expires_at } : {},
					card
				}
			});
			continue;
		}
		if (record.state === "done") continue;
		if (card.state === "done") updates.push({
			key: card.key,
			channel: record.channel,
			ts: record.ts,
			team: record.team,
			...doneMessage(card, card.outcome || "No longer waiting"),
			record: {
				...record,
				state: "done",
				done_at: now,
				card: void 0
			}
		});
		else if (digest(card) !== record.digest) updates.push({
			key: card.key,
			channel: record.channel,
			ts: record.ts,
			team: record.team,
			...pendingMessage(card, owner),
			record: {
				...record,
				digest: digest(card),
				...card.expires_at ? { expires_at: card.expires_at } : {},
				card
			}
		});
	}
	for (const [key, record] of Object.entries(posted)) {
		if (record.state === "done") {
			if (now - (record.done_at ?? record.at) > 864e5) forget.push(key);
			continue;
		}
		if (seen.has(key) || !record.card) continue;
		const outcome = gone.includes(key) ? "The bot was deleted" : record.expires_at && now > record.expires_at + 6e4 ? "Expired" : "";
		if (!outcome) continue;
		updates.push({
			key,
			channel: record.channel,
			ts: record.ts,
			team: record.team,
			...doneMessage(record.card, outcome),
			record: {
				...record,
				state: "done",
				done_at: now,
				card: void 0
			}
		});
	}
	return {
		posts,
		updates,
		forget
	};
}
/** What a clicked button means. `open` asks for the modal; `link` only needs its ack. */
function readAction(actionId, value) {
	const name = actionId.startsWith("grok_bot_card_") ? actionId.slice(14) : "";
	if (name === "open") return {
		kind: "open",
		key: value
	};
	if (/^link_\d+$/.test(name)) return {
		kind: "link",
		key: value
	};
	if (/^option_\d+$/.test(name)) try {
		const parsed = JSON.parse(value);
		if (typeof parsed.k === "string" && typeof parsed.o === "string") return {
			kind: "option",
			key: parsed.k,
			option: parsed.o
		};
	} catch {}
	return {
		kind: "unknown",
		key: ""
	};
}
/** The modal that collects a card's fields. Its metadata carries the card and the field keys. */
function modal(card) {
	const fields = (card.fields ?? []).slice(0, 40);
	const lines = (card.lines ?? []).map((line) => escape(line.trim())).filter(Boolean);
	const blocks = [
		{
			type: "section",
			text: {
				type: "mrkdwn",
				text: clip([`*${escape(card.title)}*`, ...lines].join("\n"), SECTION_LIMIT)
			}
		},
		...fields.map((field, index) => ({
			type: "input",
			block_id: `f${index}`,
			optional: Boolean(field.optional),
			label: {
				type: "plain_text",
				text: clip(field.label || field.key, 150)
			},
			...field.hint ? { hint: {
				type: "plain_text",
				text: clip(field.hint, 150)
			} } : {},
			element: field.choices?.length ? {
				type: field.multiple ? "multi_static_select" : "static_select",
				action_id: "v",
				options: field.choices.slice(0, 100).map((choice) => ({
					text: {
						type: "plain_text",
						text: clip(choice.label || choice.value, 75)
					},
					value: clip(choice.value, 150)
				}))
			} : {
				type: "plain_text_input",
				action_id: "v",
				...field.multiline ? { multiline: true } : {},
				...field.placeholder ? { placeholder: {
					type: "plain_text",
					text: clip(field.placeholder, 150)
				} } : {},
				...field.initial ? { initial_value: clip(field.initial, 3e3) } : {}
			}
		})),
		{
			type: "context",
			elements: [{
				type: "mrkdwn",
				text: "This goes straight to Grok Bot. It isn't posted in Slack, logged, or shown to Hermes."
			}]
		}
	];
	return {
		type: "modal",
		callback_id: viewCallback,
		private_metadata: JSON.stringify({
			k: card.key,
			f: fields.map((field) => field.key)
		}),
		title: {
			type: "plain_text",
			text: "Grok Bot"
		},
		submit: {
			type: "plain_text",
			text: "Send"
		},
		close: {
			type: "plain_text",
			text: "Cancel"
		},
		blocks
	};
}
/** The card and the typed values from a submitted modal, keyed as Grok Bot named the fields. */
function readSubmission(view) {
	let key = "";
	let names = [];
	try {
		const metadata = JSON.parse(view.private_metadata ?? "");
		if (typeof metadata.k === "string") key = metadata.k;
		if (Array.isArray(metadata.f)) names = metadata.f.filter((name) => typeof name === "string");
	} catch {}
	const values = {};
	names.forEach((name, index) => {
		const given = view.state?.values?.[`f${index}`]?.v;
		const picks = given?.selected_options ?? (given?.selected_option ? [given.selected_option] : []);
		const value = picks.length ? picks.map((pick) => pick.value ?? "").join("\n") : given?.value ?? "";
		if (value !== "") values[name] = value;
	});
	return {
		key,
		values
	};
}
/** The line under a card Leon answered in Slack. A typed value is never repeated. */
function answeredOutcome(card, option, typed) {
	if (typed) return "Sent from Slack";
	const label = card?.options?.find((candidate) => candidate.id === option)?.label;
	return label ? `${label} (from Slack)` : "Answered from Slack";
}
exports.KEEP_DONE_MS = KEEP_DONE_MS;
exports.MAX_AGE_MS = MAX_AGE_MS;
exports.answeredOutcome = answeredOutcome;
exports.doneMessage = doneMessage;
exports.escape = escape;
exports.modal = modal;
exports.pendingMessage = pendingMessage;
exports.plan = plan;
exports.readAction = readAction;
exports.readSubmission = readSubmission;
