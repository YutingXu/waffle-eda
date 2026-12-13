// Installing an update on Windows: processes for the worker (src/Core/SelfUpdate.cs), and the
// windows' side of Help › Check for Updates… › Install Update (one question, Save All, then quit).
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace Waffle.Windows
{
    sealed class WinUpdateSystem : IUpdateSystem
    {
        public int CurrentProcess => Process.GetCurrentProcess().Id;

        public string Stamp(int pid)
        {
            try { using (var p = Process.GetProcessById(pid)) return p.HasExited ? null : p.StartTime.ToUniversalTime().Ticks.ToString(); }
            catch (Exception e) when (e is ArgumentException || e is InvalidOperationException || e is Win32Exception) { return null; }
        }

        public bool WaitForExit(int pid, string stamp, TimeSpan timeout)
        {
            try
            {
                using (var p = Process.GetProcessById(pid))
                    return Stamp(pid) != stamp || p.WaitForExit((int)timeout.TotalMilliseconds);
            }
            catch (Exception e) when (e is ArgumentException || e is InvalidOperationException || e is Win32Exception) { return true; }
        }

        // CommandLineToArgvW quoting: backslashes double before a quote, and every argument is quoted.
        static string Quote(string arg)
        {
            var b = new StringBuilder("\"");
            int slashes = 0;
            foreach (var c in arg)
            {
                if (c == '\\') { slashes++; continue; }
                b.Append('\\', c == '"' ? slashes * 2 + 1 : slashes);
                slashes = 0;
                b.Append(c);
            }
            return b.Append('\\', slashes * 2).Append('"').ToString();
        }

        public int Launch(string program, IList<string> arguments)
        {
            var info = new ProcessStartInfo(program, string.Join(" ", arguments.Select(Quote)))
            { UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(program) };
            using (var p = Process.Start(info)) return p.Id;
        }

        public void Kill(int pid)
        {
            try { using (var p = Process.GetProcessById(pid)) { p.Kill(); p.WaitForExit(10000); } }
            catch (Exception e) when (e is ArgumentException || e is InvalidOperationException || e is Win32Exception) { }
        }

        public int Instances(string folder, int except)
        {
            var prefix = Path.GetFullPath(folder).TrimEnd('\\') + "\\";
            int count = 0;
            foreach (var p in Process.GetProcessesByName("Waffle"))
                using (p)
                {
                    try
                    {
                        if (p.Id != except && p.MainModule.FileName.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) count++;
                    }
                    catch (Exception e) when (e is InvalidOperationException || e is Win32Exception) { }
                }
            return count;
        }

        public void Sleep(TimeSpan time) => Thread.Sleep(time);

        public void Report(string message) => MessageBox.Show(message, "Waffle", MessageBoxButtons.OK, MessageBoxIcon.Warning);

        // A protected DACL: the folder does not inherit its parent's (a volume root lets every user write).
        public void CreatePrivateFolder(string path)
        {
            if (Directory.Exists(path)) throw new IOException("The update folder already exists.");
            var security = new DirectorySecurity();
            security.SetAccessRuleProtection(true, false);
            const InheritanceFlags inherit = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
            foreach (var sid in new[] { WindowsIdentity.GetCurrent().User, new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                                        new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null) })
                security.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl, inherit, PropagationFlags.None, AccessControlType.Allow));
            security.SetOwner(WindowsIdentity.GetCurrent().User);
            Directory.CreateDirectory(path, security);
        }

        public void Move(string from, string to) => Directory.Move(from, to);

        // SetNamedSecurityInfo applies the folder's DACL and passes its inheritable rules down to every file in it.
        public void CopyAccess(string from, string to, bool inherit)
        {
            var model = Directory.GetAccessControl(from, AccessControlSections.Access);
            if (inherit && model.AreAccessRulesProtected) return;   // the copy before the swap is already exact
            var copy = new DirectorySecurity();
            copy.SetSecurityDescriptorBinaryForm(model.GetSecurityDescriptorBinaryForm(), AccessControlSections.Access);
            // Before the swap: every rule `from` has, inherited ones too, as the folder's own.
            if (!inherit) copy.SetAccessRuleProtection(true, true);
            Directory.SetAccessControl(to, copy);
        }

        public bool OwnedByCurrentUser(string path)
        {
            try { return Directory.GetAccessControl(path, AccessControlSections.Owner).GetOwner(typeof(SecurityIdentifier)) == WindowsIdentity.GetCurrent().User; }
            catch (Exception e) when (e is IOException || e is UnauthorizedAccessException || e is IdentityNotMappedException) { return false; }
        }

        /// An MSIX install updates through its package, never in place.
        public static bool Packaged()
        {
            try
            {
                int length = 0;
                return Native.GetCurrentPackageFullName(ref length, null) != Native.APPMODEL_ERROR_NO_PACKAGE;
            }
            catch (EntryPointNotFoundException) { return false; }
        }
    }

    /// One per window: the question is asked over the window whose page asked to install.
    sealed class WinUpdateUi : IUpdateUi
    {
        readonly Form owner;
        readonly Func<IList<MainWindow>> windows;
        public WinUpdateUi(Form owner, string install, Func<IList<MainWindow>> windows) { this.owner = owner; InstallFolder = install; this.windows = windows; }

        public string InstallFolder { get; }
        public bool Packaged => WinUpdateSystem.Packaged();
        public IUpdateSystem System { get; } = new WinUpdateSystem();

        public void ConfirmRestart(string version, Action<bool> done)
        {
            bool unsaved = windows().Any(w => w.HasUnsavedChanges);
            done(Dialogs.Ask(owner, "Restart Waffle to install Waffle " + version + "?",
                (unsaved ? "Waffle saves your open documents first. " : "") +
                "If the new version doesn't start, Waffle puts this version back.",
                unsaved ? "Save All and Restart" : "Restart", "Cancel", acceptIsDefault: false));
        }

        public void SaveAll(Action<bool> done)
        {
            var queue = new Queue<MainWindow>(windows());
            void Next(bool saved)
            {
                if (!saved) { done(false); return; }
                if (queue.Count == 0) { done(windows().All(w => !w.HasUnsavedChanges)); return; }
                var window = queue.Dequeue();
                if (window.IsDisposed) { Next(true); return; }
                window.SaveForUpdate(ok => owner.BeginInvoke((Action)(() => Next(ok))));
            }
            Next(true);
        }

        public bool Quit()
        {
            var quitting = new CancelEventArgs();
            Application.Exit(quitting);
            return !quitting.Cancel;
        }
    }
}
