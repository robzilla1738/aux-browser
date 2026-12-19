import Foundation

typealias JSON = [String: Any]

/// The only writer of stdout in observer mode: one JSON object per line, from one serial queue.
enum Output {
    private static let queue = DispatchQueue(label: "dev.aux.computer-use.output")

    // Only the output queue touches disconnected. Delegates register before
    // sending their first line and own shutdown on the main thread.
    private static var disconnected = false
    static var onDisconnect: (() -> Void)?

    static func send(_ type: String, _ fields: JSON = [:]) {
        var line = fields
        line["type"] = type
        guard let data = encode(line) else { return }
        queue.async {
            guard !disconnected, !writeLine(data) else { return }
            disconnected = true
            DispatchQueue.main.async { onDisconnect?() }
        }
    }

    @discardableResult
    static func writeLine(_ data: Data) -> Bool {
        writeAll(data + Data([0x0A]), to: STDOUT_FILENO)
    }

    /// Foundation file handles can raise an Objective-C exception for EPIPE.
    /// Both streams use write(2), without logging recursively on write failure.
    @discardableResult
    static func writeAll(_ data: Data, to fd: Int32,
                         writer: (Int32, UnsafeRawPointer, Int) -> Int = Darwin.write) -> Bool {
        data.withUnsafeBytes { buffer in
            guard let start = buffer.baseAddress else { return true }
            var offset = 0
            while offset < buffer.count {
                let written = writer(fd, start + offset, buffer.count - offset)
                if written < 0 && errno == EINTR { continue }
                guard written > 0 else { return false }
                offset += written
            }
            return true
        }
    }

    /// Waits for every queued line to reach stdout (before exit).
    static func flush() { queue.sync {} }

    static func encode(_ object: Any) -> Data? {
        guard JSONSerialization.isValidJSONObject(object) else { return nil }
        return try? JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes])
    }

    static func log(_ message: String) {
        writeAll(Data("aux-computer-use: \(message)\n".utf8), to: STDERR_FILENO)
    }
}

func nowMs() -> Double { (Date().timeIntervalSince1970 * 1000).rounded() }
