import Foundation

/// Public title, server and ordinary tool output already present in the chat. The Mac keeps the actual app route.
public struct RemoteMcpAppReceipt: Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String
    public let server: String
    public let text: String

    init?(id: String, details: JSONValue?) {
        guard !id.isEmpty, id.utf8.count <= 512, let app = details?["mcpApp"],
              let title = app["title"]?.text, let server = app["server"]?.string,
              !server.isEmpty, server.utf8.count <= 256,
              let result = app["result"], result["isError"]?.bool != true,
              let content = result["content"]?.array else { return nil }
        self.id = id
        self.title = String(title.prefix(128))
        self.server = server
        let lines = content.compactMap { part in part["type"]?.string == "text" ? part["text"]?.text : nil }
        if lines.isEmpty, let structured = result["structuredContent"], !structured.isNull {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
            self.text = (try? encoder.encode(structured)).map { String(decoding: $0, as: UTF8.self) } ?? ""
        } else {
            self.text = lines.joined(separator: "\n\n")
        }
    }
}

public struct RemoteMcpAppCSP: Sendable, Equatable {
    public let resourceDomains: [String]
    public let connectDomains: [String]

    public init(resourceDomains: [String] = [], connectDomains: [String] = []) {
        self.resourceDomains = resourceDomains
        self.connectDomains = connectDomains
    }

    init?(json: JSONValue?) {
        guard let object = json?.object else { return nil }
        let resources = (object["resourceDomains"]?.array ?? []).compactMap(\.string).prefix(128).map { $0 }
        let connects = (object["connectDomains"]?.array ?? []).compactMap(\.string).prefix(128).map { $0 }
        guard !resources.isEmpty || !connects.isEmpty else { return nil }
        self.resourceDomains = resources
        self.connectDomains = connects
    }
}

public struct RemoteMcpAppDocument: Sendable {
    public let html: String
    public let input: JSONValue
    public let result: JSONValue
    public let tool: JSONValue
    public let csp: RemoteMcpAppCSP?

    public init(html: String, input: JSONValue, result: JSONValue, tool: JSONValue, csp: RemoteMcpAppCSP? = nil) {
        self.html = html
        self.input = input
        self.result = result
        self.tool = tool
        self.csp = csp
    }
}

public struct RemoteMcpAppApproval: Sendable {
    public let ticket: UUID
    public let server: String
    public let name: String
    public let arguments: JSONValue

    public init(ticket: UUID, server: String, name: String, arguments: JSONValue) {
        self.ticket = ticket
        self.server = server
        self.name = name
        self.arguments = arguments
    }
}

/// One app result in a single chat on the paired Mac. The server is resolved against the receipt on the Mac.
public struct RemoteMcpApp: Sendable {
    let client: RemoteControl
    let host: String
    let session: String
    let receipt: RemoteMcpAppReceipt

    public init(client: RemoteControl, host: String, session: String, receipt: RemoteMcpAppReceipt) {
        self.client = client
        self.host = host
        self.session = session
        self.receipt = receipt
    }

    public func open() async throws -> RemoteMcpAppDocument {
        let value = try await call("mcp.app.open")
        guard value["server"]?.string == receipt.server, let html = value["html"]?.string,
              !html.isEmpty, html.utf8.count <= 32 * 1024 * 1024,
              let input = value["input"], let result = value["result"], let tool = value["tool"],
              input.object != nil, result.object != nil, tool.object != nil else { throw Self.badResponse }
        return RemoteMcpAppDocument(html: html, input: input, result: result, tool: tool, csp: RemoteMcpAppCSP(json: value["csp"]))
    }

    public func read(_ uri: String) async throws -> JSONValue {
        try await call("mcp.app.read", extra: ["uri": .string(uri)])
    }

    public func prepare(name: String, arguments: JSONValue) async throws -> RemoteMcpAppApproval {
        let value = try await call("mcp.app.prepare", extra: ["name": .string(name), "arguments": arguments])
        guard let ticket = value["ticket"]?.string.flatMap(UUID.init(uuidString:)), value["server"]?.string == receipt.server,
              value["name"]?.string == name, let approved = value["arguments"], approved == arguments else { throw Self.badResponse }
        return RemoteMcpAppApproval(ticket: ticket, server: receipt.server, name: name, arguments: approved)
    }

    public func decide(_ approval: RemoteMcpAppApproval, allow: Bool) async throws -> JSONValue {
        try await call("mcp.app.decide", extra: ["ticket": .string(approval.ticket.uuidString.lowercased()), "allow": .bool(allow)], selectsTool: false)
    }

    private func call(_ method: String, extra: [String: JSONValue] = [:], selectsTool: Bool = true) async throws -> JSONValue {
        var input = extra
        input["sessionId"] = .string(session)
        if selectsTool { input["toolCallId"] = .string(receipt.id) }
        return try await client.sealedCall(method, host: host, input: .object(input))
    }

    private static var badResponse: RemoteError {
        RemoteError(code: "BAD_RESPONSE", message: "Your Mac sent an unexpected MCP app response.")
    }
}
