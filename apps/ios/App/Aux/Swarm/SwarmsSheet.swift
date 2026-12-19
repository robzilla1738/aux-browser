import AuxCore
import AuxRemote
import SwiftUI

/// Swarms on the Mac: each a task run as a team of agents on one board. Cards for the ones at work and the ones done,
/// New Swarm to start one, and each opens to its board. Archived swarms sit behind a second tab until brought back.
struct SwarmsSheet: View {
    var focus: String?

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var path: [String] = []
    @State private var starting = Self.startsOpen
    @State private var renaming: SwarmSummary?
    @State private var renameText = ""
    @State private var stopping: SwarmSummary?
    @State private var focused = false
    @State private var shelf = Self.firstShelf

    enum Shelf: Hashable { case inUse, archived }

    private var store: SwarmStore { model.swarm }

    /// In use, or in Debug builds the archived ones when launched with `-AuxSwarmShelf archived`.
    private static var firstShelf: Shelf {
        #if DEBUG
        if UserDefaults.standard.string(forKey: "AuxSwarmShelf") == "archived" { return .archived }
        #endif
        return .inUse
    }

    /// In Debug builds `-AuxSwarmDemo new` opens New Swarm over the list.
    private static var startsOpen: Bool {
        #if DEBUG
        return UserDefaults.standard.string(forKey: "AuxSwarmDemo") == "new"
        #else
        return false
        #endif
    }

