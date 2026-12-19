import AuxAI
import Foundation
import Testing
@testable import Aux

@Test func olderSettingsKeepTheirValuesAndGainCustomizationDefaults() throws {
    let data = Data(#"{"onboarded":true,"blockAds":false,"version":2}"#.utf8)
    let settings = try JSONDecoder().decode(AppSettings.self, from: data)
    #expect(settings.onboarded)
    #expect(!settings.blockAds)
    #expect(settings.skills.isEmpty)
    #expect(settings.chatCustomization == ChatCustomization())
}

@Test func customizationAndSkillsRoundTrip() throws {
    var settings = AppSettings()
    settings.skills = [AgentSkill(name: "Research", summary: "Compare sources", instructions: "Cite primary sources.")]
    settings.chatCustomization = ChatCustomization(instructions: "Keep answers short.")
    let decoded = try JSONDecoder().decode(AppSettings.self, from: JSONEncoder().encode(settings))
    #expect(decoded == settings)
}

@Test func olderWelcomeSettingsKeepOnlyTheirInstructions() throws {
    let saved = Data(#"{"greeting":"Hi","subtitle":"","instructions":" Be brief ","starters":[{"id":"6B1D2A5E-6E7A-4D3B-9C55-4A9F8E1C2B3D","text":"Plan"}]}"#.utf8)
    let customization = try JSONDecoder().decode(ChatCustomization.self, from: saved)
    #expect(customization.cleaned == ChatCustomization(instructions: "Be brief"))
}

@Test func skillValidationRejectsBlanksAndDuplicateNames() {
    let existing = AgentSkill(name: "Research", instructions: "Check sources.")
    #expect(AgentSkill().validationError(in: []) != nil)
    #expect(AgentSkill(name: "Name", instructions: " \n").validationError(in: []) != nil)
    #expect(AgentSkill(name: " research ", instructions: "Compare.").validationError(in: [existing]) != nil)
    #expect(existing.validationError(in: [existing]) == nil)
    #expect(AgentSkill(name: "Writing", instructions: String(repeating: "x", count: 8_001)).validationError(in: []) == nil)
    #expect(AgentSkill(name: "Writing", instructions: String(repeating: "x", count: AgentSkill.instructionsLimit + 1)).validationError(in: []) != nil)
    #expect(AgentSkill(name: " Writing ", instructions: " Be direct. ").trimmed.name == "Writing")
}

@Test func onlyEnabledSkillsReachTheAgent() {
    let enabled = AgentSkill(name: "Research", summary: "Check evidence", instructions: "Cite primary sources.")
    let disabled = AgentSkill(name: "Secret test marker", instructions: "Do not include me.", isEnabled: false)
    let customization = ChatCustomization(instructions: "Be concise.")
    let context = customization.agentInstructions(skills: [enabled, disabled])
    #expect(context.contains("Be concise."))
    #expect(context.contains("Research"))
    #expect(context.contains("Cite primary sources."))
    #expect(!context.contains(disabled.name))
    #expect(!context.contains(disabled.instructions))
    #expect(context.contains("take precedence over the general guidance"))
    #expect(!context.contains("do not override"))
}

@Test func macRequestsCarryTheSameSkillsWithoutChangingUncustomizedRequests() {
    let customization = ChatCustomization(instructions: "Be concise.")
    let skill = AgentSkill(name: "Research", instructions: "Check sources.")
    let request = customization.macRequest("Compare options", skills: [skill])
    #expect(request.contains(customization.agentInstructions(skills: [skill])))
    #expect(request.hasPrefix("Compare options\n\n"))
    #expect(ChatCustomization().macRequest("Hello", skills: []) == "Hello")
}

@MainActor @Test func aSavedChatNeverKeepsWhatWasTypedIntoAPrivateField() throws {
    let typed = AIToolCall(id: "t1", name: "type_text", arguments: #"{"element":4,"text":"hunter2"}"#)
    let search = AIToolCall(id: "t2", name: "type_text", arguments: #"{"element":2,"text":"usb cable"}"#)
    let turns: [AITurn] = [.user("Sign in"), .assistant("", calls: [typed, search]), .tool(callID: "t1", name: "type_text", content: "ok"),
                           .tool(callID: "t2", name: "type_text", content: "ok"), .assistant("Done.")]
    let saved = try #require(AgentStore.persistedLocalTurns(turns, masking: ["t1"]))
    guard case .assistant(_, let calls, _) = saved[1] else { Issue.record("shape"); return }
    #expect(!calls[0].arguments.contains("hunter2"))
    #expect(calls[0].input["text"]?.string == "•••")
    #expect(calls[1].arguments.contains("usb cable"))
}

@Test func replyInstructionsReconcileThreeWayWithoutSilentOverwrite() {
    // Already identical.
    #expect(ChatCustomizationSync.reconcile(local: "Be brief.", mac: "Be brief.\n", lastSynced: nil) == .inSync("Be brief."))

    // First sync: only Mac has instructions -> adopt Mac's.
    #expect(ChatCustomizationSync.reconcile(local: "", mac: "Use bullet points.", lastSynced: nil) == .takeMac("Use bullet points."))

    // First sync: only iPhone has instructions -> stage push to Mac.
    #expect(ChatCustomizationSync.reconcile(local: "Lead with answers.", mac: "", lastSynced: nil) == .pushLocal("Lead with answers."))

    // First sync: both have different non-empty instructions -> explicit conflict (never silently overwrite either).
    #expect(ChatCustomizationSync.reconcile(local: "Phone style", mac: "Mac style", lastSynced: nil) == .conflict(local: "Phone style", mac: "Mac style"))

    // Subsequent sync: only Mac changed since lastSynced -> adopt Mac's update.
    #expect(ChatCustomizationSync.reconcile(local: "v1", mac: "v2 on Mac", lastSynced: "v1") == .takeMac("v2 on Mac"))

    // Subsequent sync: only iPhone changed while offline -> push local update.
    #expect(ChatCustomizationSync.reconcile(local: "v2 on Phone", mac: "v1", lastSynced: "v1") == .pushLocal("v2 on Phone"))

    // Subsequent sync: both changed independently -> conflict + non-destructive combine helper.
    #expect(ChatCustomizationSync.reconcile(local: "Phone v2", mac: "Mac v2", lastSynced: "v1") == .conflict(local: "Phone v2", mac: "Mac v2"))
    #expect(ChatCustomizationSync.combined(mac: "Mac v2", local: "Phone v2") == "Mac v2\n\nPhone v2")
    #expect(ChatCustomizationSync.combined(mac: "Same", local: "Same") == "Same")
}

@Test func lastSyncedMacInstructionsRoundTripAndTolerateLegacySettings() throws {
    var settings = AppSettings()
    settings.lastSyncedMacInstructions["u1/h1"] = "Be concise."
    let decoded = try JSONDecoder().decode(AppSettings.self, from: JSONEncoder().encode(settings))
    #expect(decoded.lastSyncedMacInstructions == ["u1/h1": "Be concise."])

    let legacy = Data(#"{"onboarded":true,"version":2}"#.utf8)
    let fromLegacy = try JSONDecoder().decode(AppSettings.self, from: legacy)
    #expect(fromLegacy.lastSyncedMacInstructions.isEmpty)
}
