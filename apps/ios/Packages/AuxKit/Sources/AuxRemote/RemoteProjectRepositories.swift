import Foundation

public struct RemoteProjectRepository: Sendable, Hashable, Identifiable {
    public let id: String
    public let checkoutID: String
    public let name: String
    public let pathOnMac: String
    public let selected: Bool
    public let worktreeChatID: String?

    public init?(json: JSONValue) {
        guard let id = json["id"]?.string, id == "primary" || Self.isCheckoutID(id),
              let checkoutID = json["checkoutId"]?.string, Self.isCheckoutID(checkoutID),
              let name = json["name"]?.string, !name.isEmpty,
              let path = json["root"]?.string, path.hasPrefix("/") else { return nil }
        self.id = id
        self.checkoutID = checkoutID
        self.name = name
        pathOnMac = path
        selected = json["selected"]?.bool == true
        worktreeChatID = json["worktreeChatId"]?.text
    }

    private static func isCheckoutID(_ value: String) -> Bool {
        value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }
}

public struct RemoteProjectRepositoryFile: Sendable, Hashable, Identifiable {
    public enum Status: String, Sendable { case added, modified, deleted, renamed, conflict }

    public let path: String
    public let status: Status
    public let previousPath: String?
    public var id: String { path }
    public var name: String { path.split(separator: "/").last.map(String.init) ?? path }

    public init?(json: JSONValue) {
        guard let path = json["path"]?.string, !path.isEmpty,
              let status = json["status"]?.string.flatMap(Status.init(rawValue:)) else { return nil }
        self.path = path
        self.status = status
        previousPath = json["from"]?.string
    }
}

public struct RemoteProjectRepositoryChanges: Sendable, Equatable {
    public let branch: String?
    public let head: String?
    public let files: [RemoteProjectRepositoryFile]
    public let total: Int

    public init?(json: JSONValue, repositoryID: String) {
        guard let groups = json["groups"]?.array, groups.count == 1, let group = groups.first,
              group["id"]?.string == repositoryID, group["error"]?.bool != true,
              let files = group["files"]?.array else { return nil }
        branch = group["branch"]?.text
        head = group["head"]?.text
        self.files = files.compactMap(RemoteProjectRepositoryFile.init(json:))
        total = max(group["total"]?.int ?? 0, self.files.count)
    }
}

public extension RemoteControl {
    func projectRepositories(in session: String, projectID: String, host: String) async throws -> [RemoteProjectRepository] {
        let answer = try await call("code.projectReviewRepositories", host: host, input: .object(projectReviewInput(session, projectID)))
        return (answer["repositories"]?.array ?? []).compactMap(RemoteProjectRepository.init(json:))
    }

    func selectProjectRepositories(_ ids: [String], in session: String, projectID: String, host: String) async throws -> [RemoteProjectRepository] {
        var input = projectReviewInput(session, projectID)
        input["repositoryIds"] = .array(ids.map(JSONValue.string))
        let answer = try await call("code.selectProjectReviewRepositories", host: host, input: .object(input))
        return (answer["repositories"]?.array ?? []).compactMap(RemoteProjectRepository.init(json:))
    }

    func projectRepositoryChanges(_ repository: RemoteProjectRepository, in session: String, projectID: String, host: String) async throws -> RemoteProjectRepositoryChanges {
        let answer = try await call("code.projectReviewChanges", host: host, input: .object(projectReviewInput(session, projectID, repository)))
        guard let changes = RemoteProjectRepositoryChanges(json: answer, repositoryID: repository.id) else {
            throw RemoteError(code: "PROJECT_REPOSITORY_UNAVAILABLE", message: "Aux couldn’t read this repository. Check its checkout on the Mac, then try again.")
        }
        return changes
    }

    func projectRepositoryDiff(_ file: RemoteProjectRepositoryFile, repository: RemoteProjectRepository, head: String?,
                               in session: String, projectID: String, host: String) async throws -> RemoteFileDiff {
        var input = projectReviewInput(session, projectID, repository, head)
        input["path"] = .string(file.path)
        let answer = try await call("code.projectReviewFile", host: host, input: .object(input))
        guard let patch = answer["patch"]?.string else {
            throw RemoteError(code: "PROJECT_FILE_UNAVAILABLE", message: "Aux couldn’t read this file’s changes.")
        }
        var diff = RemoteFileDiff(patch: patch, isBinary: patch.contains("\nBinary files ") || patch.contains("\nGIT binary patch"))
        if answer["truncated"]?.bool == true { diff.isTruncated = true }
        return diff
    }

    func openProjectRepositoryWorktree(_ repository: RemoteProjectRepository, head: String?, in session: String, projectID: String, host: String) async throws -> String {
        let answer = try await call("code.openProjectRepositoryWorktree", host: host,
                                    input: .object(projectReviewInput(session, projectID, repository, repository.worktreeChatID == nil ? head : nil)))
        guard let chatID = answer["chatId"]?.text, repository.worktreeChatID == nil || repository.worktreeChatID == chatID else {
            throw RemoteError(code: "PROJECT_WORKTREE_UNAVAILABLE", message: "The linked worktree chat changed. Reopen Project Repositories and try again.")
        }
        return chatID
    }
}

private func projectReviewInput(_ sessionID: String, _ projectID: String, _ repository: RemoteProjectRepository? = nil,
                                _ head: String? = nil) -> [String: JSONValue] {
    var input: [String: JSONValue] = ["sessionId": .string(sessionID), "projectId": .string(projectID)]
    if let repository {
        input["repositoryId"] = .string(repository.id)
        input["checkoutId"] = .string(repository.checkoutID)
    }
    if let head { input["head"] = .string(head) }
    return input
}
