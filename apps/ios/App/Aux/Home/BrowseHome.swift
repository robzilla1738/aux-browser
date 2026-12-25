import AuxCore
import AuxRemote
import SwiftUI

/// A Space's tabs: its pins, then its tabs as a deck of cards or a grid, or the private tabs in the private look; the
/// header's private button changes which. The header and the bar below belong to the workspace.
struct BrowseHome: View {
    var zoom: Namespace.ID

    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        VStack(spacing: 0) {
            // A phone on its side has no room for pins and cards; pins still show in search. Private browsing belongs to no
            // Space, so it shows none.
            if !model.pins.isEmpty, !model.browsingPrivately, verticalSizeClass != .compact {
                PinStrip()
                    .padding(.top, 8)
                    .motionTransition(.opacity.combined(with: .move(edge: .top)))
            }

            ZStack {
                if model.deckTabs.isEmpty {
                    Group {
                        if model.browsingPrivately { EmptyPrivate() } else { EmptySpace() }
                    }
                    .motionTransition(.opacity.combined(with: .scale(scale: 0.96)))
                } else if sizeClass == .regular || model.settings.tabLayout == .grid {
                    TabGrid(zoom: zoom)
                        .motionTransition(.opacity.combined(with: .scale(scale: 1.04)))
                        .simultaneousGesture(layoutPinch(to: .deck), isEnabled: sizeClass != .regular)
                } else {
                    TabDeck(zoom: zoom, initialTabID: model.tabOverviewFocusID)
                        .motionTransition(.opacity.combined(with: .scale(scale: 0.96)))
                        .simultaneousGesture(layoutPinch(to: .grid))
                }
            }
            .frame(maxHeight: .infinity)
            .id(model.browsingPrivately ? "private" : model.activeSpace.id)
            .motionTransition(.opacity.combined(with: .scale(scale: 0.98)))
        }
        // The deck, grid and pins all scroll under the workspace's header: give them the soft glass edge the other
        // screens use, not the system's hard band and rule.
        .scrollEdgeEffectStyle(.soft, for: .all)
        .animation(Motion.glide, value: model.activeSpace.id)
        .animation(Motion.glide, value: model.browsingPrivately)
        .animation(Motion.snappy, value: model.deckTabs.map(\.id))
        .task(id: scenePhase == .active ? model.remote.spaceOwner : nil) {
            if scenePhase == .active { await model.remote.refreshMacTabs() }
        }
        .animation(Motion.glide, value: model.settings.tabLayout)
    }

    /// Pinch in on the deck to see every tab; pinch out on the grid to go back to the deck.
    private func layoutPinch(to layout: TabLayout) -> some Gesture {
        MagnifyGesture(minimumScaleDelta: 0.04)
            .onEnded { value in
                let pinchedIn = value.magnification < 0.85
                let pinchedOut = value.magnification > 1.18
                guard (layout == .grid && pinchedIn) || (layout == .deck && pinchedOut) else { return }
                Haptics.threshold(0.6)
                model.settings.tabLayout = layout
            }
    }
}

/// The Browse header: the Spaces to switch between, private browsing, the layout toggle and the Space menu.
struct BrowseHeader: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.horizontalSizeClass) private var sizeClass

    // Shown with any tab: the layout is a lasting setting, so hiding it for a single tab left the grid with no way
    // back to cards.
    private var showsLayoutToggle: Bool { sizeClass == .compact && !model.deckTabs.isEmpty }

    var body: some View {
        HStack(spacing: 10) {
            if model.browsingPrivately {
                PrivateTitle()
            } else {
                SpaceSwitcher()
            }
            Spacer(minLength: 0)
            PrivateToggle()
            if showsLayoutToggle {
                let isGrid = model.settings.tabLayout == .grid
                HeaderButton(symbol: isGrid ? "rectangle.stack" : "square.grid.2x2", label: isGrid ? "Show tabs as cards" : "Show all tabs") {
                    model.settings.tabLayout = isGrid ? .deck : .grid
                }
                .contentTransition(.symbolEffect(.replace))
                .motionTransition(.scale(scale: 0.6).combined(with: .opacity))
            }
        }
    }
}

