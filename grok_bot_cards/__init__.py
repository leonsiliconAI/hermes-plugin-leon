"""Grok Bot's cards in Slack: approvals, questions, secret and form requests, 1Password requests.

A Grok bot that needs Leon stops and shows a card in the Grok Bot app. This feature shows the same
card in Slack and sends Leon's answer back, so he needs neither the app nor its phone client:

- **Finding cards.** A loop asks grokbot-admin (``POST /cards``), which reads the bots' transcripts
  with Leon's Grok Bot sign-in, every few seconds while a bot is working and every 20 s otherwise.
- **Showing one.** Each pending card is posted once, by Hermes's own bot so the buttons come back
  here: top-level in the channel of the bot's Slack thread, pinging Leon, or in his DM with Hermes
  when the bot has no thread. When the card ends, here or anywhere else, the message is rewritten
  to say how, and its buttons go.
- **Answering.** A button answers at once. A card that needs typing opens a private modal, and what
  Leon types goes from the modal straight to grokbot-admin: it is never posted, logged, or given to
  Hermes's model. Only Leon's clicks count.

The policy (``policy.ts``) decides what to post and builds every message. This module does the
polling, the Slack calls and the storage.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable, Optional

from .._bridge import acall

logger = logging.getLogger(__name__)

FEATURE = "grok-bot-cards"
TOKEN_ENV = "GROK_BOT_CARDS_TOKEN"
URL_ENV = "GROK_BOT_CARDS_URL"
USER_ENV = "GROK_BOT_CARDS_USER_ID"
CHANNEL_ENV = "GROK_BOT_CARDS_CHANNEL"
DEFAULT_URL = "https://grokbot-admin.leonsilicon.ai"
ACTION_PREFIX = "grok_bot_card_"
VIEW_CALLBACK = "grok_bot_card_submit"

START_DELAY = 20.0
#: Between polls while a bot is working or a card is waiting, and otherwise.
HOT_INTERVAL = 4.0
IDLE_INTERVAL = 20.0
#: After Hermes hands a bot work, poll fast for this long: its first card may come within seconds.
NUDGE_SECONDS = 600.0
#: Slack closes a modal's submit after 3 s without an answer, so the modal waits this long for Grok
#: Bot before it closes and the answer finishes in the background.
SUBMIT_WAIT = 2.3
#: grokbot-admin may wake the cloud computer, wait for Grok Bot and then watch the card: ~35 s.
REQUEST_TIMEOUT = 40.0

_SERVICE_ATTR = "_leon_grok_bot_cards"
_WIRED_ATTR = "_leon_grok_bot_cards_wired"


class _DropSubmittedValues(logging.Filter):
    """slack_sdk's Socket Mode client logs every received frame at DEBUG, so a submitted modal would
    put what Leon typed in agent.log with ``logging.level: DEBUG``. Drop those frames."""

    def filter(self, record: logging.LogRecord) -> bool:
        return VIEW_CALLBACK not in record.getMessage()


for _name in ("slack_bolt.AsyncApp", "slack_sdk.socket_mode.aiohttp",
              "slack_sdk.socket_mode.async_client"):
    _logger = logging.getLogger(_name)
    if not any(isinstance(f, _DropSubmittedValues) for f in _logger.filters):
        _logger.addFilter(_DropSubmittedValues())


def _env(name: str, default: str = "") -> str:
    return (os.environ.get(name) or default).strip()


def _env_file_value(path: str, name: str) -> str:
    """One value from a dotenv file, or "" when the file or the key is missing."""
    try:
        with open(path) as handle:
            for line in handle:
                key, sep, value = line.strip().partition("=")
                if sep and key.strip() == name:
                    return value.strip().strip("'\"")
    except OSError:
        pass
    return ""


def _settings() -> Optional[dict[str, str]]:
    """Read on every poll and click, so a change to Hermes's env applies without a restart. Every
    value falls back to one Hermes Cloud already has: slack22grokbot's grokbot-admin token and
    autolinear's ID for Leon."""
    home = _env("HERMES_HOME", "/opt/data")
    token = (_env(TOKEN_ENV) or _env("GROK_BOX_WAKE_TOKEN") or _env_file_value(
        f"{home}/beeperd/slack22grokbot/slack22grokbot.env", "GROK_BOT_ROSTER_MCP_TOKEN"))
    owner = _env(USER_ENV) or _env("AUTOLINEAR_USER_ID")
    if not token or not owner:
        return None
    return {"token": token, "owner": owner, "channel": _env(CHANNEL_ENV),
            "url": (_env(URL_ENV) or DEFAULT_URL).rstrip("/")}


