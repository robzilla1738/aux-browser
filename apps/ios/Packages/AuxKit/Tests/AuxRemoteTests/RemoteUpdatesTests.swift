import Foundation
import Testing
import Synchronization
@testable import AuxRemote

@Suite("RemoteUpdates JSON decoding and model helpers")
struct RemoteUpdatesTests {
    @Test("decodes updates.status payload with browser, homebrew, CLIs, and summary")
    func decodesUpdatesStatus() {
        let payload: JSONValue = .object([
            "daemonVersion": .string("1.0.0"),
            "checkedAt": .number(1_765_480_000_000),
            "browser": .object([
                "reachable": .bool(true),
                "version": .string("1.0.0"),
                "chromiumVersion": .string("159.0.8154.59"),
                "lastCheck": .object([
                    "status": .string("updated"),
                    "message": .string("Aux is up to date."),
                    "method": .string("sparkle"),
                    "checkedAt": .number(1_765_480_000_000),
                ]),
            ]),
            "homebrew": .object([
                "brewInstalled": .bool(true),
                "auxInstalledViaHomebrew": .bool(true),
                "caskName": .string("aux"),
                "installCommand": .string("brew install --cask withaux/tap/aux"),
                "upgradeCommand": .string("brew upgrade --cask aux"),
            ]),
            "clis": .array([
                .object([
                    "id": .string("claude"),
                    "label": .string("Claude"),
                    "product": .string("Claude Code"),
                    "version": .string("2.1.42"),
                    "state": .string("ready"),
                    "compatibilityStatus": .string("supported"),
                    "needsUpdate": .bool(false),
                    "installMethod": .string("homebrew"),
                    "updateCommand": .string("brew upgrade claude-code"),
                    "updating": .bool(false),
                ]),
                .object([
                    "id": .string("codex"),
                    "label": .string("Codex"),
                    "product": .string("Codex CLI"),
                    "version": .string("0.104.0"),
                    "state": .string("ready"),
                    "compatibilityStatus": .string("unsupported"),
                    "needsUpdate": .bool(true),
                    "installMethod": .string("npm"),
                    "updateCommand": .string("npm install -g @openai/codex@latest"),
                    "updating": .bool(false),
                ]),
            ]),
            "summary": .object([
                "installedCliCount": .number(2),
                "outdatedCliCount": .number(1),
                "updatableCliCount": .number(2),
            ]),
        ])

        let status = RemoteUpdatesStatus(json: payload)
        #expect(status.daemonVersion == "1.0.0")
        #expect(status.browserReachable == true)
        #expect(status.browserVersion == "1.0.0")
        #expect(status.chromiumVersion == "159.0.8154.59")
        #expect(status.lastBrowserCheck?.status == "updated")
        #expect(status.homebrew.brewInstalled == true)
        #expect(status.homebrew.auxInstalledViaHomebrew == true)
        #expect(status.clis.count == 2)
        #expect(status.clis[0].canUpdate == true)
        #expect(status.clis[1].needsUpdate == true)
        #expect(status.installedCliCount == 2)
        #expect(status.outdatedCliCount == 1)
        #expect(status.updatableCliCount == 2)
    }

    @Test("decodes browser update, single CLI update, and updateAllClis results")
    func decodesMutationResults() {
        let browser = RemoteBrowserUpdateResult(json: .object([
            "ok": .bool(true),
            "method": .string("homebrew"),
            "status": .string("updated"),
            "message": .string("Homebrew upgrade completed for Aux."),
            "version": .string("1.0.1"),
        ]))
        #expect(browser.ok == true)
        #expect(browser.method == "homebrew")
        #expect(browser.version == "1.0.1")

        let cli = RemoteCliUpdateResult(json: .object([
            "ok": .bool(true),
            "id": .string("codex"),
            "product": .string("Codex CLI"),
            "previousVersion": .string("0.104.0"),
            "newVersion": .string("0.105.0"),
            "durationMs": .number(2450),
        ]))
        #expect(cli.ok == true)
        #expect(cli.previousVersion == "0.104.0")
        #expect(cli.newVersion == "0.105.0")

        let batch = RemoteUpdateAllClisResult(json: .object([
            "ok": .bool(true),
            "updated": .number(2),
            "failed": .number(0),
            "skipped": .number(1),
            "results": .array([
                .object(["ok": .bool(true), "id": .string("claude"), "product": .string("Claude Code")]),
            ]),
        ]))
        #expect(batch.ok == true)
        #expect(batch.updated == 2)
        #expect(batch.skipped == 1)
        #expect(batch.results.count == 1)
    }
}

