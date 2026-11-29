"""The leon plugin's own loader: feature order, LEON_PLUGIN_DISABLED, and a feature that fails."""

from __future__ import annotations

import importlib.util
import logging
import pathlib
import sys
import types

import pytest

_ROOT = pathlib.Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location("leon_loader", _ROOT / "__init__.py")
leon = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = leon
_spec.loader.exec_module(leon)


class Ctx:
    """Records what reaches Hermes."""

    def __init__(self, refuse: str | None = None):
        self.calls = []
        self.disposed = []
        self.refuse = refuse
        self.manifest = types.SimpleNamespace(name="leon")

    def _register(self, kind):
        def register(name, *args, **kwargs):
            if name == self.refuse:
                raise ValueError(f"refused {name}")
            self.calls.append((kind, name))
            return types.SimpleNamespace(dispose=lambda: self.disposed.append(name))

        return register

    def __getattr__(self, attribute):
        if attribute.startswith("register_"):
            return self._register(attribute.removeprefix("register_"))
        raise AttributeError(attribute)


def _features(monkeypatch, **registers):
    """Install stand-in features under the loader's package and load only those."""
    monkeypatch.setattr(leon, "FEATURES", tuple(registers))
    for folder, register in registers.items():
        monkeypatch.setitem(sys.modules, f"{leon.__name__}.{folder}", types.SimpleNamespace(register=register))


def test_features_are_every_folder_in_the_separate_plugins_load_order():
    folders = sorted(path.parent.name for path in _ROOT.glob("*/__init__.py"))
    assert sorted(leon.FEATURES) == folders
    # Hermes loaded the separate plugins alphabetically by name, and the Slack patches depend on it.
    assert list(leon.FEATURES) == sorted(leon.FEATURES, key=lambda folder: folder.replace("_", "-"))


def test_disabled_features_take_names_or_folders():
    assert leon.disabled_features("") == set()
    assert leon.disabled_features(" slack-auto-join, hermes22muse ,, grok_box_browser") == {
        "slack_auto_join", "hermes22muse", "grok_box_browser"}


def test_features_register_in_order_and_a_failing_one_registers_nothing(monkeypatch, caplog):
    monkeypatch.delenv(leon.DISABLED_ENV, raising=False)

    def first(ctx):
        ctx.register_tool("first_tool")
        ctx.register_platform_handler("slack")

    def broken(ctx):
        ctx.register_tool("broken_tool")
        raise RuntimeError("no settings")

    def last(ctx):
        assert ctx.manifest.name == "leon"  # anything but register_* reaches Hermes directly
        ctx.register_hook("pre_llm_call")

    _features(monkeypatch, first=first, broken=broken, last=last)
    ctx = Ctx()
    with caplog.at_level(logging.ERROR):
        leon.register(ctx)
    assert ctx.calls == [("tool", "first_tool"), ("platform_handler", "slack"), ("hook", "pre_llm_call")]
    assert "leon: broken didn't load" in caplog.text


def test_a_registration_hermes_refuses_releases_the_rest_of_that_feature(monkeypatch, caplog):
    monkeypatch.delenv(leon.DISABLED_ENV, raising=False)

    def tools(ctx):
        ctx.register_tool("kept")
        ctx.register_tool("refused")

    _features(monkeypatch, tools=tools, other=lambda ctx: ctx.register_tool("other"))
    ctx = Ctx(refuse="refused")
    with caplog.at_level(logging.ERROR):
        leon.register(ctx)
    assert ctx.calls == [("tool", "kept"), ("tool", "other")]
    assert ctx.disposed == ["kept"]
    assert "leon: tools didn't load" in caplog.text


def test_every_features_slack_factory_is_wired(monkeypatch):
    # Hermes skips a factory whose (plugin, __qualname__) it already wired; most features call
    # theirs `wire`, and on 2026-11-26 only the first of them was wired.
    monkeypatch.delenv(leon.DISABLED_ENV, raising=False)
    wired = []

    def feature(label):
        def wire(native, adapter):
            wired.append((label, native, adapter))

        wire.__qualname__ = "wire"
        return lambda ctx: ctx.register_platform_handler("slack", wire)

    factories = []
    ctx = types.SimpleNamespace(register_platform_handler=lambda platform, factory: factories.append(factory),
                                manifest=types.SimpleNamespace(name="leon"))
    _features(monkeypatch, first=feature("first"), second=feature("second"))
    leon.register(ctx)
    seen = set()
    for factory in factories:  # BasePlatformAdapter._wire_plugin_handlers
        key = ("leon", factory.__qualname__)
        if key not in seen:
            seen.add(key)
            factory("native", "adapter")
    assert wired == [("first", "native", "adapter"), ("second", "native", "adapter")]
    assert [factory.__qualname__ for factory in factories] == ["first.wire", "second.wire"]