def post_json(settings: dict[str, str], path: str, body: dict[str, Any]) -> dict[str, Any]:
    """One call to grokbot-admin. A refusal comes back as ``{"ok": False, "error": …}``; nothing
    here logs or repeats the request, which may carry a secret."""
    request = urllib.request.Request(
        settings["url"] + path, data=json.dumps(body).encode(), method="POST",
        headers={"Authorization": f"Bearer {settings['token']}", "Content-Type": "application/json",
                 "User-Agent": "hermes-grok-bot-cards"})
    try:
        with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT) as response:
            answer = json.loads(response.read())
    except urllib.error.HTTPError as exc:
        try:
            answer = json.loads(exc.read())
        except ValueError:
            answer = None
        if not isinstance(answer, dict) or "error" not in answer:
            answer = {"error": f"grokbot-admin answered HTTP {exc.code}"}
        answer["ok"] = False
    except (urllib.error.URLError, OSError, ValueError) as exc:
        return {"ok": False, "error": f"grokbot-admin can't be reached ({type(exc).__name__})"}
    return answer if isinstance(answer, dict) else {"ok": False, "error": "grokbot-admin sent no JSON"}


def _state_path() -> Optional[Path]:
    try:
        from plugins.plugin_storage import plugin_data_dir

        return plugin_data_dir(FEATURE) / "state.json"
    except Exception:
        home = os.environ.get("HERMES_HOME")
        if not home:
            return None
        directory = Path(home) / "plugin-data" / FEATURE
        try:
            directory.mkdir(parents=True, exist_ok=True)
        except OSError:
            return None
        return directory / "state.json"


class State:
    """The cards this plugin posted: where each message is and whether it is still waiting."""

    def __init__(self, path: Optional[Path]) -> None:
        self.path = path
        self.cards: dict[str, dict[str, Any]] = {}
        if path is not None and path.exists():
            try:
                cards = json.loads(path.read_text()).get("cards")
                if isinstance(cards, dict):
                    self.cards = {key: value for key, value in cards.items() if isinstance(value, dict)}
            except (OSError, ValueError, AttributeError):
                logger.warning("grok-bot-cards: could not read %s; starting fresh", path, exc_info=True)

    def save(self) -> None:
        if self.path is None:
            return
        temporary = self.path.with_suffix(".tmp")
        try:
            temporary.write_text(json.dumps({"cards": self.cards}))
            os.chmod(temporary, 0o600)
            os.replace(temporary, self.path)
        except OSError:
            logger.warning("grok-bot-cards: could not save %s", self.path, exc_info=True)


