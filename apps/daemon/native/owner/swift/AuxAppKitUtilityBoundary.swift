import AppKit
import ImageIO
import QuickLookThumbnailing

final class AuxAppKitUtilityBoundary: AuxUtilitySystem {
    let custody: AuxOSJobCustody

    init(custody: AuxOSJobCustody) {
        self.custody = custody
    }

    private func read<T>(_ work: () -> T) -> T? {
        guard let token = custody.begin(.systemRead) else { return nil }
        defer { token.complete() }
        return token.performIfAdmitted(work)
    }

    private func save(_ work: () throws -> Void) -> Bool {
        guard let token = custody.begin(.imageWrite) else { return false }
        defer { token.complete() }
        return (try? token.withWrite(work)) != nil
    }

    func exists(_ path: String) -> Bool {
        read { FileManager.default.fileExists(atPath: path) } ?? false
    }

    func prepare(_ directory: URL) {
        _ = save {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        }
    }

    func lookup(_ bundleID: String) -> URL? {
        read { NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID) } ?? nil
    }

    func handlers(for file: URL) -> (preferred: URL?, candidates: [URL]) {
        let preferred = read { NSWorkspace.shared.urlForApplication(toOpen: file) } ?? nil
        let candidates = read { NSWorkspace.shared.urlsForApplications(toOpen: file) } ?? []
        return (preferred, candidates)
    }

    func label(for application: URL) -> String {
        let fallback = application.deletingPathExtension().lastPathComponent
        return read {
            let bundle = Bundle(url: application)
            return (bundle?.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)
                ?? (bundle?.object(forInfoDictionaryKey: "CFBundleName") as? String)
                ?? fallback
        } ?? fallback
    }

    func icon(for application: URL, directory: URL) -> String? {
        guard let key = read({
            Bundle(url: application)?.bundleIdentifier ?? application.deletingPathExtension().lastPathComponent
        }) else { return nil }
        let name = key.replacingOccurrences(of: "/", with: "_")
        let destination = directory.appendingPathComponent(name + ".png")
        if !exists(destination.path) {
            _ = finderIcon(application, points: 32, output: destination)
        }
        return exists(destination.path) ? destination.path : nil
    }

    func copy(_ file: URL) -> Bool {
        guard let token = custody.begin(.clipboard) else { return false }
        defer { token.complete() }
        return token.withWrite {
            let board = NSPasteboard.general
            board.clearContents()
            return board.writeObjects([file as NSURL])
        } ?? false
    }

    private enum OpenResult {
        case success
        case failure(String)
    }

    func open(_ file: URL, application: URL) -> String? {
        let result = AuxUtilityCompletion<OpenResult>.request(in: custody, kind: .openWith, timeout: 5) { pending in
            NSWorkspace.shared.open([file], withApplicationAt: application, configuration: .init()) { _, error in
                pending.finish(error.map { .failure($0.localizedDescription) } ?? .success)
            }
        }
        switch result {
        case .failure(let message): return message
        case .success: return nil
        case nil: return "Timed out opening file with application"
        }
    }

    func render(_ file: URL, thumbnail: URL, icon: URL) -> (thumbnail: Bool, icon: Bool) {
        let madeThumbnail = generate(file, at: thumbnail, points: 256, asIcon: false, type: .thumbnail)
        let madeIcon = generate(file, at: icon, points: 128, asIcon: true, type: .thumbnail)
            || generate(file, at: icon, points: 128, asIcon: true, type: .icon)
            || finderIcon(file, points: 128, output: icon)
        return (madeThumbnail, madeIcon)
    }

    private func generate(_ file: URL, at output: URL, points: CGFloat, asIcon: Bool,
                          type: QLThumbnailGenerator.Request.RepresentationTypes) -> Bool {
        let request = QLThumbnailGenerator.Request(fileAt: file, size: CGSize(width: points, height: points),
                                                  scale: 2, representationTypes: type)
        request.iconMode = asIcon
        return AuxUtilityCompletion<Bool>.request(in: custody, kind: .quickLook, timeout: 3, cancel: {
            QLThumbnailGenerator.shared.cancel(request)
        }) { pending in
            QLThumbnailGenerator.shared.generateBestRepresentation(for: request) { result, _ in
                guard let image = result?.cgImage else { return pending.finish(false) }
                let written = pending.write { Self.write(image, to: output) }
                pending.finish(written)
            }
        } ?? false
    }

    private func finderIcon(_ file: URL, points: Int, output: URL) -> Bool {
        guard let image = read({ NSWorkspace.shared.icon(forFile: file.path) }) else { return false }
        return save { try Self.write(image, points: points, to: output) }
    }

    private static func write(_ image: CGImage, to output: URL) -> Bool {
        let buffer = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(buffer, "public.png" as CFString, 1, nil)
        else { return false }
        CGImageDestinationAddImage(destination, image, nil)
        guard CGImageDestinationFinalize(destination) else { return false }
        do {
            try persist(buffer as Data, to: output)
            return true
        } catch {
            return false
        }
    }

    private static func write(_ image: NSImage, points: Int, to output: URL) throws {
        let side = 2 * points
        let size = NSSize(width: points, height: points)
        guard let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: side, pixelsHigh: side,
                                           bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true,
                                           isPlanar: false, colorSpaceName: .deviceRGB,
                                           bytesPerRow: 0, bitsPerPixel: 0) else {
            throw CocoaError(.fileWriteUnknown)
        }
        bitmap.size = size
        guard let context = NSGraphicsContext(bitmapImageRep: bitmap) else {
            throw CocoaError(.fileWriteUnknown)
        }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = context
        context.imageInterpolation = .high
        image.draw(in: NSRect(origin: .zero, size: size))
        NSGraphicsContext.restoreGraphicsState()
        guard let bytes = bitmap.representation(using: .png, properties: [:]) else {
            throw CocoaError(.fileWriteUnknown)
        }
        try persist(bytes, to: output)
    }

    private static func persist(_ data: Data, to destination: URL) throws {
        try FileManager.default.createDirectory(at: destination.deletingLastPathComponent(),
                                                withIntermediateDirectories: true)
        try data.write(to: destination, options: .atomic)
    }
}
