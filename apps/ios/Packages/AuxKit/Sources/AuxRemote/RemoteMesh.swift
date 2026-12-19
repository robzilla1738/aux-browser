import Foundation

// MARK: - SSH Environments & Remote Projects

/// A saved SSH host profile configured on the paired Mac (`code.sshHosts`).
public struct RemoteSshHostProfile: Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var host: String
    public var user: String?
    public var port: Int?
    public var defaultPath: String?

    public init(id: String, name: String, host: String, user: String? = nil, port: Int? = nil, defaultPath: String? = nil) {
        self.id = id
        self.name = name
        self.host = host
        self.user = user
        self.port = port
        self.defaultPath = defaultPath
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, let host = json["host"]?.text else { return nil }
        self.init(
            id: id,
            name: json["name"]?.text ?? host,
            host: host,
            user: json["user"]?.text,
            port: json["port"]?.int,
            defaultPath: json["defaultPath"]?.text
        )
    }

    public var displayAddress: String {
        let prefix = user.map { "\($0)@" } ?? ""
        let suffix = port.flatMap { $0 == 22 ? nil : ":\($0)" } ?? ""
        return "\(prefix)\(host)\(suffix)"
    }
}

/// Links a Mac Project to a folder on a remote SSH host (`code.sshHosts`).
public struct RemoteSshProjectBinding: Sendable, Equatable, Hashable {
    public var projectID: String
    public var hostID: String
    public var remotePath: String

    public init(projectID: String, hostID: String, remotePath: String) {
        self.projectID = projectID
        self.hostID = hostID
        self.remotePath = remotePath
    }

    public init?(json: JSONValue) {
        guard let projectID = json["projectId"]?.text,
              let hostID = json["hostId"]?.text,
              let remotePath = json["remotePath"]?.text else { return nil }
        self.init(projectID: projectID, hostID: hostID, remotePath: remotePath)
    }
}

/// A git or project directory discovered on an SSH host (`code.sshDetectProjects`).
public struct RemoteSshDetectedProject: Sendable, Equatable, Hashable, Identifiable {
    public var path: String
    public var name: String
    public var isGit: Bool
    public var branch: String?
    public var remoteURL: String?

    public var id: String { path }

    public init(path: String, name: String, isGit: Bool = false, branch: String? = nil, remoteURL: String? = nil) {
        self.path = path
        self.name = name
        self.isGit = isGit
        self.branch = branch
        self.remoteURL = remoteURL
    }

    public init?(json: JSONValue) {
        guard let path = json["path"]?.text else { return nil }
        let fallbackName = path.split(separator: "/").last.map(String.init) ?? path
        self.init(
            path: path,
            name: json["name"]?.text ?? fallbackName,
            isGit: json["isGit"]?.bool ?? false,
            branch: json["branch"]?.text,
            remoteURL: json["remoteUrl"]?.text
        )
    }
}

/// Saved SSH hosts and project bindings from the paired Mac (`code.sshHosts`).
public struct RemoteSshInventory: Sendable, Equatable {
    public var hosts: [RemoteSshHostProfile]
    public var bindings: [String: RemoteSshProjectBinding]
    public var connectedHostIDs: Set<String>

    public init(hosts: [RemoteSshHostProfile] = [], bindings: [String: RemoteSshProjectBinding] = [:],
                connectedHostIDs: Set<String> = []) {
        self.hosts = hosts
        self.bindings = bindings
        self.connectedHostIDs = connectedHostIDs
    }

    public init(json: JSONValue) {
        let hosts = (json["hosts"]?.array ?? []).compactMap(RemoteSshHostProfile.init(json:))
        var bindings: [String: RemoteSshProjectBinding] = [:]
        if let rawBindings = json["bindings"]?.object {
            for (key, value) in rawBindings {
                if let binding = RemoteSshProjectBinding(json: value) {
                    bindings[binding.projectID] = binding
                } else if let hostID = value["hostId"]?.text, let remotePath = value["remotePath"]?.text {
                    bindings[key] = RemoteSshProjectBinding(projectID: key, hostID: hostID, remotePath: remotePath)
                }
            }
        }
        let connected = Set((json["connectedHostIds"]?.array ?? []).compactMap(\.text))
        self.init(hosts: hosts, bindings: bindings, connectedHostIDs: connected)
    }

    public func host(forProject projectID: String) -> (host: RemoteSshHostProfile, binding: RemoteSshProjectBinding)? {
        guard let binding = bindings[projectID],
              let host = hosts.first(where: { $0.id == binding.hostID }) else { return nil }
        return (host, binding)
    }
}

// MARK: - Continue Thread on Another Machine (ThreadHandoff)

