import Foundation
import Synchronization
import Testing
@testable import AuxRemote

struct ClientTests {
    @Test func productionRelayUsesTheNewHostWithAnExistingSession() async throws {
        let client = RemoteControl(store: MemoryRemoteCredentialStore(signedIn()))
        let request = try await client.socketRequest(path: "remote/hosts/h1/v2")

        #expect(client.endpoints.api.absoluteString == "https://api.withaux.com")
        #expect(request.url?.absoluteString == "wss://relay.withaux.com/remote/hosts/h1/v2")
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer access-1")
    }

    @Test func signingInPollsUntilTheMacConfirmsTheCode() async throws {
        let polls = Counter()
        let fake = FakeServer.make { request in
            switch request.path {
            case "/auth/device-code/start":
                return .init(body: ["deviceCode": "dc-secret", "userCode": "ABCD-EFGH", "expiresIn": 600, "interval": 2])
            case "/auth/device-code/poll":
                switch polls.next("poll") {
                case 1: return .init(body: ["status": "pending"])
                case 2: return .init(status: 503, body: ["error": "busy"])
                default: return .init(body: ["accessToken": "a1", "refreshToken": "r1", "expiresIn": 900, "user": ["id": "u1", "email": "taylor@example.com"]])
                }
            default:
                return .init(status: 404, body: ["error": "no"])
            }
        }
        let request = try await fake.client.startSignIn(email: " Taylor@Example.com ", deviceName: "Aux on iPhone")
        #expect(request.userCode == "ABCD-EFGH")
        #expect(request.interval == .seconds(5))
        let start = try #require(fake.requests(to: "/auth/device-code/start").first)
        #expect(start.body == ["email": "taylor@example.com", "deviceName": "Aux on iPhone", "platform": "ios"])

        let user = try await fake.client.finishSignIn(request)
        #expect(user.email == "taylor@example.com")
        #expect(fake.store.load()?.accessToken == "a1")
        // Waits the interval, doubles it after a server error, then goes back to the interval.
        #expect(fake.sleeps.all == [.seconds(5), .seconds(5), .seconds(10)])
        #expect(fake.requests(to: "/auth/device-code/poll").allSatisfy { $0.body == ["deviceCode": "dc-secret"] })
    }

