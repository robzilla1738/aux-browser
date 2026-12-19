import Foundation

public struct RemoteUser: Codable, Sendable, Hashable {
    public var id: String
    public var email: String

    public init(id: String, email: String) {
        self.id = id
        self.email = email
    }
}

/// A Mac signed in to the same Aux account.
public struct RemoteHost: Sendable, Identifiable, Hashable {
    public enum State: String, Sendable {
        case online, offline, disabled
    }

    public var id: String
    public var deviceName: String?
    public var platform: String?
    public var remoteControlEnabled: Bool
    /// The directory reports relay presence. Only a fresh authenticated answer can override absent presence.
    public var online: Bool
    public var sealedReachable = false
    /// A remembered host or one that stopped answering needs a current reply before it can act.
    public var awaitingConfirmation = false
    public var lastSeenAt: Date?
    /// What the person calls this Mac on this device, in place of the name the Mac gives itself.
    public var nickname: String?

    public init(id: String, deviceName: String?, platform: String? = "macos", remoteControlEnabled: Bool = true, online: Bool = true, lastSeenAt: Date? = nil) {
        self.id = id
        self.deviceName = deviceName
        self.platform = platform
        self.remoteControlEnabled = remoteControlEnabled
        self.online = online
        self.lastSeenAt = lastSeenAt
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text else { return nil }
        self.init(
            id: id,
            deviceName: json["deviceName"]?.text,
            platform: json["platform"]?.text,
            remoteControlEnabled: json["remoteControlEnabled"]?.bool ?? false,
            online: json["online"]?.bool ?? false,
            lastSeenAt: json["lastSeenAt"]?.date
        )
    }

    /// The CLI's rule: off wins over online.
    public var state: State { !remoteControlEnabled ? .disabled : (!awaitingConfirmation && (online || sealedReachable)) ? .online : .offline }
    /// The name shown: the person's own for it, else the Mac's.
    public var name: String { nickname ?? macName }
    /// The name the Mac gives itself (its Computer Name, or its host name on an older Mac).
    public var macName: String { deviceName?.nilIfBlank ?? "Mac" }

    /// This Mac as the person calls it; a blank name, or the Mac's own, goes back to the Mac's.
    public func named(_ nickname: String?) -> RemoteHost {
        var host = self
        let name = nickname?.trimmingCharacters(in: .whitespacesAndNewlines)
        host.nickname = name?.isEmpty == false && name != macName ? name : nil
        return host
    }
}

/// A chat's status on the Mac. Open-ended, so a new status from a newer Mac still decodes.
public struct RemoteSessionStatus: RawRepresentable, Sendable, Hashable, Codable {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }

    public static let idle = Self(rawValue: "idle")
    public static let running = Self(rawValue: "running")
    public static let suspended = Self(rawValue: "suspended")
    public static let errored = Self(rawValue: "errored")
    public static let interrupted = Self(rawValue: "interrupted")
    public static let aborted = Self(rawValue: "aborted")

    /// The run is over: nothing more arrives until the next message.
    public var isSettled: Bool { [.idle, .errored, .interrupted, .aborted].contains(self) }
}

/// The Mac's access setting for a chat. The desktop calls `guard` "Auto".
public struct RemotePermissionMode: RawRepresentable, Sendable, Hashable, Codable, Identifiable {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public var id: String { rawValue }

    public static let readOnly = Self(rawValue: "read-only")
    public static let auto = Self(rawValue: "guard")
    public static let fullAccess = Self(rawValue: "full-access")
    public static let all: [Self] = [.readOnly, .auto, .fullAccess]

    public var title: String {
        switch self {
        case .readOnly: "Read only"
        case .auto: "Auto"
        case .fullAccess: "Full access"
        default: rawValue.capitalized
        }
    }

    /// The desktop's own descriptions, word for word.
    public var detail: String {
        switch self {
        case .readOnly: "Looks, and changes nothing."
        case .auto: "Asks before it changes anything."
        case .fullAccess: "Acts without asking."
        default: ""
        }
    }
}

public struct RemoteModelSelection: Sendable, Hashable, Codable {
    public var provider: String
    public var modelId: String
    public var thinkingLevel: String
    public var fastMode: Bool

    public init(provider: String, modelId: String, thinkingLevel: String = "off", fastMode: Bool = false) {
        self.provider = provider
        self.modelId = modelId
        self.thinkingLevel = thinkingLevel
        self.fastMode = fastMode
    }

    public init?(json: JSONValue?) {
        guard let json else { return nil }
        if let text = json.text, let slash = text.firstIndex(of: "/"), slash != text.startIndex, text.index(after: slash) != text.endIndex {
            self.init(provider: String(text[..<slash]), modelId: String(text[text.index(after: slash)...]))
            return
        }
        guard let provider = json["provider"]?.text, let modelId = json["modelId"]?.text,
              !provider.isEmpty, !modelId.isEmpty else { return nil }
        self.init(provider: provider, modelId: modelId, thinkingLevel: json["thinkingLevel"]?.text ?? "off", fastMode: json["fastMode"]?.bool ?? false)
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let provider = try container.decode(String.self, forKey: .provider)
        let modelId = try container.decode(String.self, forKey: .modelId)
        guard !provider.isEmpty, !modelId.isEmpty else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "A model needs its provider and model id."))
        }
        self.init(provider: provider, modelId: modelId,
                  thinkingLevel: try container.decodeIfPresent(String.self, forKey: .thinkingLevel) ?? "off",
                  fastMode: try container.decodeIfPresent(Bool.self, forKey: .fastMode) ?? false)
    }
}

/// What a paused chat is waiting for: an approval, answers to questions, a secret, or a final confirm.
public struct RemoteSuspension: Sendable, Equatable, Identifiable, Codable {
    public enum Kind: String, Sendable {
        case approval
        case question = "ask-user-question"
        case confirmation = "action-confirmation"
        case secretRequest = "secret-request"
        case other
    }

    public struct SecretRequest: Sendable, Equatable {
        public enum Delivery: String, Sendable, Equatable {
            case env, file
        }

        public var name: String
        public var label: String
        public var description: String?
        public var delivery: Delivery
        public var envVar: String?
        public var filename: String?
        public var format: String?
        public var supportsOnePassword: Bool

        public init(name: String, label: String, description: String? = nil, delivery: Delivery = .env,
                    envVar: String? = nil, filename: String? = nil, format: String? = nil, supportsOnePassword: Bool = true) {
            self.name = name
            self.label = label
            self.description = description
            self.delivery = delivery
            self.envVar = envVar
            self.filename = filename
            self.format = format
            self.supportsOnePassword = supportsOnePassword
        }

        public var deliveryTarget: String {
            switch delivery {
            case .file: filename ?? "0600 temporary file"
            case .env: envVar ?? name
            }
        }

        public var deliveryBadge: String {
            switch delivery {
            case .env: "$\(envVar ?? name)"
            case .file: "\(filename ?? "secret") · 0600"
            }
        }

        /// Canonical Aux 1Password op:// reference grammar (`op://Vault/Item/field` or `op://Vault/Item/Section/field`).
        public static func isValidOnePasswordReference(_ value: String) -> Bool {
            let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
            guard trimmed.hasPrefix("op://") else { return false }
            let rest = String(trimmed.dropFirst(5))
            let parts = rest.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
            let path = String(parts[0])
            if parts.count == 2 {
                let query = String(parts[1])
                let queryOK = query.wholeMatch(of: #/^[A-Za-z-]+=[A-Za-z0-9_-]+$/#) != nil
                guard queryOK else { return false }
            }
            let segments = path.split(separator: "/", omittingEmptySubsequences: false)
            guard (3...4).contains(segments.count) else { return false }
            return segments.allSatisfy { segment in
                !segment.isEmpty && !segment.unicodeScalars.contains(where: { $0.value < 0x20 || $0 == "?" || $0 == "/" })
            }
        }
    }

    public struct Approval: Sendable, Equatable {
        public enum Scope: Sendable, Equatable {
            case tool(name: String, arguments: JSONValue)
            case file(path: String, write: Bool)
            case browser(action: String, url: String)
            case network(url: String)
        }

        /// One answer the card offers, with the desktop's words, in its order.
        public struct Choice: Sendable, Hashable, Identifiable {
            public var id: String
            public var label: String
            public var allows: Bool
        }

        public var scope: Scope
        /// Set for an agent CLI's own action (Claude Code, Codex…), which names the answers it takes.
        public var isCLI: Bool
        public var choices: [Choice]
        /// The CLI takes a typed reply instead: "Tell the agent what to do instead".
        public var allowsReply: Bool
        /// A subagent asked; the desktop answers it in the parent chat.
        public var sourceTaskID: String?
        /// What the Mac says is being approved (`request.reason`): a pull request's title and body, a routine's schedule
        /// and prompt. The card shows it first.
        public var reason: String?
        /// The command patterns the request covers (`request.patterns`).
        public var patterns: [String] = []
        /// "Do not ask again" can be granted: not for a request the Mac asks every time (`once`), nor a sub-agent's (its
        /// parent never passes "always" down), nor the risks that always ask (Suspension.tsx `canGrant`).
        public var canGrant = true
        /// The site or Mac app a commit or a secret typed is on (`args.site`): the Mac grants that kind of step there in
        /// every chat, and the card reads "Do not ask again on <site>".
        public var site: String?
        /// Why Allow is off, when it is: a routine asked more access than the chat it's set from has (routine-card.ts).
        public var refusal: String?

