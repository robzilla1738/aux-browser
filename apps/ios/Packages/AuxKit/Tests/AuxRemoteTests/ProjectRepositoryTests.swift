import Foundation
import Testing
@testable import AuxRemote

@Suite("Project repository review on the paired Mac")
struct ProjectRepositoryTests {
    private static let service = String(repeating: "a", count: 64)
    private static let primary = String(repeating: "b", count: 64)
    private static let head = String(repeating: "e", count: 40)
    private static let file = "src/ shared[1].swift"

    @Test func theClientUsesOnlyTheRepositoryAndFileItWasAskedFor() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/remoteControl.status":
                .init(body: ["result": ["capabilities": ["features": ["project-repository-review-v1"]]]])
            case "/remote/hosts/h1/trpc/code.projectReviewRepositories", "/remote/hosts/h1/trpc/code.selectProjectReviewRepositories":
                .init(body: ["result": ["repositories": [
                    ["id": "primary", "checkoutId": .string(Self.primary), "name": "desktop", "root": "/Projects/desktop", "selected": true],
                    ["id": .string(Self.service), "checkoutId": .string(Self.service), "name": "service", "root": "/Projects/service", "selected": true, "worktreeChatId": "serviceWorktree"],
                ]]])
            case "/remote/hosts/h1/trpc/code.projectReviewChanges":
                .init(body: ["result": ["groups": [
                    ["id": .string(Self.service), "checkoutId": .string(Self.service), "name": "service", "branch": "main", "head": .string(Self.head), "total": 2, "files": [
                        ["path": .string(Self.file), "status": "renamed", "from": "src/old.swift"],
                        ["path": "pending.swift", "status": "conflict"],
                    ]],
                ]]])
            case "/remote/hosts/h1/trpc/code.projectReviewFile":
                .init(body: ["result": ["patch": "@@ -1 +1 @@\n-old\n+new\n", "truncated": true]])
            default:
                .init(body: ["result": ["chatId": request.body["repositoryId"]?.string == "primary" ? "desktopWorktree" : "serviceWorktree"]])
            }
        }
        #expect(try await fake.client.features(host: "h1") == [.projectRepositoryReview])
        let repositories = try await fake.client.projectRepositories(in: "s1", projectID: "p1", host: "h1")
        #expect(repositories.map(\.name) == ["desktop", "service"])
        #expect(repositories[1].worktreeChatID == "serviceWorktree")
        #expect(try await fake.client.selectProjectRepositories(["primary", Self.service], in: "s1", projectID: "p1", host: "h1") == repositories)
        #expect(fake.requests.last?.body == ["sessionId": "s1", "projectId": "p1", "repositoryIds": ["primary", .string(Self.service)]])
        let changes = try await fake.client.projectRepositoryChanges(repositories[1], in: "s1", projectID: "p1", host: "h1")
        #expect(fake.requests.last?.body == ["sessionId": "s1", "projectId": "p1", "repositoryId": .string(Self.service), "checkoutId": .string(Self.service)])
        #expect(changes.branch == "main" && changes.total == 2)
        #expect(changes.files.map(\.status) == [.renamed, .conflict])
        #expect(changes.files[0].previousPath == "src/old.swift")
        let diff = try await fake.client.projectRepositoryDiff(changes.files[0], repository: repositories[1], head: Self.head, in: "s1", projectID: "p1", host: "h1")
        #expect(fake.requests.last?.body == ["sessionId": "s1", "projectId": "p1", "repositoryId": .string(Self.service), "checkoutId": .string(Self.service), "path": .string(Self.file), "head": .string(Self.head)])
        #expect(diff.lines == [.hunk("@@ -1 +1 @@"), .removed("old"), .added("new")])
        #expect(diff.isTruncated)
        #expect(try await fake.client.openProjectRepositoryWorktree(repositories[1], head: Self.head, in: "s1", projectID: "p1", host: "h1") == "serviceWorktree")
        #expect(fake.requests.last?.body == ["sessionId": "s1", "projectId": "p1", "repositoryId": .string(Self.service), "checkoutId": .string(Self.service)])
        #expect(fake.requests.last?.path.hasSuffix("code.openProjectRepositoryWorktree") == true)
        #expect(try await fake.client.openProjectRepositoryWorktree(repositories[0], head: Self.head, in: "s1", projectID: "p1", host: "h1") == "desktopWorktree")
        #expect(fake.requests.last?.body == ["sessionId": "s1", "projectId": "p1", "repositoryId": "primary", "checkoutId": .string(Self.primary), "head": .string(Self.head)])
    }

    @Test func aDifferentCheckoutCannotSupplyTheSelectedRepositorysFiles() {
        #expect(RemoteProjectRepositoryChanges(json: ["groups": [["id": "primary", "files": []]]], repositoryID: Self.service) == nil)
        #expect(RemoteProjectRepositoryChanges(json: ["groups": [["id": .string(Self.service), "error": true]]], repositoryID: Self.service) == nil)
    }
}
