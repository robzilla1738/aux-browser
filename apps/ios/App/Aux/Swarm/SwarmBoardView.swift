import AuxCore
import AuxRemote
import SwiftUI

/// One swarm: who's in it, what they're saying and where it stands. Feed is the board itself; Members, Overview and
/// Graph are other ways in to the same posts, and a tap on a post number anywhere comes back to it in the feed.
struct SwarmBoardView: View {
    var swarmID: String

    enum Tab: String, Hashable, CaseIterable {
        case feed, members, overview, graph

        var label: String {
            switch self {
            case .feed: "Feed"
            case .members: "Members"
            case .overview: "Overview"
            case .graph: "Graph"
            }
        }
    }

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var tab: Tab = Self.firstTab
    @State private var jump: Int?
    @State private var confirmingStop = false
    @State private var renaming = false
    @State private var renameText = ""
    @State private var addingWorker = false

    /// Feed, or in Debug builds the view `-AuxSwarmTab members|overview|graph` names.
    private static var firstTab: Tab {
        #if DEBUG
        if let name = UserDefaults.standard.string(forKey: "AuxSwarmTab"), let tab = Tab(rawValue: name) { return tab }
        #endif
        return .feed
    }

    private var store: SwarmStore { model.swarm }
    private var detail: SwarmDetail? { store.details[swarmID] }
    private var summary: SwarmSummary? { detail?.summary ?? store.summary(swarmID) }