def test_leon_plugin_disabled_skips_a_feature(monkeypatch):
    monkeypatch.setenv(leon.DISABLED_ENV, "slack-auto-join")
    _features(monkeypatch, slack_auto_join=pytest.fail, slack_flat_replies=lambda ctx: ctx.register_tool("flat"))
    ctx = Ctx()
    leon.register(ctx)
    assert ctx.calls == [("tool", "flat")]


def test_grok_and_codex_open_separate_threads_and_codex_replies_queue(tmp_path, monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock

    from leon_loader import agent_threads

    team, channel, owner = "T0123456789", "C0123456789", "U0123456789"
    source = "1795000000.000001"
    messages = {}
    posts = []

    async def post(**kwargs):
        ts = f"1795000001.{len(posts) + 1:06}"
        posts.append(kwargs)
        messages[ts] = {"ts": ts, "user": "UHERMES", "blocks": kwargs["blocks"]}
        return {"ok": True, "ts": ts, "channel": channel}

    client = types.SimpleNamespace(
        chat_postMessage=post,
        conversations_history=AsyncMock(side_effect=lambda **kwargs: {"messages": [messages[kwargs["oldest"]]]}
                                        if kwargs["oldest"] in messages else {"messages": []}),
    )
    raw = AsyncMock()
    adapter = types.SimpleNamespace(
        _team_clients={team: client}, _team_bot_user_ids={team: "UHERMES"},
        _outbound_blocked=lambda *args: False, _get_client=lambda *args, **kwargs: client,
        _handle_slack_message_impl=raw, disconnect=AsyncMock(),
    )
    hooks = {}
    ctx = types.SimpleNamespace(
        register_platform_handler=lambda platform, factory: factory(None, adapter),
        register_hook=lambda name, hook: hooks.update({name: hook}),
    )
    env = {"PLATFORM": "slack", "SCOPE_ID": team, "CHAT_ID": channel, "THREAD_ID": source}
    monkeypatch.setitem(sys.modules, "hermes_constants",
                        types.SimpleNamespace(get_hermes_home=lambda: tmp_path))
    monkeypatch.setitem(sys.modules, "gateway.session_context",
                        types.SimpleNamespace(get_session_env=lambda key: env.get(key.removeprefix("HERMES_SESSION_"))))
    monkeypatch.setenv("AUTOLINEAR_USER_ID", owner)
    async def check():
        agent_threads.register(ctx)
        pre = hooks["pre_tool_call"]
        try:
            grok = await asyncio.to_thread(pre, "mcp_grok_grok_bot_send", {}, "first")
            another = await asyncio.to_thread(pre, "mcp_grok_grok_bot_send", {}, "second")
            assert grok["args"]["slack_thread_ts"] != another["args"]["slack_thread_ts"]
            assert await asyncio.to_thread(pre, "mcp_grok_grok_bot_send", grok["args"], "reply") == grok

            tool = "mcp_beeper_send_message"
            room = "!room:example"
            codex = await asyncio.to_thread(pre, tool, {**grok["args"], "room_id": room}, "codex")
            root = codex["args"]["slack_thread_ts"]
            assert len(posts) == 3
            assert [post["blocks"][0]["block_id"] for post in posts] == [
                "leonsilicon_agent_thread/grok", "leonsilicon_agent_thread/grok", "leonsilicon_agent_thread/codex",
            ]
            route = {**codex["args"], "room_id": room}
            reply = {"channel": channel, "thread_ts": root, "ts": "1795000002.000001",
                     "user": owner, "text": "Keep the original filename"}
            for _ in range(2):
                await adapter._handle_slack_message_impl(reply, {"team_id": team})
            store = adapter._leon_agent_threads[2]
            assert not store.pending()
            hooks["post_tool_call"](tool, route, {"event_id": "$123", "slack_identifier": f"slack:{channel}/{root}"})
            [queued] = store.pending()
            assert queued["text"] == reply["text"]
            store.finish(queued, True)
            await adapter._handle_slack_message_impl(reply, {"team_id": team})
            assert not store.pending()
            await adapter._handle_slack_message_impl(
                {**reply, "client_msg_id": "de1e6a7e-c0de-4000-8000-000000000001"}, {"team_id": team},
            )
            raw.assert_awaited_once()
        finally:
            await adapter.disconnect()

    asyncio.run(check())