/// The Space you're in, by name: its menu switches Spaces, edits this one or starts another. A sideways swipe
/// on the search bar steps through them too.
private struct SpaceSwitcher: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        let active = model.activeSpace
        Menu {
            let spaces = model.spaces
            let macs = model.remote.hosts.filter(\.remoteControlEnabled)
            if !model.isPaired, macs.count > 1 {
                Menu("Switch Mac", systemImage: "macbook") {
                    Picker("Mac", selection: Binding(get: { model.remote.host?.id ?? "" }, set: { model.remote.selectedHostID = $0 })) {
                        ForEach(macs) { mac in
                            Text(mac.name).tag(mac.id)
                        }
                    }
                }
            }
            if !model.isPaired, !model.remote.macSpaces.isEmpty {
                Section(model.macName) {
                    choices(spaces.filter { model.isMacSpace($0.id) }, active: active.id)
                }
                Section("On This \(Device.kind)") {
                    choices(spaces.filter { !model.isMacSpace($0.id) }, active: active.id)
                }
            } else {
                choices(spaces, active: active.id)
            }
            Section {
                Button("Private Browsing", systemImage: "eye.slash") {
                    withAnimation(Motion.glide) { model.browsingPrivately = true }
                }
            }
            Section {
                Button("Edit Space", systemImage: "paintpalette") { model.sheet = .spaceEditor(spaceID: active.id) }
                if !model.isPaired {
                    Button("New Space", systemImage: "plus") { model.sheet = .newSpace }
                }
                if !model.deckTabs.isEmpty {
                    Button("Close All Tabs", systemImage: "xmark", role: .destructive) { model.closeAllTabs() }
                }
            }
        } label: {
            HStack(spacing: 8) {
                SpaceIcon(space: active, palette: palette, size: 18)
                Text(active.name)
                    .font(AuxFont.headline)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(palette.inkTertiary)
            }
            .padding(.leading, 12)
            .padding(.trailing, 14)
            .frame(height: 44)
            .glassEffect(.clear.interactive(), in: .capsule)
            .contentTransition(.opacity)
        }
        .simultaneousGesture(TapGesture().onEnded { Haptics.tap() })
        .accessibilityLabel("Space: \(active.name)")
        .accessibilityHint("Switch Space, or edit this one")
    }

    private func choices(_ spaces: [LinkSpace], active: String) -> some View {
        ForEach(spaces) { space in
            Button {
                model.switchSpace(to: space.id)
            } label: {
                if active == space.id {
                    Label(space.name, systemImage: "checkmark")
                } else if let icon = space.icon, let symbol = RemoteSpaceGlyph.symbolName(for: icon) {
                    Label(space.name, systemImage: symbol)
                } else {
                    Text(space.name)
                }
            }
        }
    }
}

/// In place of the Space while browsing privately: private browsing is one session, whatever the Space.
private struct PrivateTitle: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        Menu {
            Button("Show \(model.activeSpace.name)", systemImage: "square.on.square") {
                withAnimation(Motion.glide) { model.browsingPrivately = false }
            }
            if !model.privateTabs.isEmpty {
                Button("Close All Private Tabs", systemImage: "xmark", role: .destructive) { model.closeAllTabs() }
            }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "eye.slash")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(palette.accentColor)
                Text("Private")
                    .font(AuxFont.headline)
                    .foregroundStyle(palette.ink)
                Image(systemName: "chevron.down")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(palette.inkTertiary)
            }
            .padding(.leading, 14)
            .padding(.trailing, 14)
            .frame(height: 44)
            .glassEffect(.clear.interactive(), in: .capsule)
        }
        .simultaneousGesture(TapGesture().onEnded { Haptics.tap() })
        .accessibilityLabel("Private browsing")
        .accessibilityHint("Go back to your Space's tabs, or close every private tab")
    }
}

