import SwiftUI

/// Keyboard shortcuts for iPad with a hardware keyboard. They also fill the iPadOS menu bar
/// and the overlay you get by holding ⌘.
struct AuxCommands: Commands {
    let model: AppModel

    var body: some Commands {
        CommandGroup(replacing: .newItem) {
            Button("New Chat") { model.newChat() }
                .keyboardShortcut("n")
                .disabled(!model.commandsEnabled)
            Button("New Tab") { model.beginSearch(isPrivate: model.showsPrivateLook) }
                .keyboardShortcut("t")
                .disabled(!model.commandsEnabled)
            Button("New Private Tab") { model.beginPrivateTab() }
                .keyboardShortcut("n", modifiers: [.command, .shift])
                .disabled(!model.commandsEnabled)
            Button("Reopen Closed Tab") { model.reopenClosedTab() }
                .keyboardShortcut("t", modifiers: [.command, .shift])
                .disabled(!model.commandsEnabled || !model.canReopenClosedTab)
            Button("Open Location…") { model.editAddress() }
                .keyboardShortcut("l")
                .disabled(!model.commandsEnabled)
            // ⌘W closes what's in front: a chat, otherwise the tab (never a hidden tab under Reader/Settings/Search).
            Button(model.chatIsInFront ? "Close Chat" : "Close Tab") {
                if model.chatIsInFront {
                    model.closeChat()
                } else if model.tabIsInFront, let id = model.presentedTabID {
                    model.close(id)
                }
            }
            .keyboardShortcut("w")
            .disabled(!model.chatIsInFront && !model.tabIsInFront)
        }

        CommandGroup(replacing: .sidebar) {
            Button("Toggle Sidebar") { model.workspaceRequest = WorkspaceRequest(kind: .toggleSidebar) }
                .keyboardShortcut("s", modifiers: [.command, .control])
                .disabled(!model.workspaceIsInFront)
        }

        CommandMenu("Tabs") {
            Button("Show All Tabs") { model.go(to: .browse) }
                .keyboardShortcut("\\", modifiers: [.command, .shift])
                .disabled(!model.tabIsInFront)
            Button("Next Tab") { model.stepTab(by: 1) }
                .keyboardShortcut("]", modifiers: [.command, .shift])
                .disabled(!model.tabIsInFront)
            Button("Previous Tab") { model.stepTab(by: -1) }
                .keyboardShortcut("[", modifiers: [.command, .shift])
                .disabled(!model.tabIsInFront)
            Divider()
            Button("Back") { model.activePageSession?.goBack() }
                .keyboardShortcut("[")
                .disabled(model.activePageSession?.canGoBack != true)
            Button("Forward") { model.activePageSession?.goForward() }
                .keyboardShortcut("]")
                .disabled(model.activePageSession?.canGoForward != true)
            Button("Reload Page") { model.activePageSession?.reload() }
                .keyboardShortcut("r")
                .disabled(model.activePageSession == nil)
            Button("Find on Page") { model.activePageSession?.findOnPage() }
                .keyboardShortcut("f")
                .disabled(model.activePageSession == nil)
            Button("Show Reader") { if model.tabIsInFront, let id = model.presentedTabID { model.sheet = .reader(tabID: id) } }
                .keyboardShortcut("r", modifiers: [.command, .shift])
                .disabled(model.activePageSession?.canShowReader != true)
            Button("Bookmark Page") {
                if let session = model.activePageSession, let url = session.url { model.toggleBookmark(url: url, title: session.title) }
            }
            .keyboardShortcut("d")
            .disabled(model.activePageSession == nil)
            Button("Print…") { model.activePageSession?.printPage() }
                .keyboardShortcut("p")
                .disabled(model.activePageSession == nil)
            Divider()
            Button("Larger Text") { model.stepPresentedZoom(by: 1) }
                .keyboardShortcut("+")
                .disabled(model.activePageSession == nil)
            Button("Smaller Text") { model.stepPresentedZoom(by: -1) }
                .keyboardShortcut("-")
                .disabled(model.activePageSession == nil)
            Button("Actual Size") { model.stepPresentedZoom(by: 0) }
                .keyboardShortcut("0")
                .disabled(model.activePageSession == nil)
        }

        CommandMenu("Spaces") {
            Button("Next Space") { model.stepSpace(by: 1) }
                .keyboardShortcut(.rightArrow, modifiers: [.command, .control])
                .disabled(!model.commandsEnabled)
            Button("Previous Space") { model.stepSpace(by: -1) }
                .keyboardShortcut(.leftArrow, modifiers: [.command, .control])
                .disabled(!model.commandsEnabled)
            Divider()
            ForEach(Array(model.menuSpaces.prefix(9).enumerated()), id: \.element.id) { index, space in
                Button(space.name) { model.switchSpace(to: space.id) }
                    .keyboardShortcut(KeyEquivalent(Character("\(index + 1)")), modifiers: .control)
                    .disabled(!model.commandsEnabled)
            }
        }

        CommandMenu("Agent") {
            Button("Ask Aux") { model.askAgent() }
                .keyboardShortcut("j")
                .disabled(!model.commandsEnabled)
            Button("Search Chats") { model.workspaceRequest = WorkspaceRequest(kind: .searchChats) }
                .keyboardShortcut("k")
                .disabled(!model.workspaceIsInFront)
            // Escape leaves a chat too, while the chat is in front: under a sheet, a page or search the key is theirs.
            Button("Leave Chat") { model.backFromChat() }
                .keyboardShortcut(.escape, modifiers: [])
                .disabled(!model.chatIsInFront)
            Button("Summarize Page") { if model.tabIsInFront, let id = model.presentedTabID { model.sheet = .summary(tabID: id) } }
                .keyboardShortcut("s", modifiers: [.command, .shift])
                .disabled(!model.tabIsInFront || model.presentedTab?.url == nil)
            Button("Browse for Me…") { model.beginSearch(isPrivate: model.showsPrivateLook) }
                .keyboardShortcut("b", modifiers: [.command, .shift])
                .disabled(!model.commandsEnabled)
        }
    }
}

