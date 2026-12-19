import AuxCore
import Foundation

/// What `AuxPrompts.pageExtractionScript` returns.
public struct ExtractedPage: Codable, Sendable, Hashable {
    public var title: String
    public var url: String
    public var text: String
    public var selection: String?
    public var description: String?
    /// One line per structured-data item (product price, event date, article byline…), from the page's JSON-LD.
    public var facts: String?
    /// The publication date as the page states it, usually ISO 8601.
    public var published: String?

    public init(
        title: String,
        url: String,
        text: String,
        selection: String? = nil,
        description: String? = nil,
        facts: String? = nil,
        published: String? = nil
    ) {
        self.title = title
        self.url = url
        self.text = text
        self.selection = selection
        self.description = description
        self.facts = facts
        self.published = published
    }

    /// Decodes the JSON string the extraction script evaluates to.
    public init(json: String) throws {
        self = try JSONDecoder().decode(Self.self, from: Data(json.utf8))
    }

    /// A `PageContext` for the prompts, or nil when the URL can't be parsed. Uses the meta description when the page has no readable text.
    public var pageContext: PageContext? {
        guard let pageURL = URL(string: url) else { return nil }
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let selected = selection?.trimmingCharacters(in: .whitespacesAndNewlines)
        return PageContext(
            url: pageURL,
            title: title,
            text: body.isEmpty ? (description ?? "") : body,
            selection: selected?.isEmpty == false ? selected : nil
        )
    }
}

/// One organic result from `AuxPrompts.searchResultExtractionScript`.
public struct SearchResult: Codable, Sendable, Hashable, Identifiable {
    public var title: String
    public var url: URL
    /// The engine's summary line for the result, when it shows one.
    public var snippet: String?
    public var id: URL { url }

    public init(title: String, url: URL, snippet: String? = nil) {
        self.title = title
        self.url = url
        self.snippet = snippet
    }

    /// Decodes the JSON array the search script evaluates to, skipping entries without a usable URL.
    public static func list(json: String) throws -> [SearchResult] {
        struct Raw: Decodable { let title: String?; let url: String?; let snippet: String? }
        return try JSONDecoder().decode([Raw].self, from: Data(json.utf8)).compactMap { raw in
            guard let string = raw.url, let url = URL(string: string), url.scheme == "http" || url.scheme == "https" else { return nil }
            let snippet = raw.snippet?.trimmingCharacters(in: .whitespacesAndNewlines)
            return SearchResult(title: raw.title ?? url.host() ?? string, url: url, snippet: snippet?.isEmpty == false ? snippet : nil)
        }
    }
}

extension AuxPrompts {
    /// JavaScript for `WKWebView.evaluateJavaScript`. Evaluates to a JSON string decodable as `ExtractedPage`.
    /// Reads the main content from a clone of the DOM, so the live page is never changed.
    public static let pageExtractionScript = pageExtractionScript(requestedURL: "location.href")

    public static func pageExtractionScript(for url: URL) -> String {
        let encoded = String(decoding: try! JSONEncoder().encode(url.absoluteString), as: UTF8.self)
        return pageExtractionScript(requestedURL: encoded)
    }