/// Shows the private tabs, or back to the Space's: filled with ink while browsing privately.
private struct PrivateToggle: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        let on = model.browsingPrivately
        Button {
            Haptics.tick()
            withAnimation(Motion.glide) { model.browsingPrivately.toggle() }
        } label: {
            Image(systemName: "eye.slash")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(on ? (palette.isDark ? Brand.night : Brand.paper) : palette.ink)
                .frame(width: 44, height: 44)
                .background { if on { Circle().fill(palette.ink) } }
                .glassEffect(.clear.interactive(), in: .circle)
                .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .pointerHighlight(in: .circle)
        .accessibilityLabel("Private Browsing")
        .accessibilityValue(on ? "On" : "Off")
        .accessibilityAddTraits(.isToggle)
    }
}

private struct PinStrip: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .caption) private var tileWidth: CGFloat = 64

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 12) {
                ForEach(model.pins) { pin in
                    Button {
                        model.open(pin.url)
                    } label: {
                        VStack(spacing: 6) {
                            FaviconView(url: pin.url, size: 30, cornerRadius: 8)
                                .frame(width: tileWidth, height: 54)
                                .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 18, style: .continuous))
                            Text(pin.title)
                                .font(AuxFont.label)
                                .foregroundStyle(palette.inkSecondary)
                                .lineLimit(typeSize.isAccessibilitySize ? 2 : 1, reservesSpace: typeSize.isAccessibilitySize)
                                .frame(width: tileWidth)
                        }
                        .contentShape(.rect)
                    }
                    .buttonStyle(.pressable)
                    .accessibilityLabel(pin.title)
                    .contextMenu {
                        Button("Open", systemImage: "arrow.up.right.square") { model.open(pin.url) }
                        if model.canOpenOnMac {
                            Button("Open on Mac", systemImage: "macbook") { model.sendToMac(pin.url) }
                        }
                        Button("Copy Link", systemImage: "link") { UIPasteboard.general.url = pin.url }
                        if !model.isRemoteSyncedPin(pin) {
                            Button("Unpin", systemImage: "pin.slash", role: .destructive) { model.unpin(pin) }
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
        }
        .scrollClipDisabled()
    }
}

/// The open tabs as a stack of overlapping cards you flick through, swipe up to close,
/// and tap to zoom into.
private struct TabDeck: View {
    var zoom: Namespace.ID
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.layoutDirection) private var layoutDirection
    let initialTabID: UUID?
    @State private var position = ScrollPosition(idType: UUID.self)
    @State private var settledTabID: UUID?

    @State private var placedInitialCard = false

    var body: some View {
        // Cards turn a little as they pass, unless Reduce Motion is on.
        let tilt = reduceMotion ? 0.0 : (layoutDirection == .rightToLeft ? 8.0 : -8.0)
        let tabs = model.deckTabs
        GeometryReader { geometry in
            let width = min(geometry.size.width * 0.74, 360)
            let height = min(geometry.size.height - 64, width * 1.92)
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: -width * 0.1) {
                    ForEach(Array(tabs.enumerated()), id: \.element.id) { index, tab in
                        TabCard(tab: tab, size: CGSize(width: width, height: height), zoom: zoom, index: index, total: tabs.count)
                            .zIndex(Double(index))
                            .scrollTransition(.interactive, axis: .horizontal) { content, phase in
                                content
                                    .scaleEffect(phase.isIdentity ? 1 : 0.9)
                                    .rotation3DEffect(.degrees(phase.value * tilt), axis: (x: 0, y: 1, z: 0), perspective: 0.6)
                                    .brightness(phase.isIdentity ? 0 : -0.06)
                            }
                            .id(tab.id)
                    }
                }
                .scrollTargetLayout()
                .frame(height: geometry.size.height)
            }
            .contentMargins(.horizontal, (geometry.size.width - width) / 2, for: .scrollContent)
            .scrollTargetBehavior(.viewAligned(limitBehavior: .alwaysByFew, anchor: .center))
            .scrollPosition($position, anchor: .center)
            // The lazy stack cannot resolve its last card until the first layout establishes
            // the scrollable width. Place it once, then leave subsequent swipes alone.
            .onScrollGeometryChange(for: Bool.self) { scroll in
                scroll.containerSize.width > 0 && scroll.contentSize.width > scroll.containerSize.width
            } action: { _, ready in
                guard ready, !placedInitialCard, let id = initialTabID else { return }
                placedInitialCard = true
                settledTabID = id
                position.scrollTo(id: id, anchor: .center)
            }
            .onChange(of: position.viewID(type: UUID.self), initial: true) { _, current in
                if settledTabID == nil, let current { settledTabID = current }
            }
            .onScrollPhaseChange { _, newPhase in
                guard newPhase == .idle, position.isPositionedByUser,
                      let current = position.viewID(type: UUID.self) else { return }
                if let previous = settledTabID, previous != current {
                    Haptics.tick()
                }
                settledTabID = current
            }
            .onChange(of: model.presentedTabID) {
                if let id = model.tabOverviewFocusID {
                    settledTabID = id
                    position.scrollTo(id: id, anchor: .center)
                }
            }
            // Turning or folding the phone resizes the cards but keeps the old offset, which leaves the card off centre.
            .onChange(of: geometry.size.width) {
                if let id = settledTabID { position.scrollTo(id: id, anchor: .center) }
            }
            .onChange(of: tabs.count) { old, new in
                if new > old, let id = tabs.last?.id {
                    settledTabID = id
                    position.scrollTo(id: id, anchor: .center)
                }
            }
        }
    }
}

