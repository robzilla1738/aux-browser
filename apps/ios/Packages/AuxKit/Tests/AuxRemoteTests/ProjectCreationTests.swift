import Foundation
import Testing
@testable import AuxRemote

@Suite("New Projects on the paired Mac")
struct ProjectCreationTests {
    @Test func theIdFollowsTheDesktopsFolderNameRule() {
        #expect(RemoteProject.id(for: "  Make a simple Next.js website ") == "make-a-simple-next-js-website")
        #expect(RemoteProject.id(for: "Café — Menu") == "cafe-menu")
        #expect(RemoteProject.id(for: "日本 App 2") == "日本-app-2")
        #expect(RemoteProject.id(for: "!!!") == "")
        #expect(RemoteProject.nameProblem("   ") == "A Project name is required.")
        #expect(RemoteProject.nameProblem("…") == "Use a name that can be used as a folder name.")
        #expect(RemoteProject.nameProblem(String(repeating: "a", count: 81)) == "Use 80 characters or fewer.")
        #expect(RemoteProject.nameProblem("Site") == nil)
    }

    @Test func aNewFolderComesFromTheMacsFreePlaceInItsProjectsFolder() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/projects.defaultWorkspacePath":
                .init(body: ["result": ["projectsDir": "/Aux/projects", "availableProjectId": "site-2", "workspacePath": "/Aux/projects/site-2"]])
            default:
                .init(body: ["result": ["id": "site-2", "name": "Site", "color": "sky", "workspacePath": "/Aux/projects/site-2"]])
            }
        }
        let project = try await fake.client.createProject(name: " Site ", color: .sky, location: .newFolder, host: "h1")
        #expect(project.id == "site-2" && project.workspacePath == "/Aux/projects/site-2")
        #expect(fake.requests(to: "/remote/hosts/h1/trpc/projects.defaultWorkspacePath").first?.body == ["projectId": "site"])
        #expect(fake.requests(to: "/remote/hosts/h1/trpc/projects.create").first?.body == [
            "id": "site", "name": "Site", "icon": "folder", "color": "sky", "workspacePath": "/Aux/projects/site-2",
        ])
    }

    @Test func aFolderOnTheMacIsItsSourceFolder() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in
            .init(body: ["result": ["id": "field-notes", "name": "Field Notes", "workspacePath": "/Users/r/Code/field-notes"]])
        }
        _ = try await fake.client.createProject(name: "Field Notes", color: .mono, location: .folder("/Users/r/Code/field-notes"), host: "h1")
        #expect(fake.requests.map(\.path) == ["/remote/hosts/h1/trpc/projects.create"])
        #expect(fake.requests.first?.body == [
            "id": "field-notes", "name": "Field Notes", "icon": "folder", "color": "mono",
            "workspacePath": "/Users/r/Code/field-notes", "sourceFolders": ["/Users/r/Code/field-notes"],
        ])
    }

    @Test func aCloneIsPlannedThenAskedAgainUntilItFinishes() async throws {
        let clones = Counter()
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/projects.planGitHubClone":
                .init(body: ["result": ["id": "plan-1", "remote": "https://github.com/acme/site.git", "name": "site", "projectId": "site",
                                        "destination": "/Aux/projects/site", "target": ["kind": "branch", "name": "main", "commit": "abc"]]])
            default:
                // The first answer is lost to a timeout; the clone carries on and the second ask waits on it.
                clones.next("clone") == 1 ? .init(status: 504, body: ["code": "HOST_RPC_TIMEOUT", "error": "Timed out"])
                    : .init(body: ["result": ["phase": "complete", "projectId": "site"]])
            }
        }
        let plan = try await fake.client.planProjectClone(" https://github.com/acme/site ", host: "h1")
        #expect(plan == RemoteClonePlan(id: "plan-1", name: "site", projectID: "site", destination: "/Aux/projects/site", targetKind: "branch", targetName: "main"))
        #expect(fake.requests.first?.body == ["url": "https://github.com/acme/site"])
        #expect(try await fake.client.cloneProject(plan, host: "h1") == "site")
        #expect(fake.requests(to: "/remote/hosts/h1/trpc/projects.cloneGitHub").map(\.body) == [["planId": "plan-1"], ["planId": "plan-1"]])
    }

    @Test func aCancelledCloneMakesNoProject() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(body: ["result": ["phase": "cancelled"]]) }
        let plan = RemoteClonePlan(id: "plan-1", name: "site", projectID: "site", destination: "/x", targetKind: "branch", targetName: "main")
        #expect(try await fake.client.cloneProject(plan, host: "h1") == nil)
    }
}
