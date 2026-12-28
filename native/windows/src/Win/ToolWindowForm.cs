// Native OS utility window hosting a locked-down same-realm WebView2 child for
// an WaffleToolWindow panel. Always owned by a single MainWindow instance.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;

namespace Waffle.Windows
{
    sealed class ToolWindowForm : Form
    {
        readonly MainWindow owner;
        readonly string panelId;
        readonly string appFolder;
        readonly IHostFs fs;
        CoreWebView2Controller controller;
        CoreWebView2 core;
        bool dark;
        bool suppressMoveEvents;
        bool suppressClosedEvent;
        bool inSizeMove;
        bool movedDuringDrag;
        bool resizedDuringDrag;
        Point lastLocation;
        Size sizeAtDragStart;
        int minDipWidth = 300;
        int minDipHeight = 240;

        internal CoreWebView2 Core => core;
        internal string PanelId => panelId;

        internal ToolWindowForm(MainWindow owner, ToolWindowSpec spec, bool defaultDark, string appFolder, IHostFs fs)
        {
            this.owner = owner;
            this.panelId = spec.PanelId;
            this.appFolder = appFolder;
            this.fs = fs;
            dark = spec.Theme != null ? spec.Theme == "dark" : defaultDark;

            ShowInTaskbar = false;
            FormBorderStyle = FormBorderStyle.SizableToolWindow;
            StartPosition = FormStartPosition.Manual;
            AutoScaleMode = AutoScaleMode.None;
            MinimizeBox = false;
            MaximizeBox = false;
            KeyPreview = false;
            Owner = owner;

            ApplySpec(spec, initial: true);
        }

        internal void ApplySpec(ToolWindowSpec spec, bool initial = false)
        {
            if (IsDisposed) return;
            if (spec.Title != null) Text = spec.Title;
            else if (initial && string.IsNullOrEmpty(Text)) Text = spec.PanelId;

            if (spec.Theme != null)
            {
                dark = spec.Theme == "dark";
                ApplyTheme();
            }
            else if (initial)
            {
                ApplyTheme();
            }

            double scale = ToolWindowGate.SafeScale(IsHandleCreated ? DeviceDpi : owner.DeviceDpi);
            if (spec.MinWidth > 0 && spec.MinHeight > 0)
            {
                minDipWidth = spec.MinWidth;
                minDipHeight = spec.MinHeight;
                MinimumSize = new Size(
                    Math.Max(120, (int)Math.Round(minDipWidth * scale)),
                    Math.Max(100, (int)Math.Round(minDipHeight * scale)));
            }
            else if (initial)
            {
                minDipWidth = 300;
                minDipHeight = 240;
                MinimumSize = new Size(
                    Math.Max(120, (int)Math.Round(minDipWidth * scale)),
                    Math.Max(100, (int)Math.Round(minDipHeight * scale)));
            }

            if (initial || spec.Bounds.HasValue)
            {
                Rect? physReq = spec.Bounds.HasValue ? owner.DipToPhysicalBounds(spec.Bounds.Value, scale) : (Rect?)null;
                var areas = new List<Rect>();
                foreach (var screen in Screen.AllScreens)
                {
                    var wa = screen.WorkingArea;
                    areas.Add(new Rect(wa.X, wa.Y, wa.Width, wa.Height));
                }
                var primaryWa = Screen.FromControl(owner).WorkingArea;
                var ownerRect = new Rect(owner.Bounds.X, owner.Bounds.Y, owner.Bounds.Width, owner.Bounds.Height);
                var clamped = ToolWindowGate.ClampBounds(
                    physReq,
                    MinimumSize.Width,
                    MinimumSize.Height,
                    areas,
                    new Rect(primaryWa.X, primaryWa.Y, primaryWa.Width, primaryWa.Height),
                    ownerRect);

                suppressMoveEvents = true;
                try
                {
                    Bounds = new Rectangle(clamped.X, clamped.Y, clamped.Width, clamped.Height);
                    lastLocation = Location;
                }
                finally
                {
                    suppressMoveEvents = false;
                }
            }
        }

        internal void ApplyTheme()
        {
            var background = dark ? Color.FromArgb(0x1e, 0x1e, 0x1e) : Color.White;
            BackColor = background;
            if (IsHandleCreated)
            {
                int on = dark ? 1 : 0;
                Native.DwmSetWindowAttribute(Handle, Native.DWMWA_USE_IMMERSIVE_DARK_MODE, ref on, sizeof(int));
            }
            if (controller != null) controller.DefaultBackgroundColor = background;
        }

