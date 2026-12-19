import Foundation

/// A named parameter collected before running a compiled Playbook / Fast Action (`playbooks.*`).
public struct RemotePlaybookParam: Sendable, Equatable, Hashable, Identifiable {
    public enum ValueType: String, Sendable, Equatable, Hashable {
        case string, number, boolean
    }

    public var name: String
    public var label: String
    public var type: ValueType
    public var kind: String?
    public var defaultValue: String?
    public var defaultBool: Bool?
    public var required: Bool

    public var id: String { name }

    public init(name: String, label: String, type: ValueType = .string, kind: String? = nil,
                defaultValue: String? = nil, defaultBool: Bool? = nil, required: Bool = false) {
        self.name = name
        self.label = label
        self.type = type
        self.kind = kind
        self.defaultValue = defaultValue
        self.defaultBool = defaultBool
        self.required = required
    }

    public init?(json: JSONValue) {
        guard let name = json["name"]?.text else { return nil }
        let type = json["type"]?.string.flatMap(ValueType.init(rawValue:)) ?? .string
        let rawDefault = json["defaultValue"]
        let defaultString: String? = if let s = rawDefault?.string { s }
            else if let n = rawDefault?.double {
                n.rounded() == n ? String(Int(n)) : String(n)
            } else { nil }
        self.init(
            name: name,
            label: json["label"]?.text ?? name,
            type: type,
            kind: json["kind"]?.text,
            defaultValue: defaultString,
            defaultBool: rawDefault?.bool,
            required: json["required"]?.bool ?? false
        )
    }

    public var initialText: String { defaultValue ?? "" }
    public var initialBool: Bool { defaultBool ?? false }
}

/// One deterministic step inside a compiled Playbook.
public struct RemotePlaybookStep: Sendable, Equatable, Hashable, Identifiable {
    public var index: Int
    public var domain: String
    public var intent: String
    public var detail: String?

    public var id: String { "\(index)::\(domain)::\(intent)" }

    public init(index: Int, domain: String, intent: String, detail: String? = nil) {
        self.index = index
        self.domain = domain
        self.intent = intent
        self.detail = detail
    }

    public init(json: JSONValue, index: Int) {
        let domain = json["domain"]?.text ?? json["kind"]?.text ?? "workflow"
        let intentCandidate = json["intent"]?.text ?? json["summary"]?.text ?? json["label"]?.text ?? json["action"]?.text
        let intent = intentCandidate ?? "Step \(index + 1)"
        let detail = json["target"]?.text ?? json["url"]?.text ?? json["command"]?.text
        self.init(index: index, domain: domain, intent: intent, detail: detail)
    }
}

/// Versioned self-healing repair record on a compiled Playbook (`playbooks.revertRepair`).
public struct RemotePlaybookRepair: Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var repairedAt: Date?
    public var stepIndex: Int
    public var reason: String
    public var summary: String
    public var insertedCount: Int

    public init(id: String, repairedAt: Date? = nil, stepIndex: Int, reason: String, summary: String, insertedCount: Int = 0) {
        self.id = id
        self.repairedAt = repairedAt
        self.stepIndex = stepIndex
        self.reason = reason
        self.summary = summary
        self.insertedCount = insertedCount
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text else { return nil }
        self.init(
            id: id,
            repairedAt: json["repairedAt"]?.date,
            stepIndex: json["stepIndex"]?.int ?? 0,
            reason: json["reason"]?.text ?? "",
            summary: json["summary"]?.text ?? "Repaired step",
            insertedCount: json["insertedCount"]?.int ?? 0
        )
    }
}

/// Run statistics for a compiled Playbook.
public struct RemotePlaybookStats: Sendable, Equatable, Hashable {
    public var runs: Int
    public var lastRunAt: Date?
    public var lastDurationMs: Int?
    public var lastLlmCalls: Int?
    public var lastStatus: String?
    public var lastError: String?

    public init(runs: Int = 0, lastRunAt: Date? = nil, lastDurationMs: Int? = nil,
                lastLlmCalls: Int? = nil, lastStatus: String? = nil, lastError: String? = nil) {
        self.runs = runs
        self.lastRunAt = lastRunAt
        self.lastDurationMs = lastDurationMs
        self.lastLlmCalls = lastLlmCalls
        self.lastStatus = lastStatus
        self.lastError = lastError
    }