    var body: some View {
        NavigationStack(path: $path) {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    content
                }
                .frame(maxWidth: Layout.panel, alignment: .leading)
                .padding(.horizontal, 20)
                .padding(.top, 8)
                .padding(.bottom, 28)
                .frame(maxWidth: .infinity)
            }
            .scrollEdgeEffectStyle(.soft, for: .vertical)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationTitle("Swarms")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(role: .close) { dismiss() }
                }
                if canStart {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("New Swarm", systemImage: "plus") {
                            Haptics.open()
                            starting = true
                        }
                        .accessibilityLabel("New Swarm")
                    }
                }
            }
            .navigationDestination(for: String.self) { id in
                SwarmBoardView(swarmID: id)
            }
            .onChange(of: store.archived.isEmpty) { _, empty in
                if empty { shelf = .inUse }
            }
            .animation(Motion.snappy, value: store.problem)
            .refreshable { await store.refreshList() }
            .task { await store.refreshList() }
            .task { await store.follow() }
            .onAppear {
                guard !focused else { return }
                focused = true
                if let focus { path = [focus] }
            }
        }
        .sheet(isPresented: $starting) {
            StartSwarmSheet { result in
                starting = false
                path = [result.swarmID]
            }
            .environment(model)
            .environment(\.palette, palette)
        }
        .alert("Rename Swarm", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("Title", text: $renameText)
                .onChange(of: renameText) { _, text in
                    if text.count > SwarmStore.titleLimit { renameText = String(text.prefix(SwarmStore.titleLimit)) }
                }
            Button("Cancel", role: .cancel) {}
            Button("Rename") {
                if let swarm = renaming { Task { await store.rename(swarm.id, to: renameText) } }
            }
        }
        .confirmationDialog("Stop every member of “\(stopping?.title ?? "this swarm")”?",
                            isPresented: Binding(get: { stopping != nil }, set: { if !$0 { stopping = nil } }),
                            titleVisibility: .visible) {
            Button("Stop All", role: .destructive) {
                if let swarm = stopping { Task { await store.stopAll(swarm.id) } }
            }
        } message: {
            Text("Each member's run stops on \(store.macName). A post that names one wakes it again.")
        }
        .presentationDetents([.large])
        .presentationSizing(.page)
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
    }

    private var canStart: Bool {
        store.isDemo || (model.remote.isReady && store.listState != .unsupported)
    }

    @ViewBuilder private var content: some View {
        if !store.reachesMacs {
            notice("macbook.and.iphone", "Connect your Mac to run swarms. A swarm is one task done by a team of agents on your Mac, all talking on one board you can follow from here.")
        } else if !store.isDemo, !model.remote.isReady, store.swarms.isEmpty {
            notice("moon", "\(store.macName) isn’t reachable right now. Its swarms show here when it is.")
        } else {
            switch store.listState {
            case .unsupported:
                notice("arrow.down.circle", "Update Aux on \(store.macName) to run swarms from here.")
            case .failed(let message) where store.swarms.isEmpty:
                notice("exclamationmark.triangle", message)
            case .idle where store.swarms.isEmpty, .loading where store.swarms.isEmpty:
                LoadingSkeleton(.rows, count: 5)
                    .padding(.top, 8)
                    .accessibilityLabel("Loading swarms from \(store.macName)")
            default:
                if let problem = store.problem {
                    SwarmProblemBanner(text: problem) { store.problem = nil }
                }
                if !store.archived.isEmpty {
                    SegmentedChips(title: "Show", selection: $shelf.animation(Motion.snappy),
                                   options: [(value: .inUse, label: "In Use"), (value: .archived, label: "Archived \(store.archived.count)")])
                        .onChange(of: shelf) { Haptics.tick() }
                }
                if shelf == .archived, !store.archived.isEmpty {
                    archivedList
                } else if store.swarms.isEmpty {
                    emptyState
                } else {
                    list
                }
            }
        }
    }

    @ViewBuilder private var list: some View {
        let active = store.swarms.filter { $0.status == .working || ($0.status == .waiting && !$0.done) }
        let earlier = store.swarms.filter { !active.map(\.id).contains($0.id) }
        if !active.isEmpty {
            SectionLabel(text: "At work")
            VStack(spacing: 12) {
                ForEach(active) { card($0) }
            }
        }
        if !earlier.isEmpty {
            SectionLabel(text: "Earlier")
                .padding(.top, active.isEmpty ? 0 : 8)
            VStack(spacing: 12) {
                ForEach(earlier) { card($0) }
            }
        }
        Text("Type /swarm and a task in any Mac chat to make that chat the coordinator.")
            .font(AuxFont.meta)
            .foregroundStyle(palette.inkTertiary)
            .padding(.top, 6)
    }

    @ViewBuilder private var archivedList: some View {
        VStack(spacing: 12) {
            ForEach(store.archived) { card($0) }
        }
        Text("Archived swarms are stopped and kept. Bring one back to see it in use again; its members stay asleep until you message the coordinator.")
            .font(AuxFont.meta)
            .foregroundStyle(palette.inkTertiary)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.top, 6)
    }

    private func card(_ swarm: SwarmSummary) -> some View {
        let archived = swarm.isArchived
        return SwarmSwipeRow(label: archived ? "Unarchive" : "Archive", symbol: archived ? "tray.and.arrow.up" : "archivebox") {
            Task { await archived ? store.unarchive(swarm.id) : store.archive(swarm.id) }
        } content: {
            NavigationLink(value: swarm.id) {
                SwarmCard(swarm: swarm, members: store.details[swarm.id]?.members ?? [], unread: store.unreadCount(swarm.id))
            }
            .buttonStyle(.pressable)
        }
        .contextMenu {
            Button("Open Coordinator Chat", systemImage: "bubble.left.and.text.bubble.right") {
                Task { await model.openSwarmChat(swarm.coordinatorID) }
            }
            Button("Rename…", systemImage: "pencil") {
                renameText = swarm.title
                renaming = swarm
            }
            if archived {
                Button("Unarchive", systemImage: "tray.and.arrow.up") { Task { await store.unarchive(swarm.id) } }
            } else {
                Button("Archive", systemImage: "archivebox") { Task { await store.archive(swarm.id) } }
            }
            if swarm.counts.working + swarm.counts.waiting > 0, !archived {
                Divider()
                Button("Stop All…", systemImage: "stop.circle", role: .destructive) { stopping = swarm }
            }
        }
    }

    private var emptyState: some View {
        VStack(spacing: 18) {
            SwarmHeroMark()
                .frame(width: 150, height: 110)
                .padding(.top, 24)
            VStack(spacing: 8) {
                Text("Run a task as a team")
                    .font(AuxFont.display)
                    .displayTracking()
                    .foregroundStyle(palette.ink)
                    .multilineTextAlignment(.center)
                Text("A coordinator splits the work, adds workers with the whole Aux toolset, and they report on one board with channels and @mentions. Members with nothing to do rest for free until a post names them.")
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if canStart {
                Button {
                    Haptics.open()
                    starting = true
                } label: {
                    Label("Start a Swarm", systemImage: "person.3.fill")
                }
                .buttonStyle(PrimaryButtonStyle())
                .padding(.top, 4)
            }
            Text("Or type /swarm and a task in any Mac chat.")
                .font(AuxFont.meta)
                .foregroundStyle(palette.inkTertiary)
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 8)
    }

    private func notice(_ symbol: String, _ text: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: symbol)
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(palette.inkSecondary)
                .accessibilityHidden(true)
            Text(text)
                .font(AuxFont.callout)
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(16)
        .workspaceCard()
    }
}

