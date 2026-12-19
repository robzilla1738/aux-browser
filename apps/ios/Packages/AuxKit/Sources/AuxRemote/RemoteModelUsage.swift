import Foundation

/// Usage recorded by the selected Mac for the signed-in account's Aux runs.
public struct RemoteModelUsageReport: Sendable, Equatable {
    public enum Period: Int, Sendable, CaseIterable {
        case week = 7, month = 30, quarter = 90
    }

    public enum ProjectFilter: Hashable, Sendable {
        case all, unassigned, project(String)
    }

    public struct Project: Sendable, Equatable, Identifiable {
        public let id: String
        public let name: String

        init?(json: JSONValue) {
            guard let id = json["id"]?.text, let name = json["name"]?.text else { return nil }
            self.id = id
            self.name = name
        }
    }

    public struct Group: Sendable, Equatable, Identifiable {
        public struct ID: Sendable, Hashable {
            let projectID: String?
            let provider: String?
            let modelID: String?
        }

        public let projectID: String?
        public let projectName: String?
        public let provider: String?
        public let modelID: String?
        public let input: Int
        public let output: Int
        public let cacheRead: Int
        public let cacheWrite: Int
        public let totalTokens: Int
        public let reportedUSD: Double?
        public let estimatedUSD: Double?
        public let equivalentUSD: Double?
        public let unknownPrices: Int

        public var id: ID { ID(projectID: projectID, provider: provider, modelID: modelID) }

        init?(json: JSONValue) {
            guard let total = json["totalTokens"]?.int else { return nil }
            projectID = json["projectId"]?.text
            projectName = json["projectName"]?.text
            provider = json["provider"]?.text
            modelID = json["modelId"]?.text
            input = json["input"]?.int ?? 0
            output = json["output"]?.int ?? 0
            cacheRead = json["cacheRead"]?.int ?? 0
            cacheWrite = json["cacheWrite"]?.int ?? 0
            totalTokens = total
            reportedUSD = json["reportedUsd"]?.double
            estimatedUSD = json["estimatedUsd"]?.double
            equivalentUSD = json["equivalentUsd"]?.double
            unknownPrices = json["unknownPrices"]?.int ?? 0
        }
    }

    public struct Window: Sendable, Equatable, Identifiable {
        public struct Limit: Sendable, Equatable, Identifiable {
            public let id: String
            public let label: String
            public let usedPercent: Double
            public let resetsAt: Date?

            init?(json: JSONValue) {
                guard let id = json["id"]?.text, let label = json["label"]?.text ?? json["kind"]?.text,
                      let usedPercent = json["usedPercent"]?.double, (0...100).contains(usedPercent) else { return nil }
                self.id = id
                self.label = label
                self.usedPercent = usedPercent
                resetsAt = json["resetsAt"]?.date
            }
        }

        public let provider: String
        public let observedAt: Date
        public let limits: [Limit]
        public var id: String { provider }

        init?(json: JSONValue) {
            guard let provider = json["provider"]?.text, let observedAt = json["observedAt"]?.date else { return nil }
            self.provider = provider
            self.observedAt = observedAt
            limits = (json["limits"]?.array ?? []).compactMap(Limit.init(json:))
        }
    }

    public let period: Period
    public let from: Date
    public let to: Date
    public let projects: [Project]
    public let groups: [Group]
    public let windows: [Window]

    public init?(json: JSONValue) {
        guard let days = json["days"]?.int, let period = Period(rawValue: days), let from = json["from"]?.date, let to = json["to"]?.date,
              from <= to, let projects = json["projects"]?.array, let groups = json["groups"]?.array, let windows = json["windows"]?.array else { return nil }
        self.period = period
        self.from = from
        self.to = to
        self.projects = projects.compactMap(Project.init(json:))
        self.groups = groups.compactMap(Group.init(json:))
        self.windows = windows.compactMap(Window.init(json:))
    }
}

public extension RemoteControl {
    func modelUsage(host: String, period: RemoteModelUsageReport.Period,
                    project: RemoteModelUsageReport.ProjectFilter = .all) async throws -> RemoteModelUsageReport {
        var input: [String: JSONValue] = ["days": .number(Double(period.rawValue))]
        switch project {
        case .all: break
        case .unassigned: input["projectId"] = .null
        case .project(let id): input["projectId"] = .string(id)
        }
        let result = try await call("models.usageReport", host: host, input: .object(input))
        guard let report = RemoteModelUsageReport(json: result), report.period == period else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac sent an unexpected model usage report.")
        }
        return report
    }
}
