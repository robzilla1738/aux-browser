import Foundation

/// Aux Link framing: a big-endian `UInt32` length, then that many payload bytes (1 byte to 8 MiB).
struct LinkFrameCodec: Sendable {
    static let maxFrameLength = 8 * 1024 * 1024

    private var buffer = Data()

    var bufferedByteCount: Int { buffer.count }

    mutating func append(_ bytes: Data) {
        buffer.append(bytes)
    }

    /// The next complete frame, or nil until more bytes arrive.
    mutating func nextFrame() throws -> Data? {
        guard buffer.count >= 4 else { return nil }
        let start = buffer.startIndex
        let length = buffer[start ..< start + 4].reduce(0) { $0 << 8 | Int($1) }
        guard length > 0, length <= Self.maxFrameLength else { throw LinkProtocolError.badFrameLength(length) }
        guard buffer.count >= 4 + length else { return nil }
        let frame = Data(buffer[start + 4 ..< start + 4 + length])
        buffer = Data(buffer[(start + 4 + length)...])
        return frame
    }

    static func frame(_ payload: Data) throws -> Data {
        guard !payload.isEmpty, payload.count <= maxFrameLength else { throw LinkProtocolError.badFrameLength(payload.count) }
        var length = UInt32(payload.count).bigEndian
        var frame = Data(bytes: &length, count: 4)
        frame.append(payload)
        return frame
    }
}
