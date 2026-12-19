import AuxAI
import AuxCore
import PDFKit
import Security
import UIKit
import WebKit

/// Loads pages off screen to read search results and page text the way a person would see them.
///
/// Reads are raced two ways: the page rendered in a pooled web view that skips images, media and
/// fonts, and the page's HTML fetched directly and parsed without running its scripts. Whichever
/// gives readable text first wins. Results are shared through `ReadCache`, so a page prefetched
/// after a search comes back at once when the agent reads it.
@MainActor
final class HeadlessReader: NSObject, WKNavigationDelegate {
    private let siteSettings: (String) -> SiteSettings
    private var loads: [ObjectIdentifier: LoadState] = [:]

    private final class LoadState {
        var committed = false
        var finished = false
        var failed = false
        let runsScripts: Bool
        init(runsScripts: Bool) { self.runsScripts = runsScripts }
    }

    init(siteSettings: @escaping (String) -> SiteSettings = { _ in SiteSettings() }) {
        self.siteSettings = siteSettings
        super.init()
    }

    /// iOS suspends WebKit's page processes while Aux is in the background, so off-screen
    /// reads fall back to plain HTTP there. Inactive isn't background: under a system alert,
    /// Control Center or a call banner the pages still run, and a script-built page needs them.
    private static var inBackground: Bool { UIApplication.shared.applicationState == .background }

    // MARK: Search

