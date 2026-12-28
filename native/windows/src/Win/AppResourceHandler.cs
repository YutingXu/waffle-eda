// Thin WebView2 adapter over AppResources: intercepts https://app.waffle.example/* for both
// document and worker contexts so bundled app files are served with cross-origin isolation headers.
using System;
using System.IO;
using Microsoft.Web.WebView2.Core;

namespace Waffle.Windows
{
    static class AppResourceHandler
    {
        internal static void Attach(CoreWebView2 core, CoreWebView2Environment environment, string appRoot, IHostFs fs)
        {
            if (core == null || environment == null) return;
            try
            {
                core.AddWebResourceRequestedFilter(
                    AppResources.FilterUri,
                    CoreWebView2WebResourceContext.All,
                    CoreWebView2WebResourceRequestSourceKinds.All);
            }
            catch (Exception)
            {
                // Older WebView2 runtimes lack the RequestSourceKinds overload.
                core.AddWebResourceRequestedFilter(AppResources.FilterUri, CoreWebView2WebResourceContext.All);
            }

            core.WebResourceRequested += (sender, args) =>
            {
                var result = AppResources.Serve(appRoot, args.Request.Method, args.Request.Uri, fs);
                if (result == null) return;
                args.Response = environment.CreateWebResourceResponse(
                    new MemoryStream(result.Body, writable: false),
                    result.StatusCode,
                    result.ReasonPhrase,
                    result.Headers);
            };
        }
    }
}