    var body: some View {
        VStack(spacing: 0) {
            FitOrScroll {
                VStack(spacing: 0) {
                    header
                    if let pressure = detail?.storagePressure {
                        SwarmStoragePressureBanner(pressure: pressure)
                            .frame(maxWidth: Layout.panel)
                            .padding(.horizontal, 20)
                            .padding(.bottom, 10)
                            .frame(maxWidth: .infinity)
                    }
                }
            }
            Group {
                switch tab {
                case .feed: SwarmFeedView(swarmID: swarmID, jump: $jump)
                case .members: SwarmMembersView(swarmID: swarmID, show: { show($0) })
                case .overview: SwarmOverviewView(swarmID: swarmID, show: { show($0) })
                case .graph: SwarmGraphView(swarmID: swarmID, show: { show($0) })
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .transition(.opacity)
        }
        .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: tab)
        .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: detail?.storagePressure)
        .overlay(alignment: .top) {
            if let problem = store.problem {
                SwarmProblemBanner(text: problem) { store.problem = nil }
                    .padding(.horizontal, 16)
                    .padding(.top, 4)
                    .frame(maxWidth: Layout.panel)
            }
        }
        .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: store.problem)
        .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
        .navigationTitle(summary?.title ?? "Swarm")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("Add worker", systemImage: "person.badge.plus") { addingWorker = true }
                    .disabled(summary == nil || summary?.isArchived == true)
            }
            ToolbarItem(placement: .topBarTrailing) { menu }
        }
        .sheet(isPresented: $addingWorker) {
            SwarmAddWorkerSheet(swarmID: swarmID)
                .environment(\.palette, palette)
        }
        .task(id: swarmID) { await store.open(swarmID) }
        #if DEBUG
        .task {
            guard store.isDemo, UserDefaults.standard.bool(forKey: "AuxSwarmAddWorkerDemo") else { return }
            try? await Task.sleep(for: .milliseconds(900))
            if !Task.isCancelled { addingWorker = true }
        }
        #endif
        .onDisappear { store.close(swarmID) }
        .alert("Rename Swarm", isPresented: $renaming) {
            TextField("Title", text: $renameText)
                .onChange(of: renameText) { _, text in
                    if text.count > SwarmStore.titleLimit { renameText = String(text.prefix(SwarmStore.titleLimit)) }
                }
            Button("Cancel", role: .cancel) {}
            Button("Rename") { Task { await store.rename(swarmID, to: renameText) } }
        }
        .confirmationDialog("Stop every member?", isPresented: $confirmingStop, titleVisibility: .visible) {
            Button("Stop All", role: .destructive) { Task { await store.stopAll(swarmID) } }
        } message: {
            Text("Each member's run stops on \(store.macName). Nobody is removed, and a post that names a member wakes it again.")
        }
    }

    /// Sends a tap on a post, member or channel from another tab back to the feed.
    private func show(_ target: SwarmRichText.Target) {
        Haptics.tap()
        var filter = store.filter(swarmID)
        switch target {
        case .post(let seq):
            filter = SwarmStore.Filter()
            jump = seq
        case .member(let name):
            filter.member = name
        case .channel(let name):
            filter.channel = name
        }
        store.setFilter(filter, for: swarmID)
        tab = .feed
    }

    // MARK: Header

    private var header: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let summary {
                let layout = typeSize.isAccessibilitySize
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
                    : AnyLayout(HStackLayout(spacing: 10))
                layout {
                    SwarmStatusPill(status: summary.status)
                    if summary.isArchived { SwarmRoleBadge("Archived") }
                    if let members = detail?.members, !members.isEmpty {
                        SwarmAvatarStack(members: members.filter { $0.role != .narrator && $0.role != .monitor }, limit: 4, size: 24)
                    }
                    Text(counts(summary))
                        .font(AuxFont.meta)
                        .monospacedDigit()
                        .foregroundStyle(palette.inkTertiary)
                        .lineLimit(typeSize.isAccessibilitySize ? 3 : 2)
                        .fixedSize(horizontal: false, vertical: true)
                    if !typeSize.isAccessibilitySize { Spacer(minLength: 0) }
                    liveDot
                }
            }
            SegmentedChips(title: "Show", selection: $tab.animation(Motion.snappy),
                           options: Tab.allCases.map { (value: $0, label: $0.label) })
        }
        .frame(maxWidth: Layout.panel, alignment: .leading)
        .padding(.horizontal, 20)
        .padding(.top, 4)
        .padding(.bottom, 10)
        .frame(maxWidth: .infinity)
        .onChange(of: tab) { Haptics.tick() }
    }

    @ViewBuilder private var liveDot: some View {
        if store.isDemo || store.feed == .live {
            HStack(spacing: 5) {
                SwarmStateDot(state: .working, size: 6)
                Text("Live")
                    .font(AuxFont.label)
                    .foregroundStyle(palette.inkTertiary)
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel("Updating live")
        }
    }

    private func counts(_ summary: SwarmSummary) -> String {
        let counts = detail.map { SwarmCounts(members: $0.members) } ?? summary.counts
        var parts: [String] = []
        if counts.working > 0 { parts.append("\(counts.working) working") }
        if counts.waiting > 0 { parts.append("\(counts.waiting) waiting") }
        if counts.stopped > 0 { parts.append("\(counts.stopped) stopped") }
        if parts.isEmpty { parts.append(counts.live == 1 ? "1 member" : "\(counts.live) members") }
        return parts.joined(separator: " · ")
    }

    private var menu: some View {
        Menu {
            if let coordinator = summary?.coordinatorID {
                Button("Open Coordinator Chat", systemImage: "bubble.left.and.text.bubble.right") {
                    Task { await model.openSwarmChat(coordinator) }
                }
            }
            Button("Rename…", systemImage: "pencil") {
                renameText = summary?.title ?? ""
                renaming = true
            }
            Button("Refresh", systemImage: "arrow.clockwise") {
                Task {
                    await store.refreshDetail(swarmID)
                    await store.refreshTail(swarmID)
                }
            }
            if let summary {
                if summary.isArchived {
                    Button("Unarchive", systemImage: "tray.and.arrow.up") { Task { await store.unarchive(swarmID) } }
                } else {
                    Button("Archive", systemImage: "archivebox") { Task { await store.archive(swarmID) } }
                }
            }
            if let counts = detail.map({ SwarmCounts(members: $0.members) }), counts.working + counts.waiting > 0, summary?.isArchived != true {
                Divider()
                Button("Stop All…", systemImage: "stop.circle", role: .destructive) {
                    Haptics.warning()
                    confirmingStop = true
                }
            }
        } label: {
            Image(systemName: "ellipsis")
                .accessibilityLabel("More")
        }
    }
}
