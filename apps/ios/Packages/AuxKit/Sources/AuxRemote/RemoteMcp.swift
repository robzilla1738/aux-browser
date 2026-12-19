import Foundation

/// A CLI config source that also declares an MCP server with the same name/command/URL (`mcp.chatServers` duplicates).
public struct RemoteMcpCliDuplicateSource: Sendable, Equatable, Hashable {
    public var cliID: String
    public var label: String
    public var configPath: String?
    public var serverName: String?
    public var matchBy: String?

    public init(cliID: String, label: String, configPath: String? = nil, serverName: String? = nil, matchBy: String? = nil) {
        self.cliID = cliID
        self.label = label
        self.configPath = configPath
        self.serverName = serverName
        self.matchBy = matchBy
    }

    public init?(json: JSONValue) {
        guard let cliID = json["cliId"]?.text ?? json["cliID"]?.text, !cliID.isEmpty else { return nil }
        self.init(
            cliID: cliID,
            label: json["label"]?.text ?? RemoteProviders.name(for: cliID),
            configPath: json["configPath"]?.text,
            serverName: json["serverName"]?.text ?? json["cliServerName"]?.text,
            matchBy: json["matchBy"]?.text
        )
    }
}

/// One MCP server entry in a chat's per-chat toggle list (`mcp.chatServers` / `mcp.setChatServers`).
public struct RemoteMcpServerToggle: Sendable, Equatable, Hashable, Identifiable {
    public var name: String
    public var on: Bool
    public var duplicateInCli: Bool
    public var cliSources: [RemoteMcpCliDuplicateSource]

    public var id: String { name }

    public init(name: String, on: Bool, duplicateInCli: Bool = false, cliSources: [RemoteMcpCliDuplicateSource] = []) {
        self.name = name
        self.on = on
        self.duplicateInCli = duplicateInCli || !cliSources.isEmpty
        self.cliSources = cliSources
    }

    public init?(json: JSONValue) {
        guard let name = json["name"]?.text, !name.isEmpty else { return nil }
        let sources = (json["cliSources"]?.array ?? []).compactMap(RemoteMcpCliDuplicateSource.init(json:))
        self.init(
            name: name,
            on: json["on"]?.bool ?? true,
            duplicateInCli: json["duplicateInCli"]?.bool ?? !sources.isEmpty,
            cliSources: sources
        )
    }

    /// Quiet human summary of CLI configs duplicating this server (e.g. "Also in Claude Code").
    public var duplicateHint: String? {
        guard duplicateInCli else { return nil }
        let labels = Array(Set(cliSources.map(\.label))).sorted()
        if labels.isEmpty { return "Also configured in CLI" }
        return "Also in " + labels.joined(separator: ", ")
    }
}

/// Per-chat MCP server availability, toggles, and CLI duplicate detection (`mcp.chatServers`).
public struct RemoteChatMcpServers: Sendable, Equatable {
    public var reaches: Bool
    public var own: Bool
    public var inProject: Bool
    public var cliID: String?
    public var servers: [RemoteMcpServerToggle]

    public init(reaches: Bool = true, own: Bool = false, inProject: Bool = false, cliID: String? = nil,
                servers: [RemoteMcpServerToggle] = []) {
        self.reaches = reaches
        self.own = own
        self.inProject = inProject
        self.cliID = cliID
        self.servers = servers
    }

    public init?(json: JSONValue) {
        guard case .object = json else { return nil }
        let duplicatesByServer: [String: [RemoteMcpCliDuplicateSource]] = (json["duplicates"]?.array ?? []).reduce(into: [:]) { acc, item in
            guard let name = item["name"]?.text, let source = RemoteMcpCliDuplicateSource(json: item) else { return }
            acc[name, default: []].append(source)
        }
        let parsedServers: [RemoteMcpServerToggle] = (json["servers"]?.array ?? []).compactMap { item in
            guard var entry = RemoteMcpServerToggle(json: item) else { return nil }
            if entry.cliSources.isEmpty, let matched = duplicatesByServer[entry.name], !matched.isEmpty {
                entry.cliSources = matched
                entry.duplicateInCli = true
            }
            return entry
        }
        self.init(
            reaches: json["reaches"]?.bool ?? true,
            own: json["own"]?.bool ?? false,
            inProject: json["inProject"]?.bool ?? false,
            cliID: json["cliId"]?.text,
            servers: parsedServers
        )
    }

    /// Server names currently toggled off (sent as `off` to `mcp.setChatServers`).
    public var disabledNames: [String] {
        servers.filter { !$0.on }.map(\.name)
    }

    public var enabledCount: Int {
        servers.filter(\.on).count
    }

    public var duplicateCount: Int {
        servers.filter(\.duplicateInCli).count
    }
}

