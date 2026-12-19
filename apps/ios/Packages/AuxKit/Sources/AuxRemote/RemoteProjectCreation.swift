import Foundation

/// A Project's colour on the Mac, the desktop's list (apps/agent-extension project-form.ts `COLORS`).
public enum RemoteProjectColor: String, Sendable, CaseIterable, Identifiable {
    case mono, red, orange, amber, yellow, lime, green, emerald, cyan, sky, blue, indigo, violet, fuchsia, pink, slate

    public var id: String { rawValue }
}

/// Where a new Project on the Mac keeps its files.
public enum RemoteProjectLocation: Sendable, Equatable {
    /// A new, empty folder in Aux's own Projects folder on the Mac.
    case newFolder
    /// A folder already on the Mac, by its absolute path.
    case folder(String)
}

/// A GitHub link the Mac has read and is ready to clone (`projects.planGitHubClone`).
public struct RemoteClonePlan: Sendable, Equatable, Identifiable {
    public var id: String
    public var name: String
    public var projectID: String
    public var destination: String
    /// What the link points at: a branch, tag, commit or pull request, and its name.
    public var targetKind: String
    public var targetName: String

    init?(json: JSONValue) {
        guard let id = json["id"]?.string, let name = json["name"]?.string, let projectID = json["projectId"]?.string,
              let destination = json["destination"]?.string else { return nil }
        self.init(id: id, name: name, projectID: projectID, destination: destination,
                  targetKind: json["target"]?["kind"]?.string ?? "branch", targetName: json["target"]?["name"]?.string ?? "")
    }

    public init(id: String, name: String, projectID: String, destination: String, targetKind: String, targetName: String) {
        self.id = id
        self.name = name
        self.projectID = projectID
        self.destination = destination
        self.targetKind = targetKind
        self.targetName = targetName
    }
}

public extension RemoteProject {
    static let nameLimit = 80

    /// The id the Mac makes from a name, by the folder-name rule: what can't be in a folder name becomes a dash
    /// (project-form.ts `idOf`). The Mac adds a number when it's taken.
    static func id(for name: String) -> String {
        let folded = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().decomposedStringWithCompatibilityMapping
        var id = "", dash = false
        for scalar in folded.unicodeScalars {
            switch scalar.properties.generalCategory {
            case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter, .decimalNumber, .letterNumber, .otherNumber:
                if dash, !id.isEmpty { id.append("-") }
                dash = false
                id.unicodeScalars.append(scalar)
            default:
                dash = true
            }
        }
        return id
    }

    /// Why a name can't be used, or nil when it can.
    static func nameProblem(_ name: String) -> String? {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return "A Project name is required." }
        if trimmed.count > nameLimit { return "Use \(nameLimit) characters or fewer." }
        return id(for: trimmed).isEmpty ? "Use a name that can be used as a folder name." : nil
    }
}

/// Making Projects on a Mac, as its Projects page does.
public extension RemoteControl {
    /// Creates a Project on the Mac: in a new folder in Aux's Projects folder, or on a folder already there.
    func createProject(name: String, color: RemoteProjectColor, location: RemoteProjectLocation, host: String) async throws -> RemoteProject {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let id = RemoteProject.id(for: name)
        var input: [String: JSONValue] = ["id": .string(id), "name": .string(name), "icon": "folder", "color": .string(color.rawValue)]
        switch location {
        case .newFolder:
            // The Mac names the folder after the id it has free, and makes it with the Project.
            let place = try await call("projects.defaultWorkspacePath", host: host, input: ["projectId": .string(id)])
            guard let path = place["workspacePath"]?.string ?? place["defaultWorkspacePath"]?.string else { throw Self.invalidProject }
            input["workspacePath"] = .string(path)
        case .folder(let path):
            input["workspacePath"] = .string(path)
            input["sourceFolders"] = [.string(path)]
        }
        guard let project = RemoteProject(json: try await call("projects.create", host: host, input: .object(input))) else { throw Self.invalidProject }
        return project
    }

    /// Reads a GitHub repository, branch, file or pull request link on the Mac and plans its clone.
    func planProjectClone(_ link: String, host: String) async throws -> RemoteClonePlan {
        let plan = try await call("projects.planGitHubClone", host: host, input: ["url": .string(link.trimmingCharacters(in: .whitespacesAndNewlines))])
        guard let plan = RemoteClonePlan(json: plan) else { throw Self.invalidProject }
        return plan
    }

    /// Clones a planned repository into a new Project and returns its id, or nil when the clone was cancelled. Asking
    /// again for the same plan waits on the clone already running, so a call that times out is simply asked again.
    func cloneProject(_ plan: RemoteClonePlan, host: String) async throws -> String? {
        let result = try await call("projects.cloneGitHub", host: host, input: ["planId": .string(plan.id)])
        if result["phase"]?.string == "cancelled" { return nil }
        guard let id = result["projectId"]?.string else { throw Self.invalidProject }
        return id
    }

    func cancelProjectClone(_ plan: RemoteClonePlan, host: String) async throws {
        _ = try await call("projects.cancelGitHubClone", host: host, input: ["planId": .string(plan.id)])
    }

    private static var invalidProject: RemoteError {
        RemoteError(code: "INVALID_RESPONSE", message: "Your Mac didn’t confirm the new Project.")
    }
}
