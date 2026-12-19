import AuxCore
import LinkPresentation
import SwiftUI
import UIKit

/// "Aux" in the share sheet: ask Aux about a link, a Safari page or some text, or open the
/// link in a tab. The saved handoff waits for Aux to become active.
final class ShareViewController: UIViewController {
    private let model = ShareModel()

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .clear
        syncAppearance(with: traitCollection)
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (self: ShareViewController, _) in
            self.syncAppearance(with: self.traitCollection)
        }
        model.finish = { [weak self] item in self?.finish(item) }
        let host = UIHostingController(rootView: ShareView(model: model))
        host.view.backgroundColor = .clear
        host.sizingOptions = []
        addChild(host)
        host.view.frame = view.bounds
        host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(host.view)
        host.didMove(toParent: self)
        let items = extensionContext?.inputItems as? [NSExtensionItem] ?? []
        Task { await model.load(items) }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        syncAppearance(with: traitCollection)
    }

    private func syncAppearance(with traits: UITraitCollection) {
        model.updateSystemAppearance(isDark: traits.userInterfaceStyle == .dark)
        // Leave Auto Spaces unspecified so iOS continues delivering system Dark/Light trait updates.
        overrideUserInterfaceStyle = model.palette.followsSystem ? .unspecified : (model.palette.isDark ? .dark : .light)
    }

    private func finish(_ item: SharedItem?) {
        guard let item else {
            extensionContext?.completeRequest(returningItems: nil)
            return
        }
        do {
            try SharedInbox.append(item)
            Haptics.success()
            model.phase = .saved
        } catch {
            model.saveError = error.localizedDescription
            model.phase = .ready
        }
    }
}

/// What came in and what the user picked.
@MainActor
@Observable
final class ShareModel {
    enum Phase: Equatable { case loading, ready, sending, saved }

    var phase: Phase = .loading
    var url: URL?
    var title: String?
    var text: String?
    var selection: String?
    var sharedText: String?
    var saveError: String?
    var icon: UIImage?
    var question = ""
    private let theme: SpaceTheme
    private(set) var systemIsDark: Bool
    var palette: AuxPalette { AuxPalette(theme: theme, systemIsDark: systemIsDark) }
    @ObservationIgnored var finish: (SharedItem?) -> Void = { _ in }

    init(theme: SpaceTheme? = nil, systemIsDark: Bool = false) {
        self.theme = theme ?? SharedInbox.theme() ?? ThemePreset.standard.theme
        self.systemIsDark = systemIsDark
    }

    func updateSystemAppearance(isDark: Bool) {
        if systemIsDark != isDark { systemIsDark = isDark }
    }

    var isLink: Bool { url != nil }

    /// The selection, else the start of the page or the shared text.
    var excerpt: String? {
        let source = selection ?? text ?? sharedText
        guard let source, !source.isEmpty else { return nil }
        // Page text starts with menus and buttons; show it from the first real sentence.
        let lines = source.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        let start = selection == nil ? lines.firstIndex { $0.split(separator: " ").count >= 6 } ?? 0 : 0
        return String(lines[start...].joined(separator: "\n").prefix(900))
    }

    var excerptLabel: String {
        if selection != nil { return "Your selection" }
        return text != nil && isLink ? "From the page" : "Shared text"
    }
    var hasContent: Bool { url != nil || !(text ?? sharedText ?? "").isEmpty }
    var host: String? {
        guard let host = url?.host() else { return nil }
        return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }

    var suggestions: [(label: String, prompt: String)] {
        isLink
            ? [("Summarize", "Summarize this page."), ("Key points", "What are the key points?"), ("Explain simply", "Explain this simply."), ("Fact-check", "Fact-check this. What's accurate, and what's missing or wrong?")]
            : [("Explain", "Explain this."), ("Summarize", "Summarize this."), ("Fact-check", "Fact-check this."), ("Rewrite", "Rewrite this so it reads clearly.")]
    }

    func load(_ items: [NSExtensionItem]) async {
        let content = await SharedContentLoader.load(items)
        url = content.url
        title = content.title
        text = content.pageText ?? (url == nil ? content.text : nil)
        sharedText = url == nil ? nil : content.text
        selection = content.selection
        phase = .ready
        if let url, title == nil || icon == nil { await fetchPreview(url) }
    }

    private func fetchPreview(_ url: URL) async {
        let provider = LPMetadataProvider()
        provider.timeout = 4
        guard let metadata = try? await provider.startFetchingMetadata(for: url) else { return }
        if title == nil, let found = metadata.title, !found.isEmpty {
            withAnimation(Motion.snappy) { title = found }
        }
        if let iconProvider = metadata.iconProvider ?? metadata.imageProvider, let image = await Self.image(from: iconProvider) {
            withAnimation(Motion.snappy) { icon = image }
        }
    }

    private static func image(from provider: NSItemProvider) async -> UIImage? {
        await withCheckedContinuation { continuation in
            provider.loadObject(ofClass: UIImage.self) { object, _ in
                continuation.resume(returning: object as? UIImage)
            }
        }
    }

    func ask(_ prompt: String? = nil) {
        let typed = question.trimmingCharacters(in: .whitespacesAndNewlines)
        let chosen = prompt ?? (typed.isEmpty ? suggestions[0].prompt : typed)
        send(SharedItem(action: .ask, url: url, title: title, text: text, selection: selection, prompt: chosen, sharedText: sharedText))
    }

    func open() {
        send(SharedItem(action: .open, url: url, title: title))
    }

    func cancel() { finish(nil) }

    private func send(_ item: SharedItem) {
        guard phase == .ready, hasContent else { return }
        saveError = nil
        withAnimation(Motion.snappy) { phase = .sending }
        finish(item)
    }
}