        internal async Task AttachWebViewAsync(CoreWebView2Environment environment)
        {
            if (IsDisposed || environment == null) return;
            var hwnd = Handle;
            controller = await WindowedInputController.Create(() =>
            {
                var options = environment.CreateCoreWebView2ControllerOptions();
                options.AllowHostInputProcessing = true;
                return environment.CreateCoreWebView2ControllerAsync(hwnd, options);
            }, () => environment.CreateCoreWebView2ControllerAsync(hwnd));

            if (IsDisposed)
            {
                try { controller.Close(); } catch (Exception) { }
                controller = null;
                return;
            }

            controller.DefaultBackgroundColor = BackColor;
            controller.Bounds = ClientRectangle;
            try { controller.AllowExternalDrop = false; } catch (Exception) { }
            core = controller.CoreWebView2;

            var s = core.Settings;
#if ATRIUM_DEVTOOLS
            s.AreDevToolsEnabled = true;
#else
            s.AreDevToolsEnabled = false;
#endif
            s.AreBrowserAcceleratorKeysEnabled = false;
            s.AreHostObjectsAllowed = false;
            s.IsWebMessageEnabled = false;
            s.IsScriptEnabled = true;
            s.AreDefaultContextMenusEnabled = false;
            s.AreDefaultScriptDialogsEnabled = false;
            s.IsStatusBarEnabled = false;
            s.IsZoomControlEnabled = false;
            s.IsBuiltInErrorPageEnabled = false;
            Try(() => s.IsPinchZoomEnabled = false);
            Try(() => s.IsSwipeNavigationEnabled = false);
            Try(() => s.IsGeneralAutofillEnabled = false);
            Try(() => s.IsPasswordAutosaveEnabled = false);

            core.NavigationStarting += (o, a) =>
            {
                if (!ToolWindowGate.IsAllowedChildNavigation(a.Uri)) a.Cancel = true;
            };
            core.FrameNavigationStarting += (o, a) => { a.Cancel = true; };
            core.NewWindowRequested += (o, a) => { a.Handled = true; };
            core.WindowCloseRequested += (o, a) => { if (!IsDisposed) Close(); };
            core.DownloadStarting += (o, a) => { a.Cancel = true; a.Handled = true; };
            core.PermissionRequested += (o, a) => { a.State = CoreWebView2PermissionState.Deny; };
            core.ContextMenuRequested += (o, a) => { a.Handled = true; };
            Try(() => core.LaunchingExternalUriScheme += (o, a) => { a.Cancel = true; });
            Try(() => core.BasicAuthenticationRequested += (o, a) => { a.Cancel = true; });
            Try(() => core.ScreenCaptureStarting += (o, a) => { a.Cancel = true; });
            Try(() => core.SaveAsUIShowing += (o, a) => { a.Cancel = true; });
            Try(() => core.NotificationReceived += (o, a) => { a.Handled = true; });
            AppResourceHandler.Attach(core, environment, appFolder, fs);
        }

        static void Try(Action set) { try { set(); } catch (Exception) { } }

        internal void ShowInitial()
        {
            if (IsDisposed) return;
            suppressMoveEvents = true;
            try
            {
                Show(owner);
                lastLocation = Location;
            }
            finally
            {
                suppressMoveEvents = false;
            }
        }

        internal void FocusWindow()
        {
            if (IsDisposed) return;
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            if (!Visible) ShowInitial();
            Activate();
            try { controller?.MoveFocus(CoreWebView2MoveFocusReason.Programmatic); } catch (Exception) { }
        }

        internal void CloseProgrammatically()
        {
            suppressClosedEvent = true;
            if (!IsDisposed) Close();
            else owner.OnToolWindowFormClosed(panelId, this, false);
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            ApplyTheme();
        }

        protected override void OnDpiChanged(DpiChangedEventArgs e)
        {
            base.OnDpiChanged(e);
            double scale = ToolWindowGate.SafeScale(e.DeviceDpiNew);
            MinimumSize = new Size(
                Math.Max(120, (int)Math.Round(minDipWidth * scale)),
                Math.Max(100, (int)Math.Round(minDipHeight * scale)));
            if (controller != null) controller.Bounds = ClientRectangle;
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            if (controller == null) return;
            controller.IsVisible = WindowState != FormWindowState.Minimized;
            controller.Bounds = ClientRectangle;
        }

        protected override void OnResizeBegin(EventArgs e)
        {
            base.OnResizeBegin(e);
            inSizeMove = true;
            movedDuringDrag = false;
            resizedDuringDrag = false;
            lastLocation = Location;
            sizeAtDragStart = Size;
        }

        protected override void OnMove(EventArgs e)
        {
            base.OnMove(e);
            if (suppressMoveEvents || !inSizeMove || !Visible || WindowState == FormWindowState.Minimized) return;
            if (Location == lastLocation) return;
            lastLocation = Location;
            // The size-move loop also runs for a resize, and a resize from the left or top edge
            // changes the location. That is not a drag: it must not dock the tool on release.
            if (Size != sizeAtDragStart) resizedDuringDrag = true;
            if (resizedDuringDrag) return;
            movedDuringDrag = true;
            owner.EmitToolWindowMoved(panelId, "moved", Bounds, DeviceDpi);
        }

        protected override void OnResizeEnd(EventArgs e)
        {
            base.OnResizeEnd(e);
            bool wasMoved = inSizeMove && movedDuringDrag && !resizedDuringDrag && Size == sizeAtDragStart;
            inSizeMove = false;
            movedDuringDrag = false;
            resizedDuringDrag = false;
            if (suppressMoveEvents || !wasMoved) return;
            owner.EmitToolWindowMoved(panelId, "dropped", Bounds, DeviceDpi);
        }

        protected override void WndProc(ref Message m)
        {
            base.WndProc(ref m);
            if (m.Msg == Native.WM_MOVE || m.Msg == Native.WM_MOVING) controller?.NotifyParentWindowPositionChanged();
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            try { controller?.Close(); } catch (Exception) { }
            controller = null;
            core = null;
            owner.OnToolWindowFormClosed(panelId, this, !suppressClosedEvent);
            base.OnFormClosed(e);
        }
    }
}
