import AuxCore
import Foundation

/// The readable part of a page: its article text, headings, lists, quotes and images,
/// with every attribute but links, image sources and alt text stripped.
struct ReaderArticle: Decodable, Equatable {
    var title: String
    var byline: String
    var site: String
    var html: String
    var length: Int

    /// Minutes at an unhurried 230 words a minute, from about six characters a word.
    var minutes: Int { max(1, Int((Double(length) / 6 / 230).rounded())) }
}

enum ReaderTheme: String, Codable, CaseIterable, Identifiable {
    /// The Space's own shade.
    case space
    case light
    case sepia
    case dark

    var id: String { rawValue }
    var title: String { rawValue.capitalized }
}

enum ReaderMode {
    /// Cheap check run after each load: enough article paragraphs to be worth a reader.
    /// Text in footers, navigation and legal fine print doesn't count, so product and
    /// landing pages with long disclaimers don't qualify.
    static let probeScript = """
    (() => {
      const junk = /(^|[\\s_-])(footer|footnotes?|legal|disclaimer|disclosure|sidebar|nav|navigation|menu|promo|related|comments?|cookie|banner|subscribe|newsletter|modal)([\\s_-]|$)/i;
      const skip = el => {
        for (let e = el; e && e !== document.body; e = e.parentElement) {
          if (/^(FOOTER|NAV|ASIDE|FORM|DIALOG)$/.test(e.tagName)) return true;
          if (junk.test(`${typeof e.className === 'string' ? e.className : ''} ${e.id}`)) return true;
        }
        return false;
      };
      // An article keeps its paragraphs together; product pages scatter short blurbs
      // across many sections. So count text per container, not across the page.
      const sums = new Map();
      for (const p of document.querySelectorAll('p')) {
        const l = (p.textContent || '').trim().length;
        if (l < 80 || skip(p)) continue;
        for (const el of [p.parentElement, p.parentElement && p.parentElement.parentElement]) {
          if (!el) continue;
          const s = sums.get(el) || { n: 0, count: 0 };
          s.n += l;
          s.count++;
          if (s.n > 1400 && s.count >= 4) return true;
          sums.set(el, s);
        }
      }
      return false;
    })()
    """

