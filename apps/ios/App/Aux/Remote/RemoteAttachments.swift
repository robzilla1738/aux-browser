import AuxRemote
import ImageIO
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// A photo or file picked for the next message to a Mac chat: a copy in the app's temporary folder, ready to go.
struct PendingAttachment: Identifiable, Equatable, Sendable {
    let id: String
    var name: String
    var mimeType: String
    var size: Int
    /// The copy to send, in a folder of its own that goes when the attachment does.
    var file: URL
    /// A small picture of an image, for its chip.
    var thumbnail: UIImage?
    /// How much of it the Mac has, from 0 to 1.
    var progress = 0.0
    /// Set once the Mac has stored it, so sending again after a failure doesn't upload it twice.
    var stored: RemoteAttachment?

    var isImage: Bool { mimeType.hasPrefix("image/") }
    /// How the message's bubble shows it until the Mac says where it put it.
    var preview: RemoteAttachment { RemoteAttachment(id: id, name: name, mimeType: mimeType, path: "") }
}

/// What's attached to the message being written in a Mac chat. Picked photos and files wait here as copies, go into
/// the chat's folder on the Mac when the message is sent, and leave once it has gone. If it doesn't go, they stay.
@MainActor
@Observable
final class RemoteAttachments {
    private(set) var items: [PendingAttachment] = []
    /// How many picked items are still being copied in.
    private(set) var preparing = 0
    /// Why the last pick left something out, in a sentence.
    private(set) var notice: String?
    /// The send these are going with, from Send until the message has gone or failed. Cancelling it stops the upload.
    var delivery: Task<Void, Never>?
    /// Counts the chats this has been emptied for, so a copy that finishes late doesn't land in the next chat.
    @ObservationIgnored private var chat = 0

    var isSending: Bool { delivery != nil && !items.isEmpty }
    /// A message can go: nothing picked is still being copied in, and the last message isn't still on its way.
    var isReady: Bool { preparing == 0 && !isSending }

    func add(photos: [PhotosPickerItem]) {
        add(photos.map { photo in { try await AttachmentFile.photo(photo) } })
    }

    func add(files: [URL]) {
        add(files.map { file in { try await AttachmentFile.copy(of: file) } })
    }

    private func add(_ picks: [@Sendable () async throws -> PendingAttachment]) {
        let chat = chat
        notice = nil
        preparing += picks.count
        Task {
            for pick in picks {
                let picked: Result<PendingAttachment, any Error>
                do { picked = .success(try await pick()) } catch { picked = .failure(error) }
                guard chat == self.chat else {
                    if let late = try? picked.get() { AttachmentFile.discard(late) }
                    continue
                }
                preparing -= 1
                switch picked {
                case .success(let attachment): items.append(attachment)
                case .failure(let error): notice = error.localizedDescription
                }
            }
        }
    }

    func remove(_ id: String) {
        guard !isSending, let index = items.firstIndex(where: { $0.id == id }) else { return }
        AttachmentFile.discard(items.remove(at: index))
        notice = nil
    }

    /// Empties it: the message went, or the chat it was for is no longer the one on screen.
    func clear() {
        delivery?.cancel()
        delivery = nil
        items.forEach(AttachmentFile.discard)
        items = []
        preparing = 0
        notice = nil
        chat += 1
    }

    func restore(_ files: [PendingAttachment], missing: [String]) {
        clear()
        items = files
        if !missing.isEmpty {
            notice = "Reattach " + missing.map { "“\($0)”" }.joined(separator: ", ") + "."
        }
    }

    /// Puts what the Mac doesn't have yet into the chat's folder, one file after another → the attachments as it stored them.
    func upload(to session: String, host: String, with client: RemoteControl) async throws -> [RemoteAttachment] {
        for item in items where item.stored == nil {
            let id = item.id
            let stored = try await client.upload(item.file, name: item.name, mimeType: item.mimeType, to: session, host: host) { received in
                Task { @MainActor in self.update(id) { $0.progress = max($0.progress, Double(received) / Double(max(item.size, 1))) } }
            }
            update(id) {
                $0.progress = 1
                $0.stored = stored
            }
        }
        return items.compactMap(\.stored)
    }

    private func update(_ id: String, _ change: (inout PendingAttachment) -> Void) {
        guard let index = items.firstIndex(where: { $0.id == id }) else { return }
        change(&items[index])
    }
}

/// Makes the copies, off the main actor. A picked file can only be read while its security-scoped access is held, and
/// a photo's file only while the picker hands it over, so each is copied into the app's temporary folder there and then.
enum AttachmentFile {
    struct Refusal: LocalizedError {
        var errorDescription: String?
    }

    static func copy(of file: URL, maxBytes: Int = RemoteControl.fileCap) async throws -> PendingAttachment {
        let name = file.lastPathComponent
        let scoped = file.startAccessingSecurityScopedResource()
        defer { if scoped { file.stopAccessingSecurityScopedResource() } }
        var copied: Result<URL, any Error> = .failure(CocoaError(.fileReadUnknown))
        // Coordinated, so a file still in iCloud is brought down first.
        NSFileCoordinator().coordinate(readingItemAt: file, error: nil) { readable in
            copied = Result {
                let values = try readable.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
                guard values.isRegularFile == true else { throw Refusal(errorDescription: "“\(name)” is a folder. Attach the files in it instead.") }
                guard let size = values.fileSize, size <= maxBytes else { throw tooBig(name, maxBytes: maxBytes) }
                let copy = try newFolder().appending(path: name)
                try FileManager.default.copyItem(at: readable, to: copy)
                return copy
            }
        }
        do {
            return try attachment(for: try copied.get())
        } catch let refusal as Refusal {
            throw refusal
        } catch {
            throw Refusal(errorDescription: "“\(name)” couldn’t be read.")
        }
    }