        /// Risks an older Mac asks every time (Suspension.tsx `ALWAYS_ASK`). A Mac that grants a commit or a secret for its
        /// site or app says so (`canGrant`, `site`), and a needs-you step is the person's every time.
        static let alwaysAsk: Set<String> = ["needs-you", "consequential", "credential"]

        /// The desktop's subject and lines for the request (Suspension.tsx `approvalDetail`): what it's for, then exactly
        /// the fields the request carries, the Mac's reason first.
        public var detailLines: [String] {
            let arguments: JSONValue
            switch scope {
            case .file(let path, _): return [path]
            case .tool(_, let given): arguments = given
            case .browser, .network: arguments = .null
            }
            // A dev server runs with no sandbox profile, as the person's own terminal would: the card says so (Suspension.tsx).
            let unconfined: String? = if case .tool("dev_server", _) = scope { "It runs outside the sandbox." } else { nil }
            let fields: [String?] = [reason ?? arguments["why"]?.text, unconfined, arguments["title"]?.text, arguments["command"]?.text,
                                     (arguments["working_dir"] ?? arguments["cwd"])?.text, arguments["action"]?.text,
                                     (arguments["path"] ?? arguments["file_path"])?.text]
            return fields.compactMap { $0 }.filter { !$0.isEmpty } + patterns.filter { !$0.isEmpty }
        }

        /// A routine set from a chat never gets more access than that chat has now; the Mac's store refuses it, so the card
        /// says why rather than offer an Allow that fails (routine-card.ts).
        static func routineRefusal(_ arguments: JSONValue, chatMode: RemotePermissionMode) -> String? {
            guard arguments["mode"]?.string != "delete", let asked = arguments["permissionMode"]?.text else { return nil }
            let order = RemotePermissionMode.all
            if let rank = order.firstIndex(of: RemotePermissionMode(rawValue: asked)), let limit = order.firstIndex(of: chatMode), rank <= limit { return nil }
            return "A routine can’t have more access than this chat (\(chatMode.title)). Choose its access in Settings > Routines."
        }

        /// The Aux agent's own permission card: Allow or Deny, with "Do not ask again for this action".
        static let permissionChoices = [Choice(id: "allow", label: "Allow", allows: true), Choice(id: "deny", label: "Deny", allows: false)]
        /// A CLI action's answers (chat-input-prompts.js CLI_APPROVAL_CHOICES).
        static let cliChoices = [
            Choice(id: "once", label: "Allow once", allows: true),
            Choice(id: "always-for-this-chat", label: "Allow for this chat", allows: true),
            Choice(id: "decline", label: "Decline", allows: false),
            Choice(id: "cancel", label: "Decline and stop", allows: false),
        ]
    }

    public struct Option: Sendable, Hashable {
        public var label: String
        public var detail: String?
        /// Present when malformed options in an older response would shift the visible index.
        public var originalIndex: Int?
        public init(label: String, detail: String? = nil, originalIndex: Int? = nil) {
            self.originalIndex = originalIndex
            self.label = label
            self.detail = detail
        }
    }

    public struct Question: Sendable, Equatable, Identifiable {
        public var header: String
        public var question: String
        public var options: [Option]
        public var multiple: Bool
        public var secret: Bool
        fileprivate var occurrence = 0
        public var id: String { header + "\u{1F}" + question + (occurrence == 0 ? "" : "\u{1F}\(occurrence)") }
        public init(header: String, question: String, options: [Option], multiple: Bool = false, secret: Bool = false) {
            self.secret = secret
            self.header = header
            self.question = question
            self.options = options
            self.multiple = multiple
        }
    }

    public struct McpElicitation: Sendable, Equatable {
        public enum Mode: String, Sendable, Equatable { case form, url }

        public var server: String
        public var mode: Mode
        public var message: String?
        public var url: URL?

        public init(server: String, mode: Mode = .form, message: String? = nil, url: URL? = nil) {
            self.server = server
            self.mode = mode
            self.message = message
            self.url = url
        }

        public init?(json: JSONValue?) {
            guard let json, case .object = json else { return nil }
            guard let server = json["server"]?.text, !server.isEmpty else { return nil }
            let mode = json["mode"]?.text.flatMap(Mode.init(rawValue:)) ?? .form
            let parsedURL = json["url"]?.text
                .flatMap(URL.init(string:))
                .flatMap { ["http", "https"].contains($0.scheme?.lowercased() ?? "") ? $0 : nil }
            self.init(server: server, mode: mode, message: json["message"]?.text, url: parsedURL)
        }
    }

    public struct Confirmation: Sendable, Equatable {
        public var title: String
        public var message: String
        /// The Mac has an uncertain action after a restart; the user decides whether to retry it.
        public var recovery: Bool = false
        /// A confirm card's screenshot of the page, in the chat's folder; the files channel serves it.
        public var screenshotPath: String?
        public var screenshotAlt: String?
    }

    public var id: String
    public var kindName: String
    public var toolCallID: String
    public var request: JSONValue
    public var createdAt: Date?
    /// False once the Mac has an answer or an error for it.
    public var isOpen: Bool

    public init(id: String, kind: Kind, toolCallID: String, request: JSONValue, createdAt: Date? = nil, isOpen: Bool = true) {
        self.id = id
        self.kindName = kind.rawValue
        self.toolCallID = toolCallID
        self.request = request
        self.createdAt = createdAt
        self.isOpen = isOpen
    }

    public init?(json: JSONValue?) {
        guard let json, let id = json["id"]?.text, let kind = json["kind"]?.text else { return nil }
        self.id = id
        kindName = kind
        toolCallID = json["toolCallId"]?.text ?? ""
        request = json["request"] ?? .null
        createdAt = json["createdAt"]?.date
        isOpen = (json["response"] ?? .null).isNull && (json["error"] ?? .null).isNull
    }

    public var kind: Kind { Kind(rawValue: kindName) ?? .other }

    /// The approval this asks for. `chatMode` is the chat's access, which a routine's card is held to.
    public func approval(chatMode: RemotePermissionMode? = nil) -> Approval? {
        guard kind == .approval, let scope = request["scope"] else { return nil }
        let parsed: Approval.Scope = switch scope["type"]?.string {
        case "file": .file(path: scope["path"]?.string ?? "", write: scope["mode"]?.string != "read")
        case "browser": .browser(action: scope["action"]?.string ?? "read", url: scope["url"]?.string ?? "")
        case "network": .network(url: scope["url"]?.string ?? "")
        default: .tool(name: scope["tool"]?.string ?? "a tool", arguments: scope["args"] ?? .null)
        }
        let source = request["source"]?["taskId"]?.text
        // A CLI's own action carries what it'll do and the answers it takes (scope.args.auxApproval).
        let cli = scope["type"]?.string == "tool" ? scope["args"]?["auxApproval"] : nil
        let offered = Set((cli?["options"]?.array ?? []).compactMap(\.string))
        var choices = Approval.cliChoices.filter { offered.contains($0.id) }
        if cli?["kind"]?.string == "write", let index = choices.firstIndex(where: { $0.id == "always-for-this-chat" }) {
            choices[index].label = "Allow this file for this chat"
        }
        let isCLI = !choices.isEmpty
        let risk = scope["args"]?["risk"]?.text ?? ""
        // A Mac that states the card's rules (`canGrant`, `refusal`) is taken at its word, so the phone offers exactly
        // what that Mac grants; an older Mac's rules are worked out here as it applies them.
        let refusal: String? = if let stated = request["refusal"] { stated.isNull ? nil : stated.text }
            else if scope["tool"]?.string == "routine_update" { Approval.routineRefusal(scope["args"] ?? .null, chatMode: chatMode ?? .auto) }
            else { nil }
        let canGrant = request["canGrant"]?.bool
            ?? (request["once"]?.bool != true && (request["source"] ?? .null).isNull && !Approval.alwaysAsk.contains(risk))
        return Approval(scope: parsed, isCLI: isCLI, choices: isCLI ? choices : Approval.permissionChoices,
                        allowsReply: offered.contains("reply"), sourceTaskID: source,
                        reason: request["reason"]?.text.flatMap { $0.isEmpty ? nil : $0 },
                        patterns: (request["patterns"]?.array ?? []).compactMap(\.text),
                        canGrant: canGrant, site: scope["args"]?["site"]?.text.flatMap { $0.isEmpty ? nil : $0 }, refusal: refusal)
    }

    public var approval: Approval? { approval() }

    /// A notification's Allow Once or Decline, as the approval card would send it. Nothing for an Allow the card itself
    /// wouldn't offer: a routine asking more access than its chat (`chatMode`) has.
    public func quickAnswer(allow: Bool, chatMode: RemotePermissionMode? = nil) -> RemoteSuspensionResponse? {
        quickAnswer(allow ? .allowOnce : .decline, chatMode: chatMode)
    }

    /// One of the three answers the phone gives in a tap (the card, a list row's swipe, a notification), as the approval
    /// card would send it. Nothing for an answer this approval doesn't take: a standing allow it can't grant, or an Allow
    /// for a routine asking more access than its chat (`chatMode`) has.
    public func quickAnswer(_ decision: RemoteApprovalDecision, chatMode: RemotePermissionMode? = nil) -> RemoteSuspensionResponse? {
        guard let approval = approval(chatMode: chatMode), decision == .decline || approval.refusal == nil else { return nil }
        guard approval.isCLI else {
            switch decision {
            case .allowOnce: return .permission(allow: true)
            case .allowStanding: return approval.canGrant ? .permission(allow: true, always: true) : nil
            case .decline: return .permission(allow: false)
            }
        }
        let id = switch decision {
        case .allowOnce: "once"
        case .allowStanding: "always-for-this-chat"
        case .decline: "decline"
        }
        if let choice = approval.choices.first(where: { $0.id == id }) { return .choice(choice) }
        guard decision != .allowStanding else { return nil }
        return approval.choices.first { $0.allows == (decision == .allowOnce) }.map(RemoteSuspensionResponse.choice)
    }

