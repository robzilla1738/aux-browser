import SwiftUI
import WebKit

/// A browser extension installed from the Chrome Web Store.
struct ExtensionRecord: Codable, Identifiable, Hashable {
    /// The Chrome Web Store ID, which is also the extension's `runtime.id`.
    var id: String
    var name: String
    var version: String
    var isEnabled = true
    var installedAt = Date.now

    var autoFillProvider: PasswordAutoFillProvider? { PasswordAutoFillProvider(rawValue: id) }
    var shouldStart: Bool { isEnabled }
}

/// These Chrome listings have iOS credential providers too: the extension runs in Aux like any other, and its
/// details also offer the system AutoFill setup, which fills passkeys and Face ID-unlocked passwords.
enum PasswordAutoFillProvider: String, Hashable {
    case onePassword = "aeblfdkhhhdcdjpifhhbdiojplfjncoa"
    case bitwarden = "nngceckbapebfimnlniiiahkandclblb"

    var name: String {
        switch self {
        case .onePassword: "1Password"
        case .bitwarden: "Bitwarden"
        }
    }
}

/// An extension page shown in a sheet: an action's popup or an options page.
struct ExtensionPage: Identifiable, Equatable {
    let id: UUID
    let title: String
    let webView: WKWebView
    let action: WKWebExtension.Action?
    let delegate: ExtensionPageDelegate?

    init(id: UUID = UUID(), title: String, webView: WKWebView, action: WKWebExtension.Action?, delegate: ExtensionPageDelegate? = nil) {
        self.id = id
        self.title = title
        self.webView = webView
        self.action = action
        self.delegate = delegate
    }

    static func == (a: ExtensionPage, b: ExtensionPage) -> Bool { a.id == b.id }
}

/// Handles `window.close()`, `window.open()`, dialogs, and link navigation inside extension popups and options sheets.
@MainActor
final class ExtensionPageDelegate: NSObject, WKUIDelegate, WKNavigationDelegate {
    private weak var store: ExtensionStore?
    private weak var context: WKWebExtensionContext?
    private weak var action: WKWebExtension.Action?
    private let pageID: UUID

    init(store: ExtensionStore, context: WKWebExtensionContext, pageID: UUID, action: WKWebExtension.Action?) {
        self.store = store
        self.context = context
        self.pageID = pageID
        self.action = action
    }

    func webViewDidClose(_ webView: WKWebView) {
        dismissSheet()
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard let url = navigationAction.request.url, let store, let context,
              store.allowsExtensionURL(url, for: context, allowBlank: false) else { return nil }
        dismissSheet()
        store.app?.open(url)
        return nil
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = navigationAction.request.url, let store, let context else { return .cancel }
        let scheme = url.scheme?.lowercased() ?? ""
        if navigationAction.targetFrame?.isMainFrame ?? true {
            if scheme == ExtensionStore.pageScheme {
                return store.context(forPage: url) === context ? .allow : .cancel
            }
            if url.absoluteString.lowercased() == "about:blank" { return .allow }
            if ["http", "https"].contains(scheme), navigationAction.navigationType == .linkActivated {
                dismissSheet()
                store.app?.open(url)
            }
            return .cancel
        }
        if scheme == ExtensionStore.pageScheme {
            return store.context(forPage: url) === context ? .allow : .cancel
        }
        return ["http", "https", "about", "blob", "data"].contains(scheme) ? .allow : .cancel
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
        await PageDialogs.alert(message, from: frame, in: webView)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
        await PageDialogs.confirm(message, from: frame, in: webView)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo) async -> String? {
        await PageDialogs.prompt(prompt, defaultText: defaultText, from: frame, in: webView)
    }

    private func dismissSheet() {
        action?.closePopup()
        if case .extensionPage(let shown) = store?.app?.sheet, shown.id == pageID {
            store?.app?.sheet = nil
        }
    }
}

/// An extension downloaded and waiting for the user to look over what it can do.
struct PendingExtension: Identifiable {
    enum Origin { case settings, browser }
    let id: String
    let webExtension: WKWebExtension
    let archive: URL
    let origin: Origin
    var isUpdate = false
    var previousVersion: String?
}

