import asyncio
import importlib.util
import json
import logging
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

_ROOT = Path(__file__).resolve().parents[1]


def _feature(folder: str, name: str | None = None):
    """A fresh copy of one of the leon plugin's features, imported under ``leon`` as Hermes does."""
    if "leon" not in sys.modules:
        root = importlib.util.spec_from_file_location("leon", _ROOT / "__init__.py")
        sys.modules["leon"] = importlib.util.module_from_spec(root)
        root.loader.exec_module(sys.modules["leon"])
    spec = importlib.util.spec_from_file_location(f"leon.{name or folder}", _ROOT / folder / "__init__.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


plugin = _feature("grok_bot_cards")

TEAM = "T000000001"
LEON = "U0LEON00001"
CHANNEL = "C0TASK00001"
DM = "D0LEONDM01"
KEY = "agent-1/t1s1"
SECRET = "sk_live_do_not_leak"


def card(**extra):
    return {
        "key": KEY, "agent_id": "agent-1", "entry_id": "t1s1",
        "bot": f"Task slack:{CHANNEL}/1796010676.617399", "type": "widget",
        "title": "How should I sign in to Google?", "lines": [],
        "options": [{"id": "o0", "label": "Ask 1Password again", "style": "primary"},
                    {"id": "dismiss", "label": "Skip"}],
        "fields": [], "links": [], "state": "pending", "asked_at": int(time.time() * 1000),
        "slack": {"channel": CHANNEL, "thread_ts": "1796010676.617399"}, **extra}


def secret_card():
    return card(type="secret-request", title="Stripe API key", options=[], input_label="Enter it",
                fields=[{"key": "value", "label": "Stripe API key", "secret": True}])


class Admin:
    """grokbot-admin: the cards it lists, what it says to an answer, and every request it got."""

    def __init__(self, cards=(), answer=None, delay=0.0):
        self.cards = list(cards)
        self.gone: list[str] = []
        self.hot = False
        self.answer = answer or {"ok": True, "done": True}
        self.delay = delay
        self.requests: list[tuple[str, dict]] = []

    def __call__(self, settings, path, body):
        self.requests.append((path, body))
        if path == "/cards":
            return {"ok": True, "cards": self.cards, "gone": self.gone, "hot": self.hot}
        if self.delay:
            time.sleep(self.delay)
        return self.answer

    def sent(self, path):
        return [body for seen, body in self.requests if seen == path]


class CardTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, {
            "GROK_BOT_CARDS_TOKEN": "token", "GROK_BOT_CARDS_USER_ID": LEON,
            "GROK_BOT_CARDS_URL": "https://grokbot-admin.test", "HERMES_HOME": str(self.directory)}))
        os.environ.pop("GROK_BOT_CARDS_CHANNEL", None)
        self.posted = 0

        async def post_message(**kwargs):
            self.posted += 1
            return {"ok": True, "channel": kwargs["channel"], "ts": f"1796020000.00010{self.posted}"}

        self.client = SimpleNamespace(
            chat_postMessage=AsyncMock(side_effect=post_message), chat_update=AsyncMock(return_value={"ok": True}),
            chat_postEphemeral=AsyncMock(return_value={"ok": True}), views_open=AsyncMock(return_value={"ok": True}),
            conversations_open=AsyncMock(return_value={"ok": True, "channel": {"id": DM}}))
        self.adapter = SimpleNamespace(_running=True, _team_clients={TEAM: self.client},
                                       _outbound_blocked=lambda *_: False)

    def service(self, admin):
        return plugin.Cards(self.adapter, plugin.State(self.directory / "state.json"), post=admin)

    def click(self, action_id, value, user=LEON):
        body = {"user": {"id": user}, "team": {"id": TEAM}, "channel": {"id": CHANNEL},
                "trigger_id": "trigger-1"}
        return body, {"action_id": action_id, "value": value}

    async def test_a_waiting_card_is_posted_once_in_its_bots_channel(self):
        admin = Admin([card()])
        service = self.service(admin)
        self.assertTrue(await service.poll())
        self.client.chat_postMessage.assert_awaited_once()
        sent = self.client.chat_postMessage.await_args.kwargs
        self.assertEqual(sent["channel"], CHANNEL)
        self.assertEqual(sent["text"], "Grok Bot needs you: How should I sign in to Google?")
        self.assertIn(f"<@{LEON}>", json.dumps(sent["blocks"]))
        self.assertNotIn("thread_ts", sent)  # top-level: a thread reply notifies no one

        await service.poll()
        self.client.chat_postMessage.assert_awaited_once()
        # The second poll asks about the card it has on screen.
        self.assertEqual(admin.sent("/cards"), [{"track": []}, {"track": [KEY]}])
        # A restart keeps it: the record is on disk.
        again = self.service(admin)
        await again.poll()
        self.client.chat_postMessage.assert_awaited_once()

    async def test_a_card_without_a_thread_or_a_reachable_channel_goes_to_leons_dm(self):
        service = self.service(Admin([card(slack=None, bot="Instagram Bot")]))
        await service.poll()
        self.client.conversations_open.assert_awaited_once_with(users=LEON)
        self.assertEqual(self.client.chat_postMessage.await_args.kwargs["channel"], DM)

        async def not_in_channel(**kwargs):
            if kwargs["channel"] == CHANNEL:
                raise RuntimeError("not_in_channel")
            return {"ok": True, "channel": kwargs["channel"], "ts": "1796020000.000200"}

        self.client.chat_postMessage = AsyncMock(side_effect=not_in_channel)
        other = plugin.Cards(self.adapter, plugin.State(self.directory / "other.json"), post=Admin([card()]))
        await other.poll()
        self.assertEqual([call.kwargs["channel"] for call in self.client.chat_postMessage.await_args_list],
                         [CHANNEL, DM])
        self.assertEqual(other.state.cards[KEY]["channel"], DM)

    async def test_a_dm_that_cant_be_opened_doesnt_stop_cards_with_a_channel(self):
        self.client.conversations_open = AsyncMock(side_effect=RuntimeError("missing_scope"))
        service = self.service(Admin([card(), card(key="agent-2/t1s1", slack=None, bot="Instagram Bot")]))
        await service.poll()
        self.assertEqual([call.kwargs["channel"] for call in self.client.chat_postMessage.await_args_list],
                         [CHANNEL])
        self.assertEqual(list(service.state.cards), [KEY])

    async def test_a_card_that_ended_elsewhere_is_rewritten(self):
        admin = Admin([card()])
        service = self.service(admin)
        await service.poll()
        admin.cards = [card(state="done", outcome="Answered: Ask 1Password again", options=[])]
        self.assertFalse(await service.poll())
        update = self.client.chat_update.await_args.kwargs
        self.assertEqual((update["channel"], update["ts"]), (CHANNEL, "1796020000.000101"))
        self.assertIn("Answered: Ask 1Password again", json.dumps(update["blocks"]))
        self.assertNotIn("actions", [block["type"] for block in update["blocks"]])
        self.assertEqual(service.state.cards[KEY]["state"], "done")

    async def test_leons_click_answers_the_card_and_closes_it(self):
        admin = Admin([card()], answer={"ok": True, "done": True, "outcome": "Answered: Ask 1Password again"})
        service = self.service(admin)
        await service.poll()
        ack = AsyncMock()
        body, action = self.click("grok_bot_card_option_0", json.dumps({"k": KEY, "o": "o0"}))
        await service.on_action(ack, body, action)
        ack.assert_awaited_once_with()
        self.assertEqual(admin.sent("/cards/answer"), [{"key": KEY, "option": "o0"}])
        update = self.client.chat_update.await_args.kwargs
        self.assertIn("Answered: Ask 1Password again", json.dumps(update["blocks"]))
        self.assertEqual(service.state.cards[KEY]["state"], "done")
        # The next poll doesn't post it again, even if Grok Bot still lists it as waiting.
        await service.poll()
        self.client.chat_postMessage.assert_awaited_once()

    async def test_only_leon_can_answer(self):
        admin = Admin([card()])
        service = self.service(admin)
        await service.poll()
        body, action = self.click("grok_bot_card_option_0", json.dumps({"k": KEY, "o": "o0"}), user="U0SOMEONE01")
        await service.on_action(AsyncMock(), body, action)
        self.assertEqual(admin.sent("/cards/answer"), [])
        self.assertIn("Only Leon", self.client.chat_postEphemeral.await_args.kwargs["text"])
        self.assertEqual(self.client.chat_postEphemeral.await_args.kwargs["user"], "U0SOMEONE01")

        ack = AsyncMock()
        await service.on_submit(ack, {"user": {"id": "U0SOMEONE01"}, "team": {"id": TEAM}}, {
            "private_metadata": json.dumps({"k": KEY, "f": ["value"]}),
            "state": {"values": {"f0": {"v": {"value": SECRET}}}}})
        self.assertEqual(ack.await_args.kwargs["response_action"], "errors")
        self.assertEqual(admin.sent("/cards/answer"), [])

    async def test_a_refused_answer_leaves_the_card_open_and_tells_leon(self):
        admin = Admin([card()], answer={"ok": False, "error": "That question is closed."})
        service = self.service(admin)
        await service.poll()
        body, action = self.click("grok_bot_card_option_0", json.dumps({"k": KEY, "o": "o0"}))
        await service.on_action(AsyncMock(), body, action)
        self.client.chat_update.assert_not_awaited()
        self.assertEqual(service.state.cards[KEY]["state"], "pending")
        self.assertIn("That question is closed.", self.client.chat_postEphemeral.await_args.kwargs["text"])

    async def test_a_secret_goes_from_the_modal_to_grok_bot_and_nowhere_else(self):
        admin = Admin([secret_card()])
        service = self.service(admin)
        await service.poll()
        body, action = self.click("grok_bot_card_open", KEY)
        await service.on_action(AsyncMock(), body, action)
        opened = self.client.views_open.await_args.kwargs
        self.assertEqual(opened["trigger_id"], "trigger-1")
        self.assertEqual(opened["view"]["callback_id"], "grok_bot_card_submit")

        ack = AsyncMock()
        with self.assertLogs(level="DEBUG") as logs:
            logging.getLogger("leon").debug("start")
            await service.on_submit(ack, {"user": {"id": LEON}, "team": {"id": TEAM}}, {
                "private_metadata": opened["view"]["private_metadata"],
                "state": {"values": {"f0": {"v": {"value": SECRET}}}}})
        ack.assert_awaited_once_with()
        self.assertEqual(admin.sent("/cards/answer"),
                         [{"key": KEY, "option": "submit", "values": {"value": SECRET}}])
        closed = json.dumps(self.client.chat_update.await_args.kwargs)
        self.assertIn("Sent from Slack", closed)
        # Not in Slack, not in the logs, not on disk.
        self.assertNotIn(SECRET, closed)
        self.assertNotIn(SECRET, "\n".join(logs.output))
        self.assertNotIn(SECRET, (self.directory / "state.json").read_text())
        self.assertNotIn(SECRET, json.dumps([call.kwargs for call in self.client.chat_postMessage.await_args_list]))

    async def test_a_refused_secret_keeps_the_modal_open(self):
        admin = Admin([secret_card()], answer={"ok": False, "error": "Type the value first."})
        service = self.service(admin)
        await service.poll()
        ack = AsyncMock()
        await service.on_submit(ack, {"user": {"id": LEON}, "team": {"id": TEAM}}, {
            "private_metadata": json.dumps({"k": KEY, "f": ["value"]}),
            "state": {"values": {"f0": {"v": {"value": "x"}}}}})
        self.assertEqual(ack.await_args.kwargs["response_action"], "errors")
        self.assertIn("Type the value first.", ack.await_args.kwargs["errors"]["f0"])
        self.assertEqual(service.state.cards[KEY]["state"], "pending")

    async def test_a_slow_answer_closes_the_modal_first_and_finishes_after(self):
        admin = Admin([secret_card()], delay=0.3)
        service = self.service(admin)
        await service.poll()
        acked_at = []
        ack = AsyncMock(side_effect=lambda **_: acked_at.append(len(admin.sent("/cards/answer"))))
        with patch.object(plugin, "SUBMIT_WAIT", 0.05):
            await service.on_submit(ack, {"user": {"id": LEON}, "team": {"id": TEAM}}, {
                "private_metadata": json.dumps({"k": KEY, "f": ["value"]}),
                "state": {"values": {"f0": {"v": {"value": SECRET}}}}})
        ack.assert_awaited_once_with()
        self.assertEqual(service.state.cards[KEY]["state"], "done")

    async def test_a_note_after_the_form_closed_goes_to_the_cards_channel(self):
        admin = Admin([secret_card()], delay=0.2, answer={
            "ok": True, "done": False, "note": "Grok Bot is slow to take that."})
        service = self.service(admin)
        await service.poll()
        with patch.object(plugin, "SUBMIT_WAIT", 0.05):
            # A submitted form names no channel: the note goes where the card is.
            await service.on_submit(AsyncMock(), {"user": {"id": LEON}, "team": {"id": TEAM}}, {
                "private_metadata": json.dumps({"k": KEY, "f": ["value"]}),
                "state": {"values": {"f0": {"v": {"value": SECRET}}}}})
        told = self.client.chat_postEphemeral.await_args.kwargs
        self.assertEqual((told["channel"], told["user"]), (CHANNEL, LEON))
        self.assertIn("slow to take that", told["text"])
        self.assertEqual(service.state.cards[KEY]["state"], "pending")
        self.assertEqual(self.client.chat_postMessage.await_count, 1)  # the card itself, no DM

    async def test_a_link_button_only_needs_its_ack(self):
        admin = Admin([card(type="credential-request", options=[],
                            links=[{"label": "Approve in 1Password", "url": "https://grokbot-admin.test/1password#l=x"}])])
        service = self.service(admin)
        await service.poll()
        ack = AsyncMock()
        body, action = self.click("grok_bot_card_link_0", KEY)
        await service.on_action(ack, body, action)
        ack.assert_awaited_once_with()
        self.assertEqual(admin.sent("/cards/answer"), [])
        self.client.chat_update.assert_not_awaited()

    async def test_a_handoff_to_a_grok_bot_speeds_polling_up(self):
        service = self.service(Admin())
        service.start()
        self.addCleanup(service.task.cancel)
        before = time.time()
        service.nudge()
        self.assertGreater(service.hot_until, before + plugin.NUDGE_SECONDS - 5)
        await asyncio.sleep(0)
        self.assertTrue(service.wake.is_set())

    async def test_nothing_runs_without_settings_or_slack(self):
        admin = Admin([card()])
        with patch.dict(os.environ, {"GROK_BOT_CARDS_TOKEN": "", "GROK_BOX_WAKE_TOKEN": ""}):
            self.assertFalse(await self.service(admin).poll())
        self.adapter._running = False
        self.assertFalse(await self.service(admin).poll())
        self.assertEqual(admin.requests, [])


