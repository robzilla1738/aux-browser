import AuxRemote
import Foundation
import ImageIO
import Testing
import UIKit
import UniformTypeIdentifiers
@testable import Aux

/// Picked photos and files, made ready for a Mac chat.
@MainActor
struct RemoteAttachmentTests {
    private func folder() throws -> URL {
        let folder = FileManager.default.temporaryDirectory.appending(path: "attachment-tests/\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder
    }

    /// A small picture written as `type`, as the photo picker would hand it over.
    private func picture(_ name: String, as type: UTType) throws -> URL {
        let file = try folder().appending(path: name)
        let image = UIGraphicsImageRenderer(size: CGSize(width: 64, height: 48)).image { context in
            UIColor.systemTeal.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 64, height: 48))
        }
        let destination = try #require(CGImageDestinationCreateWithURL(file as CFURL, type.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(destination, try #require(image.cgImage), nil)
        #expect(CGImageDestinationFinalize(destination))
        return file
    }

    @Test func aPickedFileIsCopiedWithItsNameTypeAndSize() async throws {
        let original = try folder().appending(path: "Site notes (draft).md")
        try Data("# Notes\n".utf8).write(to: original)
        let attachment = try await AttachmentFile.copy(of: original)
        #expect(attachment.name == "Site notes (draft).md")
        #expect(attachment.mimeType == "text/markdown")
        #expect(attachment.size == 8)
        #expect(attachment.thumbnail == nil)
        #expect(attachment.file != original)
        #expect(try Data(contentsOf: attachment.file) == Data("# Notes\n".utf8))
        AttachmentFile.discard(attachment)
        #expect(!FileManager.default.fileExists(atPath: attachment.file.path(percentEncoded: false)))
    }

    @Test func aFileOverTheCapIsRefusedInASentence() async throws {
        let big = try folder().appending(path: "Site walkthrough.mov")
        #expect(FileManager.default.createFile(atPath: big.path(percentEncoded: false), contents: nil))
        let handle = try FileHandle(forWritingTo: big)
        try handle.truncate(atOffset: UInt64(RemoteControl.fileCap) + 1)
        try handle.close()
        do {
            _ = try await AttachmentFile.copy(of: big)
            Issue.record("expected a refusal")
        } catch {
            #expect(error.localizedDescription == "“Site walkthrough.mov” is over 100 MB, the most your Mac takes from here.")
        }
    }

    @Test func aPhotoTheMacsModelsTakeStaysAsItIs() throws {
        let png = try picture("IMG_0042.png", as: .png)
        #expect(try AttachmentFile.common(png) == png)
        let attachment = try AttachmentFile.attachment(for: png)
        #expect(attachment.mimeType == "image/png")
        #expect(attachment.thumbnail != nil)
    }

    @Test(arguments: ["heic", "tiff"])
    func anyOtherPhotoBecomesAJPEGUnderItsOwnName(format: String) throws {
        let type = try #require(UTType(filenameExtension: format))
        let photo = try picture("IMG_0043.\(format.uppercased())", as: type)
        let jpeg = try AttachmentFile.common(photo)
        #expect(jpeg.lastPathComponent == "IMG_0043.jpg")
        #expect(!FileManager.default.fileExists(atPath: photo.path(percentEncoded: false)))
        let source = try #require(CGImageSourceCreateWithURL(jpeg as CFURL, nil))
        #expect(CGImageSourceGetType(source) as String? == UTType.jpeg.identifier)
        #expect(try AttachmentFile.attachment(for: jpeg).mimeType == "image/jpeg")
    }

    @Test func whatIsPickedWaitsUntilItIsRemovedOrTheChatChanges() async throws {
        let notes = try folder().appending(path: "notes.txt")
        try Data("hello".utf8).write(to: notes)
        let missing = try folder().appending(path: "gone.txt")
        let attachments = RemoteAttachments()
        attachments.add(files: [notes, missing])
        while attachments.preparing > 0 { try await Task.sleep(for: .milliseconds(10)) }
        #expect(attachments.items.map(\.name) == ["notes.txt"])
        #expect(attachments.notice == "“gone.txt” couldn’t be read.")
        #expect(attachments.items[0].preview == RemoteAttachment(id: attachments.items[0].id, name: "notes.txt", mimeType: "text/plain", path: ""))

        let copy = attachments.items[0].file
        attachments.clear()
        #expect(attachments.items.isEmpty)
        #expect(attachments.notice == nil)
        #expect(!FileManager.default.fileExists(atPath: copy.path(percentEncoded: false)))
    }
}
