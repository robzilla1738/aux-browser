import Foundation

/// One server-sent event.
public struct SSEEvent: Sendable, Equatable {
    /// The `event:` field, or nil for the default "message" type.
    public var event: String?
    /// All `data:` lines joined with "\n".
    public var data: String
    /// The last `id:` seen on the stream.
    public var id: String?

    public init(event: String? = nil, data: String, id: String? = nil) {
        self.event = event
        self.data = data
        self.id = id
    }
}

/// Incremental `text/event-stream` parser following the WHATWG rules: LF, CR or CRLF line
/// endings, `:` comments, multi-line `data:`, and dispatch on a blank line. Feed it bytes as
/// they arrive; a line split across chunks (or a UTF-8 character split across them) is fine.
public struct SSEParser: Sendable {
    private var line: [UInt8] = []
    private var lastWasCR = false
    private var atStreamStart = true
    private var eventName: String?
    private var dataLines: [String] = []
    private var lastEventID: String?

    public init() {}

    /// Feeds one byte; returns an event when this byte completes one.
    public mutating func push(_ byte: UInt8) -> SSEEvent? {
        switch byte {
        case 0x0A:
            if lastWasCR {
                lastWasCR = false
                return nil
            }
            return endLine()
        case 0x0D:
            lastWasCR = true
            return endLine()
        default:
            lastWasCR = false
            line.append(byte)
            return nil
        }
    }

    public mutating func push(_ bytes: some Sequence<UInt8>) -> [SSEEvent] {
        var events: [SSEEvent] = []
        for byte in bytes {
            if let event = push(byte) { events.append(event) }
        }
        return events
    }

    public mutating func push(_ text: String) -> [SSEEvent] {
        push(text.utf8)
    }

    /// Call at end of stream. The spec drops an event that isn't followed by a blank line,
    /// but some providers close the connection right after the last `data:` line, so it's dispatched.
    public mutating func finish() -> SSEEvent? {
        if !line.isEmpty, let event = endLine() { return event }
        lastWasCR = false
        return dispatch()
    }

    /// Parses a complete body.
    public static func events(in text: String) -> [SSEEvent] {
        var parser = SSEParser()
        var events = parser.push(text)
        if let last = parser.finish() { events.append(last) }
        return events
    }

    private mutating func endLine() -> SSEEvent? {
        defer { line.removeAll(keepingCapacity: true) }
        var bytes = line[...]
        if atStreamStart {
            atStreamStart = false
            if bytes.starts(with: [0xEF, 0xBB, 0xBF]) { bytes = bytes.dropFirst(3) }
        }
        if bytes.isEmpty { return dispatch() }
        if bytes.first == UInt8(ascii: ":") { return nil }

        let text = String(decoding: bytes, as: UTF8.self)
        let field: Substring
        var value: Substring
        if let colon = text.firstIndex(of: ":") {
            field = text[..<colon]
            value = text[text.index(after: colon)...]
            if value.first == " " { value = value.dropFirst() }
        } else {
            field = text[...]
            value = ""
        }

        switch field {
        case "data": dataLines.append(String(value))
        case "event": eventName = String(value)
        case "id" where !value.contains("\0"): lastEventID = String(value)
        default: break
        }
        return nil
    }

    private mutating func dispatch() -> SSEEvent? {
        defer {
            dataLines.removeAll()
            eventName = nil
        }
        guard !dataLines.isEmpty, dataLines != [""] else { return nil }
        let name = eventName.flatMap { $0.isEmpty ? nil : $0 }
        return SSEEvent(event: name, data: dataLines.joined(separator: "\n"), id: lastEventID)
    }
}