class SettingsTests(unittest.TestCase):
    def test_settings_fall_back_to_what_hermes_cloud_already_has(self):
        with tempfile.TemporaryDirectory() as home:
            relay = Path(home) / "beeperd" / "slack22grokbot"
            relay.mkdir(parents=True)
            (relay / "slack22grokbot.env").write_text("GROK_BOT_ROSTER_MCP_TOKEN='from-the-relay'\n")
            env = {"HERMES_HOME": home, "AUTOLINEAR_USER_ID": LEON}
            with patch.dict(os.environ, env, clear=True):
                self.assertEqual(plugin._settings(), {
                    "token": "from-the-relay", "owner": LEON, "channel": "",
                    "url": "https://grokbot-admin.leonsilicon.ai"})
            with patch.dict(os.environ, {"HERMES_HOME": home}, clear=True):
                self.assertIsNone(plugin._settings())

    def test_a_submitted_modal_never_reaches_the_socket_debug_log(self):
        logger = logging.getLogger("slack_sdk.socket_mode.aiohttp")
        frame = logging.LogRecord("x", logging.DEBUG, "", 0, "received: %s", (
            json.dumps({"view": {"callback_id": plugin.VIEW_CALLBACK, "state": SECRET}}),), None)
        other = logging.LogRecord("x", logging.DEBUG, "", 0, "received: %s", ('{"type":"hello"}',), None)
        self.assertFalse(all(f.filter(frame) for f in logger.filters))
        self.assertTrue(all(f.filter(other) for f in logger.filters))

    def test_the_handlers_are_wired_once_per_slack_app(self):
        registered = []
        native = SimpleNamespace(
            action=lambda pattern: lambda handler: registered.append(("action", pattern.pattern)),
            view=lambda callback: lambda handler: registered.append(("view", callback)),
            middleware=lambda handler: registered.append(("middleware", handler.__name__)))
        adapter = SimpleNamespace(_running=False, _team_clients={})
        with patch.dict(os.environ, {"HERMES_HOME": tempfile.mkdtemp()}):
            plugin.wire(native, adapter)
            plugin.wire(native, adapter)
        self.assertEqual(registered, [("action", "^grok_bot_card_"), ("view", "grok_bot_card_submit"),
                                      ("middleware", "grok_bot_cards_middleware")])


if __name__ == "__main__":
    unittest.main()