    /// Optional Brave Search API key in Keychain; when set, search uses Brave's API directly (works in background too).
    static func braveKey() -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "\(AuxIdentity.namespace).search",
            kSecAttrAccount as String: "brave",
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data,
              let key = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !key.isEmpty
        else { return nil }
        return key
    }

    static func setBraveKey(_ key: String?) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "\(AuxIdentity.namespace).search",
            kSecAttrAccount as String: "brave",
            kSecAttrSynchronizable as String: false,
        ]
        guard let cleaned = key?.trimmingCharacters(in: .whitespacesAndNewlines), !cleaned.isEmpty else {
            SecItemDelete(query as CFDictionary)
            return
        }
        let attributes: [String: Any] = [
            kSecValueData as String: Data(cleaned.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
        ]
        if SecItemUpdate(query as CFDictionary, attributes as CFDictionary) == errSecItemNotFound {
            SecItemAdd(query.merging(attributes) { $1 } as CFDictionary, nil)
        }
    }

    static func braveResults(for query: String, key: String, limit: Int) async -> [SearchResult] {
        var components = URLComponents(string: "https://api.search.brave.com/res/v1/web/search")!
        components.queryItems = [URLQueryItem(name: "q", value: query), URLQueryItem(name: "count", value: "\(min(max(limit, 1), 20))")]
        guard let url = components.url else { return [] }
        var request = URLRequest(url: url, timeoutInterval: 15)
        request.setValue(key, forHTTPHeaderField: "X-Subscription-Token")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let web = json["web"] as? [String: Any],
              let rows = web["results"] as? [[String: Any]]
        else { return [] }
        return rows.compactMap { row in
            guard let rawURL = row["url"] as? String, let target = URL(string: rawURL) else { return nil }
            let title = (row["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? OmniboxInput.displayHost(target)
            let desc = (row["description"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            return SearchResult(title: title, url: target, snippet: desc?.isEmpty == false ? String(desc!.prefix(600)) : nil)
        }
    }

    /// Up to `limit` results (the first pages of two engines give about 20). Uses Brave Search API when a key is saved;
    /// otherwise the user's engine leads and DuckDuckGo's HTML results fill in when it's slow or shows a bot check.
    func searchResults(for query: String, engine: SearchEngine, limit: Int = 8) async -> [SearchResult] {
        let count = max(1, limit)
        if let braveKey = Self.braveKey() {
            let results = await Self.braveResults(for: query, key: braveKey, limit: count)
            if !results.isEmpty { return Array(results.prefix(count)) }
        }
        if Self.inBackground { return Array(await Self.fetchedResults(for: query).prefix(count)) }
        let quick = Task { await Self.fetchedResults(for: query) }
        guard engine == .google || engine == .bing else {
            let results = await quick.value
            let chosen = results.isEmpty ? await renderedResults(at: Self.duckDuckGoURL(for: query), limit: count) : results
            return Array(chosen.prefix(count))
        }
        let primary = Task { await self.renderedResults(at: engine.searchURL(for: query), limit: count) }
        let backup = await quick.value
        let main = await Self.value(of: primary, within: backup.isEmpty ? .seconds(10) : .seconds(5)) ?? []
        if main.isEmpty { primary.cancel() }
        return Self.merged(main, backup, limit: count)
    }

    /// The engine's first six, then other engines' results it missed, then the rest of its own.
    static func merged(_ main: [SearchResult], _ extra: [SearchResult], limit: Int = 8) -> [SearchResult] {
        var seen = Set<String>()
        var result: [SearchResult] = []
        func add(_ item: SearchResult) {
            guard result.count < limit, seen.insert(key(item.url)).inserted else { return }
            result.append(item)
        }
        main.prefix(6).forEach(add)
        extra.forEach(add)
        main.dropFirst(6).forEach(add)
        return result
    }

    /// The same page however the engines spell its address.
    static func key(_ url: URL) -> String {
        var path = url.path()
        while path.hasSuffix("/") { path.removeLast() }
        return OmniboxInput.displayHost(url).lowercased() + path.lowercased() + (url.query().map { "?" + $0 } ?? "")
    }

    private static func duckDuckGoURL(for query: String) -> URL {
        var components = URLComponents(string: "https://html.duckduckgo.com/html/")!
        components.queryItems = [URLQueryItem(name: "q", value: query)]
        return components.url!
    }

    /// DuckDuckGo's HTML results, parsed without a web view.
    static func fetchedResults(for query: String) async -> [SearchResult] {
        var request = URLRequest(url: duckDuckGoURL(for: query), timeoutInterval: 10)
        request.setValue(PageWatcher.userAgent, forHTTPHeaderField: "User-Agent")
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode)
        else { return [] }
        return parseDuckDuckGo(decodeHTML(data, response: http) ?? String(decoding: data, as: UTF8.self))
    }

    static func parseDuckDuckGo(_ html: String) -> [SearchResult] {
        guard let link = try? NSRegularExpression(pattern: #"<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>(.*?)</a>"#, options: [.dotMatchesLineSeparators]),
              let snippet = try? NSRegularExpression(pattern: #"class="result__snippet"[^>]*>(.*?)</(?:a|div|td)>"#, options: [.dotMatchesLineSeparators])
        else { return [] }
        let matches = link.matches(in: html, range: NSRange(html.startIndex..., in: html))
        var seen = Set<URL>()
        return matches.enumerated().compactMap { offset, match in
            guard let hrefRange = Range(match.range(at: 1), in: html), let titleRange = Range(match.range(at: 2), in: html) else { return nil }
            var href = String(html[hrefRange]).replacingOccurrences(of: "&amp;", with: "&")
            if href.hasPrefix("//") { href = "https:" + href }
            // Result links go through a redirect that carries the real address in `uddg`.
            if let target = URLComponents(string: href)?.queryItems?.first(where: { $0.name == "uddg" })?.value { href = target }
            guard let url = URL(string: href), url.scheme?.hasPrefix("http") == true, url.host()?.contains("duckduckgo.com") == false,
                  seen.insert(url).inserted else { return nil }
            let title = plain(String(html[titleRange]))
            // The snippet sits between this result's link and the next one.
            let end = offset + 1 < matches.count ? matches[offset + 1].range.location : (html as NSString).length
            let region = NSRange(location: match.range.upperBound, length: max(0, end - match.range.upperBound))
            let text = snippet.firstMatch(in: html, range: region).flatMap { Range($0.range(at: 1), in: html) }.map { plain(String(html[$0])) }
            return SearchResult(title: title.isEmpty ? OmniboxInput.displayHost(url) : title, url: url, snippet: text?.isEmpty == false ? String(text!.prefix(300)) : nil)
        }
    }

    private static func plain(_ html: String) -> String {
        PageWatcher.decodeEntities(html.replacingOccurrences(of: #"<[^>]+>"#, with: "", options: .regularExpression))
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func renderedResults(at url: URL, limit: Int) async -> [SearchResult] {
        let script = AuxPrompts.searchResultExtractionScript(limit: limit)
        let json = await poll(url, html: nil, timeout: .seconds(10), interval: .milliseconds(150), script: script) { raw, _, _ in
            (try? SearchResult.list(json: raw).isEmpty) == false
        }
        return json.flatMap { try? SearchResult.list(json: $0) } ?? []
    }

    // MARK: Pages

    func text(of url: URL) async -> String? {
        await extracted(of: url)?.pageContext?.text
    }

    func page(of url: URL) async -> PageContext? {
        await extracted(of: url)?.pageContext
    }

    /// Whether `url` uses a client-side hash route (`#/…` or `#!/…`), where plain HTTP GET drops the route.
    static func isHashRoute(_ url: URL) -> Bool {
        guard let fragment = url.fragment, !fragment.isEmpty else { return false }
        return fragment.hasPrefix("/") || fragment.hasPrefix("!/")
    }

    static func cacheKey(for url: URL, background: Bool, settings: SiteSettings) -> ReadCache.CacheKey {
        ReadCache.CacheKey(
            pageKey: AppModel.pageKey(url),
            context: ReadCache.Context(
                background: background,
                blockAds: settings.blockAds,
                blockTrackers: settings.blockTrackers,
                blockCookieBanners: settings.blockCookieBanners
            )
        )
    }

    /// The page's readable text and facts, from the cache when it was read or prefetched recently.
    func extracted(of url: URL) async -> ExtractedPage? {
        let background = Self.inBackground
        let key = Self.cacheKey(for: url, background: background, settings: siteSettings(OmniboxInput.displayHost(url)))
        if background {
            return await ReadCache.shared.page(for: key) {
                guard let fetched = await Self.fetchedBackground(url) else { return nil }
                return (fetched.isPDF || Self.isReadable(fetched.page, rendered: false)) ? fetched.page : nil
            }
        }
        return await ReadCache.shared.page(for: key) { [self] in await race(url) }
    }

    /// Starts reading pages the agent will probably want next, honoring per-site settings.
    static func prefetch(_ urls: [URL], siteSettings: @escaping (String) -> SiteSettings = { _ in SiteSettings() }) {
        guard !inBackground, !urls.isEmpty else { return }
        let reader = HeadlessReader(siteSettings: siteSettings)
        for url in urls {
            let key = cacheKey(for: url, background: false, settings: siteSettings(OmniboxInput.displayHost(url)))
            ReadCache.shared.start(key) { await reader.race(url) }
        }
    }

    /// Plain-HTTP read for background mode and Page Watch: checks HTTP 2xx, handles PDFs via PDFKit, decodes
    /// charsets and HTML entities cleanly, extracts `<title>`, and normalizes whitespace.
    static func fetchedBackground(_ url: URL) async -> (page: ExtractedPage, isPDF: Bool)? {
        var request = URLRequest(url: url, timeoutInterval: 20)
        request.setValue(PageWatcher.userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue("text/html,application/xhtml+xml;q=0.9,application/pdf;q=0.8,text/plain;q=0.7,*/*;q=0.5", forHTTPHeaderField: "Accept")
        guard let (data, response) = try? await URLSession.shared.data(for: request), !Task.isCancelled else { return nil }
        return parseHTTPResponse(data: data, response: response, fallbackURL: url)
    }

    static func parseHTTPResponse(data: Data, response: URLResponse, fallbackURL: URL) -> (page: ExtractedPage, isPDF: Bool)? {
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else { return nil }
        let finalURL = http.url ?? fallbackURL
        let mime = http.mimeType?.lowercased()
        if mime == "application/pdf" || data.starts(with: Data("%PDF".utf8)) {
            guard let pdf = pdfPage(data, url: finalURL) else { return nil }
            return (pdf, true)
        }
        guard isTextualMIME(mime), data.count < 4_000_000, let raw = decodeHTML(data, response: http) else { return nil }
        if mime == "text/plain" {
            let text = PageWatcher.normalized(raw)
            guard !text.isEmpty else { return nil }
            return (ExtractedPage(title: OmniboxInput.displayHost(finalURL), url: finalURL.absoluteString, text: text), false)
        }
        let title = extractHTMLTitle(raw) ?? OmniboxInput.displayHost(finalURL)
        let text = PageWatcher.normalized(stripHTMLToText(raw))
        guard !text.isEmpty else { return nil }
        return (ExtractedPage(title: title, url: finalURL.absoluteString, text: text), false)
    }

    private static func isTextualMIME(_ mime: String?) -> Bool {
        guard let mime, !mime.isEmpty else { return true }
        return mime.contains("html") || mime.contains("xml") || mime.hasPrefix("text/")
    }

    static func decodeHTML(_ data: Data, response: URLResponse?) -> String? {
        if let name = response?.textEncodingName, let encoding = stringEncoding(named: name),
           let decoded = String(data: data, encoding: encoding) {
            return decoded
        }
        let head = String(decoding: data.prefix(2_048), as: UTF8.self)
        if let match = head.firstMatch(of: #/(?i)charset\s*=\s*["']?([A-Za-z0-9._-]+)/#),
           let encoding = stringEncoding(named: String(match.output.1)),
           let decoded = String(data: data, encoding: encoding) {
            return decoded
        }
        return String(data: data, encoding: .utf8)
            ?? String(data: data, encoding: .windowsCP1252)
            ?? String(data: data, encoding: .isoLatin1)
    }

    private static func stringEncoding(named name: String) -> String.Encoding? {
        let cfEncoding = CFStringConvertIANACharSetNameToEncoding(name as CFString)
        guard cfEncoding != kCFStringEncodingInvalidId else { return nil }
        return String.Encoding(rawValue: CFStringConvertEncodingToNSStringEncoding(cfEncoding))
    }

    static func extractHTMLTitle(_ html: String) -> String? {
        guard let match = html.firstMatch(of: #/(?is)<title[^>]*>(.*?)</title>/#) else { return nil }
        let decoded = PageWatcher.decodeEntities(String(match.output.1))
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return decoded.isEmpty ? nil : decoded
    }

    static func stripHTMLToText(_ html: String) -> String {
        let cleaned = html
            .replacingOccurrences(of: #"(?s)<!--.*?-->"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"(?is)<(script|style|noscript|svg|head|template)[^>]*>.*?</\1>"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"(?i)<(br|/p|/div|/li|/h\d|/tr|/section|/article|/blockquote)[^>]*>"#, with: "\n", options: .regularExpression)
            .replacingOccurrences(of: #"<[^>]+>"#, with: " ", options: .regularExpression)
        return PageWatcher.decodeEntities(cleaned)
    }

    private func race(_ url: URL) async -> ExtractedPage? {
        // Hash-routed web apps need JS rendering; a plain HTTP GET drops `#...` and would race with the wrong shell.
        if Self.isHashRoute(url) {
            if let page = await rendered(url), Self.isReadable(page, rendered: true) { return page }
            return await fetchedWithoutScripts(url)
        }
        let (results, sink) = AsyncStream<(page: ExtractedPage?, rendered: Bool)>.makeStream()
        let rendered = Task { sink.yield((await self.rendered(url), true)) }
        let fetched = Task { sink.yield((await self.fetchedWithoutScripts(url), false)) }
        defer {
            rendered.cancel()
            fetched.cancel()
            sink.finish()
        }
        var best: ExtractedPage?
        var left = 2
        for await result in results {
            left -= 1
            if let page = result.page {
                if Self.isReadable(page, rendered: result.rendered) { return page }
                if page.text.count > best?.text.count ?? -1 { best = page }
            }
            if left == 0 { break }
        }
        return best
    }

    /// A page fetched without its scripts only counts when it clearly has the content: app
    /// shells, bot checks and "enable JavaScript" pages are short.
    static func isReadable(_ page: ExtractedPage, rendered: Bool) -> Bool {
        let text = page.pageContext?.text.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if rendered { return !text.isEmpty }
        guard text.count >= 600 else { return false }
        if text.count < 2_000 {
            let lower = text.lowercased()
            let walls = ["enable javascript", "javascript is disabled", "javascript is required", "just a moment", "access denied", "are you a robot", "captcha", "unusual traffic"]
            if walls.contains(where: lower.contains) { return false }
        }
        return true
    }

    private func rendered(_ url: URL) async -> ExtractedPage? {
        let json = await poll(url, html: nil, timeout: .seconds(12), interval: .milliseconds(120), script: AuxPrompts.pageExtractionScript(for: url)) { _, page, signal in
            guard let page, !(page.pageContext?.text ?? "").isEmpty else { return false }
            let length = page.text.count
            // Long text that has stopped changing is the article even if late scripts are still loading.
            if length >= 1_500, signal.quiet >= .milliseconds(500) { return true }
            if length >= 200, signal.parsed, signal.quiet >= .milliseconds(350) { return true }
            return signal.finished && signal.quiet >= .milliseconds(600)
        }
        return json.flatMap { try? ExtractedPage(json: $0) }
    }

    private func fetchedWithoutScripts(_ url: URL) async -> ExtractedPage? {
        var request = URLRequest(url: url, timeoutInterval: 20)
        request.setValue(PageWatcher.userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue("text/html,application/xhtml+xml;q=0.9,application/pdf;q=0.8,*/*;q=0.5", forHTTPHeaderField: "Accept")
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode), !Task.isCancelled
        else { return nil }
        if http.mimeType == "application/pdf" || data.starts(with: Data("%PDF".utf8)) {
            return Self.pdfPage(data, url: http.url ?? url)
        }
        guard (http.mimeType ?? "text/html").contains("html"), data.count < 4_000_000,
              let html = Self.decodeHTML(data, response: http),
              !Task.isCancelled
        else { return nil }
        let json = await poll(http.url ?? url, html: html, timeout: .seconds(3), interval: .milliseconds(40), script: AuxPrompts.pageExtractionScript(for: url)) { _, page, signal in
            signal.parsed && page != nil
        }
        return json.flatMap { try? ExtractedPage(json: $0) }
    }

    /// A PDF's text, page by page, as PDFKit reads it: papers, manuals, statements and filings the agent reads.
    static func pdfPage(_ data: Data, url: URL) -> ExtractedPage? {
        guard let document = PDFDocument(data: data), !document.isLocked else { return nil }
        let text = (0..<document.pageCount).compactMap { document.page(at: $0)?.string }
            .joined(separator: "\n\n").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        let title = (document.documentAttributes?[PDFDocumentAttribute.titleAttribute] as? String)?.nilIfEmpty ?? url.lastPathComponent
        return ExtractedPage(title: title, url: url.absoluteString, text: text)
    }

    struct Signal {
        /// The document has finished parsing.
        var parsed: Bool
        /// The load finished (or, for HTML parsed in place, there was nothing to load).
        var finished: Bool
        /// How long the extracted text has stayed the same.
        var quiet: Duration
    }

    /// Loads `url` (or `html` in its place, with scripts off and nothing fetched) in a pooled web
    /// view and evaluates `script` until `accept` takes its result. At the timeout, the last
    /// non-empty result is returned.
    private func poll(_ url: URL, html: String?, timeout: Duration, interval: Duration, script: String, accept: (String, ExtractedPage?, Signal) -> Bool) async -> String? {
        guard !Task.isCancelled else { return nil }
        let webView = ReaderPool.shared.take()
        let id = ObjectIdentifier(webView)
        let state = LoadState(runsScripts: html == nil)
        loads[id] = state
        webView.navigationDelegate = self
        var reusable = true
        if html == nil {
            ContentBlocker.shared.applyReader(to: webView, settings: siteSettings(OmniboxInput.displayHost(url)))
        } else {
            ContentBlocker.shared.applyOffline(to: webView)
        }
        defer {
            loads[id] = nil
            if reusable {
                ReaderPool.shared.give(webView)
            } else {
                webView.stopLoading()
                webView.navigationDelegate = nil
            }
        }
        if let html {
            webView.loadHTMLString(html, baseURL: url)
        } else {
            webView.load(URLRequest(url: url, timeoutInterval: Double(timeout.components.seconds)))
        }
        let probe = "return [document.readyState, \(script)];"
        let clock = ContinuousClock()
        let deadline = clock.now + timeout
        var last: String?
        var lastText: String?
        var changed = clock.now
        while clock.now < deadline {
            do { try await Task.sleep(for: interval) } catch { return nil }
            if state.failed { break }
            guard state.committed else { continue }
            let reply: (ready: String, raw: String)?
            do {
                reply = try await webView.evaluate(probe, contentWorld: .defaultClient, timeout: deadline - clock.now) { value in
                    guard let pair = value as? [String], pair.count == 2 else { return nil }
                    return (pair[0], pair[1])
                }
            } catch is CancellationError {
                reusable = false
                return nil
            } catch is PageDriver.Failure {
                reusable = false
                break
            } catch {
                // A redirect may replace the document while the probe is still in flight.
                continue
            }
            guard let (ready, raw) = reply else { continue }
            let page = try? ExtractedPage(json: raw)
            let text = page?.text ?? raw
            if text != lastText {
                lastText = text
                changed = clock.now
            }
            if page == nil || page?.pageContext?.text.isEmpty == false { last = raw }
            let signal = Signal(parsed: ready != "loading", finished: state.finished || html != nil, quiet: clock.now - changed)
            if accept(raw, page, signal) { return raw }
        }
        if let last, let page = try? ExtractedPage(json: last), page.pageContext?.text.isEmpty == false { return last }
        return nil
    }

    private func load(of webView: WKWebView) -> LoadState? { loads[ObjectIdentifier(webView)] }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) { load(of: webView)?.committed = true }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        load(of: webView)?.committed = true
        load(of: webView)?.finished = true
    }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { load(of: webView)?.finished = true }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard (error as NSError).code != NSURLErrorCancelled else { return }
        load(of: webView)?.failed = true
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, preferences: WKWebpagePreferences) async -> (WKNavigationActionPolicy, WKWebpagePreferences) {
        guard let scheme = navigationAction.request.url?.scheme?.lowercased(),
              ["http", "https", "about", "data", "blob"].contains(scheme) else { return (.cancel, preferences) }
        preferences.allowsContentJavaScript = load(of: webView)?.runsScripts ?? true
        preferences.preferredContentMode = .mobile
        return (.allow, preferences)
    }

    /// `task`'s value, or nil when it takes longer than `limit` (the task keeps running).
    private static func value<T: Sendable>(of task: Task<T, Never>, within limit: Duration) async -> T? {
        let (values, sink) = AsyncStream<T?>.makeStream()
        let waiter = Task { sink.yield(await task.value) }
        let timer = Task {
            try? await Task.sleep(for: limit)
            sink.yield(nil)
        }
        defer {
            waiter.cancel()
            timer.cancel()
            sink.finish()
        }
        for await value in values { return value }
        return nil
    }
}

/// Hidden web views kept ready for reading, so a read doesn't pay to start one.
@MainActor
final class ReaderPool {
    static let shared = ReaderPool()
    private var idle: [WKWebView] = []
    private let capacity = 3

    /// Readies two web views ahead of a run that will read pages.
    func warm() {
        while idle.count < 2 {
            let view = make()
            view.loadHTMLString("", baseURL: nil)
            idle.append(view)
        }
    }

    func take() -> WKWebView {
        idle.popLast() ?? make()
    }

    func give(_ view: WKWebView) {
        view.stopLoading()
        view.navigationDelegate = nil
        guard idle.count < capacity else { return }
        // Unload the page so its scripts stop running while the view waits.
        view.loadHTMLString("", baseURL: nil)
        idle.append(view)
    }

    private func make() -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.applicationNameForUserAgent = BrowserIdentity.applicationName
        configuration.defaultWebpagePreferences.preferredContentMode = .mobile
        configuration.mediaTypesRequiringUserActionForPlayback = .all
        configuration.allowsInlineMediaPlayback = false
        return WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 844), configuration: configuration)
    }
}

/// Recent page reads, shared by every reader, keyed by full page route and read context. A read in
/// flight is shared too, so a prefetch and the read that wanted it load the page once.
@MainActor
final class ReadCache {
    struct Context: Hashable {
        var background: Bool
        var blockAds: Bool
        var blockTrackers: Bool
        var blockCookieBanners: Bool
    }

    struct CacheKey: Hashable {
        var pageKey: String
        var context: Context
    }

    static let shared = ReadCache()
    private var entries: [CacheKey: (task: Task<ExtractedPage?, Never>, at: Date)] = [:]
    private let lifetime: TimeInterval
    private let capacity: Int

    init(lifetime: TimeInterval = 300, capacity: Int = 40) {
        self.lifetime = lifetime
        self.capacity = capacity
    }

    func page(for key: CacheKey, load: @escaping @MainActor () async -> ExtractedPage?) async -> ExtractedPage? {
        let task = entry(for: key) ?? start(key, load: load)
        let (values, sink) = AsyncStream<ExtractedPage?>.makeStream()
        let waiter = Task { sink.yield(await task.value) }
        defer { waiter.cancel() }
        // Iterating the stream ends when this task is cancelled; the shared read carries on.
        for await page in values {
            if page == nil { forget(key, task) }
            return page
        }
        return nil
    }

    @discardableResult
    func start(_ key: CacheKey, load: @escaping @MainActor () async -> ExtractedPage?) -> Task<ExtractedPage?, Never> {
        if let existing = entry(for: key) { return existing }
        let task = Task { await load() }
        entries[key] = (task, .now)
        if entries.count > capacity, let oldest = entries.min(by: { $0.value.at < $1.value.at })?.key {
            entries[oldest] = nil
        }
        return task
    }

    func removeAll() { entries.removeAll() }

    private func entry(for key: CacheKey) -> Task<ExtractedPage?, Never>? {
        guard let entry = entries[key], Date.now.timeIntervalSince(entry.at) < lifetime else { return nil }
        return entry.task
    }

    private func forget(_ key: CacheKey, _ task: Task<ExtractedPage?, Never>) {
        if entries[key]?.task == task { entries[key] = nil }
    }
}