/// On iPad and other wide windows: every tab at once, in a grid that reflows with the window.
private struct TabGrid: View {
    var zoom: Namespace.ID
    @Environment(AppModel.self) private var model
    /// Whether the cards run past the screen. Centring a tab when they all fit would scroll short content down into
    /// the middle of the screen, so the grid only scrolls to a tab when there is somewhere to scroll.
    @State private var overflows = false

    var body: some View {
        GeometryReader { geometry in
            let compact = geometry.size.width < 500
            let spacing: CGFloat = compact ? 14 : 24
            let inset: CGFloat = compact ? 18 : geometry.size.width > 900 ? 40 : 28
            let available = geometry.size.width - inset * 2
            // A phone on its side fits more, smaller cards, so a whole row shows above the bar.
            let card: CGFloat = geometry.size.height < 480 ? 190 : 250
            let columns = max(2, min(5, Int((available + spacing) / (card + spacing))))
            let width = floor((available - spacing * CGFloat(columns - 1)) / CGFloat(columns))
            // Cards take the window's shape so page snapshots fit them; the header and bar are ~200pt.
            let ratio = min(1.4, max(0.7, (geometry.size.height + 200) / max(geometry.size.width, 1)))
            ScrollViewReader { proxy in
                let tabs = model.deckTabs
                ScrollView {
                    LazyVGrid(columns: Array(repeating: GridItem(.fixed(width), spacing: spacing), count: columns), spacing: compact ? 20 : 30) {
                        ForEach(Array(tabs.enumerated()), id: \.element.id) { index, tab in
                            TabCard(tab: tab, size: CGSize(width: width, height: (width * ratio).rounded()), zoom: zoom, style: .grid, index: index, total: tabs.count)
                                .id(tab.id)
                                .motionTransition(.scale(scale: 0.86).combined(with: .opacity))
                        }
                    }
                    .padding(.horizontal, inset)
                    .padding(.top, compact ? 16 : 22)
                    .padding(.bottom, 28)
                }
                .scrollClipDisabled()
                // Shadows may spill sideways and under the bar, but cards stop at the header, softly.
                .mask {
                    VStack(spacing: 0) {
                        LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom)
                            .frame(height: 14)
                        Color.black
                    }
                    .padding(.horizontal, -inset)
                    .padding(.bottom, -(geometry.safeAreaInsets.bottom + 40))
                }
                .onScrollGeometryChange(for: Bool.self) { $0.contentSize.height > $0.containerSize.height } action: { _, overflowing in
                    overflows = overflowing
                    if overflowing, let id = model.tabOverviewFocusID { proxy.scrollTo(id, anchor: .center) }
                }
                .onChange(of: model.presentedTabID, initial: true) {
                    if overflows, let id = model.tabOverviewFocusID { proxy.scrollTo(id, anchor: .center) }
                }
                .onChange(of: model.deckTabs.count) { old, new in
                    if new > old, overflows, let id = model.deckTabs.last?.id {
                        withAnimation(Motion.glide) { proxy.scrollTo(id, anchor: .center) }
                    }
                }
            }
        }
    }
}

