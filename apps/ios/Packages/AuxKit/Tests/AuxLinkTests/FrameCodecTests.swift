import Foundation
import Testing
@testable import AuxLink

@Suite struct FrameCodecTests {
    @Test func splitsFramesFedOneByteAtATime() throws {
        let stream = try ["one", "two", "three"].map { try LinkFrameCodec.frame(Data($0.utf8)) }.reduce(Data(), +)
        var codec = LinkFrameCodec()
        var frames: [String] = []
        for byte in stream {
            codec.append(Data([byte]))
            while let frame = try codec.nextFrame() { frames.append(String(decoding: frame, as: UTF8.self)) }
        }
        #expect(frames == ["one", "two", "three"])
        #expect(codec.bufferedByteCount == 0)
    }

    @Test func keepsAPartialTrailingFrame() throws {
        let first = try LinkFrameCodec.frame(Data("first".utf8))
        let second = try LinkFrameCodec.frame(Data("second".utf8))
        var codec = LinkFrameCodec()
        codec.append(first + second.prefix(6))
        #expect(try codec.nextFrame() == Data("first".utf8))
        #expect(try codec.nextFrame() == nil)
        codec.append(second.dropFirst(6))
        #expect(try codec.nextFrame() == Data("second".utf8))
        #expect(try codec.nextFrame() == nil)
    }

    @Test func reassemblesLargeFramesFromChunks() throws {
        let payload = Data.random(count: 1_000_000)
        let frame = try LinkFrameCodec.frame(payload)
        var codec = LinkFrameCodec()
        var result: Data?
        for offset in stride(from: 0, to: frame.count, by: 65_536) {
            codec.append(frame[offset ..< min(offset + 65_536, frame.count)])
            if let next = try codec.nextFrame() { result = next }
        }
        #expect(result == payload)
    }

    @Test func rejectsBadLengths() throws {
        var empty = LinkFrameCodec()
        empty.append(Data([0, 0, 0, 0]))
        #expect(throws: LinkProtocolError.badFrameLength(0)) { try empty.nextFrame() }

        var huge = LinkFrameCodec()
        huge.append(Data([0, 0x80, 0, 1]))
        #expect(throws: LinkProtocolError.badFrameLength(8 * 1024 * 1024 + 1)) { try huge.nextFrame() }

        #expect(throws: LinkProtocolError.self) { try LinkFrameCodec.frame(Data()) }
        #expect(throws: LinkProtocolError.self) { try LinkFrameCodec.frame(Data(count: LinkFrameCodec.maxFrameLength + 1)) }
        #expect(try LinkFrameCodec.frame(Data(count: LinkFrameCodec.maxFrameLength)).count == LinkFrameCodec.maxFrameLength + 4)
    }
}
