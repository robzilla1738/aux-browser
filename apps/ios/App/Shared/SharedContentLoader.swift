import AuxCore
import UIKit
import UniformTypeIdentifiers

struct SharedContent {
    var url: URL?
    var title: String?
    var text: String?
    var pageText: String?
    var selection: String?
}

@MainActor
enum SharedContentLoader {
    static func load(_ items: [NSExtensionItem]) async -> SharedContent {
        var content = SharedContent()
        for item in items {
            content.title = content.title ?? nonempty(item.attributedTitle?.string)
            content.text = content.text ?? nonempty(item.attributedContentText?.string)
            for provider in item.attachments ?? [] {
                if provider.hasItemConformingToTypeIdentifier(UTType.propertyList.identifier),
                   let dictionary = try? await provider.loadItem(forTypeIdentifier: UTType.propertyList.identifier) as? NSDictionary,
                   let page = dictionary[NSExtensionJavaScriptPreprocessingResultsKey] as? [String: Any] {
                    content.url = (page["url"] as? String).flatMap(SharedItem.webURL) ?? content.url
                    content.title = nonempty(page["title"] as? String) ?? content.title
                    content.pageText = nonempty(page["text"] as? String)
                    content.selection = nonempty(page["selection"] as? String)
                    continue
                }
                if content.url == nil, provider.canLoadObject(ofClass: NSURL.self),
                   let url = await loadURL(provider) {
                    content.url = SharedItem.webURL(in: url.absoluteString)
                }
                if content.url == nil, provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
                   let value = try? await provider.loadItem(forTypeIdentifier: UTType.url.identifier) {
                    if let url = value as? URL {
                        content.url = SharedItem.webURL(in: url.absoluteString)
                    } else if let text = string(value) {
                        content.url = SharedItem.webURL(in: text)
                    }
                }
                if provider.hasItemConformingToTypeIdentifier(UTType.text.identifier) {
                    let type = provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier)
                        ? UTType.plainText.identifier : UTType.text.identifier
                    if let value = try? await provider.loadItem(forTypeIdentifier: type),
                       let text = nonempty(string(value)) {
                        // Attachments commonly contain the post caption and its link together.
                        if content.text.flatMap(SharedItem.webURL) == nil {
                            content.text = text
                        }
                    }
                }
            }
        }
        content.url = content.url ?? content.text.flatMap(SharedItem.webURL)
        return content
    }

    private static func nonempty(_ string: String?) -> String? {
        guard let trimmed = string?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
        return trimmed
    }

    private static func loadURL(_ provider: NSItemProvider) async -> URL? {
        await withCheckedContinuation { continuation in
            provider.loadObject(ofClass: NSURL.self) { object, _ in
                continuation.resume(returning: object as? URL)
            }
        }
    }

    private static func string(_ value: Any) -> String? {
        if let string = value as? String { return string }
        if let attributed = value as? NSAttributedString { return attributed.string }
        if let data = value as? Data { return String(data: data, encoding: .utf8) }
        return nil
    }
}