private struct TabCard: View {
    enum Style { case deck, grid }

    var tab: SavedTab
    var size: CGSize
    var zoom: Namespace.ID
    var style: Style = .deck
    var index: Int = 0
    var total: Int = 1

    private var radius: CGFloat { style == .grid ? 24 : 30 }

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var lift: CGFloat = 0
    @State private var crossedThreshold = false
    @State private var closing = false
    @State private var persistedSnapshot: UIImage?

    var body: some View {
        let session = model.session(for: tab)
        let currentURL = session.url ?? tab.url
        let currentTitle = session.title.isEmpty ? tab.title : session.title
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                if case .browse = tab.kind {
                    AgentOrb(look: model.agentIdentity.look, size: 18)
                } else {
                    FaviconView(url: currentURL, size: 18, cornerRadius: 5, loadsIcon: !tab.isPrivate)
                }
                if tab.isPrivate {
                    Image(systemName: "eye.slash.fill")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(palette.inkSecondary)
                        .accessibilityLabel("Private")
                }
                Text(currentTitle.isEmpty ? OmniboxInput.displayHost(currentURL) : currentTitle)
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.ink.opacity(0.9))
                    .lineLimit(1)
            }
            .padding(.horizontal, 6)
            .opacity(1 - min(Double(-lift) / 160, 1))

            preview(session: session)
                .frame(width: size.width, height: size.height)
                .clipShape(.rect(cornerRadius: radius, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: radius, style: .continuous).stroke(palette.ink.opacity(0.12), lineWidth: 0.5))
                .overlay(alignment: .topTrailing) {
                    if style == .grid { closeButton }
                }
                .shadow(color: .black.opacity(style == .grid ? 0.28 : 0.35), radius: style == .grid ? 18 : 24, x: style == .grid ? 0 : -6, y: 12)
                .matchedTransitionSource(id: tab.id, in: zoom) { source in
                    source.clipShape(.rect(cornerRadius: radius, style: .continuous))
                }
                .contentShape(.rect(cornerRadius: radius))
                .contentShape(.hoverEffect, .rect(cornerRadius: radius, style: .continuous))
                .hoverEffect(.lift)
                .onTapGesture { model.show(tab.id) }
                .contextMenu {
                    Button("Open", systemImage: "arrow.up.right.square") { model.show(tab.id) }
                    if let url = currentURL {
                        Button("Copy Link", systemImage: "link") { UIPasteboard.general.url = url }
                        if model.canOpenOnMac {
                            Button("Open on Mac", systemImage: "macbook") { model.sendToMac(url) }
                        }
                        if !model.isPinned(url) {
                            Button("Pin to \(model.activeSpace.name)", systemImage: "pin") { model.pin(url: url, title: currentTitle) }
                        }
                    }
                    Button("Close Tab", systemImage: "xmark", role: .destructive) { model.close(tab.id) }
                }
        }
        .frame(width: size.width, alignment: .leading)
        .offset(y: lift)
        .opacity(1 - min(Double(-lift) / 400, 0.7))
        .gesture(
            TabCardClosePan(
                enabled: style == .deck && !closing,
                changed: handleCloseDragChanged(_:),
                finished: handleCloseDragFinished(translationY:velocityY:cancelled:)
            )
        )
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
        .accessibilityValue(total > 1 ? "Tab \(index + 1) of \(total)" : "")
        .accessibilityAction { model.show(tab.id) }
        .accessibilityAction(named: "Close") { model.close(tab.id) }
    }

    @ViewBuilder
    private func preview(session: TabSession) -> some View {
        switch tab.kind {
        case .web:
            ZStack(alignment: .top) {
                palette.card
                if let snapshot = session.snapshot ?? persistedSnapshot {
                    Image(uiImage: snapshot)
                        .resizable()
                        .scaledToFill()
                        .frame(width: size.width, height: size.height, alignment: .top)
                } else {
                    UnvisitedPreview(tab: tab, size: size)
                }
            }
            .task(id: tab.id) {
                guard !tab.isPrivate, session.snapshot == nil,
                      let image = await SnapshotCache.read(tab.id), !Task.isCancelled else { return }
                persistedSnapshot = UIImage(cgImage: image)
            }
        case .browse(let query):
            let small = size.width < 240
            let run = model.browseRuns[tab.id]
            let answer = run?.answer ?? model.state.browseResults[tab.id.uuidString]?.answer ?? ""
            ZStack(alignment: .topLeading) {
                SpaceBackdrop(palette: palette)
                VStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 6) {
                        AgentOrb(look: model.agentIdentity.look, size: 16, isWorking: run?.isWorking ?? false)
                        Text("Browse for me")
                    }
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    Text(query)
                        .font((small ? AuxFont.title : AuxFont.display))
                        .displayTracking()
                        .foregroundStyle(palette.ink)
                        .lineLimit(small ? 4 : 5)
                    Spacer(minLength: 0)
                    if !answer.isEmpty {
                        Text(AgentDriveHUD.preview(answer))
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.inkSecondary)
                            .lineLimit(small ? 3 : 6)
                    } else if run?.isWorking == true {
                        Text("Reading the web…")
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkSecondary)
                    }
                }
                .padding(small ? 16 : 22)
                .padding(.top, small ? 12 : 20)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            }
        }
    }

    private var closeButton: some View {
        Button {
            withAnimation(Motion.snappy) { model.close(tab.id) }
        } label: {
            Image(systemName: "xmark")
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(.white)
                .frame(width: 30, height: 30)
                .contentShape(.circle)
        }
        .buttonStyle(.pressable)
        // It sits on the page's picture, which can be white or black whatever the Space's look: a dark tinted glass
        // keeps the white mark legible on both, as Safari's tab close does.
        .glassEffect(.regular.tint(.black.opacity(0.42)).interactive(), in: .circle)
        .environment(\.colorScheme, .dark)
        .hoverEffect(.highlight)
        .padding(10)
        .accessibilityLabel("Close \(tab.title)")
    }

    private func handleCloseDragChanged(_ translationY: CGFloat) {
        guard !closing else { return }
        lift = min(0, translationY) + max(0, translationY) * 0.15
        let crossed = lift < -130
        if crossed != crossedThreshold {
            crossedThreshold = crossed
            if crossed { Haptics.threshold(0.7) }
        }
    }

    private func handleCloseDragFinished(translationY: CGFloat, velocityY: CGFloat, cancelled: Bool) {
        crossedThreshold = false
        guard !closing else { return }
        let effectiveLift = min(0, translationY) + max(0, translationY) * 0.15
        if !cancelled, TabCardClosePan.shouldClose(lift: effectiveLift, velocityY: velocityY) {
            closing = true
            let dismissOffset = -max(size.height * 1.2, 420)
            withAnimation(Motion.respectingReduceMotion(.spring(duration: 0.25), reduceMotion)) {
                lift = dismissOffset
            } completion: {
                model.close(tab.id)
            }
        } else {
            withAnimation(Motion.respectingReduceMotion(Motion.bouncy, reduceMotion)) { lift = 0 }
        }
    }
}