    public init?(json: JSONValue?) {
        guard let json, case .object = json else { return nil }
        self.init(
            runs: json["runs"]?.int ?? 0,
            lastRunAt: json["lastRunAt"]?.date,
            lastDurationMs: json["lastDurationMs"]?.int,
            lastLlmCalls: json["lastLlmCalls"]?.int,
            lastStatus: json["lastStatus"]?.text,
            lastError: json["lastError"]?.text
        )
    }
}

/// A compiled "$0-token" deterministic Playbook / Fast Action on the paired Mac (`playbooks.list`).
public struct RemoteCompiledPlaybook: Sendable, Equatable, Hashable, Identifiable {
    public enum Kind: String, Sendable, Equatable, Hashable {
        case browser, mac, workflow

        public var symbol: String {
            switch self {
            case .browser: "safari"
            case .mac: "macwindow"
            case .workflow: "bolt"
            }
        }
    }

    public var id: String
    public var slug: String
    public var name: String
    public var description: String?
    public var kind: Kind
    public var space: String
    public var target: String
    public var params: [RemotePlaybookParam]
    public var steps: [RemotePlaybookStep]
    public var sourceType: String?
    public var sourceChatID: String?
    public var repairs: [RemotePlaybookRepair]
    public var stats: RemotePlaybookStats?
    public var createdAt: Date?
    public var updatedAt: Date?

    public init(id: String, slug: String = "", name: String, description: String? = nil, kind: Kind = .workflow,
                space: String = "", target: String = "", params: [RemotePlaybookParam] = [],
                steps: [RemotePlaybookStep] = [], sourceType: String? = nil, sourceChatID: String? = nil,
                repairs: [RemotePlaybookRepair] = [], stats: RemotePlaybookStats? = nil,
                createdAt: Date? = nil, updatedAt: Date? = nil) {
        self.id = id
        self.slug = slug.isEmpty ? id : slug
        self.name = name
        self.description = description
        self.kind = kind
        self.space = space
        self.target = target
        self.params = params
        self.steps = steps
        self.sourceType = sourceType
        self.sourceChatID = sourceChatID
        self.repairs = repairs
        self.stats = stats
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, let name = json["name"]?.text else { return nil }
        let kind = json["kind"]?.string.flatMap(Kind.init(rawValue:)) ?? .workflow
        let steps = (json["steps"]?.array ?? []).enumerated().map { RemotePlaybookStep(json: $0.element, index: $0.offset) }
        self.init(
            id: id,
            slug: json["slug"]?.text ?? id,
            name: name,
            description: json["description"]?.text,
            kind: kind,
            space: json["space"]?.text ?? "",
            target: json["target"]?.text ?? "",
            params: (json["params"]?.array ?? []).compactMap(RemotePlaybookParam.init(json:)),
            steps: steps,
            sourceType: json["source"]?["type"]?.text,
            sourceChatID: json["source"]?["chatId"]?.text,
            repairs: (json["repairs"]?.array ?? []).compactMap(RemotePlaybookRepair.init(json:)),
            stats: RemotePlaybookStats(json: json["stats"]),
            createdAt: json["createdAt"]?.date,
            updatedAt: json["updatedAt"]?.date
        )
    }

    public var displayTarget: String {
        if kind == .browser, let url = URL(string: target), let host = url.host() {
            return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
        }
        return target
    }
}

/// Preview of compiling a completed Mac chat into a reusable Fast Action (`playbooks.previewFromChat`).
public struct RemotePlaybookCompilePreview: Sendable, Equatable {
    public var eligible: Bool
    public var stepCount: Int
    public var domains: [String]
    public var draftName: String
    public var draftDescription: String
    public var draftKind: RemoteCompiledPlaybook.Kind
    public var draftParams: [RemotePlaybookParam]
    public var draftSteps: [RemotePlaybookStep]

    public init(eligible: Bool, stepCount: Int, domains: [String] = [], draftName: String = "",
                draftDescription: String = "", draftKind: RemoteCompiledPlaybook.Kind = .workflow,
                draftParams: [RemotePlaybookParam] = [], draftSteps: [RemotePlaybookStep] = []) {
        self.eligible = eligible
        self.stepCount = stepCount
        self.domains = domains
        self.draftName = draftName
        self.draftDescription = draftDescription
        self.draftKind = draftKind
        self.draftParams = draftParams
        self.draftSteps = draftSteps
    }