    @Test func aDeclinedSignInSaysSo() async throws {
        let fake = FakeServer.make { request in
            request.path == "/auth/device-code/start"
                ? .init(body: ["deviceCode": "d", "userCode": "AAAA-BBBB", "expiresIn": 600, "interval": 5])
                : .init(body: ["status": "denied"])
        }
        let request = try await fake.client.startSignIn(email: "a@b.co", deviceName: "iPad")
        await #expect(throws: RemoteError(code: "DENIED", message: "The sign-in was declined on your Mac.")) {
            try await fake.client.finishSignIn(request)
        }
        #expect(fake.store.load() == nil)
    }

    @Test func callsGoThroughTheRelayWithTheAccessToken() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            .init(body: ["result": [["id": "s1", "title": "Hello", "status": "running"]]])
        }
        let sessions = try await fake.client.sessions(host: "h1", limit: 500)
        #expect(sessions.map(\.id) == ["s1"])
        #expect(sessions.first?.isWorking == true)
        let call = try #require(fake.requests.first)
        #expect(call.method == "POST")
        #expect(call.path == "/remote/hosts/h1/trpc/sessions.list")
        #expect(call.authorization == "Bearer access-1")
        #expect(call.body == ["archived": "exclude", "limit": 200, "projection": "preview"])
    }

    @Test(arguments: [false, true])
    func legacyAndCurrentMacsLoadChatsWithOneBoundedRequest(compact: Bool) async throws {
        var chat: [String: JSONValue] = ["id": "s1", "title": "Recent chat", "pinnedAt": "2026-11-23T21:00:00Z"]
        if compact { chat["previewText"] = "The latest response" }
        let response = JSONValue.object(chat)
        let fake = FakeServer.make(credentials: signedIn()) { _ in
            .init(body: ["result": .array([response])])
        }

        for _ in 0..<2 {
            let sessions = try await fake.client.sessions(host: "h1")
            let row = try #require(sessions.first)
            #expect(sessions.count == 1)
            #expect(row.displayTitle == "Recent chat")
            #expect(row.pinned)
            #expect(row.previewText == (compact ? "The latest response" : nil))
        }

        #expect(fake.requests.count == 2)
        #expect(fake.requests.allSatisfy {
            $0.path == "/remote/hosts/h1/trpc/sessions.list" &&
            $0.body == ["archived": "exclude", "limit": 100, "projection": "preview"]
        })
    }

    @Test func filteredChatSearchKeepsThePreviewQuery() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(body: ["result": []]) }
        _ = try await fake.client.sessions(host: "h1", archived: .only, projectIDs: ["p"], query: "  fixture  ")
        let request = try #require(fake.requests.first)
        #expect(request.path == "/remote/hosts/h1/trpc/sessions.listPreviewItems")
        #expect(request.body == ["archived": "only", "limit": 100, "compact": true, "projectIds": ["p"], "q": "fixture"])
    }

    @Test func fullTextChatSearchUsesTheChatSearchProcedure() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(body: ["result": ["chats": [["sessionId": "one"], ["sessionId": "two"]]]]) }
        let ids = try await fake.client.searchChats(host: "h1", query: "deploy regression", limit: 12)
        #expect(ids == ["one", "two"])
        let request = try #require(fake.requests.first)
        #expect(request.path == "/remote/hosts/h1/trpc/chats.search")
        #expect(request.body == ["q": "deploy regression", "limit": 12, "archived": "exclude"])
    }

    @Test func chatListEventsUseTheExistingAccountScopedRelaySocket() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(body: [:]) }
        let request = try await fake.client.sessionEventsRequest(host: "h1")
        #expect(request.url?.path == "/remote/hosts/h1/ws/event-bus")
        let query = URLComponents(url: try #require(request.url), resolvingAgainstBaseURL: false)?.queryItems ?? []
        // The list's own events, never `session:*`: it also matches `session:event`, one per agent event of every chat.
        #expect(query.filter { $0.name == "pattern" }.map(\.value) == ["session:created", "session:updated", "session:deleted", "session:status-changed", "session:playbook-run"])
        #expect(query.first(where: { $0.name == "ready" })?.value == "1")
        #expect(RemoteSessionEvent(text: #"{"op":"ready"}"#) == .ready)
        // The token travels in the header alone, which the relay reads first; a URL ends up in logs.
        #expect(query.first(where: { $0.name == "token" }) == nil)
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer access-1")
    }

    @Test func aStaleTokenIsRefreshedOnceAndTheCallSentAgain() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            if request.path == "/auth/token/refresh" {
                return .init(body: ["accessToken": "access-2", "refreshToken": "refresh-2", "expiresIn": 900])
            }
            return request.authorization == "Bearer access-2" ? .init(body: ["result": ["ok": true]]) : .init(status: 401, body: ["error": "Sign in to continue.", "code": "ACCESS_TOKEN_INVALID"])
        }
        let result = try await fake.client.call("sessions.abort", host: "h1", input: ["sessionId": "s1"])
        #expect(result == ["ok": true])
        #expect(fake.requests(to: "/auth/token/refresh").first?.body["refreshToken"] == "refresh-1")
        #expect(fake.store.load()?.refreshToken == "refresh-2")
    }

    /// A refresh that gets no answer may have rotated the token anyway. It's asked once more, soon, with the same token,
    /// which Aux answers with the same reply, instead of the next call reusing it later and signing every device out.
    @Test func aRefreshWithNoAnswerIsAskedOnceMoreWithTheSameToken() async throws {
        let attempts = Counter()
        let fake = FakeServer.make(credentials: signedIn(expiresIn: 0)) { request in
            guard request.path == "/auth/token/refresh" else { return .init(body: ["result": ["ok": true]]) }
            return attempts.next("refresh") == 1 ? .init(status: 502, body: ["error": "Bad gateway"])
                : .init(body: ["accessToken": "access-2", "refreshToken": "refresh-2", "expiresIn": 900])
        }
        _ = try await fake.client.call("projects.list", host: "h1")
        let tries = fake.requests(to: "/auth/token/refresh").map(\.body)
        #expect(tries.map { $0["refreshToken"] } == ["refresh-1", "refresh-1"])
        #expect(fake.sleeps.all == [.seconds(1)])
        #expect(fake.store.load()?.refreshToken == "refresh-2")
        // Both tries carry the same attempt id, so Aux knows the second for the first's retry.
        let attempt = try #require(tries.first?["attempt"]?.string)
        #expect(attempt.range(of: "^[A-Za-z0-9_-]{22}$", options: .regularExpression) != nil)
        #expect(tries.last?["attempt"]?.string == attempt)
        // It's the sign-in's key over the token, as the Mac and the CLI make it, and the key stays through the rotation.
        let key = try #require(fake.store.load()?.attemptKey)
        #expect(key.count == 32)
        #expect(attempt == RemoteCredentials.refreshAttempt(key: key, refreshToken: "refresh-1"))
        // The rotated token gets an id of its own.
        _ = try await fake.client.accessToken(force: true)
        let next = try #require(fake.requests(to: "/auth/token/refresh").last?.body)
        #expect(next["refreshToken"] == "refresh-2")
        #expect(next["attempt"]?.string == RemoteCredentials.refreshAttempt(key: key, refreshToken: "refresh-2"))
        #expect(next["attempt"]?.string != attempt)
    }

    /// The id is derived, so it is the same from any process with the same key and token, and new for a new token.
    @Test func theAttemptIdIsTheKeyOverTheToken() throws {
        let key = Data(repeating: 7, count: 32)
        let id = RemoteCredentials.refreshAttempt(key: key, refreshToken: "refresh-token-one-xxxxxx")
        #expect(id.range(of: "^[A-Za-z0-9_-]{22}$", options: .regularExpression) != nil)
        #expect(RemoteCredentials.refreshAttempt(key: key, refreshToken: "refresh-token-one-xxxxxx") == id)
        #expect(RemoteCredentials.refreshAttempt(key: key, refreshToken: "refresh-token-two-xxxxxx") != id)
        #expect(RemoteCredentials.refreshAttempt(key: Data(repeating: 8, count: 32), refreshToken: "refresh-token-one-xxxxxx") != id)
        // A record saved with the earlier stored id still reads, without it.
        let old = #"{"user":{"id":"u1","email":"r@example.com"},"accessToken":"a","refreshToken":"r","expiresAt":0,"refreshAttempt":"AAAAAAAAAAAAAAAAAAAAAA"}"#
        let decoded = try JSONDecoder().decode(RemoteCredentials.self, from: Data(old.utf8))
        #expect(decoded.refreshToken == "r" && decoded.attemptKey == nil)
    }

    /// A refresh that never got through keeps the key with the token, so the app relaunched asks with the same id.
    @Test func aRelaunchMidRefreshAsksWithTheSameAttempt() async throws {
        let answered = Mutex(false)
        let fake = FakeServer.make(credentials: signedIn(expiresIn: 0)) { request in
            guard request.path == "/auth/token/refresh" else { return .init(body: ["result": ["ok": true]]) }
            return answered.withLock { $0 } ? .init(body: ["accessToken": "access-2", "refreshToken": "refresh-2", "expiresIn": 900])
                : .init(status: 503, body: ["error": "Unavailable"])
        }
        await #expect(throws: (any Error).self) { _ = try await fake.client.accessToken() }
        let key = try #require(fake.store.load()?.attemptKey)
        let kept = RemoteCredentials.refreshAttempt(key: key, refreshToken: "refresh-1")
        answered.withLock { $0 = true }
        let relaunched = RemoteControl(endpoints: fake.client.endpoints, store: fake.store, session: await fake.client.session,
                                       sleep: { _ in })
        _ = try await relaunched.accessToken()
        #expect(fake.requests(to: "/auth/token/refresh").map { $0.body["attempt"]?.string } == [kept, kept, kept])
    }

    @Test func aRefusedRefreshIsNotAskedAgain() async throws {
        let fake = FakeServer.make(credentials: signedIn(expiresIn: 0)) { _ in
            .init(status: 401, body: ["error": "Refresh token was reused", "code": "REFRESH_TOKEN_REUSED"])
        }
        await #expect(throws: RemoteError.signedOut) { try await fake.client.call("projects.list", host: "h1") }
        #expect(fake.requests(to: "/auth/token/refresh").count == 1)
    }

    @Test func anExpiringTokenRefreshesFirstAndConcurrentCallsShareOneRefresh() async throws {
        let fake = FakeServer.make(credentials: signedIn(expiresIn: 30)) { request in
            request.path == "/auth/token/refresh"
                ? .init(body: ["accessToken": "access-2", "refreshToken": "refresh-2", "expiresIn": 900])
                : .init(body: ["result": []])
        }
        async let first = fake.client.call("projects.list", host: "h1")
        async let second = fake.client.call("models.listAvailable", host: "h1")
        _ = try await (first, second)
        #expect(fake.requests(to: "/auth/token/refresh").count == 1)
        #expect(fake.requests.filter { $0.path.contains("/trpc/") }.allSatisfy { $0.authorization == "Bearer access-2" })
    }

    @Test func aRevokedRefreshTokenSignsThePhoneOut() async throws {
        let fake = FakeServer.make(credentials: signedIn(expiresIn: 0)) { _ in
            .init(status: 401, body: ["error": "Refresh token was revoked", "code": "REFRESH_TOKEN_REVOKED"])
        }
        await #expect(throws: RemoteError.signedOut) { try await fake.client.hosts() }
        #expect(fake.store.load() == nil)
        #expect(await fake.client.user == nil)
    }

    @Test func anIncompleteCatalogDoesNotBecomeAnEmptyCatalog() async throws {
        let attempts = Counter()
        let fake = FakeServer.make(credentials: signedIn()) { request in
            let count = attempts.next(request.path)
            if request.path.hasSuffix("remoteControl.status") {
                if count == 1 { return .init(body: ["result": .null]) }
                if count == 2 { return .init(body: ["result": ["capabilities": ["features": true]]]) }
                return .init(body: ["result": ["enabled": true]])
            }
            if request.path.hasSuffix("models.listAvailable") {
                return .init(body: ["result": count == 1 ? [:] : ["models": []]])
            }
            return .init(body: ["result": count == 1 ? ["projects": [[:]]] : []])
        }
        await #expect(throws: RemoteControl.invalidCatalog) { try await fake.client.models(host: "h1") }
        #expect(try await fake.client.models(host: "h1").isEmpty)
        await #expect(throws: RemoteControl.invalidCatalog) { try await fake.client.projects(host: "h1") }
        #expect(try await fake.client.projects(host: "h1").isEmpty)
        await #expect(throws: RemoteControl.invalidCatalog) { try await fake.client.features(host: "h1") }
        await #expect(throws: RemoteControl.invalidCatalog) { try await fake.client.features(host: "h1") }
        #expect(try await fake.client.features(host: "h1").isEmpty, "older Macs may leave capabilities out")
    }

    @Test func catalogRetriesCanBeScheduledByTheCaller() async {
        let fake = FakeServer.make(credentials: signedIn()) { _ in
            .init(status: 503, body: ["error": "Mac offline", "code": "HOST_OFFLINE"])
        }
        await #expect(throws: RemoteError.self) { try await fake.client.models(host: "h1", retrying: false) }
        #expect(fake.requests.count == 1)
        #expect(fake.sleeps.all.isEmpty)
    }

    @Test func somethingTheRelayNeverSentIsAlwaysRetried() async throws {
        let attempts = Counter()
        let fake = FakeServer.make(credentials: signedIn()) { request in
            if request.path.hasSuffix("/remoteControl.status") {
                return .init(body: ["result": ["capabilities": ["protocolVersion": 1, "features": ["task-start-request-id-v1"]]]])
            }
            return attempts.next("call") < 3 ? .init(status: 503, body: ["error": "Mac offline", "code": "HOST_OFFLINE"])
                : .init(body: ["result": ["id": request.body["id"] ?? .null, "status": "running"]])
        }
        let session = try await fake.client.createAndPrompt(host: "h1", text: "Ship it", projectID: "p1",
                                                            model: RemoteModelSelection(provider: "claude-code", modelId: "opus", thinkingLevel: "high"),
                                                            permissionMode: .fullAccess)
        #expect(session.id == fake.requests.last?.body["id"]?.string)
        #expect(fake.sleeps.all == [.seconds(1), .seconds(2)])
        let body = try #require(fake.requests.last?.body)
        #expect(body["projectId"] == "p1")
        #expect(body["permissionMode"] == "full-access")
        #expect(body["model"] == ["provider": "claude-code", "modelId": "opus", "thinkingLevel": "high", "fastMode": false])
        #expect(body["runtimeConfig"] == ["strictModelSelection": true])
        #expect(body["message"]?["content"] == "Ship it")
        #expect(body["message"]?["role"] == "user")
        // Every retry names the same chat, so a resend can't start a second one.
        let ids = Set(fake.requests.compactMap { $0.body["id"]?.text })
        #expect(ids.count == 1)
        let requestIDs = Set(fake.requests.compactMap { $0.body["requestId"]?.text })
        #expect(requestIDs.count == 1)
        #expect(UUID(uuidString: try #require(requestIDs.first)) != nil)
        let id = try #require(ids.first)
        #expect(id.count == 21)
        #expect(id == RemoteControl.sessionID(for: try #require(requestIDs.first)))
        #expect(id.allSatisfy { $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" })
    }

    @Test func aKnownModernMacAdmitsAFirstPromptInOneCallAndReplaysTheSamePayload() async throws {
        let requestID = UUID().uuidString
        let id = RemoteControl.sessionID(for: requestID)
        let date = Date(timeIntervalSince1970: 1_700_000_001)
        let fake = FakeServer.make(credentials: signedIn()) { request in
            guard request.path.hasSuffix("/sessions.createAndPrompt") else { return .init(status: 500, body: [:]) }
            return .init(body: ["result": ["id": .string(id), "status": "running"]])
        }
        for _ in 0..<2 {
            let session = try await fake.client.createAndPrompt(host: "h1", requestID: requestID, text: "Run the checks",
                                                              projectID: "p1", permissionMode: .auto, planMode: true,
                                                              at: date, features: [.taskStartRequestID, .planMode])
            #expect(session.id == id)
        }
        #expect(fake.requests.map(\.path) == Array(repeating: "/remote/hosts/h1/trpc/sessions.createAndPrompt", count: 2))
        let first = try #require(fake.requests.first?.body)
        #expect(first == fake.requests.last?.body)
        #expect(first["requestId"] == .string(requestID))
        #expect(first["message"]?["timestamp"] == 1_700_000_001_000)
        #expect(first["planMode"] == true)
    }

    @Test func aMacWithoutPlanModeNeverReceivesAPlanFirstPrompt() async {
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(status: 500, body: [:]) }
        do {
            _ = try await fake.client.createAndPrompt(host: "h1", text: "Plan the changes", planMode: true, features: [.taskStartRequestID])
            Issue.record("An unsupported Mac must not run a planning prompt with its normal access")
        } catch let error as RemoteError {
            #expect(error.code == "PLAN_MODE_UNSUPPORTED")
        } catch {
            Issue.record(error)
        }
        #expect(fake.requests.isEmpty)
    }

    @Test func olderMacConflictAdoptsTheChatStartedBeforeTimeout() async throws {
        let requestID = "72490556-9cc0-4be5-bf39-e3d50c429daa"
        let id = RemoteControl.sessionID(for: requestID)
        let fake = FakeServer.make(credentials: signedIn()) { request in
            if request.path.hasSuffix("/remoteControl.status") {
                return .init(status: 403, body: ["code": "FORBIDDEN", "error": "Procedure is not allowlisted"])
            }
            if request.path.hasSuffix("/sessions.createAndPrompt") {
                return .init(status: 409, body: ["code": "CONFLICT", "error": "Chat already exists"])
            }
            return .init(body: ["result": ["id": .string(id), "status": "running"]])
        }
        let session = try await fake.client.createAndPrompt(host: "h1", requestID: requestID, text: "Continue")
        #expect(session.id == id)
        #expect(fake.requests.count == 3)
        #expect(fake.requests[1].body["requestId"] == nil)
        #expect(fake.requests.last?.body["sessionId"] == .string(id))
    }

    @Test func aTimedOutTaskStartReusesItsRequestID() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            if request.path.hasSuffix("/remoteControl.status") {
                return .init(body: ["result": ["capabilities": ["protocolVersion": 1, "features": ["task-start-request-id-v1"]]]])
            }
            return .init(status: 504, body: ["error": "timeout", "code": "HOST_RPC_TIMEOUT"])
        }
        do {
            _ = try await fake.client.createAndPrompt(host: "h1", text: "Pay the invoice")
            Issue.record("Expected a timeout")
        } catch let error as RemoteError {
            #expect(error.mayHaveRun)
            #expect(error.errorDescription?.contains("may still be working") == true)
        }
        #expect(fake.requests.count == RemoteControl.retryDelays.count + 2)
        #expect(Set(fake.requests.compactMap { $0.body["requestId"]?.text }).count == 1)
        #expect(Set(fake.requests.compactMap { $0.body["message"]?["timestamp"]?.int }).count == 1)

        let reads = Counter()
        let reader = FakeServer.make(credentials: signedIn()) { _ in
            reads.next("read") == 1 ? .init(status: 504, body: ["code": "HOST_RPC_TIMEOUT"]) : .init(body: ["result": []])
        }
        _ = try await reader.client.messages(of: "s1", host: "h1")
        #expect(reader.requests.count == 2)
    }

    @Test func olderMacDoesNotRetryAnUncertainTaskStart() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            request.path.hasSuffix("/remoteControl.status")
                ? .init(status: 403, body: ["code": "FORBIDDEN", "error": "Procedure is not allowlisted"])
                : .init(status: 504, body: ["code": "HOST_RPC_TIMEOUT", "error": "Timed out"])
        }
        do {
            _ = try await fake.client.createAndPrompt(host: "h1", text: "Continue")
            Issue.record("Expected an uncertain timeout")
        } catch let error as RemoteError {
            #expect(error.mayHaveRun)
        }
        #expect(fake.requests.count == 2)
        #expect(fake.requests.last?.body["requestId"] == nil)
    }

    @Test func retryRulesMatchTheCLI() {
        let offline = RemoteError(code: "HOST_OFFLINE", message: "")
        let dropped = RemoteError(code: "HOST_DISCONNECTED", message: "")
        let limited = RemoteError(code: nil, status: 429, message: "")
        #expect(RemoteControl.shouldRetry("sessions.resolveSuspension", input: [:], error: offline, attempt: 1))
        #expect(RemoteControl.shouldRetry("sessions.abort", input: [:], error: limited, attempt: 7))
        #expect(!RemoteControl.shouldRetry("sessions.abort", input: [:], error: limited, attempt: 8))
        #expect(!RemoteControl.shouldRetry("sessions.resolveSuspension", input: [:], error: dropped, attempt: 1))
        #expect(RemoteControl.shouldRetry("sessions.get", input: [:], error: dropped, attempt: 1))
        #expect(RemoteControl.shouldRetry("cli.replRun", input: ["runId": "x"], error: dropped, attempt: 1))
        #expect(!RemoteControl.shouldRetry("cli.replRun", input: [:], error: dropped, attempt: 1))
        #expect(RemoteControl.shouldRetry("sessions.createAndPrompt", input: ["requestId": "x"], error: dropped, attempt: 1))
        #expect(!RemoteControl.shouldRetry("sessions.createAndPrompt", input: [:], error: dropped, attempt: 1))
        #expect(!RemoteControl.shouldRetry("sessions.get", input: [:], error: RemoteError(code: "NOT_FOUND", status: 404, message: ""), attempt: 1))
    }

    @Test func hostsAndTheChatSocketAddress() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in
            .init(body: ["hosts": [["id": "h1", "deviceName": "Taylor's MacBook Pro", "platform": "macos", "remoteControlEnabled": true, "online": true]]])
        }
        let hosts = try await fake.client.hosts()
        #expect(hosts.map(\.name) == ["Taylor's MacBook Pro"])
        #expect(fake.requests.first?.method == "GET")
        #expect(fake.requests.first?.path == "/remote/hosts")

        let request = try await fake.client.chatSocketRequest(host: "h1", session: "s1", runID: "r7", afterSeq: 12)
        let url = try #require(request.url)
        #expect(url.scheme == "wss")
        #expect(url.host() == fake.relay)
        #expect(url.path() == "/remote/hosts/h1/agents/chat/s1")
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        #expect(query.first { $0.name == "runId" }?.value == "r7")
        #expect(query.first { $0.name == "afterSeq" }?.value == "12")
        #expect(query.first { $0.name == "checkpoint" }?.value == "1")
        #expect(query.first { $0.name == "token" } == nil)
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer access-1")
    }

    @Test func suspensionAnswersNameTheToolCallAndSuspension() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(body: ["result": ["id": "s1", "status": "running"]]) }
        let suspension = RemoteSuspension(id: "sp1", kind: .approval, toolCallID: "t1", request: [:])
        try await fake.client.resolve(suspension, in: "s1", host: "h1", with: .permission(allow: true, always: true))
        let body = try #require(fake.requests.first?.body)
        #expect(body == ["sessionId": "s1", "toolCallId": "t1", "suspensionId": "sp1", "response": ["verdict": "allow", "always": true]])
    }

    @Test func signingOutForgetsTheTokensEvenOffline() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(status: 500, body: [:]) }
        await fake.client.signOut()
        #expect(fake.store.load() == nil)
        let call = try #require(fake.requests(to: "/auth/signout").first)
        #expect(call.body == ["refreshToken": "refresh-1", "revokeScope": "refresh_token"])
        #expect(call.authorization == "Bearer access-1")
    }
}

