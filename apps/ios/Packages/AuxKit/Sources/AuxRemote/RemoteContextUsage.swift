import Foundation

/// Structured context usage breakdown returned by `sessions.contextUsage` (apps/daemon/src/engine/context-usage.ts).
/// Works for both API and coding-CLI chats; falls back cleanly to nil on older Macs.
public struct RemoteContextUsage: Sendable, Equatable {
    public struct Measurement: Sendable, Equatable {
        public var tokens: Int
        public var source: String
        public var timestamp: Date?

        public init(tokens: Int, source: String, timestamp: Date? = nil) {
            self.tokens = tokens
            self.source = source
            self.timestamp = timestamp
        }

        public init?(json: JSONValue?) {
            guard let json, case .object = json, let tokens = json["tokens"]?.int else { return nil }
            self.init(tokens: max(0, tokens), source: json["source"]?.text ?? "stored", timestamp: Self.parseDate(json["timestamp"]))
        }

        fileprivate static func parseDate(_ value: JSONValue?) -> Date? {
            if let number = value?.double, number.isFinite, number > 0 {
                return Date(timeIntervalSince1970: number > 1e11 ? number / 1000 : number)
            }
            return value?.date
        }
    }

    public struct Category: Sendable, Equatable, Identifiable {
        public var id: String
        public var label: String
        public var tokens: Int
        public var share: Double

        public init(id: String, label: String, tokens: Int, share: Double) {
            self.id = id
            self.label = label
            self.tokens = tokens
            self.share = share
        }

        public init?(json: JSONValue) {
            guard let id = json["id"]?.text, !id.isEmpty else { return nil }
            self.init(
                id: id,
                label: json["label"]?.text ?? id,
                tokens: max(0, json["tokens"]?.int ?? 0),
                share: max(0, min(1, json["share"]?.double ?? 0))
            )
        }
    }

    public struct TopItem: Sendable, Equatable, Identifiable {
        public var category: String
        public var label: String
        public var tokens: Int
        public var detail: String?

        public var id: String { "\(category)::\(label)::\(tokens)::\(detail ?? "")" }

        public init(category: String, label: String, tokens: Int, detail: String? = nil) {
            self.category = category
            self.label = label
            self.tokens = tokens
            self.detail = detail
        }

        public init?(json: JSONValue) {
            guard let label = json["label"]?.text, !label.isEmpty else { return nil }
            self.init(
                category: json["category"]?.text ?? "conversation",
                label: label,
                tokens: max(0, json["tokens"]?.int ?? 0),
                detail: json["detail"]?.text
            )
        }
    }

    public struct Schema: Sendable, Equatable, Identifiable {
        public var name: String
        public var tokens: Int
        public var server: String?

        public var id: String { "\(server ?? "core")::\(name)" }

        public init(name: String, tokens: Int, server: String? = nil) {
            self.name = name
            self.tokens = tokens
            self.server = server
        }

        public init?(json: JSONValue) {
            guard let name = json["name"]?.text, !name.isEmpty else { return nil }
            self.init(name: name, tokens: max(0, json["tokens"]?.int ?? 0), server: json["server"]?.text)
        }
    }

    public struct Cache: Sendable, Equatable {
        public var lastCacheRead: Int
        public var lastCacheWrite: Int
        public var ttlMs: Int
        public var expiresAt: Date?
        public var routeBehavior: String
        public var warmEligible: Bool
        public var preExpiryCompactDue: Bool

        public init(lastCacheRead: Int = 0, lastCacheWrite: Int = 0, ttlMs: Int = 0, expiresAt: Date? = nil,
                    routeBehavior: String = "unknown", warmEligible: Bool = false, preExpiryCompactDue: Bool = false) {
            self.lastCacheRead = lastCacheRead
            self.lastCacheWrite = lastCacheWrite
            self.ttlMs = ttlMs
            self.expiresAt = expiresAt
            self.routeBehavior = routeBehavior
            self.warmEligible = warmEligible
            self.preExpiryCompactDue = preExpiryCompactDue
        }