/// Direction-locked upward pan recognizer for closing a card in `TabDeck`.
/// Immediately fails on any horizontal drag or fast flick so the deck's `UIScrollView` keeps 120Hz tracking.
struct TabCardClosePan: UIGestureRecognizerRepresentable {
    var enabled: Bool
    var changed: (CGFloat) -> Void
    var finished: (CGFloat, CGFloat, Bool) -> Void

    static func shouldBegin(translation: CGPoint, velocity: CGPoint) -> Bool {
        translation.y < 0
            && abs(translation.y) > abs(translation.x) * 1.4
            && velocity.y < 0
            && abs(velocity.y) > abs(velocity.x) * 1.4
    }

    static func shouldClose(lift: CGFloat, velocityY: CGFloat) -> Bool {
        lift < -130 || (lift < -40 && velocityY < -900)
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var enabled = true

        func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            guard enabled, let pan = recognizer as? UIPanGestureRecognizer, pan.numberOfTouches == 1 else {
                return false
            }
            let translation = pan.translation(in: pan.view)
            let velocity = pan.velocity(in: pan.view)
            return TabCardClosePan.shouldBegin(translation: translation, velocity: velocity)
        }

        func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            false
        }
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.delegate = context.coordinator
        pan.maximumNumberOfTouches = 1
        pan.delaysTouchesBegan = false
        return pan
    }

    func updateUIGestureRecognizer(_ recognizer: UIPanGestureRecognizer, context: Context) {
        context.coordinator.enabled = enabled
        recognizer.isEnabled = enabled
    }

    func handleUIGestureRecognizerAction(_ pan: UIPanGestureRecognizer, context: Context) {
        if pan.numberOfTouches > 1, pan.state == .began || pan.state == .changed {
            pan.state = .cancelled
            return
        }
        switch pan.state {
        case .began, .changed:
            changed(pan.translation(in: pan.view).y)
        case .ended:
            finished(pan.translation(in: pan.view).y, pan.velocity(in: pan.view).y, false)
        case .cancelled, .failed:
            finished(0, 0, true)
        default:
            break
        }
    }
}

