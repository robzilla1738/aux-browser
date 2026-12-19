import Foundation
import Testing
@testable import AuxRemote

struct ModelTests {
    @Test func aMacGoesByThePersonsNameForItElseItsOwn() {
        let mac = RemoteHost(id: "h1", deviceName: "Demo Mac Mini")
        #expect(mac.name == "Demo Mac Mini" && mac.macName == "Demo Mac Mini")
        let renamed = mac.named("  Work Mac ")
        #expect(renamed.name == "Work Mac" && renamed.nickname == "Work Mac" && renamed.macName == "Demo Mac Mini")
        #expect(renamed.named("").nickname == nil, "a blank name goes back to the Mac's")
        #expect(mac.named("Demo Mac Mini").nickname == nil, "the Mac's own name is no nickname")
        #expect(RemoteHost(id: "h2", deviceName: " ").name == "Mac")
    }

    @Test func planReadinessRequiresACompleteTextReplyAndAnIdlePlanningChat() throws {
        var chat = try #require(RemoteSession(json: ["id": "plan", "toolState": ["plan": true]]))
        let plan = RemoteMessage(role: "assistant", parts: [.text("Review the files, then update the parser.")], stopReason: "stop")
        #expect(chat.planMode && chat.planIsReady(after: plan))
        #expect(!chat.planIsReady(after: .user("Please change the second step.")))
        let aborted = RemoteMessage(role: "assistant", parts: plan.parts, stopReason: "aborted")
        let empty = RemoteMessage(role: "assistant", parts: [.text("  ")], stopReason: "stop")
        #expect(!chat.planIsReady(after: aborted))
        #expect(!chat.planIsReady(after: empty))
        chat.status = .running
        #expect(!chat.planIsReady(after: plan))
        let ordinary = try #require(RemoteSession(json: ["id": "ordinary", "toolState": [:]]))
        #expect(!ordinary.planMode && !ordinary.planIsReady(after: plan))
    }