extension RemoteUpdatesTests {
    @Test func lostStartReplyRecoversTheSameJobAndPartialResultsWithoutAnotherInstall() async throws {
        let jobID = UUID()
        let id = jobID.uuidString.lowercased()
        let fake = FakeServer.make(credentials: signedIn()) { request in
            if request.path.hasSuffix("/updates.updateAllClis") {
                return .init(status: 504, body: ["error": ["code": "HOST_RPC_TIMEOUT", "message": "Lost reply"]])
            }
            return .init(body: ["result": ["jobs": [[
                "jobId": .string(id), "status": "running", "startedAt": 1800000000000, "updatedAt": 1800000240000,
                "targets": ["first", "second"], "results": [["id": "first", "ok": false, "error": "Install failed"]],
            ]]]])
        }
        let job = try await fake.client.startUpdate(.allClis(onlyOutdated: false), host: "mac", jobID: jobID)
        #expect(fake.requests.map { String($0.path.split(separator: "/").last!) } == ["updates.updateAllClis", "updates.status"])
        #expect(fake.requests.first?.body == ["async": true, "jobId": .string(id), "onlyOutdated": false])
        #expect(job.id == id && job.active && job.targets == ["first", "second"])
        #expect(job.results.first?.error == "Install failed")
        #expect(job.message(for: "first", waitingForReconnect: true) == "Install failed")
        #expect(job.message(for: "second", waitingForReconnect: true) == "Waiting for your Mac to reconnect…")
        #expect(try #require(job.updatedAt).timeIntervalSince(#require(job.startedAt)) == 240)
    }

    @Test func unconfirmedRetryUsesTheOriginalJobUntilRestartStatusIsKnown() async throws {
        let restarted = Mutex(false)
        let id = UUID()
        let jobID = id.uuidString.lowercased()
        let fake = FakeServer.make(credentials: signedIn()) { request in
            if request.path.hasSuffix("/updates.status") {
                if restarted.withLock({ $0 }) {
                    return .init(body: ["result": ["jobs": [["jobId": .string(jobID), "status": "unknown"]]]])
                }
                return .init(status: 503, body: ["error": ["code": "HOST_OFFLINE", "message": "Disconnected"]])
            }
            if request.body["jobId"] == .string(jobID) {
                return .init(status: 504, body: ["error": ["code": "HOST_RPC_TIMEOUT", "message": "Lost reply"]])
            }
            return .init(body: ["result": ["jobId": request.body["jobId"] ?? .null, "status": "queued"]])
        }
        for explicitID in [id, nil] {
            do {
                _ = try await fake.client.startUpdate(.cli("codex"), host: "mac", jobID: explicitID)
                Issue.record("Both the start reply and reconciliation should be unavailable")
            } catch let error as RemoteError {
                #expect(error.code == "UPDATE_UNKNOWN")
            }
        }
        #expect(fake.requests.compactMap { $0.body["jobId"]?.text } == [jobID, jobID])
        let otherMac = try await fake.client.startUpdate(.cli("codex"), host: "other")
        let otherCli = try await fake.client.startUpdate(.cli("claude"), host: "mac")
        #expect(otherMac.id != jobID && otherCli.id != jobID)
        restarted.withLock { $0 = true }
        let status = try await fake.client.updatesStatus(host: "mac")
        #expect(status.jobs?.first?.status == .unknown)
        let retry = try await fake.client.startUpdate(.cli("codex"), host: "mac")
        #expect(retry.id != jobID && retry.active)
    }

    @Test func finishedTargetsRetainTheirOwnResultWhenTheBatchStops() throws {
        for state in ["failed", "unknown"] {
            let job = try #require(RemoteUpdateJob(json: [
                "jobId": "batch", "status": .string(state), "targets": ["first", "second", "third"],
                "error": "Batch stopped", "results": [
                    ["id": "first", "ok": true, "newVersion": "2.3"],
                    ["id": "second", "ok": false, "error": "Installation failed"],
                ],
            ]))
            #expect(job.message(for: "first") == "Updated to 2.3")
            #expect(job.message(for: "second") == "Installation failed")
            #expect(job.message(for: "third") == "Batch stopped")
            #expect(job.message(for: "another") == nil)
        }
    }

    @Test func jobNegotiationAndRestartAreExplicit() async throws {
        #expect(RemoteUpdatesStatus(json: [:]).jobs == nil)
        #expect(RemoteUpdatesStatus(json: ["jobs": []]).jobs == [])
        let status = RemoteUpdatesStatus(json: ["jobs": [
            ["jobId": "browser", "status": "unknown", "targets": ["browser"]],
            ["jobId": "cli", "status": "completed", "result": ["ok": true, "newVersion": "1.1"]],
        ]])
        #expect(status.jobs?.first?.status == .unknown)
        #expect(status.jobs?.first?.active == false)
        #expect(status.jobs?.last?.result?["newVersion"]?.text == "1.1")
        let fake = FakeServer.make(credentials: signedIn()) { request in
            if let jobID = request.body["jobId"] {
                return .init(body: ["result": ["jobId": jobID, "status": "queued"]])
            }
            return .init(body: ["result": ["ok": true]])
        }
        _ = try await fake.client.triggerBrowserUpdate(host: "mac")
        _ = try await fake.client.updateCli("codex", host: "mac")
        _ = try await fake.client.updateAllClis(host: "mac")
        #expect(fake.requests.allSatisfy { $0.body["async"] == nil && $0.body["jobId"] == nil })
        _ = try await fake.client.startUpdate(.browser(preferHomebrew: true), host: "mac")
        _ = try await fake.client.startUpdate(.cli("codex"), host: "mac")
        #expect(fake.requests[3].body["preferHomebrew"] == true)
        #expect(fake.requests[4].body["id"] == "codex")
        #expect(fake.requests[4].body["async"] == true)
    }
}
