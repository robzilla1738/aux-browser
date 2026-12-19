import AuxCore
import AuxLink
import SwiftUI

/// Your Mac from the phone: is it there, what's open in each Space, and its agent's chats.
struct MacPanel: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var showsAllChats = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 26) {
                    header
                    if let snapshot = model.macSnapshot {
                        agentCard(snapshot)
                        spaces(snapshot)
                        tabs
                        chats(snapshot)
                    } else if model.link.state == .connected {
                        LoadingSkeleton(.inbox, count: 6).padding(.top, 10)
                    } else {
                        unreachable
                    }
                }
                .padding(.horizontal, 20)
                .padding(.bottom, 30)
            }
            .background { SpaceBackdrop(palette: palette) }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button("Reconnect", systemImage: "arrow.clockwise") { model.link.connect() }
                        Button("Forget This Mac", systemImage: "xmark.circle", role: .destructive) {
                            Haptics.warning()
                            model.forgetMac()
                            dismiss()
                        }
                    } label: {
                        Image(systemName: "ellipsis")
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .refreshable { model.link.connect() }
    }

    private var header: some View {
        HStack(spacing: 14) {
            Image(systemName: "macbook")
                .font(.system(size: 26, weight: .light))
                .foregroundStyle(palette.ink)
                .frame(width: 56, height: 56)
                .glassEffect(.regular, in: .rect(cornerRadius: 18, style: .continuous))
            VStack(alignment: .leading, spacing: 4) {
                Text(model.link.pairedMac?.name ?? "Your Mac")
                    .font(AuxFont.title)
                    .displayTracking()
                    .foregroundStyle(palette.ink)
                HStack(spacing: 6) {
                    LinkStatusDot(state: model.link.statusKind)
                    Text(model.link.statusText)
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                }
            }
            Spacer()
        }
        .padding(.top, 8)
    }

    /// Nothing to show until the Mac answers; the header keeps saying what the link is trying.
    private var unreachable: some View {
        let mac = model.link.pairedMac
        return VStack(alignment: .leading, spacing: 16) {
            Text(mac.map { "Waiting for \($0.name)" } ?? "No Mac paired")
                .font(AuxFont.headline)
                .foregroundStyle(palette.ink)
            Text(mac == nil
                ? "Aux Link pairs with the developer server in tools/aux-link-dev-server. Start it on a Mac, then scan or paste the link it prints."
                : "Aux Link connects to the developer server in tools/aux-link-dev-server. Start it on a Mac on the same network, and this \(Device.kind) connects on its own.")
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
                .fixedSize(horizontal: false, vertical: true)
            Button(mac == nil ? "Pair" : "Try Now") {
                Haptics.tap()
                if mac == nil { model.sheet = .pairing } else { model.link.connect() }
            }
            .buttonStyle(SecondaryButtonStyle())
            .padding(.top, 4)
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular, in: .rect(cornerRadius: 24, style: .continuous))
    }

    /// The Mac's agent, and what it's doing for this device.
    private func agentCard(_ snapshot: LinkSnapshot) -> some View {
        let connected = model.link.state == .connected
        let routed = model.agent.routesToMac
        return Button {
            Haptics.summon()
            model.agent.newChat()
            model.showChat(chatID: nil, prompt: nil)
        } label: {
            HStack(spacing: 14) {
                AgentOrb(look: snapshot.agent.look, size: 40, status: model.macChatStatus)
                VStack(alignment: .leading, spacing: 3) {
                    Text(connected && routed ? "Aux is answering here" : "Aux on your Mac")
                        .font(AuxFont.headline)
                        .foregroundStyle(palette.ink)
                    Text(agentDetail(connected: connected, routed: routed))
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 8)
                Image(systemName: "chevron.forward")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(palette.inkTertiary)
            }
            .padding(16)
            .contentShape(.rect)
        }
        .buttonStyle(.pressable)
        .glassEffect(.regular.tint(palette.accentColor.opacity(connected && routed ? 0.14 : 0)).interactive(), in: .rect(cornerRadius: 24, style: .continuous))
    }

    private func agentDetail(connected: Bool, routed: Bool) -> String {
        guard connected else { return "Your \(Device.kind) uses its own model until your Mac is back." }
        guard routed else { return "This \(Device.kind) is using its own model. Switch in Settings." }
        return model.link.canBrowseOnMac
            ? "Chats, summaries and Browse for me run on your Mac, with its tools and logins."
            : "Chats and summaries run on your Mac, with its tools and memory."
    }

    private func spaces(_ snapshot: LinkSnapshot) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(snapshot.spaces.sorted { $0.order < $1.order }) { space in
                    let active = space.id == model.activeSpace.id
                    Button {
                        model.switchSpace(to: space.id)
                    } label: {
                        HStack(spacing: 6) {
                            SpaceIcon(space: space, palette: model.palette(for: space), size: 16)
                            Text(space.name).font(AuxFont.row)
                        }
                        .foregroundStyle(active ? (palette.isDark ? Brand.night : Brand.paper) : palette.ink)
                        .padding(.horizontal, 14)
                        .frame(height: 36)
                        .background(active ? palette.ink : palette.ink.opacity(0.08), in: .capsule)
                    }
                    .buttonStyle(.pressable)
                }
            }
        }
        .scrollClipDisabled()
    }

    private var tabs: some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionLabel(text: "Open on Mac")
            if model.linkTabs.isEmpty {
                Text("Nothing open in \(model.activeSpace.name).")
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkTertiary)
            } else {
                VStack(spacing: 0) {
                    ForEach(model.linkTabs) { tab in
                        Button {
                            Haptics.open()
                            model.sheet = nil
                            model.open(tab.url)
                        } label: {
                            HStack(spacing: 12) {
                                FaviconView(url: tab.url, size: 24, cornerRadius: 6)
                                    .accessibilityHidden(true)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(tab.title)
                                        .font(AuxFont.row)
                                        .foregroundStyle(palette.ink)
                                        .lineLimit(1)
                                    Text(OmniboxInput.displayHost(tab.url) + " · " + tab.lastActiveAt.formatted(.relative(presentation: .named)))
                                        .font(AuxFont.meta)
                                        .foregroundStyle(palette.inkTertiary)
                                        .lineLimit(1)
                                }
                                Spacer()
                                if tab.isActive {
                                    Text("Active")
                                        .font(AuxFont.label)
                                        .foregroundStyle(palette.accentColor)
                                }
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 11)
                            .frame(minHeight: 44)
                            .contentShape(.rect)
                        }
                        .buttonStyle(.pressable)
                        .accessibilityElement(children: .combine)
                        .accessibilityHint("Opens it here")
                        .contextMenu {
                            Button("Open Here", systemImage: "iphone") {
                                model.sheet = nil
                                model.open(tab.url)
                            }
                            Button("Copy Link", systemImage: "link") { UIPasteboard.general.url = tab.url }
                            Button("Close on Mac", systemImage: "xmark", role: .destructive) {
                                Haptics.close()
                                Task { try? await model.link.closeTab(id: tab.id) }
                            }
                        }
                        if tab.id != model.linkTabs.last?.id {
                            Divider().overlay(palette.hairline).padding(.leading, 50)
                        }
                    }
                }
                .background(palette.card, in: .rect(cornerRadius: 22, style: .continuous))
            }
        }
    }

    private func chats(_ snapshot: LinkSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionLabel(text: "Aux's chats")
            if snapshot.chats.isEmpty {
                Text("No chats on your Mac yet.")
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkTertiary)
            } else {
                VStack(spacing: 0) {
                    ForEach(snapshot.chats.sorted { $0.updatedAt > $1.updatedAt }.prefix(showsAllChats ? Int.max : 8)) { chat in
                        Button {
                            Task {
                                await model.agent.openMac(chat)
                                model.showChat(chatID: chat.id, prompt: nil)
                            }
                        } label: {
                            HStack(spacing: 12) {
                                ChatStatusIndicator(status: chat.status)
                                Text(chat.title)
                                    .font(AuxFont.row)
                                    .foregroundStyle(palette.ink)
                                    .lineLimit(1)
                                Spacer()
                                Text(chat.updatedAt.formatted(.relative(presentation: .named)))
                                    .font(AuxFont.meta)
                                    .foregroundStyle(palette.inkTertiary)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 12)
                            .contentShape(.rect)
                        }
                        .buttonStyle(.pressable)
                    }
                }
                .background(palette.card, in: .rect(cornerRadius: 22, style: .continuous))
                if snapshot.chats.count > 8 {
                    Button(showsAllChats ? "Show Fewer" : "Show All \(snapshot.chats.count)") {
                        Haptics.tap()
                        withAnimation(Motion.snappy) { showsAllChats.toggle() }
                    }
                    .font(AuxFont.row)
                    .foregroundStyle(palette.inkSecondary)
                    .frame(maxWidth: .infinity, minHeight: 44)
                }
            }
        }
    }
}