/// A tab that hasn't drawn yet, on the Space's card surface: the site's icon, title and host,
/// under a light wash of the icon's own color.
private struct UnvisitedPreview: View {
    var tab: SavedTab
    var size: CGSize
    @Environment(\.palette) private var palette
    @State private var wash: RGBColor?

    var body: some View {
        let icon: CGFloat = size.width < 240 ? 48 : 56
        let radius = icon * 0.27
        let host = OmniboxInput.displayHost(tab.url)
        let title = tab.title.isEmpty ? host : tab.title
        VStack(spacing: 14) {
            FaviconView(url: tab.url, size: icon, cornerRadius: radius, loadsIcon: !tab.isPrivate)
                .overlay(RoundedRectangle(cornerRadius: radius, style: .continuous).stroke(palette.ink.opacity(0.1), lineWidth: 0.5))
                .shadow(color: .black.opacity(palette.isDark ? 0.3 : 0.1), radius: 10, y: 4)
            VStack(spacing: 4) {
                if title == host {
                    // A bare host has no spaces to wrap at, so it shrinks to one line instead of breaking mid-word.
                    Text(host)
                        .font(AuxFont.headline)
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                } else {
                    Text(title)
                        .font(AuxFont.headline)
                        .foregroundStyle(palette.ink)
                        .multilineTextAlignment(.center)
                        .lineLimit(2)
                    Text(host)
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkTertiary)
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, size.width < 240 ? 14 : 20)
        }
        .frame(width: size.width, height: size.height)
        .background {
            if let wash {
                LinearGradient(
                    colors: [Color(wash, opacity: palette.isDark ? 0.22 : 0.14), Color(wash, opacity: 0)],
                    startPoint: .top,
                    endPoint: UnitPoint(x: 0.5, y: 0.75)
                )
                .transition(.opacity)
            }
        }
        .task(id: tab.url) {
            guard !tab.isPrivate, let url = tab.url else { return }
            let tint = await FaviconLoader.shared.tint(for: url)
            withAnimation(Motion.glide) { wash = tint }
        }
    }
}

/// No private tabs yet: what private browsing keeps, and a way in.
private struct EmptyPrivate: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(spacing: 18) {
            Spacer()
            Image(systemName: "eye.slash")
                .font(.system(size: 30, weight: .regular))
                .foregroundStyle(palette.accentColor)
                .frame(width: 76, height: 76)
                .glassEffect(.clear, in: .circle)
                .accessibilityHidden(true)
            Text("Private Browsing")
                .font(AuxFont.display)
                .displayTracking()
                .foregroundStyle(palette.ink)
                .accessibilityAddTraits(.isHeader)
            Text("Private tabs start signed out and keep no history, cookies or site data. Closing the last one clears everything.")
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 340)
                .padding(.horizontal, 32)
            Button {
                model.beginPrivateTab()
            } label: {
                Label("New Private Tab", systemImage: "plus")
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .padding(.horizontal, 18)
                    .frame(minHeight: 44)
                    .glassEffect(.clear.interactive(), in: .capsule)
            }
            .buttonStyle(.pressable)
            .padding(.top, 4)
            Spacer()
            Spacer()
        }
    }
}