/// A socket that never says anything until it's closed.
final class SilentSocket: RemoteSocketTransport {
    private let closed = Mutex(false)
    var isClosed: Bool { closed.withLock { $0 } }
    func receive() async throws -> String {
        while !closed.withLock({ $0 }) { try await Task.sleep(for: .milliseconds(5)) }
        throw URLError(.networkConnectionLost)
    }
    func send(_ text: String) async throws {}
    func close() { closed.withLock { $0 = true } }
}

/// Pings every `every`, then goes quiet.
final class PingingSocket: RemoteSocketTransport {
    private let pings = Mutex(0)
    private let every: Duration
    private let count: Int
    private let silent = SilentSocket()
    init(every: Duration, count: Int) { self.every = every; self.count = count }
    func receive() async throws -> String {
        guard pings.withLock({ value in defer { value += 1 }; return value < count }) else { return try await silent.receive() }
        try await Task.sleep(for: every)
        return #"{"op":"ping"}"#
    }
    func send(_ text: String) async throws {}
    func close() { silent.close() }
    var isClosed: Bool { silent.isClosed }
}

struct SocketTests {
    /// The Mac pings each stream every 15 s; one that goes quiet past the limit is closed so its reader reconnects,
    /// even when its connection hasn't noticed (a Mac asleep on the private network).
    @Test func aQuietStreamIsClosedAndItsReaderToldWhy() async throws {
        let transport = PingingSocket(every: .milliseconds(5), count: 1)
        let events = RemoteSessionEvents(transport: transport, silenceLimit: .milliseconds(80))
        await #expect(throws: SilenceLimitedSocket.silent) { for try await _ in events.events {} }
        #expect(transport.isClosed)

        let chat = RemoteChatSocket(transport: PingingSocket(every: .milliseconds(5), count: 1), silenceLimit: .milliseconds(80))
        await #expect(throws: SilenceLimitedSocket.silent) { for try await _ in chat.frames {} }
    }

