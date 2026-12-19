import Foundation

/// Last completed update run for a local agent CLI on the paired Mac (`updates.status`).
public struct RemoteCliLastUpdate: Sendable, Equatable, Hashable {
    public var ok: Bool
    public var at: Date?
    public var previousVersion: String?
    public var newVersion: String?
    public var command: String
    public var exitCode: Int?
    public var durationMs: Int
    public var output: String
    public var error: String?

    public init(ok: Bool, at: Date? = nil, previousVersion: String? = nil, newVersion: String? = nil,
                command: String, exitCode: Int? = nil, durationMs: Int = 0, output: String = "", error: String? = nil) {
        self.ok = ok
        self.at = at
        self.previousVersion = previousVersion
        self.newVersion = newVersion
        self.command = command
        self.exitCode = exitCode
        self.durationMs = durationMs
        self.output = output
        self.error = error
    }

    public init?(json: JSONValue?) {
        guard let json, case .object = json else { return nil }
        self.init(
            ok: json["ok"]?.bool ?? false,
            at: json["at"]?.date,
            previousVersion: json["previousVersion"]?.text,
            newVersion: json["newVersion"]?.text,
            command: json["command"]?.text ?? "",
            exitCode: json["exitCode"]?.int,
            durationMs: json["durationMs"]?.int ?? 0,
            output: json["output"]?.text ?? "",
            error: json["error"]?.text
        )
    }
}

/// One installed agent CLI detected on the paired Mac (`updates.status`).
public struct RemoteCliUpdateItem: Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var label: String
    public var product: String
    public var version: String?
    public var path: String?
    public var state: String
    public var compatibilityStatus: String
    public var testedVersion: String?
    public var needsUpdate: Bool
    public var installMethod: String
    public var updateCommand: String?
    public var updating: Bool
    public var lastUpdate: RemoteCliLastUpdate?
    /// Latest upstream version detected from npm, Homebrew, PyPI, or GitHub (`updates.status`).
    public var latestVersion: String?
    public var latestCheckedAt: Date?
    public var latestSource: String?
    /// True when the upstream registry reports a newer version than installed (distinct from `needsUpdate` compatibility).
    public var updateAvailable: Bool

    public init(id: String, label: String, product: String, version: String? = nil, path: String? = nil,
                state: String = "ready", compatibilityStatus: String = "unknown", testedVersion: String? = nil,
                needsUpdate: Bool = false, installMethod: String = "unknown", updateCommand: String? = nil,
                updating: Bool = false, lastUpdate: RemoteCliLastUpdate? = nil,
                latestVersion: String? = nil, latestCheckedAt: Date? = nil, latestSource: String? = nil,
                updateAvailable: Bool = false) {
        self.id = id
        self.label = label
        self.product = product
        self.version = version
        self.path = path
        self.state = state
        self.compatibilityStatus = compatibilityStatus
        self.testedVersion = testedVersion
        self.needsUpdate = needsUpdate
        self.installMethod = installMethod
        self.updateCommand = updateCommand
        self.updating = updating
        self.lastUpdate = lastUpdate
        self.latestVersion = latestVersion
        self.latestCheckedAt = latestCheckedAt
        self.latestSource = latestSource
        self.updateAvailable = updateAvailable
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text else { return nil }
        let label = json["label"]?.text ?? id
        let checkedAt: Date? = {
            if let num = json["latestCheckedAt"]?.double, num.isFinite, num > 0 {
                return Date(timeIntervalSince1970: num > 1e11 ? num / 1000 : num)
            }
            return json["latestCheckedAt"]?.date
        }()
        self.init(
            id: id,
            label: label,
            product: json["product"]?.text ?? label,
            version: json["version"]?.text,
            path: json["path"]?.text,
            state: json["state"]?.text ?? "ready",
            compatibilityStatus: json["compatibilityStatus"]?.text ?? "unknown",
            testedVersion: json["testedVersion"]?.text,
            needsUpdate: json["needsUpdate"]?.bool ?? false,
            installMethod: json["installMethod"]?.text ?? "unknown",
            updateCommand: json["updateCommand"]?.text,
            updating: json["updating"]?.bool ?? false,
            lastUpdate: RemoteCliLastUpdate(json: json["lastUpdate"]),
            latestVersion: json["latestVersion"]?.text,
            latestCheckedAt: checkedAt,
            latestSource: json["latestSource"]?.text,
            updateAvailable: json["updateAvailable"]?.bool ?? false
        )
    }

    public var canUpdate: Bool {
        guard let cmd = updateCommand else { return false }
        return !cmd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// True if either the compatibility check requires an update or a newer upstream release is available.
    public var hasAvailableUpdate: Bool {
        needsUpdate || updateAvailable
    }
}