        public init?(json: JSONValue?) {
            guard let json, case .object = json else { return nil }
            let read = max(0, json["lastCacheRead"]?.int ?? 0)
            let write = max(0, json["lastCacheWrite"]?.int ?? 0)
            let ttlMs = max(0, json["ttlMs"]?.int ?? 0)
            let expiresAt = Measurement.parseDate(json["expiresAt"])
            let routeBehavior = json["routeBehavior"]?.text ?? "unknown"
            let warmEligible = json["warmEligible"]?.bool ?? false
            let preExpiryCompactDue = json["preExpiryCompactDue"]?.bool ?? false
            self.init(
                lastCacheRead: read,
                lastCacheWrite: write,
                ttlMs: ttlMs,
                expiresAt: expiresAt,
                routeBehavior: routeBehavior,
                warmEligible: warmEligible,
                preExpiryCompactDue: preExpiryCompactDue
            )
        }

        /// Prompt-cache hit rate (0...1), or nil when neither read nor write tokens have been observed yet.
        public var hitRate: Double? {
            let total = lastCacheRead + lastCacheWrite
            guard total > 0 else { return nil }
            return Double(lastCacheRead) / Double(total)
        }

        /// Seconds remaining until prompt-cache expiry at `now`, or nil if no expiry is tracked.
        public func remainingSeconds(at now: Date = .now) -> TimeInterval? {
            expiresAt.map { max(0, $0.timeIntervalSince(now)) }
        }

        public func isWarm(at now: Date = .now) -> Bool {
            guard let remaining = remainingSeconds(at: now) else { return false }
            return remaining > 0
        }
    }

    public struct RateLimits: Sendable, Equatable {
        public var requestsRemaining: Int?
        public var requestsLimit: Int?
        public var requestsResetAt: Date?
        public var tokensRemaining: Int?
        public var tokensLimit: Int?
        public var tokensResetAt: Date?
        public var updatedAt: Date?

        public init(requestsRemaining: Int? = nil, requestsLimit: Int? = nil, requestsResetAt: Date? = nil,
                    tokensRemaining: Int? = nil, tokensLimit: Int? = nil, tokensResetAt: Date? = nil,
                    updatedAt: Date? = nil) {
            self.requestsRemaining = requestsRemaining
            self.requestsLimit = requestsLimit
            self.requestsResetAt = requestsResetAt
            self.tokensRemaining = tokensRemaining
            self.tokensLimit = tokensLimit
            self.tokensResetAt = tokensResetAt
            self.updatedAt = updatedAt
        }

        public init?(json: JSONValue?) {
            guard let json, case .object = json else { return nil }
            let reqRem = json["requestsRemaining"]?.int
            let reqLim = json["requestsLimit"]?.int
            let tokRem = json["tokensRemaining"]?.int
            let tokLim = json["tokensLimit"]?.int
            guard reqRem != nil || reqLim != nil || tokRem != nil || tokLim != nil else { return nil }
            self.init(
                requestsRemaining: reqRem,
                requestsLimit: reqLim,
                requestsResetAt: Measurement.parseDate(json["requestsResetAt"]),
                tokensRemaining: tokRem,
                tokensLimit: tokLim,
                tokensResetAt: Measurement.parseDate(json["tokensResetAt"]),
                updatedAt: Measurement.parseDate(json["updatedAt"])
            )
        }

        public var requestsRemainingFraction: Double? {
            guard let rem = requestsRemaining, let lim = requestsLimit, lim > 0 else { return nil }
            return min(1, max(0, Double(rem) / Double(lim)))
        }

        public var tokensRemainingFraction: Double? {
            guard let rem = tokensRemaining, let lim = tokensLimit, lim > 0 else { return nil }
            return min(1, max(0, Double(rem) / Double(lim)))
        }
    }