/// Desktop's chat indicators: a spinning ring, an amber dot, an accent dot.
struct ChatStatusIndicator: View {
    var status: ChatStatus
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var spin = false

    var body: some View {
        Group {
            switch status {
            case .working:
                Circle()
                    .trim(from: 0, to: 0.7)
                    .stroke(palette.ink, style: StrokeStyle(lineWidth: 2, lineCap: .round))
                    .rotationEffect(.degrees(spin ? 360 : 0))
                    .onAppear {
                        guard !reduceMotion else { return }
                        withAnimation(.linear(duration: 1).repeatForever(autoreverses: false)) { spin = true }
                    }
            case .needsApproval:
                Circle().fill(Brand.amber).padding(3)
            case .unread:
                Circle().fill(palette.accentColor).padding(3)
            case .idle:
                Image(systemName: "bubble.left").font(.system(size: 12)).foregroundStyle(palette.inkTertiary)
            }
        }
        .frame(width: 14, height: 14)
    }
}

extension LinkClient {
    var statusKind: LinkStatusKind {
        switch state {
        case .unpaired: .unpaired
        case .connecting: .connecting
        case .connected: .connected
        case .offline: .offline
        }
    }

    var statusText: String {
        switch state {
        case .unpaired: "Not paired"
        case .connecting(let host): "Connecting via \(host)…"
        case .connected: "Connected"
        case .offline(let reason): reason
        }
    }
}

extension AppModel {
    /// The most urgent status across the Mac agent's chats, for the orb's badge.
    var macChatStatus: ChatStatus {
        let statuses = macSnapshot?.chats.map(\.status) ?? []
        if statuses.contains(.needsApproval) { return .needsApproval }
        if statuses.contains(.unread) { return .unread }
        return .idle
    }
}