/// Last browser update check state reported by the paired Mac (`updates.status`).
public struct RemoteBrowserUpdateCheck: Sendable, Equatable, Hashable {
    public var status: String
    public var message: String
    public var method: String
    public var checkedAt: Date?
    public var output: String?

    public init(status: String, message: String, method: String = "sparkle", checkedAt: Date? = nil, output: String? = nil) {
        self.status = status
        self.message = message
        self.method = method
        self.checkedAt = checkedAt
        self.output = output
    }

    public init?(json: JSONValue?) {
        guard let json, case .object = json else { return nil }
        self.init(
            status: json["status"]?.text ?? "unknown",
            message: json["message"]?.text ?? "",
            method: json["method"]?.text ?? "sparkle",
            checkedAt: json["checkedAt"]?.date,
            output: json["output"]?.text
        )
    }
}

/// Homebrew installation status on the paired Mac (`updates.status`).
public struct RemoteHomebrewStatus: Sendable, Equatable, Hashable {
    public var brewInstalled: Bool
    public var auxInstalledViaHomebrew: Bool
    public var caskName: String
    public var installCommand: String
    public var upgradeCommand: String

    public init(brewInstalled: Bool = false, auxInstalledViaHomebrew: Bool = false, caskName: String = "aux",
                installCommand: String = "brew install --cask withaux/tap/aux",
                upgradeCommand: String = "brew upgrade --cask aux") {
        self.brewInstalled = brewInstalled
        self.auxInstalledViaHomebrew = auxInstalledViaHomebrew
        self.caskName = caskName
        self.installCommand = installCommand
        self.upgradeCommand = upgradeCommand
    }

    public init(json: JSONValue?) {
        self.init(
            brewInstalled: json?["brewInstalled"]?.bool ?? false,
            auxInstalledViaHomebrew: json?["auxInstalledViaHomebrew"]?.bool ?? false,
            caskName: json?["caskName"]?.text ?? "aux",
            installCommand: json?["installCommand"]?.text ?? "brew install --cask withaux/tap/aux",
            upgradeCommand: json?["upgradeCommand"]?.text ?? "brew upgrade --cask aux"
        )
    }
}

/// A job belongs to one Mac. The Mac retains its outcome across phone disconnects.
public struct RemoteUpdateJob: Sendable, Hashable, Identifiable {
    public enum Status: String, Sendable {
        case queued, running, completed, failed, unknown
    }

    public let id: String
    public let status: Status
    public let targets: [String]
    public let results: [RemoteCliUpdateResult]
    public let result: JSONValue?
    public let error: String?
    public let startedAt: Date?
    public let updatedAt: Date?
    public var active: Bool { status == .queued || status == .running }