    public var sessionID: String
    public var provider: String
    public var modelID: String
    public var totalUsed: Int
    public var contextWindow: Int
    public var windowSource: String
    public var autoCompactThreshold: Int?
    public var estimated: Bool
    public var measurement: Measurement?
    public var schemaSource: String
    public var schemas: [Schema]
    public var categories: [Category]
    public var topItems: [TopItem]
    public var cache: Cache?
    public var rateLimits: RateLimits?
    public var messageControls: RemoteMessageControls?
    public var capturedAt: Date?

    public init(sessionID: String, provider: String = "", modelID: String = "", totalUsed: Int, contextWindow: Int,
                windowSource: String = "catalog", autoCompactThreshold: Int? = nil, estimated: Bool = true,
                measurement: Measurement? = nil, schemaSource: String = "active", schemas: [Schema] = [],
                categories: [Category] = [], topItems: [TopItem] = [], cache: Cache? = nil,
                rateLimits: RateLimits? = nil, messageControls: RemoteMessageControls? = nil, capturedAt: Date? = nil) {
        self.sessionID = sessionID
        self.provider = provider
        self.modelID = modelID
        self.totalUsed = totalUsed
        self.contextWindow = contextWindow
        self.windowSource = windowSource
        self.autoCompactThreshold = autoCompactThreshold
        self.estimated = estimated
        self.measurement = measurement
        self.schemaSource = schemaSource
        self.schemas = schemas
        self.categories = categories
        self.topItems = topItems
        self.cache = cache
        self.rateLimits = rateLimits
        self.messageControls = messageControls
        self.capturedAt = capturedAt
    }

    public init?(json: JSONValue) {
        guard case .object = json, let sessionID = json["sessionId"]?.text else { return nil }
        self.init(
            sessionID: sessionID,
            provider: json["provider"]?.text ?? "",
            modelID: json["modelId"]?.text ?? "",
            totalUsed: max(0, json["totalUsed"]?.int ?? 0),
            contextWindow: max(0, json["contextWindow"]?.int ?? 0),
            windowSource: json["windowSource"]?.text ?? "fallback",
            autoCompactThreshold: json["autoCompactThreshold"]?.int,
            estimated: json["estimated"]?.bool ?? true,
            measurement: Measurement(json: json["measurement"]),
            schemaSource: json["schemaSource"]?.text ?? "transcript",
            schemas: (json["schemas"]?.array ?? []).compactMap(Schema.init(json:)),
            categories: (json["categories"]?.array ?? []).compactMap(Category.init(json:)),
            topItems: (json["topItems"]?.array ?? []).compactMap(TopItem.init(json:)),
            cache: Cache(json: json["cache"]),
            rateLimits: RateLimits(json: json["rateLimits"]),
            messageControls: RemoteMessageControls(json: json["messageControls"]),
            capturedAt: Measurement.parseDate(json["capturedAt"])
        )
    }

    /// Best known token count in active context (measured from the latest API/CLI reply when available, else estimated).
    public var displayUsedTokens: Int {
        measurement?.tokens ?? totalUsed
    }

    /// Usage fraction against `contextWindow` (0...1).
    public var usedFraction: Double {
        guard contextWindow > 0 else { return 0 }
        return min(1, max(0, Double(displayUsedTokens) / Double(contextWindow)))
    }

    /// Non-zero categories sorted heaviest first.
    public var nonEmptyCategories: [Category] {
        categories.filter { $0.tokens > 0 }.sorted { $0.tokens > $1.tokens }
    }

    /// Total tokens across declared tool schemas.
    public var totalSchemaTokens: Int {
        schemas.reduce(0) { $0 + $1.tokens }
    }
}

public extension RemoteControl {
    /// Fetches structured context breakdown (`sessions.contextUsage`). Returns nil cleanly on older Macs.
    func contextUsage(of session: String, host: String) async throws -> RemoteContextUsage? {
        do {
            return RemoteContextUsage(json: try await call("sessions.contextUsage", host: host, input: ["sessionId": .string(session)]))
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return nil
        }
    }
}
