// The Waffle window: a WinForms Form hosting a WebView2 controller directly (no WebView2
// WinForms control), with the same navigation policy, bridge and file rules as the macOS host.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Win32;
using Com = System.Runtime.InteropServices.ComTypes;

namespace Waffle.Windows
{
    sealed class MainWindow : Form, IHostUi, IExternalUi, IFolderUi, IFolderStartUi, INotebookClipboard, IImportSaveUi, INativeDocumentClipboard, IAICredentialUi, ISharedBufferUi
    {
        const int MenuOpenRecent = 0x1A10, MenuPause = 0x1A20, MenuFullScreen = 0x1A30;
        const int VK_CANCEL = 0x03, VK_PAUSE = 0x13, VK_F11 = 0x7A, VK_F12 = 0x7B, VK_O = 0x4F;

        readonly string root;
        readonly string support;
        readonly Action<IList<string>> openProjectWindow;
        readonly bool qualification;
        readonly TranslatorFiles translators;
        readonly WinFs fs = new WinFs();
        readonly Host host;
        readonly Timer launchFallback = new Timer { Interval = 2000 };
        CoreWebView2Environment webViewEnvironment;
        CoreWebView2Controller controller;
        CoreWebView2 core;
        readonly ToolWindowGate toolWindowGate = new ToolWindowGate();
        readonly Dictionary<string, ToolWindowForm> toolWindows = new Dictionary<string, ToolWindowForm>(StringComparer.Ordinal);
        bool dark;
        bool showingProcessFailure, editorGone;
        string restartScript;
        bool launchFailed;
        bool fullScreen;
        bool active = true;
        // Efficiency mode's Automatic follows energy saver / battery saver (PowerSaving.cs, app/shell/loader-workers/power.js).
        readonly PowerSaving power = new PowerSaving();
        readonly List<IntPtr> powerNotifications = new List<IntPtr>();
        // Waffle draws its own title bar (window-caption.js): the system caption is removed and the page's
        // app bar takes its place. Without the script the window keeps the system title bar.
        readonly string captionScript;
        string lastCaptionState;
        FormBorderStyle savedBorder;
        FormWindowState savedState;
        Rectangle savedBounds;

        string startupLink;
        WorkspaceWindows workspace;
        Func<WorkspaceWindows,string,string,MainWindow> spawnWorkspace;
        bool OpeningDetached => workspace != null && !workspace.IsWriter(this);
        internal string WorkspaceId { get; private set; } = Guid.NewGuid().ToString("D");
        internal string WorkspaceTab { get; set; }

        internal void ConfigureWorkspace(Func<WorkspaceWindows,string,string,MainWindow> spawn, WorkspaceWindows group, string id, string tab)
        {
            spawnWorkspace = spawn;
            if (group != null) { workspace = group; WorkspaceId = id; WorkspaceTab = tab; group.Register(this); }
            host.WorkspaceMessage = (request,reply) =>
            {
                if (workspace == null || workspace.IsWriter(this) && !workspace.IsCurrent)
                {
                    if (!request.TryGetValue("operation",out var op) || op as string != "describe" ||
                        !request.TryGetValue("project",out var project) || !request.TryGetValue("grant",out var grant) ||
                        !HasWorkspaceFolder(project as string,grant as string))
                        throw new HostError("Open a native Waffle project to manage its windows.");
                    if (workspace?.AdoptLease(project as string,grant as string) != true) {
                        workspace?.RetirePeers();
                        workspace = new WorkspaceWindows(this,project as string,grant as string,spawnWorkspace);
                    }
                }
                workspace.Receive(this,request,reply);
            };
        }

        internal bool HasWorkspaceFolder(string project, string grant) => host.IsWorkspaceFolder(project,grant);
        // Help › Check for Updates… › Install Update (src/Core/SelfUpdate.cs). Readiness: this window
        // reports the started page of a new version, so the update worker keeps it.
        internal IUpdateUi UpdateUi { set => host.UpdateUi = value; }
        internal PortableUpdate.Readiness UpdateReadiness;
        internal bool HasUnsavedChanges => host.Dirty;
        internal void SaveForUpdate(Action<bool> done) => host.SaveForUpdate(done);
        internal string WorkspacePath => host.DesignPath;
        internal void PostWorkspace(Dictionary<string,object> data) => Post(Json.Write(new Dictionary<string,object> {
            ["type"]="workspaceWindow", ["event"]=data }));
        internal void WorkspaceBounds(Dictionary<string,object> data)
        {
            if (data == null) return;
            int? Number(string key) => data.TryGetValue(key,out var raw) && raw is double value && value >= Int32.MinValue && value <= Int32.MaxValue ? (int?)value : null;
            var x = Number("left"); var y = Number("top"); var w = Number("width"); var h = Number("height");
            if (!x.HasValue || !y.HasValue || !(w > 0) || !(h > 0)) return;
            var candidate = new Rectangle(x.Value,y.Value,w.Value,h.Value);
            foreach (var screen in Screen.AllScreens) if (screen.WorkingArea.IntersectsWith(candidate)) { Bounds = candidate; break; }
        }
        internal Dictionary<string,object> CaptureWorkspaceBounds() => new Dictionary<string,object> {
            ["display"]=Screen.FromControl(this).DeviceName, ["left"]=Bounds.Left, ["top"]=Bounds.Top,
            ["width"]=Bounds.Width, ["height"]=Bounds.Height };

        // ------------------------------------------------------------------ tool windows

        void HandleToolWindowMessage(Dictionary<string, object> request, Action<object, string> reply)
        {
            var spec = ToolWindowGate.ParseRequest(request, out var operation);
            switch (operation)
            {
                case "authorize":
                    toolWindowGate.Authorize(spec, DateTime.UtcNow);
                    reply(true, null);
                    break;
                case "update":
                    if (toolWindows.TryGetValue(spec.PanelId, out var existing))
                    {
                        existing.ApplySpec(spec);
                        reply(true, null);
                    }
                    else reply(false, null);
                    break;
                case "focus":
                    if (toolWindows.TryGetValue(spec.PanelId, out var target))
                    {
                        target.FocusWindow();
                        reply(true, null);
                    }
                    else reply(false, null);
                    break;
                case "close":
                    // The page abandons a window it armed (the tool closed, window.open was refused):
                    // the slot must not stay live for the next window.open to take.
                    toolWindowGate.Disarm(spec.PanelId);
                    if (toolWindows.TryGetValue(spec.PanelId, out var toClose))
                    {
                        toolWindows.Remove(spec.PanelId);
                        toClose.CloseProgrammatically();
                        reply(true, null);
                    }
                    else reply(false, null);
                    break;
            }
        }

        static bool IsMainFrameOrigin(CoreWebView2NewWindowRequestedEventArgs args)
        {
            CoreWebView2FrameInfo src;
            try
            {
                src = args.OriginalSourceFrameInfo;
            }
            catch (Exception) { return false; }
            if (src == null || !Policy.AllowMainFrame(src.Source)) return false;
            try
            {
                return src.FrameKind == CoreWebView2FrameKind.MainFrame;
            }
            catch (Exception ex) when (ex is NotImplementedException || ex is InvalidCastException)
            {
                try { return src.ParentFrameInfo == null; }
                catch (Exception) { return false; }
            }
            catch (Exception) { return false; }
        }

        void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs args)
        {
            args.Handled = true;
            var spec = toolWindowGate.TryConsume(IsMainFrameOrigin(args), args.Uri, DateTime.UtcNow);
            if (spec == null || IsDisposed || webViewEnvironment == null) return;
            var deferral = args.GetDeferral();
            _ = CreateToolWindowAsync(spec, args, deferral);
        }

        async Task CreateToolWindowAsync(ToolWindowSpec spec, CoreWebView2NewWindowRequestedEventArgs args, CoreWebView2Deferral deferral)
        {
            try
            {
                if (IsDisposed || webViewEnvironment == null) return;
                if (toolWindows.TryGetValue(spec.PanelId, out var existing))
                {
                    toolWindows.Remove(spec.PanelId);
                    existing.CloseProgrammatically();
                }
                var form = new ToolWindowForm(this, spec, dark, Path.Combine(root, "app"));
                toolWindows[spec.PanelId] = form;
                await form.AttachWebViewAsync(webViewEnvironment);
                if (IsDisposed || form.IsDisposed || form.Core == null)
                {
                    if (toolWindows.TryGetValue(spec.PanelId, out var current) && current == form)
                        toolWindows.Remove(spec.PanelId);
                    form.CloseProgrammatically();
                    return;
                }
                args.NewWindow = form.Core;
                form.ShowInitial();
            }
            catch (Exception)
            {
                if (toolWindows.TryGetValue(spec.PanelId, out var failed))
                {
                    toolWindows.Remove(spec.PanelId);
                    failed.CloseProgrammatically();
                }
            }
            finally
            {
                deferral.Complete();
            }
        }

        [StructLayout(LayoutKind.Sequential)]
        struct NativePoint { public int X, Y; }

        [DllImport("user32.dll")]
        static extern IntPtr MonitorFromPoint(NativePoint pt, uint flags);