    /// What the standing allow says on this approval, or nil when it takes none: "Allow for this chat" for a CLI's action
    /// ("Allow this file for this chat" for a write), "Don’t ask again" for Aux's own card where the Mac grants it.
    public func standingAllowLabel(chatMode: RemotePermissionMode? = nil) -> String? {
        guard let approval = approval(chatMode: chatMode), approval.refusal == nil else { return nil }
        if approval.isCLI { return approval.choices.first { $0.id == "always-for-this-chat" }?.label }
        return approval.canGrant ? "Don’t ask again" : nil
    }

    public var questions: [Question] {
        guard kind == .question else { return [] }
        var occurrences: [String: Int] = [:]
        return (request["questions"]?.array ?? []).compactMap { item in
            guard let question = item["question"]?.string, item["question"]?.text != nil else { return nil }
            var options = [Option]()
            for (index, option) in (item["options"]?.array ?? []).enumerated() {
                guard let label = option["label"]?.string ?? option.string, !label.isEmpty else { continue }
                options.append(Option(label: label, detail: option["description"]?.text,
                                      originalIndex: index == options.count ? nil : index))
            }
            var result = Question(header: item["header"]?.string ?? question, question: question, options: options,
                                  multiple: item["multiple"]?.bool ?? item["multiSelect"]?.bool ?? false, secret: item["secret"]?.bool == true)
            let key = result.id
            result.occurrence = occurrences[key, default: 0]
            occurrences[key, default: 0] += 1
            return result
        }
    }

    public var mcpElicitation: McpElicitation? {
        guard kind == .question else { return nil }
        return McpElicitation(json: request["mcpElicitation"])
    }

    public var confirmation: Confirmation? {
        guard kind == .confirmation else { return nil }
        let artifact = request["artifact"]?["type"]?.string == "screenshot" ? request["artifact"] : nil
        return Confirmation(title: request["title"]?.text ?? "Confirm", message: request["message"]?.text ?? "",
                            recovery: request["recovery"]?.bool == true,
                            screenshotPath: artifact?["path"]?.text, screenshotAlt: artifact?["alt"]?.text)
    }

    public var secretRequest: SecretRequest? {
        guard kind == .secretRequest else { return nil }
        let name = request["name"]?.text ?? "secret"
        let label = request["label"]?.text ?? request["name"]?.text ?? "Secret requested"
        let delivery = request["delivery"]?.string.flatMap(SecretRequest.Delivery.init(rawValue:)) ?? .env
        return SecretRequest(
            name: name,
            label: label,
            description: request["description"]?.text,
            delivery: delivery,
            envVar: request["envVar"]?.text,
            filename: request["filename"]?.text,
            format: request["format"]?.text,
            supportsOnePassword: request["supportsOnePassword"]?.bool ?? true
        )
    }
}

/// A Codex question the Mac keeps independently of a chat's blocking approval or question.
public struct RemoteProviderQuestion: Sendable, Equatable, Identifiable, Codable {
    public enum Status: String, Sendable, Codable {
        case pending, sending, answered, dismissed

        public var isOpen: Bool { self == .pending || self == .sending }
    }

    public let suspension: RemoteSuspension
    public let status: Status
    public let provider: String?
    public var id: String { suspension.id }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.string, id.hasPrefix("async-"),
              id.utf8.dropFirst(6).count == 40,
              id.utf8.dropFirst(6).allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
              let name = json["status"]?.string, let status = Status(rawValue: name),
              let questions = json["questions"]?.array else { return nil }
        let suspension = RemoteSuspension(id: id, kind: .question, toolCallID: id, request: ["questions": .array(questions)],
                                          createdAt: json["createdAt"]?.date, isOpen: status.isOpen)
        guard !suspension.questions.isEmpty else { return nil }
        self.suspension = suspension
        self.status = status
        provider = json["provider"]?.text
    }
}

/// The phone's answer to a suspension, in the shape the desktop's cards send (chat-input-prompts.js).
/// The answers to an approval the phone gives in one tap.
public enum RemoteApprovalDecision: String, Sendable, CaseIterable {
    case allowOnce, allowStanding, decline
}

public enum RemoteSuspensionResponse: Sendable, Equatable {
    public struct QuestionAnswer: Sendable, Equatable {
        public let header: String
        public let answer: String
        public let attachments: [RemoteAttachment]

        public let selectedIndices: [Int]?

        public init(header: String, answer: String, attachments: [RemoteAttachment] = [], selectedIndices: [Int]? = nil) {
            self.selectedIndices = selectedIndices
            self.header = header
            self.answer = answer
            self.attachments = attachments
        }
    }

    /// The Aux agent's card. `always` is "Do not ask again for this action".
    case permission(allow: Bool, always: Bool = false)
    /// One of a CLI action's answers, like "Allow once" or "Decline and stop".
    case choice(RemoteSuspension.Approval.Choice)
    /// Declines a CLI action and tells the agent what to do instead.
    case reply(String)
    /// One answer per question header, in order. Typed answers go through `custom(_:)`.
    case answers([(header: String, answer: String)])
    case answersWithEvidence([QuestionAnswer])
    /// Asks the Mac to finish dispatching the answer it already saved.
    case resumeProviderQuestion
    case confirmation(confirm: Bool, instruction: String? = nil)
    /// Private secret value delivered straight to the Mac tool over the sealed channel (never stored in chat history).
    case secretValue(String)
    /// Private 1Password `op://` reference resolved by the Mac daemon without exposing plaintext to the model.
    case secretOnePassword(String)
    /// Declines a `request_secret` suspension.
    case secretCancel

    /// How the desktop marks an answer typed instead of picked.
    public static func custom(_ text: String) -> String { "custom: \(text.trimmingCharacters(in: .whitespacesAndNewlines))" }

    public var json: JSONValue {
        switch self {
        case .permission(let allow, let always):
            ["verdict": .string(allow ? "allow" : "deny"), "always": .bool(allow && always)]
        case .choice(let choice):
            ["verdict": .string(choice.allows ? "allow" : "deny"), "always": false, "decision": .string(choice.id)]
        case .reply(let message):
            ["verdict": "deny", "always": false, "decision": "reply", "message": .string(message.trimmingCharacters(in: .whitespacesAndNewlines))]
        case .answers(let answers):
            ["answers": .array(answers.map { ["header": .string($0.header), "answer": .string($0.answer)] })]
        case .answersWithEvidence(let answers):
            ["answers": .array(answers.map { answer in
                var fields: [String: JSONValue] = ["header": .string(answer.header), "answer": .string(answer.answer)]
                if let indices = answer.selectedIndices {
                    fields["selectedIndices"] = .array(indices.map { .number(Double($0)) })
                }
                if !answer.attachments.isEmpty {
                    fields["attachments"] = .array(answer.attachments.map { file in
                        ["id": .string(file.id), "type": "file", "name": .string(file.name), "mimeType": .string(file.mimeType), "path": .string(file.path)]
                    })
                }
                return .object(fields)
            })]
        case .resumeProviderQuestion:
            ["resume": true]
        case .confirmation(let confirm, let instruction):
            if let instruction = instruction?.trimmingCharacters(in: .whitespacesAndNewlines), !instruction.isEmpty {
                ["verdict": .string(confirm ? "confirm" : "cancel"), "instruction": .string(instruction)]
            } else {
                ["verdict": .string(confirm ? "confirm" : "cancel")]
            }
        case .secretValue(let value):
            ["mode": "value", "value": .string(value)]
        case .secretOnePassword(let reference):
            ["mode": "onepassword", "reference": .string(reference.trimmingCharacters(in: .whitespacesAndNewlines))]
        case .secretCancel:
            ["mode": "cancel"]
        }
    }

    public static func == (lhs: Self, rhs: Self) -> Bool { lhs.json == rhs.json }
}

/// A child registered on its parent when it starts, before its spawn call has a result.
public struct RemoteTrackedSubagent: Sendable, Equatable, Identifiable, Codable {
    public let id: String
    public let description: String
    public let model: RemoteModelSelection?
    public let isRunning: Bool
    public let startedAt: Date?
    public let latestAction: String?
    public let steps: Int?

    public init(id: String, description: String, model: RemoteModelSelection? = nil, isRunning: Bool = true,
                startedAt: Date? = nil, latestAction: String? = nil, steps: Int? = nil) {
        self.id = id
        self.description = description
        self.model = model
        self.isRunning = isRunning
        self.startedAt = startedAt
        self.latestAction = latestAction
        self.steps = steps
    }

    init?(json: JSONValue) {
        guard let id = json["sessionId"]?.text else { return nil }
        self.id = id
        description = json["description"]?.text ?? "Sub-agent"
        model = RemoteModelSelection(json: json["model"])
        isRunning = json["isRunning"]?.bool == true
        startedAt = json["startedAt"]?.date
        latestAction = json["latestAction"]?.text
        steps = json["steps"]?.int
    }
}

/// A message sent to several models at once: each model's chat carries the group and its place in the order chosen.
public struct RemoteCompare: Sendable, Equatable, Codable {
    public var groupID: String
    public var index: Int

    init?(json: JSONValue?) {
        guard let groupID = json?["id"]?.text else { return nil }
        self.groupID = groupID
        index = json?["index"]?.int ?? 0
    }
}