class Cards:
    """One per Slack adapter: the poll loop and the handlers for a card's buttons and modal."""

    def __init__(self, adapter: Any, state: State,
                 post: Callable[[dict[str, str], str, dict[str, Any]], dict[str, Any]] = post_json,
                 clock: Callable[[], float] = time.time) -> None:
        self.adapter = adapter
        self.state = state
        self.post = post
        self.clock = clock
        self.task: Optional[asyncio.Task] = None
        self.loop: Optional[asyncio.AbstractEventLoop] = None
        self.wake = asyncio.Event()
        self.hot_until = 0.0
        #: The cards of the last poll, by key: what a click or a modal is about.
        self.cards: dict[str, dict[str, Any]] = {}
        self.answering: set[str] = set()
        self.dm: dict[str, str] = {}
        self.failures = 0

    # -- lifecycle ----------------------------------------------------------------------------

    def start(self) -> None:
        if self.task is not None and not self.task.done():
            return
        try:
            self.loop = asyncio.get_running_loop()
        except RuntimeError:
            return  # No loop yet: the first Slack request starts it.
        self.task = self.loop.create_task(self._run(), name=FEATURE)

    def nudge(self) -> None:
        """Poll now and keep polling fast for a while. Safe from any thread."""
        self.hot_until = self.clock() + NUDGE_SECONDS
        loop = self.loop
        if loop is not None and not loop.is_closed():
            loop.call_soon_threadsafe(self.wake.set)

    async def _run(self) -> None:
        await asyncio.sleep(START_DELAY)
        while True:
            hot = False
            try:
                hot = await self.poll()
                self.failures = 0
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self.failures += 1
                # One line when it starts failing, then one every ~10 minutes.
                if self.failures == 1 or self.failures % 30 == 0:
                    logger.warning("grok-bot-cards: poll failed (%s, %s in a row)", exc, self.failures)
            delay = HOT_INTERVAL if hot or self.clock() < self.hot_until else IDLE_INTERVAL
            self.wake.clear()
            try:
                await asyncio.wait_for(self.wake.wait(), delay)
            except asyncio.TimeoutError:
                pass

    # -- Slack --------------------------------------------------------------------------------

    def _teams(self) -> list[tuple[str, Any]]:
        if not getattr(self.adapter, "_running", False):
            return []
        clients = dict(getattr(self.adapter, "_team_clients", None) or {})
        if not clients and getattr(getattr(self.adapter, "_app", None), "client", None) is not None:
            clients = {"": self.adapter._app.client}
        return list(clients.items())

    def _client(self, team: str) -> Any:
        teams = self._teams()
        for name, client in teams:
            if name == team:
                return client
        return teams[0][1] if teams else None

    def _blocked(self, channel: str) -> bool:
        blocked = getattr(self.adapter, "_outbound_blocked", None)
        try:
            return bool(blocked(channel, "Grok Bot card")) if callable(blocked) else False
        except Exception:
            return False

    async def _fallback(self, settings: dict[str, str], team: str, client: Any) -> str:
        """Where a card without a Slack thread goes: the set channel, or Leon's DM with Hermes."""
        if settings["channel"]:
            return settings["channel"]
        if not self.dm.get(team):
            try:
                opened = await client.conversations_open(users=settings["owner"])
                self.dm[team] = str((opened.get("channel") or {}).get("id") or "")
            except Exception as exc:
                # Cards with a Slack thread still go out; the others wait for the next poll.
                logger.warning("grok-bot-cards: could not open Leon's DM (%s)", exc)
                return ""
        return self.dm[team]

    # -- polling ------------------------------------------------------------------------------

    async def poll(self) -> bool:
        """Post new cards and rewrite changed ones. True while there is reason to poll fast."""
        settings = _settings()
        teams = self._teams()
        if settings is None or not teams:
            return False
        waiting = [key for key, record in self.state.cards.items() if record.get("state") == "pending"]
        data = await asyncio.to_thread(self.post, settings, "/cards", {"track": waiting})
        if not data.get("ok"):
            raise RuntimeError(str(data.get("error") or "grokbot-admin refused")[:200])
        cards = [card for card in data.get("cards") or [] if isinstance(card, dict) and card.get("key")]
        self.cards = {card["key"]: card for card in cards}
        team, client = teams[0]
        fallback = await self._fallback(settings, team, client)
        work = await acall(__file__, "plan", {
            "cards": cards, "gone": data.get("gone") or [], "posted": self.state.cards,
            "now": int(self.clock() * 1000), "owner": settings["owner"], "fallback": fallback})
        changed = False
        for post in work.get("posts") or []:
            sent = await self._post_card(client, post, fallback)
            if sent is None:
                continue
            self.state.cards[post["key"]] = {**post["record"], "channel": sent[0], "ts": sent[1], "team": team}
            changed = True
            logger.info("grok-bot-cards: posted a %s card in %s", self.cards[post["key"]].get("type"), sent[0])
        for update in work.get("updates") or []:
            record = update["record"]
            try:
                await self._client(update.get("team") or team).chat_update(
                    channel=update["channel"], ts=update["ts"], text=update["text"], blocks=update["blocks"])
            except Exception as exc:
                # A deleted message can't be rewritten; keep the record so the card isn't posted again.
                logger.warning("grok-bot-cards: could not update a card in %s (%s)", update["channel"], exc)
            self.state.cards[update["key"]] = record
            changed = True
        for key in work.get("forget") or []:
            changed = self.state.cards.pop(key, None) is not None or changed
        if changed:
            self.state.save()
        return bool(data.get("hot")) or any(
            record.get("state") == "pending" for record in self.state.cards.values())

    async def _post_card(self, client: Any, post: dict[str, Any], fallback: str) -> Optional[tuple[str, str]]:
        """Post in the card's channel, or in the fallback when Hermes can't post there."""
        channels = [post["channel"]] + ([fallback] if fallback and fallback != post["channel"] else [])
        for channel in channels:
            if self._blocked(channel):
                continue
            try:
                sent = await client.chat_postMessage(
                    channel=channel, text=post["text"], blocks=post["blocks"],
                    unfurl_links=False, unfurl_media=False)
                return str(sent.get("channel") or channel), str(sent["ts"])
            except Exception as exc:
                logger.warning("grok-bot-cards: could not post a card in %s (%s)", channel, exc)
        return None

    # -- answering ----------------------------------------------------------------------------

    async def _card(self, key: str) -> Optional[dict[str, Any]]:
        card = self.cards.get(key) or (self.state.cards.get(key) or {}).get("card")
        return card if isinstance(card, dict) else None

    async def _answer(self, key: str, option: str, values: Optional[dict[str, str]]) -> dict[str, Any]:
        settings = _settings()
        if settings is None:
            return {"ok": False, "error": "Grok Bot cards aren't set up on Hermes."}
        body: dict[str, Any] = {"key": key, "option": option}
        if values:
            body["values"] = values
        return await asyncio.to_thread(self.post, settings, "/cards/answer", body)

    async def _close(self, key: str, outcome: str) -> None:
        """Rewrite a card's message to say how it ended."""
        record = self.state.cards.get(key)
        card = await self._card(key)
        if record is None or record.get("state") == "done":
            return
        record.update(state="done", done_at=int(self.clock() * 1000))
        record.pop("card", None)
        self.state.save()
        if card is None:
            return
        message = await acall(__file__, "doneMessage", card, outcome)
        try:
            await self._client(record.get("team") or "").chat_update(
                channel=record["channel"], ts=record["ts"], text=message["text"], blocks=message["blocks"])
        except Exception as exc:
            logger.warning("grok-bot-cards: could not close a card in %s (%s)", record.get("channel"), exc)

    async def _tell(self, body: dict[str, Any], text: str, key: str = "") -> None:
        """A note only the person who clicked sees: in the card's channel, which a submitted form
        doesn't name, so it comes from the card's record."""
        user = str(((body or {}).get("user") or {}).get("id") or "")
        channel = str((((body or {}).get("channel") or {}).get("id")
                       or ((body or {}).get("container") or {}).get("channel_id")
                       or (self.state.cards.get(key) or {}).get("channel") or ""))
        client = self._client(str(((body or {}).get("team") or {}).get("id") or ""))
        if not user or client is None:
            return
        try:
            if channel:
                await client.chat_postEphemeral(channel=channel, user=user, text=text)
            else:
                await client.chat_postMessage(channel=user, text=text)
        except Exception as exc:
            logger.warning("grok-bot-cards: could not tell %s (%s)", user, exc)

    def _is_owner(self, body: dict[str, Any]) -> bool:
        settings = _settings()
        return settings is not None and ((body or {}).get("user") or {}).get("id") == settings["owner"]

    async def _finish(self, key: str, option: str, values: Optional[dict[str, str]],
                      result: dict[str, Any], body: dict[str, Any]) -> None:
        """What Leon sees after Grok Bot took, or refused, his answer."""
        if not result.get("ok"):
            await self._tell(body, f"Grok Bot didn't take that: {str(result.get('error') or 'no reason given')[:500]}", key)
        elif result.get("done", True):
            card = await self._card(key)
            outcome = await acall(__file__, "answeredOutcome", card, option, bool(values))
            await self._close(key, str(result.get("outcome") or outcome))
        elif result.get("note"):
            await self._tell(body, str(result["note"])[:500], key)
        self.nudge()

    async def on_action(self, ack, body, action) -> None:
        await ack()
        if not self._is_owner(body):
            return await self._tell(body, "Only Leon can answer Grok Bot's cards.")
        click = await acall(__file__, "readAction", str((action or {}).get("action_id") or ""),
                            str((action or {}).get("value") or ""))
        key = click.get("key") or ""
        if click.get("kind") == "open":
            card = await self._card(key)
            if card is None:
                return await self._tell(body, "That card is over. Grok Bot will ask again if it still needs it.")
            view = await acall(__file__, "modal", card)
            try:
                await self._client(str(((body or {}).get("team") or {}).get("id") or "")).views_open(
                    trigger_id=str(body.get("trigger_id") or ""), view=view)
            except Exception as exc:
                logger.warning("grok-bot-cards: could not open the modal (%s)", exc)
                await self._tell(body, "Slack didn't open the form. Tap the button again.")
            return
        if click.get("kind") != "option" or key in self.answering:
            return
        self.answering.add(key)
        try:
            option = str(click["option"])
            await self._finish(key, option, None, await self._answer(key, option, None), body)
        finally:
            self.answering.discard(key)

    async def on_submit(self, ack, body, view) -> None:
        """A submitted modal. The values go to grokbot-admin and nowhere else."""
        if not self._is_owner(body):
            return await ack(response_action="errors",
                             errors={"f0": "Only Leon can answer Grok Bot's cards."})
        submitted = await acall(__file__, "readSubmission", {
            "private_metadata": (view or {}).get("private_metadata"),
            "state": (view or {}).get("state")})
        key, values = str(submitted.get("key") or ""), dict(submitted.get("values") or {})
        task = asyncio.ensure_future(self._answer(key, "submit", values))
        values = {name: "" for name in values}
        try:
            result = await asyncio.wait_for(asyncio.shield(task), SUBMIT_WAIT)
        except asyncio.TimeoutError:
            # Grok Bot is slow: close the modal now and finish when it answers.
            await ack()
            result = await task
        else:
            if not result.get("ok"):
                # The modal stays open with what Leon typed, so he can try again.
                return await ack(response_action="errors", errors={
                    "f0": f"Grok Bot didn't take that: {str(result.get('error') or 'no reason given')[:140]}"})
            await ack()
        await self._finish(key, "submit", values, result, body)


