import AuxAI
import Foundation
import WebKit

/// Saves downloads to Documents/Downloads, which the Files app shows under Aux.
@MainActor
final class DownloadManager: NSObject, WKDownloadDelegate {
    static let shared = DownloadManager()

    var proposeName: ((String, String?, String, String?) async -> String?)?
    var onStart: (String) -> Void = { _ in }
    var onFinish: (URL) -> Void = { _ in }
    var onFail: (String, Error) -> Void = { _, _ in }
    private var destinations: [ObjectIdentifier: URL] = [:]
    /// The AI name for each download, worked out while the file comes in; the file takes it once it's saved.
    private var namings: [ObjectIdentifier: Task<String?, Never>] = [:]

    static var directory: URL { URL.documentsDirectory.appending(path: "Downloads") }

    /// Starts saving at once under the site's name; an AI name, when on, is asked for alongside and applied when the
    /// download finishes, so naming never holds the download up.
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        let directory = Self.directory
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        } catch {
            onFail(suggestedFilename, error)
            return nil
        }
        let key = ObjectIdentifier(download)
        let url = available(suggestedFilename, in: directory)
        destinations[key] = url
        namings[key] = Task { await self.proposedName(for: download, response: response, filename: suggestedFilename) }
        onStart(url.lastPathComponent)
        return url
    }

    /// How long a finished download waits for a name still being worked out; past it, it keeps the site's name.
    static let nameWait: Duration = .seconds(4)

    static func value(of naming: Task<String?, Never>, within limit: Duration) async -> String? {
        await withCheckedContinuation { continuation in
            var completed = false
            let finish: (String?) -> Void = { value in
                guard !completed else { return }
                completed = true
                continuation.resume(returning: value)
            }
            let timer = Task {
                try? await Task.sleep(for: limit)
                naming.cancel()
                finish(nil)
            }
            Task {
                let value = await naming.value
                timer.cancel()
                finish(value)
            }
        }
    }

    private func available(_ name: String, in directory: URL, excluding excludedKey: ObjectIdentifier? = nil, currentURL: URL? = nil) -> URL {
        let reservedNames = Set(destinations.filter { $0.key != excludedKey }.values.map { $0.lastPathComponent.lowercased() })
        let currentLower = currentURL?.lastPathComponent.lowercased()
        return Self.availableURL(for: name, in: directory) { candidate in
            let lower = candidate.lastPathComponent.lowercased()
            if reservedNames.contains(lower) { return true }
            if lower == currentLower { return false }
            return FileManager.default.fileExists(atPath: candidate.path(percentEncoded: false))
        }
    }

    private func proposedName(for download: WKDownload, response: URLResponse, filename: String) async -> String? {
        guard download.isUserInitiated, let webView = download.webView,
              webView.configuration.websiteDataStore.isPersistent else { return nil }
        // A script-generated file can have a blob URL, but its originating page still has a site.
        let origin = download.originatingFrame.request.url
        let source = [response.url, origin].compactMap { $0 }.first {
            ["http", "https"].contains($0.scheme?.lowercased() ?? "")
        }
        guard let host = source?.host() else { return nil }
        let pageTitle = webView.url?.host() == origin?.host() ? webView.title : nil
        return await proposeName?(filename, response.mimeType, host, pageTitle)
    }

    func downloadDidFinish(_ download: WKDownload) {
        let key = ObjectIdentifier(download)
        guard let url = destinations[key] else { return }
        let naming = namings.removeValue(forKey: key)
        Task {
            var saved = url
            if let naming, let name = await Self.value(of: naming, within: Self.nameWait), name != url.lastPathComponent {
                let renamed = available(name, in: url.deletingLastPathComponent(), excluding: key, currentURL: url)
                if renamed.lastPathComponent != url.lastPathComponent,
                   (try? Self.moveDownload(from: url, to: renamed)) != nil {
                    saved = renamed
                }
            }
            destinations[key] = nil
            onFinish(saved)
        }
    }

    /// Moves a download cleanly, using a two-step temporary rename when only letter case differs on case-insensitive APFS.
    nonisolated static func moveDownload(from source: URL, to destination: URL) throws {
        let fm = FileManager.default
        let isCaseOnly = source.deletingLastPathComponent().standardizedFileURL == destination.deletingLastPathComponent().standardizedFileURL
            && source.lastPathComponent.lowercased() == destination.lastPathComponent.lowercased()
            && source.lastPathComponent != destination.lastPathComponent
        guard isCaseOnly else {
            try fm.moveItem(at: source, to: destination)
            return
        }
        let temp = source.deletingLastPathComponent().appending(path: ".\(UUID().uuidString).tmp")
        try fm.moveItem(at: source, to: temp)
        do {
            try fm.moveItem(at: temp, to: destination)
        } catch {
            try? fm.moveItem(at: temp, to: source)
            throw error
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        let key = ObjectIdentifier(download)
        namings.removeValue(forKey: key)?.cancel()
        let name = destinations.removeValue(forKey: key)?.lastPathComponent ?? "Download"
        onFail(name, error)
    }

    /// A safe file name in `directory` that doesn't replace an earlier download and fits APFS's 255-byte limit.
    nonisolated static func availableURL(for suggested: String, in directory: URL, exists: (URL) -> Bool = { FileManager.default.fileExists(atPath: $0.path(percentEncoded: false)) }) -> URL {
        var name = suggested
            .replacingOccurrences(of: "/", with: "-")
            .replacingOccurrences(of: ":", with: "-")
            .trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
        if name.isEmpty { name = "Download" }
        let (stem, suffix) = AuxNaming.splitFilename(name)
        let candidate = directory.appending(path: clampedFilename(stem: stem, suffix: suffix))
        guard exists(candidate) else { return candidate }
        for n in 2... {
            let next = directory.appending(path: clampedFilename(stem: stem, suffix: " \(n)\(suffix)"))
            if !exists(next) { return next }
        }
        return candidate
    }

    nonisolated static func clampedFilename(stem: String, suffix: String, maxBytes: Int = 255) -> String {
        let effectiveSuffix: String
        let effectiveStem: String
        if suffix.utf8.count >= maxBytes {
            effectiveStem = stem + suffix
            effectiveSuffix = ""
        } else {
            effectiveStem = stem
            effectiveSuffix = suffix
        }
        let stemBudget = max(1, maxBytes - effectiveSuffix.utf8.count)
        let clampedStem = truncateUTF8(effectiveStem, to: stemBudget)
        let finalStem = clampedStem.isEmpty ? "Download" : clampedStem
        let combined = finalStem + effectiveSuffix
        return combined.utf8.count <= maxBytes ? combined : truncateUTF8(combined, to: maxBytes)
    }

    private nonisolated static func truncateUTF8(_ text: String, to maxBytes: Int) -> String {
        guard text.utf8.count > maxBytes else { return text }
        var used = 0
        var result = ""
        for ch in text {
            let bytes = ch.utf8.count
            if used + bytes > maxBytes { break }
            result.append(ch)
            used += bytes
        }
        return result.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// The steps Text Size moves through, as Safari offers them.
enum PageZoom {
    static let levels: [Double] = [0.5, 0.75, 0.85, 1, 1.15, 1.25, 1.5, 1.75, 2, 2.5, 3]

    static func step(_ zoom: Double, by offset: Int) -> Double {
        let index = levels.firstIndex { $0 >= zoom - 0.001 } ?? levels.count - 1
        return levels[min(max(index + offset, 0), levels.count - 1)]
    }
}