    static let extractionScript = """
    (() => {
      const abs = u => { try { return new URL(u, location.href).href } catch { return '' } };
      const text = el => (el && el.textContent || '').trim();
      const meta = n => (document.querySelector(`meta[property="${n}"],meta[name="${n}"]`) || {}).content || '';
      const junk = /(^|[\\s_-])(comment|comments|footer|footnotes?|sidebar|sponsor|promo|related|share|sharing|social|newsletter|subscribe|advert|ads?|banner|cookie|nav|navigation|menu|breadcrumbs?|popup|modal|recirc|outbrain|taboola)([\\s_-]|$)/i;

      let root = document.querySelector('[itemprop="articleBody"]');
      if (!root) root = [...document.querySelectorAll('article')].sort((a, b) => text(b).length - text(a).length)[0];
      if (!root || text(root).length < 500) {
        const scores = new Map();
        for (const p of document.querySelectorAll('p')) {
          const t = text(p);
          if (t.length < 40) continue;
          const score = 1 + Math.min(t.length / 100, 3) + (t.split(',').length - 1) * 0.5;
          let el = p.parentElement;
          for (let depth = 0; el && depth < 3; depth++, el = el.parentElement) {
            scores.set(el, (scores.get(el) || 0) + score / (depth + 1));
          }
        }
        let best = null, top = 0;
        for (const [el, s] of scores) {
          const adjusted = junk.test(`${el.className} ${el.id}`) ? s * 0.3 : s;
          if (adjusted > top) { top = adjusted; best = el; }
        }
        if (best) root = best;
      }
      root = root || document.querySelector('main') || document.body;

      const keep = new Set(['P','H1','H2','H3','H4','H5','H6','UL','OL','LI','BLOCKQUOTE','PRE','CODE','EM','STRONG','B','I','A','FIGURE','FIGCAPTION','BR','HR','TABLE','THEAD','TBODY','TR','TD','TH','SUB','SUP','DL','DT','DD','MARK','SMALL']);
      const drop = new Set(['SCRIPT','STYLE','NOSCRIPT','IFRAME','FORM','BUTTON','INPUT','SELECT','TEXTAREA','NAV','ASIDE','FOOTER','SVG','CANVAS','VIDEO','AUDIO','OBJECT','EMBED','TEMPLATE','DIALOG']);
      const out = document.createElement('div');
      const walk = (node, parent) => {
        for (const child of node.childNodes) {
          if (child.nodeType === 3) { parent.appendChild(document.createTextNode(child.textContent)); continue; }
          if (child.nodeType !== 1 || drop.has(child.tagName)) continue;
          const name = typeof child.className === 'string' ? child.className : '';
          if (junk.test(`${name} ${child.id}`) && text(child).length < 800) continue;
          const style = getComputedStyle(child);
          if (style.display === 'none' || style.visibility === 'hidden') continue;
          if (child.tagName === 'IMG') {
            const src = child.currentSrc || child.src || child.dataset.src || '';
            if (!src || (child.naturalWidth && child.naturalWidth < 80)) continue;
            const img = document.createElement('img');
            img.setAttribute('src', abs(src));
            if (child.alt) img.setAttribute('alt', child.alt);
            parent.appendChild(img);
            continue;
          }
          if (!keep.has(child.tagName)) {
            const before = parent.childElementCount;
            walk(child, parent);
            if (child.id && parent.childElementCount > before) {
              const firstAdded = parent.children[before];
              if (firstAdded && !firstAdded.id) firstAdded.setAttribute('id', child.id);
            }
            continue;
          }
          const el = document.createElement(child.tagName);
          if (child.id) el.setAttribute('id', child.id);
          if (child.tagName === 'A') {
            const rawHref = (child.getAttribute('href') || '').trim();
            if (rawHref.startsWith('#') && rawHref.length > 1) {
              el.setAttribute('href', rawHref);
            } else {
              const href = abs(rawHref);
              if (/^https?:/.test(href)) {
                try {
                  const target = new URL(href);
                  const current = new URL(location.href);
                  if (target.hash && target.origin === current.origin && target.pathname === current.pathname && target.search === current.search) {
                    el.setAttribute('href', target.hash);
                  } else {
                    el.setAttribute('href', href);
                  }
                } catch {
                  el.setAttribute('href', href);
                }
              }
            }
          }
          parent.appendChild(el);
          walk(child, el);
        }
      };
      walk(root, out);
      for (const el of [...out.querySelectorAll('p, li, h2, h3, h4, figure, blockquote')]) {
        if (!text(el) && !el.querySelector('img')) el.remove();
      }
      // A caption whose video or embed was dropped describes nothing.
      for (const el of [...out.querySelectorAll('figure')]) {
        if (!el.querySelector('img, table, pre')) el.remove();
      }
      const heading = text(document.querySelector('h1'));
      let title = (meta('og:title') || heading || document.title).trim();
      // "Espresso - Wikipedia": the page's own heading without the site's suffix.
      if (heading && title !== heading && title.startsWith(heading)) title = heading;
      const first = out.querySelector('h1');
      if (first && text(first) === title) first.remove();
      const author = meta('author') || text(document.querySelector('[rel="author"], [itemprop="author"], .byline, .author'));
      return JSON.stringify({
        title,
        byline: author.slice(0, 120),
        site: meta('og:site_name') || location.hostname.replace(/^www\\./, ''),
        html: out.innerHTML,
        length: text(out).length,
      });
    })()
    """

    struct Colors: Equatable {
        var background: RGBColor
        var ink: RGBColor
        var accent: RGBColor
    }

    static func colors(for theme: ReaderTheme, palette: AuxPalette) -> Colors {
        switch theme {
        case .space: Colors(background: palette.base, ink: palette.isDark ? "#FAFAFA" : "#171717", accent: palette.accent)
        case .light: Colors(background: "#FFFFFF", ink: "#1D1D1F", accent: "#0066CC")
        case .sepia: Colors(background: "#F8F1E3", ink: "#4B3B2A", accent: "#9A5B13")
        case .dark: Colors(background: "#121212", ink: "#E6E6E6", accent: "#5AC8FA")
        }
    }

    /// A self-contained page for the article. Its CSP allows no scripts and loads nothing but images.
    /// `textScale` carries the reader's Dynamic Type size, so the article's words grow with the app's.
    static func page(for article: ReaderArticle, colors: Colors, serif: Bool, textScale: Double = 1) -> String {
        let details = [article.byline, "\(article.minutes) min read"].filter { !$0.isEmpty }.joined(separator: " · ")
        return """
        <!doctype html>
        <html><head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: http: data:; style-src 'unsafe-inline'">
        <style id="aux-reader-style">
        \(stylesheet(colors: colors, serif: serif, textScale: textScale))
        </style>
        </head><body><main>
        <header>
        <p class="site">\(escape(article.site))</p>
        <h1>\(escape(article.title))</h1>
        <p class="details">\(escape(details))</p>
        </header>
        <article>\(article.html)</article>
        </main></body></html>
        """
    }

