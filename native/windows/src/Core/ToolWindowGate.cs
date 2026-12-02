// Per-window authorization gate, input validation, and multi-monitor bounds clamping
// for OS tear-off tool windows. Shared with the net8.0 test suite (no WinForms dep).
using System;
using System.Collections.Generic;
using System.Text.RegularExpressions;

namespace Waffle.Windows
{
    public sealed class ToolWindowSpec
    {
        public string PanelId;
        public string Title;
        public Rect? Bounds;
        public int MinWidth;
        public int MinHeight;
        public string Theme;
        public string TargetName;
    }

    public sealed class ToolWindowGate
    {
        public static readonly TimeSpan AuthorizationTtl = TimeSpan.FromSeconds(2);
        public const int MaxTitleLength = 160;
        public const int MaxTargetNameLength = 128;
        static readonly Regex PanelIdRegex = new Regex(@"\A[a-z0-9_-]{1,64}\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

        ToolWindowSpec armed;
        DateTime armedExpiresUtc;

        public static double SafeScale(int dpi) => dpi > 0 ? dpi / 96.0 : 1.0;

        public static bool IsValidPanelId(string panelId) =>
            !string.IsNullOrEmpty(panelId) && panelId.Length <= 64 && PanelIdRegex.IsMatch(panelId);

        public static string ClampTitle(string title)
        {
            if (title == null) return null;
            return title.Length <= MaxTitleLength ? title : title.Substring(0, MaxTitleLength);
        }

        public static bool IsAllowedOpenUri(string uri) =>
            uri != null && (uri.Length == 0 || string.Equals(uri, "about:blank", StringComparison.Ordinal));

        public static bool IsAllowedChildNavigation(string uri) =>
            string.Equals(uri, "about:blank", StringComparison.Ordinal);

        static bool TryFiniteDouble(Dictionary<string, object> map, string key, out double value)
        {
            value = 0;
            if (map == null || !map.TryGetValue(key, out var raw) || !(raw is double d)) return false;
            if (double.IsNaN(d) || double.IsInfinity(d)) return false;
            value = d;
            return true;
        }

        static bool TryPickFiniteDouble(Dictionary<string, object> map, string primaryKey, string altKey, out double value)
        {
            if (map == null) { value = 0; return false; }
            if (map.ContainsKey(primaryKey)) return TryFiniteDouble(map, primaryKey, out value);
            return TryFiniteDouble(map, altKey, out value);
        }

        public static ToolWindowSpec ParseRequest(Dictionary<string, object> request, out string operation)
        {
            operation = null;
            if (request == null) throw new HostError("Invalid tool window request.");
            if (!request.TryGetValue("operation", out var rawOp) || !(rawOp is string op))
                throw new HostError("Invalid tool window operation.");
            if (op != "authorize" && op != "update" && op != "focus" && op != "close")
                throw new HostError("Unknown tool window operation.");
            operation = op;

            if (!request.TryGetValue("panelId", out var rawId) || !(rawId is string panelId) || !IsValidPanelId(panelId))
                throw new HostError("Invalid tool window panel identifier.");

            string title = null;
            if (request.TryGetValue("title", out var rawTitle) && rawTitle != null)
            {
                if (!(rawTitle is string t)) throw new HostError("Invalid tool window title.");
                title = ClampTitle(t);
            }

            Rect? bounds = null;
            if (request.TryGetValue("bounds", out var rawBounds) && rawBounds != null)
            {
                if (!(rawBounds is Dictionary<string, object> bm) ||
                    !TryPickFiniteDouble(bm, "x", "left", out var x) ||
                    !TryPickFiniteDouble(bm, "y", "top", out var y) ||
                    !TryPickFiniteDouble(bm, "w", "width", out var w) ||
                    !TryPickFiniteDouble(bm, "h", "height", out var h) ||
                    w <= 0 || h <= 0 ||
                    x < -100000 || x > 100000 || y < -100000 || y > 100000 || w > 32768 || h > 32768)
                    throw new HostError("Invalid tool window bounds.");
                bounds = new Rect((int)Math.Round(x), (int)Math.Round(y),
                                  Math.Max(1, (int)Math.Round(w)), Math.Max(1, (int)Math.Round(h)));
            }

            int minWidth = 0, minHeight = 0;
            if (request.TryGetValue("minSize", out var rawMin) && rawMin != null)
            {
                if (!(rawMin is Dictionary<string, object> mm) ||
                    !TryPickFiniteDouble(mm, "w", "width", out var mw) ||
                    !TryPickFiniteDouble(mm, "h", "height", out var mh) ||
                    mw <= 0 || mh <= 0 || mw > 32768 || mh > 32768)
                    throw new HostError("Invalid tool window minimum size.");
                minWidth = Math.Max(1, (int)Math.Round(mw));
                minHeight = Math.Max(1, (int)Math.Round(mh));
            }

            string theme = null;
            if (request.TryGetValue("theme", out var rawTheme) && rawTheme != null)
            {
                if (!(rawTheme is string th) || (th != "dark" && th != "light"))
                    throw new HostError("Invalid tool window theme.");
                theme = th;
            }

            string targetName = null;
            if (request.TryGetValue("targetName", out var rawTargetName) && rawTargetName != null)
            {
                if (!(rawTargetName is string tn) || tn.Length > MaxTargetNameLength)
                    throw new HostError("Invalid tool window target name.");
                targetName = tn.Length > 0 ? tn : null;
            }

            return new ToolWindowSpec
            {
                PanelId = panelId,
                Title = title,
                Bounds = bounds,
                MinWidth = minWidth,
                MinHeight = minHeight,
                Theme = theme,
                TargetName = targetName,
            };
        }

        public void Authorize(ToolWindowSpec spec, DateTime nowUtc)
        {
            if (spec == null || !IsValidPanelId(spec.PanelId))
                throw new HostError("Invalid tool window panel identifier.");
            armed = spec;
            armedExpiresUtc = nowUtc + AuthorizationTtl;
        }

        public ToolWindowSpec TryConsume(bool sourceIsMainFrame, string uri, DateTime nowUtc)
        {
            if (armed != null && nowUtc > armedExpiresUtc)
            {
                armed = null;
                armedExpiresUtc = DateTime.MinValue;
                return null;
            }
            if (!sourceIsMainFrame || !IsAllowedOpenUri(uri) || armed == null)
                return null;
            var spec = armed;
            armed = null;
            armedExpiresUtc = DateTime.MinValue;
            return spec;
        }

        public void Clear()
        {
            armed = null;
            armedExpiresUtc = DateTime.MinValue;
        }

        // Drops the armed slot when it is this panel's: the page gave up on the window it asked for.
        public void Disarm(string panelId)
        {
            if (armed != null && string.Equals(armed.PanelId, panelId, StringComparison.Ordinal)) Clear();
        }

        public static Rect ClampBounds(Rect? requested, int minWidth, int minHeight,
                                       IList<Rect> workAreas, Rect fallbackArea, Rect ownerBounds)
        {
            int effMinW = Math.Max(120, minWidth);
            int effMinH = Math.Max(100, minHeight);
            Rect candidate;
            if (requested.HasValue)
            {
                var r = requested.Value;
                candidate = new Rect(r.X, r.Y, Math.Max(r.Width, effMinW), Math.Max(r.Height, effMinH));
            }
            else
            {
                int w = Math.Max(560, effMinW);
                int h = Math.Max(460, effMinH);
                int x = ownerBounds.X + (ownerBounds.Width - w) / 2;
                int y = ownerBounds.Y + (ownerBounds.Height - h) / 2;
                candidate = new Rect(x, y, w, h);
            }

            Rect target = fallbackArea;
            long bestArea = -1;
            if (workAreas != null)
            {
                foreach (var area in workAreas)
                {
                    int left = Math.Max(candidate.X, area.X);
                    int right = Math.Min(candidate.Right, area.Right);
                    int top = Math.Max(candidate.Y, area.Y);
                    int bottom = Math.Min(candidate.Bottom, area.Bottom);
                    if (right > left && bottom > top)
                    {
                        long overlap = (long)(right - left) * (bottom - top);
                        if (overlap > bestArea)
                        {
                            bestArea = overlap;
                            target = area;
                        }
                    }
                }
            }

            int clampedW = Math.Min(candidate.Width, Math.Max(1, target.Width));
            int clampedH = Math.Min(candidate.Height, Math.Max(1, target.Height));
            clampedW = Math.Max(clampedW, Math.Min(effMinW, target.Width));
            clampedH = Math.Max(clampedH, Math.Min(effMinH, target.Height));

            int maxX = target.Right - clampedW;
            int maxY = target.Bottom - clampedH;
            int clampedX = Math.Max(target.X, Math.Min(maxX, candidate.X));
            int clampedY = Math.Max(target.Y, Math.Min(maxY, candidate.Y));
            return new Rect(clampedX, clampedY, clampedW, clampedH);
        }

        static int BestScreenIndex(Rect candidate, IList<Rect> rects)
        {
            if (rects == null || rects.Count == 0) return -1;
            int best = 0;
            long bestArea = -1;
            for (int i = 0; i < rects.Count; i++)
            {
                var area = rects[i];
                int left = Math.Max(candidate.X, area.X);
                int right = Math.Min(candidate.Right, area.Right);
                int top = Math.Max(candidate.Y, area.Y);
                int bottom = Math.Min(candidate.Bottom, area.Bottom);
                if (right > left && bottom > top)
                {
                    long overlap = (long)(right - left) * (bottom - top);
                    if (overlap > bestArea) { bestArea = overlap; best = i; }
                }
            }
            return bestArea > 0 ? best : -1;
        }

        public static Rect DipToPhysical(Rect dip, IList<Rect> screenPhysBounds, IList<double> screenScales,
                                         double primaryScale, double fallbackScale)
        {
            double pScale = primaryScale > 0 ? primaryScale : 1.0;
            double fScale = fallbackScale > 0 ? fallbackScale : 1.0;
            if (screenPhysBounds != null && screenScales != null && screenPhysBounds.Count == screenScales.Count && screenPhysBounds.Count > 0)
            {
                var dipRects = new List<Rect>(screenPhysBounds.Count);
                for (int i = 0; i < screenPhysBounds.Count; i++)
                {
                    var sb = screenPhysBounds[i];
                    double s = screenScales[i] > 0 ? screenScales[i] : fScale;
                    dipRects.Add(new Rect(
                        (int)Math.Round(sb.X / pScale),
                        (int)Math.Round(sb.Y / pScale),
                        Math.Max(1, (int)Math.Round(sb.Width / s)),
                        Math.Max(1, (int)Math.Round(sb.Height / s))));
                }
                int idx = BestScreenIndex(dip, dipRects);
                if (idx >= 0)
                {
                    var sb = screenPhysBounds[idx];
                    double s = screenScales[idx] > 0 ? screenScales[idx] : fScale;
                    double dipOriginX = sb.X / pScale;
                    double dipOriginY = sb.Y / pScale;
                    return new Rect(
                        (int)Math.Round(sb.X + (dip.X - dipOriginX) * s),
                        (int)Math.Round(sb.Y + (dip.Y - dipOriginY) * s),
                        Math.Max(1, (int)Math.Round(dip.Width * s)),
                        Math.Max(1, (int)Math.Round(dip.Height * s)));
                }
            }
            return new Rect(
                (int)Math.Round(dip.X * fScale),
                (int)Math.Round(dip.Y * fScale),
                Math.Max(1, (int)Math.Round(dip.Width * fScale)),
                Math.Max(1, (int)Math.Round(dip.Height * fScale)));
        }

        public static void PhysicalToDip(Rect phys, IList<Rect> screenPhysBounds, IList<double> screenScales,
                                         double primaryScale, double fallbackScale,
                                         out double dipX, out double dipY, out double dipW, out double dipH)
        {
            double pScale = primaryScale > 0 ? primaryScale : 1.0;
            double fScale = fallbackScale > 0 ? fallbackScale : 1.0;
            if (screenPhysBounds != null && screenScales != null && screenPhysBounds.Count == screenScales.Count && screenPhysBounds.Count > 0)
            {
                int idx = BestScreenIndex(phys, screenPhysBounds);
                if (idx >= 0)
                {
                    var sb = screenPhysBounds[idx];
                    double s = screenScales[idx] > 0 ? screenScales[idx] : fScale;
                    dipX = sb.X / pScale + (phys.X - sb.X) / s;
                    dipY = sb.Y / pScale + (phys.Y - sb.Y) / s;
                    dipW = phys.Width / s;
                    dipH = phys.Height / s;
                    return;
                }
            }
            dipX = phys.X / fScale;
            dipY = phys.Y / fScale;
            dipW = phys.Width / fScale;
            dipH = phys.Height / fScale;
        }
    }
}