extension AppModel {
    /// Global keyboard shortcuts stay quiet while Onboarding is on screen.
    var commandsEnabled: Bool { hasCompletedOnboarding }

    /// Whether a web tab is actively in front, with no sheet (Reader, Settings, etc.) or Search overlay covering it.
    var tabIsInFront: Bool {
        hasCompletedOnboarding && presentedTabID != nil && sheet == nil && search == nil
    }

    var presentedSession: TabSession? {
        guard let tab = presentedTab, tab.url != nil else { return nil }
        return session(for: tab)
    }

    var activePageSession: TabSession? {
        tabIsInFront ? presentedSession : nil
    }

    /// Edits the current page's live address, or starts a new search keeping the current browsing mode.
    func editAddress() {
        if let tab = presentedTab, let url = sessions[tab.id]?.url ?? tab.url {
            beginSearch(.editing(tabID: tab.id), text: url.absoluteString)
        } else {
            beginSearch(isPrivate: showsPrivateLook)
        }
    }

    func stepPresentedZoom(by offset: Int) {
        guard let session = activePageSession else { return }
        stepPageZoom(by: offset, for: session.displayHost)
    }

    func savePDF(of session: TabSession) {
        Task {
            guard let url = await session.exportPDF() else {
                Haptics.error()
                return showToast("exclamationmark.triangle", "Couldn’t make a PDF of this page")
            }
            previewFile = url
        }
    }

    /// Opens the agent, with the page you're on attached.
    func askAgent() {
        Haptics.summon()
        Task {
            let page = await presentedSession?.pageContext()
            agent.newChat(page: page)
            showChat(chatID: nil, prompt: nil)
        }
    }
}