    /// Finished targets keep their own result even if a later install fails or the Mac restarts.
    public func message(for target: String, waitingForReconnect: Bool = false) -> String? {
        guard targets.contains(target) else { return nil }
        if let item = results.first(where: { $0.id == target }) {
            if !item.ok { return item.error ?? error ?? result?["message"]?.text ?? "Update failed." }
            if target == "browser" { return result?["message"]?.text }
            return item.newVersion.map { "Updated to \($0)" } ?? "Updated"
        }
        if active && waitingForReconnect { return "Waiting for your Mac to reconnect…" }
        switch status {
        case .queued: return "Queued on your Mac"
        case .running:
            return targets.count > 1 ? "\(results.count) of \(targets.count) finished" : "Updating on your Mac…"
        case .completed: return result?["message"]?.text
        case .failed: return error ?? "Update failed."
        case .unknown: return error ?? "Your Mac couldn’t confirm the result."
        }
    }

    public init?(json: JSONValue) {
        guard let id = json["jobId"]?.text else { return nil }
        self.id = id
        status = json["status"]?.text.flatMap(Status.init(rawValue:)) ?? .unknown
        targets = json["targets"]?.array?.compactMap(\.text) ?? []
        results = json["results"]?.array?.map(RemoteCliUpdateResult.init(json:)) ?? []
        result = json["result"]
        error = json["error"]?.text
        startedAt = json["startedAt"]?.date
        updatedAt = json["updatedAt"]?.date
    }
}

struct RemoteUpdateKey: Hashable, Sendable {
    let account: String?
    let host: String
    let request: RemoteUpdateRequest
}

public enum RemoteUpdateRequest: Hashable, Sendable {
    case browser(preferHomebrew: Bool)
    case cli(String)
    case allClis(onlyOutdated: Bool)
}

/// Complete snapshot of Aux + agent CLI updates on the paired Mac (`updates.status`).
public struct RemoteUpdatesStatus: Sendable, Equatable, Hashable {
    public var daemonVersion: String
    public var checkedAt: Date?
    public var browserReachable: Bool
    public var browserVersion: String?
    public var chromiumVersion: String?
    public var lastBrowserCheck: RemoteBrowserUpdateCheck?
    public var homebrew: RemoteHomebrewStatus
    public var clis: [RemoteCliUpdateItem]
    public var installedCliCount: Int
    public var outdatedCliCount: Int
    public var updatableCliCount: Int
    /// Absent on Macs with synchronous updates only.
    public var jobs: [RemoteUpdateJob]?

    public init(daemonVersion: String, checkedAt: Date? = nil, browserReachable: Bool = false,
                browserVersion: String? = nil, chromiumVersion: String? = nil,
                lastBrowserCheck: RemoteBrowserUpdateCheck? = nil, homebrew: RemoteHomebrewStatus = .init(),
                clis: [RemoteCliUpdateItem] = [], installedCliCount: Int = 0, outdatedCliCount: Int = 0,
                updatableCliCount: Int = 0) {
        self.daemonVersion = daemonVersion
        self.checkedAt = checkedAt
        self.browserReachable = browserReachable
        self.browserVersion = browserVersion
        self.chromiumVersion = chromiumVersion
        self.lastBrowserCheck = lastBrowserCheck
        self.homebrew = homebrew
        self.clis = clis
        self.installedCliCount = installedCliCount
        self.outdatedCliCount = outdatedCliCount
        self.updatableCliCount = updatableCliCount
        self.jobs = nil
    }

    public init(json: JSONValue) {
        let browser = json["browser"]
        let summary = json["summary"]
        let clis = (json["clis"]?.array ?? []).compactMap(RemoteCliUpdateItem.init(json:))
        self.init(
            daemonVersion: json["daemonVersion"]?.text ?? "",
            checkedAt: json["checkedAt"]?.date,
            browserReachable: browser?["reachable"]?.bool ?? false,
            browserVersion: browser?["version"]?.text,
            chromiumVersion: browser?["chromiumVersion"]?.text,
            lastBrowserCheck: RemoteBrowserUpdateCheck(json: browser?["lastCheck"]),
            homebrew: RemoteHomebrewStatus(json: json["homebrew"]),
            clis: clis,
            installedCliCount: summary?["installedCliCount"]?.int ?? clis.count,
            outdatedCliCount: summary?["outdatedCliCount"]?.int ?? clis.filter(\.hasAvailableUpdate).count,
            updatableCliCount: summary?["updatableCliCount"]?.int ?? clis.filter(\.canUpdate).count
        )
        jobs = json["jobs"]?.array?.compactMap(RemoteUpdateJob.init(json:))
    }
}