    static func stylesheet(colors: Colors, serif: Bool, textScale: Double = 1) -> String {
        let px = { (size: Double) in "\((size * textScale * 10).rounded() / 10)px" }
        let font = serif ? "ui-serif, 'New York', Georgia, serif" : "-apple-system, system-ui, sans-serif"
        let ui = "-apple-system, system-ui, sans-serif"
        return """
        :root { color-scheme: \(colors.background.luminance < 0.2 ? "dark" : "light"); }
        html { -webkit-text-size-adjust: 100%; }
        body { margin: 0; background: \(css(colors.background)); color: \(css(colors.ink, alpha: 0.9)); font: \(px(19))/1.65 \(font); -webkit-font-smoothing: antialiased; }
        ::selection { background: \(css(colors.accent, alpha: 0.28)); }
        main { max-width: 660px; margin: 0 auto; padding: 24px 22px 140px; overflow-wrap: break-word; }
        header { margin-bottom: 34px; padding-bottom: 26px; border-bottom: 1px solid \(css(colors.ink, alpha: 0.1)); }
        .site { display: inline-block; font: 600 \(px(12))/1 \(ui); text-transform: uppercase; letter-spacing: .08em; color: \(css(colors.accent)); background: \(css(colors.accent, alpha: 0.12)); padding: 7px 11px; border-radius: 999px; margin: 0 0 18px; }
        h1 { font: 700 1.9em/1.14 \(font); color: \(css(colors.ink)); margin: 0 0 14px; letter-spacing: -.018em; text-wrap: balance; }
        .details { font: \(px(15))/1.4 \(ui); color: \(css(colors.ink, alpha: 0.55)); margin: 0; }
        p, li { text-wrap: pretty; hyphens: auto; -webkit-hyphens: auto; }
        article > p:first-of-type { font-size: 1.1em; line-height: 1.6; color: \(css(colors.ink)); }
        h2, h3, h4 { font-family: \(font); color: \(css(colors.ink)); line-height: 1.25; margin: 1.8em 0 .55em; letter-spacing: -.01em; text-wrap: balance; }
        h2 { font-size: 1.35em; }
        h3 { font-size: 1.15em; }
        h4 { font-size: 1em; }
        p, ul, ol, blockquote, pre, figure, table, dl { margin: 0 0 1.15em; }
        ul, ol { padding-left: 1.3em; }
        li { margin: .3em 0; }
        li::marker { color: \(css(colors.accent)); }
        strong, b { color: \(css(colors.ink)); }
        a { color: \(css(colors.accent)); text-decoration: underline; text-decoration-color: \(css(colors.accent, alpha: 0.28)); text-decoration-thickness: 1px; text-underline-offset: 3px; }
        sup a, a:has(img) { text-decoration: none; }
        img { display: block; max-width: 100%; height: auto; margin: 1.6em auto; border-radius: 14px; }
        figure { margin-left: 0; margin-right: 0; }
        figure img { margin-bottom: .7em; }
        figcaption { font: \(px(14))/1.45 \(ui); color: \(css(colors.ink, alpha: 0.55)); text-align: center; }
        blockquote { margin-left: 0; padding: .2em 0 .2em 1.1em; border-left: 3px solid \(css(colors.accent, alpha: 0.7)); font-style: italic; color: \(css(colors.ink, alpha: 0.8)); }
        pre, code { font: .82em/1.55 ui-monospace, Menlo, monospace; background: \(css(colors.ink, alpha: 0.06)); border-radius: 8px; }
        code { padding: .12em .35em; }
        pre { padding: 14px 16px; overflow-x: auto; }
        pre code { background: none; padding: 0; }
        table { border-collapse: collapse; display: block; overflow-x: auto; font: \(px(15))/1.45 \(ui); }
        td, th { border-bottom: 1px solid \(css(colors.ink, alpha: 0.12)); padding: 8px 12px; text-align: left; }
        th { color: \(css(colors.ink)); }
        hr { border: 0; height: 1px; background: \(css(colors.ink, alpha: 0.12)); margin: 2.4em 0; }
        sup { line-height: 0; }
        @media (min-width: 700px) {
          body { font-size: \(px(21)); }
          main { padding: 56px 40px 160px; }
          h1 { font-size: 2.15em; }
        }
        """
    }

    /// Updates Reader styling in-place inside `.defaultClient` without reloading HTML or resetting scroll.
    static func updateStyleScript(colors: Colors, serif: Bool, textScale: Double = 1) -> String {
        let css = stylesheet(colors: colors, serif: serif, textScale: textScale)
        let encoded = (try? JSONEncoder().encode(css)).map { String(decoding: $0, as: UTF8.self) } ?? "\"\""
        return """
        (() => {
          const el = document.getElementById('aux-reader-style');
          if (el) el.textContent = \(encoded);
        })()
        """
    }
    static func escape(_ text: String) -> String {
        text.replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
    }

    private static func css(_ color: RGBColor, alpha: Double = 1) -> String {
        "rgba(\(Int(color.red * 255)), \(Int(color.green * 255)), \(Int(color.blue * 255)), \(alpha))"
    }
}
