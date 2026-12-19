import WebKit

/// Tracks what a page is still doing (fetches, XHRs and DOM changes) so the agent can wait for
/// an action's effects instead of a fixed delay. It runs in the page's own world because that's
/// where the page's `fetch` lives; the page could see or fake it, which only affects timing.
enum PageActivity {
    static let source = #"""
    if (!window.__auxActivity) window.__auxActivity = (() => {
      const started = new Map();
      let next = 0, last = performance.now();
      const mark = () => { last = performance.now(); };
      const begin = () => { const id = ++next; started.set(id, performance.now()); mark(); return id; };
      const end = id => { started.delete(id); mark(); };
      const nativeFetch = window.fetch;
      if (nativeFetch) {
        window.fetch = function (...args) {
          const id = begin();
          try {
            const result = nativeFetch.apply(this, args);
            result.then(() => end(id), () => end(id));
            return result;
          } catch (error) { end(id); throw error; }
        };
      }
      const send = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.send = function (...args) {
        const id = begin();
        this.addEventListener('loadend', () => end(id), { once: true });
        try { return send.apply(this, args); } catch (error) { end(id); throw error; }
      };
      const watch = () => new MutationObserver(mark).observe(document, { subtree: true, childList: true, characterData: true });
      if (document) watch();
      // Long polls and streams never finish; only recent requests count as the page still working.
      const pending = now => { let n = 0; for (const t of started.values()) if (now - t < 4000) n++; return n; };
      return {
        idle(quiet, timeout, afterAction) {
          const start = performance.now();
          return new Promise(resolve => {
            const check = () => {
              const now = performance.now();
              const lastChange = afterAction ? Math.max(last, start) : last;
              const busy = document.readyState === 'loading' || pending(now) > 0 || now - lastChange < quiet;
              if (!busy) return resolve(true);
              if (now - start >= timeout) return resolve(false);
              setTimeout(check, 25);
            };
            setTimeout(check, Math.min(quiet, 40));
          });
        },
      };
    })();
    """#

    @MainActor static func install(in controller: WKUserContentController) {
        guard !controller.userScripts.contains(where: { $0.source == source }) else { return }
        controller.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .page))
    }

    /// Waits until the page has had no requests in flight and no DOM changes for `quiet` ms.
    /// True when it went quiet, false at the timeout, nil when the page has no tracker or
    /// went away mid-wait (a navigation).
    @MainActor static func idle(in webView: WKWebView, quiet: Int, timeout: Int, afterAction: Bool = false) async -> Bool? {
        let body = "if (!window.__auxActivity) return null; return await window.__auxActivity.idle(quiet, timeout, afterAction);"
        // A frozen page never answers, so stop waiting a little after the script's own timeout.
        return try? await webView.evaluate(body, arguments: ["quiet": quiet, "timeout": timeout, "afterAction": afterAction],
                                          contentWorld: .page, timeout: .milliseconds(timeout + 1_000)) { ($0 as? NSNumber)?.boolValue }
    }
}