/// Result of triggering an Aux browser update check or Homebrew upgrade (`updates.triggerBrowserUpdate`).
public struct RemoteBrowserUpdateResult: Sendable, Equatable {
    public var ok: Bool
    public var method: String
    public var status: String
    public var message: String
    public var version: String?
    public var checkedAt: Date?
    public var output: String?

    public init(ok: Bool, method: String, status: String, message: String, version: String? = nil,
                checkedAt: Date? = nil, output: String? = nil) {
        self.ok = ok
        self.method = method
        self.status = status
        self.message = message
        self.version = version
        self.checkedAt = checkedAt
        self.output = output
    }

    public init(json: JSONValue) {
        self.init(
            ok: json["ok"]?.bool ?? false,
            method: json["method"]?.text ?? "sparkle",
            status: json["status"]?.text ?? "checking",
            message: json["message"]?.text ?? "Update check triggered.",
            version: json["version"]?.text,
            checkedAt: json["checkedAt"]?.date,
            output: json["output"]?.text
        )
    }
}

/// Result of updating one local agent CLI on the paired Mac (`updates.updateCli`).
public struct RemoteCliUpdateResult: Sendable, Hashable {
    public var ok: Bool
    public var id: String
    public var product: String
    public var previousVersion: String?
    public var newVersion: String?
    public var command: String?
    public var exitCode: Int?
    public var durationMs: Int
    public var output: String
    public var error: String?

    public init(ok: Bool, id: String, product: String, previousVersion: String? = nil, newVersion: String? = nil,
                command: String? = nil, exitCode: Int? = nil, durationMs: Int = 0, output: String = "",
                error: String? = nil) {
        self.ok = ok
        self.id = id
        self.product = product
        self.previousVersion = previousVersion
        self.newVersion = newVersion
        self.command = command
        self.exitCode = exitCode
        self.durationMs = durationMs
        self.output = output
        self.error = error
    }

    public init(json: JSONValue) {
        self.init(
            ok: json["ok"]?.bool ?? false,
            id: json["id"]?.text ?? "",
            product: json["product"]?.text ?? "",
            previousVersion: json["previousVersion"]?.text,
            newVersion: json["newVersion"]?.text,
            command: json["command"]?.text,
            exitCode: json["exitCode"]?.int,
            durationMs: json["durationMs"]?.int ?? 0,
            output: json["output"]?.text ?? "",
            error: json["error"]?.text
        )
    }
}

/// Result of updating all (or outdated) agent CLIs on the paired Mac (`updates.updateAllClis`).
public struct RemoteUpdateAllClisResult: Sendable, Equatable {
    public var ok: Bool
    public var updated: Int
    public var failed: Int
    public var skipped: Int
    public var results: [RemoteCliUpdateResult]

    public init(ok: Bool, updated: Int, failed: Int, skipped: Int, results: [RemoteCliUpdateResult] = []) {
        self.ok = ok
        self.updated = updated
        self.failed = failed
        self.skipped = skipped
        self.results = results
    }

    public init(json: JSONValue) {
        self.init(
            ok: json["ok"]?.bool ?? false,
            updated: json["updated"]?.int ?? 0,
            failed: json["failed"]?.int ?? 0,
            skipped: json["skipped"]?.int ?? 0,
            results: (json["results"]?.array ?? []).map(RemoteCliUpdateResult.init(json:))
        )
    }
}