/// What `sessions.compare` started: the group, and each model's chat (or why it didn't start).
public struct RemoteCompareStart: Sendable, Equatable {
    public struct Chat: Sendable, Equatable {
        public var sessionID: String?
        public var error: String?
    }

    public var groupID: String
    public var chats: [Chat]
    public var started: [String] { chats.compactMap(\.sessionID) }

    init?(json: JSONValue) {
        guard let groupID = json["id"]?.text else { return nil }
        self.groupID = groupID
        chats = (json["chats"]?.array ?? []).map { Chat(sessionID: $0["sessionId"]?.text, error: $0["error"]?.text) }
    }
}

/// A message the Mac holds to send into a chat. The Mac knows it by its timestamp, so editing, moving or removing it
/// sends it back as it came (`sessions.updateQueuedMessage` and its siblings).
public struct RemoteHeldMessage: Sendable, Equatable, Identifiable {
    public enum Kind: Sendable { case steering, queued }

    public var kind: Kind
    public var text: String
    /// Milliseconds since 1970, as the Mac wrote it.
    public var timestamp: Double
    /// The message's content as the Mac sent it, with its images, so it goes back unchanged.
    public var content: JSONValue

    public var id: Double { timestamp }

    public init(kind: Kind, text: String, timestamp: Double, content: JSONValue? = nil) {
        self.kind = kind
        self.text = text
        self.timestamp = timestamp
        self.content = content ?? .string(text)
    }

    /// The Mac always stamps a held message; one without (an older record) keeps its place in the list instead.
    init?(json: JSONValue, kind: Kind, place: Int) {
        guard let message = RemoteMessage(json: json), message.isUser, !message.text.isEmpty else { return nil }
        self.init(kind: kind, text: message.text, timestamp: json["timestamp"]?.double ?? Double(place), content: json["content"])
    }

    /// What the Mac's queue procedures take as `message`: only these three fields.
    public var json: JSONValue {
        ["role": "user", "content": content, "timestamp": .number(timestamp)]
    }
}

/// One chat on the Mac, from `sessions.listPreviewItems` or `sessions.get`.
public struct RemoteSession: Sendable, Identifiable, Equatable, Codable {
    public var id: String
    public var title: String?
    public var projectID: String?
    public var parentID: String?
    public var status: RemoteSessionStatus
    public var harnessID: String?
    public var model: RemoteModelSelection?
    public var permissionMode: RemotePermissionMode?
    public var cwd: String?
    public var suspension: RemoteSuspension?
    public var planMode = false
    public var providerQuestions: [RemoteProviderQuestion] = []
    public var subagents: [RemoteTrackedSubagent] = []
    public var goal: RemoteGoal?
    public var triggerType: String?
    public var triggerSource: String?
    public var triggerToolCallID: String?
    public var pinned: Bool
    public var unread: Bool
    public var archivedAt: Date?
    public var readAt: Date?
    public var createdAt: Date?
    public var updatedAt: Date?
    public var latestRunAt: Date?
    public var previewText: String?
    public var routineName: String?
    public var channelName: String?
    public var contextUsedTokens: Int?
    public var contextTotalTokens: Int?
    public var ephemeral: Bool
    public var incognito = false
    /// The compare group this chat is one model's answer in (`trigger.compare`, stores/sessions.mjs `compare`), if it is.
    public var compare: RemoteCompare?
    /// What the Mac holds to send into this chat: steering messages go into the run after its current step, queued ones
    /// wait for it to end (engine/session.ts). Only the chat's own record has them, not a list row.
    public var heldMessages: [RemoteHeldMessage] = []
    /// The held messages' text, steering ones and queued ones.
    public var steeringMessages: [String] {
        get { heldMessages.filter { $0.kind == .steering }.map(\.text) }
        set { replaceHeld(.steering, with: newValue) }
    }
    public var queuedMessages: [String] {
        get { heldMessages.filter { $0.kind == .queued }.map(\.text) }
        set { replaceHeld(.queued, with: newValue) }
    }
    /// Whether this says what the chat's tool state is (plan mode, provider questions, sub-agents). The Mac's list rows
    /// leave it out, so a row opened before its record arrives doesn't know its plan mode yet.
    public var knowsToolState = false
    /// Optional server-owned thread lifecycle metadata (Mac 779+, omitted on older Macs).
    public var settledAt: Date? = nil
    public var snoozedUntil: Date? = nil
    public var snoozeWakeOn: [String] = []
    public var groupID: String? = nil
    public var groupName: String? = nil
    public var needsYouReason: String? = nil
    /// Active OpenAI service tier from `runtimeConfig.serviceTier` (`auto`, `default`, `priority`, `flex`).
    public var serviceTier: String? = nil

    public init(id: String, title: String?, status: RemoteSessionStatus = .idle, projectID: String? = nil, model: RemoteModelSelection? = nil,
                permissionMode: RemotePermissionMode? = nil, suspension: RemoteSuspension? = nil, pinned: Bool = false, unread: Bool = false,
                updatedAt: Date? = .now, previewText: String? = nil, triggerType: String? = "user", triggerSource: String? = nil) {
        self.id = id
        self.title = title
        self.status = status
        self.projectID = projectID
        self.model = model
        self.permissionMode = permissionMode
        self.suspension = suspension
        self.pinned = pinned
        self.unread = unread
        self.updatedAt = updatedAt
        self.createdAt = updatedAt
        self.previewText = previewText
        self.triggerType = triggerType
        self.triggerSource = triggerSource
        ephemeral = false
        knowsToolState = true
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text else { return nil }
        self.id = id
        title = json["title"]?.text
        projectID = json["projectId"]?.text
        parentID = json["parentId"]?.text
        status = RemoteSessionStatus(rawValue: json["status"]?.text ?? "idle")
        harnessID = json["harnessId"]?.text
        model = RemoteModelSelection(json: json["model"])
        permissionMode = json["permissionMode"]?.text.map(RemotePermissionMode.init(rawValue:))
        cwd = json["cwd"]?.text
        compare = RemoteCompare(json: json["trigger"]?["compare"])
        suspension = RemoteSuspension(json: json["suspension"])
        knowsToolState = json["toolState"] != nil
        planMode = json["toolState"]?["plan"]?.bool == true
        goal = RemoteGoal(json: json["toolState"]?["goal"])
        providerQuestions = (json["toolState"]?["providerQuestions"]?.array ?? []).compactMap(RemoteProviderQuestion.init(json:))
        if let tracked = json["toolState"]?["subagent"]?["subagents"] {
            subagents = (tracked.array ?? tracked.object.map { Array($0.values) } ?? []).compactMap(RemoteTrackedSubagent.init(json:))
                .sorted { (($0.startedAt ?? .distantPast), $0.id) < (($1.startedAt ?? .distantPast), $1.id) }
        }
        triggerType = json["trigger"]?["type"]?.text
        triggerSource = json["trigger"]?["source"]?.text
        triggerToolCallID = json["trigger"]?["toolCallId"]?.text
        archivedAt = json["archivedAt"]?.date
        readAt = json["readAt"]?.date
        createdAt = json["createdAt"]?.date
        updatedAt = json["updatedAt"]?.date
        pinned = json["pinned"]?.bool ?? (json["pinnedAt"].map { !$0.isNull } ?? false)
        if let unread = json["unread"]?.bool {
            self.unread = unread
        } else if let readAt, let updatedAt {
            unread = status == .idle && readAt < updatedAt
        } else {
            unread = false
        }
        latestRunAt = json["latestRun"]?["startedAt"]?.date
        previewText = json["previewText"]?.text
        routineName = json["routine"]?["name"]?.text
        channelName = json["channel"]?["name"]?.text
        contextUsedTokens = json["contextWindow"]?["usedTokens"]?.int
        contextTotalTokens = json["contextWindow"]?["totalTokens"]?.int
        ephemeral = json["ephemeral"]?.bool ?? false
        incognito = json["incognito"]?.bool ?? false
        func held(_ key: String, _ kind: RemoteHeldMessage.Kind) -> [RemoteHeldMessage] {
            (json[key]?.array ?? []).enumerated().compactMap { RemoteHeldMessage(json: $1, kind: kind, place: $0) }
        }
        heldMessages = held("steeringMessages", .steering) + held("queuedMessages", .queued)
        settledAt = json["settledAt"]?.date
        snoozedUntil = json["snoozedUntil"]?.date
        snoozeWakeOn = (json["snoozeWakeOn"]?.array ?? []).compactMap(\.string)
        groupID = json["groupId"]?.text
        groupName = json["groupName"]?.text
        needsYouReason = json["needsYouReason"]?.text
        serviceTier = json["runtimeConfig"]?["serviceTier"]?.text
    }

    /// A list row has the reply preview, latest run, routine and channel; the chat's stored record (`sessions.get`, a
    /// `session:updated` event) has its tool state and queues. This row brought up to date by a record keeps the former.
    public func updated(by record: RemoteSession) -> RemoteSession {
        var row = record
        row.previewText = previewText
        row.latestRunAt = latestRunAt
        row.routineName = routineName
        row.channelName = channelName
        row.preserveLifecycle(from: self)
        return row
    }

    /// This chat as the Mac's list gives it, without what only its record holds: tool state and queues.
    public var listRow: RemoteSession {
        var row = self
        row.knowsToolState = false
        row.planMode = false
        row.providerQuestions = []
        row.subagents = []
        row.goal = nil
        row.heldMessages = []
        return row
    }

