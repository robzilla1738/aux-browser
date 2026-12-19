import Foundation
import Testing
import UIKit
@testable import Aux

@MainActor
struct ChatDraftSyncTests {
    @Test func typingSavesEachChangeAndItsEchoChangesNothing() {
        var sync = DraftSync()
        var draft = ""
        for typed in ["S", "Se", "Send 4", "Send 40", "Send 404"] {
            if let saved = sync.fieldChanged(typed) { draft = saved }
            // The draft coming back is the field's own change: the field is left alone, caret and all.
            #expect(sync.draftChanged(draft) == nil)
        }
        #expect(draft == "Send 404")
    }

    @Test func twoKeysBeforeTheDraftComesBackStillChangeNothing() {
        var sync = DraftSync()
        #expect(sync.fieldChanged("4") == "4")
        #expect(sync.fieldChanged("40") == "40")
        #expect(sync.draftChanged("40") == nil)
    }

    @Test func changesFromOutsideTheFieldGoIntoIt() {
        var sync = DraftSync()
        // A saved draft comes back when the chat opens.
        #expect(sync.draftChanged("Half a thought") == "Half a thought")
        #expect(sync.fieldChanged("Half a thought") == nil)
        #expect(sync.fieldChanged("Half a thought, finished") == "Half a thought, finished")
        // Sending clears it.
        #expect(sync.draftChanged("") == "")
        #expect(sync.fieldChanged("") == nil)
        #expect(sync.fieldChanged("N") == "N")
    }

    @Test func placedTextNeedsNothingEitherWay() {
        var sync = DraftSync()
        _ = sync.fieldChanged("/rev")
        sync.placed("/review ")
        #expect(sync.fieldChanged("/review ") == nil)
        #expect(sync.draftChanged("/review ") == nil)
    }

    @Test func showingTheSameChatAgainKeepsWhatIsBeingTyped() {
        let defaults = UserDefaults.standard
        let prior = defaults.dictionary(forKey: "chat.drafts")
        defer { defaults.set(prior, forKey: "chat.drafts") }
        let app = AppModel()
        app.agent.newChat(target: .phone)
        app.agent.draft = "Send 3083 "
        // Keys land in the field faster than the draft follows it; the chat is shown again meanwhile.
        app.agent.noteTyped("Send 3083 Send 6922")
        app.agent.newChat(target: .phone)
        #expect(app.agent.currentDraft == "Send 3083 Send 6922")
        #expect(app.agent.draft == "Send 3083 Send 6922")
        app.agent.draft = ""
    }

    /// The Mac's copy of a chat arriving shows the same chat again; the keys typed before, during and after it all stay.
    @Test func theMacsCopyOfAChatArrivingNeverTakesBackWhatIsBeingTyped() async throws {
        let defaults = UserDefaults.standard
        let prior = defaults.dictionary(forKey: "chat.drafts")
        defer { defaults.set(prior, forKey: "chat.drafts") }
        let app = AppModel()
        app.remote.loadDemo("sample")
        let session = try #require(app.remote.session("s5"))
        await app.agent.openRemote(session)
        app.agent.draft = ""
        app.agent.noteTyped("Send 40497865 2")
        let arriving = Task { await app.agent.openRemote(session) }
        app.agent.noteTyped("Send 40497865 20")
        await arriving.value
        #expect(app.agent.currentDraft == "Send 40497865 20")
        app.agent.noteTyped("Send 40497865 20 then")
        #expect(app.agent.currentDraft == "Send 40497865 20 then")
        // The composer's save catches up with the field, and the chat shown once more still has every key.
        app.agent.draft = "Send 40497865 20 then"
        await app.agent.openRemote(session)
        #expect(app.agent.draft == "Send 40497865 20 then")
        #expect(app.agent.currentDraft == "Send 40497865 20 then")
        app.agent.draft = ""
    }

    @Test func theFieldsLateSaveNeverTakesBackANewerKey() {
        let defaults = UserDefaults.standard
        let prior = defaults.dictionary(forKey: "chat.drafts")
        defer { defaults.set(prior, forKey: "chat.drafts") }
        let app = AppModel()
        app.agent.newChat(target: .phone)
        app.agent.noteTyped("over 135")
        // The field's save of the key before arrives after the newer key.
        app.agent.fieldSaved("over 13")
        #expect(app.agent.currentDraft == "over 135")
        #expect(app.agent.draft == "over 135")
        app.agent.newChat(target: .phone)
        #expect(app.agent.currentDraft == "over 135")
        app.agent.draft = ""
    }

    @Test func settingTheDraftOnPurposeTakesItBackFromTheField() {
        let defaults = UserDefaults.standard
        let prior = defaults.dictionary(forKey: "chat.drafts")
        defer { defaults.set(prior, forKey: "chat.drafts") }
        let app = AppModel()
        app.agent.newChat(target: .phone)
        app.agent.noteTyped("Send 4331")
        app.agent.draft = "Send 4331"
        #expect(app.agent.currentDraft == "Send 4331")
        // Sent: the draft clears, and the field with it.
        app.agent.draft = ""
        #expect(app.agent.currentDraft == "")
        app.agent.newChat(target: .phone)
        #expect(app.agent.draft == "")
    }

    @Test func aDraftReachesDiskWhenTheAppLeavesTheScreen() {
        let defaults = UserDefaults.standard
        let prior = defaults.dictionary(forKey: "chat.drafts")
        defer { defaults.set(prior, forKey: "chat.drafts") }
        let app = AppModel()
        app.agent.newChat(target: .phone)
        app.agent.draft = "Typed just before leaving"
        NotificationCenter.default.post(name: UIApplication.willResignActiveNotification, object: nil)
        let saved = defaults.dictionary(forKey: "chat.drafts") as? [String: String]
        #expect(saved?.values.contains("Typed just before leaving") == true)
        app.agent.draft = ""
    }
}