/// One swarm as a card: its title and state, who's in it and what they're doing, and the last thing said.
struct SwarmCard: View {
    var swarm: SwarmSummary
    var members: [SwarmMember]
    var unread: Int
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Text(swarm.title)
                    .font(AuxFont.headline)
                    .foregroundStyle(palette.ink)
                    .multilineTextAlignment(.leading)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                SwarmStatusPill(status: swarm.status)
            }
            if let last = swarm.lastMessage, !last.isQuiet {
                HStack(alignment: .top, spacing: 8) {
                    if last.kind != .system {
                        SwarmAvatar(name: last.kind == .user ? "you" : last.agent, size: 20)
                            .padding(.top, 1)
                    }
                    Text(preview(last))
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                        .lineLimit(typeSize.isAccessibilitySize ? 4 : 2)
                        .multilineTextAlignment(.leading)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            footer
        }
        .padding(.horizontal, 22)
        .padding(.vertical, 18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .workspaceCard(cornerRadius: 22)
        .contentShape(.rect(cornerRadius: 22))
        .accessibilityElement(children: .combine)
        .accessibilityValue(accessibilityValue)
        .accessibilityHint("Opens its board")
    }

    private func preview(_ last: SwarmMessage) -> AttributedString {
        if last.kind == .system {
            var line = AttributedString(last.text)
            line.foregroundColor = palette.inkTertiary
            return line
        }
        let mine = last.kind == .user
        var name = AttributedString(mine ? "You" : last.agent)
        name.font = AuxFont.row
        name.foregroundColor = mine ? palette.ink : SwarmTint.text(for: last.agent, on: palette)
        var words = SwarmRichText.attributed(last.text, palette: palette)
        words.link = nil
        return name + AttributedString("  ") + words
    }

    @ViewBuilder private var footer: some View {
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
            : AnyLayout(HStackLayout(spacing: 10))
        layout {
            if !members.isEmpty {
                SwarmAvatarStack(members: members.filter { $0.role != .narrator && $0.role != .monitor }, limit: 5, size: 24)
            }
            Text(meta)
                .font(AuxFont.meta)
                .monospacedDigit()
                .foregroundStyle(palette.inkTertiary)
                .lineLimit(typeSize.isAccessibilitySize ? 3 : 2)
                .fixedSize(horizontal: false, vertical: true)
            if !typeSize.isAccessibilitySize { Spacer(minLength: 0) }
            if unread > 0 {
                Text(unread > 99 ? "99+ new" : "\(unread) new")
                    .font(AuxFont.label)
                    .monospacedDigit()
                    .foregroundStyle(Brand.unread(isDark: palette.isDark))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Brand.unread(isDark: palette.isDark).opacity(0.12), in: .capsule)
            }
        }
    }

    private var meta: String {
        var parts: [String] = []
        let counts = swarm.counts
        if counts.working > 0 { parts.append("\(counts.working) working") }
        if counts.waiting > 0 { parts.append("\(counts.waiting) waiting") }
        if counts.stopped > 0 { parts.append("\(counts.stopped) stopped") }
        if parts.isEmpty { parts.append(counts.total == 1 ? "1 member" : "\(counts.total) members") }
        if let folder = swarm.folderName { parts.append(folder) }
        if let updated = swarm.updatedAt { parts.append(SwarmAgo.text(updated)) }
        return parts.joined(separator: " · ")
    }

    private var accessibilityValue: String {
        var parts = [swarm.status.label, meta]
        if unread > 0 { parts.append("\(unread) new posts") }
        return parts.joined(separator: ", ")
    }
}

