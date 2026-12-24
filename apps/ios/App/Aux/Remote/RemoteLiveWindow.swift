import AuxRemote
import SwiftUI
import UIKit

/// What a Mac chat's agent is driving, live, in a small window at the edge of the chat: the browser page it works in,
/// or the Mac window Computer Use holds. It stays in place while the reply streams. Drag it to any corner, or
/// flick it to a side to tuck it away as a tab; tap the tab to bring it back, tap the window to see it full screen. It
/// shows only while there's a picture, and each new picture fades in over the last.
///
/// The last picture stays available after the chat finishes. A retained Mac window can still be controlled when the
/// Mac offers it. A completed browser preview stays still.
///
/// Give it the chat and its Mac; `prefer` says what the transcript shows the agent using now (a browser step or a Mac
/// step), so the window follows it. It reads `chats.liveView` while on screen and stops when it goes. Full screen, a Mac
/// window can be driven from the phone (`RemoteLiveFullScreen`, `LiveControl`).
struct RemoteLiveWindow: View {
    var client: RemoteControl
    var host: String
    var sessionID: String
    var prefer: @Sendable () async -> RemoteLiveView.Kind?
    @Binding var transcriptClearance: EdgeInsets
    /// The chat's agent is working: a window closed by hand comes back when it starts again.
    var running = false
    var preferredKind: RemoteLiveView.Kind?
    var supportsStream = false
    /// The sample Mac's made-up pictures, in place of asking a real Mac.
    var demo = false

    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.scenePhase) private var scenePhase
    @ScaledMetric(relativeTo: .subheadline) private var statusPointSize: CGFloat = 11
    @State private var feed = LiveFeed()
    @State private var expanded = false
    @State private var drag = CGSize.zero
    @State private var cardSize: CGSize = .zero
    /// Closed by hand until the chat works again.
    @State private var closed = false
    /// The host and chat this `feed` currently represents, so reusing the view resets cleanly without relying on `.id(...)`.
    @State private var loadedTarget: Target?
    /// Where the window rests, and whether it's tucked into its side; kept for the next chat.
    @AppStorage("liveWindow.trailing") private var trailing = true
    @AppStorage("liveWindow.top") private var top = true
    @AppStorage("liveWindow.tucked") private var tucked = false

    private struct Target: Equatable {
        var host: String
        var sessionID: String
    }

    private var target: Target { Target(host: host, sessionID: sessionID) }

    private enum Watch: Equatable { case live(stream: Bool), lastPicture(RemoteLiveView.Kind?), paused, closed }

    private struct WatchTaskID: Equatable {
        var host: String
        var sessionID: String
        var watch: Watch
    }

    private var watch: Watch {
        if closed { return .closed }
        if scenePhase != .active { return .paused }
        if feed.shouldFollow(running: running) { return .live(stream: supportsStream) }
        return .lastPicture(preferredKind)
    }

    private var watchTaskID: WatchTaskID {
        WatchTaskID(host: host, sessionID: sessionID, watch: watch)
    }

    private func clearance(besideTranscript: Bool) -> EdgeInsets {
        guard !closed, feed.picture != nil || feed.view?.needs == "screen-recording" else { return EdgeInsets() }
        if besideTranscript {
            return EdgeInsets(top: 0, leading: trailing ? 0 : cardSize.width, bottom: 0, trailing: trailing ? cardSize.width : 0)
        }
        return EdgeInsets(top: top ? cardSize.height : 0, leading: 0, bottom: top ? 0 : cardSize.height, trailing: 0)
    }

    private func reportClearance(_ clearance: EdgeInsets) {
        withTransaction(\.scrollContentOffsetAdjustmentBehavior, .disabled) {
            transcriptClearance = clearance
        }
    }

    var body: some View {
        GeometryReader { geometry in
            // Leave the transcript at least a phone-width reading column alongside the live picture; a phone on its
            // side has no height to give, so the picture sits beside the chat there too.
            let besideTranscript = (Device.isPad && geometry.size.width >= 800 && !typeSize.isAccessibilitySize) || verticalSizeClass == .compact
            let width = min(geometry.size.width * (besideTranscript ? 0.34 : 0.76), 420)
            ZStack(alignment: alignment) {
                Color.clear.allowsHitTesting(false)
                if let view = feed.view, !closed {
                    Group {
                        if tucked {
                            tab(view)
                                .padding(.vertical, Self.cardVerticalInset)
                                .transition(.move(edge: trailing ? .trailing : .leading).combined(with: .opacity))
                        } else if let picture = feed.picture {
                            window(view, picture, width: width, bounds: geometry.size)
                                .transition(.scale(scale: 0.85, anchor: anchor).combined(with: .opacity))
                        } else if view.needs == "screen-recording" {
                            notice(view, width: width)
                                .padding(.vertical, Self.cardVerticalInset)
                                .transition(.opacity)
                        }
                    }
                    .padding(.horizontal, tucked ? 0 : 12)
                    .onGeometryChange(for: CGSize.self) { $0.size } action: { cardSize = $0 }
                }
            }
            .onChange(of: clearance(besideTranscript: besideTranscript), initial: true) { _, clearance in reportClearance(clearance) }
        }
        .animation(reduceMotion ? Motion.fade : Motion.bouncy, value: tucked)
        .animation(reduceMotion ? Motion.fade : Motion.bouncy, value: trailing)
        .animation(reduceMotion ? Motion.fade : Motion.bouncy, value: top)
        .animation(reduceMotion ? Motion.fade : Motion.snappy, value: feed.picture != nil)
        .animation(reduceMotion ? Motion.fade : Motion.snappy, value: feed.view != nil && !closed)
        .onChange(of: target) { _, next in
            loadedTarget = next
            feed.reset()
            closed = false
            expanded = false
            drag = .zero
        }
        .onChange(of: running) { _, running in if running { closed = false } }
        .onDisappear { reportClearance(EdgeInsets()) }
        .fullScreenCover(isPresented: $expanded) {
            RemoteLiveFullScreen(feed: feed, control: LiveControl(client: demo ? nil : client, host: host, session: sessionID))
                .environment(\.palette, palette)
        }
        .task(id: watchTaskID) {
            if loadedTarget != target {
                loadedTarget = target
                feed.reset()
            }
            switch watch {
            case .live(let stream):
                let feed = feed
                let views = demo ? RemoteDemo.liveFrames()
                    : client.liveViews(of: sessionID, host: host, prefer: prefer, supportsStream: stream, driving: { await MainActor.run { feed.driving } })
                for await next in views {
                    guard !Task.isCancelled else { return }
                    await feed.show(next)
                }
                if !Task.isCancelled { feed.loseSource() }
            case .lastPicture(let kind):
                feed.keepLastPicture()
                guard !demo, let preferred = kind ?? feed.view?.kind else { return }
                do {
                    let captured = try await client.liveView(of: sessionID, host: host, since: feed.cursor(for: preferred), prefer: preferred)
                    guard !Task.isCancelled else { return }
                    await feed.show(captured?.merged(into: feed.view))
                    feed.keepLastPicture()
                } catch let error as RemoteError where error.code == "FORBIDDEN" || error.code == "NOT_FOUND"
                        || error.isPairingRequired || error.isSignedOut {
                    if !Task.isCancelled { feed.loseSource() }
                } catch {}
            case .paused:
                break
            case .closed:
                feed.loseSource()
            }
        }
    }

    private var alignment: Alignment {
        switch (top, trailing) {
        case (true, true): .topTrailing
        case (true, false): .topLeading
        case (false, true): .bottomTrailing
        case (false, false): .bottomLeading
        }
    }

    private var anchor: UnitPoint {
        switch (top, trailing) {
        case (true, true): .topTrailing
        case (true, false): .topLeading
        case (false, true): .bottomTrailing
        case (false, false): .bottomLeading
        }
    }

    // MARK: The window

    private static let edgeRowHeight: CGFloat = 44
    private static let cardVerticalInset: CGFloat = 10
    private static let statusInsets = EdgeInsets(top: 4, leading: 7, bottom: 4, trailing: 7)
    /// The captions' largest size: the largest standard text size, as `edgeLabel` caps them.
    private static let statusPointCap = UIFontMetrics(forTextStyle: .subheadline)
        .scaledValue(for: 11, compatibleWith: UITraitCollection(preferredContentSizeCategory: .extraExtraExtraLarge))
    private static let headerInsets = EdgeInsets(top: 0, leading: 7, bottom: 0, trailing: 2)

    private func window(_ view: RemoteLiveView, _ picture: UIImage, width maxWidth: CGFloat, bounds: CGSize) -> some View {
        let pixelWidth = picture.size.width.isFinite ? max(1, picture.size.width) : 1
        let pixelHeight = picture.size.height.isFinite ? max(1, picture.size.height) : 1
        let ratio = max(pixelWidth / pixelHeight, 0.5)
        let maxHeight = max(Self.edgeRowHeight, bounds.height * 0.45)
        let status = view.live ? String(localized: "Live") : String(localized: "Last view")
        let pointSize = min(statusPointSize, Self.statusPointCap)
        let font = UIFont(name: "Geist-Medium", size: pointSize) ?? .systemFont(ofSize: pointSize, weight: .medium)
        let statusWidth = ceil((status as NSString).size(withAttributes: [.font: font]).width) + Self.statusInsets.leading + Self.statusInsets.trailing
        let statusHeight = ceil(font.lineHeight) + Self.statusInsets.top + Self.statusInsets.bottom
        let headerWidth = statusWidth + Self.headerInsets.leading + Self.headerInsets.trailing + Self.edgeRowHeight * 2
        let rowHeight = max(Self.edgeRowHeight, statusHeight)
        let stacked = headerWidth > maxWidth
        let headerHeight = stacked ? statusHeight + Self.edgeRowHeight : rowHeight
        let width = min(maxWidth, max(headerWidth, maxHeight * ratio))
        let height = min(maxHeight, max(Self.edgeRowHeight, width / ratio))
        // Keep the controls off the image when their row would leave too little space to tap the preview.
        let compact = stacked || height < headerHeight + Self.edgeRowHeight
        let mediaBudget = max(0, bounds.height - headerHeight)
        let mediaHeight = compact ? min(height, mediaBudget, max(Self.edgeRowHeight, mediaBudget - 2 * Self.cardVerticalInset)) : height
        let cardSize = CGSize(width: width, height: mediaHeight + (compact ? headerHeight : 0))
        let verticalInset = min(Self.cardVerticalInset, max(0, (bounds.height - cardSize.height) / 2))
        let shape = RoundedRectangle(cornerRadius: 20, style: .continuous)
        return VStack(spacing: 0) {
            if compact {
                windowHeader(status, statusHeight: statusHeight, rowHeight: rowHeight, stacked: stacked)
            }
            Button(action: expand) {
                LivePicture(feed: feed, fade: reduceMotion ? 0 : 0.28)
                    .frame(width: width, height: mediaHeight)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
        }
            .frame(width: width)
            .background(palette.card)
            .overlay(alignment: .topTrailing) {
                if !compact {
                    HStack(spacing: 0) {
                        Spacer(minLength: 0)
                        windowActions
                    }
                    .frame(height: rowHeight)
                    .padding(Self.headerInsets)
                    .background(alignment: .top) { PreviewEdgeChrome(edge: .top) }
                }
            }
            .overlay(alignment: .bottomLeading) {
                if !compact { bottomBar(view, status: status, rowHeight: rowHeight) }
            }
            .clipShape(shape)
            .shadow(color: .black.opacity(0.24), radius: 14, y: 5)
            .contentShape(shape)
            .offset(drag)
            .gesture(DragGesture(minimumDistance: 6)
                .onChanged { drag = $0.translation }
                .onEnded { settle($0, size: cardSize, bounds: bounds, verticalInset: verticalInset) })
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(Self.caption(view)), \(view.live ? String(localized: "live") : String(localized: "last view"))")
            .accessibilityAddTraits(.isButton)
            .accessibilityHint("Shows it full screen")
            .accessibilityAction(.default, expand)
            .accessibilityAction(named: "Tuck away") { tucked = true }
            .accessibilityAction(named: "Close") { closed = true }
            .padding(.vertical, verticalInset)
    }

    private func windowHeader(_ status: String, statusHeight: CGFloat, rowHeight: CGFloat, stacked: Bool) -> some View {
        let label = edgeLabel { Text(status).font(AuxFont.label).lineLimit(1) }
        return Group {
            if stacked {
                VStack(alignment: .leading, spacing: 0) {
                    label.frame(height: statusHeight)
                    HStack(spacing: 0) {
                        Spacer(minLength: 0)
                        windowActions
                    }
                }
            } else {
                HStack(spacing: 0) {
                    label
                    Spacer(minLength: 0)
                    windowActions
                }
                .frame(height: rowHeight)
            }
        }
        .padding(Self.headerInsets)
    }

    private var windowActions: some View {
        HStack(spacing: 0) {
            windowButton(trailing ? "chevron.forward" : "chevron.backward", label: "Tuck away") { tucked = true }
            windowButton("xmark", label: "Close") { closed = true }
        }
    }

    private func expand() {
        Haptics.tap()
        expanded = true
    }

    private func windowButton(_ symbol: String, label: String, action: @escaping () -> Void) -> some View {
        Button {
            Haptics.tick()
            action()
        } label: {
            Image(systemName: symbol)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 28, height: 28)
                .background(.black.opacity(0.66), in: .circle)
                .frame(width: Self.edgeRowHeight, height: Self.edgeRowHeight)
                .contentShape(.rect)
        }
        .buttonStyle(.pressable)
        .accessibilityLabel(label)
    }

    /// Keeps the window caption and Live badge paired along the bottom edge so top-left macOS traffic lights stay unobstructed.
    private func bottomBar(_ view: RemoteLiveView, status: String, rowHeight: CGFloat) -> some View {
        HStack(spacing: 8) {
            edgeLabel {
                HStack(spacing: 5) {
                    Image(systemName: view.kind == .browser ? "globe" : "macwindow")
                        .font(.system(size: 10, weight: .semibold))
                    Text(view.place ?? (view.kind == .browser ? "Browser" : "Your Mac"))
                        .font(AuxFont.label)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            .layoutPriority(-1)
            Spacer(minLength: 0)
            edgeLabel {
                Text(status)
                    .font(AuxFont.label)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, 10)
        .frame(maxWidth: .infinity, minHeight: rowHeight)
        .background(alignment: .bottom) { PreviewEdgeChrome(edge: .bottom) }
        .allowsHitTesting(false)
    }

    /// A caption over the picture. A thumbnail has no room for accessibility sizes, so its captions stop at the largest
    /// standard size; the window reads its caption in full to VoiceOver, and full screen shows it at any size.
    private func edgeLabel<Label: View>(@ViewBuilder _ label: () -> Label) -> some View {
        label()
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            .foregroundStyle(.white)
            .padding(Self.statusInsets)
            .background(.black.opacity(0.66), in: .capsule)
    }

    /// Where a drag leaves the window: the corner it's thrown toward, or tucked into the side it's flung past.
    private func settle(_ value: DragGesture.Value, size: CGSize, bounds: CGSize, verticalInset: CGFloat) {
        // Where the window's middle would come to rest, from where it rests now and how it was thrown.
        let x = (trailing ? bounds.width - 12 - size.width / 2 : 12 + size.width / 2) + value.predictedEndTranslation.width
        let y = (top ? verticalInset + size.height / 2 : bounds.height - verticalInset - size.height / 2) + value.predictedEndTranslation.height
        withAnimation(reduceMotion ? Motion.fade : Motion.bouncy) {
            drag = .zero
            trailing = x > bounds.width / 2
            top = y < bounds.height / 2
            // Thrown so its middle would leave the screen: it tucks into that side.
            if x > bounds.width || x < 0 { tucked = true }
        }
        Haptics.tick()
    }

    // MARK: Tucked

    /// The window tucked into its side shows the whole frame beside a chevron.
    private func tab(_ view: RemoteLiveView) -> some View {
        Button {
            Haptics.tick()
            tucked = false
        } label: {
            HStack(spacing: 6) {
                if !trailing { pull }
                Group {
                    if let picture = feed.picture {
                        Image(uiImage: picture)
                            .resizable()
                            .scaledToFit()
                            .padding(2)
                    } else {
                        Image(systemName: view.kind == .browser ? "globe" : "macwindow")
                            .font(.system(size: 14, weight: .medium))
                            .foregroundStyle(.white)
                    }
                }
                .frame(width: 44, height: 30)
                .background(palette.card)
                .clipShape(.rect(cornerRadius: 7, style: .continuous))
                .overlay(alignment: .topTrailing) {
                    if view.live {
                        Circle().fill(RemoteTone.attentionWash).frame(width: 7, height: 7).offset(x: 2, y: -2)
                    }
                }
                if trailing { pull }
            }
            .padding(.horizontal, 6)
            .frame(minHeight: Self.edgeRowHeight)
            .contentShape(.rect)
            .glassEffect(.regular, in: UnevenRoundedRectangle(
                topLeadingRadius: trailing ? 14 : 0, bottomLeadingRadius: trailing ? 14 : 0,
                bottomTrailingRadius: trailing ? 0 : 14, topTrailingRadius: trailing ? 0 : 14, style: .continuous))
        }
        .buttonStyle(.plain)
        .gesture(DragGesture(minimumDistance: 6).onEnded { value in
            if trailing ? value.translation.width < -20 : value.translation.width > 20 { tucked = false }
        })
        .accessibilityLabel("\(Self.caption(view)), tucked away")
        .accessibilityHint("Shows the live view")
    }

    private var pull: some View {
        Image(systemName: trailing ? "chevron.backward" : "chevron.forward")
            .font(.system(size: 11, weight: .bold))
            .foregroundStyle(palette.inkSecondary)
    }

    private func notice(_ view: RemoteLiveView, width: CGFloat) -> some View {
        Label("Turn on Screen Recording for Aux on your Mac to watch \(view.app ?? "the app") here.", systemImage: "rectangle.dashed")
            .font(AuxFont.meta)
            .foregroundStyle(palette.inkSecondary)
            .padding(12)
            .frame(width: width, alignment: .leading)
            .glassEffect(.regular, in: .rect(cornerRadius: 16, style: .continuous))
    }

    /// "Browser · example.com", "Your Mac · Notes".
    static func caption(_ view: RemoteLiveView) -> String {
        let place = view.place.map { " · \($0)" } ?? ""
        return (view.kind == .browser ? "Browser" : "Your Mac") + place
    }
}

/// The picture continues underneath the controls. Feather the material into the image so no band crosses it.
private struct PreviewEdgeChrome: View {
    let edge: VerticalEdge

    var body: some View {
        LinearGradient(
            colors: [.black.opacity(0.38), .clear],
            startPoint: edge == .top ? .top : .bottom,
            endPoint: edge == .top ? .bottom : .top
        )
        .frame(height: 48)
        .allowsHitTesting(false)
    }
}

/// The feed's picture. Each new one fades in on top while the one before stays fully drawn underneath; the old top
/// layer goes at once (it's the same picture as the one under it), so a change never shows black or dims.
struct LivePicture: View {
    let feed: LiveFeed
    var fade: Double

    var body: some View {
        ZStack {
            if let previous = feed.previous {
                Image(uiImage: previous).resizable().scaledToFit()
            }
            if let picture = feed.picture {
                Image(uiImage: picture).resizable().scaledToFit()
                    .id(feed.frame)
                    .transition(.asymmetric(insertion: .opacity.animation(.easeOut(duration: fade)), removal: .identity))
            }
        }
    }
}

/// The live view's latest picture, decoded off the main thread and ready to draw, shared by the window and full screen.
@MainActor @Observable
final class LiveFeed {
    private(set) var view: RemoteLiveView?
    private(set) var picture: UIImage?
    /// The picture before `picture`, drawn under it while it fades in, so a new picture never dims the view.
    private(set) var previous: UIImage?
    /// Counts pictures, so each new one fades in over the last.
    private(set) var frame = 0
    /// The person is driving the Mac window from full screen: pictures are asked for as often as they come.
    var driving = false
    /// A definitive refusal applies to this frame. A newly captured window can offer control again.
    private var rejectedFrame: Int?

    var canDrive: Bool {
        picture != nil && view?.kind == .mac && view?.controllable == true && view?.at != rejectedFrame
    }

    func shouldFollow(running: Bool) -> Bool {
        running || driving
    }

    func cursor(for kind: RemoteLiveView.Kind) -> Int {
        guard let view, view.kind == kind, picture != nil else { return 0 }
        return view.at
    }

    /// Retain the picture without changing whether its Mac window can be taken over.
    func keepLastPicture() {
        view?.live = false
        view?.controlled = false
    }

    /// An unavailable source may still have a useful picture, but it cannot accept input.
    func loseSource() {
        driving = false
        guard picture != nil else { view = nil; return }
        keepLastPicture()
        view?.controllable = false
    }

    func rejectControl() {
        rejectedFrame = view?.at
        driving = false
    }

    /// Clears all state when switching to a different Mac or chat.
    func reset() {
        view = nil
        picture = nil
        previous = nil
        frame = 0
        driving = false
        rejectedFrame = nil
    }

    func show(_ next: RemoteLiveView?) async {
        guard let next else { loseSource(); return }
        if let data = next.image, data != view?.image || picture == nil {
            guard let decoded = await Self.decode(data), !Task.isCancelled else { return }
            previous = picture
            picture = decoded
            frame += 1
        } else if next.image == nil {
            if !next.live, next.kind == view?.kind, picture != nil {
                if next.at == view?.at { view = next.merged(into: view) }
                else { loseSource() }
                return
            }
            picture = nil
            previous = nil
        }
        view = next
    }

    private nonisolated static func decode(_ data: Data) async -> UIImage? {
        await Task.detached(priority: .userInitiated) { UIImage(data: data)?.preparingForDisplay() }.value
    }
}

private struct LiveBadge: View {
    var body: some View {
        Text("Live")
            .font(AuxFont.label)
            .foregroundStyle(.white)
    }
}

/// The live picture as big as the screen allows, still updating; pinch or double-tap to look closer. A Mac window can
/// also be driven from here: Control takes it for the phone (the chat's agent waits), then a tap clicks, a drag drags,
/// two fingers scroll, a long press offers a right-click or double-click, and the keyboard types into it. Done, or
/// Control again, hands it back.
struct RemoteLiveFullScreen: View {
    var feed: LiveFeed
    @State var control: LiveControl
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var zoom: CGFloat = 1
    @GestureState private var pinch: CGFloat = 1
    @State private var pan: CGSize = .zero
    @GestureState private var drag: CGSize = .zero
    @State private var typing = false
    /// A long press's place, for its menu.
    @State private var pressed: CGPoint?

    private var driving: Bool { control.state == .on }
    private var canDrive: Bool { feed.canDrive }

    /// Clamps a zoomed live picture's pan offset so its edges stay within the viewport.
    static func clampedPan(_ proposed: CGSize, scale: CGFloat, viewport: CGSize, picture: CGSize) -> CGSize {
        guard scale > 1, viewport.width > 0, viewport.height > 0, picture.width > 0, picture.height > 0 else { return .zero }
        let fit = min(viewport.width / picture.width, viewport.height / picture.height)
        let maxX = max(0, (picture.width * fit * scale - viewport.width) / 2)
        let maxY = max(0, (picture.height * fit * scale - viewport.height) / 2)
        return CGSize(
            width: min(maxX, max(-maxX, proposed.width)),
            height: min(maxY, max(-maxY, proposed.height))
        )
    }

    var body: some View {
        ZStack(alignment: .top) {
            Color.black.ignoresSafeArea()
            if let picture = feed.picture {
                GeometryReader { geometry in
                    let viewport = geometry.size
                    let effectiveScale = driving ? 1 : min(4, max(1, zoom * pinch))
                    let effectivePan = driving
                        ? .zero
                        : Self.clampedPan(CGSize(width: pan.width + drag.width, height: pan.height + drag.height),
                                          scale: effectiveScale, viewport: viewport, picture: picture.size)
                    LivePicture(feed: feed, fade: reduceMotion ? 0 : (driving ? 0.12 : 0.28))
                        .scaleEffect(effectiveScale)
                        .offset(effectivePan)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .clipped()
                        .contentShape(.rect)
                        .gesture(MagnifyGesture()
                            .updating($pinch) { value, state, _ in state = value.magnification }
                            .onEnded { value in
                                withAnimation(Motion.snappy) {
                                    let nextZoom = min(4, max(1, zoom * value.magnification))
                                    zoom = nextZoom
                                    pan = nextZoom <= 1 ? .zero : Self.clampedPan(pan, scale: nextZoom, viewport: viewport, picture: picture.size)
                                }
                            }, isEnabled: !driving)
                        .simultaneousGesture(DragGesture(minimumDistance: 4)
                            .updating($drag) { value, state, _ in state = value.translation }
                            .onEnded { value in
                                let proposed = CGSize(width: pan.width + value.translation.width, height: pan.height + value.translation.height)
                                withAnimation(Motion.snappy) {
                                    pan = Self.clampedPan(proposed, scale: zoom, viewport: viewport, picture: picture.size)
                                }
                            }, isEnabled: zoom > 1 && !driving)
                        .onTapGesture(count: 2) {
                            guard !driving else { return }
                            withAnimation(Motion.snappy) {
                                zoom = zoom > 1 ? 1 : 2
                                pan = .zero
                            }
                        }
                        .overlay {
                            if driving {
                                LiveControlSurface(control: control, picture: picture.size, typing: $typing) { pressed = $0 }
                            }
                        }
                }
                .padding(.top, 50)
                .ignoresSafeArea(.container, edges: .bottom)
            }
            bar
        }
        .overlay(alignment: .bottom) {
            if let notice = control.notice {
                Text(notice)
                    .font(AuxFont.row)
                    .foregroundStyle(.white)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .glassEffect(.regular, in: .capsule)
                    .padding(.bottom, 24)
                    .padding(.horizontal, 20)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                    .accessibilityAddTraits(.updatesFrequently)
            }
        }
        .animation(reduceMotion ? Motion.fade : Motion.snappy, value: control.notice)
        .animation(reduceMotion ? Motion.fade : Motion.snappy, value: control.state)
        .confirmationDialog("At this place", isPresented: Binding(get: { pressed != nil }, set: { if !$0 { pressed = nil } })) {
            if let at = pressed {
                Button("Right-click") { control.send(.rightClick(at)) }
                Button("Double-click") { control.send(.doubleClick(at)) }
            }
        }
        .onChange(of: control.state) { _, state in
            feed.driving = state == .on
            if state == .on {
                zoom = 1
                pan = .zero
            } else {
                typing = false
            }
        }
        .onChange(of: zoom) { _, next in
            if next <= 1 { pan = .zero }
        }
        .onChange(of: canDrive) { _, available in
            if !available { control.handBack() }
        }
        .onChange(of: control.windowUnavailable) { _, unavailable in
            if unavailable { feed.rejectControl() }
        }
        .onChange(of: feed.view?.width) { updateAspect() }
        .onChange(of: feed.view?.height) { updateAspect() }
        .onAppear(perform: updateAspect)
        .onDisappear {
            control.handBack()
            feed.driving = false
        }
        .preferredColorScheme(.dark)
        .usesFullWidth()
    }

    private var bar: some View {
        let barLayout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
            : AnyLayout(HStackLayout(spacing: 10))
        return barLayout {
            HStack(spacing: 10) {
                if feed.view?.live == true, !driving { LiveBadge() }
                // The app or site alone, beside its kind's icon: the buttons keep their size, and this gives way.
                if let view = feed.view {
                    Label(view.place ?? (view.kind == .browser ? "Browser" : "Your Mac"), systemImage: view.kind == .browser ? "globe" : "macwindow")
                        .labelStyle(TitleWhileDriving(driving: driving))
                        .font(AuxFont.row)
                        .foregroundStyle(.white)
                        .lineLimit(1)
                        .layoutPriority(-1)
                        .accessibilityLabel(RemoteLiveWindow.caption(view))
                }
            }
            if !typeSize.isAccessibilitySize { Spacer(minLength: 0) }
            HStack(spacing: 10) {
                if driving {
                    Button {
                        Haptics.tick()
                        typing.toggle()
                    } label: {
                        Image(systemName: typing ? "keyboard.chevron.compact.down" : "keyboard")
                            .font(.system(size: 15, weight: .medium))
                            .foregroundStyle(.white)
                            .frame(minWidth: 38, minHeight: 34)
                            .padding(.vertical, 4)
                            .glassEffect(.clear.interactive(), in: .circle)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(typing ? "Hide keyboard" : "Type on your Mac")
                }
                if canDrive || control.state != .off {
                    Button {
                        Haptics.tap()
                        if control.state == .off { Task { await control.take() } } else { control.handBack() }
                    } label: {
                        HStack(spacing: 6) {
                            if control.state == .taking {
                                ProgressView().controlSize(.small).tint(.white)
                            } else {
                                Image(systemName: driving ? "hand.tap.fill" : "hand.tap")
                                    .font(.system(size: 13, weight: .semibold))
                            }
                            Text(driving ? "In control" : "Control")
                                .font(AuxFont.row)
                                .lineLimit(1)
                        }
                        .foregroundStyle(driving ? .black : .white)
                        .fixedSize(horizontal: !typeSize.isAccessibilitySize, vertical: true)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 6)
                        .frame(minHeight: 34)
                        .background(driving ? .white : .clear, in: .capsule)
                        .glassEffect(driving ? .identity : .clear.interactive(), in: .capsule)
                    }
                    .buttonStyle(.plain)
                    .disabled(control.state == .taking)
                    .accessibilityLabel(driving ? "Hand back to Aux" : "Control your Mac's window")
                    .accessibilityHint(driving ? "Aux goes on from here." : "Aux waits while you tap, drag and type in it.")
                }
                Button("Done") { dismiss() }
                    .font(AuxFont.row)
                    .foregroundStyle(.white)
                    .lineLimit(1)
                    .fixedSize(horizontal: !typeSize.isAccessibilitySize, vertical: true)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 6)
                    .frame(minHeight: 34)
                    .glassEffect(.clear.interactive(), in: .capsule)
            }
        }
        .padding(.horizontal, 20)
        .padding(.top, 8)
    }

    private func updateAspect() {
        guard let width = feed.view?.width, let height = feed.view?.height, height > 0 else { return }
        control.aspect = Double(width) / Double(height)
    }
}

/// A label's title and icon, or its title alone while the bar also holds the driving controls.
private struct TitleWhileDriving: LabelStyle {
    var driving: Bool

    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 8) {
            if !driving { configuration.icon }
            configuration.title
        }
    }
}