    /// This row, just listed, with what only a record told about it before: its tool state and queues.
    public func keepingRecordFields(of known: RemoteSession) -> RemoteSession {
        var row = self
        row.knowsToolState = known.knowsToolState
        row.planMode = known.planMode
        row.providerQuestions = known.providerQuestions
        row.subagents = known.subagents
        row.goal = known.goal
        row.heldMessages = known.heldMessages
        if row.serviceTier == nil { row.serviceTier = known.serviceTier }
        row.preserveLifecycle(from: known)
        return row
    }

    /// Server lifecycle fields arrive via `sessions.lifecycle`, while `sessions.list` / `sessions.get` / `session:updated`
    /// rows often omit them. Preserve previously known lifecycle metadata whenever the incoming row leaves it absent.
    private mutating func preserveLifecycle(from prior: RemoteSession) {
        if settledAt == nil { settledAt = prior.settledAt }
        if snoozedUntil == nil { snoozedUntil = prior.snoozedUntil }
        if snoozeWakeOn.isEmpty { snoozeWakeOn = prior.snoozeWakeOn }
        if groupID == nil {
            groupID = prior.groupID
            if groupName == nil { groupName = prior.groupName }
        } else if groupName == nil, groupID == prior.groupID {
            groupName = prior.groupName
        }
        if needsYouReason == nil { needsYouReason = prior.needsYouReason }
    }

    /// Sets one kind's held texts, keeping each one's place on the Mac where its text is unchanged.
    private mutating func replaceHeld(_ kind: RemoteHeldMessage.Kind, with texts: [String]) {
        var known = heldMessages.filter { $0.kind == kind }
        let replaced = texts.enumerated().map { index, text in
            if let at = known.firstIndex(where: { $0.text == text }) { return known.remove(at: at) }
            return RemoteHeldMessage(kind: kind, text: text, timestamp: Double(index))
        }
        heldMessages = kind == .steering ? replaced + heldMessages.filter { $0.kind != kind } : heldMessages.filter { $0.kind != kind } + replaced
    }

    /// What a saved list keeps: the row as Code shows it. The record-only fields (the folder, tool state and queues) are
    /// left out, so a field added to them never makes an older saved list unreadable.
    enum CodingKeys: String, CodingKey {
        case id, title, projectID, parentID, status, harnessID, model, permissionMode, suspension, triggerType, triggerSource,
             triggerToolCallID, pinned, unread, archivedAt, readAt, createdAt, updatedAt, latestRunAt, previewText, routineName,
             channelName, contextUsedTokens, contextTotalTokens, ephemeral, incognito, compare,
             settledAt, snoozedUntil, snoozeWakeOn, groupID, groupName, needsYouReason, serviceTier
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decodeIfPresent(String.self, forKey: .title)
        projectID = try c.decodeIfPresent(String.self, forKey: .projectID)
        parentID = try c.decodeIfPresent(String.self, forKey: .parentID)
        status = try c.decode(RemoteSessionStatus.self, forKey: .status)
        harnessID = try c.decodeIfPresent(String.self, forKey: .harnessID)
        model = try c.decodeIfPresent(RemoteModelSelection.self, forKey: .model)
        permissionMode = try c.decodeIfPresent(RemotePermissionMode.self, forKey: .permissionMode)
        suspension = try c.decodeIfPresent(RemoteSuspension.self, forKey: .suspension)
        triggerType = try c.decodeIfPresent(String.self, forKey: .triggerType)
        triggerSource = try c.decodeIfPresent(String.self, forKey: .triggerSource)
        triggerToolCallID = try c.decodeIfPresent(String.self, forKey: .triggerToolCallID)
        pinned = try c.decodeIfPresent(Bool.self, forKey: .pinned) ?? false
        unread = try c.decodeIfPresent(Bool.self, forKey: .unread) ?? false
        archivedAt = try c.decodeIfPresent(Date.self, forKey: .archivedAt)
        readAt = try c.decodeIfPresent(Date.self, forKey: .readAt)
        createdAt = try c.decodeIfPresent(Date.self, forKey: .createdAt)
        updatedAt = try c.decodeIfPresent(Date.self, forKey: .updatedAt)
        latestRunAt = try c.decodeIfPresent(Date.self, forKey: .latestRunAt)
        previewText = try c.decodeIfPresent(String.self, forKey: .previewText)
        routineName = try c.decodeIfPresent(String.self, forKey: .routineName)
        channelName = try c.decodeIfPresent(String.self, forKey: .channelName)
        contextUsedTokens = try c.decodeIfPresent(Int.self, forKey: .contextUsedTokens)
        contextTotalTokens = try c.decodeIfPresent(Int.self, forKey: .contextTotalTokens)
        ephemeral = try c.decodeIfPresent(Bool.self, forKey: .ephemeral) ?? false
        incognito = try c.decodeIfPresent(Bool.self, forKey: .incognito) ?? false
        compare = try c.decodeIfPresent(RemoteCompare.self, forKey: .compare)
        settledAt = try c.decodeIfPresent(Date.self, forKey: .settledAt)
        snoozedUntil = try c.decodeIfPresent(Date.self, forKey: .snoozedUntil)
        snoozeWakeOn = try c.decodeIfPresent([String].self, forKey: .snoozeWakeOn) ?? []
        groupID = try c.decodeIfPresent(String.self, forKey: .groupID)
        groupName = try c.decodeIfPresent(String.self, forKey: .groupName)
        needsYouReason = try c.decodeIfPresent(String.self, forKey: .needsYouReason)
        serviceTier = try c.decodeIfPresent(String.self, forKey: .serviceTier)
    }

    /// True when the thread has been settled via thread lifecycle.
    public var isSettledLifecycle: Bool { settledAt != nil }
    /// True while a snooze timer has not yet elapsed.
    public var isSnoozed: Bool { snoozedUntil.map { $0 > .now } ?? false }

    /// A complete, settled answer can be built. A stopped reply, tool result, or newer prompt cannot.
    public func planIsReady(after message: RemoteMessage?) -> Bool {
        guard planMode, status == .idle, let message, message.isAssistant, message.stopReason == "stop" else { return false }
        return message.parts.contains {
            guard case .text(let text) = $0 else { return false }
            return !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    /// Waiting on the person: an approval, secret, answer, confirm, or server-reported Needs You reason.
    public var needsYou: Bool {
        guard archivedAt == nil, !isSettledLifecycle, !isSnoozed else { return false }
        if status == .suspended && suspension?.isOpen == true && suspension?.kind != .other { return true }
        return needsYouReason != nil && !RemoteNeedsYouItem.isCompletion(needsYouReason)
    }

    public var isWorking: Bool { status == .running || (status == .suspended && !needsYou) }
    public var failed: Bool { status == .errored }
    public var displayTitle: String { title ?? "New chat" }
    public var lastActivity: Date { [updatedAt, latestRunAt, createdAt].compactMap { $0 }.max() ?? .distantPast }
}

/// A tool call inside an assistant message.
public struct RemoteToolCall: Sendable, Equatable, Identifiable, Codable {
    public var id: String
    public var name: String
    public var arguments: JSONValue
    /// The raw argument text while it streams, so a partial prefix can still produce a useful label.
    public var partialJson: String?

    public init(id: String, name: String, arguments: JSONValue = .null, partialJson: String? = nil) {
        self.id = id
        self.name = name
        self.arguments = arguments
        self.partialJson = partialJson
    }
}

/// A file attached to a message, as the Mac keeps it in the chat's `attachments/` folder. This is the object the
/// files channel answers an upload with and a message's attachments carry (the desktop's `fileAttachmentSchema`).
public struct RemoteAttachment: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    /// The name the Mac stored it under, which can differ from the one it was sent with.
    public var name: String
    public var mimeType: String
    /// Where it is in the chat's folder: `./attachments/<name>`.
    public var path: String

    public init(id: String, name: String, mimeType: String, path: String) {
        self.id = id
        self.name = name
        self.mimeType = mimeType
        self.path = path
    }

    /// Only files: a message's attachments also hold tabs, selections and mentions, which the desktop draws its own way.
    public init?(json: JSONValue) {
        guard (json["type"]?.string ?? "file") == "file", let name = json["name"]?.text else { return nil }
        self.init(id: json["id"]?.text ?? name, name: name, mimeType: json["mimeType"]?.text ?? "application/octet-stream",
                  path: json["path"]?.string ?? "")
    }

    public var json: JSONValue {
        ["id": .string(id), "type": "file", "name": .string(name), "mimeType": .string(mimeType), "path": .string(path)]
    }

    public var isImage: Bool { mimeType.hasPrefix("image/") }
}

/// One transcript row returned by `sessions.messageRows`, carrying the Mac's durable row ID needed by
/// `chats.fork` and `chats.rewind`.
public struct RemoteMessageRow: Sendable, Equatable, Identifiable, Codable {
    public let turnID: String?
    public let id: String
    public let messageKey: String?
    public let role: String
    public let timestamp: Date?

    public init(id: String, messageKey: String? = nil, role: String, timestamp: Date? = nil, turnID: String? = nil) {
        self.turnID = turnID
        self.id = id
        self.messageKey = messageKey
        self.role = role
        self.timestamp = timestamp
    }

    init?(json: JSONValue) {
        guard let id = json["id"]?.text, let role = json["role"]?.text else { return nil }
        self.init(id: id, messageKey: json["messageKey"]?.text, role: role, timestamp: json["timestamp"]?.date,
                  turnID: json["turnId"]?.text)
    }

    /// Attaches real Mac transcript row IDs from `rows` onto messages that do not already carry one, matching by
    /// role and timestamp in transcript order (mirroring desktop `runs.ts`).
    public static func attachIDs(to messages: [RemoteMessage], from rows: [RemoteMessageRow]) -> [RemoteMessage] {
        var remaining = rows
        return attachIDs(to: messages, consuming: &remaining)
    }