/// An MCP resource exposed by a connected MCP server (`mcp.listResources`).
public struct RemoteMcpResource: Sendable, Equatable, Hashable, Identifiable {
    public var server: String
    public var uri: String
    public var name: String
    public var description: String?
    public var mimeType: String?

    public var id: String { "\(server)::\(uri)" }

    public init(server: String, uri: String, name: String, description: String? = nil, mimeType: String? = nil) {
        self.server = server
        self.uri = uri
        self.name = name
        self.description = description
        self.mimeType = mimeType
    }

    public init?(json: JSONValue) {
        guard let uri = json["uri"]?.text, !uri.isEmpty else { return nil }
        let server = json["server"]?.text ?? json["serverName"]?.text ?? "mcp"
        self.init(
            server: server,
            uri: uri,
            name: json["name"]?.text ?? uri,
            description: json["description"]?.text,
            mimeType: json["mimeType"]?.text
        )
    }
}

/// An MCP prompt template exposed by a connected MCP server (`mcp.listPrompts`).
public struct RemoteMcpPrompt: Sendable, Equatable, Hashable, Identifiable {
    public struct Argument: Sendable, Equatable, Hashable {
        public var name: String
        public var description: String?
        public var required: Bool

        public init(name: String, description: String? = nil, required: Bool = false) {
            self.name = name
            self.description = description
            self.required = required
        }

        public init?(json: JSONValue) {
            guard let name = json["name"]?.text, !name.isEmpty else { return nil }
            self.init(name: name, description: json["description"]?.text, required: json["required"]?.bool ?? false)
        }
    }

    public var server: String
    public var name: String
    public var description: String?
    public var arguments: [Argument]

    public var id: String { "\(server)::\(name)" }

    public init(server: String, name: String, description: String? = nil, arguments: [Argument] = []) {
        self.server = server
        self.name = name
        self.description = description
        self.arguments = arguments
    }

    public init?(json: JSONValue) {
        guard let name = json["name"]?.text, !name.isEmpty else { return nil }
        let server = json["server"]?.text ?? json["serverName"]?.text ?? "mcp"
        self.init(
            server: server,
            name: name,
            description: json["description"]?.text,
            arguments: (json["arguments"]?.array ?? []).compactMap(Argument.init(json:))
        )
    }
}

/// Result of `sessions.runMoa` (Mixture-of-Agents synthesis).
public struct RemoteMoaResult: Sendable, Equatable {
    public var answer: String
    public var attribution: [String]

    public init(answer: String, attribution: [String] = []) {
        self.answer = answer
        self.attribution = attribution
    }

    public init(json: JSONValue) {
        answer = json["answer"]?.text ?? json["text"]?.text ?? ""
        func modelLabel(_ item: JSONValue) -> String? {
            if let text = item.text, !text.isEmpty { return text }
            if let display = item["displayName"]?.text, !display.isEmpty { return display }
            let name = item["modelId"]?.text ?? item["model"]?.text
            let provider = item["provider"]?.text
            if let name, let provider { return "\(provider)/\(name)" }
            return name ?? provider
        }
        if let attr = json["attribution"], case .object = attr {
            var labels: [String] = []
            let models = attr["models"]?.array ?? []
            let active = models.filter { $0["status"]?.text != "error" }
            for entry in (active.isEmpty ? models : active) {
                if let label = modelLabel(entry), !labels.contains(label) { labels.append(label) }
            }
            if let synth = attr["synthesizer"], let label = modelLabel(synth), !labels.contains(label) {
                labels.append(label)
            }
            attribution = labels
        } else if let list = json["attribution"]?.array {
            attribution = list.compactMap(modelLabel)
        } else if let text = json["attribution"]?.text, !text.isEmpty {
            attribution = [text]
        } else {
            attribution = []
        }
    }
}

/// Custom slash command discovered in a project or user agent directory (`projects.listAgentFiles`).
public struct RemoteAgentCommand: Sendable, Equatable, Hashable, Identifiable {
    public var name: String
    public var description: String?
    public var source: String?
    public var path: String?
    public var body: String?

    public var id: String { "\(source ?? "cmd")::\(name)" }

    public init(name: String, description: String? = nil, source: String? = nil, path: String? = nil, body: String? = nil) {
        self.name = name
        self.description = description
        self.source = source
        self.path = path
        self.body = body
    }

    public init?(json: JSONValue) {
        guard json["enabled"]?.bool != false, json["overriddenBy"]?.text == nil else { return nil }
        guard let rawName = json["name"]?.text, !rawName.isEmpty else { return nil }
        let cleaned = rawName.hasPrefix("/") ? String(rawName.dropFirst()) : rawName
        guard !cleaned.isEmpty else { return nil }
        self.init(
            name: cleaned,
            description: json["description"]?.text ?? json["summary"]?.text,
            source: json["source"]?.text ?? json["scope"]?.text,
            path: json["path"]?.text,
            body: json["template"]?.text ?? json["body"]?.text ?? json["prompt"]?.text ?? json["content"]?.text
        )
    }
}