/// A paired Aux host or SSH target eligible to receive a live thread handoff (`chats.handoffTargets`).
public struct RemoteHandoffTarget: Sendable, Equatable, Hashable, Identifiable {
    public enum Kind: String, Sendable, Equatable, Hashable {
        case pairedHost = "paired-host"
        case ssh
    }

    public var id: String
    public var kind: Kind
    public var name: String
    public var detail: String?
    public var available: Bool
    public var route: String?

    public init(id: String, kind: Kind, name: String, detail: String? = nil, available: Bool = true, route: String? = nil) {
        self.id = id
        self.kind = kind
        self.name = name
        self.detail = detail
        self.available = available
        self.route = route
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text,
              let kind = json["kind"]?.string.flatMap(Kind.init(rawValue:)),
              let name = json["name"]?.text else { return nil }
        self.init(
            id: id,
            kind: kind,
            name: name,
            detail: json["detail"]?.text,
            available: json["available"]?.bool ?? true,
            route: json["route"]?.text
        )
    }
}

/// Preflight bundle summary for a thread handoff (`chats.prepareHandoff`).
public struct RemoteHandoffPreview: Sendable, Equatable {
    public var sessionID: String
    public var title: String
    public var messageCount: Int
    public var hasGitRepo: Bool
    public var branch: String?
    public var head: String?
    public var dirtyCount: Int
    public var untrackedCount: Int
    public var estimatedBytes: Int
    public var maxBytes: Int
    public var withinLimit: Bool

    public init(sessionID: String, title: String, messageCount: Int, hasGitRepo: Bool = false, branch: String? = nil,
                head: String? = nil, dirtyCount: Int = 0, untrackedCount: Int = 0, estimatedBytes: Int = 0,
                maxBytes: Int = 50 * 1024 * 1024, withinLimit: Bool = true) {
        self.sessionID = sessionID
        self.title = title
        self.messageCount = messageCount
        self.hasGitRepo = hasGitRepo
        self.branch = branch
        self.head = head
        self.dirtyCount = dirtyCount
        self.untrackedCount = untrackedCount
        self.estimatedBytes = estimatedBytes
        self.maxBytes = maxBytes
        self.withinLimit = withinLimit
    }

    public init(json: JSONValue, fallbackSessionID: String) {
        self.init(
            sessionID: json["sessionId"]?.text ?? fallbackSessionID,
            title: json["title"]?.text ?? "Chat",
            messageCount: json["messageCount"]?.int ?? 0,
            hasGitRepo: json["hasGitRepo"]?.bool ?? false,
            branch: json["branch"]?.text,
            head: json["head"]?.text,
            dirtyCount: json["dirtyCount"]?.int ?? 0,
            untrackedCount: json["untrackedCount"]?.int ?? 0,
            estimatedBytes: json["estimatedBytes"]?.int ?? 0,
            maxBytes: json["maxBytes"]?.int ?? (50 * 1024 * 1024),
            withinLimit: json["withinLimit"]?.bool ?? true
        )
    }
}

/// Receipt returned when a thread handoff completes (`chats.sendHandoff`).
public struct RemoteHandoffResult: Sendable, Equatable {
    public var handoffID: String
    public var status: String
    public var targetKind: RemoteHandoffTarget.Kind
    public var targetID: String
    public var targetName: String
    public var remoteSessionID: String?
    public var remotePath: String?
    public var bytesTransferred: Int
    public var canRollback: Bool

    public init(handoffID: String, status: String = "completed", targetKind: RemoteHandoffTarget.Kind,
                targetID: String, targetName: String, remoteSessionID: String? = nil, remotePath: String? = nil,
                bytesTransferred: Int = 0, canRollback: Bool = true) {
        self.handoffID = handoffID
        self.status = status
        self.targetKind = targetKind
        self.targetID = targetID
        self.targetName = targetName
        self.remoteSessionID = remoteSessionID
        self.remotePath = remotePath
        self.bytesTransferred = bytesTransferred
        self.canRollback = canRollback
    }

    public init?(json: JSONValue) {
        guard let handoffID = json["handoffId"]?.text,
              let targetKind = json["targetKind"]?.string.flatMap(RemoteHandoffTarget.Kind.init(rawValue:)),
              let targetID = json["targetId"]?.text else { return nil }
        self.init(
            handoffID: handoffID,
            status: json["status"]?.text ?? "completed",
            targetKind: targetKind,
            targetID: targetID,
            targetName: json["targetName"]?.text ?? targetID,
            remoteSessionID: json["remoteSessionId"]?.text,
            remotePath: json["remotePath"]?.text,
            bytesTransferred: json["bytesTransferred"]?.int ?? 0,
            canRollback: json["canRollback"]?.bool ?? false
        )
    }
}

/// Result of rolling back a thread handoff (`chats.rollbackHandoff`).
public struct RemoteHandoffRollbackResult: Sendable, Equatable {
    public var handoffID: String
    public var role: String
    public var rolledBack: Bool
    public var remoteRolledBack: Bool
    public var restoredSessionID: String?
    public var details: [String]