    public init(json: JSONValue) {
        let draft = json["draft"]
        let steps = (draft?["steps"]?.array ?? []).enumerated().map { RemotePlaybookStep(json: $0.element, index: $0.offset) }
        self.init(
            eligible: json["eligible"]?.bool ?? false,
            stepCount: json["stepCount"]?.int ?? steps.count,
            domains: (json["domains"]?.array ?? []).compactMap(\.text),
            draftName: draft?["name"]?.text ?? "",
            draftDescription: draft?["description"]?.text ?? "",
            draftKind: draft?["kind"]?.string.flatMap(RemoteCompiledPlaybook.Kind.init(rawValue:)) ?? .workflow,
            draftParams: (draft?["params"]?.array ?? []).compactMap(RemotePlaybookParam.init(json:)),
            draftSteps: steps
        )
    }
}

/// One executed step reported in `playbooks.run` result.
public struct RemotePlaybookRunStep: Sendable, Equatable, Identifiable {
    public enum Status: String, Sendable, Equatable {
        case running, ok, healed, skipped, failed
    }

    public var index: Int
    public var domain: String
    public var intent: String
    public var status: Status
    public var durationMs: Int
    public var detail: String?
    public var error: String?

    public var id: Int { index }

    public init(index: Int, domain: String, intent: String, status: Status, durationMs: Int = 0,
                detail: String? = nil, error: String? = nil) {
        self.index = index
        self.domain = domain
        self.intent = intent
        self.status = status
        self.durationMs = durationMs
        self.detail = detail
        self.error = error
    }

    public init(json: JSONValue, fallbackIndex: Int) {
        self.init(
            index: json["index"]?.int ?? fallbackIndex,
            domain: json["domain"]?.text ?? "workflow",
            intent: json["intent"]?.text ?? "Step \(fallbackIndex + 1)",
            status: json["status"]?.string.flatMap(Status.init(rawValue:)) ?? .ok,
            durationMs: json["durationMs"]?.int ?? 0,
            detail: json["detail"]?.text,
            error: json["error"]?.text
        )
    }
}

/// Final result of running a compiled Playbook (`playbooks.run`).
public struct RemotePlaybookRunResult: Sendable, Equatable {
    public enum Status: String, Sendable, Equatable {
        case ok, healed, failed
    }

    public var ok: Bool
    public var runID: String
    public var playbookID: String
    public var playbookName: String
    public var status: Status
    public var durationMs: Int
    public var llmCalls: Int
    public var repaired: Bool
    public var repairEntry: RemotePlaybookRepair?
    public var steps: [RemotePlaybookRunStep]
    public var error: String?

    public init(ok: Bool, runID: String, playbookID: String, playbookName: String, status: Status,
                durationMs: Int = 0, llmCalls: Int = 0, repaired: Bool = false,
                repairEntry: RemotePlaybookRepair? = nil, steps: [RemotePlaybookRunStep] = [], error: String? = nil) {
        self.ok = ok
        self.runID = runID
        self.playbookID = playbookID
        self.playbookName = playbookName
        self.status = status
        self.durationMs = durationMs
        self.llmCalls = llmCalls
        self.repaired = repaired
        self.repairEntry = repairEntry
        self.steps = steps
        self.error = error
    }

    public init(json: JSONValue) {
        let ok = json["ok"]?.bool ?? false
        let status = json["status"]?.string.flatMap(Status.init(rawValue:)) ?? (ok ? .ok : .failed)
        let steps = (json["steps"]?.array ?? []).enumerated().map { RemotePlaybookRunStep(json: $0.element, fallbackIndex: $0.offset) }
        self.init(
            ok: ok,
            runID: json["runId"]?.text ?? UUID().uuidString,
            playbookID: json["playbookId"]?.text ?? "",
            playbookName: json["playbookName"]?.text ?? "Fast Action",
            status: status,
            durationMs: json["durationMs"]?.int ?? 0,
            llmCalls: json["llmCalls"]?.int ?? 0,
            repaired: json["repaired"]?.bool ?? false,
            repairEntry: json["repairEntry"].flatMap(RemotePlaybookRepair.init(json:)),
            steps: steps,
            error: json["error"]?.text
        )
    }
}

/// Live step-by-step progress broadcast over `/ws/event-bus?pattern=session:*` (`session:playbook-run`).
public struct RemotePlaybookRunProgress: Sendable, Equatable {
    public var runID: String
    public var playbookID: String
    public var playbookName: String
    public var stepIndex: Int
    public var stepCount: Int
    public var stepIntent: String
    public var status: String
    public var llmCalls: Int
    public var repaired: Bool
    public var durationMs: Int
    public var error: String?