public extension RemoteControl {
    /// Lists MCP servers and per-chat toggle state (`mcp.chatServers`). Returns nil on older Macs.
    func mcpChatServers(of sessionID: String, host: String) async throws -> RemoteChatMcpServers? {
        do {
            let result = try await call("mcp.chatServers", host: host, input: ["sessionId": .string(sessionID)])
            return RemoteChatMcpServers(json: result)
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return nil
        }
    }

    /// Lists MCP servers available for a new chat (`mcp.newChatServers`). Returns nil on older Macs.
    func mcpNewChatServers(projectID: String? = nil, provider: String? = nil, host: String) async throws -> RemoteChatMcpServers? {
        var input: [String: JSONValue] = [:]
        if let projectID { input["projectId"] = .string(projectID) }
        if let provider { input["provider"] = .string(provider) }
        do {
            let result = try await call("mcp.newChatServers", host: host, input: .object(input))
            return RemoteChatMcpServers(json: result)
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return nil
        }
    }

    /// Updates per-chat MCP server disable list (`mcp.setChatServers`).
    /// Falls back cleanly to `sessions.update({runtimeConfig: {mcpOff}})` on Macs that don't expose `mcp.setChatServers` yet.
    @discardableResult
    func setMcpChatServers(of sessionID: String, off: [String]?, host: String) async throws -> RemoteChatMcpServers? {
        let offValue: JSONValue = off.map { .array($0.map(JSONValue.string)) } ?? .null
        do {
            let result = try await call("mcp.setChatServers", host: host, input: ["sessionId": .string(sessionID), "off": offValue])
            return RemoteChatMcpServers(json: result)
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            try await update(sessionID, host: host, mcpOff: .some(off))
            return try? await mcpChatServers(of: sessionID, host: host)
        }
    }

    /// Lists MCP resources exposed to the chat (`mcp.listResources`). Returns `[]` on older Macs.
    func mcpListResources(server: String? = nil, sessionID: String? = nil, host: String) async throws -> [RemoteMcpResource] {
        var input: [String: JSONValue] = [:]
        if let server { input["server"] = .string(server) }
        if let sessionID { input["sessionId"] = .string(sessionID) }
        do {
            let result = try await call("mcp.listResources", host: host, input: .object(input))
            let items = result["resources"]?.array ?? result.array ?? []
            return items.compactMap(RemoteMcpResource.init(json:))
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return []
        }
    }

    /// Reads an MCP resource's text content (`mcp.readResource`).
    func mcpReadResource(server: String, uri: String, sessionID: String? = nil, host: String) async throws -> String {
        var input: [String: JSONValue] = ["server": .string(server), "uri": .string(uri)]
        if let sessionID { input["sessionId"] = .string(sessionID) }
        let result = try await call("mcp.readResource", host: host, input: .object(input))
        if let text = result["text"]?.text { return text }
        let contents = result["contents"]?.array ?? []
        let joined = contents.compactMap { $0["text"]?.text }.joined(separator: "\n\n")
        return joined
    }

    /// Lists MCP prompt templates (`mcp.listPrompts`). Returns `[]` on older Macs.
    func mcpListPrompts(server: String? = nil, sessionID: String? = nil, host: String) async throws -> [RemoteMcpPrompt] {
        var input: [String: JSONValue] = [:]
        if let server { input["server"] = .string(server) }
        if let sessionID { input["sessionId"] = .string(sessionID) }
        do {
            let result = try await call("mcp.listPrompts", host: host, input: .object(input))
            let items = result["prompts"]?.array ?? result.array ?? []
            return items.compactMap(RemoteMcpPrompt.init(json:))
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return []
        }
    }

    /// Expands an MCP prompt template into text (`mcp.getPrompt`).
    func mcpGetPrompt(server: String, name: String, arguments: [String: String] = [:], sessionID: String? = nil,
                      host: String) async throws -> String {
        var input: [String: JSONValue] = ["server": .string(server), "name": .string(name)]
        if !arguments.isEmpty {
            input["arguments"] = .object(arguments.mapValues(JSONValue.string))
        }
        if let sessionID { input["sessionId"] = .string(sessionID) }
        let result = try await call("mcp.getPrompt", host: host, input: .object(input))
        if let text = result["text"]?.text { return text }
        let messages = result["messages"]?.array ?? []
        return messages.compactMap { $0["content"]?["text"]?.text ?? $0["content"]?.text }.joined(separator: "\n\n")
    }
}