# --------------------------------------------------------------------------------------------
# Hermes wiring


#: Every live service, for the hook that speeds polling up (one per Slack adapter; in practice one).
_SERVICES: list["Cards"] = []


def _service(adapter: Any) -> Cards:
    service = getattr(adapter, _SERVICE_ATTR, None)
    if service is None:
        service = Cards(adapter, State(_state_path()))
        setattr(adapter, _SERVICE_ATTR, service)
        _SERVICES.append(service)
    return service


def wire(native: Any, adapter: Any) -> None:
    """``register_platform_handler`` factory, called with each new Bolt ``AsyncApp``."""
    service = _service(adapter)
    if native is not None and not getattr(native, _WIRED_ATTR, False):
        native.action(re.compile(f"^{ACTION_PREFIX}"))(service.on_action)
        native.view(VIEW_CALLBACK)(service.on_submit)
        middleware = getattr(native, "middleware", None)
        if callable(middleware):
            # Hermes builds the app before its loop runs; the first request starts the poll loop.
            async def grok_bot_cards_middleware(next):  # noqa: A002 - Bolt injects by name
                service.start()
                return await next()

            middleware(grok_bot_cards_middleware)
        setattr(native, _WIRED_ATTR, True)
    service.start()
    logger.info("grok-bot-cards: Grok Bot's cards go to Slack%s",
                "" if _settings() else f" (off until {TOKEN_ENV} and {USER_ENV} are set)")


def register(ctx: Any) -> None:
    ctx.register_platform_handler("slack", wire)

    def poll_after_handoff(tool_name: str = "", **_: Any) -> None:
        # Hermes just gave a Grok bot work: its first card may come within seconds.
        if "grok_bot_send" in (tool_name or ""):
            for service in list(_SERVICES):
                service.nudge()

    ctx.register_hook("post_tool_call", poll_after_handoff)
