import AuxCore
import AuxRemote
import SwiftUI

/// The app once it's set up: a header, the screen, a composer that suits the screen, and the dock.
/// The Mac's coding chats come first; the browser is one tap over. Chats open full screen, with Back.
/// A wide window keeps the sidebar beside all of that, so the list of chats stays next to the open one.
struct Workspace: View {
    var zoom: Namespace.ID

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.layoutDirection) private var layoutDirection
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var phoneDraft = ""
    @State private var macDraft = ""
    @State private var query = ""
    @FocusState private var editing: Bool
    @State private var drawerOpen = false
    @State private var drawerMounted = false
    @State private var panning = false
    @State private var drawerFraction: CGFloat = 0
    /// The ⌘K the sidebar is answering, kept until that sidebar leaves: it may not be on screen yet when the key is pressed.
    @State private var chatSearch: UUID?
    @State private var arrival: PinArrival?
    @State private var flyingID: UUID?
    /// Measured global Y tops for the bottom composer bar and dock so the dock's switch label clears the composer.
    @State private var composerTopY: CGFloat?
    @State private var dockTopY: CGFloat?
    /// The keyboard is up, for the composer or a field on the screen.
    @State private var keyboardUp = false
    /// Code's inbox: its search, selection, open swipe and the sheets its rows open.
    @State private var inbox = InboxState()
    /// The open chat's Changes beside it, in three columns on a wide iPad.
    @State private var showsInspector = false
    @State private var inspectorPane = ChatInspector.Pane.changes
    /// Two of the Mac's chats side by side, each live with its own reply field.
    @State private var showsWorktreeCockpit = false

    var body: some View {
        @Bindable var model = model
        let screen = model.settings.screen
        let chatPlace = model.settings.chatsOn
        GeometryReader { geometry in
            let width = geometry.size.width
            let preferred = SidebarPlacement(window: width, isPad: Device.isPad, shown: model.settings.sidebarShown)
            // An open inspector takes the sidebar's room when the chat would otherwise sit under it; closing it brings
            // the sidebar back.
            let inspecting = showsInspector && model.chatRoute != nil && model.agent.remoteSession != nil
            let placement = inspecting && Self.inspectorCrowds(window: width, sidebar: preferred) ? .column(shown: false) : preferred
            let sidebarWidth = placement.width(in: width)
            let sidebarInset = placement.inset(in: width)
            let detailWidth = width - sidebarInset
            let windowControls = Device.isPad ? geometry.containerCornerInsets.topLeading : .zero
            let wide = Device.isPad && detailWidth >= 720 && !typeSize.isAccessibilitySize
            let regularBarWidth = Device.isPad ? Layout.bar : 520
            let safe = geometry.safeAreaInsets
            let statusRow = StatusRow(geometry, isPad: Device.isPad)
            // How far above the safe area a 44 pt button starts when it's lined up with the clock in a status row.
            let headerLift = statusRow.map { $0.height - $0.midline + 22 } ?? 0
            // Under a row with no room, the header makes way for the clock iOS moves to its side while a sheet is up.
            let clockRoom = OpenSheets.shared.roomBehind
            // The drawer's list starts level with that header, unless the camera is in its corner.
            let drawerLift = statusRow?.leading == StatusRow.margin ? headerLift : 0
            // A wide iPad keeps the open chat beside Code's list rather than over it.
            let macInbox = isInbox(screen, chatPlace: chatPlace)
            let split = Self.showsChatColumn(detailWidth: detailWidth, isPad: Device.isPad, largeType: typeSize.isAccessibilitySize)
                && macInbox
            let listWidth = split ? Self.listColumnWidth(detailWidth: detailWidth) : detailWidth
            let inboxGutter = macInbox && placement == .drawer ? Layout.inboxGutter(in: listWidth) : nil
            let showsDock = !inbox.selecting && !inbox.searching && placement != .column(shown: true)
            ZStack(alignment: .leading) {
                // The chat column sits beside the list's stack, not in it, so it keeps a navigation bar of its own.
                HStack(spacing: 0) {
                    NavigationStack {
                        content(for: screen, chatPlace: chatPlace, topInset: macInbox ? 8 : 10, inboxGutter: inboxGutter)
                            .environment(\.hasWideWorkspace, wide && !split)
                            .safeAreaBar(edge: .top, spacing: 0) {
                                if statusRow == nil {
                                    header(placement, screen: screen, chatPlace: chatPlace,
                                           titleShift: (clockRoom.trailing - clockRoom.leading) / 2)
                                        .padding(.horizontal, 16)
                                        .padding(clockRoom)
                                        .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: clockRoom)
                                        .padding(.leading, max(0, windowControls.width - sidebarInset))
                                        // The inbox's two-line title needs up to 52 pt. Share the original
                                        // 16 pt below a 44 pt button between the header and the list.
                                        .frame(minHeight: macInbox ? 52 : nil, alignment: .top)
                                        .padding(.top, 2)
                                        .padding(.bottom, macInbox ? 0 : 6)
                                        .opacity(1 - drawerFraction)
                                }
                            }
                            .safeAreaBar(edge: .bottom, spacing: 0) {
                                bottom(for: screen, chatPlace: chatPlace, reservesDock: showsDock, sidebarSearches: placement == .column(shown: true))
                                    .frame(maxWidth: sizeClass == .regular ? regularBarWidth : .infinity)
                                    .padding(.horizontal, 20)
                                    .padding(.bottom, editing ? 8 : 2)
                                    .opacity(1 - drawerFraction)
                            }
                            .containerBackground(.clear, for: .navigation)
                            .toolbarVisibility(.hidden, for: .navigationBar)
                            .navigationDestination(item: split ? .constant(nil) : $model.chatRoute) { route in
                                AgentConversation(initialChatID: route.chatID, initialPrompt: route.prompt)
                                    .environment(\.keyboardIsUp, keyboardUp)
                                    .toolbarVisibility(.visible, for: .navigationBar)
                                    // A new route (a routine's prompt over an open chat) is a new screen, so its prompt is sent.
                                    .id(route.id)
                            }
                    }
                    .frame(width: split ? listWidth : nil)
                    if split {
                        Rectangle().fill(palette.hairline).frame(width: 0.5).ignoresSafeArea()
                        chatColumn
                    }
                }
                // In a status row the header is over the stack: one drawn above the stack's safe area gets no touches.
                .overlay(alignment: .top) {
                    ZStack {
                        if let statusRow, model.chatRoute == nil {
                            header(placement, screen: screen, chatPlace: chatPlace, titleShift: statusRow.titleShift)
                                .padding(.leading, statusRow.leading)
                                .padding(.trailing, statusRow.trailing)
                                .frame(height: 44)
                                .offset(y: -headerLift)
                                .opacity(1 - drawerFraction)
                                .transition(.opacity)
                        }
                    }
                    .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: model.chatRoute == nil)
                    // An opening chat's own buttons are in the same place while this fades out.
                    .allowsHitTesting(model.chatRoute == nil)
                }
                // One dock under every screen, chats included: it stays where it is while a chat slides in or out over
                // the list, a size smaller under a chat, and steps aside while the keyboard is up.
                .overlay(alignment: .bottom) {
                    // Its own animations stay on it, so they never carry to the screens under it.
                    let hasComposer = showsComposer(for: screen, chatPlace: chatPlace) && !editing && !keyboardUp
                    let labelClearance = Self.labelClearance(
                        chatOpen: model.chatRoute != nil && !split,
                        showsComposer: hasComposer,
                        composerTopY: composerTopY,
                        dockTopY: dockTopY
                    )
                    ZStack {
                        if showsDock, !editing, !keyboardUp {
                            WorkspaceDock(
                                compact: model.chatRoute != nil && !split,
                                arriving: arrival.flatMap { $0.id == flyingID ? $0.pin.id : nil },
                                labelClearance: labelClearance
                            )
                                .onGeometryChange(for: CGFloat.self, of: { $0.frame(in: .global).minY }) { dockTopY = $0 }
                                .frame(maxWidth: Device.isPad ? .infinity : 520)
                                .padding(.horizontal, 20)
                                .padding(.bottom, model.chatRoute == nil || split ? 2 : 0)
                                .opacity(1 - drawerFraction)
                                .transition(.opacity)
                        }
                    }
                    // Beside a chat it stays under the list, clear of the chat's own composer. Alone it's centered, like
                    // the composer over it, on a window wider than the dock's own limit.
                    .frame(width: split ? listWidth : nil)
                    .frame(maxWidth: .infinity, alignment: split ? .leading : .center)
                    .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: showsDock)
                    .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: model.chatRoute == nil)
                    .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: keyboardUp)
                }
                .overlayPreferenceValue(GlyphLocations.self) { locations in
                    GeometryReader { proxy in
                        if let arrival {
                            if let start = locations[.card(arrival.pin.id)], let end = locations[.dock(arrival.pin.id)], !reduceMotion {
                                PinFlight(pin: arrival.pin, start: proxy[start], end: proxy[end]) {
                                    if self.arrival?.id == arrival.id { flyingID = arrival.id }
                                } finish: {
                                    finishArrival(arrival.id)
                                }
                                .id(arrival.id)
                            } else {
                                Color.clear.task(id: arrival.id) {
                                    let overflowed = locations[.dock(arrival.pin.id)] == nil && model.isPinned(arrival.pin)
                                    finishArrival(arrival.id)
                                    if overflowed {
                                        model.showToast("pin.fill", "Pinned to Sidebar")
                                    }
                                }
                            }
                        }
                    }
                    .allowsHitTesting(false)
                }
                .blur(radius: reduceTransparency ? 0 : 14 * drawerFraction)
                .accessibilityHidden(drawerOpen)
                .allowsHitTesting(!drawerOpen && !panning)
                // Beside the sidebar's column the screen is whole and in use: narrower, never veiled.
                .padding(.leading, sidebarInset)

                if placement == .column(shown: true) {
                    // Choosing a chat or a screen here leaves the column where it is.
                    Sidebar(listWidth: sidebarWidth, topInset: safe.top + windowControls.height, bottomInset: safe.bottom, search: chatSearch, isColumn: true) {}
                        .frame(width: sidebarWidth)
                        .background(palette.ink.opacity(palette.isDark ? 0.025 : 0.02).ignoresSafeArea())
                        .overlay(alignment: .trailing) {
                            Rectangle().fill(palette.hairline).frame(width: 0.5).allowsHitTesting(false)
                        }
                        .ignoresSafeArea()
                        .motionTransition(.move(edge: .leading))
                } else if placement == .drawer, drawerMounted {
                    // The screen stays in sight behind the sidebar, softly blurred (above) under a light veil of the Space's
                    // color, deeper where the list is (solid when Reduce Transparency is on).
                    Button { settleDrawer(false) } label: {
                        Group {
                            if reduceTransparency {
                                palette.background.opacity(0.94 * drawerFraction)
                            } else {
                                LinearGradient(colors: [palette.background.opacity(0.62), palette.background.opacity(0.3)],
                                               startPoint: .leading, endPoint: .trailing)
                                    .opacity(drawerFraction)
                            }
                        }
                        .contentShape(.rect)
                        .ignoresSafeArea()
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Close sidebar")
                    .allowsHitTesting(drawerOpen)
                    .accessibilityHidden(!drawerOpen)

                    // The list keeps the drawer's width; the footer reaches the screen's edge like the header's buttons.
                    let rtlSign: CGFloat = layoutDirection == .rightToLeft ? -1 : 1
                    Sidebar(listWidth: sidebarWidth, topInset: safe.top + windowControls.height - drawerLift, bottomInset: safe.bottom, search: chatSearch, isVisible: drawerOpen) {
                        settleDrawer(false)
                    }
                        .frame(width: width)
                        .ignoresSafeArea()
                        .offset(x: reduceMotion ? 0 : rtlSign * (drawerFraction - 1) * width)
                        .opacity(reduceMotion ? drawerFraction : 1)
                        .accessibilityHidden(!drawerOpen)
                        .allowsHitTesting(drawerOpen && !panning)
                        .accessibilityAction(.escape) { settleDrawer(false) }
                }
            }
            // A tall status row holds the header, or an open chat's own bar: both are above the safe area, and get no
            // touches unless this reaches them.
            .contentShape(Rectangle().inset(by: !Device.isPad && safe.top >= StatusRow.minimumHeight ? -safe.top : 0))
            .preference(key: ScreenInset.self, value: sidebarInset)
            .onGeometryChange(for: EdgeInsets.self) { [isPad = Device.isPad] geometry in
                StatusRow.sideClockRoom(geometry, isPad: isPad)
            } action: { OpenSheets.shared.clockRoom = $0 }
            .gesture(DrawerPan(
                open: drawerOpen,
                enabled: (model.chatRoute == nil || drawerOpen) && placement == .drawer,
                isRTL: layoutDirection == .rightToLeft,
                edgeWidth: inboxGutter ?? DrawerPan.edgeInset,
                changed: { translation in
                    if editing { editing = false }
                    drawerMounted = true
                    panning = true
                    let signed = layoutDirection == .rightToLeft ? -translation : translation
                    drawerFraction = min(1, max(0, (drawerOpen ? 1 : 0) + signed / width))
                },
                finished: { velocity, cancelled in
                    let signedVelocity = layoutDirection == .rightToLeft ? -velocity : velocity
                    let projected = drawerFraction + signedVelocity * 0.16 / width
                    settleDrawer(cancelled ? drawerOpen : projected > 0.5, velocity: signedVelocity / width)
                }
            ))
            #if DEBUG
            .task { if UserDefaults.standard.bool(forKey: "AuxSidebar"), placement == .drawer { settleDrawer(true) } }
            #endif
            // A window resized across the line (Stage Manager, Split View, a turn of the iPad) swaps the drawer for the
            // column or back with nothing of the drawer left over: not open, not half dragged, no blur on the screen.
            .onChange(of: placement.isColumn) { _, _ in
                drawerOpen = false
                drawerMounted = false
                panning = false
                drawerFraction = 0
                chatSearch = nil
            }
            .onChange(of: model.workspaceRequest) { _, request in
                switch request?.kind {
                case .toggleSidebar:
                    toggleSidebar(placement)
                case .searchChats:
                    chatSearch = request?.id
                    switch placement {
                    case .drawer: if !drawerOpen { settleDrawer(true) }
                    case .column(let shown): if !shown { showColumn(true) }
                    }
                case .back:
                    if drawerOpen { settleDrawer(false) } else { model.chatRoute = nil }
                case nil:
                    break
                }
            }
        }
        .environment(inbox)
        .environment(\.openWorktreeCockpit, OpenWorktreeCockpitAction { showsWorktreeCockpit = true })
        .inboxSheets(inbox, model: model, palette: palette)
        .fullScreenCover(isPresented: $showsWorktreeCockpit) {
            WorktreeCockpitView()
                .environment(model)
                .environment(\.palette, palette)
        }
        #if DEBUG
        .task(id: model.remote.isDemo) {
            if model.remote.isDemo, UserDefaults.standard.bool(forKey: "AuxWorktreeCockpitDemo") {
                try? await Task.sleep(for: .milliseconds(400))
                if !Task.isCancelled { showsWorktreeCockpit = true }
            }
        }
        #endif
        .onChange(of: screen) { _, _ in
            query = ""
            editing = false
            inbox.endSearch()
            inbox.endSelecting()
        }
        .onChange(of: chatPlace) { _, _ in
            inbox.endSearch()
            inbox.endSelecting()
        }
        .onChange(of: model.chatRoute) { old, route in
            if route != nil, drawerOpen { settleDrawer(false) }
            if old != nil, route == nil { model.chatDidDismiss() }
        }
    }

    // MARK: Screens

    @ViewBuilder
    private func content(for screen: Screen, chatPlace: AgentTarget, topInset: CGFloat, inboxGutter: CGFloat?) -> some View {
        let insets = EdgeInsets(top: topInset, leading: 0, bottom: 18, trailing: 0)
        switch screen {
        case .code:
            if chatPlace == .phone {
                PhoneChats(insets: insets).transition(.opacity)
            } else {
                MacHome(projectID: nil, insets: insets, gutter: inboxGutter ?? 22).transition(.opacity)
            }
        case .project(let id):
            MacHome(projectID: id, insets: insets, gutter: inboxGutter ?? 22).id(id)
        case .browse:
            BrowseHome(zoom: zoom)
        case .more:
            Catalog(query: query, insets: insets) { pin in pinFromCatalog(pin) }
        }
    }

    // MARK: Header

    @ViewBuilder
    private func header(_ placement: SidebarPlacement, screen: Screen, chatPlace: AgentTarget, titleShift: CGFloat = 0) -> some View {
        if inbox.selecting, isInbox(screen, chatPlace: chatPlace) {
            InboxSelectHeader(titleShift: titleShift)
        } else {
            HStack(spacing: 10) {
                SidebarButton(attention: !model.remote.needsYouAcrossMacs.isEmpty, placement: placement) { toggleSidebar(placement) }
                headerItems(screen: screen, chatPlace: chatPlace, titleShift: titleShift)
            }
        }
    }

    @ViewBuilder
    private func headerItems(screen: Screen, chatPlace: AgentTarget, titleShift: CGFloat) -> some View {
        switch screen {
        case .browse:
            BrowseHeader()
        case .code, .project:
            // Which chats show in the middle, as a menu that also holds the Mac and account; the filter on the right.
            let projectID: String? = if case .project(let id) = screen { id } else { nil }
            let showsCockpit = Device.isPad && model.remote.reachesMacs && !(projectID == nil && chatPlace == .phone)
            ShiftedCenter(shift: titleShift) {
                InboxTitleMenu(projectID: projectID)
                    .simultaneousGesture(TapGesture().onEnded { editing = false })
            }
            if projectID == nil, chatPlace == .phone {
                HeaderButton(symbol: "slider.horizontal.3", label: "Chat settings") { model.sheet = .settings }
            } else if model.remote.reachesMacs {
                if showsCockpit {
                    HeaderButton(symbol: "rectangle.split.2x1", label: "Worktree Cockpit") { showsWorktreeCockpit = true }
                }
                InboxFilterMenu(projectID: projectID)
            } else {
                Color.clear.frame(width: 44, height: 44)
            }
        case .more:
            Spacer()
            HeaderButton(symbol: "gearshape", label: "Settings") { model.sheet = .settings }
        }
    }

    /// Code listing a Mac's chats: the inbox, with its search, selection and filter.
    private func isInbox(_ screen: Screen, chatPlace: AgentTarget) -> Bool {
        switch screen {
        case .code: chatPlace == .mac && model.remote.reachesMacs
        case .project: model.remote.reachesMacs
        case .browse, .more: false
        }
    }

    // MARK: Chat column

    /// The narrowest the list and the chat beside it get: each about a phone's width.
    static let minimumListWidth: CGFloat = 340
    static let minimumChatWidth: CGFloat = 400

    /// Three columns need room for the list and a readable chat beside the sidebar.
    static func showsChatColumn(detailWidth: CGFloat, isPad: Bool, largeType: Bool) -> Bool {
        isPad && !largeType && detailWidth >= minimumListWidth + minimumChatWidth
    }

    static func listColumnWidth(detailWidth: CGFloat) -> CGFloat {
        min(440, max(minimumListWidth, detailWidth * 0.4))
    }

    /// The inspector's narrowest column, as `.inspectorColumnWidth` sets it.
    static let minimumInspectorWidth: CGFloat = 320

    /// With the sidebar's column shown, the list leaves too little room for a readable chat and the inspector beside it.
    static func inspectorCrowds(window: CGFloat, sidebar: SidebarPlacement) -> Bool {
        guard sidebar == .column(shown: true) else { return false }
        let detail = window - sidebar.width(in: window)
        return detail - listColumnWidth(detailWidth: detail) < minimumChatWidth + minimumInspectorWidth
    }

    /// The open chat beside the list, or a word on what goes there; its Changes open in an inspector beside it.
    private var chatColumn: some View {
        NavigationStack {
            Group {
                if let route = model.chatRoute {
                    // Outside the workspace's navigation it keeps no room for the dock, as in a sheet.
                    AgentConversation(initialChatID: route.chatID, initialPrompt: route.prompt, inSheet: true)
                        .environment(\.keyboardIsUp, keyboardUp)
                        .id(route.id)
                } else {
                    VStack(spacing: 8) {
                        Image(systemName: "bubble.left.and.text.bubble.right")
                            .font(.system(size: 30, weight: .light))
                            .foregroundStyle(palette.inkTertiary)
                            .accessibilityHidden(true)
                        Text("No Chat Open")
                            .font(AuxFont.headline)
                            .foregroundStyle(palette.ink)
                        Text("Choose a chat, or start one from the list.")
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.inkSecondary)
                    }
                    .multilineTextAlignment(.center)
                    .padding(24)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .containerBackground(.clear, for: .navigation)
            .environment(\.chatInspector, ChatInspector(shown: showsInspector ? inspectorPane : nil) { pane in
                withAnimation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion)) {
                    showsInspector = !(showsInspector && inspectorPane == pane)
                    inspectorPane = pane
                }
            })
        }
        // Outside the chat's stack, Changes keeps its own bar: a column beside the chat, or a sheet when the column is narrow.
        .inspector(isPresented: Binding(get: { showsInspector && model.agent.remoteSession != nil }, set: { showsInspector = $0 })) {
            if let session = model.agent.remoteSession {
                Group {
                    switch inspectorPane {
                    case .changes: RemoteChangesSheet(session: session)
                    case .terminal: RemoteTerminalSheet(session: session)
                    }
                }
                .id("\(session.id).\(inspectorPane)")
                .inspectorColumnWidth(min: Self.minimumInspectorWidth, ideal: 380, max: 520)
            }
        }
        #if DEBUG
        // `-AuxInspector changes` (or terminal) opens that pane beside the chat.
        .task {
            if let pane = UserDefaults.standard.string(forKey: "AuxInspector").flatMap(ChatInspector.Pane.init(rawValue:)) {
                inspectorPane = pane
                showsInspector = true
            }
        }
        #endif
        .frame(maxWidth: .infinity)
    }

    // MARK: Composer and dock

    /// Minimum distance from the dock's top to a visible composer's top (`52 pt` capsule + `10 pt` spacing).
    static let minimumComposerClearance: CGFloat = 62

    /// How far above the dock's top edge the floating composer reaches so the dock's transient switch label clears it.
    static func labelClearance(
        chatOpen: Bool,
        showsComposer: Bool,
        composerTopY: CGFloat?,
        dockTopY: CGFloat?
    ) -> CGFloat {
        guard !chatOpen, showsComposer else { return 0 }
        if let composerTopY, let dockTopY {
            let distance = dockTopY - composerTopY
            if distance > 0 { return distance }
        }
        return minimumComposerClearance
    }

    /// While typing, the dock steps aside and the composer rides the keyboard. Another field with the keyboard, like
    /// the sign-in email or a search in a sheet the composer opened, has it to itself, so the composer steps aside too.
    /// It only hides rather than leaving: what it presents, like the model picker, stays up while its search types.
    private func bottom(for screen: Screen, chatPlace: AgentTarget, reservesDock: Bool, sidebarSearches: Bool) -> some View {
        let away = !editing && keyboardUp && !inbox.searching
        return VStack(spacing: 10) {
            composer(for: screen, chatPlace: chatPlace, sidebarSearches: sidebarSearches)
                .opacity(away ? 0 : 1)
                .frame(height: away ? 0 : nil, alignment: .top)
                .allowsHitTesting(!away)
                .accessibilityHidden(away)
            // The dock itself floats over every screen (above); this keeps its room.
            if reservesDock, !editing, !keyboardUp {
                Color.clear.frame(height: Dock.height(compact: false)).allowsHitTesting(false)
            }
        }
        .onGeometryChange(for: CGFloat.self, of: { $0.frame(in: .global).minY }) { composerTopY = $0 }
        // A chat over the list has its own bar and cluster; its toasts stay under its header.
        .toastFloor(model.chatRoute == nil)
        .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: editing)
        .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: keyboardUp)
        .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: inbox.searching)
        .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: inbox.selecting)
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { keyboardUp = $0.showsKeyboard }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in keyboardUp = false }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in
            model.trimLiveSessions(to: max(6, AppModel.liveTabLimit / 2))
        }
    }

    private func showsComposer(for screen: Screen, chatPlace: AgentTarget) -> Bool {
        switch screen {
        case .browse, .more:
            return true
        case .code where chatPlace == .phone:
            return true
        case .code, .project:
            let projectID: String? = if case .project(let id) = screen { id } else { nil }
            let archivedProject = projectID.flatMap { model.remote.project($0)?.archived } == true
            return (model.remote.canPrepareChat && !archivedProject) || inbox.searching || inbox.selecting
        }
    }

    @ViewBuilder
    private func composer(for screen: Screen, chatPlace: AgentTarget, sidebarSearches: Bool) -> some View {
        switch screen {
        case .browse:
            BrowseComposer(drawerPanning: panning)
        case .more:
            TextComposer(text: $query, editing: $editing, placeholder: "Search", leadingSymbol: "magnifyingglass", isSearch: true) { _ in }
        case .code where chatPlace == .phone:
            let project = model.localProject(phoneProjectID)
            TextComposer(text: $phoneDraft, editing: $editing, placeholder: project.map { "Ask in \($0.name)" } ?? "Ask Aux on this \(Device.kind)",
                         leadingSymbol: "square.and.pencil") { text in
                model.agent.newChat(target: .phone)
                model.agent.phoneProjectID = project?.id
                model.showChat(prompt: text)
            }
        case .code, .project:
            let projectID: String? = if case .project(let id) = screen { id } else { nil }
            let archivedProject = projectID.flatMap { model.remote.project($0)?.archived } == true
            if inbox.selecting {
                InboxBulkBar()
            } else if inbox.searching {
                InboxSearchBar(scope: projectID.flatMap { model.remote.project($0)?.name } ?? (model.remote.hosts.count > 1 && inbox.allMacs ? "every Mac" : "chats"))
            } else {
                HStack(alignment: .bottom, spacing: 10) {
                    if model.remote.canPrepareChat, !archivedProject {
                        CodeComposer(draft: $macDraft, editing: $editing, projectID: projectID)
                    } else {
                        Spacer(minLength: 0)
                    }
                    // Mail keeps search beside its composer; it gives the field the room while you write. Beside the
                    // sidebar's column, the column's own search is the one.
                    if !editing, !sidebarSearches, model.remote.host != nil, model.remote.hasLoadedChats || !model.remote.sessions.isEmpty {
                        InboxSearchButton()
                            .motionTransition(.scale.combined(with: .opacity))
                    }
                }
            }
        }
    }

    /// The project on this device Code is showing, whose new chats start in it.
    @AppStorage(PhoneChats.openProjectKey) private var phoneProjectID: String?

    private func pinFromCatalog(_ pin: DockPin) {
        Haptics.tick()
        editing = false
        let pinning = !model.isPinned(pin)
        withAnimation(reduceMotion ? nil : PinArrival.layout) {
            arrival = pinning ? PinArrival(pin: pin) : nil
            flyingID = nil
            model.togglePin(pin)
        }
    }

    private func finishArrival(_ id: UUID) {
        guard arrival?.id == id else { return }
        arrival = nil
        flyingID = nil
    }

    /// The header's button and ⌃⌘S: the drawer opens or closes; the column shows or hides, and stays that way.
    private func toggleSidebar(_ placement: SidebarPlacement) {
        switch placement {
        case .drawer: settleDrawer(!drawerOpen)
        case .column(let shown):
            // Hidden only to make room for the inspector: showing it again closes the inspector.
            if !shown, model.settings.sidebarShown {
                Haptics.tap()
                withAnimation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion)) { showsInspector = false }
            } else {
                showColumn(!shown)
            }
        }
    }

    private func showColumn(_ shown: Bool) {
        Haptics.tap()
        if !shown { chatSearch = nil }
        withAnimation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion)) { model.settings.sidebarShown = shown }
    }

    private func settleDrawer(_ open: Bool, velocity: CGFloat = 0) {
        editing = false
        // The keyboard can open the drawer over a chat, and close it while its search is typing: either way the
        // field that had the keyboard is out of sight now, so it lets go.
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        drawerOpen = open
        if open { Haptics.tap() }
        let target: CGFloat = open ? 1 : 0
        let distance = target - drawerFraction
        let initial = abs(distance) > 0.01 ? velocity / distance : 0
        let animation: Animation = reduceMotion ? .easeOut(duration: 0.14) : .interpolatingSpring(duration: 0.37, bounce: 0, initialVelocity: initial)
        withAnimation(animation, completionCriteria: .removed) {
            drawerMounted = true
            drawerFraction = target
        } completion: {
            if drawerOpen == open {
                panning = false
                if !drawerOpen, drawerFraction == 0 {
                    drawerMounted = false
                    chatSearch = nil
                }
            }
        }
    }
}

