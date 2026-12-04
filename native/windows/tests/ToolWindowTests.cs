using System;
using System.Collections.Generic;
using System.IO;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace Waffle.Windows.Tests
{
    static partial class Program
    {
        static void ToolWindowTests()
        {
            group = "Windows tool window gate";
            Check(ToolWindowGate.IsValidPanelId("via-fence"), "accepts standard panel id");
            Check(ToolWindowGate.IsValidPanelId("Panel_01-AZ"), "accepts mixed-case alphanumeric, underscore, hyphen");
            Check(ToolWindowGate.IsValidPanelId(new string('a', 64)), "accepts 64-char panel id");
            Check(!ToolWindowGate.IsValidPanelId(""), "rejects empty panel id");
            Check(!ToolWindowGate.IsValidPanelId(new string('a', 65)), "rejects 65-char panel id");
            Check(!ToolWindowGate.IsValidPanelId("bad:id"), "rejects colon in panel id");
            Check(!ToolWindowGate.IsValidPanelId("../x"), "rejects path characters in panel id");

            var parsed = ToolWindowGate.ParseRequest(new Map
            {
                ["operation"] = "authorize",
                ["panelId"] = "via-fence",
                ["title"] = new string('T', 200),
                ["bounds"] = new Map { ["x"] = 100.0, ["y"] = 120.0, ["w"] = 760.0, ["h"] = 560.0 },
                ["minSize"] = new Map { ["w"] = 300.0, ["h"] = 280.0 },
                ["theme"] = "dark",
            }, out var op);
            Check(op == "authorize" && parsed.PanelId == "via-fence", "parses authorize request");
            Check(parsed.Title.Length == ToolWindowGate.MaxTitleLength, "clamps long title to 160 chars");
            Check(parsed.Bounds.HasValue && parsed.Bounds.Value.Width == 760 && parsed.Bounds.Value.Height == 560, "parses bounds");
            Check(parsed.MinWidth == 300 && parsed.MinHeight == 280 && parsed.Theme == "dark", "parses minSize and theme");
            Check(parsed.TargetName == null, "defaults targetName to null");

            var parsedCanonical = ToolWindowGate.ParseRequest(new Map
            {
                ["operation"] = "authorize",
                ["panelId"] = "drc-rules",
                ["title"] = "DRC",
                ["bounds"] = new Map { ["left"] = 200.0, ["top"] = 140.0, ["width"] = 640.0, ["height"] = 480.0, ["display"] = "DISPLAY1" },
                ["minSize"] = new Map { ["width"] = 260.0, ["height"] = 220.0 },
                ["targetName"] = "waffle-tool:inst1:drc-rules",
                ["theme"] = "light",
            }, out var opCanonical);
            Check(opCanonical == "authorize" && parsedCanonical.Bounds.HasValue &&
                  parsedCanonical.Bounds.Value.X == 200 && parsedCanonical.Bounds.Value.Y == 140 &&
                  parsedCanonical.Bounds.Value.Width == 640 && parsedCanonical.Bounds.Value.Height == 480,
                  "parses left/top/width/height bounds and ignores display");
            Check(parsedCanonical.MinWidth == 260 && parsedCanonical.MinHeight == 220, "parses width/height minSize");
            Check(parsedCanonical.TargetName == "waffle-tool:inst1:drc-rules", "parses targetName");

            Throws(() => ToolWindowGate.ParseRequest(new Map { ["operation"] = "eval", ["panelId"] = "ok" }, out _),
                   "Unknown tool window operation", "rejects unknown operation");
            Throws(() => ToolWindowGate.ParseRequest(new Map { ["operation"] = "authorize", ["panelId"] = "a/b" }, out _),
                   "Invalid tool window panel identifier", "rejects invalid panelId");
            Throws(() => ToolWindowGate.ParseRequest(new Map { ["operation"] = "authorize", ["panelId"] = "ok", ["theme"] = "custom" }, out _),
                   "Invalid tool window theme", "rejects invalid theme");
            Throws(() => ToolWindowGate.ParseRequest(new Map { ["operation"] = "authorize", ["panelId"] = "ok", ["targetName"] = 42.0 }, out _),
                   "Invalid tool window target name", "rejects non-string targetName");
            Throws(() => ToolWindowGate.ParseRequest(new Map { ["operation"] = "authorize", ["panelId"] = "ok", ["targetName"] = new string('x', 129) }, out _),
                   "Invalid tool window target name", "rejects targetName over 128 chars");
            Throws(() => ToolWindowGate.ParseRequest(new Map
            {
                ["operation"] = "authorize",
                ["panelId"] = "ok",
                ["bounds"] = new Map { ["x"] = 0.0, ["y"] = 0.0, ["w"] = 0.0, ["h"] = 100.0 },
            }, out _), "Invalid tool window bounds", "rejects zero-width bounds");
            Throws(() => ToolWindowGate.ParseRequest(new Map
            {
                ["operation"] = "authorize",
                ["panelId"] = "ok",
                ["bounds"] = new Map { ["left"] = 0.0, ["top"] = 0.0, ["width"] = 0.0, ["height"] = 100.0 },
            }, out _), "Invalid tool window bounds", "rejects zero left/width bounds");
            Throws(() => ToolWindowGate.ParseRequest(new Map
            {
                ["operation"] = "authorize",
                ["panelId"] = "ok",
                ["minSize"] = new Map { ["width"] = -10.0, ["height"] = 100.0 },
            }, out _), "Invalid tool window minimum size", "rejects negative width minSize");

            var t0 = new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc);
            var gateA = new ToolWindowGate();
            var gateB = new ToolWindowGate();

            gateA.Authorize(parsed, t0);
            Check(gateB.TryConsume(true, "about:blank", t0) == null, "per-instance isolation: gate B cannot consume gate A's slot");
            Check(gateA.TryConsume(false, "about:blank", t0) == null, "rejects subframe popup attempt");
            Check(gateA.TryConsume(true, "https://evil.example/", t0) == null, "rejects non-about:blank URL");
            Check(gateA.TryConsume(true, "javascript:alert(1)", t0) == null, "rejects javascript URL");

            var consumed = gateA.TryConsume(true, "about:blank", t0 + TimeSpan.FromSeconds(1));
            Check(consumed != null && consumed.PanelId == "via-fence", "consumes valid main-frame about:blank within TTL");
            Check(gateA.TryConsume(true, "about:blank", t0 + TimeSpan.FromSeconds(1)) == null, "single-use slot cannot be consumed twice");

            // Empty URI quirk on WebView2
            gateA.Authorize(new ToolWindowSpec { PanelId = "pdn" }, t0);
            Check(gateA.TryConsume(true, "", t0 + TimeSpan.FromMilliseconds(500))?.PanelId == "pdn", "accepts empty URI for WebView2 window.open");

            // A close for the armed panel disarms it; a close for another panel leaves it armed
            gateA.Authorize(new ToolWindowSpec { PanelId = "si" }, t0);
            gateA.Disarm("some-other-panel");
            gateA.Disarm("si");
            Check(gateA.TryConsume(true, "about:blank", t0) == null, "a close for the armed panel disarms its slot");
            gateA.Authorize(new ToolWindowSpec { PanelId = "si" }, t0);
            gateA.Disarm("some-other-panel");
            Check(gateA.TryConsume(true, "about:blank", t0)?.PanelId == "si", "a close for another panel leaves the slot armed");

            // Overwrite prior slot & TTL expiry
            gateA.Authorize(new ToolWindowSpec { PanelId = "first" }, t0);
            gateA.Authorize(new ToolWindowSpec { PanelId = "second" }, t0 + TimeSpan.FromSeconds(1));
            Check(gateA.TryConsume(true, "about:blank", t0 + TimeSpan.FromSeconds(2.5))?.PanelId == "second", "second authorize overwrites prior slot");
            gateA.Authorize(new ToolWindowSpec { PanelId = "expired" }, t0);
            Check(gateA.TryConsume(true, "about:blank", t0 + TimeSpan.FromSeconds(2.1)) == null, "expired slot is rejected");

            // Child navigation lockdown
            Check(ToolWindowGate.IsAllowedChildNavigation("about:blank"), "child allows about:blank");
            Check(!ToolWindowGate.IsAllowedChildNavigation(""), "child blocks empty URI navigation");
            Check(!ToolWindowGate.IsAllowedChildNavigation("about:srcdoc"), "child blocks about:srcdoc");
            Check(!ToolWindowGate.IsAllowedChildNavigation("https://app.waffle.example/index.html"), "child blocks navigating back to editor origin");

            // Multi-monitor clamping
            var primary = new Rect(0, 0, 1920, 1040);
            var secondary = new Rect(1920, 0, 1920, 1080);
            var screens = new List<Rect> { primary, secondary };
            var clampedOffscreen = ToolWindowGate.ClampBounds(new Rect(5000, 3000, 600, 500), 300, 260, screens, primary, new Rect(100, 100, 1200, 800));
            Check(clampedOffscreen.X >= primary.X && clampedOffscreen.Right <= primary.Right &&
                  clampedOffscreen.Y >= primary.Y && clampedOffscreen.Bottom <= primary.Bottom,
                  "clamps unplugged monitor bounds onto primary screen");
            var onSecondary = ToolWindowGate.ClampBounds(new Rect(2100, 100, 700, 500), 300, 260, screens, primary, new Rect(100, 100, 1200, 800));
            Check(onSecondary.X == 2100 && onSecondary.Y == 100 && onSecondary.Width == 700, "preserves valid secondary monitor bounds");

            // SafeScale & mixed-DPI DIP <-> physical mapping
            Check(Math.Abs(ToolWindowGate.SafeScale(0) - 1.0) < 0.001, "SafeScale handles zero DPI");
            Check(Math.Abs(ToolWindowGate.SafeScale(192) - 2.0) < 0.001, "SafeScale handles 192 DPI");
            var mixPhys = new List<Rect> { new Rect(0, 0, 1920, 1080), new Rect(1920, 0, 3840, 2160) };
            var mixScales = new List<double> { 1.0, 2.0 };
            var physOnSec = ToolWindowGate.DipToPhysical(new Rect(2020, 100, 500, 400), mixPhys, mixScales, 1.0, 1.0);
            Check(physOnSec.X == 2120 && physOnSec.Y == 200 && physOnSec.Width == 1000 && physOnSec.Height == 800,
                  "DipToPhysical scales offset relative to mixed-DPI target monitor");
            ToolWindowGate.PhysicalToDip(physOnSec, mixPhys, mixScales, 1.0, 1.0, out var dx, out var dy, out var dw, out var dh);
            Check(Math.Abs(dx - 2020) < 0.01 && Math.Abs(dy - 100) < 0.01 && Math.Abs(dw - 500) < 0.01 && Math.Abs(dh - 400) < 0.01,
                  "PhysicalToDip round-trips mixed-DPI secondary monitor bounds");

            // Host routing check
            var ui = new FakeUi();
            var scratch = Path.Combine(Path.GetTempPath(), "waffle-tw-test-" + Guid.NewGuid().ToString("N").Substring(0, 8));
            Directory.CreateDirectory(scratch);
            try
            {
                var host = new Host(new PortableFs(), ui, new FakeGit(), scratch, testTranslators);
                var hostGate = new ToolWindowGate();
                host.ToolWindowMessage = (req, reply) =>
                {
                    var s = ToolWindowGate.ParseRequest(req, out var reqOp);
                    if (reqOp == "authorize") { hostGate.Authorize(s, t0); reply(true, null); }
                    else reply(false, null);
                };
                host.Receive(Policy.PageUri, Msg("id", 1, "action", "toolWindow", "operation", "authorize", "panelId", "via-fence"));
                Check(((string)ui.Last["error"]).Contains("ready"), "rejects toolWindow before PageReady");
                host.PageReady();
                host.Receive("https://evil.example/index.html", Msg("id", 2, "action", "toolWindow", "operation", "authorize", "panelId", "via-fence"));
                Check(hostGate.TryConsume(true, "about:blank", t0) == null, "untrusted origin cannot arm host gate");
                host.Receive(Policy.PageUri, Msg("id", 3, "action", "toolWindow", "operation", "authorize", "panelId", "via-fence"));
                Check(Equals(ui.Last["result"], true) && hostGate.TryConsume(true, "about:blank", t0)?.PanelId == "via-fence",
                      "trusted main page arms host gate through Host.Dispatch");
            }
            finally
            {
                try { Directory.Delete(scratch, true); } catch (Exception) { }
            }
        }
    }
}