/// Small orbs joined by lines, for the empty screen: the coordinator in the middle, its team around it.
struct SwarmHeroMark: View {
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 30, paused: reduceMotion)) { context in
            Canvas { canvas, size in
                let t = reduceMotion ? 0 : context.date.timeIntervalSinceReferenceDate
                let center = CGPoint(x: size.width / 2, y: size.height / 2)
                let names = ["designer", "copy", "a11y", "tests", "parser"]
                let radius = min(size.width, size.height) * 0.4
                var points: [CGPoint] = []
                for (index, _) in names.enumerated() {
                    let angle = Double(index) / Double(names.count) * 2 * .pi - .pi / 2 + t * 0.12
                    points.append(CGPoint(x: center.x + cos(angle) * radius * 1.25, y: center.y + sin(angle) * radius))
                }
                for (index, point) in points.enumerated() {
                    var line = Path()
                    line.move(to: center)
                    line.addLine(to: point)
                    let phase = (t * 0.8 + Double(index) * 0.37).truncatingRemainder(dividingBy: 1)
                    canvas.stroke(line, with: .color(palette.ink.opacity(0.14)), lineWidth: 1.2)
                    let dot = CGPoint(x: center.x + (point.x - center.x) * phase, y: center.y + (point.y - center.y) * phase)
                    canvas.fill(Path(ellipseIn: CGRect(x: dot.x - 1.6, y: dot.y - 1.6, width: 3.2, height: 3.2)),
                                with: .color(palette.ink.opacity(reduceMotion ? 0 : 0.5)))
                }
                for (index, point) in points.enumerated() {
                    let r: CGFloat = 9
                    canvas.fill(Path(ellipseIn: CGRect(x: point.x - r, y: point.y - r, width: r * 2, height: r * 2)),
                                with: .color(SwarmTint.fill(for: names[index])))
                }
                let r: CGFloat = 15
                canvas.fill(Path(ellipseIn: CGRect(x: center.x - r, y: center.y - r, width: r * 2, height: r * 2)),
                            with: .color(SwarmTint.fill(for: "coordinator")))
                canvas.stroke(Path(ellipseIn: CGRect(x: center.x - r - 4, y: center.y - r - 4, width: r * 2 + 8, height: r * 2 + 8)),
                              with: .color(SwarmTone.workingFill(palette).opacity(0.5)), lineWidth: 1.5)
            }
        }
        .accessibilityHidden(true)
    }
}

/// New Swarm: the task, and which chat leads it.
struct StartSwarmSheet: View {
    var onStarted: (SwarmStartResult) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @FocusState private var taskFocused: Bool
    @State private var task = ""
    @State private var title = ""
    @State private var coordinator: String?
    @State private var sending = false
    @State private var problem: String?

    private var trimmed: String { task.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var chats: [RemoteSession] {
        model.remote.sessions.filter { $0.archivedAt == nil && $0.parentID == nil }.prefix(30).map { $0 }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    VStack(alignment: .leading, spacing: 8) {
                        SectionLabel(text: "Task")
                        TextField("What should the team do?", text: $task, prompt: palette.prompt("What should the team do?"), axis: .vertical)
                            .font(AuxFont.body)
                            .foregroundStyle(palette.ink)
                            .lineLimit(4...12)
                            .focused($taskFocused)
                            .padding(16)
                            .workspaceCard(cornerRadius: 20)
                        Text("The coordinator splits it up, adds workers on \(model.swarm.macName) and reports back on the board. To steer it, message the coordinator in its chat.")
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkTertiary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        SectionLabel(text: "Title (optional)")
                        TextField("Named from the task", text: $title, prompt: palette.prompt("Named from the task"))
                            .onChange(of: title) { _, text in
                                if text.count > SwarmStore.titleLimit { title = String(text.prefix(SwarmStore.titleLimit)) }
                            }
                            .font(AuxFont.body)
                            .foregroundStyle(palette.ink)
                            .padding(.horizontal, 16)
                            .frame(minHeight: 50)
                            .workspaceCard(cornerRadius: 16)
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        SectionLabel(text: "Coordinator")
                        VStack(spacing: 0) {
                            coordinatorRow(nil, title: "A new chat", detail: "Started on \(model.swarm.macName) for this swarm", symbol: "plus.bubble")
                            ForEach(chats.prefix(8)) { chat in
                                Divider().overlay(palette.hairline).padding(.leading, 52)
                                coordinatorRow(chat.id, title: chat.displayTitle, detail: model.remote.project(chat.projectID)?.name,
                                               symbol: "bubble.left.and.text.bubble.right")
                            }
                        }
                        .workspaceCard(cornerRadius: 20)
                        Text("The chat keeps its model, folder and access. Workers run on its model unless the coordinator picks another.")
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkTertiary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if let problem {
                        Label(problem, systemImage: "exclamationmark.triangle")
                            .font(AuxFont.callout)
                            .foregroundStyle(SwarmTone.warning(palette))
                    }
                    if !trimmed.isEmpty {
                        Button {
                            Task { await start() }
                        } label: {
                            if sending {
                                ProgressView().tint(palette.isDark ? Brand.night : Brand.paper)
                            } else {
                                Label("Start Swarm", systemImage: "person.3.fill")
                            }
                        }
                        .buttonStyle(PrimaryButtonStyle())
                        .disabled(sending)
                        .motionTransition(.scale(scale: 0.96).combined(with: .opacity))
                    }
                }
                .frame(maxWidth: Layout.panel, alignment: .leading)
                .padding(.horizontal, 20)
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity)
                .animation(Motion.snappy, value: trimmed.isEmpty)
            }
            .scrollDismissesKeyboard(.interactively)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationTitle("New Swarm")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(role: .close) { dismiss() }
                }
            }
            .onAppear { taskFocused = true }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
    }

    private func coordinatorRow(_ id: String?, title: String, detail: String?, symbol: String) -> some View {
        let selected = coordinator == id
        return Button {
            Haptics.tick()
            withAnimation(Motion.snappy) { coordinator = id }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: symbol)
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(palette.inkSecondary)
                    .frame(width: 28)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(AuxFont.row)
                        .foregroundStyle(palette.ink)
                        .lineLimit(2)
                    if let detail {
                        Text(detail)
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkTertiary)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 0)
                if selected {
                    Image(systemName: "checkmark")
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(palette.ink)
                        .motionTransition(.scale.combined(with: .opacity))
                }
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 54)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func start() async {
        guard !trimmed.isEmpty, !sending else { return }
        sending = true
        problem = nil
        defer { sending = false }
        do {
            let result = try await model.swarm.start(prompt: trimmed, sessionID: coordinator, title: title)
            dismiss()
            onStarted(result)
        } catch {
            Haptics.error()
            problem = error.localizedDescription
        }
    }
}