private struct KeyboardIsUpKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    /// Whether the software keyboard is up over the workspace. The dock steps aside for it, and a chat gives up the
    /// room it keeps for the dock; with a hardware keyboard there is none, and both stay where they are.
    var keyboardIsUp: Bool {
        get { self[KeyboardIsUpKey.self] }
        set { self[KeyboardIsUpKey.self] = newValue }
    }
}

// MARK: - Header pieces

/// The sidebar's button: two lines and a dot, the dot in the attention color when a chat needs you. It opens the
/// drawer, or shows and hides the column on a wide window.
private struct SidebarButton: View {
    var attention: Bool
    var placement: SidebarPlacement
    var action: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button(action: action) {
            Canvas { context, _ in
                var lines = Path()
                lines.move(to: CGPoint(x: 2, y: 7)); lines.addLine(to: CGPoint(x: 8, y: 7))
                lines.move(to: CGPoint(x: 2, y: 14)); lines.addLine(to: CGPoint(x: 11, y: 14))
                context.stroke(lines, with: .color(palette.ink), style: StrokeStyle(lineWidth: 2, lineCap: .round))
                context.fill(Path(ellipseIn: CGRect(x: 10.5, y: 2.5, width: 7.5, height: 7.5)),
                             with: .color(attention ? RemoteTone.attention(palette.isDark) : palette.ink))
            }
            .frame(width: 20, height: 20)
            .frame(width: 44, height: 44)
            .glassEffect(.clear.interactive(), in: .circle)
            .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .pointerHighlight(in: .circle)
        .accessibilityLabel(placement == .drawer ? "Open sidebar" : placement == .column(shown: true) ? "Hide sidebar" : "Show sidebar")
        .accessibilityValue(attention ? "A chat needs you" : "")
    }
}

