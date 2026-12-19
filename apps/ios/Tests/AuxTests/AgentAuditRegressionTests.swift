import AuxAI
import AuxCore
import AuxRemote
import Foundation
import Testing
@testable import Aux

@MainActor
struct AgentAuditRegressionTests {
    @Test func keylessCustomEndpointsWorkForEffectiveAndStepModel() {
        let app = AppModel()
        let priorOpenAI = CustomEndpointStore.baseURLString(for: .customOpenAI)
        let priorAnthropic = CustomEndpointStore.baseURLString(for: .customAnthropic)
        let priorModel = app.settings.model
        let priorStep = app.settings.stepModel
        defer {
            CustomEndpointStore.setBaseURL(priorOpenAI, for: .customOpenAI)
            CustomEndpointStore.setBaseURL(priorAnthropic, for: .customAnthropic)
            app.settings.model = priorModel
            app.settings.stepModel = priorStep
        }

        CustomEndpointStore.setBaseURL("http://localhost:11434/v1", for: .customOpenAI)
        CustomEndpointStore.setBaseURL("http://localhost:8080/v1", for: .customAnthropic)

        let mainChoice = AIModelChoice(provider: .customOpenAI, modelID: "llama3.3")
        let fastChoice = AIModelChoice(provider: .customAnthropic, modelID: "local-haiku")
        app.settings.model = mainChoice
        app.settings.stepModel = fastChoice

        #expect(app.ai.isConfigured(.customOpenAI))
        #expect(app.ai.isConfigured(.customAnthropic))
        #expect(app.agent.effectiveModel == mainChoice)
        #expect(app.agent.stepModel == fastChoice)
    }

    @Test func phoneChatCanSteerAndUnqueuePreservesExistingDraft() {
        let app = AppModel()
        app.agent.newChat(target: .phone)
        #expect(app.agent.canSteer)

        app.agent.draft = "second part"
        app.agent.queuePromptForTesting("first part")
        app.agent.unqueuePrompt()
        #expect(app.agent.draft == "first part\nsecond part")
        #expect(app.agent.queuedPrompt == nil)
    }

    @Test func attachTriggerRequiresStartOrWhitespaceSoEmailsDoNotOpenPicker() {
        #expect(ChatComposer.endsWithAttachTrigger("@"))
        #expect(ChatComposer.endsWithAttachTrigger("check @"))
        #expect(ChatComposer.endsWithAttachTrigger("line\n@"))
        #expect(!ChatComposer.endsWithAttachTrigger("name@"))
        #expect(!ChatComposer.endsWithAttachTrigger("name@domain.com"))
        #expect(!ChatComposer.endsWithAttachTrigger("hello"))
    }

    @Test func remoteMessageIDCarriesOntoDisplayMessageAndCapabilitiesGateCleanly() {
        let userMsg = RemoteMessage(id: "msg_u1", role: "user", parts: [.text("Hello")])
        let replyMsg = RemoteMessage(id: "msg_a1", role: "assistant", parts: [.text("Hi there")])
        let transcript = RemoteTranscript(messages: [userMsg, replyMsg])
        let items = transcript.items(live: false)
        #expect(items.count == 2)
        let displayedUser = AgentStore.displayMessage(from: items[0])
        let displayedReply = AgentStore.displayMessage(from: items[1])
        #expect(displayedUser.remoteMessageID == "msg_u1")
        #expect(displayedReply.remoteMessageID == "msg_a1")

        // Current relay advertises .devServerStop.
        #expect(AgentStore.supportsOpenProcedures(features: [.devServerStop], host: "mac-relay-id"))
        // Legacy relay without .devServerStop stays gated so the sealed channel is never dropped.
        #expect(!AgentStore.supportsOpenProcedures(features: [.projectClone], host: "mac-relay-id"))
        // Direct LAN Mac with .projectClone bypasses the relay allowlist.
        #expect(AgentStore.supportsOpenProcedures(features: [.projectClone], host: RemoteControl.localHostID("mac-1")))
    }

    @Test func trustedHostMatchingSupportsSubdomainsAndWwwWithoutFalsePositives() {
        let trusted: Set<String> = ["example.com", "https://www.shop.org/checkout"]
        #expect(PhoneAgentTools.isTrusted(host: "example.com", trusted: trusted))
        #expect(PhoneAgentTools.isTrusted(host: "www.example.com", trusted: trusted))
        #expect(PhoneAgentTools.isTrusted(host: "sub.example.com", trusted: trusted))
        #expect(PhoneAgentTools.isTrusted(host: "shop.org", trusted: trusted))
        #expect(!PhoneAgentTools.isTrusted(host: "evil-example.com", trusted: trusted))
        #expect(!PhoneAgentTools.isTrusted(host: nil, trusted: trusted))
    }

    @Test func drivingTabClearsOnCloseAndNewToolSymbolsAreDistinct() {
        let app = AppModel()
        let id = UUID()
        app.agent.drive(id)
        #expect(app.agent.drivingTabID == id)
        app.agent.drive(nil)
        #expect(app.agent.drivingTabID == nil)

        for tool in ["go_forward", "switch_tab", "close_tab", "remember_site_tip", "answer_dialog"] {
            #expect(StepsView.symbol(for: tool) != "wrench.and.screwdriver", "\(tool) should have a dedicated symbol")
        }
    }

    @Test func backgroundTaskTitlesRespectLiveActivityPrivacyToggle() {
        #expect(AgentStore.backgroundTaskTitle(chatTitle: "Secret Launch Plan", showTitles: false) == "Aux")
        #expect(AgentStore.backgroundTaskTitle(chatTitle: "Secret Launch Plan", showTitles: true) == "Secret Launch Plan")
        #expect(AgentStore.backgroundTaskTitle(chatTitle: "   ", showTitles: true) == "Working on it")

        #expect(BrowseRun.backgroundTaskTitle(query: "Medical symptoms", showTitles: false) == "Researching")
        #expect(BrowseRun.backgroundTaskTitle(query: "Medical symptoms", showTitles: true) == "Medical symptoms")
        #expect(BrowseRun.backgroundTaskTitle(query: "", showTitles: true) == "Researching")
    }
}