    static func attachIDs(to messages: [RemoteMessage], consuming rows: inout [RemoteMessageRow]) -> [RemoteMessage] {
        messages.map { message in
            guard message.id == nil else { return message }
            guard let index = matchIndex(role: message.role, timestamp: message.timestamp, in: rows) else { return message }
            var hydrated = message
            hydrated.id = rows.remove(at: index).id
            return hydrated
        }
    }

    /// Finds the Mac transcript row ID for a message with the given role and optional timestamp.
    public static func resolveID(role: String, timestamp: Date?, in rows: [RemoteMessageRow]) -> String? {
        matchIndex(role: role, timestamp: timestamp, in: rows).map { rows[$0].id }
    }

    private static func matchIndex(role: String, timestamp: Date?, in rows: [RemoteMessageRow]) -> Int? {
        if let timestamp {
            return rows.firstIndex { row in
                row.role == role && row.timestamp.map { abs($0.timeIntervalSince(timestamp)) <= 0.001 } == true
            }
        }
        return rows.firstIndex { $0.role == role }
    }
}

/// One verification check recorded by opt-in Verify-on-Stop before ending a coding turn.
public struct RemoteVerifyCheck: Sendable, Equatable, Hashable, Identifiable, Codable {
    public var command: String
    public var exitCode: Int?
    public var durationMs: Int
    public var passed: Bool
    public var summary: String

    public var id: String { "\(command)::\(exitCode ?? -1)::\(durationMs)" }

    public init(command: String, exitCode: Int? = nil, durationMs: Int = 0, passed: Bool, summary: String = "") {
        self.command = command
        self.exitCode = exitCode
        self.durationMs = durationMs
        self.passed = passed
        self.summary = summary
    }

    public init?(json: JSONValue) {
        guard let command = json["command"]?.text else { return nil }
        self.init(
            command: command,
            exitCode: json["exitCode"]?.int,
            durationMs: json["durationMs"]?.int ?? 0,
            passed: json["passed"]?.bool ?? (json["exitCode"]?.int == 0),
            summary: json["summary"]?.text ?? ""
        )
    }
}

/// Structured Verify-on-Stop evidence ledger attached to a completed turn (`role == "verify-evidence"`).
public struct RemoteVerifyEvidence: Sendable, Equatable, Hashable, Codable {
    public var turnID: String?
    public var timestamp: Date?
    public var passed: Bool
    public var durationMs: Int
    public var cwd: String?
    public var checks: [RemoteVerifyCheck]

    public init(turnID: String? = nil, timestamp: Date? = nil, passed: Bool, durationMs: Int = 0,
                cwd: String? = nil, checks: [RemoteVerifyCheck] = []) {
        self.turnID = turnID
        self.timestamp = timestamp
        self.passed = passed
        self.durationMs = durationMs
        self.cwd = cwd
        self.checks = checks
    }

    public init?(json: JSONValue?) {
        guard let json, case .object = json else { return nil }
        let checks = (json["checks"]?.array ?? []).compactMap(RemoteVerifyCheck.init(json:))
        guard !checks.isEmpty || json["passed"]?.bool != nil else { return nil }
        self.init(
            turnID: json["turnId"]?.text,
            timestamp: json["timestamp"]?.date,
            passed: json["passed"]?.bool ?? checks.allSatisfy(\.passed),
            durationMs: json["durationMs"]?.int ?? checks.reduce(0) { $0 + $1.durationMs },
            cwd: json["cwd"]?.text,
            checks: checks
        )
    }

    public var passedCount: Int { checks.filter(\.passed).count }
    public var failedCount: Int { checks.filter { !$0.passed }.count }

    /// Compact summary rendered inside a collapsed run row (e.g. "Verified · 2 checks").
    public var compactLabel: String {
        let total = checks.count
        if passed {
            if total == 0 { return "Verified" }
            return total == 1 ? "Verified · 1 check" : "Verified · \(total) checks"
        }
        let failed = max(1, failedCount)
        return total > 0 ? "\(failed) of \(total) checks failed" : "Verification failed"
    }
}

/// Opt-in Verify-on-Stop configuration for a chat or Project (`sessions.getVerifyOnStop` / `sessions.setVerifyOnStop`).
public struct RemoteVerifyOnStopConfig: Sendable, Equatable {
    public static let minTimeoutMs = 5_000
    public static let defaultTimeoutMs = 120_000
    public static let maxTimeoutMs = 900_000
    public static let maxCommands = 12

    public var enabled: Bool
    public var source: String
    public var commands: [String]
    public var detectedCommands: [String]
    public var autoDetect: Bool
    public var timeoutMs: Int
    public var runOnReadOnly: Bool
    /// True when this chat carries its own override (can be cleared back to Project default with `config: null`).
    public var hasChatOverride: Bool

    public init(enabled: Bool, source: String = "off", commands: [String] = [], detectedCommands: [String] = [],
                autoDetect: Bool = true, timeoutMs: Int = defaultTimeoutMs, runOnReadOnly: Bool = false,
                hasChatOverride: Bool = false) {
        self.enabled = enabled
        self.source = source
        self.commands = commands
        self.detectedCommands = detectedCommands
        self.autoDetect = autoDetect
        self.timeoutMs = Self.clampedTimeout(timeoutMs)
        self.runOnReadOnly = runOnReadOnly
        self.hasChatOverride = hasChatOverride
    }

    public init(json: JSONValue) {
        // `sessions.getVerifyOnStop` returns flat `{enabled, source, commands, detectedCommands, timeoutMs}`
        // alongside nested `effective: {enabled, commands?, autoDetect?, timeoutMs?, runOnReadOnly?}` (`chat?`, `project?`).
        // Read `autoDetect` and `runOnReadOnly` from `effective` first so nested-only fields are never dropped.
        let effectiveObj = json["effective"]?.object != nil ? json["effective"] : nil
        let inferredSource: String = {
            if let explicit = json["source"]?.text, !explicit.isEmpty { return explicit }
            if case .object = json["chat"] { return "chat" }
            if case .object = json["project"] { return "project" }
            let enabled = json["enabled"]?.bool ?? effectiveObj?["enabled"]?.bool ?? false
            return enabled ? "chat" : "off"
        }()
        let hasChatOverride: Bool = {
            if case .object = json["chat"] { return true }
            return inferredSource == "chat"
        }()
        let enabled = json["enabled"]?.bool ?? effectiveObj?["enabled"]?.bool ?? false
        let commands = (effectiveObj?["commands"]?.array ?? json["commands"]?.array ?? []).compactMap(\.text)
        let detected = (json["detectedCommands"]?.array ?? effectiveObj?["detectedCommands"]?.array ?? []).compactMap(\.text)
        let autoDetect = effectiveObj?["autoDetect"]?.bool ?? json["autoDetect"]?.bool ?? true
        let timeoutMs = effectiveObj?["timeoutMs"]?.int ?? json["timeoutMs"]?.int ?? Self.defaultTimeoutMs
        let runOnReadOnly = effectiveObj?["runOnReadOnly"]?.bool ?? json["runOnReadOnly"]?.bool ?? false
        self.init(
            enabled: enabled,
            source: inferredSource,
            commands: commands,
            detectedCommands: detected,
            autoDetect: autoDetect,
            timeoutMs: timeoutMs,
            runOnReadOnly: runOnReadOnly,
            hasChatOverride: hasChatOverride
        )
    }

    public static func clampedTimeout(_ ms: Int) -> Int {
        min(max(ms, minTimeoutMs), maxTimeoutMs)
    }

    public static func sanitizedCommands(_ commands: [String]) -> [String] {
        Array(commands.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }.prefix(maxCommands))
    }
}

/// Live or persisted per-turn performance and cost telemetry (`event.telemetry` on `message_update`, `message.auxTelemetry` on `message_end`).
public struct RemoteLiveTelemetry: Sendable, Equatable, Hashable, Codable {
    public var ttftMs: Double?
    public var elapsedMs: Int?
    public var outputTokens: Int?
    public var tokensPerSec: Double?
    public var costUsd: Double?
    public var estimated: Bool

    public init(ttftMs: Double? = nil, elapsedMs: Int? = nil, outputTokens: Int? = nil,
                tokensPerSec: Double? = nil, costUsd: Double? = nil, estimated: Bool = false) {
        self.ttftMs = ttftMs
        self.elapsedMs = elapsedMs
        self.outputTokens = outputTokens
        self.tokensPerSec = tokensPerSec
        self.costUsd = costUsd
        self.estimated = estimated
    }

    public init?(json: JSONValue?) {
        guard let json, case .object = json else { return nil }
        let ttftMs = json["ttftMs"]?.double
        let elapsedMs = json["elapsedMs"]?.int
        let outputTokens = json["outputTokens"]?.int
        let tokensPerSec = json["tokensPerSec"]?.double
        let costUsd = json["costUsd"]?.double
        guard ttftMs != nil || elapsedMs != nil || outputTokens != nil || tokensPerSec != nil || costUsd != nil else { return nil }
        self.init(
            ttftMs: ttftMs,
            elapsedMs: elapsedMs,
            outputTokens: outputTokens,
            tokensPerSec: tokensPerSec,
            costUsd: costUsd,
            estimated: json["estimated"]?.bool ?? false
        )
    }

