#!/usr/bin/env python3
"""Unit and security tests for the Linux ToolWindowGate and tear-off window rules."""
import importlib.util
import math
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def load_linux():
    spec = importlib.util.spec_from_file_location("waffle_tool_window_linux", ROOT / "native/linux/waffle.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


linux = load_linux()
Gate = linux.ToolWindowGate


def expect_raises(fn, label):
    try:
        fn()
    except ValueError:
        return
    raise AssertionError(f"Expected ValueError for: {label}")


# 1. Request validation and clamping
assert Gate.is_valid_panel_id("via-fence")
assert Gate.is_valid_panel_id("Panel_01-AZ")
assert Gate.is_valid_panel_id("a" * 64)
for bad_id in ("", "a" * 65, "bad:id", "../x", "a b", None, 123):
    assert not Gate.is_valid_panel_id(bad_id), bad_id

op, spec = Gate.parse_request({
    "operation": "authorize",
    "panelId": "via-fence",
    "title": "T" * 200,
    "bounds": {"x": 100, "y": 120, "w": 760, "h": 560},
    "minSize": {"w": 300, "h": 280},
    "theme": "dark",
})
assert op == "authorize"
assert spec["panelId"] == "via-fence"
assert len(spec["title"]) == 160
assert spec["bounds"] == {"x": 100, "y": 120, "w": 760, "h": 560}
assert spec["minSize"] == {"w": 300, "h": 280}
assert spec["theme"] == "dark"
assert spec["targetName"] is None

# Canonical {left, top, width, height} + {width, height} + display ignored + targetName
op2, spec2 = Gate.parse_request({
    "operation": "authorize",
    "panelId": "drc-rules",
    "title": "DRC Rules",
    "bounds": {"left": 200, "top": 140, "width": 640, "height": 480, "display": "DP-1"},
    "minSize": {"width": 260, "height": 220},
    "targetName": "waffle-tool:inst1:drc-rules",
    "theme": "light",
})
assert op2 == "authorize"
assert spec2["bounds"] == {"x": 200, "y": 140, "w": 640, "h": 480}
assert spec2["minSize"] == {"w": 260, "h": 220}
assert spec2["targetName"] == "waffle-tool:inst1:drc-rules"

for valid_op in ("authorize", "update", "focus", "close"):
    parsed_op, _ = Gate.parse_request({"operation": valid_op, "panelId": "pdn"})
    assert parsed_op == valid_op

expect_raises(lambda: Gate.parse_request({"operation": "eval", "panelId": "pdn"}), "bad op")
expect_raises(lambda: Gate.parse_request({"operation": "authorize", "panelId": "a/b"}), "bad panelId")
expect_raises(lambda: Gate.parse_request({"operation": "authorize", "panelId": "pdn", "theme": "neon"}), "bad theme")
expect_raises(lambda: Gate.parse_request({"operation": "authorize", "panelId": "pdn", "title": 42}), "bad title")
expect_raises(lambda: Gate.parse_request({"operation": "authorize", "panelId": "pdn", "targetName": 42}), "bad targetName type")
expect_raises(lambda: Gate.parse_request({"operation": "authorize", "panelId": "pdn", "targetName": "x" * 129}), "long targetName")
expect_raises(lambda: Gate.parse_request({"operation": "authorize", "panelId": "pdn", "bounds": {"x": 0, "y": 0, "w": 0, "h": 100}}), "zero width")
expect_raises(lambda: Gate.parse_request({"operation": "authorize", "panelId": "pdn", "bounds": {"left": 0, "top": 0, "width": 0, "height": 100}}), "zero left/width")
expect_raises(lambda: Gate.parse_request({"operation": "authorize", "panelId": "pdn", "bounds": {"x": True, "y": 0, "w": 100, "h": 100}}), "bool coord")
expect_raises(lambda: Gate.parse_request({"operation": "authorize", "panelId": "pdn", "bounds": {"x": math.nan, "y": 0, "w": 100, "h": 100}}), "nan coord")
expect_raises(lambda: Gate.parse_request({"operation": "authorize", "panelId": "pdn", "minSize": {"w": -10, "h": 100}}), "neg minSize")
expect_raises(lambda: Gate.parse_request({"operation": "authorize", "panelId": "pdn", "minSize": {"width": -10, "height": 100}}), "neg width minSize")

# 2. Single-use armed slot, triple validation, TTL, can_open peek, target_name, and overwrite
clock = {"now": 100.0}
gate_a = Gate(clock=lambda: clock["now"])
gate_b = Gate(clock=lambda: clock["now"])

gate_a.authorize(spec)
# Non-consuming can_open peek
assert gate_a.can_open("about:blank")
assert gate_a.can_open("")
assert not gate_a.can_open("https://evil.example/")
assert not gate_b.can_open("about:blank")
# Peek did not consume the slot
assert gate_a.can_open("about:blank")
# Per-instance isolation
assert gate_b.consume(True, "about:blank") is None
# Non-main-frame rejected
assert gate_a.consume(False, "about:blank") is None
# Disallowed URLs rejected
for bad_uri in ("https://evil.example/", "javascript:alert(1)", "file:///etc/passwd", "data:text/html,hi"):
    assert gate_a.consume(True, bad_uri) is None, bad_uri

# Valid consumption succeeds once and clears the slot
clock["now"] = 101.0
consumed = gate_a.consume(True, "about:blank")
assert consumed is not None and consumed["panelId"] == "via-fence"
assert not gate_a.can_open("about:blank")
assert gate_a.consume(True, "about:blank") is None

# target_name stored and validated on consume when frame_name is provided
gate_a.authorize(spec2)
assert gate_a.get("drc-rules") is None
assert gate_a.consume(True, "about:blank", frame_name="wrong-target") is None
consumed2 = gate_a.consume(True, "about:blank", frame_name="waffle-tool:inst1:drc-rules")
assert consumed2 is not None and consumed2["panelId"] == "drc-rules"
assert consumed2["target_name"] == "waffle-tool:inst1:drc-rules"
# WebKitGTK's "create" signal carries no frame name for window.open (it is set once the page
# exists), so a missing or empty name is unknown, not a mismatch: the armed slot still opens.
for unknown in (None, ""):
    gate_a.authorize(spec2)
    opened = gate_a.consume(True, "about:blank", frame_name=unknown)
    assert opened is not None and opened["panelId"] == "drc-rules", unknown
    assert gate_a.consume(True, "about:blank", frame_name=unknown) is None, "the slot is spent"

# A close for the armed panel disarms it; a close for another panel leaves it armed
gate_a.authorize(spec2)
gate_a.disarm("some-other-panel")
assert gate_a.can_open("about:blank")
gate_a.disarm("drc-rules")
assert not gate_a.can_open("about:blank")
assert gate_a.consume(True, "about:blank") is None

# Overwrite prior slot
gate_a.authorize({"panelId": "first", "title": "First", "bounds": None, "minSize": None, "theme": None})
clock["now"] = 102.0
gate_a.authorize({"panelId": "second", "title": "Second", "bounds": None, "minSize": None, "theme": None})
clock["now"] = 103.5
assert gate_a.consume(True, "about:blank")["panelId"] == "second"

# TTL expiration (2.0s)
gate_a.authorize({"panelId": "expired", "title": None, "bounds": None, "minSize": None, "theme": None})
clock["now"] += 2.05
assert not gate_a.can_open("about:blank")
assert gate_a.consume(True, "about:blank") is None

# 3. Child WebView navigation lockdown
assert Gate.is_inline_document("about:blank") and Gate.is_inline_document("about:srcdoc") # a figure in a window of its own
for blocked in ("", None, "about:srcdoc#x", "https://evil.example/", "file:///app/index.html", "javascript:1"):
    assert not Gate.is_inline_document(blocked), blocked

# 4. Per-instance window tracking, identity-checked unregister, and close_all
closed_handles = []
entry_a = {"id": "a-via", "close": lambda: closed_handles.append("a-via")}
entry_b = {"id": "b-via", "close": lambda: closed_handles.append("b-via")}
entry_b2 = {"id": "b-via-2", "close": lambda: closed_handles.append("b-via-2")}
gate_a.register("via-fence", entry_a)
gate_b.register("via-fence", entry_b)
assert gate_a.get("via-fence")["id"] == "a-via"
assert gate_b.get("via-fence")["id"] == "b-via"
# Replacing entry_b with entry_b2; unregistering stale entry_b must not evict entry_b2
gate_b.register("via-fence", entry_b2)
assert gate_b.unregister("via-fence", entry_b) is None
assert gate_b.get("via-fence") is entry_b2
for item in gate_a.close_all():
    item["close"]()
assert closed_handles == ["a-via"]
assert gate_a.get("via-fence") is None
assert gate_b.get("via-fence")["id"] == "b-via-2"
assert gate_b.unregister("via-fence", entry_b2) is entry_b2
assert gate_b.unregister("via-fence") is None

# 5. Multi-monitor bounds clamping
primary = (0, 0, 1920, 1040)
secondary = (1920, 0, 1920, 1080)
clamped_offscreen = Gate.clamp_bounds({"x": 5000, "y": 3000, "w": 600, "h": 500}, {"w": 300, "h": 260}, [primary, secondary], primary)
assert 0 <= clamped_offscreen[0] <= 1920 - 600
assert 0 <= clamped_offscreen[1] <= 1040 - 500
assert clamped_offscreen[2:] == (600, 500)

on_secondary = Gate.clamp_bounds({"x": 2100, "y": 100, "w": 700, "h": 500}, {"w": 300, "h": 260}, [primary, secondary], primary)
assert on_secondary == (2100, 100, 700, 500)

min_enforced = Gate.clamp_bounds({"x": 50, "y": 50, "w": 50, "h": 50}, {"w": 300, "h": 260}, [primary], primary)
assert min_enforced[2:] == (300, 260)

print("PASS Linux ToolWindowGate validation, security, per-instance isolation, and bounds clamping")