private struct EmptySpace: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        // Pins or large text can leave less room than the Mac tab list
        // needs. Keep the header and search bar in place and scroll just this content.
        GeometryReader { frame in
            ScrollView {
                welcome(compact: frame.size.height < 560)
                    .frame(maxWidth: .infinity, minHeight: frame.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
    }

    private func welcome(compact: Bool) -> some View {
        VStack(spacing: compact ? 12 : 22) {
            Spacer()
            ArchMark()
                .fill(LinearGradient(colors: [palette.ink.opacity(0.95), palette.ink.opacity(0.55)], startPoint: .top, endPoint: .bottom))
                .frame(width: compact ? 58 : 92, height: compact ? 58 : 92)
                .shadow(color: palette.accentColor.opacity(0.35), radius: 30)
            Text(greeting)
                .font(compact ? AuxFont.title : AuxFont.display)
                .displayTracking()
                .foregroundStyle(palette.ink)
                .padding(.horizontal, 40)

            if !model.macTabs.isEmpty {
                MacTabsPreview()
                    .padding(.top, 8)
            } else if RemoteHomePreview.isShown(model.remote) {
                RemoteHomePreview()
                    .padding(.top, 8)
            } else if !model.isPaired, !model.remote.reachesMacs {
                Button {
                    model.go(to: .code)
                } label: {
                    Label("Use your Mac from here", systemImage: "macbook.and.iphone")
                        .font(AuxFont.row)
                        .foregroundStyle(palette.ink)
                        .padding(.horizontal, 18)
                        .frame(height: 44)
                        .glassEffect(.clear.interactive(), in: .capsule)
                }
                .buttonStyle(.pressable)
                .padding(.top, 6)
            }
            Spacer()
            Spacer()
        }
    }

    private var greeting: String {
        let hour = Calendar.current.component(.hour, from: .now)
        switch hour {
        case 5..<12: return "Good morning"
        case 12..<17: return "Good afternoon"
        case 17..<22: return "Good evening"
        default: return "Up late?"
        }
    }
}

/// The paired Mac's open tabs, one tap from opening here.
private struct MacTabsPreview: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack {
                SectionLabel(text: "On \(model.remote.host?.name ?? "your Mac")")
                Button {
                    Haptics.tap()
                    model.sheet = .macTabs
                } label: {
                    Text("All")
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.accentColor)
                        .frame(minWidth: 44, minHeight: 44, alignment: .trailing)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("All Mac tabs")
            }
            VStack(spacing: 0) {
                ForEach(model.macTabs.prefix(4)) { tab in
                    Button {
                        model.open(tab.url)
                    } label: {
                        HStack(spacing: 12) {
                            FaviconView(url: tab.url, size: 22, cornerRadius: 6)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(tab.title)
                                    .font(AuxFont.row)
                                    .foregroundStyle(palette.ink)
                                    .lineLimit(1)
                                Text(OmniboxInput.displayHost(tab.url))
                                    .font(AuxFont.meta)
                                    .foregroundStyle(palette.inkTertiary)
                            }
                            Spacer()
                            Image(systemName: "arrow.down.forward.and.arrow.up.backward")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(palette.inkTertiary)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 11)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.pressable)
                    if tab.id != model.macTabs.prefix(4).last?.id {
                        Divider().overlay(palette.hairline).padding(.leading, 48)
                    }
                }
            }
            .glassEffect(.regular, in: .rect(cornerRadius: 22, style: .continuous))
        }
        .frame(maxWidth: Layout.onboarding)
        .padding(.horizontal, 24)
    }
}

