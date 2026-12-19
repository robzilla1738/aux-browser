@testable import Aux
import AuxRemote
import Foundation
import Testing

struct ProjectModelPolicyTests {
    private let preferred = RemoteModelSelection(provider: "openai-codex", modelId: "codex")
    private let allowed = RemoteModelSelection(provider: "claude-code", modelId: "sonnet")

    @Test @MainActor func restoringAnArchivedProjectUpdatesTheSelectedMacCatalog() async throws {
        let model = AppModel()
        model.remote.loadDemo("archived-project")
        let host = try #require(model.remote.host?.id)
        #expect(model.remote.project("p4")?.archived == true)

        try await model.remote.restoreProject("p4", host: host)

        #expect(model.remote.project("p4")?.archived == false)
    }

    @Test func aProjectDefaultLeavesTheRequestedModelUnsetForMacAdmission() {
        let policy = RemoteProject.ModelPolicy(preferred: preferred, allowedProviders: [preferred.provider, allowed.provider])
        let choice = RemoteStore.NewChat(projectID: "aux", planMode: true).request(using: policy, host: "mac")
        #expect(choice.resolvedModel == preferred)
        #expect(choice.model == nil)
        #expect(choice.planMode)
    }

    @Test func policyAndSavedModelsResolveToSupportedEffortWithoutChangingProjectAdmission() throws {
        let option = RemoteModel(id: "o4", name: "o4", provider: "openai", thinkingLevels: ["low", "medium", "high"])
        let selection = try #require(RemoteModelSelection(json: "openai/o4"))
        let policy = RemoteProject.ModelPolicy(preferred: selection)
        var chat = RemoteStore.NewChat(projectID: "aux", planMode: true)
        let inherited = chat.request(using: policy, host: "mac", models: [option])
        #expect(inherited.model == nil)
        #expect(inherited.resolvedModel?.thinkingLevel == "low")
        #expect(inherited.planMode)

        chat.chooseModel(selection, host: "mac")
        #expect(chat.request(using: policy, host: "mac", models: [option]).model?.thinkingLevel == "medium")
        chat.chooseModel(option.selection(thinkingLevel: "high"), host: "mac")
        #expect(chat.request(using: policy, host: "mac", models: [option]).model?.thinkingLevel == "high")
    }

    @Test @MainActor func buildingAnAPIBackedPlanKeepsTheDraftAndSendsOneExplicitGoAhead() async throws {
        let model = AppModel()
        model.remote.loadDemo("plan-ready")
        let session = try #require(model.remote.session("plan-ready"))
        await model.agent.openRemote(session)
        #expect(model.agent.remotePlanMode && model.agent.canBuildRemotePlan)
        model.agent.draft = "An unfinished follow-up"
        await model.agent.buildRemotePlan()?.value
        await model.agent.buildRemotePlan()?.value
        #expect(!model.agent.remotePlanMode)
        #expect(model.agent.messages.filter { $0.text == "Go ahead with the plan." }.count == 1)
        #expect(model.agent.draft == "An unfinished follow-up")
        model.agent.draft = ""
    }

    @Test func explicitAllowedChoicesStayWithTheirProjectAndMac() {
        let policy = RemoteProject.ModelPolicy(preferred: preferred, allowedProviders: [preferred.provider, allowed.provider])
        var chat = RemoteStore.NewChat(projectID: "aux")
        chat.chooseModel(allowed, host: "mac")
        #expect(chat.request(using: policy, host: "mac").model == allowed)
        #expect(chat.request(using: policy, host: "other-mac").model == nil)
        chat.projectID = "other-project"
        #expect(chat.request(using: policy, host: "mac").model == nil)
        #expect(chat.request(using: nil, host: "mac").model == allowed)
        chat.chooseModel(RemoteModelSelection(provider: "unapproved", modelId: "model"), host: "mac")
        #expect(chat.request(using: policy, host: "mac").model == nil)
    }

