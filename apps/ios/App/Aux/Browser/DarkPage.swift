import WebKit

/// Dark pages for every site. Sites with a dark theme of their own get it through
/// `prefers-color-scheme`; light-only pages are inverted, with photos and video turned back.
enum DarkPage {
    static let attribute = "data-aux-dark"

    /// Runs at document start and watches the page, inverting it only while it's light.
    static let script = """
    (() => {
      if (window.__auxDark) { window.__auxDark.check(); return; }
      const ATTR = '\(attribute)';
      const css = `
        html[${ATTR}] { filter: invert(0.92) hue-rotate(180deg) !important; }
        :where(html[${ATTR}]) { background-color: #fff; }
        html[${ATTR}] :is(img:not([src*=".svg"]), video, canvas, embed, object, [style*="background-image"],
          iframe[src*="youtube"], iframe[src*="vimeo"], aux-agent-overlay) { filter: invert(1) hue-rotate(180deg) !important; }
        html[${ATTR}] :is([style*="background-image"], aux-agent-overlay) :is(img:not([src*=".svg"]), video, canvas, embed, object,
          [style*="background-image"], iframe[src*="youtube"], iframe[src*="vimeo"], aux-agent-overlay) { filter: none !important; }
      `;
      const probe = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(1, 1) : document.createElement('canvas');
      probe.width = 1;
      probe.height = 1;
      const probeCtx = probe.getContext('2d', { willReadFrequently: true });
      const parse = c => {
        if (!c || c === 'transparent' || !probeCtx) return [0, 0, 0, 0];
        probeCtx.clearRect(0, 0, 1, 1);
        probeCtx.fillStyle = 'rgba(0, 0, 0, 0)';
        probeCtx.fillStyle = c;
        probeCtx.fillRect(0, 0, 1, 1);
        const d = probeCtx.getImageData(0, 0, 1, 1).data;
        return [d[0], d[1], d[2], d[3] / 255];
      };
      const clear = n => n.length < 4 || n[3] < 0.1;
      const isLight = () => {
        const root = document.documentElement;
        const had = root.hasAttribute(ATTR);
        if (had) root.removeAttribute(ATTR);
        try {
          for (const el of [document.body, root]) {
            if (!el) continue;
            const n = parse(getComputedStyle(el).backgroundColor);
            if (!clear(n)) return (0.2126 * n[0] + 0.7152 * n[1] + 0.0722 * n[2]) / 255 > 0.5;
          }
          // A transparent page shows the canvas, which is dark only when the page opts into dark.
          return !/dark/.test(getComputedStyle(root).colorScheme || '');
        } finally {
          if (had) root.setAttribute(ATTR, '');
        }
      };
      const style = document.createElement('style');
      style.id = 'aux-dark-page';
      style.textContent = css;
      let stopped = false;
      const check = () => {
        if (stopped) return;
        const root = document.documentElement;
        if (!root || !document.body) return;
        if (!style.isConnected) (document.head || root).appendChild(style);
        root.toggleAttribute(ATTR, isLight());
      };
      const stop = () => {
        stopped = true;
        document.documentElement?.removeAttribute(ATTR);
        style.remove();
      };
      window.__auxDark = { check, stop };
      if (document.body) check();
      else new MutationObserver((_, o) => { if (document.body) { o.disconnect(); check(); } })
        .observe(document.documentElement, { childList: true });
      document.addEventListener('DOMContentLoaded', check);
      addEventListener('load', () => { check(); setTimeout(check, 1200); });
    })();
    """

    static let stopScript = "window.__auxDark?.stop(); delete window.__auxDark;"

    @MainActor static let userScript = WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true)

    /// The color a light page shows once inverted, matching the filter above, so the chrome
    /// can sample a page's own colors and still know what's on screen.
    static let colorFilterScript = """
    const auxShown = (css) => {
      const context = new OffscreenCanvas(1, 1).getContext('2d');
      context.fillStyle = css;
      context.fillRect(0, 0, 1, 1);
      const rgba = Array.from(context.getImageData(0, 0, 1, 1).data, byte => byte / 255);
      if (!document.documentElement.hasAttribute('\(attribute)')) return rgba;
      const [r, g, b] = rgba.map(v => 0.92 - 0.84 * v);
      const c = v => Math.min(Math.max(v, 0), 1);
      return [c(-0.574 * r + 1.43 * g + 0.144 * b), c(0.426 * r + 0.43 * g + 0.144 * b),
              c(0.426 * r + 1.43 * g - 0.856 * b), rgba[3]];
    };
    """
}