    public init(json: JSONValue, fallbackHandoffID: String) {
        handoffID = json["handoffId"]?.text ?? fallbackHandoffID
        role = json["role"]?.text ?? "sender"
        rolledBack = json["rolledBack"]?.bool ?? false
        remoteRolledBack = json["remoteRolledBack"]?.bool ?? false
        restoredSessionID = json["restoredSessionId"]?.text
        details = (json["details"]?.array ?? []).compactMap(\.text)
    }
}

// MARK: - Tailscale Serve & Route Diagnostics

/// Tailscale Serve state reported by the paired Mac (`remoteControl.tailscaleStatus`).
public struct RemoteTailscaleStatus: Sendable, Equatable {
    public var installed: Bool
    public var running: Bool
    public var dnsName: String?
    public var tailscaleIPs: [String]
    public var serveActive: Bool
    public var serveURL: URL?
    public var error: String?

    public init(installed: Bool = false, running: Bool = false, dnsName: String? = nil, tailscaleIPs: [String] = [],
                serveActive: Bool = false, serveURL: URL? = nil, error: String? = nil) {
        self.installed = installed
        self.running = running
        self.dnsName = dnsName
        self.tailscaleIPs = tailscaleIPs
        self.serveActive = serveActive
        self.serveURL = serveURL
        self.error = error
    }

    public init(json: JSONValue) {
        let rawServeURL = json["serve"]?["url"]?.text
        self.init(
            installed: json["installed"]?.bool ?? false,
            running: json["running"]?.bool ?? false,
            dnsName: json["dnsName"]?.text,
            tailscaleIPs: (json["tailscaleIPs"]?.array ?? []).compactMap(\.text),
            serveActive: json["serve"]?["active"]?.bool ?? false,
            serveURL: rawServeURL.flatMap(RemoteLocalReach.validatedTailscaleServeURL),
            error: json["error"]?.text
        )
    }
}

/// Multi-route reachability summary reported by the paired Mac (`remoteControl.routeStatus`).
public struct RemoteRouteStatus: Sendable, Equatable {
    public struct Entry: Sendable, Equatable, Identifiable {
        public var route: String
        public var available: Bool
        public var reachable: Bool
        public var latencyMs: Int?
        public var endpoint: String?
        public var error: String?

        public var id: String { route }

        public init?(json: JSONValue) {
            guard let route = json["route"]?.text else { return nil }
            self.route = route
            available = json["available"]?.bool ?? false
            reachable = json["reachable"]?.bool ?? false
            latencyMs = json["latencyMs"]?.int
            endpoint = json["endpoint"]?.text
            error = json["error"]?.text
        }
    }

    public var activeRoute: String
    public var alwaysOn: Bool
    public var preferredRoute: String
    public var learnedRoute: String?
    public var routes: [Entry]
    public var failoverCount: Int
    public var tailscaleServeURL: URL?

    public init(json: JSONValue) {
        activeRoute = json["activeRoute"]?.text ?? "none"
        alwaysOn = json["alwaysOn"]?.bool ?? false
        preferredRoute = json["preferredRoute"]?.text ?? "auto"
        learnedRoute = json["learnedRoute"]?.text
        routes = (json["routes"]?.array ?? []).compactMap(Entry.init(json:))
        failoverCount = json["failoverCount"]?.int ?? 0
        tailscaleServeURL = json["tailscaleServeUrl"]?.text.flatMap(RemoteLocalReach.validatedTailscaleServeURL)
    }
}

// MARK: - RemoteControl RPCs

public extension RemoteControl {
    /// Lists saved SSH host profiles and project bindings on the paired Mac (`code.sshHosts`). Empty on older Macs.
    func sshHosts(host: String, includeConfig: Bool = false) async throws -> RemoteSshInventory {
        do {
            let result = try await call("code.sshHosts", host: host, input: ["includeConfig": .bool(includeConfig)])
            return RemoteSshInventory(json: result)
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return RemoteSshInventory()
        }
    }