    @Test func choosingTheSameCodexModelFromAnotherLoginChangesTheExactRequestIdentity() {
        let work = RemoteModel(id: "codex", name: "Codex", provider: "openai-codex-login-0a1b2c3d4e5f", providerName: "Work")
        let personal = RemoteModel(id: work.id, name: work.name, provider: "openai-codex-login-2468ace01357", providerName: "Personal")
        let policy = RemoteProject.ModelPolicy(preferred: work.selection(), allowedProviders: [work.provider, personal.provider])
        var chat = RemoteStore.NewChat(projectID: "aux", planMode: true)
        chat.chooseModel(work.selection(), host: "mac")
        #expect(chat.request(using: policy, host: "mac").model?.provider == work.provider)
        chat.chooseModel(personal.selection(), host: "mac")
        let chosen = chat.request(using: policy, host: "mac")
        #expect(chosen.model?.modelId == work.id)
        #expect(chosen.model?.provider == personal.provider)
        #expect(chosen.planMode)
        #expect(ProviderGlyph.key(for: personal.provider) == "openai")
    }

    @Test @MainActor func anExistingChatRequiresConsentBoundToItsExactOldAndNewLogin() async throws {
        let model = AppModel()
        model.remote.loadDemo("ready")
        let work = RemoteModelSelection(provider: "openai-codex-login-0a1b2c3d4e5f", modelId: "codex")
        let personal = RemoteModel(id: "codex", name: "Codex", provider: "openai-codex-login-2468ace01357", providerName: "Personal")
        var session = try #require(model.remote.session("s4"))
        session.model = work
        await model.agent.openRemote(session)

        let consent = try #require(model.agent.modelHistoryTransfer(to: personal.provider))
        #expect(consent.from == work.provider)
        #expect(consent.to == personal.provider)
        #expect(consent.session == session.id)
        model.agent.setRemoteModel(personal)
        #expect(model.agent.remoteSession?.model == work)

        let stale = AgentStore.ModelHistoryTransfer(account: consent.account, host: consent.host, session: "different-chat",
                                                     from: consent.from, to: consent.to)
        model.agent.setRemoteModel(personal, confirmedTransfer: stale)
        #expect(model.agent.remoteSession?.model == work)

        model.agent.setRemoteModel(personal, confirmedTransfer: consent)
        #expect(model.agent.remoteSession?.model?.provider == personal.provider)
        #expect(model.agent.modelHistoryTransfer(to: personal.provider) == nil)
    }


    @Test @MainActor func providerOptionsAndCommandDraftsStayWithTheExactACPSession() async throws {
        let model = AppModel()
        model.remote.loadDemo("acp-controls")
        let session = try #require(model.remote.session("s4"))
        let other = try #require(model.remote.models.first { $0.provider == "claude-code" })
        await model.agent.openRemote(session)
        let runtime = try #require(model.agent.activeProviderRuntime)
        let option = try #require(runtime.options.first)
        await model.agent.setProviderOption(option.id, value: "build", generation: "different-runtime")
        #expect(model.agent.activeProviderRuntime?.options.first?.value == "review")
        await model.agent.setProviderOption(option.id, value: "build", generation: runtime.generation)
        #expect(model.agent.activeProviderRuntime?.options.first?.value == "build")

        let command = runtime.choose(try #require(runtime.commands.first))
        model.agent.draft = "/review the current changes"
        model.agent.selectProviderCommand(command)
        #expect(model.agent.selectedProviderCommands == [command])
        model.agent.isRunning = true
        model.agent.send()
        #expect(model.agent.draft == "/review the current changes")
        model.agent.isRunning = false

        let scope = try #require(model.agent.promptScope)
        try await model.agent.stashDraft()
        let saved = try #require(model.agent.promptStash.prompts(in: scope).first)
        defer { try? model.agent.promptStash.remove(saved.id, in: scope) }
        #expect(saved.providerInvocations == [command])
        #expect(model.agent.draft.isEmpty)
        try await model.agent.restoreStashedDraft(saved.id, in: scope)
        #expect(model.agent.selectedProviderCommands == [command])

        model.agent.setRemoteModel(other)
        #expect(model.agent.activeProviderRuntime == nil)
        model.agent.send()
        #expect(model.agent.draft == "/review the current changes")
        #expect(model.agent.selectedProviderCommands == [command])
        model.agent.draft = "Review the current changes"
        #expect(model.agent.selectedProviderCommands.isEmpty)
        model.agent.draft = ""
    }

}