/// Runs browser extensions in every tab with WebKit's extension support. Extensions come from the
/// Chrome Web Store: the package is downloaded, its CRX header stripped, and the ZIP inside loaded.
@MainActor
@Observable
final class ExtensionStore: NSObject {
    static let shared = ExtensionStore(
        directory: URL.applicationSupportDirectory.appending(path: "Extensions"),
        configuration: .init(identifier: controllerID)
    )
    static let pageScheme = "webkit-extension"

    /// Popular extensions that work well here, offered in Settings.
    static let suggestions: [(id: String, name: String, blurb: String)] = [
        ("ddkjiahejlhfcafbddmgiahcphecmpfh", "uBlock Origin Lite", "A lightweight content blocker."),
        ("eimadpbcbfnmbkopoojfekhnkhdbieeh", "Dark Reader", "Dark mode for every site."),
    ]

    private(set) var records: [ExtensionRecord] = []
    /// Bumps when an extension's button changes, so menus redraw.
    private(set) var revision = 0
    private(set) var installing: String?
    private(set) var starting: Set<String> = []
    private(set) var loadFailures: [String: String] = [:]
    var pending: PendingExtension?

    let controller: WKWebExtensionController
    let window = ExtensionWindow()
    @ObservationIgnored private(set) var contexts: [String: WKWebExtensionContext] = [:]
    @ObservationIgnored weak var app: AppModel?
    @ObservationIgnored private var loaded = false
    @ObservationIgnored private var initialLoad: Task<Void, Never>?
    @ObservationIgnored private var starts: [String: Task<Void, Never>] = [:]

    private static let controllerID = UUID(uuidString: "5A0C7E4E-0D7B-4E0A-9E43-AE1D0C0A0A55")!

    private let directory: URL
    private var indexURL: URL { directory.appending(path: "index.json") }
    private func folderURL(_ id: String) -> URL { directory.appending(path: id, directoryHint: .isDirectory) }