    /// A Mac older than its own daemon never pinged; until a stream has pinged, its silence says nothing.
    @Test func aStreamThatNeverPingedIsNotTimedOut() async throws {
        let transport = SilentSocket()
        let events = RemoteSessionEvents(transport: transport, silenceLimit: .milliseconds(40))
        let reader = Task { for try await _ in events.events {} }
        try await Task.sleep(for: .milliseconds(200))
        #expect(!transport.isClosed)
        reader.cancel()
    }

    @Test func pingsKeepAStreamOpenPastTheLimit() async throws {
        let transport = PingingSocket(every: .milliseconds(40), count: 6)
        let socket = SilenceLimitedSocket(transport, limit: .milliseconds(100))
        socket.arm()
        let started = ContinuousClock.now
        for _ in 0..<6 { #expect(try await socket.receive() == #"{"op":"ping"}"#) }
        #expect(ContinuousClock.now - started > .milliseconds(200))
        await #expect(throws: SilenceLimitedSocket.silent) { _ = try await socket.receive() }
    }

    @Test func chatListSocketIgnoresPingsAndUnrelatedEvents() async throws {
        let socket = RemoteSessionEvents(transport: FakeSocket([
            #"{"op":"ping"}"#,
            #"{"op":"event","name":"message:added","data":{"sessionId":"s1"}}"#,
            #"{"op":"event","name":"session:updated","data":{"sessionId":"s1"}}"#,
            #"{"op":"error","message":"Host unavailable"}"#,
        ]))
        var events: [RemoteSessionEvent] = []
        do {
            for try await event in socket.events { events.append(event) }
        } catch {}
        #expect(events == [.changed, .error("Host unavailable")])
    }

    @Test func aListedChatsUpdateCarriesItsRecordAndASubagentsComesAsAChild() throws {
        func event(_ session: JSONValue) throws -> RemoteSessionEvent? {
            let frame: JSONValue = ["op": "event", "name": "session:updated", "data": ["sessionId": "s1", "session": session]]
            return RemoteSessionEvent(text: String(decoding: try RemoteJSON.encoder.encode(frame), as: UTF8.self))
        }
        let record: JSONValue = ["id": "s1", "title": "Fix the build", "status": "running", "updatedAt": "2026-11-27T10:00:00.000Z", "transcriptRevision": 2,
                                 "toolState": ["plan": true], "queuedMessages": [["role": "user", "content": "Then run the tests", "timestamp": 1]]]
        guard case .updated(let session, let revision) = try #require(try event(record)) else { Issue.record("not an update"); return }
        #expect(session.id == "s1" && session.status == .running && session.queuedMessages == ["Then run the tests"] && revision == 2)
        guard case .child(let child) = try #require(try event(["id": "c1", "parentId": "s1", "status": "running"])) else {
            Issue.record("a sub-agent's chat comes to the chat that started it"); return
        }
        #expect(child.id == "c1" && child.parentID == "s1" && child.status == .running)
        #expect(try event(["id": "r1", "routineId": "daily"]) == nil, "nor is a routine's run")
        #expect(try event(["id": "s1", "archivedAt": "2026-11-27T10:00:00.000Z"]) == .changed, "an archived chat leaves the list")
        #expect(RemoteSessionEvent(text: #"{"op":"event","name":"session:deleted","data":{"sessionId":"s1"}}"#) == .deleted("s1"))
        #expect(RemoteSessionEvent(text: #"{"op":"event","name":"session:deleted","data":{}}"#) == .changed)
    }