    /// Quiet single-line summary for a reply footer or live turn (e.g. "0.8s TTFT · 68 tok/s · $0.012").
    public var compactSummary: String? {
        var parts: [String] = []
        if let ttftMs, ttftMs >= 0 {
            if ttftMs < 1_000 {
                parts.append("\(Int(ttftMs.rounded()))ms TTFT")
            } else {
                parts.append(String(format: "%.1fs TTFT", ttftMs / 1_000))
            }
        }
        if let tps = tokensPerSec, tps > 0 {
            let formatted = tps >= 100 ? "\(Int(tps.rounded()))" : String(format: "%.1f", tps)
            parts.append("\(formatted) tok/s")
        }
        if let cost = costUsd, cost > 0 {
            if cost < 0.01 {
                parts.append(String(format: "$%.4f", cost))
            } else {
                parts.append(String(format: "$%.3f", cost))
            }
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

/// One message of a chat’s transcript.
public struct RemoteMessage: Sendable, Equatable, Codable {
    public enum Part: Sendable, Equatable, Codable {
        case text(String)
        case thinking(String)
        case toolCall(RemoteToolCall)
        case image(mimeType: String)
        /// Kept so content indices line up with the Mac's streaming deltas.
        case other
    }

    /// The Mac's durable transcript row ID (JSONL offset string) when known, used by `chats.fork` and `chats.rewind`.
    public var id: String?
    public var role: String
    public var parts: [Part]
    public var timestamp: Date?
    public var errorMessage: String?
    public var stopReason: String?
    /// For tool results: the call they answer.
    public var toolCallID: String?
    public var toolName: String?
    public var isError: Bool
    /// For tool results: what the tool reported beyond its text, like a sub-agent's chat (`taskId`) or a CLI agent's model.
    public var details: JSONValue?
    /// The files sent with a user message. One sent from the desktop's composer has them on the `user-message-metadata`
    /// message just before it instead.
    public var attachments: [RemoteAttachment]
    /// Only explicit reply media. Images consumed by an agent (e.g. screen observations) stay in the tool trace.
    private var media: [RemoteGeneratedImage]?
    /// Structured Verify-on-Stop evidence ledger attached to `role == "verify-evidence"` transcript rows.
    public var verifyEvidence: RemoteVerifyEvidence?
    /// Per-turn speed & cost telemetry (`auxTelemetry`), when reported by the Mac.
    public var telemetry: RemoteLiveTelemetry?

    public init(id: String? = nil, role: String, parts: [Part], timestamp: Date? = nil, errorMessage: String? = nil, stopReason: String? = nil,
                toolCallID: String? = nil, toolName: String? = nil, isError: Bool = false, details: JSONValue? = nil,
                attachments: [RemoteAttachment] = [], verifyEvidence: RemoteVerifyEvidence? = nil,
                telemetry: RemoteLiveTelemetry? = nil) {
        self.id = id
        self.role = role
        self.parts = parts
        self.timestamp = timestamp
        self.errorMessage = errorMessage
        self.stopReason = stopReason
        self.toolCallID = toolCallID
        self.toolName = toolName
        self.isError = isError
        self.details = details
        self.attachments = attachments
        self.verifyEvidence = verifyEvidence
        self.telemetry = telemetry
    }

    public init?(json: JSONValue) {
        let payload = json["role"] != nil ? json : (json["msg"] ?? json)
        guard let role = payload["role"]?.text else { return nil }
        id = json["id"]?.text ?? payload["id"]?.text ?? json["messageId"]?.text ?? payload["messageId"]?.text
            ?? json["rowId"]?.text ?? payload["rowId"]?.text
        self.role = role
        if let text = payload["content"]?.string {
            parts = [.text(text)]
        } else {
            parts = (payload["content"]?.array ?? []).map(Self.part(from:))
        }
        timestamp = payload["timestamp"]?.date
        errorMessage = payload["errorMessage"]?.text
        stopReason = payload["stopReason"]?.text
        toolCallID = payload["toolCallId"]?.text
        toolName = payload["toolName"]?.text
        isError = payload["isError"]?.bool ?? false
        details = payload["details"]
        attachments = (payload["attachments"]?.array ?? []).compactMap(RemoteAttachment.init(json:))
        if isAssistant || isImageResult {
            let blocks = (payload["content"]?.array ?? []).compactMap(RemoteGeneratedImage.content)
            if !blocks.isEmpty { media = blocks }
        }
        verifyEvidence = role == "verify-evidence"
            ? RemoteVerifyEvidence(json: payload)
            : RemoteVerifyEvidence(json: payload["verifyEvidence"] ?? payload["details"]?["verifyEvidence"])
        telemetry = RemoteLiveTelemetry(json: payload["auxTelemetry"] ?? payload["telemetry"])
    }

    static func part(from json: JSONValue) -> Part {
        switch json["type"]?.string {
        case "text": .text(json["text"]?.string ?? "")
        case "thinking": .thinking(json["thinking"]?.string ?? json["text"]?.string ?? "")
        case "toolCall", "tool_use":
            // A call still streaming in a checkpoint carries its text so far, which the next delta goes on from.
            .toolCall(RemoteToolCall(id: json["id"]?.text ?? UUID().uuidString, name: json["name"]?.text ?? "tool", arguments: json["arguments"] ?? json["input"] ?? .null,
                                     partialJson: json["partialJson"]?.text))
        case "image": .image(mimeType: json["mimeType"]?.text ?? "image/png")
        default: .other
        }
    }

    public var text: String {
        parts.compactMap { if case .text(let text) = $0 { text } else { nil } }.joined()
    }

    public var toolCalls: [RemoteToolCall] {
        parts.compactMap { if case .toolCall(let call) = $0 { call } else { nil } }
    }

    public var isUser: Bool { role == "user" }
    public var isAssistant: Bool { role == "assistant" }
    public var isToolResult: Bool { role == "toolResult" }
    public var isVerifyEvidence: Bool { role == "verify-evidence" || verifyEvidence != nil }
    private var isImageResult: Bool {
        isToolResult && (toolName == "generate_image" || toolName == "attach_image")
    }

    var generatedImages: [RemoteGeneratedImage] {
        guard !isError, isAssistant || isToolResult else { return [] }
        var images = attachments.compactMap { RemoteGeneratedImage(attachment: $0.path, mimeType: $0.mimeType) }
        for file in details?["attachments"]?.array ?? [] {
            if let path = file["path"]?.string, let image = RemoteGeneratedImage(attachment: path, mimeType: file["mimeType"]?.text) {
                images.append(image)
            }
        }
        if isToolResult && toolName == "tool_call" {
            for result in details?["results"]?.array ?? [] {
                guard let name = result["name"]?.string, name == "attach_image" || name == "generate_image",
                      result["isError"]?.bool != true else { continue }
                images += (result["details"]?["images"]?.array ?? []).compactMap(RemoteGeneratedImage.init(json:))
            }
        }
        if isAssistant || isImageResult {
            let receipts = (details?["images"]?.array ?? []).compactMap(RemoteGeneratedImage.init(json:))
            // Image tools can send both their model preview and full-resolution receipts.
            images += receipts
            if isAssistant || receipts.isEmpty { images += media ?? [] }
        }
        return images
    }
    /// The desktop composer's attachments entry, which goes just before the user message it belongs to.
    public var isAttachmentsEntry: Bool { role == "user-message-metadata" }

    public static func user(_ text: String, attachments: [RemoteAttachment] = [], at date: Date = .now) -> RemoteMessage {
        RemoteMessage(role: "user", parts: [.text(text)], timestamp: date, attachments: attachments)
    }

    /// The prompt message the Mac's chat socket and `createAndPrompt` take. With attachments it is the pair the desktop's
    /// composer sends: the attachments in a message of their own, a millisecond before the words.
    public static func prompt(_ text: String, attachments: [RemoteAttachment] = [], at date: Date = .now) -> JSONValue {
        let timestamp = (date.timeIntervalSince1970 * 1000).rounded()
        let user: JSONValue = ["role": "user", "content": [["type": "text", "text": .string(text)]], "timestamp": .number(timestamp)]
        guard !attachments.isEmpty else { return user }
        return [["role": "user-message-metadata", "attachments": .array(attachments.map(\.json)), "timestamp": .number(timestamp - 1)], user]
    }
}

/// A model the Mac can run, including agent CLIs like Claude Code and Codex.
public struct RemoteModel: Sendable, Identifiable, Hashable, Codable {
    public enum FastModeState: Sendable, Hashable, Codable {
        case available
        case unavailable
        case cooldown(retryAt: Date?)

        public var canEnable: Bool { self == .available }
    }

    public var id: String
    public var name: String
    public var provider: String
    public var providerName: String?
    public var reasoning: Bool
    public var contextWindow: Int?
    public var thinkingLevels: [String]
    public var supportsFastMode: Bool
    public var fastModeState: FastModeState
    public var availableServiceTiers: [String]
    public var supportsVision: Bool

    public init(id: String, name: String, provider: String, reasoning: Bool = false, contextWindow: Int? = nil, thinkingLevels: [String] = [],
                supportsFastMode: Bool = false, supportsVision: Bool = false, providerName: String? = nil,
                fastModeState: FastModeState = .available, availableServiceTiers: [String] = []) {
        self.id = id
        self.name = name
        self.provider = provider
        let label = providerName?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.providerName = label?.isEmpty == false ? label : nil
        self.reasoning = reasoning
        self.contextWindow = contextWindow
        self.thinkingLevels = thinkingLevels
        self.supportsFastMode = supportsFastMode
        self.fastModeState = fastModeState
        self.availableServiceTiers = availableServiceTiers
        self.supportsVision = supportsVision
    }

    enum CodingKeys: String, CodingKey {
        case id, name, provider, providerName, reasoning, contextWindow, thinkingLevels,
             supportsFastMode, fastModeState, availableServiceTiers, supportsVision
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        provider = try c.decode(String.self, forKey: .provider)
        providerName = try c.decodeIfPresent(String.self, forKey: .providerName)
        reasoning = try c.decodeIfPresent(Bool.self, forKey: .reasoning) ?? false
        contextWindow = try c.decodeIfPresent(Int.self, forKey: .contextWindow)
        thinkingLevels = try c.decodeIfPresent([String].self, forKey: .thinkingLevels) ?? []
        supportsFastMode = try c.decodeIfPresent(Bool.self, forKey: .supportsFastMode) ?? false
        fastModeState = try c.decodeIfPresent(FastModeState.self, forKey: .fastModeState) ?? .available
        availableServiceTiers = try c.decodeIfPresent([String].self, forKey: .availableServiceTiers) ?? []
        supportsVision = try c.decodeIfPresent(Bool.self, forKey: .supportsVision) ?? false
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, let provider = json["provider"]?.text else { return nil }
        let diagnostics = json["diagnostics"]?.array?.first { $0["type"]?.text == "model_fast_mode" }?["details"]
        let fastModeState: FastModeState = switch diagnostics?["status"]?.text {
        case "off": .unavailable
        case "cooldown": .cooldown(retryAt: diagnostics?["retryAt"]?.date)
        default: .available
        }
        let tiers = (json["availableServiceTiers"]?.array ?? []).compactMap(\.text)
        self.init(
            id: id,
            name: json["name"]?.text ?? id,
            provider: provider,
            reasoning: json["reasoning"]?.bool ?? false,
            contextWindow: json["contextWindow"]?.int,
            thinkingLevels: (json["availableThinkingLevels"]?.array ?? []).compactMap(\.text),
            supportsFastMode: json["supportsFastMode"]?.bool ?? tiers.contains("priority"),
            supportsVision: json["supportsVision"]?.bool ?? false,
            providerName: json["providerName"]?.string,
            fastModeState: fastModeState,
            availableServiceTiers: tiers
        )
    }

    public var providerDisplayName: String { providerName ?? RemoteProviders.name(for: provider) }

    /// Every reasoning level the Mac says this model takes, Off and Minimal included.
    public var selectableThinkingLevels: [String] { thinkingLevels }

    public var key: String { "\(provider)/\(id)" }
    public var isAgentCLI: Bool { RemoteProviders.isAgentCLI(provider) }
    /// The desktop's trigger drops a leading "Claude ".
    public var shortName: String { name.hasPrefix("Claude ") ? String(name.dropFirst(7)) : name }

    public func selection(thinkingLevel: String? = nil, fast: Bool = false) -> RemoteModelSelection {
        let level = thinkingLevel.flatMap { thinkingLevels.contains($0) ? $0 : nil } ?? (thinkingLevels.contains("medium") ? "medium" : thinkingLevels.first ?? "off")
        return RemoteModelSelection(provider: provider, modelId: id, thinkingLevel: level, fastMode: fast && supportsFastMode)
    }

    public func matches(_ selection: RemoteModelSelection?) -> Bool {
        selection?.provider == provider && selection?.modelId == id
    }
}

public enum RemoteProviders {
    private static let codexLoginPrefix = "openai-codex-login-"

    public static func isNamedCodex(_ provider: String) -> Bool {
        guard provider.hasPrefix(codexLoginPrefix) else { return false }
        let id = provider.dropFirst(codexLoginPrefix.count)
        return id.utf8.count == 12 && id.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    public static func requiresHistoryTransfer(from source: String, to destination: String) -> Bool {
        source != destination && (isNamedCodex(source) || isNamedCodex(destination))
    }

    /// The desktop's names for its providers (provider-cli/integration.mjs).
    public static func name(for provider: String) -> String {
        if isNamedCodex(provider) { return "Codex · \(provider.dropFirst(codexLoginPrefix.count).prefix(6))" }
        return switch provider {
        case "claude-code": "Claude"
        case "openai-codex": "ChatGPT"
        case "cursor-cli": "Cursor"
        case "cursor-sdk": "Cursor SDK"
        case "grok-cli": "Grok Build"
        case "opencode-cli": "OpenCode CLI"
        case "muse-cli": "Muse Code"
        case "droid-cli": "Droid"
        case "pi", "pi-cli": "Pi"
        case "fx-cli": "fx"
        case "kiro-cli": "Kiro"
        case "antigravity-cli": "Antigravity"
        case "copilot-cli": "GitHub Copilot CLI"
        case "gemini-cli": "Gemini CLI"
        case "local-agent-cli": "Local agents"
        case "anthropic": "Anthropic"
        case "openai": "OpenAI"
        case "google": "Google"
        case "xai": "xAI"
        case "openrouter": "OpenRouter"
        case "vercel-ai-gateway": "Vercel AI Gateway"
        case "groq": "Groq"
        case "mistral": "Mistral"
        case "deepseek": "DeepSeek"
        case "ollama": "Ollama"
        case "lmstudio": "LM Studio"
        case "aux": "Aux"
        default: provider.split(separator: "-").map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: " ")
        }
    }

    /// How the Mac reaches the provider, under its name in the picker.
    public static func subtitle(for provider: String) -> String? {
        switch provider {
        case "claude-code": "Your Claude plan, through Claude Code"
        case "openai-codex": "Your ChatGPT plan, through Codex"
        case "muse-cli": "Your Meta plan, through Muse Code"
        case "droid-cli": "Your Factory plan, through Droid"
        case "local-agent-cli": "Agent Client Protocol agents on your Mac"
        case "cursor-sdk": "Cursor agent on your Mac"
        default: isAgentCLI(provider) ? "Agent CLI on your Mac" : nil
        }
    }

    /// Agent CLIs work in a project's folder on the Mac: the way to code from the phone.
    public static func isAgentCLI(_ provider: String) -> Bool {
        provider.hasSuffix("-cli") || provider == "claude-code" || provider == "openai-codex" || provider == "cursor-sdk" || provider == "pi" || isNamedCodex(provider)
    }

    public static func thinkingLabel(_ level: String) -> String {
        switch level {
        case "xhigh": "Extra High"
        case "max": "Max"
        case "ultra": "Ultra"
        default: level.prefix(1).uppercased() + level.dropFirst()
        }
    }
}

/// A project on the Mac: a folder its agents and CLIs work in.
public struct RemoteProject: Sendable, Identifiable, Hashable, Codable {
    public struct ModelPolicy: Sendable, Hashable, Codable {
        public let preferred: RemoteModelSelection?
        public let allowedProviders: [String]

        public init(preferred: RemoteModelSelection? = nil, allowedProviders: [String] = []) {
            self.allowedProviders = allowedProviders
            self.preferred = preferred.flatMap { allowedProviders.isEmpty || allowedProviders.contains($0.provider) ? $0 : nil }
        }

        init?(json: JSONValue?) {
            guard let entries = json?["allowedProviders"]?.array, entries.allSatisfy({ $0.string != nil }) else { return nil }
            self.init(preferred: RemoteModelSelection(json: json?["preferred"]), allowedProviders: entries.compactMap(\.string))
        }

        public var hasRules: Bool { preferred != nil || !allowedProviders.isEmpty }

        public func allows(_ provider: String) -> Bool {
            allowedProviders.isEmpty || allowedProviders.contains(provider)
        }
    }

    public var id: String
    public var name: String
    public var icon: String?
    public var color: String?
    public var workspacePath: String?
    public var additionalFolders: [String]
    public var lastActiveAt: Date?
    public var archived: Bool
    public var dictationVocabulary: [String]?
    public var modelPolicy: ModelPolicy?

    public init(id: String, name: String, icon: String? = nil, color: String? = nil, workspacePath: String? = nil, additionalFolders: [String] = [],
                lastActiveAt: Date? = nil, archived: Bool = false, dictationVocabulary: [String]? = nil, modelPolicy: ModelPolicy? = nil) {
        self.id = id
        self.name = name
        self.icon = icon
        self.color = color
        self.workspacePath = workspacePath
        self.additionalFolders = additionalFolders
        self.lastActiveAt = lastActiveAt
        self.archived = archived
        self.dictationVocabulary = dictationVocabulary
        self.modelPolicy = modelPolicy
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text else { return nil }
        self.init(
            id: id,
            name: json["name"]?.text ?? "Project",
            icon: json["icon"]?.text ?? json["icon"]?["value"]?.text,
            color: json["color"]?.text,
            workspacePath: json["workspacePath"]?.text,
            additionalFolders: (json["additionalFolders"]?.array ?? []).compactMap(\.string).filter { !$0.isEmpty },
            lastActiveAt: json["lastActiveAt"]?.date ?? json["updatedAt"]?.date,
            archived: !(json["archivedAt"] ?? .null).isNull,
            dictationVocabulary: json["dictationVocabulary"]?.array?.compactMap(\.string),
            modelPolicy: ModelPolicy(json: json["modelPolicy"])
        )
    }

    /// The folder's last path component, e.g. "field-notes".
    public var folderName: String? {
        workspacePath.map { URL(fileURLWithPath: $0).lastPathComponent }
    }
}

/// A browser profile on the Mac the agent can browse with.
public struct RemoteBrowserProfile: Sendable, Identifiable, Hashable {
    public var id: String
    public var label: String
    public var connected: Bool

    public init?(json: JSONValue) {
        guard let id = json["profileId"]?.text ?? json["id"]?.text else { return nil }
        self.id = id
        label = json["label"]?.text ?? id
        connected = json["connected"]?.bool ?? false
    }
}

private extension String {
    /// Nil for an empty or blank string.
    var nilIfBlank: String? { trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : self }
}