    private static func pageExtractionScript(requestedURL: String) -> String {
        #"""
    (() => {
      // As much of a page as a Mac chat takes in one message; each chat trims it to its own model (ModelBudget).
      const MAX_CHARS = 400000;
      const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
      const meta = (selector) => {
        const element = document.querySelector(selector);
        return element ? clean(element.getAttribute('content')) : '';
      };
      const visibleText = (element) => String(element.innerText || element.textContent || '');
      const readSelection = () => {
        try { return clean(window.getSelection ? String(window.getSelection()) : '').slice(0, MAX_CHARS); } catch (error) { return ''; }
      };
      const heading = document.querySelector('h1');
      const title = clean(document.title) || meta('meta[property="og:title"]') || (heading ? clean(heading.textContent) : '');
      const description = meta('meta[name="description"]') || meta('meta[property="og:description"]') || meta('meta[name="twitter:description"]');
      let facts = '';
      let published = '';
      const result = (text, preview = description) => JSON.stringify({
        title, url: location.href, text, selection: readSelection(), description: preview, facts: facts || null, published: published || null
      });
      const requestedURL = new URL(\#(requestedURL));
      const xPostID = url => /(^|\.)(x|twitter)\.com$/i.test(url.hostname)
        ? /^\/(?:[^/]+\/status|i\/(?:web\/)?status)\/(\d+)/.exec(url.pathname)?.[1] : null;
      const postID = xPostID(requestedURL) || xPostID(new URL(location.href));
      const isXPost = Boolean(postID);

      try {
        let post = null;
        if (isXPost) {
          post = Array.from(document.querySelectorAll('article')).find(article => {
              const anchor = article.querySelector('time')?.closest('a[href]')
                || article.querySelector('a.text-secondary.inline-flex[href*="/status/"]');
              try { return anchor && /\/status\/(\d+)(?:\/|$)/.exec(new URL(anchor.href, location.href).pathname)?.[1] === postID; }
              catch (_) { return false; }
          });
          // Never summarize a sign-in shell, a loading screen or a different post.
          if (!post || !post.querySelector('[data-testid="tweetText"], .whitespace-pre-wrap, [data-testid="tweetPhoto"], img[src*="pbs.twimg.com/media/"], video, [data-testid="card.wrapper"]')) return result('', '');
        }
        const largest = (selector) => {
          let best = null;
          let bestLength = 0;
          for (const element of document.querySelectorAll(selector)) {
            const length = visibleText(element).length;
            if (length > bestLength) { best = element; bestLength = length; }
          }
          return best && bestLength >= 250 ? { element: best, length: bestLength } : null;
        };
        const article = largest('article');
        const main = largest('main, [role="main"]');
        const root = post || (article && (!main || article.length >= main.length * 0.3)
          ? article.element
          : (main ? main.element : (document.body || document.documentElement)));
        const rootLength = visibleText(root).length || 1;

        try {
          const nodes = [];
          const collect = (value, depth) => {
            if (!value || typeof value !== 'object' || depth > 4 || nodes.length >= 80) return;
            if (Array.isArray(value)) { for (const item of value) collect(item, depth); return; }
            nodes.push(value);
            collect(value['@graph'], depth + 1);
            collect(value.mainEntity, depth + 1);
          };
          for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
            try { collect(JSON.parse(script.textContent), 0); } catch (_) {}
          }
          const first = (value) => [].concat(value == null ? [] : value)[0];
          const plain = (value) => {
            if (value == null) return '';
            if (Array.isArray(value)) return value.map(plain).filter(Boolean).join(', ');
            if (typeof value === 'object') return plain(value.name || value['@value'] || value.text || '');
            let text = String(value);
            if (/[<&]/.test(text)) { try { text = new DOMParser().parseFromString(text, 'text/html').body.textContent || text; } catch (_) {} }
            return clean(text);
          };
          const clip = (text, max) => text.length > max ? text.slice(0, max - 1).replace(/\s+\S*$/, '') + '…' : text;
          const schema = (text) => text.replace(/https?:\/\/schema\.org\//gi, '');
          const address = (value) => {
            value = first(value);
            if (!value || typeof value !== 'object') return plain(value);
            return [value.streetAddress, value.addressLocality, value.addressRegion, value.postalCode, value.addressCountry].map(plain).filter(Boolean).join(', ');
          };
          const rating = (value) => {
            value = first(value);
            const score = value && typeof value === 'object' ? plain(value.ratingValue) : '';
            if (!score) return '';
            const count = plain(value.reviewCount || value.ratingCount);
            return 'rated ' + score + '/' + (plain(value.bestRating) || '5') + (count ? ' (' + count + ' reviews)' : '');
          };
          const duration = (value) => {
            const text = plain(value);
            const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/i.exec(text);
            if (!match || !(match[1] || match[2] || match[3])) return text;
            return [match[1] && match[1] + 'd', match[2] && match[2] + 'h', match[3] && match[3] + 'm'].filter(Boolean).join(' ');
          };
          const availability = (value) => {
            const text = schema(plain(value)).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
            return text ? text[0].toUpperCase() + text.slice(1) : '';
          };
          const offer = (value) => {
            value = first(value);
            if (!value || typeof value !== 'object') return [];
            const currency = plain(value.priceCurrency);
            const amount = value.lowPrice != null || value.highPrice != null
              ? [plain(value.lowPrice), plain(value.highPrice)].filter(Boolean).join('–')
              : plain(value.price ?? first(value.priceSpecification)?.price);
            return [amount && amount + (currency ? ' ' + currency : ''), availability(value.availability)];
          };
          const labeled = (label, value) => value ? label + ' ' + value : '';
          const line = (label, parts) => {
            const text = parts.filter(part => typeof part === 'string' && part).join('; ');
            return text ? label + ': ' + text : '';
          };
          const LOCAL = /^(LocalBusiness|Restaurant|FoodEstablishment|CafeOrCoffeeShop|Bakery|BarOrPub|Store|Hotel|LodgingBusiness|MedicalBusiness|AutomotiveBusiness|HealthAndBeautyBusiness|ProfessionalService)$/;
          const ARTICLE = /^(Article|NewsArticle|BlogPosting|Report|TechArticle|ScholarlyArticle|LiveBlogPosting|OpinionNewsArticle|AnalysisNewsArticle)$/;
          const items = [];
          let date = '';
          for (const node of nodes) {
            const types = [].concat(node['@type'] || []).map(type => schema(String(type)));
            const name = clip(plain(node.name), 160);
            if (types.some(type => type === 'Product' || type === 'ProductGroup')) {
              items.push(line('Product', [name, ...offer(node.offers), labeled('brand', plain(node.brand)), rating(node.aggregateRating)]));
            } else if (types.some(type => /Event$/.test(type))) {
              const place = first(node.location);
              const where = place && typeof place === 'object' ? [plain(place.name), address(place.address)].filter(Boolean).join(', ') : plain(place);
              items.push(line('Event', [name, plain(node.startDate), where]));
            } else if (types.includes('Recipe')) {
              items.push(line('Recipe', [name, labeled('total time', duration(node.totalTime)), labeled('yield', plain(first(node.recipeYield))), rating(node.aggregateRating)]));
            } else if (types.some(type => ARTICLE.test(type))) {
              const datePublished = plain(node.datePublished);
              date = date || datePublished;
              items.push(line('Article', [clip(plain(node.headline) || name, 200), labeled('by', clip(plain(node.author), 120)), labeled('published', datePublished), labeled('updated', plain(node.dateModified))]));
            } else if (types.some(type => LOCAL.test(type))) {
              const hours = plain(node.openingHours) || [].concat(node.openingHoursSpecification || [])
                .map(spec => spec && typeof spec === 'object' ? schema(plain(spec.dayOfWeek)) + ' ' + plain(spec.opens) + '–' + plain(spec.closes) : '')
                .filter(Boolean).join(', ');
              items.push(line(types.find(type => LOCAL.test(type)), [name, address(node.address), labeled('tel', plain(node.telephone)), labeled('hours', clip(schema(hours), 200)), labeled('price', plain(node.priceRange))]));
            } else if (types.includes('FAQPage')) {
              for (const question of [].concat(node.mainEntity || []).filter(item => item && typeof item === 'object').slice(0, 5)) {
                const answer = clip(plain(first(question.acceptedAnswer)?.text), 200);
                items.push(line('FAQ', [clip(plain(question.name), 150) + (answer ? ' → ' + answer : '')]));
              }
            }
          }
          const fallbackDate = date ? '' : (meta('meta[property="article:published_time"]') || meta('meta[itemprop="datePublished"]')
            || clean(root.querySelector('time[datetime]')?.getAttribute('datetime')));
          if (fallbackDate) items.push('Published: ' + fallbackDate);
          published = (date || fallbackDate).slice(0, 40);
          const kept = [];
          let length = 0;
          for (const item of items) {
            const text = clip(item, 400);
            if (!text || kept.includes(text)) continue;
            if (length + text.length + 1 > 1200) break;
            kept.push(text);
            length += text.length + 1;
          }
          facts = kept.join('\n');
        } catch (_) {}

        const SKIP = 'nav, footer, aside, script, style, noscript, template, iframe, svg, canvas, video, audio, button, select, input, textarea, dialog, [role="navigation"], [role="contentinfo"], [role="complementary"], [role="search"], [role="dialog"], [hidden]';
        // Some sites wrap the whole page in a <form> or mark it aria-hidden while a modal is open; keep those wrappers.
        const SKIP_UNLESS_MAJORITY = 'form, [aria-hidden="true"]';
        const live = root.querySelectorAll('*');
        const clone = root.cloneNode(true);
        const copies = clone.querySelectorAll('*');
        const checkStyle = live.length <= 15000 && typeof getComputedStyle === 'function';
        const doomed = [];
        for (let i = 0; i < live.length && i < copies.length; i++) {
          const element = live[i];
          let drop = element.matches(SKIP);
          if (!drop && element.matches(SKIP_UNLESS_MAJORITY)) drop = visibleText(element).length < rootLength * 0.5;
          if (!drop && checkStyle) {
            const style = getComputedStyle(element);
            drop = style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse';
          }
          if (drop) doomed.push(copies[i]);
        }
        for (const element of doomed) element.remove();

        const BLOCKS = new Set(['ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'CAPTION', 'DD', 'DETAILS', 'DIV', 'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'SECTION', 'SUMMARY', 'TABLE', 'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL']);
        const lines = [];
        let line = '';
        let prefix = '';
        let total = 0;
        const push = (text) => {
          if (lines.length && lines[lines.length - 1] === text) return;
          lines.push(text);
          total += text.length + 1;
        };
        const flush = () => {
          const text = clean(line);
          line = '';
          if (!text) return;
          push(prefix + text);
          prefix = '';
        };
        const flat = (node) => {
          if (node.nodeType === 3) return node.nodeValue;
          if (node.nodeType !== 1) return '';
          const inner = Array.from(node.childNodes).map(flat).join('');
          return BLOCKS.has(node.tagName) || node.tagName === 'BR' ? ' ' + inner + ' ' : inner;
        };
        const cellsOf = (row) => Array.from(row.cells || []);
        const headerRow = (table, rows) => {
          const head = table.tHead;
          if (head && head.rows.length) return head.rows[head.rows.length - 1];
          const cells = rows.length > 1 ? cellsOf(rows[0]) : [];
          return cells.length && cells.every(cell => cell.tagName === 'TH') ? rows[0] : null;
        };
        // Old sites lay out whole pages with tables; read those like any other container.
        const isLayoutTable = (table, rows, header) => table.getAttribute('role') === 'presentation'
          || Boolean(table.querySelector('table'))
          || (!header && rows.some(row => cellsOf(row).some(cell => String(cell.textContent || '').length > 400)));
        const table = (node) => {
          const rows = Array.from(node.rows || []);
          const header = headerRow(node, rows);
          if (isLayoutTable(node, rows, header)) { for (const child of node.childNodes) walk(child); flush(); return; }
          if (node.caption) { const caption = clean(flat(node.caption)); if (caption) push(caption); }
          const headers = [];
          if (header) for (const cell of cellsOf(header)) {
            const text = clean(flat(cell));
            for (let i = 0; i < Math.max(1, cell.colSpan || 1); i++) headers.push(text);
          }
          const body = rows.filter(row => row !== header && !(node.tHead && node.tHead.contains(row)));
          for (let index = 0; index < body.length && total < MAX_CHARS; index++) {
            const parts = [];
            let column = 0;
            for (const cell of cellsOf(body[index])) {
              const text = clean(flat(cell));
              const label = headers[column];
              column += Math.max(1, cell.colSpan || 1);
              if (text) parts.push(label && label !== text ? label + ': ' + text : text);
            }
            if (!parts.length) continue;
            push(parts.join(' | '));
          }
        };
        const walk = (node) => {
          if (total >= MAX_CHARS) return;
          if (node.nodeType === 3) { line += node.nodeValue; return; }
          if (node.nodeType !== 1) return;
          const tag = node.tagName;
          if (tag === 'BR') { flush(); return; }
          if (post && tag === 'IMG') {
            const alt = clean(node.getAttribute('alt'));
            if (alt && alt !== 'Image') line += ' ' + alt + ' ';
            return;
          }
          if (tag === 'PRE') {
            flush();
            for (const codeLine of String(node.textContent || '').split('\n')) {
              const trimmed = codeLine.replace(/\s+$/, '');
              if (trimmed) push(trimmed);
            }
            return;
          }
          const level = /^H([1-6])$/.exec(tag);
          if (level || tag === 'LI') {
            flush();
            prefix = level ? '#'.repeat(Number(level[1])) + ' ' : '- ';
            for (const child of node.childNodes) walk(child);
            flush();
            prefix = '';
            return;
          }
          if (tag === 'TABLE') { flush(); table(node); return; }
          const block = BLOCKS.has(tag);
          if (block) flush();
          for (const child of node.childNodes) walk(child);
          if (block) flush();
        };
        walk(clone);
        flush();

        let text = lines.join('\n');
        if (!text) text = clean(visibleText(document.body || document.documentElement));
        if (post && post.querySelector('video')) text += '\n[Video attached. Video and audio have not been transcribed.]';
        return result(text.slice(0, MAX_CHARS));
      } catch (error) {
        if (isXPost) return result('', '');
        return result(clean(visibleText(document.body || document.documentElement)).slice(0, MAX_CHARS));
      }
    })()
    """#
    }

    /// JavaScript for `WKWebView.evaluateJavaScript` on a search results page (Google, DuckDuckGo, Bing, or
    /// anything else). Evaluates to a JSON array string decodable with `SearchResult.list(json:)`: up to `limit`
    /// organic results (20 by default), each with the engine's snippet when one can be found.
    public static let searchResultExtractionScript: String = searchResultExtractionScript(limit: 20)

    public static func searchResultExtractionScript(limit: Int) -> String {
        let maxResults = max(1, limit)
        return #"""
    (() => {
      const MAX_RESULTS = \#(maxResults);
      const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
      const bare = (host) => String(host || '').toLowerCase().replace(/^www\./, '');
      const GOOGLE = /(^|\.)google\.[a-z]{2,3}(\.[a-z]{2})?$/;
      const pageHost = bare(location.hostname);
      const isGoogle = GOOGLE.test(pageHost);
      const isDDG = /(^|\.)duckduckgo\.com$/.test(pageHost);
      const isBing = /(^|\.)bing\.com$/.test(pageHost);
      const engineRoot = isDDG ? 'duckduckgo.com' : (isBing ? 'bing.com' : pageHost);

      const decodeBing = (value) => {
        try {
          const base64 = value.slice(2).replace(/-/g, '+').replace(/_/g, '/');
          return atob(base64 + '='.repeat((4 - base64.length % 4) % 4));
        } catch (error) { return null; }
      };
      const unwrap = (href) => {
        let url;
        try { url = new URL(href, location.href); } catch (error) { return null; }
        for (let hop = 0; hop < 3; hop++) {
          const params = url.searchParams;
          let next = null;
          if (GOOGLE.test(bare(url.hostname)) && url.pathname === '/url') next = params.get('q') || params.get('url');
          else if (params.get('uddg')) next = params.get('uddg');
          else if (/(^|\.)bing\.com$/.test(bare(url.hostname)) && url.pathname.startsWith('/ck/') && (params.get('u') || '').startsWith('a1')) next = decodeBing(params.get('u'));
          if (!next) break;
          try { url = new URL(next); } catch (error) { return null; }
        }
        return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
      };
      const isEngine = (url) => {
        const host = bare(url.hostname);
        if (isGoogle && (GOOGLE.test(host) || /(^|\.)(googleusercontent|googleadservices|doubleclick)\.(com|net)$/.test(host))) return true;
        return host === engineRoot || host.endsWith('.' + engineRoot);
      };

      const MAX_SNIPPET = 300;
      const SNIPPETS = isGoogle ? '.VwiC3b, [data-sncf], .IsZvec, [style*="-webkit-line-clamp"]'
        : isDDG ? '.result__snippet, [data-result="snippet"], .E2eLOJr8HctVnDOTM8fs'
        : isBing ? '.b_caption p, .b_lineclamp2, .b_algoSlug' : '';
      const CONTAINERS = isGoogle ? 'div.g, .MjjYud, [data-hveid]'
        : isDDG ? 'article, .result, li[data-layout]'
        : isBing ? 'li.b_algo' : '';
      const clipSnippet = (text) => text.length > MAX_SNIPPET ? text.slice(0, MAX_SNIPPET - 1).replace(/\s+\S*$/, '') + '…' : text;
      const headingCount = (element) => element.querySelectorAll('h2, h3, [role="heading"]').length;
      const snippetFor = (anchor, title) => {
        if (SNIPPETS) {
          for (let container = anchor.closest(CONTAINERS); container; container = container.parentElement && container.parentElement.closest(CONTAINERS)) {
            if (headingCount(container) > 1) break;
            for (const element of container.querySelectorAll(SNIPPETS)) {
              if (element.contains(anchor) || anchor.contains(element)) continue;
              const text = clean(element.innerText || element.textContent);
              if (text.length >= 20 && text !== title) return clipSnippet(text);
            }
          }
        }
        let container = anchor.parentElement;
        for (let depth = 0; container && depth < 5; depth++, container = container.parentElement) {
          if (container === document.body || headingCount(container) > 1) break;
          const text = clean(clean(container.innerText || container.textContent).replace(title, ' '));
          if (text.length >= 40) return clipSnippet(text);
        }
        return '';
      };

      const results = [];
      const seen = new Set();
      const add = (anchor, titleElement, dedupeByHost) => {
        if (!anchor || results.length >= MAX_RESULTS) return;
        if (anchor.closest('#tads, #bottomads, #tvcap, [data-text-ad], .commercial-unit-desktop-top, .b_ad, .b_adTop, .b_adBottom, .result--ad, [data-testid="ad"], .ads-ad')) return;
        const url = unwrap(anchor.getAttribute('href') || '');
        if (!url || isEngine(url)) return;
        const title = clean((titleElement || anchor).textContent).slice(0, 200);
        if (!title) return;
        const key = dedupeByHost ? bare(url.hostname) : url.href.replace(/#.*$/, '');
        if (seen.has(key)) return;
        seen.add(key);
        const snippet = snippetFor(anchor, title);
        results.push(snippet ? { title, url: url.href, snippet } : { title, url: url.href });
      };
      const all = (selector) => {
        try { return Array.from(document.querySelectorAll(selector)); } catch (error) { return []; }
      };

      if (isGoogle) {
        for (const anchor of all('#search a:has(h3), #rso a:has(h3), #rso a:has([role="heading"][aria-level="3"]), #main a:has(h3)')) {
          add(anchor, anchor.querySelector('h3, [role="heading"]'));
        }
        if (!results.length) for (const heading of all('#search h3, #rso h3, #main h3')) add(heading.closest('a'), heading);
      } else if (isDDG) {
        for (const anchor of all('a[data-testid="result-title-a"], a.result__a, a.result-link, .result-link a')) add(anchor);
      } else if (isBing) {
        for (const anchor of all('#b_results > li.b_algo h2 a, #b_results h2 a')) add(anchor);
      }
      if (!results.length) {
        for (const element of all('h3 a, h2 a, a h3, a h2')) {
          const isAnchor = element.tagName === 'A';
          add(isAnchor ? element : element.closest('a'), isAnchor ? null : element, true);
        }
      }
      return JSON.stringify(results);
    })()
    """#
    }
}