    @Test func aRecordUpdatesAListRowAndKeepsWhatOnlyTheListHas() throws {
        let row = try #require(RemoteSession(json: ["id": "s1", "title": "Old", "status": "idle", "previewText": "Done.",
                                                     "latestRun": ["startedAt": "2026-11-27T09:00:00.000Z"], "routine": ["name": "Daily"]]))
        let record = try #require(RemoteSession(json: ["id": "s1", "title": "New", "status": "running", "toolState": ["plan": true],
                                                        "queuedMessages": [["role": "user", "content": "Next"]]]))
        let updated = row.updated(by: record)
        #expect(updated.title == "New" && updated.status == .running && updated.planMode && updated.queuedMessages == ["Next"])
        #expect(updated.previewText == "Done." && updated.routineName == "Daily" && updated.latestRunAt == row.latestRunAt)
        #expect(row.updated(by: row) == row)
        // A list row doesn't know its plan mode until a record says; listed again, it keeps what the record told.
        #expect(!row.knowsToolState && updated.knowsToolState)
        let relisted = row.keepingRecordFields(of: updated)
        #expect(relisted.knowsToolState && relisted.planMode && relisted.queuedMessages == ["Next"])
        #expect(!updated.listRow.knowsToolState && !updated.listRow.planMode && updated.listRow.queuedMessages.isEmpty)
        #expect(updated.listRow.title == "New" && updated.listRow.previewText == "Done.")
    }

    @Test func aSavedListLeavesOutRecordOnlyFieldsSoOlderSavesStillRead() throws {
        var session = RemoteSession(id: "s1", title: "Fix the build", previewText: "Done.")
        session.queuedMessages = ["Next"]
        session.planMode = true
        let saved = try JSONEncoder().encode(session)
        let keys = try #require(JSONSerialization.jsonObject(with: saved) as? [String: Any]).keys
        #expect(!keys.contains("queuedMessages") && !keys.contains("planMode") && !keys.contains("cwd"))
        let read = try JSONDecoder().decode(RemoteSession.self, from: saved)
        #expect(read.title == "Fix the build" && read.previewText == "Done." && read.queuedMessages.isEmpty && !read.knowsToolState)
    }

    @Test func framesParseAndPingsAreSkipped() async throws {
        let socket = RemoteChatSocket(transport: FakeSocket([
            #"{"op":"ready","protocolVersion":1,"sessionId":"s1","running":true}"#,
            #"{"op":"ping","protocolVersion":1}"#,
            #"{"op":"event","protocolVersion":1,"runId":"r1","seq":3,"event":{"type":"agent_start"}}"#,
            #"{"op":"ack","protocolVersion":1,"commandId":"c1","commandType":"steer","duplicate":true}"#,
            #"{"op":"error","protocolVersion":1,"message":"Busy"}"#,
            "not json",
        ]))
        var frames: [RemoteChatFrame] = []
        do {
            for try await frame in socket.frames { frames.append(frame) }
        } catch {}
        #expect(frames == [
            .ready(running: true),
            .event(runID: "r1", seq: 3, event: ["type": "agent_start"]),
            .ack(commandID: "c1", duplicate: true),
            .error(message: "Busy", commandID: nil),
        ])
    }

    @Test func commandsUseTheChatProtocol() async throws {
        let transport = FakeSocket([])
        let socket = RemoteChatSocket(transport: transport)
        try await socket.send(.steer("Also update the README"), id: "c1")
        try await socket.send(.interrupt, id: "c2")
        let sent = transport.sent
        #expect(sent[0]["op"] == "command")
        #expect(sent[0]["protocolVersion"] == 1)
        #expect(sent[0]["commandId"] == "c1")
        #expect(sent[0]["command"]?["type"] == "steer")
        #expect(sent[0]["command"]?["message"]?["role"] == "user")
        #expect(sent[0]["command"]?["message"]?["content"] == [["type": "text", "text": "Also update the README"]])
        #expect(sent[0]["command"]?["message"]?["timestamp"]?.double != nil)
        #expect(sent[1] == ["op": "command", "protocolVersion": 1, "commandId": "c2", "command": ["type": "interrupt"]])
    }

    @Test func anExplicitHistoryTransferCarriesTheExactPriorProvider() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(body: ["result": [:]]) }
        let old = "openai-codex-login-0a1b2c3d4e5f"
        let changed = RemoteModelSelection(provider: "openai-codex-login-2468ace01357", modelId: "codex")
        try await fake.client.update("chat", host: "h1", model: changed, historyTransferFrom: old)
        try await fake.client.update("chat", host: "h1", model: changed)
        let updates = fake.requests(to: "/remote/hosts/h1/trpc/sessions.update")
        #expect(updates.count == 2)
        #expect(updates.first?.body["model"]?["provider"]?.string == changed.provider)
        #expect(updates.first?.body["historyTransferFrom"]?.string == old)
        #expect(updates.last?.body["historyTransferFrom"] == nil)
    }

    @Test func modelUsageKeepsUnattributedCountsAndDistinguishesUnknownPricesFromZero() async throws {
        let report: JSONValue = [
            "days": 7, "from": "2026-11-16T00:00:00.000Z", "to": "2026-11-23T00:00:00.000Z",
            "projects": [["id": "p1", "name": "Aux"]],
            "groups": [
                ["projectId": "p1", "projectName": "Aux", "provider": "openai-codex", "modelId": "model",
                 "input": 7, "output": 2, "cacheRead": 3, "cacheWrite": 1, "totalTokens": 13,
                 "reportedUsd": 0, "estimatedUsd": nil, "equivalentUsd": 0.15, "unknownPrices": 0],
                ["projectId": nil, "provider": nil, "modelId": nil, "totalTokens": 3,
                 "reportedUsd": nil, "estimatedUsd": nil, "equivalentUsd": nil, "unknownPrices": 1],
            ],
            "windows": [["provider": "openai-codex", "observedAt": "2026-11-22T23:00:00.000Z",
                         "limits": [["id": "fiveHour", "kind": "fiveHour", "label": "Five-hour", "usedPercent": 65,
                                     "resetsAt": "2026-11-23T04:00:00.000Z"]]]],
        ]
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(body: ["result": report]) }
        let details = try await fake.client.modelUsage(host: "h1", period: .week)
        _ = try await fake.client.modelUsage(host: "h1", period: .week, project: .project("p1"))
        _ = try await fake.client.modelUsage(host: "h1", period: .week, project: .unassigned)
        let requests = fake.requests(to: "/remote/hosts/h1/trpc/models.usageReport")
        #expect(requests.map(\.body) == [["days": 7], ["days": 7, "projectId": "p1"], ["days": 7, "projectId": nil]])
        #expect(details.groups.count == 2)
        #expect(details.groups[0].reportedUSD == 0)
        #expect(details.groups[0].estimatedUSD == nil)
        #expect(details.groups[0].equivalentUSD == 0.15)
        #expect(details.groups[0].cacheRead == 3 && details.groups[0].cacheWrite == 1)
        #expect(details.groups[1].provider == nil && details.groups[1].modelID == nil)
        #expect(details.groups[1].totalTokens == 3 && details.groups[1].unknownPrices == 1)
        let window = try #require(details.windows.first)
        let limit = try #require(window.limits.first)
        #expect(limit.usedPercent == 65)
        #expect(limit.resetsAt?.timeIntervalSince(window.observedAt) == 18_000)
    }

    @Test func acpRuntimeOptionsAndSelectedInputsCarryTheExactLiveGeneration() async throws {
        let generation = "751a7251-caae-4fbe-9976-1ee031dc039f"
        let payload: JSONValue = [
            "generation": .string(generation), "provider": "kiro-cli", "modelId": "kiro-model",
            "options": [["id": "custom-agent", "label": "Custom Agent", "value": "review", "choices": [
                ["value": "review", "label": "Review"], ["value": "build", "label": "Build"],
            ]]],
            "commands": [["prefix": "/", "name": "review"], ["prefix": "$", "name": "review"]],
        ]
        let fake = FakeServer.make(credentials: signedIn()) { request in
            .init(body: ["result": request.path.hasSuffix("chats.cliStatus") ? ["runtime": payload] : payload])
        }
        let runtime = try #require(try await fake.client.cliStatus(in: "chat", host: "h1")?.runtime)
        let command = try #require(runtime.commands.first)
        let invocation = runtime.choose(command)
        #expect(runtime.admit(invocation))
        #expect(runtime.matches(.init(provider: "kiro-cli", modelId: "kiro-model")))
        #expect(!runtime.matches(.init(provider: "fx-cli", modelId: "kiro-model")))
        #expect(invocation.isPresent(in: "/review current changes"))
        #expect(!invocation.isPresent(in: "Use /review later"))
        let skill = runtime.choose(try #require(runtime.commands.last))
        #expect(skill.isPresent(in: "Compare $review with our tests"))
        #expect(!skill.isPresent(in: "Compare $review-other with our tests"))
        #expect(RemoteChatCommand.prompt("/review").envelope(id: "p", providerInvocations: [invocation])["command"]?["providerInvocations"] == [
            ["generation": .string(generation), "provider": "kiro-cli", "modelId": "kiro-model", "prefix": "/", "name": "review"],
        ])
        #expect(RemoteChatCommand.steer("/review").envelope(id: "s", providerInvocations: [invocation])["command"]?["providerInvocations"] == nil)

        _ = try await fake.client.setProviderOption(in: "chat", host: "h1", generation: generation, optionID: "custom-agent", value: "build")
        let requests = fake.requests(to: "/remote/hosts/h1/trpc/models.providerCliSetThreadOption")
        #expect(requests.first?.body == ["sessionId": "chat", "generation": .string(generation), "optionId": "custom-agent", "value": "build"])
    }

    @Test func gitHubIssuePublishSendsTheReviewedRevisionAndExactChangedFields() async throws {
        let revision = String(repeating: "e", count: 64)
        let url = "https://github.com/owner/checkout/issues/27"
        let issue: JSONValue = ["number": 27, "title": "Checkout issue", "url": .string(url), "state": "OPEN"]
        let fields: JSONValue = ["body": "", "addLabels": ["needs review"], "removeAssignees": ["former"]]
        let preview: JSONValue = [
            "revision": .string(revision), "repository": "owner/checkout", "login": "maintainer", "host": "github.com",
            "number": 27, "title": "Checkout issue", "fields": fields,
        ]
        let fake = FakeServer.make(credentials: signedIn()) { request in
            let result: JSONValue = switch request.path {
            case let path where path.hasSuffix("code.issues"): ["issues": .array([issue])]
            case let path where path.hasSuffix("code.issueDetails"): issue
            case let path where path.hasSuffix("code.issuePreview"): preview
            default: ["url": .string(url)]
            }
            return .init(body: ["result": result])
        }
        let issues = try await fake.client.gitHubIssues(in: "chat", host: "h1", matching: "checkout", filter: .all)
        let selected = try #require(issues.first)
        let details = try await fake.client.gitHubIssue(selected.number, in: "chat", host: "h1")
        #expect(details.issue.url.absoluteString == url)
        let draft = RemoteGitHubIssueDraft(action: .edit, number: selected.number,
                                          fields: .init(body: "", addLabels: ["needs review"], removeAssignees: ["former"]))
        let publication = try await fake.client.previewGitHubIssue(draft, in: "chat", host: "h1")
        #expect(publication.preview.matches(selected))
        #expect(publication.preview.fields.body == "")
        #expect(publication.preview.fields.title == nil)
        #expect(fake.requests(to: "/remote/hosts/h1/trpc/code.issuePublish").isEmpty)
        let otherHost = try #require(RemoteGitHubIssue(json: [
            "number": 27, "title": "Checkout issue", "url": "https://github.example.net/owner/checkout/issues/27", "state": "OPEN",
        ]))
        #expect(!publication.preview.matches(otherHost))

        let completion = try await fake.client.publishGitHubIssue(publication, in: "chat", host: "h1")
        #expect(completion.url?.absoluteString == url)
        let sent = try #require(fake.requests(to: "/remote/hosts/h1/trpc/code.issuePublish").first)
        #expect(sent.body == ["sessionId": "chat", "revision": .string(revision), "commandId": .string(publication.commandID.uuidString),
                              "draft": ["action": "edit", "number": 27, "body": "", "addLabels": ["needs review"], "removeAssignees": ["former"]]])
    }

    @Test func noActivityKitTokenIsSentWithoutTheSelectedAccountAndPairedMac() async throws {
        let store = RemotePairStore(service: "org.example.aux.LiveActivityTest.\(UUID())")
        let credentials = signedIn()
        let fake = FakeServer.make(credentials: credentials, pairStore: store) { _ in .init(body: [:]) }
        let testToken = Data(repeating: 0xbb, count: 32)
        let missingPair = await #expect(throws: RemoteError.self) {
            try await fake.client.registerLiveActivity(token: testToken, environment: .sandbox, account: credentials.user.id,
                                                        host: UUID().uuidString, chat: "private-chat")
        }
        #expect(missingPair?.isPairingRequired == true)
        let wrongAccount = await #expect(throws: RemoteError.self) {
            try await fake.client.registerLiveActivity(token: testToken, environment: .sandbox, account: "another-account",
                                                        host: UUID().uuidString, chat: "private-chat")
        }
        #expect(wrongAccount?.isSignedOut == true)
        #expect(fake.requests(to: "/remote/push/activity/register").isEmpty)
    }

    @Test func cancellingFinishSignInStillSendsCancelRequest() async throws {
        let sleeping = AsyncStream<Void>.makeStream()
        let fake = FakeServer.make(sleep: { _ in
            sleeping.continuation.yield()
            try await Task.sleep(for: .seconds(60))
        }) { request in
            switch request.path {
            case "/auth/device-code/start":
                return .init(body: ["deviceCode": "dc-cancel", "userCode": "WXYZ-1234", "expiresIn": 600, "interval": 5])
            case "/auth/device-code/cancel":
                return .init(body: ["ok": true])
            default:
                return .init(body: ["status": "pending"])
            }
        }
        let request = try await fake.client.startSignIn(email: "a@b.co", deviceName: "iPhone")
        let signIn = Task { try await fake.client.finishSignIn(request) }
        var iterator = sleeping.stream.makeAsyncIterator()
        _ = await iterator.next()
        signIn.cancel()
        await #expect(throws: CancellationError.self) { _ = try await signIn.value }

        let deadline = ContinuousClock.now + .seconds(2)
        while fake.requests(to: "/auth/device-code/cancel").isEmpty, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        let cancel = try #require(fake.requests(to: "/auth/device-code/cancel").first)
        #expect(cancel.body == ["deviceCode": "dc-cancel"])
    }

    @Test func staleRefreshFinishingAfterSignOutDoesNotClearNewSessionsInFlightRefresh() async throws {
        let refresh1Started = AsyncStream<Void>.makeStream()
        let releaseRefresh1 = AsyncStream<Void>.makeStream()
        let refresh2Started = AsyncStream<Void>.makeStream()
        let releaseRefresh2 = AsyncStream<Void>.makeStream()
        let sleepCall = Counter()
        let refreshAttempts = Counter()

        let fake = FakeServer.make(credentials: signedIn(access: "u1-a1", refresh: "u1-r1"), sleep: { duration in
            // Only gate token-refresh retries (1s), letting `finishSignIn`'s polling interval (5s) pass through.
            guard duration == RemoteControl.refreshRetryDelay else { return }
            let n = sleepCall.next("sleep")
            if n == 1 {
                refresh1Started.continuation.yield()
                var it = releaseRefresh1.stream.makeAsyncIterator()
                _ = await it.next()
            } else if n == 2 {
                refresh2Started.continuation.yield()
                var it = releaseRefresh2.stream.makeAsyncIterator()
                _ = await it.next()
            }
        }) { request in
            switch request.path {
            case "/auth/device-code/start":
                return .init(body: ["deviceCode": "dc-u2", "userCode": "ABCD-EFGH", "expiresIn": 600, "interval": 5])
            case "/auth/device-code/poll":
                return .init(body: ["accessToken": "u2-a1", "refreshToken": "u2-r1", "expiresIn": 900, "user": ["id": "u2", "email": "two@example.com"]])
            case "/auth/token/refresh":
                let token = request.body["refreshToken"]?.string ?? ""
                let attempt = refreshAttempts.next(token)
                // Fail the first attempt for each refresh token so it enters the 1s retry sleep cleanly.
                if attempt == 1 { return .init(status: 502, body: ["error": "Transient"]) }
                if token == "u1-r1" { return .init(body: ["accessToken": "u1-a2", "refreshToken": "u1-r2", "expiresIn": 900]) }
                return .init(body: ["accessToken": "u2-a2", "refreshToken": "u2-r2", "expiresIn": 900])
            default:
                return .init(body: ["ok": true])
            }
        }

        // Start refresh #1 for user 1; it pauses in retry sleep.
        let r1 = Task { try? await fake.client.accessToken(force: true) }
        var it1 = refresh1Started.stream.makeAsyncIterator()
        _ = await it1.next()

        // Sign out and sign in as user 2 while refresh #1 is still suspended.
        await fake.client.signOut()
        let req = try await fake.client.startSignIn(email: "two@example.com", deviceName: "iPhone")
        _ = try await fake.client.finishSignIn(req)

        // Start refresh #2 for user 2; it also pauses in retry sleep.
        let r2 = Task { try await fake.client.accessToken(force: true) }
        var it2 = refresh2Started.stream.makeAsyncIterator()
        _ = await it2.next()

        // Let refresh #1 finish: its `defer` must NOT clear user 2's active `refreshing` task.
        releaseRefresh1.continuation.yield()
        _ = await r1.value

        // A concurrent caller for user 2 must coalesce onto refresh #2 instead of starting a duplicate refresh.
        let r3 = Task { try await fake.client.accessToken(force: true) }
        try await Task.sleep(for: .milliseconds(25))
        releaseRefresh2.continuation.yield()

        let (token2, token3) = try await (r2.value, r3.value)
        #expect(token2 == "u2-a2")
        #expect(token3 == "u2-a2")
        let u2Refreshes = fake.requests(to: "/auth/token/refresh").filter { $0.body["refreshToken"]?.string == "u2-r1" }
        #expect(u2Refreshes.count == 2)
    }

    @Test func codeReviewAndTranscriptQueriesAreAllowlistedForRetry() {
        for procedure in [
            "code.commitPreview",
            "code.projectReviewRepositories",
            "code.projectReviewChanges",
            "code.projectReviewFile",
            "sessions.messageRows",
            "chats.rewindState",
        ] {
            #expect(RemoteControl.queries.contains(procedure), "missing from queries: \(procedure)")
            #expect(RemoteControl.shouldRetry(
                procedure, input: [:],
                error: RemoteError(code: "HOST_RPC_TIMEOUT", message: "Timed out"),
                attempt: 1
            ), "should retry transient failure for \(procedure)")
        }
    }

    @Test func terminalWaitMillisecondsPreservesSubSecondDurationAndClamps() async throws {
        #expect(RemoteControl.terminalWaitMilliseconds(.zero) == 0)
        #expect(RemoteControl.terminalWaitMilliseconds(.milliseconds(-200)) == 0)
        #expect(RemoteControl.terminalWaitMilliseconds(.milliseconds(500)) == 500)
        #expect(RemoteControl.terminalWaitMilliseconds(.milliseconds(1_250)) == 1_250)
        #expect(RemoteControl.terminalWaitMilliseconds(.seconds(15)) == 15_000)
        #expect(RemoteControl.terminalWaitMilliseconds(.seconds(20)) == 15_000)
        #expect(RemoteControl.terminalWaitMilliseconds(.seconds(Int64.max)) == 15_000)

        let fake = FakeServer.make(credentials: signedIn()) { _ in
            .init(body: ["result": ["output": "ok", "nextCursor": 2, "running": true]])
        }
        _ = try await fake.client.terminalRead("s1", since: 0, terminal: nil, wait: .milliseconds(500), host: "h1")
        let sent = try #require(fake.requests(to: "/remote/hosts/h1/trpc/code.terminalRead").first)
        #expect(sent.body["wait"]?.int == 500)
    }

    @Test func messageRowsRewindUndoRewindAndForkChatDecodeDesktopShapes() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case let p where p.hasSuffix("/sessions.messageRows"):
                return .init(body: ["result": ["rows": [
                    ["id": "row-1", "messageKey": "k-1", "role": "user", "timestamp": 1_767_225_600_000],
                    ["id": "row-2", "messageKey": "k-2", "role": "assistant", "timestamp": 1_767_225_601_000],
                ]]])
            case let p where p.hasSuffix("/chats.rewind"):
                let messageID = request.body["messageId"]?.string ?? "row-1"
                let draft: JSONValue = messageID == "row-1"
                    ? [["type": "text", "text": "Edited prompt"]]
                    : "Plain string draft"
                return .init(body: ["result": [
                    "rewind": ["messageId": .string(messageID), "turnId": "turn-1", "stagedAt": 1_767_225_603_000],
                    "draft": draft,
                ]])
            case let p where p.hasSuffix("/chats.undoRewind"):
                return .init(body: ["result": ["rewind": .null]])
            case let p where p.hasSuffix("/chats.rewindState"):
                return .init(body: ["result": [
                    "rewind": ["messageId": "row-1", "turnId": "turn-1", "stagedAt": 1_767_225_603_000],
                ]])
            case let p where p.hasSuffix("/chats.fork"):
                return .init(body: ["result": [
                    "session": ["id": "s-fork", "title": "Forked chat", "status": "idle"],
                    "draft": [["type": "text", "text": "Retry this prompt"]],
                ]])
            default:
                return .init(status: 404, body: ["error": "unexpected"])
            }
        }

        let rows = try await fake.client.messageRows(of: "s1", turnIDs: ["t1"], host: "h1")
        #expect(rows.map(\.id) == ["row-1", "row-2"])
        #expect(rows.map(\.role) == ["user", "assistant"])
        let rowsReq = try #require(fake.requests(to: "/remote/hosts/h1/trpc/sessions.messageRows").first)
        #expect(rowsReq.body == ["sessionId": "s1", "turnIds": ["t1"]])

        let arrayDraftRewind = try await fake.client.rewind("s1", toMessageID: "row-1", host: "h1")
        #expect(arrayDraftRewind.rewind?.messageID == "row-1")
        #expect(arrayDraftRewind.rewind?.turnID == "turn-1")
        #expect(arrayDraftRewind.rewind?.stagedAt == Date(timeIntervalSince1970: 1_767_225_603))
        #expect(arrayDraftRewind.draft == "Edited prompt")

        let stringDraftRewind = try await fake.client.rewind("s1", toMessageID: "row-2", host: "h1")
        #expect(stringDraftRewind.rewind?.messageID == "row-2")
        #expect(stringDraftRewind.draft == "Plain string draft")

        let state = try await fake.client.rewindState("s1", host: "h1")
        #expect(state?.messageID == "row-1")
        #expect(state?.turnID == "turn-1")

        let undone = try await fake.client.undoRewind("s1", host: "h1")
        #expect(undone == nil)

        let forked = try await fake.client.forkChat("s1", fromMessageID: "row-1", host: "h1")
        #expect(forked.session.id == "s-fork")
        #expect(forked.draft == "Retry this prompt")

        let legacyFork = try await fake.client.fork("s1", fromMessageID: "row-1", host: "h1")
        #expect(legacyFork.id == "s-fork")
    }

}