        [DllImport("shcore.dll")]
        static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);

        double ScreenScale(Screen screen, double fallbackScale)
        {
            try
            {
                var pt = new NativePoint
                {
                    X = screen.Bounds.X + screen.Bounds.Width / 2,
                    Y = screen.Bounds.Y + screen.Bounds.Height / 2
                };
                var monitor = MonitorFromPoint(pt, Native.MONITOR_DEFAULTTONEAREST);
                if (monitor != IntPtr.Zero && GetDpiForMonitor(monitor, 0, out var dpiX, out _) == 0 && dpiX > 0)
                    return dpiX / 96.0;
            }
            catch (Exception) { }
            return fallbackScale > 0 ? fallbackScale : 1.0;
        }

        void CollectScreenMetrics(double fallbackScale, out List<Rect> physBounds, out List<double> scales, out double primaryScale)
        {
            var screens = Screen.AllScreens;
            physBounds = new List<Rect>(screens.Length);
            scales = new List<double>(screens.Length);
            primaryScale = fallbackScale > 0 ? fallbackScale : 1.0;
            var primary = Screen.PrimaryScreen;
            foreach (var screen in screens)
            {
                var b = screen.Bounds;
                double s = ScreenScale(screen, fallbackScale);
                physBounds.Add(new Rect(b.X, b.Y, b.Width, b.Height));
                scales.Add(s);
                if (primary != null && screen.DeviceName == primary.DeviceName)
                    primaryScale = s;
            }
        }

        internal Rect DipToPhysicalBounds(Rect dip, double fallbackScale)
        {
            CollectScreenMetrics(fallbackScale, out var physBounds, out var scales, out var primaryScale);
            return ToolWindowGate.DipToPhysical(dip, physBounds, scales, primaryScale, fallbackScale);
        }

        internal void EmitToolWindowMoved(string panelId, string kind, Rectangle bounds, int toolDpi)
        {
            if (IsDisposed || !Visible || WindowState == FormWindowState.Minimized) return;
            var pt = PointToClient(Cursor.Position);
            double ownerScale = ToolWindowGate.SafeScale(DeviceDpi);
            double toolScale = ToolWindowGate.SafeScale(toolDpi);
            CollectScreenMetrics(toolScale, out var physBounds, out var scales, out var primaryScale);
            ToolWindowGate.PhysicalToDip(
                new Rect(bounds.X, bounds.Y, bounds.Width, bounds.Height),
                physBounds, scales, primaryScale, toolScale,
                out var dipX, out var dipY, out var dipW, out var dipH);
            SendToolWindowEvent(new Dictionary<string, object>
            {
                ["kind"] = kind,
                ["panelId"] = panelId,
                ["clientX"] = Math.Round(pt.X / ownerScale, 2),
                ["clientY"] = Math.Round(pt.Y / ownerScale, 2),
                ["bounds"] = new Dictionary<string, object>
                {
                    ["x"] = Math.Round(dipX, 2),
                    ["y"] = Math.Round(dipY, 2),
                    ["w"] = Math.Round(dipW, 2),
                    ["h"] = Math.Round(dipH, 2),
                }
            });
        }

        internal void OnToolWindowFormClosed(string panelId, ToolWindowForm form, bool emitClosed)
        {
            if (toolWindows.TryGetValue(panelId, out var current) && current == form)
                toolWindows.Remove(panelId);
            if (emitClosed && !IsDisposed)
                SendToolWindowEvent(new Dictionary<string, object> { ["kind"] = "closed", ["panelId"] = panelId });
        }

        void SendToolWindowEvent(Dictionary<string, object> payload)
        {
            WithEditor(() =>
            {
                if (!IsDisposed && Policy.AllowMainFrame(core.Source))
                    Post(Json.Write(new Dictionary<string, object> { ["type"] = "toolWindow", ["event"] = payload }));
            });
        }

        void CloseAllToolWindows()
        {
            toolWindowGate.Clear();
            if (toolWindows.Count == 0) return;
            var forms = new List<ToolWindowForm>(toolWindows.Values);
            toolWindows.Clear();
            foreach (var form in forms) form.CloseProgrammatically();
        }

        public MainWindow(string root, string support, IList<string> startup, Action<IList<string>> openProjectWindow, TranslatorFiles translators, RecentProjects recent, string startupLink = null, bool qualification = false, LocatedProjects located = null)
        {
            this.root = root;
            this.support = support;
            this.openProjectWindow = openProjectWindow;
            this.translators = translators;
            this.startupLink = startupLink;
            this.qualification = qualification;
            host = new Host(fs, this, new GitRunner(root), support, translators, recent, supportArchitecture: Native.SupportArchitecture, located: located,
                documentsFolder: qualification ? Path.Combine(support, "Documents") : Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments));
            host.ExternalUi = this;
            host.Lan = new LanRelay(new DnsSdDiscovery(), () => LanNetworks.Inventory(Native.HardwareInterface));
            host.ToolWindowMessage = HandleToolWindowMessage;
            try { captionScript = File.ReadAllText(Path.Combine(root, "window-caption.js"), Encoding.UTF8); } catch (Exception) { captionScript = null; }
            Text = "Waffle";
            Opacity = 0;
            launchFallback.Tick += (sender, e) => {
                if (OpeningDetached) FailWorkspaceLaunch();
                else Reveal();
            };
            AutoScaleMode = AutoScaleMode.None;
            KeyPreview = false;
            AllowDrop = true;
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch (Exception) { }
            StartPosition = FormStartPosition.Manual;
            double scale = ToolWindowGate.SafeScale(DeviceDpi);
            MinimumSize = new Size((int)(770 * scale), (int)(500 * scale));
            RestoreFrame(scale);
            ApplyTheme();
            if (startup.Count > 0) host.OpenAtStartup(startup);
            DpiChanged += (s, e) => { double k = ToolWindowGate.SafeScale(e.DeviceDpiNew); MinimumSize = new Size((int)(770 * k), (int)(500 * k)); };
        }

        // ------------------------------------------------------------------ window frame

        string FramePath => Path.Combine(support, "window.json");

        void RestoreFrame(double scale)
        {
            WindowFrame saved = null;
            try { saved = WindowFrame.Parse(Encoding.UTF8.GetString(fs.ReadRegular(FramePath, 4096).Bytes)); } catch (Exception) { }
            var areas = new List<Rect>();
            foreach (var screen in Screen.AllScreens) areas.Add(ToRect(screen.WorkingArea));
            var bounds = WindowFrame.Restore(saved, areas, ToRect(Screen.PrimaryScreen.WorkingArea), scale, MinimumSize.Width, MinimumSize.Height);
            Bounds = new Rectangle(bounds.X, bounds.Y, bounds.Width, bounds.Height);
            if (saved != null && saved.Maximized) WindowState = FormWindowState.Maximized;
        }

        static Rect ToRect(Rectangle r) => new Rect(r.X, r.Y, r.Width, r.Height);

        void StoreFrame()
        {
            var r = fullScreen ? savedBounds : (WindowState == FormWindowState.Normal ? Bounds : RestoreBounds);
            var frame = new WindowFrame { Bounds = ToRect(r), Maximized = fullScreen ? savedState == FormWindowState.Maximized : WindowState == FormWindowState.Maximized };
            try { fs.EnsurePrivateFolder(support); fs.AtomicWrite(FramePath, Encoding.UTF8.GetBytes(frame.Serialize()), true); } catch (Exception) { }
        }

        // ------------------------------------------------------------------ theme

        static bool SystemDark()
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"))
                    return key?.GetValue("AppsUseLightTheme") is int light && light == 0;
            }
            catch (Exception) { return false; }
        }

        static string SystemAccent() => Native.DwmGetColorizationColor(out var color, out _) == 0
            ? "#" + (color & 0xffffff).ToString("x6") : null;

        void ApplyTheme()
        {
            dark = SystemDark();
            var background = dark ? Color.FromArgb(0x1e, 0x1e, 0x1e) : Color.White;
            BackColor = background;
            if (IsHandleCreated)
            {
                int on = dark ? 1 : 0;
                Native.DwmSetWindowAttribute(Handle, Native.DWMWA_USE_IMMERSIVE_DARK_MODE, ref on, sizeof(int));
            }
            WithEditor(() =>
            {
                controller.DefaultBackgroundColor = background;
                if (Policy.AllowMainFrame(core.Source))
                    _ = core.ExecuteScriptAsync("window.__waffleSystemAccent?.(" + Json.Write(SystemAccent()) + ")");
            });
            // The page follows prefers-color-scheme, which WebView2 takes from the system (Auto).
        }

        // ------------------------------------------------------------------ startup

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            ApplyTheme();
            var menu = Native.GetSystemMenu(Handle, false);
            Native.AppendMenuW(menu, Native.MF_SEPARATOR, UIntPtr.Zero, null);
            Native.AppendMenuW(menu, Native.MF_STRING, (UIntPtr)MenuOpenRecent, "Open recent…");
            Native.AppendMenuW(menu, Native.MF_STRING, (UIntPtr)MenuPause, "Pause all extensions\tCtrl+Shift+Pause");
            Native.AppendMenuW(menu, Native.MF_STRING, (UIntPtr)MenuFullScreen, "Full screen");
            // Windows sends each setting's current value at once, then every change, as WM_POWERBROADCAST.
            foreach (var setting in new[] { PowerSaving.PowerSavingStatus, PowerSaving.EnergySaverStatus })
            {
                var guid = setting;
                var notification = Native.RegisterPowerSettingNotification(Handle, ref guid, Native.DEVICE_NOTIFY_WINDOW_HANDLE);
                if (notification != IntPtr.Zero) powerNotifications.Add(notification);
            }
            // Recompute the frame so WM_NCCALCSIZE removes the system caption before the window is shown.
            if (captionScript != null)
                Native.SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0, Native.SWP_FRAMECHANGED | Native.SWP_NOMOVE | Native.SWP_NOSIZE |
                                    Native.SWP_NOZORDER | Native.SWP_NOOWNERZORDER | Native.SWP_NOACTIVATE);
        }

        protected override async void OnShown(EventArgs e)
        {
            base.OnShown(e);
            if (OpeningDetached) launchFallback.Interval = 15000;
            launchFallback.Start();
            await LoadEditor();
        }

        async Task LoadEditor()
        {
            string failure;
            try { await StartWebView(); return; }
            catch (WebView2RuntimeNotFoundException)
            {
                failure = "Waffle needs the Microsoft Edge WebView2 Runtime, which is part of Windows 11 and current Windows 10. " +
                    "Install the Evergreen WebView2 Runtime from Microsoft, then open Waffle again.";
            }
            catch (Exception error) { failure = "Waffle could not start its editor: " + error.Message; }
            if (IsDisposed || editorGone) return;   // OnProcessFailed asks about an editor that ended meanwhile
            if (!OpeningDetached) Reveal();
            showingProcessFailure = true;   // without an editor, Close closes a project's main window and does not hide it
            MessageBox.Show(this, failure, "Waffle", MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
        }

        /// Uses the editor if there is one. Its process can end before WebView2 reports it, and then every call throws.
        void WithEditor(Action use)
        {
            try { if (core != null) use(); }
            catch (Exception e) when (e is InvalidOperationException || e is COMException) { }
        }

        void Reveal()
        {
            launchFallback.Stop();
            if (!launchFailed && Opacity < 1) Opacity = 1;
        }

        void FailWorkspaceLaunch()
        {
            if (launchFailed || !OpeningDetached || Opacity == 1) return;
            launchFailed = true;
            showingProcessFailure = true;
            launchFallback.Stop();
            MessageBox.Show(this, "Close this window and try opening the tab again from the main project window.",
                            "This project window could not open.", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            Close();
        }

        async Task StartWebView()
        {
            var options = new CoreWebView2EnvironmentOptions
            {
                // No browser extensions, no background fetches, no pings, no crash uploads.
                AdditionalBrowserArguments = "--disable-background-networking --no-pings --disable-features=msSmartScreenProtection",
                AreBrowserExtensionsEnabled = false,
                IsCustomCrashReportingEnabled = true,
            };
            var userData = Path.Combine(support, "WebView2");
            var environment = await CoreWebView2Environment.CreateAsync(null, userData, options);
            webViewEnvironment = environment;
            var window = Handle;
            controller = await WindowedInputController.Create(() =>
            {
                // Keep the native window in the WebView2 input path so it preserves wheel detents.
                var controllerOptions = environment.CreateCoreWebView2ControllerOptions();
                controllerOptions.AllowHostInputProcessing = true;
                return environment.CreateCoreWebView2ControllerAsync(window, controllerOptions);
            }, () => environment.CreateCoreWebView2ControllerAsync(window));
            controller.DefaultBackgroundColor = BackColor;
            controller.Bounds = ClientRectangle;
            controller.AcceleratorKeyPressed += OnAcceleratorKey;
            try { controller.AllowExternalDrop = false; } catch (Exception) { }
            core = controller.CoreWebView2;

            var s = core.Settings;
#if ATRIUM_DEVTOOLS
            s.AreDevToolsEnabled = true;
            s.AreBrowserAcceleratorKeysEnabled = true;
#else
            s.AreDevToolsEnabled = false;
            s.AreBrowserAcceleratorKeysEnabled = false; // the page receives Ctrl+F, Ctrl+P, F5…
#endif
            s.AreHostObjectsAllowed = false;
            s.IsWebMessageEnabled = true;
            s.IsScriptEnabled = true;
            s.AreDefaultContextMenusEnabled = true; // filtered in OnContextMenu
            s.AreDefaultScriptDialogsEnabled = false; // shown natively in OnScriptDialog
            s.IsStatusBarEnabled = false;
            s.IsZoomControlEnabled = false;
            s.IsBuiltInErrorPageEnabled = false;
            Try(() => s.IsPinchZoomEnabled = false);
            Try(() => s.IsSwipeNavigationEnabled = false);
            Try(() => s.IsGeneralAutofillEnabled = false);
            Try(() => s.IsPasswordAutosaveEnabled = false);
            Try(() => s.IsReputationCheckingRequired = false);
            Try(() => core.Profile.PreferredColorScheme = CoreWebView2PreferredColorScheme.Auto);
            Try(() => core.Profile.IsGeneralAutofillEnabled = false);
            Try(() => core.Profile.IsPasswordAutosaveEnabled = false);

            core.NavigationStarting += (o, a) =>
            {
                if (!Policy.AllowMainFrame(a.Uri)) { a.Cancel = true; return; }
                CloseAllToolWindows();
                host.PageGone();
            };
            core.FrameNavigationStarting += (o, a) => { if (!Policy.AllowSubframe(a.Uri)) a.Cancel = true; };
            Try(() => core.FrameCreated += (o, a) =>
            {
                a.Frame.NavigationStarting += (f, n) => { if (!Policy.AllowSubframe(n.Uri)) n.Cancel = true; };
                Try(() => a.Frame.PermissionRequested += (f, p) => { p.State = CoreWebView2PermissionState.Deny; });
            });
            core.NewWindowRequested += OnNewWindowRequested;
            core.DownloadStarting += (o, a) => { a.Cancel = true; a.Handled = true; };
            core.PermissionRequested += (o, a) => { a.State = CoreWebView2PermissionState.Deny; };
            Try(() => core.LaunchingExternalUriScheme += (o, a) => { a.Cancel = true; });
            Try(() => core.BasicAuthenticationRequested += (o, a) => { a.Cancel = true; });
            Try(() => core.ScreenCaptureStarting += (o, a) => { a.Cancel = true; });
            Try(() => core.SaveAsUIShowing += (o, a) => { a.Cancel = true; });
            Try(() => core.NotificationReceived += (o, a) => { a.Handled = true; });
            core.ContextMenuRequested += OnContextMenu;
            core.ScriptDialogOpening += OnScriptDialog;
            core.WebMessageReceived += (o, a) =>
            {
                string text;
                try { text = a.TryGetWebMessageAsString(); } catch (ArgumentException) { return; }
                if (text == "{\"action\":\"launchReady\"}" && Policy.TrustedSource(a.Source))
                {
                    Reveal();
                    return;
                }
                if (PortableUpdate.Readiness.IsReport(a.Source, text))
                {
                    var readiness = UpdateReadiness;
                    UpdateReadiness = null;
                    if (readiness != null) { readiness.Report(); System.Threading.Tasks.Task.Run(() => readiness.Tidy()); }
                    return;
                }
                if (text == "{\"action\":\"workspaceLaunchFailed\"}" && Policy.TrustedSource(a.Source))
                {
                    FailWorkspaceLaunch();
                    return;
                }
                if (captionScript != null && text.StartsWith("{\"action\":\"windowCaption\",", StringComparison.Ordinal))
                {
                    if (Policy.TrustedSource(a.Source)) CaptionCommand(text);
                    return;
                }
                host.Receive(a.Source, text);
            };
            core.NavigationCompleted += (o, a) =>
            {
                if (core == null || !Policy.AllowMainFrame(core.Source)) return;
                if (!a.IsSuccess) { FailWorkspaceLaunch(); return; }
                // The state injected at document creation is the one from the first navigation.
                lastCaptionState = null; PublishCaption();
                PublishPower(true);
                host.PageReady();
                if (workspace != null && !workspace.IsWriter(this))
                    PostWorkspace(new Dictionary<string,object> { ["type"]="arrival", ["tab"]=WorkspaceTab });
                if (startupLink != null)
                {
                    var link = startupLink;
                    startupLink = null;
                    FollowSystemLink(link);
                }
            };
            core.ProcessFailed += OnProcessFailed;

            core.SetVirtualHostNameToFolderMapping(Policy.VirtualHost, Path.Combine(root, "app"), CoreWebView2HostResourceAccessKind.Deny);
            if (Native.GetSystemPowerStatus(out var status)) power.StatusFlag(status.SystemStatusFlag);
            var mcpServer = Path.Combine(root, "mcp", "server.py");
            var mcpSnippet = File.Exists(mcpServer) ? ";window.__waffleMcpServerPath=" + Json.Write(mcpServer) : "";
            var bridge = "if(window.top===window){window.__waffleLaunchSettle=true;window.__waffleHostAccent=" + Json.Write(SystemAccent()) +
                         ";window.__wafflePowerState=" + power.State() + mcpSnippet + ";}\n" +
                         File.ReadAllText(Path.Combine(root, "bridge.js"), Encoding.UTF8);
            if (OpeningDetached)
                bridge = "if(window.top===window)window.__waffleWorkspaceLaunch=true;\n" + bridge;
            if (UpdateReadiness != null) bridge = "if(window.top===window)window.__waffleUpdateReady=true;\n" + bridge;
            if (!qualification) bridge = "if(window.top===window)window.__waffleUpdateInstall=true;\n" + bridge;
            if (host.HasIncoming || OpeningDetached)
                bridge = "if(window.top===window)window.__waffleOpeningProject=true;\n" + bridge;
            if (restartScript != null) bridge = "if(window.top===window){" + restartScript + "}\n" + bridge;
            if (captionScript != null)
            {
                lastCaptionState = CaptionState();
                bridge += "\nif(window.top===window)window.__waffleWindowCaptionState=" + lastCaptionState + ";\n" + captionScript;
            }
            var page = core;
            await page.AddScriptToExecuteOnDocumentCreatedAsync(bridge);
            if (page != core) return;   // it ended meanwhile
            core.Navigate(Policy.PageUri);
            controller.MoveFocus(CoreWebView2MoveFocusReason.Programmatic);
        }

        static void Try(Action set) { try { set(); } catch (Exception) { /* an older WebView2 runtime lacks this setting */ } }

        // ------------------------------------------------------------------ WebView2 events

        static readonly HashSet<string> EditingItems = new HashSet<string>(StringComparer.Ordinal) {
            "undo", "redo", "cut", "copy", "paste", "pasteAndMatchStyle", "selectAll", "spellCheck", "emoji" };

        void OnContextMenu(object sender, CoreWebView2ContextMenuRequestedEventArgs a)
        {
            // The editor shows its own menus (it cancels the DOM event). Text fields keep a
            // native editing menu; everything else (Inspect, Save image, Back, Print…) is removed.
            if (!a.ContextMenuTarget.IsEditable) { a.Handled = true; return; }
            var items = a.MenuItems;
            for (int i = items.Count - 1; i >= 0; i--)
                if (items[i].Kind != CoreWebView2ContextMenuItemKind.Separator && !EditingItems.Contains(items[i].Name)) items.RemoveAt(i);
            for (int i = items.Count - 1; i >= 0; i--)
                if (items[i].Kind == CoreWebView2ContextMenuItemKind.Separator && (i == 0 || i == items.Count - 1 || items[i - 1].Kind == CoreWebView2ContextMenuItemKind.Separator))
                    items.RemoveAt(i);
            if (items.Count == 0) a.Handled = true;
        }

        void OnScriptDialog(object sender, CoreWebView2ScriptDialogOpeningEventArgs a)
        {
            if (!Policy.AllowMainFrame(a.Uri) && a.Kind != CoreWebView2ScriptDialogKind.Beforeunload) return; // left unanswered: cancelled
            var deferral = a.GetDeferral();
            BeginInvoke((Action)(() =>
            {
                try
                {
                    switch (a.Kind)
                    {
                        case CoreWebView2ScriptDialogKind.Alert:
                            Dialogs.Ask(this, a.Message, null, "OK", null);
                            a.Accept();
                            break;
                        case CoreWebView2ScriptDialogKind.Confirm:
                            if (Dialogs.Ask(this, a.Message, null, "Continue", "Cancel")) a.Accept();
                            break;
                        case CoreWebView2ScriptDialogKind.Prompt:
                            var answer = Dialogs.Prompt(this, a.Message, a.DefaultText);
                            if (answer != null) { a.ResultText = answer; a.Accept(); }
                            break;
                        default:
                            a.Accept();
                            break;
                    }
                }
                finally { deferral.Complete(); }
            }));
        }

        void OnProcessFailed(object sender, CoreWebView2ProcessFailedEventArgs a)
        {
            string reason;
            switch (a.ProcessFailedKind)
            {
                case CoreWebView2ProcessFailedKind.RenderProcessUnresponsive: reason = "unresponsive"; break;
                case CoreWebView2ProcessFailedKind.BrowserProcessExited: reason = "browser-exited"; break;
                case CoreWebView2ProcessFailedKind.RenderProcessExited: reason = "exited"; break;
                default: return;
            }
            bool hung = reason == "unresponsive";
            // A hang can be reported again while the question is open, and the page can end under it.
            if (hung && showingProcessFailure || editorGone) return;
            host.RecordProcessFailure(reason);
            if (!hung) EditorGone();
            if (showingProcessFailure) return;
            if (!OpeningDetached) Reveal();
            AskAboutFailure(hung);
        }

        void AskAboutFailure(bool hung)
        {
            showingProcessFailure = true;
            if (!Visible) Show();   // a project's main window, closed while its other windows stay open
            // After WebView2's event returns: a question must not run inside its callback.
            BeginInvoke((Action)(() => { if (!IsDisposed) AnswerProcessFailure(hung); }));
        }

        void EditorGone()
        {
            editorGone = true;
            host.EditorFailed();
            workspace?.RendererFailed(this);
            CloseAllToolWindows();
            var ended = controller;
            controller = null; core = null;   // the window lives on: its events must not reach the ended editor
            try { ended?.Close(); } catch (Exception) { }
        }

        // The question about a hang goes away if the page answers again. If the page ends, its own question follows.
        async void CloseWhenAnswered(Form question)
        {
            try { if (core != null) await core.ExecuteScriptAsync("0"); } catch (Exception) { }
            if (!question.IsDisposed) question.Close();
        }

        // Wait: ask again later if the page still has not answered. WebView2 reports a hang only once.
        int waits;
        async void AskAgainLater()
        {
            var waiting = core;
            var wait = ++waits;
            if (waiting == null) return;
            try
            {
                var answer = waiting.ExecuteScriptAsync("0");
                if (await Task.WhenAny(answer, Task.Delay(30000)) == answer) return;
            }
            catch (Exception) { return; }
            if (!IsDisposed && core == waiting && wait == waits && !showingProcessFailure) AskAboutFailure(true);
        }

        // The same questions as macOS and Linux (EditorRestart).
        void AnswerProcessFailure(bool hung)
        {
            bool restart = false;
            if (hung)
            {
                restart = Dialogs.Show(this, EditorRestart.HungMessage, EditorRestart.HungDetail, new[] { "Restart Editor", "Wait" },
                    1, 1, null, out _, CloseWhenAnswered) == 0;
                if (IsDisposed) return;
                if (!restart && !editorGone) { showingProcessFailure = false; AskAgainLater(); return; }
                if (!editorGone) EditorGone();
            }
            if (!restart)
            {
                // The other windows of this project wait for it: restart without a question.
                if (host.Restart.Offered) restart = workspace != null ||
                    Dialogs.Ask(this, host.Restart.Message, host.Restart.Detail, "Restart Editor", "Close Window", mustChoose: true);
                else if (OpeningDetached && Opacity < 1) { FailWorkspaceLaunch(); return; }
                else Dialogs.Ask(this, host.Restart.Message, host.Restart.Detail, "Close Window", null, mustChoose: true);
            }
            if (IsDisposed) return;
            if (!restart) { Close(); return; }   // the autosaved work stays
            restartScript = host.Restart.Begin();
            host.EditorRestarted();
            showingProcessFailure = editorGone = false;
            _ = LoadEditor();
        }

        void OnAcceleratorKey(object sender, CoreWebView2AcceleratorKeyPressedEventArgs a)
        {
            if (a.KeyEventKind != CoreWebView2KeyEventKind.KeyDown && a.KeyEventKind != CoreWebView2KeyEventKind.SystemKeyDown) return;
            bool ctrl = Native.Down(Native.VK_CONTROL), shift = Native.Down(Native.VK_SHIFT), alt = Native.Down(Native.VK_MENU);
            uint key = a.VirtualKey;
            // Ctrl+Shift+Pause (or Ctrl+Shift+F12): pause every extension, even while an extension dialog
            // is open. Windows keeps Ctrl+Shift+Esc for Task Manager, so the macOS/Linux chord cannot be used.
            if (ctrl && shift && !alt && (key == VK_PAUSE || key == VK_CANCEL || key == VK_F12)) { a.Handled = true; host.PauseExtensions(); return; }
            if (ctrl && shift && !alt && key == VK_O)
                OfferEditorShortcut(a, "key:'O',code:'KeyO',ctrlKey:true,shiftKey:true", ShowRecentMenu);
            if (!ctrl && !shift && !alt && key == VK_F11)
                OfferEditorShortcut(a, "key:'F11',code:'F11'", ToggleFullScreen);
        }

        // WebView2 asks whether to consume the accelerator synchronously. Forward it after that callback.
        void OfferEditorShortcut(CoreWebView2AcceleratorKeyPressedEventArgs key, string fields, Action fallback)
        {
            key.Handled = true;
            bool repeat = key.PhysicalKeyStatus.WasKeyDown != 0;
            BeginInvoke((Action)(async () =>
            {
                bool handled = false;
                try
                {
                    if (core != null) handled = await core.ExecuteScriptAsync(
                        "(() => { const target = document.activeElement || document.body; "
                        + "return !!target && !target.dispatchEvent(new KeyboardEvent('keydown',{"
                        + fields + ",repeat:" + (repeat ? "true" : "false") + ",bubbles:true,cancelable:true})); })()") == "true";
                }
                catch (Exception e) when (e is InvalidOperationException || e is COMException) { } // The controller can close while dispatch is pending.
                if (!handled && !repeat && !IsDisposed) fallback();
            }));
        }

        // ------------------------------------------------------------------ menus

        void ShowRecentMenu()
        {
            var entries = host.Recent.Listing();
            var menu = Native.CreatePopupMenu();
            try
            {
                var paths = new List<string>();
                foreach (Dictionary<string, object> entry in entries)
                {
                    paths.Add((string)entry["path"]);
                    Native.AppendMenuW(menu, Native.MF_STRING, (UIntPtr)paths.Count, ((string)entry["name"]).Replace("&", "&&"));
                }
                if (paths.Count > 0) Native.AppendMenuW(menu, Native.MF_SEPARATOR, UIntPtr.Zero, null);
                Native.AppendMenuW(menu, paths.Count > 0 ? Native.MF_STRING : Native.MF_GRAYED, (UIntPtr)1000, paths.Count > 0 ? "Clear menu" : "No recent projects");
                var at = PointToScreen(new Point(12, 12));
                int chosen = Native.TrackPopupMenuEx(menu, Native.TPM_RETURNCMD | Native.TPM_NONOTIFY, at.X, at.Y, Handle, IntPtr.Zero);
                if (chosen == 1000) host.ClearRecent();
                else if (chosen >= 1 && chosen <= paths.Count && !host.OpenRecent(paths[chosen - 1])) Native.MessageBeep(0);
            }
            finally { Native.DestroyMenu(menu); }
        }

        void ToggleFullScreen()
        {
            if (!fullScreen)
            {
                savedBorder = FormBorderStyle; savedState = WindowState; savedBounds = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
                fullScreen = true;
                WindowState = FormWindowState.Normal;
                FormBorderStyle = FormBorderStyle.None;
                Bounds = Screen.FromControl(this).Bounds;
            }
            else
            {
                fullScreen = false;
                FormBorderStyle = savedBorder;
                Bounds = savedBounds;
                WindowState = savedState;
            }
            PublishCaption();
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == Native.WM_NCCALCSIZE && m.WParam != IntPtr.Zero && OwnCaption)
            {
                CalcClientWithoutCaption(ref m);
                return;
            }
            if (m.Msg == Native.WM_SYSCOMMAND)
            {
                int id = (int)((long)m.WParam & 0xFFF0);
                if (id == MenuOpenRecent) { ShowRecentMenu(); return; }
                if (id == MenuPause) { host.PauseExtensions(); return; }
                if (id == MenuFullScreen) { ToggleFullScreen(); return; }
            }
            else if (m.Msg == Native.WM_DWMCOLORIZATIONCOLORCHANGED ||
                     (m.Msg == Native.WM_SETTINGCHANGE && m.LParam != IntPtr.Zero && Marshal.PtrToStringUni(m.LParam) == "ImmersiveColorSet"))
                ApplyTheme();
            else if (m.Msg == Native.WM_POWERBROADCAST)
                PowerChanged(m);
            base.WndProc(ref m);
            if (m.Msg == Native.WM_MOVE || m.Msg == Native.WM_MOVING) WithEditor(() => controller.NotifyParentWindowPositionChanged());
        }

        // ------------------------------------------------------------------ power saving

        void PowerChanged(Message m)
        {
            long kind = (long)m.WParam;
            if (kind == Native.PBT_POWERSETTINGCHANGE && m.LParam != IntPtr.Zero)
            {
                var setting = Marshal.PtrToStructure<Native.POWERBROADCAST_SETTING>(m.LParam);
                if (setting.DataLength < 4) return;
                if (!power.Setting(setting.PowerSetting, (uint)Marshal.ReadInt32(m.LParam, Native.PowerSettingData))) return;
            }
            else if (kind != Native.PBT_APMPOWERSTATUSCHANGE) return;
            PublishPower(false);
        }

        /// Tells the page whether Windows saves power, when that changed (force: after a navigation).
        void PublishPower(bool force)
        {
            if (Native.GetSystemPowerStatus(out var status)) power.StatusFlag(status.SystemStatusFlag);
            WithEditor(() =>
            {
                if (Policy.AllowMainFrame(core.Source) && power.Script(force) is string script) _ = core.ExecuteScriptAsync(script);
            });
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            WithEditor(() =>
            {
                controller.IsVisible = WindowState != FormWindowState.Minimized;
                controller.Bounds = ClientRectangle;
            });
            PublishCaption();
        }

        protected override void OnActivated(EventArgs e)
        {
            base.OnActivated(e);
            active = true;
            PublishCaption();
            host?.SetNotebookWindowActive(true);
            try { controller?.MoveFocus(CoreWebView2MoveFocusReason.Programmatic); } catch (Exception) { }
        }

        protected override void OnDeactivate(EventArgs e)
        {
            active = false;
            PublishCaption();
            host?.SetNotebookWindowActive(false);
            base.OnDeactivate(e);
        }

        // ------------------------------------------------------------------ Waffle's own title bar
        // The page draws the title bar (native/windows/window-caption.js, app/style.css). The host keeps
        // the resizing frame on the left, right and bottom and removes the caption, so the page starts at
        // the top edge. WebView2 covers the whole client area and receives the mouse there, so the page
        // hands a press on the blank caption or on the top edge back to Windows (drag, resize), and asks
        // for minimise, maximise, close and the window menu by message.

        bool OwnCaption => captionScript != null && !fullScreen && FormBorderStyle == FormBorderStyle.Sizable;

        void CalcClientWithoutCaption(ref Message m)
        {
            var p = Marshal.PtrToStructure<Native.NCCALCSIZE_PARAMS>(m.LParam);
            int top = p.Proposed.Top;
            base.WndProc(ref m); // the default frame on every side, the caption included
            p = Marshal.PtrToStructure<Native.NCCALCSIZE_PARAMS>(m.LParam);
            p.Proposed.Top = top;
            if (Native.IsZoomed(Handle))
            {
                // A maximised window overhangs the monitor by its resizing frame; keep the page on screen.
                uint dpi = Native.GetDpiForWindow(Handle);
                p.Proposed.Top += Native.GetSystemMetricsForDpi(Native.SM_CYFRAME, dpi) + Native.GetSystemMetricsForDpi(Native.SM_CXPADDEDBORDER, dpi);
                LeaveRoomForHiddenTaskbar(ref p.Proposed);
            }
            Marshal.StructureToPtr(p, m.LParam, false);
            m.Result = IntPtr.Zero;
        }

        // A window that covers a monitor entirely hides an auto-hiding taskbar there for good; keep a 2 px edge free.
        void LeaveRoomForHiddenTaskbar(ref Native.RECT client)
        {
            var info = new Native.MONITORINFO { Size = Marshal.SizeOf<Native.MONITORINFO>() };
            if (!Native.GetMonitorInfoW(Native.MonitorFromWindow(Handle, Native.MONITOR_DEFAULTTONEAREST), ref info)) return;
            bool Hidden(uint edge)
            {
                var bar = new Native.APPBARDATA { Size = Marshal.SizeOf<Native.APPBARDATA>(), Edge = edge, Rect = info.Monitor };
                return Native.SHAppBarMessage(Native.ABM_GETAUTOHIDEBAREX, ref bar) != IntPtr.Zero;
            }
            if (Hidden(Native.ABE_TOP)) client.Top += 2;
            else if (Hidden(Native.ABE_BOTTOM)) client.Bottom -= 2;
            else if (Hidden(Native.ABE_LEFT)) client.Left += 2;
            else if (Hidden(Native.ABE_RIGHT)) client.Right -= 2;
        }

        string CaptionState() => Json.Write(new Dictionary<string, object> {
            ["maximized"] = WindowState == FormWindowState.Maximized, ["active"] = active, ["fullScreen"] = fullScreen });

        void PublishCaption()
        {
            if (captionScript == null || core == null) return;
            var state = CaptionState();
            if (state == lastCaptionState) return;
            lastCaptionState = state;
            WithEditor(() =>
            {
                if (Policy.AllowMainFrame(core.Source)) _ = core.ExecuteScriptAsync("window.__waffleWindowCaption?.(" + state + ")");
            });
        }

        void CaptionCommand(string text)
        {
            string command = null, edge = null;
            try
            {
                if (Json.Parse(text) is Dictionary<string, object> message)
                {
                    command = message.TryGetValue("command", out var c) ? c as string : null;
                    edge = message.TryGetValue("edge", out var e) ? e as string : null;
                }
            }
            catch (JsonException) { return; }
            // After WebView2's event returns: a move or size loop must not run inside its callback.
            BeginInvoke((Action)(() =>
            {
                if (IsDisposed) return;
                bool zoomed = WindowState == FormWindowState.Maximized;
                switch (command)
                {
                    case "minimize": WindowState = FormWindowState.Minimized; break;
                    case "maximize": if (!fullScreen) WindowState = zoomed ? FormWindowState.Normal : FormWindowState.Maximized; break;
                    case "close": Close(); break;
                    case "menu": ShowWindowMenu(Cursor.Position); break;
                    // Windows moves the window, snaps it and restores a maximised one, as on its own caption.
                    case "drag": if (OwnCaption) StartFrameLoop(Native.HTCAPTION); break;
                    case "resize":
                        int hit = edge == "top" ? Native.HTTOP : edge == "top-left" ? Native.HTTOPLEFT : edge == "top-right" ? Native.HTTOPRIGHT : 0;
                        if (hit != 0 && OwnCaption && !zoomed) StartFrameLoop(hit);
                        break;
                }
            }));
        }

        void StartFrameLoop(int hit)
        {
            // Only while the press that asked for it is still down; otherwise Windows starts a keyboard move.
            if ((MouseButtons & MouseButtons.Left) == 0) return;
            var at = Cursor.Position;
            Native.ReleaseCapture(); // the WebView2 window holds the mouse for the press
            Native.PostMessageW(Handle, Native.WM_NCLBUTTONDOWN, (IntPtr)hit, Native.PointParam(at.X, at.Y));
        }

        // The window menu (Alt+Space, or a right click on the blank caption), with the items that apply now.
        void ShowWindowMenu(Point at)
        {
            var menu = Native.GetSystemMenu(Handle, false);
            bool zoomed = WindowState == FormWindowState.Maximized, normal = WindowState == FormWindowState.Normal && !fullScreen;
            void Enable(int id, bool on) => Native.EnableMenuItem(menu, (uint)id, Native.MF_BYCOMMAND | (on ? Native.MF_ENABLED : Native.MF_GRAYED));
            Enable(Native.SC_RESTORE, zoomed || fullScreen);
            Enable(Native.SC_MOVE, normal);
            Enable(Native.SC_SIZE, normal);
            Enable(Native.SC_MINIMIZE, true);
            Enable(Native.SC_MAXIMIZE, !zoomed && !fullScreen);
            Enable(Native.SC_CLOSE, true);
            int chosen = Native.TrackPopupMenuEx(menu, Native.TPM_RETURNCMD | Native.TPM_NONOTIFY, at.X, at.Y, Handle, IntPtr.Zero);
            if (chosen != 0) Native.PostMessageW(Handle, Native.WM_SYSCOMMAND, (IntPtr)chosen, IntPtr.Zero);
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!showingProcessFailure && e.CloseReason == CloseReason.UserClosing && workspace?.KeepWriter(this) == true)
            { CloseAllToolWindows(); Hide(); e.Cancel = true; return; }
            // Unsaved changes: Save / Don't Save / Cancel. After Save the window closes once the page reports it saved.
            if (core != null && !host.OkayToClose(() => Dialogs.AskToSave(this, host.ProjectName),
                    () => BeginInvoke((Action)(() => { if (!IsDisposed) Close(); }))))
            { e.Cancel = true; return; }
            StoreFrame();
            host.Closing();
            base.OnFormClosing(e);
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            launchFallback.Dispose();
            foreach (var notification in powerNotifications) Native.UnregisterPowerSettingNotification(notification);
            powerNotifications.Clear();
            CloseAllToolWindows();
            workspace?.Close(this);
            DisposeAllSharedBuffers();
            try { controller?.Close(); } catch (Exception) { }
            base.OnFormClosed(e);
        }

        // ------------------------------------------------------------------ IHostUi

        static string Filter(IList<string> extensions, string label)
        {
            var patterns = new List<string>();
            foreach (var x in extensions) patterns.Add("*." + x);
            var joined = string.Join(";", patterns);
            return label + " (" + joined + ")|" + joined;
        }

        internal string LinkProjectIdentity => host.AdoptedProjectIdentity;
        internal bool LinkProjectWriter => workspace == null || workspace.IsWriter(this);

        internal void FollowSystemLink(string url)
        {
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
            Post(Json.Write(new Dictionary<string, object> { ["type"] = "waffleLink", ["url"] = url }));
        }

        public bool OwnsProject(string path) => host.OwnsOrOpening(path);

        List<string> DroppedFiles(DragEventArgs e)
        {
            var paths = e.Data?.GetData(DataFormats.FileDrop, false) as string[];
            return paths == null ? new List<string>() :
                new List<string>(paths).FindAll(path => translators.AcceptsExisting(fs, path));
        }

        string NotebookDropPath(DragEventArgs e)
        {
            var paths = e.Data?.GetData(DataFormats.FileDrop, false) as string[];
            return paths?.Length == 1 && host.AcceptsNotebookDrop(paths[0]) ? paths[0] : null;
        }

        string TypedDropPath(DragEventArgs e)
        {
            var paths = e.Data?.GetData(DataFormats.FileDrop,false) as string[];
            return paths?.Length == 1 && host.TypedDropMime(paths[0]) != null ? paths[0] : null;
        }

        static Com.FORMATETC OLEFormat(string name,Com.TYMED medium,int index=-1) =>
            new Com.FORMATETC {cfFormat=unchecked((short)DataFormats.GetFormat(name).Id),lindex=index,
                dwAspect=Com.DVASPECT.DVASPECT_CONTENT,tymed=medium};

        static bool HasOLEFormat(DragEventArgs e,Com.FORMATETC format)
        {
            if (!(e.Data is Com.IDataObject source)) return false;
            try {return source.QueryGetData(ref format)==0;}
            catch (COMException) {return false;}
        }

        static Com.FORMATETC? PdfFormat(DragEventArgs e)
        {
            foreach (var name in new[] {"application/pdf","Portable Document Format"})
            {
                var format=OLEFormat(name,Com.TYMED.TYMED_HGLOBAL);
                if (HasOLEFormat(e,format)) return format;
            }
            return null;
        }

        static Com.FORMATETC PromiseFormat() => OLEFormat("FileGroupDescriptorW",Com.TYMED.TYMED_HGLOBAL);

        [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr memory);
        [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr memory);
        [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr memory);
        [DllImport("ole32.dll")] static extern void ReleaseStgMedium(ref Com.STGMEDIUM medium);

        static byte[] DropData(Com.IDataObject source,Com.FORMATETC format,int cap,int? expected,
                               System.Threading.CancellationToken cancellation=default)
        {
            // Consume raw OLE media directly. WinForms clipboard object
            // deserialization is unnecessary for a file transfer.
            cancellation.ThrowIfCancellationRequested();
            source.GetData(ref format,out var medium);
            try
            {
                if (medium.tymed==Com.TYMED.TYMED_ISTREAM)
                    return ReadDropStream(medium.unionmember,cap,expected,cancellation);
                if (medium.tymed!=Com.TYMED.TYMED_HGLOBAL) return null;
                ulong size=GlobalSize(medium.unionmember).ToUInt64();
                // A global memory block can include allocator rounding.
                if (size<1 || size>(ulong)cap || expected.HasValue && size<(ulong)expected.Value) return null;
                var pointer=GlobalLock(medium.unionmember);
                if (pointer==IntPtr.Zero) return null;
                try
                {
                    var data=new byte[expected ?? (int)size];
                    Marshal.Copy(pointer,data,0,data.Length);
                    return data;
                }
                finally {GlobalUnlock(medium.unionmember);}
            }
            finally {ReleaseStgMedium(ref medium);}
        }

        static byte[] ReadDropStream(IntPtr pointer,int cap,int? expected,System.Threading.CancellationToken cancellation)
        {
            if (pointer==IntPtr.Zero) return null;
            var stream=(Com.IStream)Marshal.GetObjectForIUnknown(pointer);
            var received=Marshal.AllocCoTaskMem(sizeof(int));
            try
            {
                using (var data=new MemoryStream())
                {
                    var buffer=new byte[65536];
                    int limit=expected ?? cap;
                    while (true)
                    {
                        cancellation.ThrowIfCancellationRequested();
                        int count=Math.Min(buffer.Length, limit-(int)data.Length+1);
                        Marshal.WriteInt32(received,0);
                        stream.Read(buffer,count,received);
                        int read=Marshal.ReadInt32(received);
                        if (read<0 || read>count || data.Length+read>limit) return null;
                        if (read==0) return expected.HasValue && data.Length!=expected.Value ? null : data.ToArray();
                        data.Write(buffer,0,read);
                    }
                }
            }
            finally {Marshal.FreeCoTaskMem(received); Marshal.ReleaseComObject(stream);}
        }

        bool OfferOLEDrop(DragEventArgs e,double x,double y)
        {
            if (!(e.Data is Com.IDataObject source)) return false;
            var pdf=PdfFormat(e);
            if (pdf.HasValue) return host.OfferTypedDrop(null,cancel=>DropData(source,pdf.Value,NotebookInput.MaxBytes,null,cancel),x,y);
            var promise=PromiseFormat();
            if (!HasOLEFormat(e,promise)) return false;
            var descriptor=DropData(source,promise,4096,PromisedDrop.DescriptorBytes);
            if (!PromisedDrop.TryDescribe(descriptor,out var name,out var length)) return false;
            var content=OLEFormat("FileContents",Com.TYMED.TYMED_ISTREAM|Com.TYMED.TYMED_HGLOBAL,0);
            return host.OfferTypedDrop(null,cancel=>DropData(source,content,NotebookInput.MaxBytes,length,cancel),x,y,name,length);
        }

        List<object> DragHoverMetadata(DragEventArgs e)
        {
            var list = new List<object>();
            var paths = e.Data?.GetData(DataFormats.FileDrop, false) as string[];
            if (paths != null && paths.Length > 0)
            {
                int limit = Math.Min(paths.Length, 32);
                for (int i = 0; i < limit; i++)
                {
                    var p = paths[i];
                    bool isDir = Directory.Exists(p);
                    var mime = isDir ? "" : (host.TypedDropMime(p) ?? "");
                    list.Add(new Dictionary<string, object> { ["name"] = Path.GetFileName(p), ["mime"] = mime, ["directory"] = isDir });
                }
                return list;
            }
            if (PdfFormat(e) != null)
                list.Add(new Dictionary<string, object> { ["name"] = "Dropped.pdf", ["mime"] = "application/pdf", ["directory"] = false });
            return list;
        }

        // The dragged items stay the same for one drag: read their metadata once on enter, then post only moves.
        List<object> hoverMeta;
        Point hoverPoint;
        void PostDragHover(string phase, DragEventArgs e)
        {
            if (!host.ButterDropEnabled) return;
            var point = PointToClient(new Point(e.X, e.Y));
            if (phase == "enter" || hoverMeta == null) hoverMeta = DragHoverMetadata(e);
            else if (point == hoverPoint) return;
            hoverPoint = point;
            var meta = hoverMeta;
            if (meta.Count == 0) return;
            double x = point.X / (double)Math.Max(1, ClientSize.Width), y = point.Y / (double)Math.Max(1, ClientSize.Height);
            host.NotifyDropHover(phase, x, y, meta);
        }

        protected override void OnDragEnter(DragEventArgs e)
        {
            base.OnDragEnter(e);
            PostDragHover("enter", e);
            e.Effect = (e.AllowedEffect & DragDropEffects.Copy) != 0 && (NotebookDropPath(e) != null || DroppedFiles(e).Count > 0 ||
                host.ButterDropEnabled && (TypedDropPath(e) != null || PdfFormat(e) != null || HasOLEFormat(e,PromiseFormat()))) ? DragDropEffects.Copy : DragDropEffects.None;
        }

        protected override void OnDragOver(DragEventArgs e)
        {
            base.OnDragOver(e);
            PostDragHover("over", e);
        }

        protected override void OnDragLeave(EventArgs e)
        {
            base.OnDragLeave(e);
            hoverMeta = null;
            host.NotifyDropHover("leave", 0, 0, new List<object>());
        }

        protected override void OnDragDrop(DragEventArgs e)
        {
            base.OnDragDrop(e);
            hoverMeta = null;
            host.NotifyDropHover("leave", 0, 0, new List<object>());
            if ((e.AllowedEffect & DragDropEffects.Copy) == 0) return;
            var allPaths = e.Data?.GetData(DataFormats.FileDrop, false) as string[];
            var path = NotebookDropPath(e);
            var files = DroppedFiles(e);
            var point = PointToClient(new Point(e.X,e.Y));
            double x = point.X / (double)Math.Max(1,ClientSize.Width), y = point.Y / (double)Math.Max(1,ClientSize.Height);
            void Fallback()
            {
                if (path != null)
                {
                    Activate();
                    if (host.OfferNotebookDrop(path,x,y)) return;
                }
                if (allPaths != null && allPaths.Length > files.Count)
                {
                    var accepted = new HashSet<string>(files, StringComparer.OrdinalIgnoreCase);
                    var unsupported = new List<object>();
                    // A typed file (image, PDF, STEP, CSV…) the renderer declined here is usable elsewhere, so it is not reported.
                    foreach (var p in allPaths) if (!accepted.Contains(p) && host.TypedDropMime(p) == null) unsupported.Add(Path.GetFileName(p));
                    host.NotifyUnsupportedDrop(unsupported, files.Count);
                }
                host.DropDesignFiles(files);
            }
            if (host.ButterDropEnabled)
            {
                var typed = TypedDropPath(e);
                try
                {
                    Activate();
                    if (typed!=null ? host.OfferTypedDrop(typed,null,x,y,fallback:Fallback) : OfferOLEDrop(e,x,y)) return;
                }
                catch (Exception) { /* An unfulfilled OLE data source cannot change the project. */ }
            }
            Fallback();
        }

        public void OpenProjectWindow(IList<string> paths) => openProjectWindow(paths);

        Form importChoice;
        bool importPickerVisible;
        [DllImport("user32.dll")] static extern IntPtr GetLastActivePopup(IntPtr window);
        [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window,uint relation);
        [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr window,uint message,IntPtr wparam,IntPtr lparam);
        public void ChooseImportSave(string title,string detail,string save,string export,string cancel,Action<string> done)
        {
            var labels=export==null ? new[]{save,cancel} : new[]{save,export,cancel};
            try {
                int picked=Dialogs.Show(this,title,detail,labels,0,labels.Length-1,null,out _,shown=>importChoice=shown);
                done(picked==0?"waffle":picked==1 && export!=null?"export":"cancel");
            } finally {importChoice=null;}
        }
        public void CancelImportChoice()
        {
            if(importChoice!=null){importChoice.Close();return;}
            if(!importPickerVisible||!IsHandleCreated)return;
            var popup=GetLastActivePopup(Handle);
            if(popup==IntPtr.Zero||popup==Handle)return;
            // A nested overwrite prompt belongs to the same file chooser. Only a popup owned
            // by this Waffle window can be closed when its operation is retired.
            for(var owner=GetWindow(popup,4);owner!=IntPtr.Zero;owner=GetWindow(owner,4))
                if(owner==Handle){PostMessageW(popup,0x0010,IntPtr.Zero,IntPtr.Zero);break;}
        }
        DialogResult ShowImportPicker(CommonDialog dialog,Func<bool> current)
        {
            if(!current())return DialogResult.Cancel;
            importPickerVisible=true;
            try{return dialog.ShowDialog(this);}
            finally{importPickerVisible=false;}
        }
        public void PickImportFiles(IList<string> extensions,Func<bool> current,Action<IList<string>> done)
        {
            BeginInvoke((Action)(()=>{
                using(var panel=new OpenFileDialog{Title="Choose the original design to reconnect this draft",
                      Multiselect=true,CheckFileExists=true,RestoreDirectory=true,Filter=Filter(extensions,"Design files")})
                    done(ShowImportPicker(panel,current)==DialogResult.OK?panel.FileNames:null);
            }));
        }
        public void PickImportDestination(string name,bool single,string title,Func<bool> current,Action<string> done)
        {
            BeginInvoke((Action)(()=>{
                if(single) {
                    string ext=Policy.Extension(name);
                    using(var panel=new SaveFileDialog{Title=title,FileName=name,DefaultExt=ext,AddExtension=true,
                          OverwritePrompt=false,CheckPathExists=true,RestoreDirectory=true,Filter=Filter(new[]{ext},ext.ToUpperInvariant()+" file")})
                        done(ShowImportPicker(panel,current)==DialogResult.OK?panel.FileName:null);
                }else{
                    using(var panel=new FolderBrowserDialog{Description=title,ShowNewFolderButton=true})
                        done(ShowImportPicker(panel,current)==DialogResult.OK?panel.SelectedPath:null);
                }
            }));
        }

        public void PickFolder(bool create, Action<string> done)
        {
            BeginInvoke((Action)(() => {
                using (var dialog = new FolderBrowserDialog {
                    Description = create ? "Choose an empty folder for the new Waffle project" : "Choose a Waffle project folder",
                    ShowNewFolderButton = create
                }) done(dialog.ShowDialog(this) == DialogResult.OK ? dialog.SelectedPath : null);
            }));
        }

        public void PickFolderFrom(string start, string title, Action<string> done)
        {
            BeginInvoke((Action)(() => {
                using (var dialog = new FolderBrowserDialog { Description = title, ShowNewFolderButton = true })
                {
                    if (start != null && Directory.Exists(start)) dialog.SelectedPath = start;
                    done(dialog.ShowDialog(this) == DialogResult.OK ? dialog.SelectedPath : null);
                }
            }));
        }

        public void PickOpen(OpenRequest request, Action<IList<string>> done)
        {
            BeginInvoke((Action)(() =>
            {
                using (var panel = new OpenFileDialog { Title = request.Title, Multiselect = request.Multiple, CheckFileExists = true,
                                                        RestoreDirectory = true, Filter = Filter(request.Extensions, request.Multiple ? "Waffle and design files" : "Supported files") })
                    done(panel.ShowDialog(this) == DialogResult.OK ? panel.FileNames : null);
            }));
        }

        // run:external dialogs (ExternalTools.cs). Not yet tested on Windows.
        public void Confirm(string message, string detail, string accept, Action<bool> done) =>
            BeginInvoke((Action)(() => done(Dialogs.Ask(this, message, detail, accept, "Cancel"))));

        public void PickProgram(string title, Action<string> done)
        {
            BeginInvoke((Action)(() =>
            {
                using (var panel = new OpenFileDialog { Title = title, Multiselect = false, CheckFileExists = true, RestoreDirectory = true, Filter = "Programs (*.exe)|*.exe" })
                    done(panel.ShowDialog(this) == DialogResult.OK ? panel.FileName : null);
            }));
        }

        public void PickSave(SaveRequest request, Action<string> done)
        {
            BeginInvoke((Action)(() =>
            {
                using (var panel = new SaveFileDialog { Title = request.Title, FileName = request.FileName, DefaultExt = request.Extension,
                                                        AddExtension = true, OverwritePrompt = true, CheckPathExists = true, RestoreDirectory = true,
                                                        Filter = Filter(new[] { request.Extension }, request.Extension.ToUpperInvariant() + " file") })
                    done(panel.ShowDialog(this) == DialogResult.OK ? panel.FileName : null);
            }));
        }

        readonly object sharedBuffersGate = new object();
        readonly HashSet<WinSharedBuffer> liveSharedBuffers = new HashSet<WinSharedBuffer>();

        sealed class WinSharedBuffer : ISharedBuffer
        {
            readonly MainWindow owner;
            internal CoreWebView2SharedBuffer Raw;
            readonly IntPtr basePtr;
            // Closing the window unmaps the memory while a background thread may be copying into it.
            readonly object gate = new object();
            long position;
            bool disposed;
            public long Size { get; }

            internal WinSharedBuffer(MainWindow owner, CoreWebView2SharedBuffer raw, IntPtr basePtr, long size)
            {
                this.owner = owner;
                Raw = raw;
                this.basePtr = basePtr;
                Size = size;
            }

            public void Write(byte[] buffer, int offset, int count)
            {
                if (count == 0) return;
                lock (gate)
                {
                    if (disposed) throw new ObjectDisposedException(nameof(WinSharedBuffer));
                    if (position + count > Size) throw new InvalidOperationException("Shared buffer write exceeded capacity.");
                    Marshal.Copy(buffer, offset, new IntPtr(basePtr.ToInt64() + position), count);
                    position += count;
                }
            }

            static void CloseRaw(CoreWebView2SharedBuffer raw)
            {
                try { raw.Close(); } catch (Exception) { }
                try { raw.Dispose(); } catch (Exception) { }
            }

            public void Dispose()
            {
                lock (gate)
                {
                    if (disposed) return;
                    disposed = true;
                }
                lock (owner.sharedBuffersGate) owner.liveSharedBuffers.Remove(this);
                var raw = Raw;
                Raw = null;
                if (raw == null) return;
                // CoreWebView2SharedBuffer is an STA COM object created on the UI thread; marshal Close/Dispose there.
                if (!owner.IsDisposed && owner.IsHandleCreated && owner.InvokeRequired)
                {
                    try { owner.BeginInvoke((Action)(() => CloseRaw(raw))); return; }
                    catch (InvalidOperationException) { }
                }
                CloseRaw(raw);
            }
        }

        void DisposeAllSharedBuffers()
        {
            WinSharedBuffer[] remaining;
            lock (sharedBuffersGate)
            {
                if (liveSharedBuffers.Count == 0) return;
                remaining = new WinSharedBuffer[liveSharedBuffers.Count];
                liveSharedBuffers.CopyTo(remaining);
                liveSharedBuffers.Clear();
            }
            foreach (var buf in remaining) buf.Dispose();
        }

        WinSharedBuffer CreateSharedBufferOnUi(long size)
        {
            if (IsDisposed || webViewEnvironment == null || core == null || !Policy.AllowMainFrame(core.Source)) return null;
            CoreWebView2SharedBuffer raw = null;
            try
            {
                raw = webViewEnvironment.CreateSharedBuffer((ulong)size);
                IntPtr ptr = raw.Buffer;
                if (ptr == IntPtr.Zero) { raw.Close(); raw.Dispose(); return null; }
                var buf = new WinSharedBuffer(this, raw, ptr, size);
                lock (sharedBuffersGate) liveSharedBuffers.Add(buf);
                return buf;
            }
            catch (Exception)
            {
                if (raw != null)
                {
                    try { raw.Close(); } catch (Exception) { }
                    try { raw.Dispose(); } catch (Exception) { }
                }
                return null;
            }
        }

        public ISharedBuffer CreateSharedBuffer(long size, System.Threading.CancellationToken cancel)
        {
            if (size <= 0 || size > int.MaxValue || cancel.IsCancellationRequested || IsDisposed || !IsHandleCreated) return null;
            if (!InvokeRequired) return CreateSharedBufferOnUi(size);
            var tcs = new TaskCompletionSource<WinSharedBuffer>(TaskCreationOptions.RunContinuationsAsynchronously);
            int claimed = 0;
            try
            {
                BeginInvoke((Action)(() =>
                {
                    WinSharedBuffer buf = null;
                    try
                    {
                        if (System.Threading.Volatile.Read(ref claimed) == 0 && !cancel.IsCancellationRequested && !IsDisposed)
                            buf = CreateSharedBufferOnUi(size);
                    }
                    catch (Exception) { buf?.Dispose(); buf = null; }
                    if (System.Threading.Interlocked.Exchange(ref claimed, 1) == 0) tcs.TrySetResult(buf);
                    else buf?.Dispose();
                }));
            }
            catch (InvalidOperationException) { return null; }
            try
            {
                if (tcs.Task.Wait(5000, cancel)) return tcs.Task.Result;
            }
            catch (OperationCanceledException) { }
            if (System.Threading.Interlocked.Exchange(ref claimed, 1) != 0)
                tcs.Task.ContinueWith(t => { if (t.Status == TaskStatus.RanToCompletion) t.Result?.Dispose(); }, TaskContinuationOptions.ExecuteSynchronously);
            return null;
        }

        public bool PostSharedBuffer(ISharedBuffer buffer, string additionalDataAsJson)
        {
            if (!(buffer is WinSharedBuffer win)) return false;
            try
            {
                if (IsDisposed || core == null || win.Raw == null || !Policy.AllowMainFrame(core.Source)) return false;
                core.PostSharedBufferToScript(win.Raw, CoreWebView2SharedBufferAccess.ReadOnly, additionalDataAsJson);
                return true;
            }
            catch (Exception) { return false; }
            finally { win.Dispose(); }
        }

        public void Post(string json)
        {
            if (InvokeRequired) { BeginInvoke((Action)(() => Post(json))); return; }
            try { core?.PostWebMessageAsJson(json); } catch (Exception) { /* the page is reloading */ }
        }

        public void SetDirty(bool dirty) { Text = dirty ? "Waffle •" : "Waffle"; }

        NotebookClipboardItem INotebookClipboard.ReadNotebookClipboard() => WinNotebookClipboard.Read(Handle);

        public bool WriteClipboard(string custom, string text)
        {
            try
            {
                var data = new DataObject();
                data.SetData(Policy.SelectionFormat, false, new MemoryStream(Encoding.UTF8.GetBytes(custom)));
                data.SetData(DataFormats.UnicodeText, false, text);
                Clipboard.SetDataObject(data, true, 5, 100);
                return true;
            }
            catch (ExternalException) { return false; }
        }

        public void ReadClipboard(out string custom, out string text)
        {
            custom = null; text = null;
            try
            {
                var data = Clipboard.GetDataObject();
                if (data == null) return;
                if (data.GetData(Policy.SelectionFormat) is MemoryStream stream && stream.Length <= Policy.SelectionCap + 16)
                    custom = Encoding.UTF8.GetString(stream.ToArray()).TrimEnd('\0');
                text = data.GetData(DataFormats.UnicodeText) as string;
            }
            catch (ExternalException) { }
        }

        IList<string> INativeDocumentClipboard.ReadDocumentPaths()
        {
            try
            {
                if (!Clipboard.ContainsFileDropList()) return Array.Empty<string>();
                var paths = new List<string>();
                foreach (string path in Clipboard.GetFileDropList())
                {
                    paths.Add(path);
                    if (paths.Count == 32) break;
                }
                return paths;
            }
            catch (ExternalException) { return Array.Empty<string>(); }
        }

        public void Background(Action work) => Task.Run(work);

        public void Main(Action work)
        {
            if (IsDisposed) return;
            if (InvokeRequired) { try { BeginInvoke(work); } catch (InvalidOperationException) { } }
            else work();
        }

        public void NoteShellRecent(string path)
        {
            if (qualification) return;
            try { Native.SHAddToRecentDocs(Native.SHARD_PATHW, path); } catch (Exception) { }
        }
        public object ProviderCredential(string operation, string provider) => AICredentials.Request(this, operation, provider);
    }
}
