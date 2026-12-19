import WebKit

/// Compiles Aux's built-in ad, tracker and cookie-banner rules once, then applies
/// them per page according to that site's settings.
@MainActor
final class ContentBlocker {
    static let shared = ContentBlocker()

    private final class Target {
        enum Mode { case normal(SiteSettings), reader(SiteSettings), offline }
        var mode: Mode
        init(_ mode: Mode) { self.mode = mode }
    }

    private var ads: WKContentRuleList?
    private var trackers: WKContentRuleList?
    private var cookies: WKContentRuleList?
    /// For pages the agent reads off screen: no images, media or fonts.
    private var lean: WKContentRuleList?
    /// For HTML the agent parses in place: nothing loads at all.
    private var offline: WKContentRuleList?
    private var isPrepared = false
    private var preparing: Task<Void, Never>?
    private let installed = NSMapTable<WKUserContentController, NSArray>.weakToStrongObjects()
    /// First live web view that claimed a controller; popups sharing an opener's controller never clobber its rules.
    private let owners = NSMapTable<WKUserContentController, WKWebView>.weakToWeakObjects()
    private let targets = NSMapTable<WKWebView, Target>.weakToStrongObjects()

    func prepare() async {
        if isPrepared { return }
        if let preparing {
            await preparing.value
            return
        }
        let task = Task {
            let store = WKContentRuleListStore.default()
            async let a = compile(store, id: "aux.ads.v1", json: Self.rules(for: Self.adHosts))
            async let t = compile(store, id: "aux.trackers.v1", json: Self.rules(for: Self.trackerHosts))
            async let c = compile(store, id: "aux.cookies.v1", json: Self.cookieRules)
            async let l = compile(store, id: "aux.reader.lean.v1", json: #"[{"trigger":{"url-filter":".*","resource-type":["image","media","font"]},"action":{"type":"block"}}]"#)
            async let o = compile(store, id: "aux.reader.offline.v1", json: #"[{"trigger":{"url-filter":".*"},"action":{"type":"block"}}]"#)
            (ads, trackers, cookies, lean, offline) = await (a, t, c, l, o)
            isPrepared = true
            reapplyRegistered()
        }
        preparing = task
        await task.value
        preparing = nil
    }

    func applyReader(to webView: WKWebView, settings: SiteSettings) {
        record(.reader(settings), for: webView)
        install(rules(for: settings) + [lean].compactMap { $0 }, on: webView)
    }

    func applyOffline(to webView: WKWebView) {
        record(.offline, for: webView)
        install([offline].compactMap { $0 }, on: webView)
    }

    func apply(to webView: WKWebView, settings: SiteSettings) {
        record(.normal(settings), for: webView)
        install(rules(for: settings), on: webView)
    }

    private func record(_ mode: Target.Mode, for webView: WKWebView) {
        targets.setObject(Target(mode), forKey: webView)
        if !isPrepared, preparing == nil {
            Task { await prepare() }
        }
    }

    private func reapplyRegistered() {
        let keys = targets.keyEnumerator().allObjects.compactMap { $0 as? WKWebView }
        for webView in keys {
            guard let target = targets.object(forKey: webView) else { continue }
            switch target.mode {
            case .normal(let settings): install(rules(for: settings), on: webView)
            case .reader(let settings): install(rules(for: settings) + [lean].compactMap { $0 }, on: webView)
            case .offline: install([offline].compactMap { $0 }, on: webView)
            }
        }
    }

    private func rules(for settings: SiteSettings) -> [WKContentRuleList] {
        guard settings.bypassContentBlockers != true else { return [] }
        return [settings.blockAds ? ads : nil, settings.blockTrackers ? trackers : nil,
                settings.blockCookieBanners ? cookies : nil].compactMap { $0 }
    }

    private func install(_ rules: [WKContentRuleList], on webView: WKWebView) {
        let controller = webView.configuration.userContentController
        if let owner = owners.object(forKey: controller), owner !== webView {
            // Popup sharing its opener's WKUserContentController: preserve the opener's rule lists.
            return
        }
        owners.setObject(webView, forKey: controller)
        let previous = installed.object(forKey: controller) as? [WKContentRuleList] ?? []
        guard rules != previous else { return }
        for list in previous where !rules.contains(list) { controller.remove(list) }
        for list in rules where !previous.contains(list) { controller.add(list) }
        installed.setObject(rules as NSArray, forKey: controller)
    }

    private func compile(_ store: WKContentRuleListStore?, id: String, json: String) async -> WKContentRuleList? {
        if let existing = try? await store?.contentRuleList(forIdentifier: id) { return existing }
        return try? await store?.compileContentRuleList(forIdentifier: id, encodedContentRuleList: json)
    }

    private static func rules(for hosts: [String]) -> String {
        let rules = hosts.map { host in
            """
            {"trigger":{"url-filter":"^https?://([^/]+\\\\.)?\(host.replacingOccurrences(of: ".", with: "\\\\."))[:/]","load-type":["third-party"]},"action":{"type":"block"}}
            """
        }
        return "[" + rules.joined(separator: ",") + "]"
    }

    private static let adHosts = [
        "doubleclick.net", "googlesyndication.com", "googleadservices.com", "adservice.google.com",
        "amazon-adsystem.com", "adnxs.com", "criteo.com", "criteo.net", "taboola.com", "outbrain.com",
        "pubmatic.com", "rubiconproject.com", "openx.net", "casalemedia.com", "adsrvr.org", "bidswitch.net",
        "media.net", "sharethrough.com", "smartadserver.com", "teads.tv", "yieldmo.com", "33across.com",
        "moatads.com", "adform.net", "ads-twitter.com", "ads.linkedin.com", "advertising.com", "zemanta.com",
        "revcontent.com", "mgid.com", "propellerads.com", "popads.net", "adcolony.com", "applovin.com",
    ]

    private static let trackerHosts = [
        "google-analytics.com", "googletagmanager.com", "scorecardresearch.com", "quantserve.com",
        "hotjar.com", "fullstory.com", "mouseflow.com", "crazyegg.com", "chartbeat.com", "chartbeat.net",
        "mixpanel.com", "amplitude.com", "heap.io", "heapanalytics.com", "clarity.ms", "bat.bing.com",
        "connect.facebook.net", "pixel.facebook.com", "analytics.tiktok.com", "snap.licdn.com",
        "sc-static.net", "branch.io", "app-measurement.com", "newrelic.com", "nr-data.net", "segment.io",
        "kissmetrics.com", "optimizely.com", "bluekai.com", "demdex.net", "krxd.net", "exelator.com",
    ]

    private static let cookieSelectors = [
        "#onetrust-banner-sdk", "#onetrust-consent-sdk", ".onetrust-pc-dark-filter", "#CybotCookiebotDialog",
        "#CybotCookiebotDialogBodyUnderlay", ".fc-consent-root", "#usercentrics-root", ".qc-cmp2-container",
        "#didomi-host", "#truste-consent-track", ".truste_overlay", "#cookie-law-info-bar", ".cc-window",
        ".cookie-banner", "#cookie-banner", ".cookie-consent", "#cookieConsent", ".cookies-banner",
        "#gdpr-cookie-message", ".js-cookie-consent", "[aria-label='cookieconsent']", "#sp_message_container",
        ".sp_veil", "#cmpbox", "#cmpbox2", ".osano-cm-window", "#hs-eu-cookie-confirmation", ".cmp-root",
    ]

    private static var cookieRules: String {
        let selector = cookieSelectors.joined(separator: ", ").replacingOccurrences(of: "\"", with: "\\\"")
        return """
        [{"trigger":{"url-filter":".*"},"action":{"type":"css-display-none","selector":"\(selector)"}}]
        """
    }
}