    /// Detects git repositories / projects on a saved SSH host (`code.sshDetectProjects`).
    func sshDetectProjects(host: String, sshHostID: String, rootPath: String? = nil) async throws -> [RemoteSshDetectedProject] {
        var input: [String: JSONValue] = ["hostId": .string(sshHostID)]
        if let rootPath, !rootPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            input["rootPath"] = .string(rootPath.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        let result = try await call("code.sshDetectProjects", host: host, input: .object(input))
        return (result["projects"]?.array ?? []).compactMap(RemoteSshDetectedProject.init(json:))
    }

    /// Creates a Mac Project bound to a folder on a remote SSH host (`code.sshCreateProject`).
    func sshCreateProject(host: String, id: String = UUID().uuidString, name: String, color: RemoteProjectColor = .mono,
                          sshHostID: String, remotePath: String) async throws -> (project: RemoteProject, binding: RemoteSshProjectBinding?) {
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedPath = remotePath.trimmingCharacters(in: .whitespacesAndNewlines)
        let result = try await call("code.sshCreateProject", host: host, input: [
            "id": .string(id),
            "name": .string(trimmedName),
            "color": .string(color.rawValue),
            "hostId": .string(sshHostID),
            "remotePath": .string(trimmedPath),
        ])
        let projectJSON = result["project"] ?? result
        guard let project = RemoteProject(json: projectJSON) else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac created the SSH project but sent back something unexpected.")
        }
        return (project, result["binding"].flatMap(RemoteSshProjectBinding.init(json:)))
    }

    /// Lists available paired hosts and SSH targets for `Continue on another machine` (`chats.handoffTargets`). Empty on older Macs.
    func handoffTargets(host: String) async throws -> [RemoteHandoffTarget] {
        do {
            let result = try await call("chats.handoffTargets", host: host, input: [:])
            return (result["targets"]?.array ?? []).compactMap(RemoteHandoffTarget.init(json:))
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return []
        }
    }

    /// Estimates bundle size and dirty working-tree state before handing off a thread (`chats.prepareHandoff`).
    func prepareHandoff(session: String, includeWorkingTree: Bool = true, host: String) async throws -> RemoteHandoffPreview {
        let result = try await call("chats.prepareHandoff", host: host, input: [
            "sessionId": .string(session), "includeWorkingTree": .bool(includeWorkingTree),
        ])
        return RemoteHandoffPreview(json: result, fallbackSessionID: session)
    }

    /// Transfers a live thread and optional uncommitted working tree to another machine (`chats.sendHandoff`).
    func sendHandoff(session: String, targetKind: RemoteHandoffTarget.Kind, targetID: String, remotePath: String? = nil,
                     includeWorkingTree: Bool = true, archiveSource: Bool = false, host: String) async throws -> RemoteHandoffResult {
        var input: [String: JSONValue] = [
            "sessionId": .string(session),
            "targetKind": .string(targetKind.rawValue),
            "targetId": .string(targetID),
            "includeWorkingTree": .bool(includeWorkingTree),
            "archiveSource": .bool(archiveSource),
        ]
        if let remotePath, !remotePath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            input["remotePath"] = .string(remotePath.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        let result = try await call("chats.sendHandoff", host: host, input: .object(input))
        guard let receipt = RemoteHandoffResult(json: result) else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac transferred the thread but sent back an unexpected receipt.")
        }
        return receipt
    }

    /// Rolls back a completed handoff on both sender and receiver (`chats.rollbackHandoff`).
    func rollbackHandoff(_ handoffID: String, host: String) async throws -> RemoteHandoffRollbackResult {
        let result = try await call("chats.rollbackHandoff", host: host, input: ["handoffId": .string(handoffID)])
        return RemoteHandoffRollbackResult(json: result, fallbackHandoffID: handoffID)
    }

    /// Reads the paired Mac's Tailscale Serve state (`remoteControl.tailscaleStatus`). Nil on older Macs.
    func tailscaleStatus(host: String) async throws -> RemoteTailscaleStatus? {
        do {
            let status = RemoteTailscaleStatus(json: try await call("remoteControl.tailscaleStatus", host: host, input: [:]))
            if let serveURL = status.serveURL {
                rememberTailscaleServeURL(serveURL, for: host)
            }
            return status
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return nil
        }
    }

    /// Reads multi-route probe state (`remoteControl.routeStatus`). Nil on older Macs.
    func routeStatus(host: String, targetHostID: String? = nil) async throws -> RemoteRouteStatus? {
        var input: [String: JSONValue] = [:]
        if let targetHostID { input["hostId"] = .string(targetHostID) }
        do {
            let status = RemoteRouteStatus(json: try await call("remoteControl.routeStatus", host: host, input: .object(input)))
            if let serveURL = status.tailscaleServeURL {
                rememberTailscaleServeURL(serveURL, for: host)
            }
            return status
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return nil
        }
    }

    /// Triggers route probing on the paired Mac (`remoteControl.probeRoutes`). Nil on older Macs.
    func probeRoutes(host: String, targetHostID: String? = nil) async throws -> RemoteRouteStatus? {
        var input: [String: JSONValue] = [:]
        if let targetHostID { input["hostId"] = .string(targetHostID) }
        do {
            let status = RemoteRouteStatus(json: try await call("remoteControl.probeRoutes", host: host, input: .object(input)))
            if let serveURL = status.tailscaleServeURL {
                rememberTailscaleServeURL(serveURL, for: host)
            }
            return status
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return nil
        }
    }
}