    @Test func aSparseModelSelectionIsNoSelection() throws {
        #expect(RemoteModelSelection(json: "openai/") == nil)
        #expect(RemoteModelSelection(json: ["provider": "", "modelId": "gpt-5"]) == nil)
        #expect(RemoteModelSelection(json: ["provider": "openai", "modelId": ""]) == nil)
        #expect(RemoteModelSelection(json: "openai/gpt-5") == RemoteModelSelection(provider: "openai", modelId: "gpt-5"))
        #expect(throws: DecodingError.self) {
            try RemoteJSON.decoder.decode(RemoteModelSelection.self, from: Data(#"{"provider":"openai","modelId":""}"#.utf8))
        }
    }

    @Test func aCatalogModelKeepsItsProviderNameEffortAndFastModeState() throws {
        let cursor = try #require(RemoteModel(json: [
            "id": "auto", "name": "Auto", "provider": "cursor-sdk", "providerName": "Cursor Work",
            "availableThinkingLevels": ["off", "minimal", "low", "high"], "supportsFastMode": true,
            "diagnostics": [["type": "other"], ["type": "model_fast_mode", "details": ["status": "cooldown", "retryAt": 1_794_243_912_345]]],
        ]))
        #expect(cursor.providerDisplayName == "Cursor Work" && cursor.isAgentCLI)
        #expect(cursor.selectableThinkingLevels == ["off", "minimal", "low", "high"])
        #expect(cursor.selection(thinkingLevel: "minimal").thinkingLevel == "minimal")
        #expect(cursor.fastModeState == .cooldown(retryAt: Date(timeIntervalSince1970: 1_794_243_912.345)))
        #expect(!cursor.fastModeState.canEnable)
        let local = try #require(RemoteModel(json: [
            "id": "qwen", "provider": "ollama-test", "providerName": "Workshop",
            "diagnostics": [["type": "model_fast_mode", "details": ["status": "off"]]],
        ]))
        #expect(local.providerDisplayName == "Workshop")
        #expect(local.fastModeState == .unavailable)
        let gateway = RemoteModel(id: "m", name: "Model", provider: "vercel-ai-gateway", thinkingLevels: ["off", "minimal", "low"])
        #expect(gateway.selectableThinkingLevels == ["off", "minimal", "low"])
        #expect(gateway.fastModeState.canEnable)
    }

    @Test func previewItemDecodesTheSidebarFields() throws {
        let item = json("""
        {"id":"s1","projectId":"p1","title":"Fix the login bug","status":"suspended","harnessId":"v1",
         "model":{"provider":"claude-code","modelId":"claude-opus-4-5","thinkingLevel":"high","fastMode":false},
         "permissionMode":"guard","cwd":"/Users/r/code/app","trigger":{"type":"user","source":"remote"},
         "readAt":"2026-11-09T17:00:00.000Z","createdAt":"2026-11-09T16:00:00.000Z","updatedAt":"2026-11-09T17:05:12.345Z",
         "unread":false,"pinned":true,"previewText":"Which database should I use?",
         "latestRun":{"startedAt":"2026-11-09T17:04:00.000Z"},"routine":{"name":"Morning brief"},
         "contextWindow":{"usedTokens":12000,"totalTokens":200000},
         "suspension":{"id":"sp1","kind":"ask-user-question","toolCallId":"t9","createdAt":1762707912345,
           "request":{"questions":[{"question":"Which database should I use?","header":"Database",
             "options":[{"label":"Postgres","description":"Hosted on Neon"},{"label":"SQLite"}],"multiple":false}]}}}
        """)
        let session = try #require(RemoteSession(json: item))
        #expect(session.displayTitle == "Fix the login bug")
        #expect(session.status == .suspended)
        #expect(session.needsYou)
        #expect(!session.isWorking)
        #expect(session.pinned)
        #expect(session.permissionMode == .auto)
        #expect(session.permissionMode?.title == "Auto")
        #expect(session.model == RemoteModelSelection(provider: "claude-code", modelId: "claude-opus-4-5", thinkingLevel: "high"))
        #expect(session.triggerSource == "remote")
        #expect(session.routineName == "Morning brief")
        #expect(session.contextTotalTokens == 200_000)
        let updated = try #require(session.updatedAt)
        #expect(abs(updated.timeIntervalSince1970 - 1_794_243_912.345) < 0.001)
        let questions = try #require(session.suspension?.questions)
        #expect(questions.count == 1)
        #expect(questions[0].header == "Database")
        #expect(questions[0].options.map(\.label) == ["Postgres", "SQLite"])
        #expect(questions[0].options[0].detail == "Hosted on Neon")
    }

    @Test func aCodexQuestionDecodesIndependentlyOfTheRunAndBlockingApproval() throws {
        let id = "async-" + String(repeating: "5", count: 40)
        let model = "openai-codex-login-0a1b2c3d4e5f"
        let question: JSONValue = [
            "id": .string(id), "status": "sending", "provider": .string(model),
            "questions": [["header": "Mode", "question": "Which preview mode?", "options": [["label": "Staging"]]]],
        ]
        let session = try #require(RemoteSession(json: [
            "id": "s1", "status": "running",
            "suspension": ["id": "approval", "toolCallId": "approval-tool", "kind": "approval"],
            "toolState": ["providerQuestions": .array([question, ["id": "invalid", "status": "pending"]])],
        ]))
        #expect(session.isWorking)
        #expect(!session.needsYou)
        #expect(session.suspension?.id == "approval")
        #expect(session.providerQuestions.count == 1)
        let card = try #require(session.providerQuestions.first)
        #expect(card.status == .sending)
        #expect(card.provider == model)
        #expect(card.suspension.id == id && card.suspension.toolCallID == id)
        #expect(card.suspension.questions.first?.options.map(\.label) == ["Staging"])
        #expect(RemoteSuspensionResponse.resumeProviderQuestion.json == ["resume": true])
    }

    @Test func aSessionRowWorksOutUnreadFromItsDates() throws {
        let row = json(#"{"id":"s2","status":"idle","readAt":"2026-11-09T10:00:00Z","updatedAt":"2026-11-09T11:00:00Z","pinnedAt":null}"#)
        let session = try #require(RemoteSession(json: row))
        #expect(session.unread)
        #expect(!session.pinned)
        #expect(session.displayTitle == "New chat")
    }

    @Test func approvalsReadToolAndFileScopes() throws {
        let tool = try #require(RemoteSuspension(json: json(#"{"id":"a","kind":"approval","toolCallId":"t1","request":{"scope":{"type":"tool","tool":"bash","args":{"command":"rm -rf build"}}}}"#)))
        #expect(tool.approval?.scope == .tool(name: "bash", arguments: ["command": "rm -rf build"]))
        #expect(tool.isOpen)
        let file = try #require(RemoteSuspension(json: json(#"{"id":"b","kind":"approval","toolCallId":"t2","request":{"scope":{"type":"file","mode":"write","path":"/etc/hosts"}},"response":{"verdict":"allow"}}"#)))
        #expect(file.approval?.scope == .file(path: "/etc/hosts", write: true))
        #expect(!file.isOpen)
        let confirm = try #require(RemoteSuspension(json: json(#"{"id":"c","kind":"action-confirmation","toolCallId":"t3","request":{"title":"Send the email?","message":"To: sam@example.com","artifact":{}}}"#)))
        #expect(confirm.confirmation == .init(title: "Send the email?", message: "To: sam@example.com"))
        let recovery = try #require(RemoteSuspension(json: json(#"{"id":"d","kind":"action-confirmation","toolCallId":"t4","request":{"recovery":true,"title":"Check this action before continuing"}}"#)))
        #expect(recovery.confirmation?.recovery == true)
        #expect(tool.approval?.choices.map(\.label) == ["Allow", "Deny"])
        #expect(tool.approval?.isCLI == false)
        #expect(tool.approval?.canGrant == true)
    }

    /// "Do not ask again" only where the Mac would honour it (Suspension.tsx `canGrant`): not for a request it asks every
    /// time (`once`, as a Mac app's action is), a sub-agent's, or the risks that always ask.
    @Test func doNotAskAgainIsOfferedOnlyWhereTheMacGrantsIt() throws {
        func approval(_ request: String) throws -> RemoteSuspension.Approval {
            try #require(RemoteSuspension(json: json(#"{"id":"a","kind":"approval","toolCallId":"t1","request":\#(request)}"#))?.approval)
        }
        #expect(try approval(#"{"scope":{"type":"tool","tool":"mac_pointer","args":{}},"once":true}"#).canGrant == false)
        #expect(try approval(#"{"scope":{"type":"tool","tool":"bash","args":{"command":"ls"}},"source":{"taskId":"sub-1","requestId":"r"}}"#).canGrant == false)
        #expect(try approval(#"{"scope":{"type":"tool","tool":"browser_click","args":{"action":"Pay","risk":"consequential"}}}"#).canGrant == false)
        #expect(try approval(#"{"scope":{"type":"tool","tool":"browser_type","args":{"action":"Type the password","risk":"credential"}}}"#).canGrant == false)
        #expect(try approval(#"{"scope":{"type":"tool","tool":"browser_click","args":{"action":"Open","risk":"routine"}}}"#).canGrant == true)
        // A Mac that states its rules is taken at its word, both ways.
        #expect(try approval(#"{"scope":{"type":"tool","tool":"bash","args":{}},"source":{"taskId":"sub-1"},"canGrant":true}"#).canGrant == true)
        #expect(try approval(#"{"scope":{"type":"tool","tool":"bash","args":{}},"canGrant":false}"#).canGrant == false)
        // A commit or a secret typed that the Mac grants for its site or app: "Do not ask again on <site>".
        let send = try approval(#"{"scope":{"type":"tool","tool":"browser_act","args":{"action":"Click Send","risk":"consequential","site":"mail.example.com"}},"canGrant":true}"#)
        #expect(send.canGrant == true)
        #expect(send.site == "mail.example.com")
        // A dev server's card says it runs outside the sandbox.
        #expect(try approval(#"{"scope":{"type":"tool","tool":"dev_server","args":{"command":"pnpm dev"}}}"#).detailLines == ["It runs outside the sandbox.", "pnpm dev"])
        let routine = #"{"scope":{"type":"tool","tool":"routine_update","args":{"mode":"create","permissionMode":"full-access"}},"refusal":null}"#
        #expect(try approval(routine).refusal == nil)
    }

    /// A pull request's card says what is being approved: the Mac's reason first, then the request's own fields, under the
    /// tool as its subject, not "Use pull_request".
    @Test func anApprovalCarriesTheMacsReasonAndPatterns() throws {
        let request = try #require(RemoteSuspension(json: json(#"""
        {"id":"a","kind":"approval","toolCallId":"t1","request":{"scope":{"type":"tool","tool":"pull_request","args":{"title":"Fix the crash","action":"create"}},
         "reason":"Open a pull request\nTitle: Fix the crash\nBody: Guards the empty list.","patterns":["git push origin fix"],"once":true}}
        """#)))
        let approval = try #require(request.approval)
        #expect(approval.reason == "Open a pull request\nTitle: Fix the crash\nBody: Guards the empty list.")
        #expect(approval.patterns == ["git push origin fix"])
        #expect(approval.detailLines == ["Open a pull request\nTitle: Fix the crash\nBody: Guards the empty list.", "Fix the crash", "create", "git push origin fix"])
        let file = try #require(RemoteSuspension(json: json(#"{"id":"b","kind":"approval","toolCallId":"t2","request":{"scope":{"type":"file","mode":"read","path":"/x/a.txt"},"reason":"ignored"}}"#))?.approval)
        #expect(file.detailLines == ["/x/a.txt"])
    }

    /// A routine can't be given more access than the chat that sets it has; the card says why and offers no Allow.
    @Test func aRoutineAskedMoreAccessThanItsChatIsRefusedOnTheCard() throws {
        let suspension = try #require(RemoteSuspension(json: json(#"""
        {"id":"a","kind":"approval","toolCallId":"t1","request":{"scope":{"type":"tool","tool":"routine_update","args":{"mode":"create","permissionMode":"full-access"}},
         "reason":"Create this routine\nName: r1\nAccess: Full access\nPrompt: hi","once":true}}
        """#)))
        #expect(suspension.approval(chatMode: .readOnly)?.refusal == "A routine can’t have more access than this chat (Read only). Choose its access in Settings > Routines.")
        #expect(suspension.approval(chatMode: nil)?.refusal == "A routine can’t have more access than this chat (Auto). Choose its access in Settings > Routines.")
        #expect(suspension.approval(chatMode: .fullAccess)?.refusal == nil)
        // An alert's Allow Once is held to the same rule; Decline still goes.
        #expect(suspension.quickAnswer(allow: true, chatMode: .readOnly) == nil)
        #expect(suspension.quickAnswer(allow: false, chatMode: .readOnly) == .permission(allow: false))
        #expect(suspension.quickAnswer(allow: true, chatMode: .fullAccess) == .permission(allow: true))
        #expect(RemoteSuspension.Approval.routineRefusal(["mode": "delete", "permissionMode": "full-access"], chatMode: .readOnly) == nil)
        #expect(RemoteSuspension.Approval.routineRefusal(["mode": "update", "id": "r1"], chatMode: .readOnly) == nil)
        #expect(RemoteSuspension.Approval.routineRefusal(["mode": "create", "permissionMode": "root"], chatMode: .fullAccess) != nil)
    }

    /// Each model's chat of a message sent to several says it's compared, from the preview row's own trigger.
    @Test func aComparedChatKnowsItsGroup() throws {
        let second = try #require(RemoteSession(json: json(#"{"id":"s2","title":"Compare","trigger":{"type":"user","compare":{"id":"cmp_1","index":1}},"model":{"provider":"openai","modelId":"gpt-5"}}"#)))
        #expect(second.compare == RemoteCompare(json: ["id": "cmp_1", "index": 1]))
        #expect(second.compare?.index == 1)
        #expect(RemoteSession(json: json(#"{"id":"s3","title":"Alone","trigger":{"type":"user"}}"#))?.compare == nil)
        #expect(RemoteSession(json: json(#"{"id":"s4","title":"Odd","trigger":{"compare":{"index":2}}}"#))?.compare == nil)
    }

    @Test func aCLIsApprovalOffersItsOwnAnswersInTheDesktopsOrder() throws {
        let edit = try #require(RemoteSuspension(json: json(#"""
        {"id":"a","kind":"approval","toolCallId":"t1","request":{"scope":{"type":"tool","tool":"Edit","args":{"file_path":"/x/App.swift",
         "auxApproval":{"kind":"write","options":["decline","once","cancel","always-for-this-chat","reply"]}}}}}
        """#)))
        let approval = try #require(edit.approval)
        #expect(approval.isCLI)
        #expect(approval.allowsReply)
        #expect(approval.choices.map(\.label) == ["Allow once", "Allow this file for this chat", "Decline", "Decline and stop"])
        let browser = try #require(RemoteSuspension(json: json(#"{"id":"b","kind":"approval","toolCallId":"t2","request":{"scope":{"type":"browser","action":"modify","url":"https://github.com"},"source":{"taskId":"sub-1"}}}"#)))
        #expect(browser.approval?.scope == .browser(action: "modify", url: "https://github.com"))
        #expect(browser.approval?.sourceTaskID == "sub-1")
    }

    @Test func responsesMatchWhatTheDesktopsCardsSend() throws {
        #expect(RemoteSuspensionResponse.permission(allow: true).json == ["verdict": "allow", "always": false])
        #expect(RemoteSuspensionResponse.permission(allow: true, always: true).json == ["verdict": "allow", "always": true])
        #expect(RemoteSuspensionResponse.permission(allow: false, always: true).json == ["verdict": "deny", "always": false])
        let stop = try #require(RemoteSuspension.Approval.cliChoices.last)
        #expect(RemoteSuspensionResponse.choice(stop).json == ["verdict": "deny", "always": false, "decision": "cancel"])
        #expect(RemoteSuspensionResponse.reply(" Use the staging database ").json == ["verdict": "deny", "always": false, "decision": "reply", "message": "Use the staging database"])
        #expect(RemoteSuspensionResponse.answers([("Database", "Postgres"), ("Name", RemoteSuspensionResponse.custom(" aux "))]).json
            == ["answers": [["header": "Database", "answer": "Postgres"], ["header": "Name", "answer": "custom: aux"]]])
        #expect(RemoteSuspensionResponse.confirmation(confirm: false, instruction: "  Send it tomorrow ").json == ["verdict": "cancel", "instruction": "Send it tomorrow"])
        #expect(RemoteSuspensionResponse.confirmation(confirm: true).json == ["verdict": "confirm"])
    }

    @Test func messagesKeepContentIndicesAndReadEveryShape() throws {
        let assistant = try #require(RemoteMessage(json: json("""
        {"role":"assistant","content":[{"type":"thinking","thinking":"hmm"},{"type":"text","text":"Running the tests."},
         {"type":"toolCall","id":"c1","name":"Bash","arguments":{"command":"swift test"}},{"type":"redacted"}],
         "timestamp":1762707912345,"stopReason":"toolUse"}
        """)))
        #expect(assistant.parts.count == 4)
        #expect(assistant.text == "Running the tests.")
        #expect(assistant.toolCalls.map(\.name) == ["Bash"])
        let user = try #require(RemoteMessage(json: json(#"{"role":"user","content":"hello","timestamp":1}"#)))
        #expect(user.text == "hello")
        let result = try #require(RemoteMessage(json: json(#"{"role":"toolResult","toolCallId":"c1","toolName":"Bash","content":[{"type":"text","text":"ok"}],"isError":true}"#)))
        #expect(result.isToolResult && result.isError && result.toolCallID == "c1")
    }

    @Test func modelsPickASupportedThinkingLevel() throws {
        let model = try #require(RemoteModel(json: json(#"{"id":"gpt-5.6","name":"GPT-5.6","provider":"openai-codex","reasoning":true,"availableThinkingLevels":["low","medium","high","xhigh"],"supportsFastMode":true}"#)))
        #expect(model.isAgentCLI)
        #expect(model.selection().thinkingLevel == "medium")
        #expect(model.selection(thinkingLevel: "xhigh", fast: true) == RemoteModelSelection(provider: "openai-codex", modelId: "gpt-5.6", thinkingLevel: "xhigh", fastMode: true))
        #expect(model.selection(thinkingLevel: "ultra").thinkingLevel == "medium")
        #expect(RemoteProviders.name(for: "claude-code") == "Claude")
        #expect(RemoteProviders.thinkingLabel("xhigh") == "Extra High")
        #expect(!RemoteProviders.isAgentCLI("anthropic"))
        #expect(RemoteModel(id: "claude-sonnet-5", name: "Claude Sonnet 5", provider: "anthropic").shortName == "Sonnet 5")
    }

    @Test func hostsFollowTheCLIsStateRule() throws {
        let off = try #require(RemoteHost(json: json(#"{"id":"h1","deviceName":"Studio","remoteControlEnabled":false,"online":true}"#)))
        #expect(off.state == .disabled)
        let away = try #require(RemoteHost(json: json(#"{"id":"h2","remoteControlEnabled":true,"online":false,"lastSeenAt":"2026-11-09T12:00:00.000Z"}"#)))
        #expect(away.state == .offline)
        #expect(away.name == "Mac")
        #expect(away.lastSeenAt != nil)
    }

    @Test func jsonRoundTripsWholeNumbersAsIntegers() throws {
        let value: JSONValue = ["a": 1, "b": 1.5, "c": [true, nil, "x"]]
        let text = String(decoding: try RemoteJSON.encoder.encode(value), as: UTF8.self)
        #expect(text == #"{"a":1,"b":1.5,"c":[true,null,"x"]}"#)
        #expect(json(text) == value)
    }

    @Test func macTabsKeepFolderNestingAndKeepDetachedTabsReachable() throws {
        let space = try #require(RemoteMacSpace(json: [
            "profileId": "work", "label": "Work",
            "folders": [
                ["id": "parent", "title": "Projects"],
                ["id": "child", "title": "Checkout", "parentId": "parent"],
                ["id": "empty", "title": "Empty"],
                ["id": "cyclic", "title": "Cycle", "parentId": "cyclic"],
            ],
            "tabs": [
                ["id": "root", "url": "https://example.com/root", "active": true],
                ["id": "nested", "url": "https://example.com/app", "folderId": "child"],
                ["id": "fallback", "url": "https://example.com/missing", "folderId": "cyclic"],
                ["id": "legacy", "url": "https://example.com/legacy"],
            ],
        ]))
        let (root, nested, fallback, legacy) = (space.tabs[0], space.tabs[1], space.tabs[2], space.tabs[3])
        #expect(space.entries == [
            .tab(root), .tab(legacy), .folder(space.folders[0], [.folder(space.folders[1], [.tab(nested)])]), .tab(fallback),
        ])
        let legacySpace = try #require(RemoteMacSpace(json: ["profileId": "old", "tabs": [["id": "tab", "url": "https://example.com"]]]))
        #expect(legacySpace.entries == legacySpace.tabs.map(RemoteMacSpace.Entry.tab))
        #expect(legacySpace.isLoaded)
        #expect(legacySpace.displayName == "Space")

        let enriched = try #require(RemoteMacSpace(json: [
            "profileId": "Profile 1",
            "spaceId": "sp-work",
            "name": "Work",
            "label": "Work",
            "icon": "glyph:work",
            "color": "#1f62ff",
            "order": 2,
            "loaded": false,
            "tabs": [],
        ]))
        #expect(enriched.id == "sp-work")
        #expect(enriched.spaceID == "sp-work")
        #expect(enriched.profileID == "Profile 1")
        #expect(enriched.displayName == "Work")
        #expect(enriched.symbolName == "briefcase")
        #expect(enriched.emojiIcon == nil)
        #expect(enriched.colorHex == "#1f62ff")
        #expect(enriched.order == 2)
        #expect(!enriched.isLoaded)

        let roundTripped = try JSONDecoder().decode(RemoteMacSpace.self, from: JSONEncoder().encode(enriched))
        #expect(roundTripped == enriched)
    }

    @Test func aProjectPreservesItsAdditionalFolderPathsInTheMacsOrder() throws {
        let project = try #require(RemoteProject(json: ["id": "p1", "workspacePath": "/Projects/App",
            "additionalFolders": ["/Projects/Shared UI", "/Projects/Fixtures ", .null, ""]]))
        #expect(project.workspacePath == "/Projects/App")
        #expect(project.additionalFolders == ["/Projects/Shared UI", "/Projects/Fixtures "])
        let legacy = try #require(RemoteProject(json: ["id": "old"]))
        #expect(legacy.additionalFolders.isEmpty)
    }

    @Test func projectVocabularyIsOptionalForOlderMacs() throws {
        let old = try #require(RemoteProject(json: json(#"{"id":"p1","name":"Aux"}"#)))
        #expect(old.dictationVocabulary == nil)
        let current = try #require(RemoteProject(json: json(#"{"id":"p1","name":"Aux","dictationVocabulary":["Tailscale Serve","Aux daemon"]}"#)))
        #expect(current.dictationVocabulary == ["Tailscale Serve", "Aux daemon"])
    }


    @Test func projectModelPolicyDecodesDefaultsAndExactProviderIdentities() throws {
        let project = try #require(RemoteProject(json: json("""
        {"id":"p1","name":"Aux","modelPolicy":{"preferred":{"provider":"codex-work","modelId":"codex"},"allowedProviders":["codex-work","anthropic"]}}
        """)))
        let policy = try #require(project.modelPolicy)
        #expect(policy.preferred?.modelId == "codex")
        #expect(policy.allows("codex-work"))
        #expect(!policy.allows("codex-personal"))
        #expect(RemoteProject.ModelPolicy().allows("codex-personal"))
        #expect(RemoteProject(json: json(#"{"id":"old"}"#))?.modelPolicy == nil)
    }


    @Test func namedCodexModelsWithTheSameModelIDKeepTheirIdentity() throws {
        let work = try #require(RemoteModel(json: json("""
        {"id":"gpt-codex","name":"GPT Codex","provider":"openai-codex-login-0a1b2c3d4e5f","providerName":"Codex Work"}
        """)))
        let personal = try #require(RemoteModel(json: json("""
        {"id":"gpt-codex","name":"GPT Codex","provider":"openai-codex-login-2468ace01357","providerName":"Codex Personal"}
        """)))
        let older = try #require(RemoteModel(json: json(#"{"id":"gpt-codex","provider":"openai-codex"}"#)))

        #expect(work.id == personal.id)
        #expect(work.key != personal.key)
        #expect(work.providerDisplayName == "Codex Work")
        #expect(personal.providerDisplayName == "Codex Personal")
        #expect(older.providerDisplayName == "ChatGPT")
        #expect(work.isAgentCLI && personal.isAgentCLI)
        #expect(work.matches(work.selection()))
        #expect(!work.matches(personal.selection()))
        #expect(personal.selection().provider == "openai-codex-login-2468ace01357")
        #expect(!RemoteProviders.isNamedCodex("openai-codex-login-other"))
    }

}