struct HeaderButton: View {
    var symbol: String
    var label: String
    var action: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button {
            Haptics.tap()
            action()
        } label: {
            Image(systemName: symbol)
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(palette.ink)
                .frame(width: 44, height: 44)
                .glassEffect(.clear.interactive(), in: .circle)
                .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .pointerHighlight(in: .circle)
        .accessibilityLabel(label)
    }
}

/// Browse's composer: a tap opens search, the mic opens it listening, and a sideways swipe changes Space. While Browse
/// shows the private tabs, what it opens is private, and there's no Space to change.
private struct BrowseComposer: View {
    var drawerPanning: Bool = false
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.layoutDirection) private var layoutDirection
    @State private var drag: CGFloat = 0
    @State private var pendingStep = 0

    var body: some View {
        let isPrivate = model.browsingPrivately
        HStack(spacing: 0) {
            Button {
                Haptics.tap()
                model.beginSearch(isPrivate: isPrivate)
            } label: {
                HStack(spacing: 0) {
                    Image(systemName: isPrivate ? "eye.slash" : "magnifyingglass")
                        .font(.system(size: 18, weight: .medium))
                        .frame(width: 46, height: 46)
                        .contentTransition(.symbolEffect(.replace))
                    Text(isPrivate ? "Private search or address" : "Search or enter address")
                        .font(AuxFont.body)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .offset(x: drag * 0.25)
                }
                .foregroundStyle(palette.inkSecondary)
                .frame(minHeight: 52)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(isPrivate ? "Private search or address" : "Search or enter address")
            .accessibilityHint(isPrivate ? "Opens a private tab" : "Swipe left or right to change Space")
            .accessibilityActions {
                if !isPrivate {
                    Button("Next Space") { model.stepSpace(by: 1) }
                    Button("Previous Space") { model.stepSpace(by: -1) }
                }
            }

            Button {
                Haptics.tap()
                model.beginSearch(listen: true, isPrivate: isPrivate)
            } label: {
                Image(systemName: "mic")
                    .font(.system(size: 18, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .frame(width: 46, height: 52)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .pointerHighlight(in: .circle)
            .accessibilityLabel("Say what to search or do")
        }
        .modifier(ComposerCapsule())
        .contextMenu {
            Button("New Tab", systemImage: "plus") { model.beginSearch() }
            Button("New Private Tab", systemImage: "eye.slash") { model.beginPrivateTab() }
            if model.canReopenClosedTab {
                Button("Reopen Closed Tab", systemImage: "arrow.uturn.backward") { model.reopenClosedTab() }
            }
        }
        .simultaneousGesture(
            DragGesture(minimumDistance: 14)
                .onChanged { value in
                    guard !drawerPanning else { return }
                    guard abs(value.translation.width) > abs(value.translation.height) * 1.25 else { return }
                    drag = value.translation.width
                    let step = TabSwipePhysics.horizontalStep(
                        translation: value.translation,
                        predicted: value.translation,
                        distanceThreshold: 50,
                        flickMinimumDistance: .infinity,
                        predictedThreshold: .infinity,
                        isRTL: layoutDirection == .rightToLeft
                    )
                    if step != pendingStep {
                        pendingStep = step
                        if step != 0 { Haptics.threshold(0.45) }
                    }
                }
                .onEnded { value in
                    let step = drawerPanning ? 0 : (pendingStep != 0 ? pendingStep : TabSwipePhysics.horizontalStep(
                        translation: value.translation,
                        predicted: value.predictedEndTranslation,
                        distanceThreshold: 50,
                        flickMinimumDistance: 18,
                        predictedThreshold: 140,
                        isRTL: layoutDirection == .rightToLeft
                    ))
                    if step != 0 {
                        if pendingStep == 0 { Haptics.threshold(0.45) }
                        model.stepSpace(by: step)
                    }
                    pendingStep = 0
                    withAnimation(Motion.respectingReduceMotion(Motion.bouncy, reduceMotion)) { drag = 0 }
                },
            isEnabled: !isPrivate && !drawerPanning
        )
        .onChange(of: drawerPanning || isPrivate) { _, disabled in
            guard disabled, drag != 0 || pendingStep != 0 else { return }
            pendingStep = 0
            withAnimation(Motion.respectingReduceMotion(Motion.bouncy, reduceMotion)) { drag = 0 }
        }
    }
}

// MARK: - Drawer gesture

/// A pan from the leading edge opens the drawer; a pan back closes it. It yields to horizontal scroll views
/// that still have room to scroll in the finger's direction, while sharing touches with vertical lists.
struct DrawerPan: UIGestureRecognizerRepresentable {
    var open: Bool
    var enabled: Bool
    var isRTL: Bool = false
    var edgeWidth: CGFloat
    var changed: (CGFloat) -> Void
    var finished: (CGFloat, Bool) -> Void

    static let edgeInset: CGFloat = 40

    static func isLeadingEdge(x: CGFloat, width: CGFloat, isRTL: Bool, edgeWidth: CGFloat = edgeInset) -> Bool {
        isRTL ? (width - x) < edgeWidth : x < edgeWidth
    }

    static func matchesDirection(velocity: CGPoint, open: Bool, isRTL: Bool) -> Bool {
        guard abs(velocity.x) > abs(velocity.y) * 1.25 else { return false }
        let inwardVelocity = isRTL ? -velocity.x : velocity.x
        return open ? inwardVelocity < 0 : inwardVelocity > 0
    }

    /// Checks whether `scrollView` still has horizontal scroll room in the direction of a pan whose velocity
    /// (`velocityInScrollViewX`) is measured in `scrollView`'s own coordinate space (handling RTL flipped transforms).
    static func scrollViewCanScrollHorizontally(_ scrollView: UIScrollView, velocityInScrollViewX: CGFloat) -> Bool {
        let insets = scrollView.adjustedContentInset
        let minX = -insets.left
        let maxX = max(minX, scrollView.contentSize.width - scrollView.bounds.width + insets.right)
        guard maxX - minX > 1 else { return false }
        if velocityInScrollViewX > 0 { return scrollView.contentOffset.x > minX + 1 }
        if velocityInScrollViewX < 0 { return scrollView.contentOffset.x < maxX - 1 }
        return false
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var open = false
        var enabled = true
        var isRTL = false
        var edgeWidth = DrawerPan.edgeInset
        private var touchDown: CGPoint?

        func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            guard enabled, let view = recognizer.view else { return false }
            let point = touch.location(in: view)
            touchDown = point
            return open || DrawerPan.isLeadingEdge(x: point.x, width: view.bounds.width, isRTL: isRTL, edgeWidth: edgeWidth)
        }

        func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            guard enabled, let pan = recognizer as? UIPanGestureRecognizer, let view = pan.view else { return false }
            let velocity = pan.velocity(in: view)
            guard DrawerPan.matchesDirection(velocity: velocity, open: open, isRTL: isRTL) else { return false }
            if !open {
                // UIKit starts tracking translation after its pan threshold. At the inside
                // edge of the margin the finger may already be over a row by then.
                guard let origin = touchDown else { return false }
                var candidate = view.hitTest(origin, with: nil)
                while let current = candidate {
                    if let scrollView = current as? UIScrollView,
                       DrawerPan.scrollViewCanScrollHorizontally(scrollView, velocityInScrollViewX: pan.velocity(in: scrollView).x) {
                        return false
                    }
                    candidate = current.superview
                }
            }
            return true
        }

        func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
            // A pan starting in the margin gets the first direction check. Vertical movement
            // immediately fails that check and scrolls the inbox normally.
            guard !open, let scroll = other.view as? UIScrollView else { return false }
            return other === scroll.panGestureRecognizer
        }

        func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            guard let scrollView = other.view as? UIScrollView, other === scrollView.panGestureRecognizer else { return false }
            let insets = scrollView.adjustedContentInset
            let scrollableWidth = scrollView.contentSize.width - scrollView.bounds.width + insets.left + insets.right
            return scrollableWidth <= 1
        }
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.delegate = context.coordinator
        pan.maximumNumberOfTouches = 1
        return pan
    }

    func updateUIGestureRecognizer(_ recognizer: UIPanGestureRecognizer, context: Context) {
        context.coordinator.open = open
        context.coordinator.enabled = enabled
        context.coordinator.isRTL = isRTL
        context.coordinator.edgeWidth = edgeWidth
    }

    func handleUIGestureRecognizerAction(_ pan: UIPanGestureRecognizer, context: Context) {
        switch pan.state {
        case .began, .changed: changed(pan.translation(in: pan.view).x)
        case .ended: finished(pan.velocity(in: pan.view).x, false)
        case .cancelled, .failed: finished(0, true)
        default: break
        }
    }
}