/// Swarms at work, above the Mac's chats.
struct SwarmHomeSection: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let store = model.swarm
        VStack(alignment: .leading, spacing: 10) {
            SectionLabel(text: "Swarms", trailing: "All", action: { model.openSwarms() })
            ForEach(store.activeSwarms.prefix(3)) { swarm in
                Button {
                    model.openSwarms(swarm.id)
                } label: {
                    SwarmCard(swarm: swarm, members: store.details[swarm.id]?.members ?? [], unread: store.unreadCount(swarm.id))
                }
                .buttonStyle(.pressable)
            }
        }
    }
}

/// A card with one action behind it: swipe left to show it, or keep going to run it. VoiceOver offers it as an action.
struct SwarmSwipeRow<Content: View>: View {
    var label: String
    var symbol: String
    var action: () -> Void
    @ViewBuilder var content: () -> Content

    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var offset: CGFloat = 0
    /// Where the card rested when this drag began: shut, or open on the action.
    @State private var rest: CGFloat = 0

    private let revealWidth: CGFloat = 102
    private let triggerWidth: CGFloat = 170

    var body: some View {
        ZStack(alignment: .trailing) {
            if offset < -2 {
                Button(action: run) {
                    VStack(spacing: 4) {
                        Image(systemName: symbol).font(.system(size: 17, weight: .semibold))
                        Text(label).font(AuxFont.label.weight(.medium))
                    }
                    .foregroundStyle(palette.ink)
                    .frame(width: max(revealWidth - 10, -offset - 10))
                    .frame(maxHeight: .infinity)
                    .background(palette.ink.opacity(palette.isDark ? 0.14 : 0.08), in: .rect(cornerRadius: 22, style: .continuous))
                }
                .buttonStyle(.plain)
                .transition(.opacity)
            }
            content()
                .offset(x: offset)
                .overlay {
                    // While the action shows, a tap on the card puts it back instead of opening it.
                    if offset != 0 {
                        Color.clear.contentShape(.rect).offset(x: offset).onTapGesture { snap(to: 0) }
                    }
                }
                .simultaneousGesture(
                    DragGesture(minimumDistance: 24)
                        .onChanged { value in
                            let dx = value.translation.width, dy = value.translation.height
                            guard abs(dx) > abs(dy) * 1.4 || offset != 0 else { return }
                            offset = max(-200, min(0, rest + dx))
                        }
                        .onEnded { value in
                            let x = rest + value.translation.width
                            if x <= -triggerWidth { run() } else { snap(to: x <= -revealWidth * 0.6 ? -revealWidth : 0) }
                        }
                )
        }
        .accessibilityAction(named: label, action)
    }

    private func run() {
        snap(to: 0)
        action()
    }

    private func snap(to target: CGFloat) {
        rest = target
        withAnimation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion)) { offset = target }
    }
}