public extension RemoteControl {
    /// Call only when updates.status advertises jobs. A missing start reply is reconciled by
    /// reading the Mac's inventory, never by starting the install a second time.
    func startUpdate(_ request: RemoteUpdateRequest, host: String, jobID: UUID? = nil) async throws -> RemoteUpdateJob {
        let key = RemoteUpdateKey(account: user?.id, host: host, request: request)
        let id = jobID?.uuidString.lowercased() ?? unconfirmedUpdates[key] ?? UUID().uuidString.lowercased()
        unconfirmedUpdates[key] = id
        var input: [String: JSONValue] = ["async": true, "jobId": .string(id)]
        let procedure: String
        switch request {
        case .browser(let preferHomebrew):
            procedure = "updates.triggerBrowserUpdate"
            input["userInitiated"] = true
            input["preferHomebrew"] = .bool(preferHomebrew)
        case .cli(let cli):
            procedure = "updates.updateCli"
            input["id"] = .string(cli)
        case .allClis(let onlyOutdated):
            procedure = "updates.updateAllClis"
            input["onlyOutdated"] = .bool(onlyOutdated)
        }
        do {
            let reply = try await call(procedure, host: host, input: .object(input))
            if let job = RemoteUpdateJob(json: reply), job.id == id {
                if unconfirmedUpdates[key] == id { unconfirmedUpdates[key] = nil }
                return job
            }
        } catch let error as RemoteError where error.mayHaveRun || error.code == "NETWORK" {
            try Task.checkCancellation()
        }
        if user?.id == key.account, let status = try? await updatesStatus(host: host),
           let job = status.jobs?.first(where: { $0.id == id }) {
            return job
        }
        try Task.checkCancellation()
        throw RemoteError(code: "UPDATE_UNKNOWN", message: "Your Mac hasn’t confirmed this update. Check its status when you reconnect.")
    }

    /// Inspects Aux browser version, Homebrew Cask state, and installed agent CLIs on the paired Mac (`updates.status`).
    func updatesStatus(host: String, refresh: Bool = false) async throws -> RemoteUpdatesStatus {
        let input: JSONValue = refresh ? .object(["refresh": .bool(true)]) : .object([:])
        let account = user?.id
        let result = try await call("updates.status", host: host, input: input)
        let status = RemoteUpdatesStatus(json: result)
        if !unconfirmedUpdates.isEmpty, let jobs = status.jobs {
            // Seeing the job, including a terminal “unknown” after a Mac restart, ends the
            // lost-reply window. A later deliberate install gets a fresh identifier.
            let confirmed = Set(jobs.map(\.id))
            unconfirmedUpdates = unconfirmedUpdates.filter { key, id in
                key.account != account || key.host != host || !confirmed.contains(id)
            }
        }
        return status
    }

    /// Triggers an Aux browser update check via Sparkle or Homebrew Cask (`updates.triggerBrowserUpdate`).
    func triggerBrowserUpdate(host: String, userInitiated: Bool = true,
                              preferHomebrew: Bool = false) async throws -> RemoteBrowserUpdateResult {
        let input: JSONValue = .object([
            "userInitiated": .bool(userInitiated),
            "preferHomebrew": .bool(preferHomebrew),
        ])
        let result = try await call("updates.triggerBrowserUpdate", host: host, input: input)
        return RemoteBrowserUpdateResult(json: result)
    }

    /// Updates a single installed agent CLI on the paired Mac (`updates.updateCli`).
    func updateCli(_ id: String, host: String) async throws -> RemoteCliUpdateResult {
        let result = try await call("updates.updateCli", host: host, input: .object(["id": .string(id)]))
        return RemoteCliUpdateResult(json: result)
    }

    /// Updates all (or only outdated) installed agent CLIs on the paired Mac (`updates.updateAllClis`).
    func updateAllClis(host: String, onlyOutdated: Bool = false) async throws -> RemoteUpdateAllClisResult {
        let result = try await call("updates.updateAllClis", host: host, input: .object(["onlyOutdated": .bool(onlyOutdated)]))
        return RemoteUpdateAllClisResult(json: result)
    }
}
