import Foundation

/// Options and commands from one currently connected ACP provider session on the Mac.
public struct RemoteProviderRuntime: Sendable, Equatable {
    public struct Option: Sendable, Equatable, Identifiable {
        public struct Choice: Sendable, Equatable, Identifiable {
            public let value: String
            public let label: String
            public var id: String { value }

            init?(json: JSONValue) {
                guard let value = json["value"]?.string, let label = json["label"]?.text else { return nil }
                self.value = value
                self.label = label
            }
        }

        public let id: String
        public let label: String
        public var value: String
        public let choices: [Choice]

        init?(json: JSONValue) {
            guard let id = json["id"]?.text, let label = json["label"]?.text, let value = json["value"]?.string else { return nil }
            let choices = (json["choices"]?.array ?? []).compactMap(Choice.init(json:))
            guard choices.contains(where: { $0.value == value }) else { return nil }
            self.id = id
            self.label = label
            self.value = value
            self.choices = choices
        }
    }

    public enum Prefix: String, Sendable, Hashable, Codable {
        case command = "/"
        case skill = "$"
    }

    public struct Command: Sendable, Equatable, Identifiable {
        public let prefix: Prefix
        public let name: String
        public let description: String?
        public let hint: String?
        public var id: String { prefix.rawValue + name }

        init?(json: JSONValue) {
            guard let raw = json["prefix"]?.string, let prefix = Prefix(rawValue: raw),
                  let name = json["name"]?.text, !name.contains(where: \.isWhitespace) else { return nil }
            self.prefix = prefix
            self.name = name
            description = json["description"]?.text
            hint = json["hint"]?.text
        }
    }

    public let generation: String
    public let provider: String
    public let modelID: String
    public var options: [Option]
    public let commands: [Command]

    public init?(json: JSONValue) {
        guard let generation = json["generation"]?.string, UUID(uuidString: generation) != nil,
              let provider = json["provider"]?.text, let modelID = json["modelId"]?.text else { return nil }
        self.generation = generation
        self.provider = provider
        self.modelID = modelID
        options = (json["options"]?.array ?? []).compactMap(Option.init(json:))
        commands = (json["commands"]?.array ?? []).compactMap(Command.init(json:))
    }

    public func matches(_ model: RemoteModelSelection?) -> Bool {
        provider == model?.provider && modelID == model?.modelId
    }

    public func admit(_ invocation: RemoteProviderInvocation) -> Bool {
        generation == invocation.generation && provider == invocation.provider && modelID == invocation.modelID
            && commands.contains { $0.prefix == invocation.prefix && $0.name == invocation.name }
    }

    public func choose(_ command: Command) -> RemoteProviderInvocation {
        .init(generation: generation, provider: provider, modelID: modelID, prefix: command.prefix, name: command.name)
    }
}

public struct RemoteProviderInvocation: Sendable, Hashable, Codable {
    public let generation: String
    public let provider: String
    public let modelID: String
    public let prefix: RemoteProviderRuntime.Prefix
    public let name: String
    public var token: String { prefix.rawValue + name }

    public func isPresent(in text: String) -> Bool {
        let words = text.split(whereSeparator: \.isWhitespace)
        return prefix == .command ? words.first == token[...] : words.contains(token[...])
    }

    var json: JSONValue {
        ["generation": .string(generation), "provider": .string(provider), "modelId": .string(modelID),
         "prefix": .string(prefix.rawValue), "name": .string(name)]
    }
}

public extension RemoteControl {
    func cliStatus(in session: String, host: String) async throws -> RemoteCLIStatus? {
        let status = try await call("chats.cliStatus", host: host, input: ["sessionId": .string(session)])
        return RemoteCLIStatus(json: status)
    }

    func setProviderOption(in session: String, host: String, generation: String, optionID: String, value: String) async throws -> RemoteProviderRuntime {
        let result = try await call("models.providerCliSetThreadOption", host: host, input: [
            "sessionId": .string(session), "generation": .string(generation), "optionId": .string(optionID), "value": .string(value),
        ])
        guard let runtime = RemoteProviderRuntime(json: result), runtime.generation == generation else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac sent an unexpected provider session.")
        }
        return runtime
    }
}
