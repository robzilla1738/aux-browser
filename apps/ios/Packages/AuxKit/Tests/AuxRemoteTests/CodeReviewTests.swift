import Foundation
import Testing
@testable import AuxRemote

/// A coding chat's changes and plan mode, as the Mac answers them (the Aux repo's `phone-code-review` branch).
@Suite("Reviewing a chat's changes")
struct CodeReviewTests {
    @Test func aMacSaysWhatItOffersAndAnOlderOneOffersNothing() async throws {
        let newer = FakeServer.make(credentials: signedIn()) { _ in
            .init(body: ["result": ["capabilities": ["protocolVersion": 1, "features": ["chat-cursor-v1", "code-review-v1", "cli-plan-mode-v1", "something-later"]]]])
        }
        #expect(try await newer.client.features(host: "h1") == [.codeReview, .planMode])
        let older = FakeServer.make(credentials: signedIn()) { _ in .init(status: 403, body: ["error": "Procedure is not allowlisted: remoteControl.status", "code": "FORBIDDEN"]) }
        #expect(try await older.client.features(host: "h1").isEmpty)
    }

    @Test func changedFilesReadTheirCountsRenamesAndBinaries() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/code.changes":
                .init(body: ["result": ["since": "turn", "files": [
                    ["path": "App/Aux/Remote/MacHome.swift", "status": "modified", "added": 12, "removed": 3],
                    ["path": "logo.png", "status": "added", "added": .null, "removed": .null],
                    ["path": "docs/new.md", "status": "renamed", "from": "docs/old.md", "added": 0, "removed": 0],
                ]]])
            case "/remote/hosts/h1/trpc/code.compare":
                .init(body: ["result": ["base": "main", "files": [["path": "README.md", "status": "deleted", "added": 0, "removed": 40]], "commits": []]])
            default:
                .init(body: ["result": ["repo": true, "branch": "feature/review", "base": "main", "dirty": 2, "aheadOfBase": 4]])
            }
        }
        let turn = try await fake.client.turnChanges(of: "s1", host: "h1")
        #expect(turn.files.map(\.name) == ["MacHome.swift", "logo.png", "new.md"])
        #expect(turn.files[0].folder == "App/Aux/Remote")
        #expect(turn.files[1].isBinary && turn.files[1].folder.isEmpty)
        #expect(turn.files[2].from == "docs/old.md")
        let branch = try await fake.client.branchChanges(of: "s1", host: "h1")
        #expect(branch.base == "main" && branch.files.first?.status == .deleted)
        #expect(try await fake.client.codeStatus(of: "s1", host: "h1") == RemoteCodeStatus(isRepository: true, branch: "feature/review", base: "main", dirty: 2, aheadOfBase: 4))
    }

    @Test(arguments: ["connecting", "disconnected", "unreachable", "failed"])
    func worktreeVerificationRetriesWhileSSHIsUnavailable(state: String) async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in
            .init(body: ["result": ["repo": false, "host": ["state": .string(state), "name": "builder", "path": "/repo"]]])
        }
        let status = try await fake.client.codeStatus(of: "s1", host: "h1")
        #expect(!status.isRepository)
        await #expect(throws: RemoteError(code: "SERVICE_UNAVAILABLE", status: 503, message: "The SSH workspace is temporarily unavailable.")) {
            try await fake.client.codeStatus(of: "s1", host: "h1", worktreeCommandID: "worktree-setup:1")
        }
        #expect(fake.requests.last?.body == ["sessionId": "s1", "worktreeCommandId": "worktree-setup:1"])
    }

    @Test func worktreeVerificationStillReturnsTheActualCheckoutForConnectedAndLegacyHosts() async throws {
        for host: JSONValue in [.null, ["state": "connected", "name": "builder", "path": "/repo"]] {
            let fake = FakeServer.make(credentials: signedIn()) { _ in
                .init(body: ["result": ["repo": true, "host": host, "branch": "other", "worktreeCommandId": "worktree-setup:2"]])
            }
            let status = try await fake.client.codeStatus(of: "s1", host: "h1", worktreeCommandID: "worktree-setup:1")
            #expect(status.branch == "other")
            #expect(status.worktreeCommandID == "worktree-setup:2")
        }
    }

    @Test func aChatsTerminalOpensReadsFromWhereItGotToAndTakesKeys() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/code.terminalOpen": .init(body: ["result": ["started": true, "terminal": 3]])
            case "/remote/hosts/h1/trpc/code.terminalRead":
                .init(body: ["result": ["open": true, "terminal": 3, "running": true, "exitCode": .null, "data": "\u{1B}[32m~\u{1B}[0m ❯ ",
                                        "offset": 42, "reset": false, "command": ["label": "npm run dev"], "last": .null]])
            default: .init(body: ["result": ["ok": true]])
            }
        }
        #expect(try await fake.client.terminalOpen("s1", cols: 48, rows: 30, host: "h1") == 3)
        #expect(fake.requests.last?.body == ["sessionId": "s1", "cols": 48, "rows": 30])
        let read = try await fake.client.terminalRead("s1", since: 10, terminal: 3, wait: .seconds(10), host: "h1")
        #expect(read == RemoteTerminalRead(json: ["open": true, "terminal": 3, "running": true, "data": "\u{1B}[32m~\u{1B}[0m ❯ ", "offset": 42,
                                                   "command": ["label": "npm run dev"]]))
        #expect(read.command == "npm run dev" && read.offset == 42 && read.exitCode == nil)
        #expect(fake.requests.last?.body == ["sessionId": "s1", "since": 10, "terminal": 3, "wait": 10000])
        try await fake.client.terminalWrite("s1", data: "ls\r", host: "h1")
        #expect(fake.requests.last?.body == ["sessionId": "s1", "data": "ls\r"])
        // A chat with no terminal reads as closed.
        #expect(!RemoteTerminalRead(json: ["open": false, "terminal": .null, "running": false, "data": "", "offset": 0, "reset": true]).open)
    }

    @Test func terminalWriteAndReadCarryWriterIdSeqAndAckMetadata() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/code.terminalRead":
                .init(body: ["result": ["open": true, "terminal": "pty-gen-2", "running": true, "data": "", "offset": 12, "reset": false, "ackSeq": 4]])
            case "/remote/hosts/h1/trpc/code.terminalWrite":
                .init(body: ["result": ["ok": true, "ackSeq": 5, "terminal": "pty-gen-2", "duplicate": true]])
            default:
                .init(body: ["result": ["ok": true]])
            }
        }
        let read = try await fake.client.terminalRead("s1", since: 12, terminal: nil, wait: nil, writerID: "writer-abc", host: "h1")
        #expect(fake.requests.last?.body == ["sessionId": "s1", "since": 12, "writerId": "writer-abc"])
        #expect(read.ackSeq == 4 && read.terminalToken == "pty-gen-2")

        let write = try await fake.client.terminalWrite("s1", data: "pwd\r", writerID: "writer-abc", seq: 5, host: "h1")
        #expect(fake.requests.last?.body == ["sessionId": "s1", "data": "pwd\r", "writerId": "writer-abc", "seq": 5])
        #expect(write == RemoteTerminalWriteResult(ackSeq: 5, terminal: "pty-gen-2", duplicate: true))
    }

    @Test func aChatsDevServersReadWithTheirAddressAndStopAsTheDesktopsDo() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/code.clearScript": .init(body: ["result": ["cleared": true]])
            case "/remote/hosts/h1/trpc/remoteControl.status":
                .init(body: ["result": ["capabilities": ["protocolVersion": 1, "features": ["code-review-v1", "dev-server-stop-v1"]]]])
            default:
                .init(body: ["result": ["repo": false, "devServers": [
                    ["id": "r1", "command": "npm run dev", "ports": [5173, 24678], "startedAt": 1_700_000_000_000],
                    ["id": "r2", "command": "python3 -m http.server"],
                ]]])
            }
        }
        let servers = try await fake.client.codeStatus(of: "s1", host: "h1", previewOnly: true).devServers
        #expect(servers.map(\.address) == ["localhost:5173", "python3 -m http.server"])
        try await fake.client.stopDevServer(servers[0], of: "s1", host: "h1")
        // Asked whether the Mac offers Stop right then, not from an earlier list.
        #expect(fake.requests.suffix(2).map(\.path) == ["/remote/hosts/h1/trpc/remoteControl.status", "/remote/hosts/h1/trpc/code.clearScript"])
        #expect(fake.requests.last?.body == ["sessionId": "s1", "id": "r1"])
    }

    @Test func aFilesDiffIsAskedForAloneWithItsOldNameAndWhatToCompareWith() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(body: ["result": ["diff": "", "before": .null, "after": .null, "binary": true]]) }
        let file = RemoteChangedFile(path: "docs/new.md", status: .renamed, from: "docs/old.md")
        #expect(try await fake.client.diff(of: file, againstBase: true, in: "s1", host: "h1").isBinary)
        #expect(fake.requests.last?.body == ["sessionId": "s1", "path": "docs/new.md", "previous": "docs/old.md", "against": "base"])
    }

    @Test func aPatchReadsAsHunksAndLinesWithoutItsFileHeaders() {
        let patch = """
        diff --git a/a.swift b/a.swift
        index 1111111..2222222 100644
        --- a/a.swift
        +++ b/a.swift
        @@ -1,3 +1,3 @@
         let a = 1
        -let b = 2
        +let b = 3
        +
         let c = 4
        \\ No newline at end of file

        """
        let diff = RemoteFileDiff(patch: patch)
        #expect(diff.lines == [.hunk("@@ -1,3 +1,3 @@"), .context("let a = 1"), .removed("let b = 2"), .added("let b = 3"), .added(""), .context("let c = 4")])
        #expect(!diff.isTruncated)
        #expect(RemoteFileDiff(patch: "@@ -1 +1 @@\n-a\n+b\n… (diff truncated)").isTruncated)
        #expect(RemoteFileDiff(patch: "").lines.isEmpty)
    }

    @Test func planModeReadsAndSetsOnTheChat() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            .init(body: ["result": ["on": .bool(request.path.hasSuffix("SetPlan"))]])
        }
        #expect(try await fake.client.planMode(of: "s1", host: "h1") == false)
        #expect(try await fake.client.setPlanMode(true, of: "s1", host: "h1"))
        #expect(fake.requests.last?.body == ["sessionId": "s1", "on": true])
        #expect(fake.requests.last?.path == "/remote/hosts/h1/trpc/models.providerCliSetPlan")
    }

    @Test func approvingAPlanSendsOneIdempotentCommandForTheVisibleReply() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in
            .init(body: ["result": ["on": false, "accepted": true]])
        }
        let id = UUID()
        let call = try await fake.client.approvePlan(of: "s1", host: "h1", replyAt: Date(timeIntervalSince1970: 1_764_000_000.125),
                                                     prompt: "Build it.", id: id)
        #expect(!call)
        #expect(fake.requests.count == 1)
        #expect(fake.requests.first?.body == ["sessionId": "s1", "on": false,
                "build": ["id": .string(id.uuidString), "replyAt": 1_764_000_000_125, "prompt": "Build it."]])
    }

    @Test func gitBranchCarriesCommandIdAndCodeStatusDecodesWorktreeIdentity() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/code.branch":
                .init(body: ["result": ["branch": "feat/worktree", "base": "main", "worktreePath": "/repo/.worktrees/feat-worktree"]])
            case "/remote/hosts/h1/trpc/code.status":
                .init(body: ["result": [
                    "repo": true,
                    "branch": "feat/worktree",
                    "base": "main",
                    "worktree": true,
                    "cwd": "/repo/.worktrees/feat-worktree",
                    "worktreePath": "/repo/.worktrees/feat-worktree",
                    "dirty": 0,
                    "aheadOfBase": 0,
                ]])
            default:
                .init(body: ["result": ["ok": true]])
            }
        }
        _ = try await fake.client.gitBranch("s1", name: "feat/worktree", base: "main",
                                            commandID: "worktree-setup:1234", host: "h1")
        #expect(fake.requests.last?.body == [
            "sessionId": "s1",
            "name": "feat/worktree",
            "base": "main",
            "commandId": "worktree-setup:1234",
        ])

        let status = try await fake.client.codeStatus(of: "s1", host: "h1")
        #expect(status.isWorktree)
        #expect(status.branch == "feat/worktree")
        #expect(status.base == "main")
        #expect(status.cwd == "/repo/.worktrees/feat-worktree")
        #expect(status.worktreePath == "/repo/.worktrees/feat-worktree")
    }
}
