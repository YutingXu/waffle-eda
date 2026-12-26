// What one window offers when its page's process has ended, as on macOS and Linux: once, a fresh page
// that reopens the project and offers this window's autosaved work. A page that ends again after that
// only closes its window, so a design that ends the page cannot loop.
using System.Collections.Generic;
using System.Text.RegularExpressions;

namespace Waffle.Windows
{
    public sealed class EditorRestart
    {
        // Each page numbers its requests in a range of its own; a request id is a positive Int32.
        const int RequestPage = 1 << 24, Pages = 128;
        public const string HungMessage = "The editor is not responding.";
        public const string HungDetail = "It may be busy with a long task. Wait for it, or restart the editor: Waffle then offers your autosaved work, " +
            "and nothing is written to your files without asking.";
        int count;
        string session;

        /// The page's recovery session: what a restarted page of this window offers.
        public void Remember(string value)
        {
            if (value != null && Regex.IsMatch(value, @"\A[0-9a-z]{1,32}\z")) session = value;
        }

        public bool Offered => count == 0;
        public string Message => Offered ? "The editor closed unexpectedly." : "The editor closed unexpectedly again.";
        public string Detail => Offered ? "Restart the editor to review your autosaved work."
            : "Open Waffle again and choose File › Recover to see autosaved work. " +
              "Help › Troubleshooting › Crash diagnostics… shows the failure history.";

        /// The script that tells the next page it is a restart. Its requests are numbered apart, so an
        /// answer still on its way to the lost page is never taken for one of its own.
        public string Begin()
        {
            count++;
            var context = new Dictionary<string, object>();
            if (session != null) context["session"] = session;
            session = null;
            return "window.__waffleRendererRestart=" + Json.Write(context) + ";window.__waffleBridgeRequestBase=" + count % Pages * RequestPage + ";";
        }
    }
}