    static func photo(_ item: PhotosPickerItem, maxBytes: Int = RemoteControl.fileCap) async throws -> PendingAttachment {
        guard let picked = try? await item.loadTransferable(type: PickedPhoto.self) else { throw Refusal(errorDescription: "That photo couldn’t be read.") }
        do {
            return try attachment(for: try common(picked.file, maxBytes: maxBytes))
        } catch {
            try? FileManager.default.removeItem(at: picked.file.deletingLastPathComponent())
            throw error as? Refusal ?? Refusal(errorDescription: "“\(picked.file.lastPathComponent)” couldn’t be read.")
        }
    }

    static func restore(_ source: URL, as metadata: SavedPrompt.File) throws -> PendingAttachment {
        let resources = try source.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard resources.isRegularFile == true, resources.isSymbolicLink != true, resources.fileSize == metadata.size,
              !metadata.name.isEmpty, metadata.name != ".", metadata.name != "..",
              metadata.name == URL(fileURLWithPath: metadata.name).lastPathComponent else {
            throw CocoaError(.fileReadCorruptFile)
        }
        let folder = try newFolder()
        do {
            let file = folder.appending(path: metadata.name)
            try FileManager.default.copyItem(at: source, to: file)
            var restored = try attachment(for: file)
            restored.mimeType = metadata.mimeType
            return restored
        } catch {
            try? FileManager.default.removeItem(at: folder)
            throw error
        }
    }

    static func discard(_ attachment: PendingAttachment) {
        try? FileManager.default.removeItem(at: attachment.file.deletingLastPathComponent())
    }

    /// The type's MIME name. Markdown goes by its registered name, text/markdown (RFC 7763), which some iOS versions
    /// still give as text/x-markdown.
    static func mimeType(of type: UTType?) -> String {
        let name = type?.preferredMIMEType ?? "application/octet-stream"
        return name == "text/x-markdown" ? "text/markdown" : name
    }

    static func attachment(for file: URL) throws -> PendingAttachment {
        guard let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize else { throw CocoaError(.fileReadUnknown) }
        let type = UTType(filenameExtension: file.pathExtension)
        var attachment = PendingAttachment(id: UUID().uuidString, name: file.lastPathComponent, mimeType: mimeType(of: type),
                                           size: size, file: file)
        if type?.conforms(to: .image) == true, let source = CGImageSourceCreateWithURL(file as CFURL, nil), let small = picture(of: source, side: 96) {
            attachment.thumbnail = UIImage(cgImage: small)
        }
        return attachment
    }

    /// A photo as a file the Mac's models take: PNG, JPEG, GIF and WebP (the desktop's engine/attachment-images.ts) stay
    /// as they are, and anything else, like the camera's HEIC, becomes a JPEG. One over the cap is made smaller until it fits.
    static func common(_ photo: URL, maxBytes: Int = RemoteControl.fileCap) throws -> URL {
        let type = UTType(filenameExtension: photo.pathExtension)
        let size = try photo.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        if [UTType.png, .jpeg, .gif, .webP].contains(where: { type?.conforms(to: $0) == true }), size <= maxBytes { return photo }
        guard let source = CGImageSourceCreateWithURL(photo as CFURL, nil) else { throw CocoaError(.fileReadCorruptFile) }
        let folder = photo.deletingLastPathComponent()
        let draft = folder.appending(path: "\(UUID().uuidString).jpg")
        for side in [nil, 4096, 2048] as [Int?] {
            try? FileManager.default.removeItem(at: draft)
            guard let jpeg = CGImageDestinationCreateWithURL(draft as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else { throw CocoaError(.fileWriteUnknown) }
            let quality = [kCGImageDestinationLossyCompressionQuality: 0.9] as CFDictionary
            if let side {
                guard let smaller = picture(of: source, side: side) else { throw CocoaError(.fileReadCorruptFile) }
                CGImageDestinationAddImage(jpeg, smaller, quality)
            } else {
                CGImageDestinationAddImageFromSource(jpeg, source, 0, quality)
            }
            guard CGImageDestinationFinalize(jpeg) else { throw CocoaError(.fileWriteUnknown) }
            guard try draft.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? .max <= maxBytes else { continue }
            try FileManager.default.removeItem(at: photo)
            let named = folder.appending(path: photo.deletingPathExtension().lastPathComponent + ".jpg")
            try FileManager.default.moveItem(at: draft, to: named)
            return named
        }
        throw tooBig(photo.lastPathComponent, maxBytes: maxBytes)
    }

    /// The picture drawn upright, its longer side no more than `side` pixels.
    private static func picture(of source: CGImageSource, side: Int) -> CGImage? {
        CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: side,
        ] as CFDictionary)
    }

    fileprivate static func newFolder() throws -> URL {
        let folder = FileManager.default.temporaryDirectory.appending(path: "attachments/\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder
    }

    private static func tooBig(_ name: String, maxBytes: Int) -> Refusal {
        Refusal(errorDescription: "“\(name)” is over \(maxBytes / 1_048_576) MB, the most your Mac takes from here.")
    }
}

/// A picked photo as a file, under the name it has in the library.
private struct PickedPhoto: Transferable {
    let file: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .image) { received in
            let copy = try AttachmentFile.newFolder().appending(path: received.file.lastPathComponent)
            try FileManager.default.copyItem(at: received.file, to: copy)
            return PickedPhoto(file: copy)
        }
    }
}
