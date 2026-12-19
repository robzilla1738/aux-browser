import Foundation
import Testing
@testable import AuxRemote

struct MacTests {
    @Test func pushRegistersTheTokenAsHexAndSignOutUnregistersFirst() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/push/register": .init(body: ["ok": true, "categories": ["attention", "completion"], "delivering": true])
            default: .init(body: ["ok": true])
            }
        }
        let registration = try await fake.client.registerPush(token: Data([0x0a, 0xff, 0x01]), environment: .sandbox)
        #expect(registration == RemotePushRegistration(categories: [.attention, .completion], delivering: true))
        let register = try #require(fake.requests(to: "/remote/push/register").first)
        #expect(register.authorization == "Bearer access-1")
        #expect(register.body == ["token": "0aff01", "environment": "sandbox", "categories": ["attention", "completion"]])

        await fake.client.signOut()
        #expect(fake.requests.map(\.path).suffix(2) == ["/remote/push/unregister", "/auth/signout"])
        #expect(fake.requests(to: "/remote/push/unregister").first?.authorization == "Bearer access-1")
        #expect(fake.store.load() == nil)
    }

    @Test func pushSendsIndividualKindsAndOnlyCompleteLegacyCategories() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(body: ["ok": true, "delivering": true]) }
        _ = try await fake.client.registerPush(token: Data([1]), environment: .production, kinds: [.question, .done, .failed])
        let register = try #require(fake.requests(to: "/remote/push/register").first)
        #expect(register.body == ["token": "01", "environment": "production",
                                  "categories": ["completion"], "kinds": ["question", "done", "failed"]])
    }

    @Test func pushDeclaresTheAlertCategoriesThePhoneRegisters() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(body: ["ok": true, "delivering": true]) }
        let declared = ["aux.remote.approval", "aux.remote.approval.chat", "aux.question.reply", "aux.task"]
        _ = try await fake.client.registerPush(token: Data([3]), environment: .production, kinds: [.approval], alertCategories: declared)
        let register = try #require(fake.requests(to: "/remote/push/register").first)
        #expect(register.body == ["token": "03", "environment": "production", "categories": [], "kinds": ["approval"],
                                  "alertCategories": ["aux.remote.approval", "aux.remote.approval.chat", "aux.question.reply", "aux.task"]])
    }

    @Test func pushSendsHowMuchThePhoneWantsToHear() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(body: ["ok": true, "delivering": true]) }
        let preferences = RemotePushPreferences(routines: false, quietResults: true, pace: .quarterHour)
        _ = try await fake.client.registerPush(token: Data([2]), environment: .sandbox, kinds: Set(RemotePushKind.allCases), preferences: preferences)
        let register = try #require(fake.requests(to: "/remote/push/register").first)
        #expect(register.body["preferences"] == ["routines": false, "quietResults": true, "resultInterval": 900])
        // Settings saved before these existed read as today's behaviour.
        let saved = try JSONDecoder().decode(RemotePushPreferences.self, from: Data(#"{"quietResults":true,"pace":42}"#.utf8))
        #expect(saved == RemotePushPreferences(quietResults: true))
    }

    @Test func deletingTheAccountCallsAuxThenForgetsTheSignIn() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(body: ["success": true, "purgePending": false]) }
        try await fake.client.deleteAccount()
        let delete = try #require(fake.requests(to: "/auth/me").first)
        #expect(delete.method == "DELETE")
        #expect(delete.authorization == "Bearer access-1")
        #expect(fake.store.load() == nil)
        #expect(await fake.client.user == nil)
    }

    @Test func aRefusedDeletionKeepsTheSignIn() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(status: 503, body: ["error": "Aux is paused.", "code": "HOSTED_PAUSED"]) }
        await #expect(throws: RemoteError.self) { try await fake.client.deleteAccount() }
        #expect(fake.store.load() != nil)
    }

    @Test func signInSaysItIsThePhoneApp() async throws {
        let fake = FakeServer.make { _ in .init(body: ["deviceCode": "d", "userCode": "AAAA-BBBB"]) }
        _ = try await fake.client.startSignIn(email: "a@b.co", deviceName: "Aux on iPhone")
        #expect(fake.requests(to: "/auth/device-code/start").first?.body["platform"] == "ios")
    }

    @Test func theMacsTabsSkillsAndRoutines() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/tabs.list":
                .init(body: ["result": ["profiles": [["profileId": "p1", "label": "Work", "tabs": [
                    ["id": 7, "url": "https://example.com/a", "title": "A", "faviconUrl": "https://example.com/f.ico", "active": true, "windowId": 1],
                    ["id": 8, "url": "chrome://settings", "title": "Settings"],
                ]]]]])
            case "/remote/hosts/h1/trpc/cli.skillsList":
                .init(body: ["result": [["name": "review", "description": "Reviews a diff"]]])
            case "/remote/hosts/h1/trpc/routines.list":
                .init(body: ["result": [["id": "r1", "name": "Morning brief", "status": "active", "nextRunAt": "2026-11-11T13:00:00.000Z"],
                                        ["id": "r2", "name": "Elsewhere", "readOnly": true, "runsOn": ["deviceName": "Studio"]],
                                        ["id": "r3", "name": "Gone", "status": "deleted"]]])
            default:
                .init(body: ["result": ["ok": true]])
            }
        }
        let spaces = try await fake.client.macTabs(host: "h1")
        #expect(spaces == [RemoteMacSpace(id: "p1", label: "Work", tabs: [
            RemoteMacTab(id: "7", url: URL(string: "https://example.com/a")!, title: "A", faviconURL: URL(string: "https://example.com/f.ico"), active: true),
        ])])
        #expect(try await fake.client.skills(host: "h1") == [RemoteSkill(name: "review", description: "Reviews a diff")])
        let routines = try await fake.client.routines(host: "h1")
        #expect(routines.map(\.id) == ["r1", "r2"])
        #expect(routines[0].nextRunAt != nil)
        #expect(routines[1].canRunHere == false && routines[1].runsOn == "Studio")

        try await fake.client.runRoutine("r1", host: "h1")
        #expect(fake.requests(to: "/remote/hosts/h1/trpc/routines.runNow").first?.body == ["routineId": "r1"])
        try await fake.client.openOnMac(URL(string: "https://example.com/b")!, host: "h1")
        #expect(fake.requests(to: "/remote/hosts/h1/trpc/cli.browserRoute").first?.body == ["operation": "open", "url": "https://example.com/b"])
        await #expect(throws: RemoteError.self) { try await fake.client.openOnMac(URL(string: "file:///etc/passwd")!, host: "h1") }
        #expect(fake.requests(to: "/remote/hosts/h1/trpc/cli.browserRoute").count == 1)
        try await fake.client.openOnMac(URL(string: "https://example.com/c")!, host: "h1", profile: "Profile 1", space: "sp-work")
        #expect(fake.requests(to: "/remote/hosts/h1/trpc/cli.browserRoute").last?.body == [
            "operation": "open", "url": "https://example.com/c", "profile": "Profile 1", "space": "sp-work",
        ])
    }

    @Test func anOlderMacRefusesTheNewRequestsWithoutRetries() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in .init(status: 403, body: ["error": "Procedure is not allowlisted: tabs.list", "code": "FORBIDDEN"]) }
        do {
            _ = try await fake.client.macTabs(host: "h1")
            Issue.record("expected a refusal")
        } catch let error as RemoteError {
            #expect(error.isUnsupported)
        }
        #expect(fake.requests.count == 1)
        #expect(fake.sleeps.all.isEmpty)
    }

    @Test func macTabsPreferSpacesArrayAndSortByMacSidebarOrder() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in
            .init(body: ["result": [
                "profiles": [
                    ["profileId": "Default", "label": "Profile 0", "tabs": [["id": "old", "url": "https://legacy.example/"]]],
                ],
                "spaces": [
                    ["profileId": "Profile 1", "spaceId": "sp-work", "name": "Work", "label": "Work", "icon": "glyph:work", "color": "#1f62ff", "order": 1, "loaded": true, "tabs": [
                        ["id": "w1", "url": "https://linear.app/", "title": "Linear", "active": true],
                    ]],
                    ["profileId": "Default", "spaceId": "sp-main", "name": "Personal", "label": "Personal", "icon": "🏡", "order": 0, "loaded": true, "tabs": [
                        ["id": "m1", "url": "https://withaux.com/", "title": "Aux"],
                    ]],
                    ["profileId": "sp-fin", "spaceId": "sp-fin", "name": "Finance", "label": "Finance", "icon": "glyph:finance", "order": 2, "loaded": false, "tabs": []],
                ],
            ]])
        }
        let spaces = try await fake.client.macTabs(host: "h1")
        #expect(spaces.map(\.id) == ["sp-main", "sp-work", "sp-fin"])
        let rows = try await fake.client.macTabs(host: "h1", includingUnassigned: true)
        #expect(rows.last?.spaceID == nil)
        #expect(rows.last?.tabs.map(\.id) == ["old"])
        #expect(spaces.map(\.displayName) == ["Personal", "Work", "Finance"])
        #expect(spaces[0].emojiIcon == "🏡")
        #expect(spaces[1].symbolName == "briefcase")
        #expect(spaces[1].colorHex == "#1f62ff")
        #expect(!spaces[2].isLoaded)
    }

    @Test func theFilesChannelAsksOnceReadyAndJoinsTheChunks() async throws {
        let socket = FakeSocket([
            #"{"op":"ready"}"#,
            #"{"op":"chunk","id":"other","data":"AAAA"}"#,
            #"{"op":"chunk","id":"f1","data":"\#(Data("hello ".utf8).base64EncodedString())"}"#,
            #"{"op":"chunk","id":"f1","data":"\#(Data("mac".utf8).base64EncodedString())"}"#,
            #"{"op":"end","id":"f1","bytes":9}"#,
        ])
        let data = try await RemoteControl.readFile("artifacts/.confirm/confirm-0123456789ab.png", id: "f1", over: socket, maxBytes: 1024)
        #expect(String(decoding: data, as: UTF8.self) == "hello mac")
        #expect(socket.sent == [["op": "get", "id": "f1", "path": "artifacts/.confirm/confirm-0123456789ab.png"]])
    }

    @Test func theFilesChannelReportsTheMacsRefusal() async throws {
        let socket = FakeSocket([#"{"op":"ready"}"#, #"{"op":"error","message":"Remote Control can only read session attachments"}"#])
        await #expect(throws: RemoteError(code: "FILE", message: "Remote Control can only read session attachments")) {
            try await RemoteControl.readFile("artifacts/x.md", over: socket, maxBytes: 1024)
        }
    }

    @Test func aNotificationAnswersAnApprovalTheWayItsCardWould() throws {
        let aux = try #require(RemoteSuspension(json: ["id": "s1", "kind": "approval", "toolCallId": "t1", "request": ["scope": ["type": "network", "url": "https://x.co"]]]))
        #expect(aux.quickAnswer(allow: true) == .permission(allow: true))
        #expect(aux.quickAnswer(allow: false) == .permission(allow: false))
        let cli = try #require(RemoteSuspension(json: ["id": "s2", "kind": "approval", "toolCallId": "t2", "request": ["scope": [
            "type": "tool", "tool": "Bash", "args": ["auxApproval": ["options": ["once", "always-for-this-chat", "decline", "cancel"]]],
        ]]]))
        #expect(cli.quickAnswer(allow: true)?.json["decision"] == "once")
        #expect(cli.quickAnswer(allow: false)?.json["decision"] == "decline")
        let question = try #require(RemoteSuspension(json: ["id": "s3", "kind": "ask-user-question", "toolCallId": "t3", "request": ["questions": []]]))
        #expect(question.quickAnswer(allow: true) == nil)
    }

    @Test func anAskFirstConfirmationCarriesItsScreenshot() throws {
        let suspension = try #require(RemoteSuspension(json: [
            "id": "s1", "kind": "action-confirmation", "toolCallId": "t1",
            "request": ["title": "Confirm before Aux continues", "message": "Submits the form example.com",
                        "artifact": ["type": "screenshot", "path": "artifacts/.confirm/confirm-0123456789ab.png", "alt": "The page Aux is about to act on"]],
        ]))
        let confirmation = try #require(suspension.confirmation)
        #expect(confirmation.screenshotPath == "artifacts/.confirm/confirm-0123456789ab.png")
        #expect(confirmation.screenshotAlt == "The page Aux is about to act on")
    }

    @Test func macRoutineCRUDDecodesFieldsAndSendsDeviceEnvironmentAndRevision() async throws {
        let routineJSON: JSONValue = [
            "id": "rt_1", "name": "Morning brief", "prompt": "Summarize overnight PRs",
            "rrule": "FREQ=DAILY;BYHOUR=8;BYMINUTE=0", "status": "active",
            "revision": 3, "projectId": "proj_1", "parentSessionId": "s_parent",
            "readOnly": false, "runsOn": "device",
            "nextRunAt": "2026-12-06T08:00:00Z",
        ]
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case let p where p.hasSuffix("/routines.get"):
                return .init(body: ["result": routineJSON])
            case let p where p.hasSuffix("/routines.create"):
                return .init(body: ["result": routineJSON])
            case let p where p.hasSuffix("/routines.update"):
                var updated = routineJSON
                if case .object(var fields) = updated {
                    fields["revision"] = 4
                    if let status = request.body["status"] { fields["status"] = status }
                    if let name = request.body["name"] { fields["name"] = name }
                    updated = .object(fields)
                }
                return .init(body: ["result": updated])
            case let p where p.hasSuffix("/routines.delete"):
                return .init(body: ["result": ["deleted": true]])
            default:
                return .init(status: 404, body: ["error": "unexpected"])
            }
        }

        let fetched = try #require(try await fake.client.macRoutine("rt_1", host: "h1"))
        #expect(fetched.id == "rt_1")
        #expect(fetched.prompt == "Summarize overnight PRs")
        #expect(fetched.rrule == "FREQ=DAILY;BYHOUR=8;BYMINUTE=0")
        #expect(fetched.revision == 3)
        #expect(fetched.projectID == "proj_1")
        #expect(fetched.parentSessionID == "s_parent")
        #expect(fetched.isActive)
        #expect(fetched.canEdit)

        let created = try await fake.client.createMacRoutine(
            host: "h1", name: "Morning brief", prompt: "Summarize overnight PRs",
            rrule: "FREQ=DAILY;BYHOUR=8;BYMINUTE=0", status: "active", projectID: "proj_1"
        )
        #expect(created.id == "rt_1")
        let createReq = try #require(fake.requests(to: "/remote/hosts/h1/trpc/routines.create").first)
        #expect(createReq.body == [
            "environment": "device", "name": "Morning brief", "prompt": "Summarize overnight PRs",
            "rrule": "FREQ=DAILY;BYHOUR=8;BYMINUTE=0", "status": "active", "projectId": "proj_1",
        ])

        let updated = try await fake.client.updateMacRoutine(
            host: "h1", routineID: "rt_1", revision: 3, name: "Daily brief", status: "paused"
        )
        #expect(updated.name == "Daily brief")
        #expect(!updated.isActive)
        #expect(updated.revision == 4)
        let updateReq = try #require(fake.requests(to: "/remote/hosts/h1/trpc/routines.update").first)
        #expect(updateReq.body == ["routineId": "rt_1", "revision": 3, "name": "Daily brief", "status": "paused"])

        let resumed = try await fake.client.setMacRoutineStatus(host: "h1", routineID: "rt_1", revision: 4, active: true)
        #expect(resumed.isActive)
        let toggleReq = try #require(fake.requests(to: "/remote/hosts/h1/trpc/routines.update").last)
        #expect(toggleReq.body == ["routineId": "rt_1", "revision": 4, "status": "active"])

        try await fake.client.deleteMacRoutine(host: "h1", routineID: "rt_1", revision: 4)
        let deleteReq = try #require(fake.requests(to: "/remote/hosts/h1/trpc/routines.delete").first)
        #expect(deleteReq.body == ["routineId": "rt_1", "revision": 4])
    }

    @Test func computerPlaybooksListAndForgetMatchDaemonContract() async throws {
        let pb1 = "00000000-0000-4000-8000-000000000101"
        let pb2 = "00000000-0000-4000-8000-000000000102"
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/chats.computerPlaybooks":
                return .init(body: ["result": [
                    ["id": .string(pb1), "name": "Export PNG", "kind": "mac", "space": "home", "target": "com.apple.Preview"],
                    ["id": .string(pb2), "name": "Triage", "kind": "browser", "space": "work", "target": "https://www.linear.app"],
                ]])
            case "/remote/hosts/h1/trpc/chats.forgetComputerPlaybook":
                return .init(body: ["result": ["ok": true]])
            default:
                return .init(status: 404, body: ["error": "unexpected", "code": "NOT_FOUND"])
            }
        }

        let playbooks = try await fake.client.computerPlaybooks(host: "h1")
        #expect(playbooks == [
            RemoteComputerPlaybook(id: pb1, name: "Export PNG", kind: .mac, space: "home", target: "com.apple.Preview"),
            RemoteComputerPlaybook(id: pb2, name: "Triage", kind: .browser, space: "work", target: "https://www.linear.app"),
        ])
        #expect(playbooks[0].displayTarget == "com.apple.Preview")
        #expect(playbooks[1].displayTarget == "linear.app")

        try await fake.client.forgetComputerPlaybook(pb1, host: "h1")
        let forgetReq = try #require(fake.requests(to: "/remote/hosts/h1/trpc/chats.forgetComputerPlaybook").first)
        #expect(forgetReq.body == ["id": .string(pb1)])

        #expect(RemoteControl.isReadCall("chats.computerPlaybooks", input: [:]))
        let disconnect = RemoteError(code: "HOST_DISCONNECTED", message: "disconnected")
        #expect(RemoteControl.shouldRetry("chats.computerPlaybooks", input: [:], error: disconnect, attempt: 1))
        #expect(RemoteControl.shouldRetry("chats.forgetComputerPlaybook", input: ["id": .string(pb1)], error: disconnect, attempt: 1))
    }

    @Test func macTabsDecodeSpacePinsAndRemainBackwardCompatibleWithoutPins() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in
            .init(body: ["result": [
                "spaces": [
                    [
                        "profileId": "Default", "spaceId": "sp-main", "name": "Personal", "order": 0, "loaded": true,
                        "tabs": [["id": "m1", "url": "https://withaux.com/", "title": "Aux"]],
                        "pins": [
                            ["id": "pin-1", "url": "https://mail.google.com/", "title": "Gmail", "faviconUrl": "https://mail.google.com/favicon.ico"],
                            ["id": "pin-2", "url": "chrome://settings", "title": "Internal"],
                        ],
                    ],
                    [
                        "profileId": "Profile 1", "spaceId": "sp-work", "name": "Work", "order": 1, "loaded": false,
                        "tabs": [],
                    ],
                ],
            ]])
        }
        let spaces = try await fake.client.macTabs(host: "h1")
        #expect(spaces.count == 2)
        #expect(spaces[0].pins == [
            RemoteMacPin(id: "pin-1", url: URL(string: "https://mail.google.com/")!, title: "Gmail", order: 0),
        ])
        #expect(spaces[1].pins.isEmpty)

        // Legacy persisted snapshot without a `pins` field decodes cleanly.
        let legacyJSON = #"{"id":"sp-legacy","label":"Legacy","tabs":[]}"#
        let decoded = try JSONDecoder().decode(RemoteMacSpace.self, from: Data(legacyJSON.utf8))
        #expect(decoded.pins.isEmpty)
    }
}
