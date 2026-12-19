import AuxAI
import AuxCore
import Foundation
import SwiftUI
import Testing
@testable import Aux

@MainActor
@Suite(.serialized)
struct ShellAuditTests {
    // MARK: BRW-05 / SHL-02 — Untrusted outside aux:// deep links

    @Test func outsideLinksGateListenAndQuerylessAskURL() throws {
        #expect(AppModel.action(of: try #require(URL(string: "aux://listen"))) == "Start listening with the microphone")
        #expect(AppModel.action(of: try #require(URL(string: "aux://ask?url=https://example.com/secret"))) == "Read example.com and ask about it")
        #expect(AppModel.action(of: try #require(URL(string: "aux://ask?url=javascript:alert(1)"))) == nil)
        #expect(AppModel.action(of: try #require(URL(string: "aux://ask"))) == nil)

        let model = AppModel()
        let priorConfirm = model.settings.confirmOutsideLinks
        defer { model.settings.confirmOutsideLinks = priorConfirm }
        model.settings.confirmOutsideLinks = true

        model.handle(try #require(URL(string: "aux://listen")), from: .outside)
        #expect(model.outsideLink?.action == "Start listening with the microphone")
        #expect(model.search == nil)

        model.outsideLink = nil
        model.handle(try #require(URL(string: "aux://ask?url=https://example.com/private")), from: .outside)
        #expect(model.outsideLink?.action == "Read example.com and ask about it")
        #expect(!model.chatIsOpen)
    }

    @Test func fillInOutsideAskAndSummarizeDoNotTriggerHeadlessRead() throws {
        let model = AppModel()
        let url = try #require(URL(string: "https://example.com/authenticated"))

        model.handle(try #require(URL(string: "aux://ask?q=Explain%20this&url=https://example.com/authenticated")), from: .fillIn)
        #expect(model.chatIsOpen)
        #expect(model.agent.draft == "Explain this")
        #expect(model.agent.attachedPage?.url == url)
        #expect(model.agent.attachedPage?.text.isEmpty == true)
        #expect(model.agent.pageReadState == nil)

        model.closeChat()
        model.handle(try #require(URL(string: "aux://summarize?url=https://example.com/authenticated")), from: .fillIn)
        #expect(model.agent.draft == "Summarize this page.")
        #expect(model.agent.attachedPage?.url == url)
        #expect(model.agent.attachedPage?.text.isEmpty == true)
        #expect(model.agent.pageReadState == nil)

        model.closeChat()
        model.handle(try #require(URL(string: "aux://listen")), from: .fillIn)
        #expect(model.search?.listens == false)
        model.endSearch()
    }

    // MARK: BRW-10 — SPA onURLChange sync & live Cmd+L URL

    @Test func sessionOnURLChangeSyncsTabURLAndLiveEditAddress() throws {
        let model = AppModel()
        let initial = try #require(URL(string: "https://app.example.com/home"))
        let spaRoute = try #require(URL(string: "https://app.example.com/issues/42?tab=comments"))
        let id = model.open(initial)
        defer { model.close(id) }

        let tab = try #require(model.tab(id))
        let session = model.session(for: tab)
        session.url = spaRoute
        session.onURLChange?(spaRoute)

        #expect(model.tab(id)?.url == spaRoute)

        // Transient about:blank must not overwrite a real tab URL.
        session.onURLChange?(try #require(URL(string: "about:blank")))
        #expect(model.tab(id)?.url == spaRoute)

        // Cmd+L (editAddress) reads live session.url over stale tab.url.
        let liveOnly = try #require(URL(string: "https://app.example.com/issues/99"))
        session.url = liveOnly
        model.editAddress()
        #expect(model.search?.text == liveOnly.absoluteString)
        #expect(model.search?.origin == .editing(tabID: id))
        model.endSearch()
    }

    // MARK: BRW-20 — Multiple queued .ask shares

    @Test func processSharedItemsQueuesAllAskSharesInOrder() throws {
        let model = AppModel()
        let first = SharedItem(action: .ask, text: "First snippet", prompt: "First question")
        let second = SharedItem(action: .ask, text: "Second snippet", prompt: "Second question")
        let third = SharedItem(action: .ask, text: "Third snippet", prompt: "Third question")

        model.processSharedItems([first, second, third])
        #expect(model.chatIsOpen)
        #expect(model.pendingSharedAsks.map(\.id) == [second.id, third.id])

        #expect(model.startNextSharedAsk())
        #expect(model.pendingSharedAsks.map(\.id) == [third.id])

        #expect(model.startNextSharedAsk())
        #expect(model.pendingSharedAsks.isEmpty)
        #expect(!model.startNextSharedAsk())
        model.closeChat()
    }

    // MARK: BRW-24 — Per-item History deletion

    @Test func removeHistoryDeletesSingleItem() throws {
        let model = AppModel()
        let a = try #require(URL(string: "https://one.example.test/"))
        let b = try #require(URL(string: "https://two.example.test/"))
        let tabA = model.open(a, present: false)
        let tabB = model.open(b, present: false)
        defer {
            model.close(tabA)
            model.close(tabB)
            model.clearHistory()
        }
        model.session(for: try #require(model.tab(tabA))).callbacks.didVisit(a, "One")
        model.session(for: try #require(model.tab(tabB))).callbacks.didVisit(b, "Two")

        let entryA = try #require(model.history.first { $0.url == a })
        model.removeHistory(entryA)
        #expect(!model.history.contains { $0.url == a })
        #expect(model.history.contains { $0.url == b })
    }

    // MARK: SHL-05 — AppModel.newChat() respects device target and open projects

    @Test func newChatRespectsMacProjectAndPhoneProject() {
        let model = AppModel()
        let priorChatsOn = model.settings.chatsOn
        let priorScreen = model.settings.screen
        let priorOpenProject = UserDefaults.standard.string(forKey: PhoneChats.openProjectKey)
        let localProject = LocalProject(name: "Field Notes", instructions: "Be brief.")
        model.saveLocalProject(localProject)
        defer {
            model.deleteLocalProject(localProject.id)
            model.settings.chatsOn = priorChatsOn
            model.settings.screen = priorScreen
            if let priorOpenProject {
                UserDefaults.standard.set(priorOpenProject, forKey: PhoneChats.openProjectKey)
            } else {
                UserDefaults.standard.removeObject(forKey: PhoneChats.openProjectKey)
            }
            model.closeChat()
        }

        // Viewing a Mac project targets .mac with that projectID even when chatsOn == .phone.
        model.settings.chatsOn = .phone
        model.settings.screen = .project(id: "mac-proj-1")
        model.newChat()
        #expect(model.agent.target == .mac)
        #expect(model.remote.newChat.projectID == "mac-proj-1")

        // On Code with chatsOn == .phone and an open local project, targets .phone with phoneProjectID.
        model.settings.screen = .code
        UserDefaults.standard.set(localProject.id, forKey: PhoneChats.openProjectKey)
        model.newChat()
        #expect(model.agent.target == .phone)
        #expect(model.agent.phoneProjectID == localProject.id)
    }

    // MARK: SHL-06 — Cmd+L and Cmd+T preserve Private Browsing

    @Test func editAddressPreservesPrivateBrowsing() {
        let model = AppModel()
        let priorScreen = model.settings.screen
        defer {
            model.endSearch()
            model.browsingPrivately = false
            model.settings.screen = priorScreen
        }

        model.settings.screen = .browse
        model.browsingPrivately = true
        #expect(model.showsPrivateLook)

        model.editAddress()
        #expect(model.search?.isPrivate == true)
        #expect(model.browsingPrivately == true)
    }

    // MARK: SHL-07 — Haptics shared defaults sync

    @Test func hapticsSyncUpdatesEnabledFlag() {
        let prior = Haptics.isEnabled
        defer { Haptics.syncEnabled(prior) }

        Haptics.syncEnabled(false)
        #expect(!Haptics.isEnabled)
        Haptics.syncEnabled(true)
        #expect(Haptics.isEnabled)
    }

    // MARK: SHL-08 — TextComposer preserves typed prefix with voice dictation

    @Test func voiceCompletionCombinesTypedPrefixAndHeardTranscript() {
        #expect(TextComposer<EmptyView>.combineVoiceDraft(prefix: "Draft:", heard: "hello world") == "Draft: hello world")
        #expect(TextComposer<EmptyView>.combineVoiceDraft(prefix: "  ", heard: "only speech") == "only speech")
        #expect(TextComposer<EmptyView>.combineVoiceDraft(prefix: "keep me", heard: "  ") == "keep me")
    }

    // MARK: SHL-09 — Deleting an open on-device chat resets & closes it

    @Test func deleteChatClosesAndResetsCurrentlyOpenPhoneChat() {
        let model = AppModel()
        let chat = LocalChat(id: "local-del-\(UUID().uuidString)", title: "Temporary", updatedAt: .now, messages: [
            ChatMessage(role: .user, text: "Hello"),
        ])
        model.upsertChat(chat)
        model.agent.openLocal(chat)
        model.showChat(chatID: chat.id)
        #expect(model.chatIsOpen)
        #expect(model.agent.chatID == chat.id)

        model.deleteChat(chat.id)
        #expect(!model.localChats.contains { $0.id == chat.id })
        #expect(model.agent.chatID == nil)
        #expect(!model.chatIsOpen)
    }

    // MARK: SHL-10 — Dock.maxPins cap & overflow selection lens fallback

    @Test func dockMaxPinsRespectsIPhoneCapAndOverflowSelectionFallsBackToCode() {
        // iPhone Pro Max long side (956 pt) is capped at 520 pt bar width -> 7 pins, never 16-18.
        let iPhoneMax = Dock.maxPins(forLongSide: 956, isPad: false)
        #expect(iPhoneMax >= 5 && iPhoneMax <= 7)
        #expect(Dock.maxPins(forLongSide: 1376, isPad: true) > iPhoneMax)

        // When the active pinned project overflows the visible dock items, lens highlights Code instead of disappearing.
        let overflowPin = DockPin.project(id: "p-overflow", name: "Overflow", host: "h1")
        let visible: [DockItem] = [.screen(.code), .screen(.browse), .screen(.more)]
        #expect(Dock.selectedIndex(for: .pin(overflowPin), in: visible) == 0)
        #expect(Dock.selectedIndex(for: .screen(.browse), in: visible) == 1)
    }

    // MARK: SHL-13 — ModelPickerView ignores thinking for checkmark & preserves Effort

    @Test func modelPickerSelectionIgnoresThinkingAndPreservesEffort() {
        let existing = AIModelChoice(provider: .anthropic, modelID: "claude-sonnet-4-5", thinking: .high)
        #expect(ModelPickerView.matchesChoice(existing, provider: .anthropic, modelID: "claude-sonnet-4-5"))
        #expect(!ModelPickerView.matchesChoice(existing, provider: .openAI, modelID: "claude-sonnet-4-5"))

        let switched = ModelPickerView.makeChoice(provider: .openAI, modelID: "gpt-5", role: .main, existing: existing)
        #expect(switched.thinking == .high)

        let onDevice = ModelPickerView.makeChoice(provider: .onDevice, modelID: AIModelChoice.onDevice.modelID, role: .main, existing: existing)
        #expect(onDevice.thinking == nil)

        let step = ModelPickerView.makeChoice(provider: .anthropic, modelID: "claude-haiku-4-5", role: .step, existing: existing)
        #expect(step.thinking == nil)
    }

    // MARK: SHL-17 & RUN-07 — Glyph & toggle controlTint WCAG contrast

    @Test func themeGlyphsAndControlTintsHoldContrastAcrossAllPresets() {
        for preset in ThemePreset.all {
            for dark in [false, true] {
                let palette = AuxPalette(theme: preset.theme, systemIsDark: dark)
                // SHL-17: filled accent tile glyphs hold WCAG >= 3:1 UI contrast.
                #expect(palette.accent.contrast(with: palette.accent.contrastingGlyph) >= 3.0, "\(preset.name) glyph dark=\(dark)")
                // RUN-07: toggle ON track holds >= 3.5:1 against white switch thumb and >= 3.0:1 against card.
                #expect(palette.controlTint.contrast(with: .white) >= 3.5, "\(preset.name) toggle thumb dark=\(dark)")
                let card = SpaceTheme.surface(.card, of: palette.base, isDark: dark)
                #expect(palette.controlTint.contrast(with: card) >= 3.0, "\(preset.name) toggle card dark=\(dark)")
            }
        }
    }

    // MARK: SHL-18 — Keyboard shortcuts disabled on Onboarding and behind modals/search

    @Test func keyboardShortcutsRespectOnboardingAndModalOverlays() throws {
        let model = AppModel()
        let priorOnboarded = model.hasCompletedOnboarding
        let id = model.open(try #require(URL(string: "https://example.com/")))
        defer {
            model.sheet = nil
            model.endSearch()
            model.close(id)
            model.hasCompletedOnboarding = priorOnboarded
        }

        model.hasCompletedOnboarding = false
        #expect(!model.commandsEnabled)
        #expect(!model.tabIsInFront)
        #expect(model.activePageSession == nil)

        model.hasCompletedOnboarding = true
        #expect(model.commandsEnabled)
        #expect(model.tabIsInFront)
        #expect(model.activePageSession != nil)

        model.sheet = .reader(tabID: id)
        #expect(!model.tabIsInFront)
        #expect(model.activePageSession == nil)

        model.sheet = nil
        model.beginSearch()
        #expect(!model.tabIsInFront)
        #expect(model.activePageSession == nil)
    }

    // MARK: SHL-19 — Deferred sheet handoff on browser dismissal & deep link cleanup

    @Test func openRoutineAndExtensionsQueueSheetUntilBrowserDismisses() throws {
        let model = AppModel()
        let id = model.open(try #require(URL(string: "https://example.com/")))
        defer {
            model.sheet = nil
            model.endSearch()
            model.close(id)
        }

        let routineID = UUID()
        model.openRoutine(routineID)
        #expect(model.presentedTabID == nil)
        #expect(model.sheet == nil)
        #expect(model.pendingSheetAfterBrowser == .routines(focus: routineID))

        model.browserDidDismiss()
        #expect(model.sheet == .routines(focus: routineID))
        #expect(model.pendingSheetAfterBrowser == nil)

        // Same for aux://extensions while a tab is open.
        model.sheet = nil
        model.show(id)
        model.handle(try #require(URL(string: "aux://extensions")))
        #expect(model.presentedTabID == nil)
        #expect(model.sheet == nil)
        #expect(model.pendingSheetAfterBrowser == .extensions)
        model.browserDidDismiss()
        #expect(model.sheet == .extensions)
    }

    @Test func spaceAndOpenDeepLinksClearSearchAndNavigateCleanly() throws {
        let model = AppModel()
        let priorScreen = model.settings.screen
        let targetSpace = try #require(model.spaces.last)
        defer {
            model.endSearch()
            model.settings.screen = priorScreen
        }

        model.settings.screen = .code
        model.browsingPrivately = true
        model.beginSearch(text: "stale")
        model.handle(try #require(URL(string: "aux://space?id=\(targetSpace.id)")))
        #expect(model.settings.screen == .browse)
        #expect(!model.browsingPrivately)
        #expect(model.search == nil)
        #expect(model.activeSpace.id == targetSpace.id)

        model.beginSearch(text: "stale again")
        model.handle(try #require(URL(string: "aux://open?url=https://example.com/clean")))
        #expect(model.search == nil)
        if let tab = model.presentedTab { model.close(tab.id) }
    }

    // MARK: SHL-20 — stepTab updates lastActive

    @Test func stepTabUpdatesLastActiveTimestamp() throws {
        let model = AppModel()
        let a = model.open(try #require(URL(string: "https://a.example.test/")), present: false)
        let b = model.open(try #require(URL(string: "https://b.example.test/")), present: false)
        defer {
            model.close(a)
            model.close(b)
        }
        model.show(a)
        let before = try #require(model.tab(b)?.lastActive)
        model.stepTab(by: 1)
        #expect(model.presentedTabID == b)
        let after = try #require(model.tab(b)?.lastActive)
        #expect(after >= before)
    }

    // MARK: SHL-22 — SiteSettingsSheet reload rules

    @Test func siteSettingsReloadOnlyWhenPageRenderingOptionsChange() {
        let base = SiteSettings()
        var toggledApps = base
        toggledApps.openInApps = false
        #expect(!SiteSettingsSheet.requiresReload(from: base, to: toggledApps))

        var toggledDark = base
        toggledDark.darkPage = true
        #expect(!SiteSettingsSheet.requiresReload(from: base, to: toggledDark))

        var toggledZoom = base
        toggledZoom.pageZoom = 1.25
        #expect(!SiteSettingsSheet.requiresReload(from: base, to: toggledZoom))

        var toggledAds = base
        toggledAds.blockAds = false
        #expect(SiteSettingsSheet.requiresReload(from: base, to: toggledAds))

        var toggledDesktop = base
        toggledDesktop.desktopSite = true
        #expect(SiteSettingsSheet.requiresReload(from: base, to: toggledDesktop))
    }

    // MARK: SHL-24 — StateStore retry, Mac activeSpaceID preservation, Lossy AppSettings

    @Test func localStatePreservesMacActiveSpaceID() throws {
        var state = LocalState.initial
        let macSpace = LinkSpace(id: "mac-space-42", name: "Mac Work", icon: "💻", order: 0)
        state.macSnapshot = LinkSnapshot(revision: 1, spaces: [macSpace], pins: [], tabs: [], agent: .default, chats: [])
        state.activeSpaceID = macSpace.id

        let data = try JSONEncoder().encode(state)
        let decoded = try JSONDecoder().decode(LocalState.self, from: data)
        #expect(decoded.activeSpaceID == macSpace.id)
    }

    @Test func appSettingsLossyDecodingToleratesUnknownSkillsAndNotificationKinds() throws {
        var settings = AppSettings()
        settings.haptics = false
        settings.searchEngine = .duckDuckGo
        settings.skills = [AgentSkill(name: "Brief", summary: "Short", instructions: "Keep answers concise.")]
        let encoded = try JSONEncoder().encode(settings)
        var json = try #require(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        json["macNotificationKinds"] = ["approval", "future_unknown_kind"]
        json["localNotificationKinds"] = ["results", "future_unknown_local"]
        json["chatCustomization"] = "corrupt-type"
        var skills = try #require(json["skills"] as? [[String: Any]])
        skills.append(["corrupt": 123])
        json["skills"] = skills

        let decoded = try JSONDecoder().decode(AppSettings.self, from: JSONSerialization.data(withJSONObject: json))
        #expect(!decoded.haptics)
        #expect(decoded.searchEngine == .duckDuckGo)
        #expect(decoded.skills.map(\.name) == ["Brief"])
        #expect(decoded.macNotificationKinds == [.approval])
        #expect(decoded.localNotificationKinds == [.results])
        #expect(decoded.chatCustomization == ChatCustomization())
    }

    @Test func stateStoreRetriesLockedReadOnUnlockAndReenablesWrites() throws {
        let name = "aux-state-locked-\(UUID().uuidString).json"
        let url = URL.applicationSupportDirectory.appending(path: name)
        defer {
            try? FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: url.path(percentEncoded: false))
            try? FileManager.default.removeItem(at: url)
        }

        var saved = LocalState.initial
        saved.bookmarks = [Bookmark(url: try #require(URL(string: "https://saved.example.test/")), title: "Saved")]
        let writer = StateStore(filename: name)
        writer.flush(saved)

        // Simulate an unreadable locked file on cold background launch.
        try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: url.path(percentEncoded: false))
        let reader = StateStore(filename: name)
        let first = reader.load()
        #expect(first.bookmarks.isEmpty)
        #expect(!reader.mayWrite)
        #expect(reader.needsReload)

        // Once unlocked, retryLoadIfNeeded recovers the saved state and re-enables writes.
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: url.path(percentEncoded: false))
        let recovered = try #require(reader.retryLoadIfNeeded())
        #expect(recovered.bookmarks.map(\.title) == ["Saved"])
        #expect(reader.mayWrite)
        #expect(!reader.needsReload)
    }

    // MARK: SHL-26 — SkillsView searches instructions

    @Test func skillsFilterMatchesInstructionsSubtitle() {
        let skills = [
            AgentSkill(name: "Release", summary: "", instructions: "Always check changelog and tag notes."),
            AgentSkill(name: "Notes", summary: "Quick bullets", instructions: "Summarize into three bullets."),
        ]
        #expect(SkillsView.filter(skills, query: "changelog").map(\.name) == ["Release"])
        #expect(SkillsView.filter(skills, query: "bullets").map(\.name) == ["Notes"])
        #expect(SkillsView.filter(skills, query: "").count == 2)
    }

    // MARK: SHL-15 — SystemAppearanceObserver defers delivery and cleans up registrations

    @Test func systemAppearanceObserverDefersDeliveryDeduplicatesAndCleansUp() async throws {
        var delivered: [Bool] = []
        let view = SystemAppearanceObserver.ObserverView()
        view.onChange = { delivered.append($0) }

        // Direct reporting must never fire synchronously during a SwiftUI update pass.
        view.scheduleReport(true)
        view.scheduleReport(true)
        #expect(delivered.isEmpty)
        await Task.yield()
        #expect(delivered == [true])

        // Repeated identical reports are suppressed; a changed value delivers asynchronously.
        view.scheduleReport(true)
        await Task.yield()
        #expect(delivered == [true])

        view.scheduleReport(false)
        #expect(delivered == [true])
        await Task.yield()
        #expect(delivered == [true, false])

        // Attaching to the active window registers with its scene; removing or dismantling unregisters.
        if let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first,
           let host = scene.windows.first {
            delivered.removeAll()
            host.addSubview(view)
            #expect(view.isObservingScene)
            #expect(delivered.isEmpty)
            await Task.yield()
            #expect(delivered.count == 1)

            view.removeFromSuperview()
            #expect(!view.isObservingScene)

            host.addSubview(view)
            #expect(view.isObservingScene)
            SystemAppearanceObserver.dismantleUIView(view, coordinator: ())
            #expect(!view.isObservingScene)
            view.removeFromSuperview()
        } else {
            view.tearDown()
            #expect(!view.isObservingScene)
        }
    }

    // MARK: RUN-09 — Dock switch label clearance and horizontal clamping

    @Test func dockSwitchLabelClearsComposerAndClampsHorizontally() {
        // Standard single-line composer (52 pt) + 10 pt spacing = 62 pt clearance above the dock.
        let standardClearance = Workspace.labelClearance(chatOpen: false, showsComposer: true, composerTopY: 722, dockTopY: 784)
        #expect(standardClearance == 62)
        #expect(Dock.labelBottomY(clearance: standardClearance) == -(62 + Dock.labelGap))

        // Tall AX5 or multi-line composer clears its full height above the dock.
        let ax5Clearance = Workspace.labelClearance(chatOpen: false, showsComposer: true, composerTopY: 668, dockTopY: 784)
        #expect(ax5Clearance == 116)
        #expect(Dock.labelBottomY(clearance: ax5Clearance) == -(116 + Dock.labelGap))

        // Unmeasured or transiently stale geometry falls back to minimumComposerClearance when a composer is shown.
        #expect(Workspace.labelClearance(chatOpen: false, showsComposer: true, composerTopY: nil, dockTopY: 784) == Workspace.minimumComposerClearance)
        #expect(Workspace.labelClearance(chatOpen: false, showsComposer: true, composerTopY: 784, dockTopY: 784) == Workspace.minimumComposerClearance)

        // Resets to 0 when the composer hides or inside an open chat.
        #expect(Workspace.labelClearance(chatOpen: false, showsComposer: false, composerTopY: 722, dockTopY: 784) == 0)
        #expect(Workspace.labelClearance(chatOpen: true, showsComposer: true, composerTopY: 722, dockTopY: 784) == 0)
        #expect(Dock.labelBottomY(clearance: 0) == -Dock.labelGap)

        // Edge slots clamp within [0, containerWidth] so right-edge "More" or wide AX5 titles never clip.
        #expect(Dock.clampedLabelCenterX(target: 330, pillWidth: 96, containerWidth: 353) == 305)
        #expect(Dock.clampedLabelCenterX(target: 20, pillWidth: 96, containerWidth: 353) == 48)
        #expect(Dock.clampedLabelCenterX(target: 176.5, pillWidth: 64, containerWidth: 353) == 176.5)
        #expect(Dock.clampedLabelCenterX(target: 330, pillWidth: 420, containerWidth: 353) == 176.5)
    }

    // MARK: SHL-29 — Info.plist ATS has no invalid CIDR NSExceptionDomains

    @Test func atsExceptionDomainsContainNoCIDRBlocks() throws {
        let ats = try #require(Bundle.main.object(forInfoDictionaryKey: "NSAppTransportSecurity") as? [String: Any])
        #expect(ats["NSAllowsLocalNetworking"] as? Bool == true)
        let domains = ats["NSExceptionDomains"] as? [String: Any] ?? [:]
        #expect(!domains.keys.contains { $0.contains("/") })
        #expect(domains["preview.localhost"] != nil)
        #expect(domains["ts.net"] != nil)
    }
}