    public init(runID: String, playbookID: String, playbookName: String, stepIndex: Int, stepCount: Int,
                stepIntent: String, status: String, llmCalls: Int = 0, repaired: Bool = false,
                durationMs: Int = 0, error: String? = nil) {
        self.runID = runID
        self.playbookID = playbookID
        self.playbookName = playbookName
        self.stepIndex = stepIndex
        self.stepCount = stepCount
        self.stepIntent = stepIntent
        self.status = status
        self.llmCalls = llmCalls
        self.repaired = repaired
        self.durationMs = durationMs
        self.error = error
    }

    public init?(json: JSONValue) {
        guard let runID = json["runId"]?.text, let playbookID = json["playbookId"]?.text else { return nil }
        self.init(
            runID: runID,
            playbookID: playbookID,
            playbookName: json["playbookName"]?.text ?? "Fast Action",
            stepIndex: json["stepIndex"]?.int ?? 0,
            stepCount: json["stepCount"]?.int ?? 0,
            stepIntent: json["stepIntent"]?.text ?? "",
            status: json["status"]?.text ?? "running",
            llmCalls: json["llmCalls"]?.int ?? 0,
            repaired: json["repaired"]?.bool ?? false,
            durationMs: json["durationMs"]?.int ?? 0,
            error: json["error"]?.text
        )
    }
}

public extension RemoteControl {
    /// Lists compiled "$0" Playbooks / Fast Actions on the paired Mac (`playbooks.list`). Empty on older Macs.
    func compiledPlaybooks(host: String, space: String? = nil) async throws -> [RemoteCompiledPlaybook] {
        var input: [String: JSONValue] = [:]
        if let space { input["space"] = .string(space) }
        do {
            let result = try await call("playbooks.list", host: host, input: .object(input))
            return (result.array ?? result["playbooks"]?.array ?? []).compactMap(RemoteCompiledPlaybook.init(json:))
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return []
        }
    }

    /// Checks whether a completed Mac chat can be compiled into a Fast Action (`playbooks.previewFromChat`). Nil on older Macs.
    func previewPlaybookFromChat(_ sessionID: String, host: String) async throws -> RemotePlaybookCompilePreview? {
        do {
            let result = try await call("playbooks.previewFromChat", host: host, input: ["sessionId": .string(sessionID)])
            return RemotePlaybookCompilePreview(json: result)
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return nil
        }
    }

    /// Compiles a completed Mac chat into a reusable deterministic Playbook (`playbooks.compileFromChat`).
    func compilePlaybookFromChat(_ sessionID: String, name: String? = nil, description: String? = nil,
                                 host: String) async throws -> RemoteCompiledPlaybook {
        var input: [String: JSONValue] = ["sessionId": .string(sessionID)]
        if let name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            input["name"] = .string(name.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        if let description, !description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            input["description"] = .string(description.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        let result = try await call("playbooks.compileFromChat", host: host, input: .object(input))
        guard let playbook = RemoteCompiledPlaybook(json: result) else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac compiled the Fast Action but sent back something unexpected.")
        }
        return playbook
    }

    /// Runs a compiled Playbook deterministically on the paired Mac (`playbooks.run`).
    func runCompiledPlaybook(_ id: String, params: [String: JSONValue] = [:], selfHeal: Bool = true,
                             runID: String = UUID().uuidString, host: String) async throws -> RemotePlaybookRunResult {
        var input: [String: JSONValue] = [
            "id": .string(id),
            "selfHeal": .bool(selfHeal),
            "runId": .string(runID),
        ]
        if !params.isEmpty { input["params"] = .object(params) }
        return RemotePlaybookRunResult(json: try await call("playbooks.run", host: host, input: .object(input)))
    }

    /// Reverts a self-healed step repair back to the previous snapshot (`playbooks.revertRepair`).
    @discardableResult
    func revertPlaybookRepair(_ id: String, repairID: String? = nil, host: String) async throws -> RemoteCompiledPlaybook? {
        var input: [String: JSONValue] = ["id": .string(id)]
        if let repairID { input["repairId"] = .string(repairID) }
        let result = try await call("playbooks.revertRepair", host: host, input: .object(input))
        return result["playbook"].flatMap(RemoteCompiledPlaybook.init(json:))
    }

    /// Deletes a compiled Playbook on the paired Mac (`playbooks.delete`).
    func deleteCompiledPlaybook(_ id: String, host: String) async throws {
        _ = try await call("playbooks.delete", host: host, input: ["id": .string(id)])
    }
}