    init(directory: URL, configuration: WKWebExtensionController.Configuration) {
        self.directory = directory
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        controller = WKWebExtensionController(configuration: configuration)
        super.init()
        controller.delegate = self
        records = (try? JSONDecoder().decode([ExtensionRecord].self, from: Data(contentsOf: indexURL))) ?? []
        NotificationCenter.default.addObserver(self, selector: #selector(contextErrorsChanged), name: WKWebExtensionContext.errorsDidUpdateNotification, object: nil)
    }

    func attach(to app: AppModel) {
        self.app = app
        window.app = app
    }

    var navigationNeedsExtensions: Bool {
        (!loaded && records.contains(where: \.shouldStart)) || !starts.isEmpty
    }

    /// Startup and all first navigations share the same registration work.
    func load() async {
        if !loaded, initialLoad == nil {
            initialLoad = Task {
                let tasks = records.filter(\.shouldStart).compactMap { start($0.id) }
                for task in tasks { await task.value }
                loaded = true
                initialLoad = nil
            }
        }
        await initialLoad?.value
        for task in Array(starts.values) { await task.value }
    }

    func context(for id: String) -> WKWebExtensionContext? {
        _ = revision
        return contexts[id]
    }

    func context(forPage url: URL) -> WKWebExtensionContext? {
        guard url.scheme?.lowercased() == Self.pageScheme,
              let id = url.host()?.lowercased(),
              let context = context(for: id),
              context.isLoaded else { return nil }
        return context
    }

    /// Lowercased scheme allowlist shared by `tabs.create`, `tabs.update`, and extension page navigation.
    func allowsExtensionURL(_ url: URL, for context: WKWebExtensionContext, allowBlank: Bool) -> Bool {
        guard let scheme = url.scheme?.lowercased() else { return false }
        if scheme == Self.pageScheme {
            return self.context(forPage: url) === context && context.webViewConfiguration != nil
        }
        if ["http", "https"].contains(scheme) { return true }
        return allowBlank && url.absoluteString.lowercased() == "about:blank"
    }

    func issues(for id: String) -> [String] {
        if let failure = loadFailures[id] { return [failure] }
        return context(for: id)?.errors.map(\.localizedDescription) ?? []
    }

    func status(for record: ExtensionRecord) -> String {
        if loadFailures[record.id] != nil { return "Needs attention" }
        if !record.isEnabled { return "Off" }
        if starting.contains(record.id) { return "Starting…" }
        guard context(for: record.id)?.isLoaded == true else { return "Waiting to start" }
        return issues(for: record.id).isEmpty ? "On · \(record.version)" : "Running with issues"
    }

    var enabled: [ExtensionRecord] { records.filter { $0.isEnabled && context(for: $0.id)?.isLoaded == true } }

    func icon(for id: String, size: CGFloat = 28) -> UIImage? {
        context(for: id)?.webExtension.icon(for: CGSize(width: size, height: size))
    }

    func isInstalled(_ id: String) -> Bool { records.contains { $0.id == id } }

    // MARK: Installing

    /// The Chrome Web Store ID in a store link, or the ID itself.
    static func storeID(in text: String) -> String? {
        let pattern = /(?:^|[\/=])([a-p]{32})(?:$|[\/?#&])/
        return text.lowercased().firstMatch(of: pattern).map { String($0.1) }
    }

    static func isStorePage(_ url: URL?) -> Bool {
        guard let url, let host = url.host()?.lowercased() else { return false }
        let store = host == "chromewebstore.google.com" || (host == "chrome.google.com" && url.path().hasPrefix("/webstore"))
        return store && storeID(in: url.absoluteString) != nil
    }

    /// Downloads an extension and holds it for the user to approve. Pass `allowUpdate: true` to update or reinstall in place.
    func prepareInstall(_ id: String, from origin: PendingExtension.Origin, allowUpdate: Bool = false) async {
        guard installing == nil else { return }
        let existing = records.first { $0.id == id }
        if existing != nil, !allowUpdate {
            app?.showToast("puzzlepiece.extension", "Already in Aux")
            return
        }
        installing = id
        defer { installing = nil }
        do {
            let package = try await Self.download(id)
            let archive = FileManager.default.temporaryDirectory.appending(path: "extension-\(id)-\(UUID().uuidString)", directoryHint: .isDirectory)
            try await Task.detached(priority: .userInitiated) {
                try ExtensionPackage.unpack(zip: Self.zipData(fromCRX: package), to: archive)
            }.value
            let webExtension = try await WKWebExtension(resourceBaseURL: archive)
            Haptics.open()
            pending = PendingExtension(
                id: id,
                webExtension: webExtension,
                archive: archive,
                origin: origin,
                isUpdate: existing != nil,
                previousVersion: existing?.version
            )
            if origin == .browser { app?.sheet = .installExtension }
        } catch {
            Haptics.error()
            app?.showToast("exclamationmark.triangle", (error as? LocalizedError)?.errorDescription ?? "Couldn't download that extension.")
        }
    }

    /// Installs or updates the pending extension while preserving `chrome.storage` on updates.
    func confirmInstall() async {
        guard let pending else { return }
        self.pending = nil
        let destination = folderURL(pending.id)
        let backup = directory.appending(path: ".backup-\(pending.id)-\(UUID().uuidString)", directoryHint: .isDirectory)
        let fm = FileManager.default
        let existingIndex = records.firstIndex { $0.id == pending.id }
        let wasEnabled = existingIndex.map { records[$0].isEnabled } ?? true
        if existingIndex != nil, !stop(pending.id) {
            try? fm.removeItem(at: pending.archive)
            Haptics.error()
            app?.showToast("exclamationmark.triangle", "Couldn't stop the extension to update it.")
            return
        }
        do {
            if fm.fileExists(atPath: destination.path(percentEncoded: false)) {
                try fm.moveItem(at: destination, to: backup)
            }
            do {
                try fm.moveItem(at: pending.archive, to: destination)
            } catch {
                if fm.fileExists(atPath: backup.path(percentEncoded: false)) {
                    try? fm.moveItem(at: backup, to: destination)
                }
                throw error
            }
            try? fm.removeItem(at: backup)
            let ext = pending.webExtension
            let name = ext.displayName ?? "Extension"
            let version = ext.displayVersion ?? ext.version ?? ""
            if let existingIndex {
                records[existingIndex].name = name
                records[existingIndex].version = version
            } else {
                records.append(ExtensionRecord(id: pending.id, name: name, version: version))
            }
            save()
            if wasEnabled {
                await start(pending.id)?.value
                if context(for: pending.id)?.isLoaded == true {
                    Haptics.success()
                    app?.showToast("puzzlepiece.extension.fill", existingIndex != nil ? "Updated \(name)" : "Added \(name)")
                } else {
                    Haptics.error()
                    app?.showToast("exclamationmark.triangle", "Extension couldn't start. See Extensions for details.")
                }
            } else {
                Haptics.success()
                app?.showToast("puzzlepiece.extension.fill", "Updated \(name)")
            }
        } catch {
            try? fm.removeItem(at: pending.archive)
            if existingIndex != nil, wasEnabled { start(pending.id) }
            Haptics.error()
            app?.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }

    func cancelInstall() {
        if let pending { try? FileManager.default.removeItem(at: pending.archive) }
        pending = nil
    }

    func setEnabled(_ id: String, _ enabled: Bool) {
        guard let index = records.firstIndex(where: { $0.id == id }) else { return }
        if !enabled && !stop(id) { return }
        records[index].isEnabled = enabled
        save()
        if enabled { start(id) }
    }

    func restart(_ id: String) {
        if stop(id) { start(id) }
    }

    @discardableResult
    func remove(_ id: String) -> Bool {
        guard stop(id) else { return false }
        records.removeAll { $0.id == id }
        try? FileManager.default.removeItem(at: folderURL(id))
        save()
        return true
    }

    func showOptions(_ id: String) {
        guard let context = contexts[id], let url = context.optionsPageURL, let configuration = context.webViewConfiguration else { return }
        let webView = WKWebView(frame: .zero, configuration: configuration)
        let pageID = UUID()
        let delegate = ExtensionPageDelegate(store: self, context: context, pageID: pageID, action: nil)
        webView.uiDelegate = delegate
        webView.navigationDelegate = delegate
        #if DEBUG
        webView.isInspectable = true
        #endif
        webView.load(URLRequest(url: url))
        app?.sheet = .extensionPage(ExtensionPage(id: pageID, title: context.webExtension.displayName ?? "Options", webView: webView, action: nil, delegate: delegate))
    }

    /// Runs an extension's toolbar button for a tab, which opens its popup if it has one.
    func performAction(_ id: String, in session: TabSession?) {
        guard session?.isPrivate != true, let context = contexts[id] else { return }
        Haptics.tap()
        if let session { context.userGesturePerformed(in: session) }
        context.performAction(for: session)
    }

    func badge(for id: String, in session: TabSession?) -> String {
        guard session?.isPrivate != true else { return "" }
        _ = revision
        return contexts[id]?.action(for: session)?.badgeText ?? ""
    }

    @discardableResult
    private func start(_ id: String) -> Task<Void, Never>? {
        if let task = starts[id] { return task }
        guard contexts[id] == nil, records.contains(where: { $0.id == id && $0.shouldStart }) else { return nil }
        starting.insert(id)
        loadFailures[id] = nil
        let task = Task {
            await register(id)
            // A disabled or restarted extension may already have a replacement task.
            guard !Task.isCancelled else { return }
            starts[id] = nil
            starting.remove(id)
        }
        starts[id] = task
        return task
    }

    private func register(_ id: String) async {
        do {
            let ext = try await WKWebExtension(resourceBaseURL: folderURL(id))
            try Task.checkCancellation()
            let context = WKWebExtensionContext(for: ext)
            context.uniqueIdentifier = id
            if let base = URL(string: "\(Self.pageScheme)://\(id)/") { context.baseURL = base }
            #if DEBUG
            context.isInspectable = true
            #endif
            for permission in ext.requestedPermissions {
                context.setPermissionStatus(.grantedExplicitly, for: permission)
            }
            for pattern in ext.allRequestedMatchPatterns {
                context.setPermissionStatus(.grantedExplicitly, for: pattern)
            }
            try controller.load(context)
            contexts[id] = context
            revision += 1
        } catch {
            if !Task.isCancelled { loadFailures[id] = error.localizedDescription }
        }
    }

    @objc nonisolated private func contextErrorsChanged(_ notification: Notification) {
        Task { @MainActor in revision += 1 }
    }

    private func stop(_ id: String) -> Bool {
        starts.removeValue(forKey: id)?.cancel()
        starting.remove(id)
        loadFailures[id] = nil
        guard let context = contexts[id] else { return true }
        do {
            try controller.unload(context)
            contexts[id] = nil
            revision += 1
            return true
        } catch {
            loadFailures[id] = error.localizedDescription
            return false
        }
    }

    private func save() {
        guard let data = try? JSONEncoder().encode(records) else { return }
        try? data.write(to: indexURL, options: .atomic)
    }

    // MARK: Tabs

    // A private tab is never told to extensions: not that it opened, nor its address or title.
    func didOpen(_ session: TabSession) {
        guard !session.isPrivate,
              session.webView == nil || session.webView?.configuration.webExtensionController === controller else { return }
        controller.didOpenTab(session)
    }
    func didClose(_ session: TabSession) { if !session.isPrivate { controller.didCloseTab(session, windowIsClosing: false) } }
    func didActivate(_ session: TabSession, previous: TabSession?) {
        guard !session.isPrivate else { return }
        controller.didActivateTab(session, previousActiveTab: previous.flatMap { $0.isPrivate ? nil : $0 })
    }
    func didChange(_ properties: WKWebExtension.TabChangedProperties, in session: TabSession) {
        guard !contexts.isEmpty, !session.isPrivate else { return }
        controller.didChangeTabProperties(properties, for: session)
    }

    // MARK: Downloading

    enum InstallError: LocalizedError {
        case download, package
        var errorDescription: String? {
            switch self {
            case .download: "Couldn't download that extension. Check the link and your connection."
            case .package: "That extension's package couldn't be opened."
            }
        }
    }

    private static func download(_ id: String) async throws -> Data {
        var parts = URLComponents(string: "https://clients2.google.com/service/update2/crx")!
        parts.queryItems = [
            .init(name: "response", value: "redirect"),
            .init(name: "os", value: "mac"),
            .init(name: "arch", value: "arm64"),
            .init(name: "prod", value: "chromecrx"),
            .init(name: "prodversion", value: "140.0.0.0"),
            .init(name: "acceptformat", value: "crx3"),
            .init(name: "x", value: "id=\(id)&installsource=ondemand&uc"),
        ]
        let (data, response) = try await URLSession.shared.data(from: parts.url!)
        guard (response as? HTTPURLResponse)?.statusCode == 200, data.count > 16 else { throw InstallError.download }
        return data
    }

    /// The ZIP archive inside a CRX package: a "Cr24" header, a version, then the signed header.
    nonisolated static func zipData(fromCRX data: Data) throws -> Data {
        let bytes = [UInt8](data)
        if bytes.starts(with: [0x50, 0x4B, 0x03, 0x04]) { return data }
        guard bytes.count > 16, bytes.starts(with: Array("Cr24".utf8)) else { throw InstallError.package }
        func u32(_ offset: Int) -> Int {
            Int(bytes[offset]) | Int(bytes[offset + 1]) << 8 | Int(bytes[offset + 2]) << 16 | Int(bytes[offset + 3]) << 24
        }
        let start: Int
        switch u32(4) {
        case 3: start = 12 + u32(8)
        case 2: start = 16 + u32(8) + u32(12)
        default: throw InstallError.package
        }
        guard start < bytes.count else { throw InstallError.package }
        return data.subdata(in: data.startIndex.advanced(by: start)..<data.endIndex)
    }
}

// MARK: - What WebKit asks the browser

extension ExtensionStore: WKWebExtensionControllerDelegate {
    func webExtensionController(_ controller: WKWebExtensionController, openWindowsFor extensionContext: WKWebExtensionContext) -> [any WKWebExtensionWindow] {
        [window]
    }

    func webExtensionController(_ controller: WKWebExtensionController, focusedWindowFor extensionContext: WKWebExtensionContext) -> (any WKWebExtensionWindow)? {
        window
    }

    func webExtensionController(_ controller: WKWebExtensionController, openNewTabUsing configuration: WKWebExtension.TabConfiguration, for extensionContext: WKWebExtensionContext, completionHandler: @escaping ((any WKWebExtensionTab)?, (any Error)?) -> Void) {
        guard let app else { return completionHandler(nil, URLError(.unknown)) }
        let url = configuration.url ?? URL(string: "about:blank")!
        guard allowsExtensionURL(url, for: extensionContext, allowBlank: true) else {
            return completionHandler(nil, URLError(.unsupportedURL))
        }
        let id = app.open(url, present: configuration.shouldBeActive)
        guard let tab = app.tab(id) else { return completionHandler(nil, URLError(.unknown)) }
        let session = app.session(for: tab)
        if url.scheme?.lowercased() == Self.pageScheme {
            _ = session.makeExtensionWebView(extensionContext)
        } else {
            _ = session.makeWebView()
        }
        if configuration.shouldBeActive { didActivate(session, previous: nil) }
        completionHandler(session, nil)
    }

    func webExtensionController(_ controller: WKWebExtensionController, openOptionsPageFor extensionContext: WKWebExtensionContext, completionHandler: @escaping ((any Error)?) -> Void) {
        showOptions(extensionContext.uniqueIdentifier)
        completionHandler(nil)
    }

    func webExtensionController(_ controller: WKWebExtensionController, presentActionPopup action: WKWebExtension.Action, for context: WKWebExtensionContext, completionHandler: @escaping ((any Error)?) -> Void) {
        guard let webView = action.popupWebView else { return completionHandler(nil) }
        let pageID = UUID()
        let delegate = ExtensionPageDelegate(store: self, context: context, pageID: pageID, action: action)
        webView.uiDelegate = delegate
        webView.navigationDelegate = delegate
        app?.sheet = .extensionPage(ExtensionPage(id: pageID, title: action.label.isEmpty ? (context.webExtension.displayName ?? "") : action.label, webView: webView, action: action, delegate: delegate))
        completionHandler(nil)
    }

    func webExtensionController(_ controller: WKWebExtensionController, didUpdate action: WKWebExtension.Action, forExtensionContext context: WKWebExtensionContext) {
        revision += 1
    }

    func webExtensionController(_ controller: WKWebExtensionController, promptForPermissions permissions: Set<WKWebExtension.Permission>, in tab: (any WKWebExtensionTab)?, for extensionContext: WKWebExtensionContext, completionHandler: @escaping (Set<WKWebExtension.Permission>, Date?) -> Void) {
        let lines = ExtensionPermissions.describe(permissions: permissions, patterns: [])
        ask(extensionContext, wants: lines) { completionHandler($0 ? permissions : [], nil) }
    }

    func webExtensionController(_ controller: WKWebExtensionController, promptForPermissionToAccess urls: Set<URL>, in tab: (any WKWebExtensionTab)?, for extensionContext: WKWebExtensionContext, completionHandler: @escaping (Set<URL>, Date?) -> Void) {
        let targets = urls.compactMap { $0.host() }.sorted()
        let fallback = targets.isEmpty ? urls.map(\.absoluteString).sorted() : targets
        let lines = fallback.isEmpty ? [] : ["Read and change \(fallback.prefix(3).joined(separator: ", "))\(fallback.count > 3 ? " and \(fallback.count - 3) more" : "")"]
        ask(extensionContext, wants: lines) { completionHandler($0 ? urls : [], nil) }
    }

    func webExtensionController(_ controller: WKWebExtensionController, promptForPermissionMatchPatterns matchPatterns: Set<WKWebExtension.MatchPattern>, in tab: (any WKWebExtensionTab)?, for extensionContext: WKWebExtensionContext, completionHandler: @escaping (Set<WKWebExtension.MatchPattern>, Date?) -> Void) {
        let lines = ExtensionPermissions.describe(permissions: [], patterns: matchPatterns)
        ask(extensionContext, wants: lines) { completionHandler($0 ? matchPatterns : [], nil) }
    }

    /// Serializes permission alerts through `PageDialogs` and always fails closed if no presenter is available.
    func ask(
        _ context: WKWebExtensionContext,
        wants lines: [String],
        rootProvider: @escaping () -> UIViewController? = { UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first?.rootViewController },
        answer: @escaping (Bool) -> Void
    ) {
        guard !lines.isEmpty else { return answer(false) }
        let name = context.webExtension.displayName ?? "This extension"
        let message = lines.map { "• \($0)" }.joined(separator: "\n")
        Task { @MainActor in
            let allowed = await PageDialogs.presentAlert(
                title: "Allow \(name) to:",
                message: message,
                root: rootProvider,
                fallback: false,
                beforePresent: { Haptics.warning() }
            ) { alert, resolve in
                alert.addAction(UIAlertAction(title: "Don't Allow", style: .cancel) { _ in resolve(false) })
                alert.addAction(UIAlertAction(title: "Allow", style: .default) { _ in
                    Haptics.success()
                    resolve(true)
                })
            }
            answer(allowed)
        }
    }
}

/// The one window extensions see: the tabs in the current Space.
@MainActor
final class ExtensionWindow: NSObject, WKWebExtensionWindow {
    weak var app: AppModel?

    var sessions: [TabSession] {
        guard let app else { return [] }
        return app.tabs.filter { !$0.isPrivate }.compactMap { app.sessions[$0.id] }.filter { !$0.isPrivate }
    }

    func index(of session: TabSession) -> Int { sessions.firstIndex { $0 === session } ?? NSNotFound }

    func tabs(for context: WKWebExtensionContext) -> [any WKWebExtensionTab] {
        sessions.filter { $0.isExposedToExtension(context) }
    }

    func activeTab(for context: WKWebExtensionContext) -> (any WKWebExtensionTab)? {
        guard let app else { return nil }
        let id = app.presentedTabID ?? app.mostRecentTabID
        guard let id, app.tab(id)?.isPrivate != true,
              let session = app.sessions[id], session.isExposedToExtension(context) else { return nil }
        return session
    }

    func windowType(for context: WKWebExtensionContext) -> WKWebExtension.WindowType { .normal }
    func windowState(for context: WKWebExtensionContext) -> WKWebExtension.WindowState { .normal }
    func isPrivate(for context: WKWebExtensionContext) -> Bool { false }

    func frame(for context: WKWebExtensionContext) -> CGRect {
        UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.screen.bounds }.first ?? .zero
    }

    func screenFrame(for context: WKWebExtensionContext) -> CGRect { frame(for: context) }
}

extension TabSession: WKWebExtensionTab {
    func isExposedToExtension(_ context: WKWebExtensionContext) -> Bool {
        guard !isPrivate, extensions.controller === context.webExtensionController else { return false }
        if let webView {
            return webView.configuration.webExtensionController === context.webExtensionController
        }
        return true
    }

    func window(for context: WKWebExtensionContext) -> (any WKWebExtensionWindow)? {
        isExposedToExtension(context) ? extensions.window : nil
    }
    func indexInWindow(for context: WKWebExtensionContext) -> Int {
        isExposedToExtension(context) ? extensions.window.index(of: self) : NSNotFound
    }
    func webView(for context: WKWebExtensionContext) -> WKWebView? {
        guard isExposedToExtension(context),
              let webView,
              webView.configuration.webExtensionController === context.webExtensionController else { return nil }
        return webView
    }
    func title(for context: WKWebExtensionContext) -> String? {
        isExposedToExtension(context) ? title : nil
    }
    func url(for context: WKWebExtensionContext) -> URL? {
        isExposedToExtension(context) ? url : nil
    }
    func isLoadingComplete(for context: WKWebExtensionContext) -> Bool {
        isExposedToExtension(context) ? !isLoading : true
    }
    func isSelected(for context: WKWebExtensionContext) -> Bool {
        isExposedToExtension(context) && extensions.app?.presentedTabID == id
    }
    func shouldGrantPermissionsOnUserGesture(for context: WKWebExtensionContext) -> Bool {
        isExposedToExtension(context)
    }

    func activate(for context: WKWebExtensionContext, completionHandler: @escaping ((any Error)?) -> Void) {
        guard isExposedToExtension(context) else { return completionHandler(URLError(.noPermissionsToReadFile)) }
        extensions.app?.show(id)
        completionHandler(nil)
    }

    func close(for context: WKWebExtensionContext, completionHandler: @escaping ((any Error)?) -> Void) {
        guard isExposedToExtension(context) else { return completionHandler(URLError(.noPermissionsToReadFile)) }
        extensions.app?.close(id)
        completionHandler(nil)
    }

    func loadURL(_ url: URL, for context: WKWebExtensionContext, completionHandler: @escaping ((any Error)?) -> Void) {
        guard isExposedToExtension(context) else { return completionHandler(URLError(.noPermissionsToReadFile)) }
        guard extensions.allowsExtensionURL(url, for: context, allowBlank: true) else {
            return completionHandler(URLError(.unsupportedURL))
        }
        if let app = extensions.app {
            app.navigate(tabID: id, to: url)
        } else {
            load(url)
        }
        completionHandler(nil)
    }

    func reload(fromOrigin: Bool, for context: WKWebExtensionContext, completionHandler: @escaping ((any Error)?) -> Void) {
        guard isExposedToExtension(context) else { return completionHandler(URLError(.noPermissionsToReadFile)) }
        _ = fromOrigin ? webView?.reloadFromOrigin() : webView?.reload()
        completionHandler(nil)
    }

    func goBack(for context: WKWebExtensionContext, completionHandler: @escaping ((any Error)?) -> Void) {
        guard isExposedToExtension(context) else { return completionHandler(URLError(.noPermissionsToReadFile)) }
        goBack()
        completionHandler(nil)
    }

    func goForward(for context: WKWebExtensionContext, completionHandler: @escaping ((any Error)?) -> Void) {
        guard isExposedToExtension(context) else { return completionHandler(URLError(.noPermissionsToReadFile)) }
        goForward()
        completionHandler(nil)
    }
}

/// Plain words for what an extension can do.
@MainActor
enum ExtensionPermissions {
    static func describe(permissions: Set<WKWebExtension.Permission>, patterns: Set<WKWebExtension.MatchPattern>) -> [String] {
        var lines: [String] = []
        if patterns.contains(where: { $0.matchesAllHosts || $0.matchesAllURLs }) {
            lines.append("Read and change everything on every website")
        } else if !patterns.isEmpty {
            var seen = Set<String>()
            let unique = patterns.compactMap { $0.host?.replacingOccurrences(of: "*.", with: "") }.sorted().filter { seen.insert($0).inserted }
            if unique.isEmpty {
                let raw = patterns.map(\.string).sorted()
                lines.append("Read and change \(raw.prefix(3).joined(separator: ", "))\(raw.count > 3 ? " and \(raw.count - 3) more" : "")")
            } else {
                lines.append("Read and change \(unique.prefix(3).joined(separator: ", "))\(unique.count > 3 ? " and \(unique.count - 3) more" : "")")
            }
        }
        let words: [(WKWebExtension.Permission, String)] = [
            (.activeTab, "Access the current tab when you click the extension"),
            (.tabs, "See your open tabs and their addresses"),
            (.webNavigation, "See the pages you visit"),
            (.cookies, "Read and change cookies"),
            (.declarativeNetRequest, "Block content on pages"),
            (.declarativeNetRequestWithHostAccess, "Block content on pages"),
            (.declarativeNetRequestFeedback, "See which content was blocked"),
            (.scripting, "Run scripts on pages"),
            (.clipboardWrite, "Copy to your clipboard"),
            (.nativeMessaging, "Talk to apps on this device"),
            (.webRequest, "See network requests"),
            (.contextMenus, "Add items to page menus"),
            (.menus, "Add items to page menus"),
            (.alarms, "Schedule background tasks"),
            (.storage, "Store extension data"),
            (.unlimitedStorage, "Store unlimited extension data"),
        ]
        var described = Set<WKWebExtension.Permission>()
        for (permission, line) in words where permissions.contains(permission) {
            described.insert(permission)
            if !lines.contains(line) { lines.append(line) }
        }
        let remaining = permissions.subtracting(described).map(\.rawValue).sorted()
        for raw in remaining {
            let line = "Use the \(raw) permission"
            if !lines.contains(line) { lines.append(line) }
        }
        return lines
    }
}

extension UIApplication {
    var topViewController: UIViewController? {
        let root = connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first?.rootViewController
        var top = root
        while let presented = top?.presentedViewController { top = presented }
        return top
    }
}
