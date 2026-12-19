import AuxCore
import AuxLink
import AuxRemote
import SwiftUI

/// Every routine, on this phone and on the Mac, with what each found last.
struct RoutinesSheet: View {
    var focus: UUID?

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var path: [RoutineLink] = []
    @State private var editing: RoutineDraft?
    @State private var creatingChat = false
    @State private var showsHeartbeat = false
    @State private var triggersRoutine: RemoteRoutine?

    var body: some View {
        let runner = model.routines
        let remoteRoutines = model.remote.reachesMacs ? model.remote.macRoutines : []
        let isEmpty = model.routineList.isEmpty && runner.macRoutines.isEmpty && remoteRoutines.isEmpty
        NavigationStack(path: $path) {
            ScrollView {
                VStack(alignment: .leading, spacing: 26) {
                    RoutineHeader(symbol: "clock.badge.checkmark", title: "Routines", subtitle: isEmpty ? "Nothing scheduled yet" : summary)
                    if model.remote.canPrepareChat, !model.remote.isDemo {
                        Button {
                            creatingChat = true
                            Task {
                                defer { creatingChat = false }
                                await model.setupOnMac("Help me set up a routine in this chat. Start by asking what I want it to do. Ask for any missing details one at a time in plain chat. Let me customize the schedule, instructions, access and notifications.")
                            }
                        } label: {
                            HStack {
                                Label("Set up in chat", systemImage: "bubble.left.and.text.bubble.right")
                                Spacer()
                                if creatingChat { ProgressView() }
                                else { Image(systemName: "chevron.forward").foregroundStyle(palette.inkTertiary) }
                            }
                            .font(AuxFont.row)
                            .padding(16)
                            .background(palette.ink.opacity(0.06), in: .rect(cornerRadius: 20))
                        }
                        .foregroundStyle(palette.ink)
                        .disabled(creatingChat)
                    }
                    if model.remote.reachesMacs {
                        Button {
                            Haptics.open()
                            showsHeartbeat = true
                        } label: {
                            HStack(spacing: 12) {
                                Image(systemName: "heart.text.square")
                                    .font(.system(size: 15, weight: .medium))
                                    .foregroundStyle(palette.ink)
                                    .frame(width: 36, height: 36)
                                    .background(palette.ink.opacity(palette.isDark ? 0.1 : 0.07), in: .rect(cornerRadius: 11, style: .continuous))
                                    .accessibilityHidden(true)
                                VStack(alignment: .leading, spacing: 3) {
                                    Text("Heartbeat")
                                        .font(AuxFont.row)
                                        .foregroundStyle(palette.ink)
                                    Text("Periodic workspace checklist (HEARTBEAT.md)")
                                        .font(AuxFont.meta)
                                        .foregroundStyle(palette.inkTertiary)
                                        .multilineTextAlignment(.leading)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                Spacer(minLength: 8)
                                RowChevron()
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 13)
                            .background(palette.card, in: .rect(cornerRadius: 22, style: .continuous))
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                    }
                    if isEmpty {
                        RoutineStarters { editing = $0 }
                    } else {
                        if !model.routineList.isEmpty {
                            group(Device.isPad ? "On this iPad" : "On this iPhone") {
                                ForEach(model.routineList) { routine in
                                    NavigationLink(value: RoutineLink.phone(routine.id)) {
                                        RoutineRow(routine: routine)
                                    }
                                    .buttonStyle(.plain)
                                    .contextMenu { phoneMenu(routine) }
                                    if routine.id != model.routineList.last?.id { RowDivider() }
                                }
                            }
                        }
                        if !runner.macRoutines.isEmpty {
                            group("On \(model.link.pairedMac?.name ?? "your Mac")") {
                                ForEach(runner.macRoutines) { routine in
                                    NavigationLink(value: RoutineLink.mac(routine.id)) {
                                        MacRoutineRow(routine: routine)
                                    }
                                    .buttonStyle(.plain)
                                    .contextMenu { macMenu(routine) }
                                    if routine.id != runner.macRoutines.last?.id { RowDivider() }
                                }
                            }
                        }
                        if !remoteRoutines.isEmpty {
                            group("On \(model.remote.host?.name ?? "your Mac")") {
                                ForEach(remoteRoutines) { routine in
                                    NavigationLink(value: RoutineLink.remoteMac(routine.id)) {
                                        RemoteMacRoutineRow(routine: routine)
                                    }
                                    .buttonStyle(.plain)
                                    .contextMenu { remoteMacMenu(routine) }
                                    if routine.id != remoteRoutines.last?.id { RowDivider() }
                                }
                            }
                        }
                        RoutineStarters(compact: true) { editing = $0 }
                    }
                    Text(footnote)
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkTertiary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: Layout.reading)
                .padding(.horizontal, 20)
                .padding(.bottom, 40)
                .frame(maxWidth: .infinity)
                .animation(Motion.snappy, value: model.routineList.map(\.id))
            }
            .background { SpaceBackdrop(palette: palette) }
            .navigationDestination(for: RoutineLink.self) { link in
                switch link {
                case .phone(let id): RoutineDetail(id: id, edit: { editing = RoutineDraft(routine: $0) })
                case .mac(let id): MacRoutineDetail(id: id, edit: { editing = $0 })
                case .remoteMac(let id): RemoteMacRoutineDetail(id: id, edit: { editing = $0 }, showTriggers: { triggersRoutine = $0 })
                }
            }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Menu {
                        ForEach(Routine.Kind.allCases) { kind in
                            Button("New \(kind.title)", systemImage: kind.symbol) { editing = RoutineDraft(kind: kind) }
                        }
                    } label: {
                        Image(systemName: "plus")
                    }
                    .accessibilityLabel("New routine")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }.fontWeight(.semibold)
                }
            }
            .refreshable {
                await runner.refreshMac()
            }
        }
        .sheet(item: $editing) { draft in
            RoutineEditor(draft: draft)
                .environment(model)
                .environment(\.palette, palette)
        }
        .sheet(isPresented: $showsHeartbeat) {
            HeartbeatSheet()
                .environment(model)
                .environment(\.palette, palette)
        }
        .sheet(item: $triggersRoutine) { routine in
            RoutineTriggersSheet(routine: routine)
                .environment(model)
                .environment(\.palette, palette)
        }
        .presentationDetents([.large])
        .presentationCornerRadius(34)
        .tint(palette.ink)
        .task {
            if let focus, model.routine(focus) != nil { path = [.phone(focus)] }
            #if DEBUG
            if model.remote.isDemo, UserDefaults.standard.bool(forKey: "AuxHeartbeatDemo") { showsHeartbeat = true }
            if model.remote.isDemo, UserDefaults.standard.bool(forKey: "AuxRoutineTriggersDemo") {
                triggersRoutine = model.remote.macRoutines.first
            }
            #endif
            await runner.refreshMac()
        }
    }

    /// What's happening next, in one line under the title.
    private var summary: String {
        let remoteRoutines = model.remote.reachesMacs ? model.remote.macRoutines : []
        return Self.summaryText(
            running: !model.routines.running.isEmpty,
            nextPhone: model.routineList.filter(\.isEnabled).min(by: { $0.nextDue < $1.nextDue }),
            totalCount: model.routineList.count + model.routines.macRoutines.count + remoteRoutines.count
        )
    }

    static func summaryText(running: Bool, nextPhone: Routine?, totalCount: Int) -> String {
        if running { return "Running now" }
        if let nextPhone {
            return "\(nextPhone.name), \(RoutineFormat.next(nextPhone.nextDue))"
        }
        return totalCount == 1 ? "1 routine" : "\(totalCount) routines"
    }

    private var footnote: String {
        "On this \(Device.kind), routines run when iOS allows and when you open Aux. For an exact time, use Shortcuts or your Mac."
    }

    private func group<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionLabel(text: title)
            VStack(spacing: 0) { content() }
                .background(palette.card, in: .rect(cornerRadius: 22, style: .continuous))
        }
    }

    @ViewBuilder
    private func phoneMenu(_ routine: Routine) -> some View {
        Button("Run Now", systemImage: "play.fill") { run(routine) }
        Button(routine.isEnabled ? "Pause" : "Resume", systemImage: routine.isEnabled ? "pause" : "play") {
            Haptics.tick()
            model.updateRoutine(routine.id) { $0.isEnabled.toggle() }
            model.routines.reschedule()
        }
        Button("Edit", systemImage: "pencil") { editing = RoutineDraft(routine: routine) }
        Button("Delete", systemImage: "trash", role: .destructive) { model.deleteRoutine(routine.id) }
    }

    @ViewBuilder
    private func macMenu(_ routine: LinkRoutine) -> some View {
        Button("Run Now", systemImage: "play.fill") { Task { await model.routines.runOnMac(routine.id) } }
        Button(routine.isActive ? "Pause" : "Resume", systemImage: routine.isActive ? "pause" : "play") {
            Task { await model.routines.setMacActive(routine.id, !routine.isActive) }
        }
        Button("Edit", systemImage: "pencil") { editing = RoutineDraft(mac: routine) }
        Button("Delete", systemImage: "trash", role: .destructive) { Task { await model.routines.deleteOnMac(routine.id) } }
    }

    @ViewBuilder
    private func remoteMacMenu(_ routine: RemoteRoutine) -> some View {
        if routine.canRunHere {
            Button("Run Now", systemImage: "play.fill") { model.remote.run(routine) }
        }
        if routine.canEdit, model.routines.remoteMacRoutinesEditable {
            Button(routine.isActive ? "Pause" : "Resume", systemImage: routine.isActive ? "pause" : "play") {
                Task { await model.routines.setRemoteActive(routine, !routine.isActive) }
            }
            Button("Edit", systemImage: "pencil") {
                Task {
                    let full = (try? await model.routines.loadRemoteRoutine(routine.id)) ?? routine
                    editing = RoutineDraft(remote: full)
                }
            }
            Button("Delete", systemImage: "trash", role: .destructive) {
                Task { await model.routines.deleteRemoteRoutine(routine) }
            }
        }
    }

    private func run(_ routine: Routine) {
        Haptics.summon()
        if routine.kind == .task { dismiss() }
        model.routines.runNow(routine.id)
    }
}

enum RoutineLink: Hashable {
    case phone(UUID)
    case mac(String)
    case remoteMac(String)
}

/// The top of a routines page, styled like the Mac panel: a glass tile, a title and one line.
private struct RoutineHeader: View {
    var symbol: String
    var title: String
    var subtitle: String
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 14) {
            Image(systemName: symbol)
                .font(.system(size: 24, weight: .light))
                .foregroundStyle(palette.ink)
                .frame(width: 56, height: 56)
                .glassEffect(.regular, in: .rect(cornerRadius: 18, style: .continuous))
            VStack(alignment: .leading, spacing: 4) {
                Text(title)
                    .font(AuxFont.title)
                    .displayTracking()
                    .foregroundStyle(palette.ink)
                    .lineLimit(2)
                Text(subtitle)
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
                    .contentTransition(.opacity)
            }
            Spacer(minLength: 0)
        }
        .padding(.top, 8)
    }
}

/// A routine kind's mark, in ink like the rest of Aux.
struct RoutineGlyph: View {
    var kind: Routine.Kind
    var size: CGFloat = 36
    @Environment(\.palette) private var palette

    var body: some View {
        Image(systemName: kind.symbol)
            .font(.system(size: size * 0.42, weight: .medium))
            .foregroundStyle(palette.ink)
            .frame(width: size, height: size)
            .background(palette.ink.opacity(palette.isDark ? 0.1 : 0.07), in: .rect(cornerRadius: size * 0.3, style: .continuous))
    }
}

private struct RowDivider: View {
    var inset: CGFloat = 62
    @Environment(\.palette) private var palette

    var body: some View {
        Divider().overlay(palette.hairline).padding(.leading, inset)
    }
}

private struct RowChevron: View {
    @Environment(\.palette) private var palette

    var body: some View {
        Image(systemName: "chevron.forward")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(palette.inkTertiary)
    }
}

private struct RoutineRow: View {
    let routine: Routine
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        let running = model.routines.running.contains(routine.id)
        let unread = routine.lastRun.map { !$0.isRead && $0.outcome != .unchanged } ?? false
        HStack(alignment: .top, spacing: 12) {
            RoutineGlyph(kind: routine.kind)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 7) {
                    Text(routine.name)
                        .font(AuxFont.row)
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    if unread && !running {
                        Circle().fill(palette.accentColor).frame(width: 7, height: 7)
                    }
                }
                Text(routine.isEnabled ? "\(routine.schedule.summary) · \(RoutineFormat.next(routine.nextDue))" : "Paused")
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkTertiary)
                    .lineLimit(1)
                if running {
                    Text("Running now…")
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                        .padding(.top, 4)
                } else if let run = routine.lastRun {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Image(systemName: RoutineFormat.symbol(run.outcome))
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(RoutineFormat.color(run.outcome, palette: palette))
                        Text(run.headline)
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.inkSecondary)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                    }
                    .padding(.top, 4)
                }
            }
            Spacer(minLength: 8)
            Group {
                if running {
                    AgentOrb(look: model.agentIdentity.look, size: 20, isWorking: true)
                } else {
                    RowChevron()
                }
            }
            .frame(height: 36)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 13)
        .opacity(routine.isEnabled ? 1 : 0.55)
        .contentShape(.rect)
        .animation(Motion.snappy, value: running)
    }
}

private struct MacRoutineRow: View {
    let routine: LinkRoutine
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 12) {
            RoutineGlyph(kind: Routine.Kind(rawValue: routine.details?.kind ?? "") ?? .task)
            VStack(alignment: .leading, spacing: 3) {
                Text(routine.name)
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Text(subtitle)
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkTertiary)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            RowChevron()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 13)
        .opacity(routine.isActive ? 1 : 0.55)
        .contentShape(.rect)
    }

    private var subtitle: String {
        let schedule = RoutineSchedule(rrule: routine.rrule)?.summary ?? "Custom schedule"
        guard routine.isActive else { return "Paused" }
        if let next = routine.nextRunAt { return "\(schedule) · \(RoutineFormat.next(next))" }
        return schedule
    }
}

/// Ready-made routines to start from: a full list when there are none yet, a row of chips after.
private struct RoutineStarters: View {
    var compact = false
    var pick: (RoutineDraft) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        if compact {
            VStack(alignment: .leading, spacing: 10) {
                SectionLabel(text: "Ideas")
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(Self.starters, id: \.draft.name) { starter in
                            Button { choose(starter) } label: {
                                HStack(spacing: 7) {
                                    Image(systemName: "plus")
                                        .font(.system(size: 12, weight: .semibold))
                                        .foregroundStyle(palette.inkTertiary)
                                    Text(starter.draft.name)
                                        .font(AuxFont.row)
                                        .foregroundStyle(palette.ink)
                                }
                                .padding(.horizontal, 14)
                                .frame(height: 36)
                                .glassEffect(.regular.interactive(), in: .capsule)
                            }
                            .buttonStyle(.pressable)
                        }
                    }
                }
                .scrollClipDisabled()
            }
        } else {
            VStack(alignment: .leading, spacing: 18) {
                VStack(alignment: .leading, spacing: 10) {
                    SectionLabel(text: "Start with one")
                    VStack(spacing: 0) {
                        ForEach(Self.starters, id: \.draft.name) { starter in
                            Button { choose(starter) } label: {
                                HStack(alignment: .top, spacing: 12) {
                                    RoutineGlyph(kind: starter.draft.kind)
                                    VStack(alignment: .leading, spacing: 3) {
                                        Text(starter.draft.name)
                                            .font(AuxFont.row)
                                            .foregroundStyle(palette.ink)
                                        Text(starter.detail)
                                            .font(AuxFont.callout)
                                            .foregroundStyle(palette.inkSecondary)
                                            .multilineTextAlignment(.leading)
                                            .fixedSize(horizontal: false, vertical: true)
                                    }
                                    Spacer(minLength: 8)
                                    Image(systemName: "plus")
                                        .font(.system(size: 14, weight: .semibold))
                                        .foregroundStyle(palette.inkTertiary)
                                        .frame(height: 36)
                                }
                                .padding(.horizontal, 14)
                                .padding(.vertical, 13)
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            if starter.draft.name != Self.starters.last?.draft.name { RowDivider() }
                        }
                    }
                    .background(palette.card, in: .rect(cornerRadius: 22, style: .continuous))
                }
            }
        }
    }

    private func choose(_ starter: Starter) {
        Haptics.tap()
        pick(starter.draft)
    }

    struct Starter {
        var draft: RoutineDraft
        var detail: String
    }

    static let starters: [Starter] = [
        Starter(
            draft: RoutineDraft(kind: .briefing, name: "Morning Briefing", brief: "Top news today, the weather where I live, and anything big in tech", schedule: RoutineSchedule(frequency: .weekdays, hour: 7)),
            detail: "News, weather and tech, every weekday at 7."
        ),
        Starter(
            draft: RoutineDraft(kind: .watch, name: "Price Drop", brief: "the price dropping or the item coming back in stock", schedule: RoutineSchedule(frequency: .hourly, hour: 8, everyHours: 3)),
            detail: "Checks a product page every few hours and tells you when it drops."
        ),
        Starter(
            draft: RoutineDraft(kind: .task, name: "Weekly Reorder", brief: "Reorder my usual coffee and stop before paying.", schedule: RoutineSchedule(frequency: .weekly, hour: 9, weekday: 7)),
            detail: "Reorders your usual every Saturday and stops before paying."
        ),
    ]
}

/// The brief a routine works from, set off like a quote.
private struct BriefBlock: View {
    var text: String
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Capsule().fill(palette.ink.opacity(0.2)).frame(width: 3)
            Text(text)
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(.vertical, 2)
    }
}

/// A site chip: favicon and host, in glass.
private struct SiteChip: View {
    var url: URL
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 6) {
            FaviconView(url: url, size: 16, cornerRadius: 4)
            Text(OmniboxInput.displayHost(url))
                .font(AuxFont.meta)
                .foregroundStyle(palette.ink)
                .lineLimit(1)
        }
        .padding(.horizontal, 12)
        .frame(height: 32)
        .glassEffect(.regular.interactive(), in: .capsule)
    }
}

/// One phone routine: what it found last, and every run before.
private struct RoutineDetail: View {
    let id: UUID
    var edit: (Routine) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var selectedRun: UUID?

    var body: some View {
        if let routine = model.routine(id) {
            let running = model.routines.running.contains(id)
            let shown = routine.runs.first { $0.id == selectedRun } ?? routine.lastRun
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    VStack(alignment: .leading, spacing: 16) {
                        RoutineHeader(
                            symbol: routine.kind.symbol,
                            title: routine.name,
                            subtitle: "\(routine.isEnabled ? routine.schedule.summary : "Paused") · This \(Device.kind)"
                        )
                        BriefBlock(text: routine.brief)
                        if let url = routine.url {
                            Button {
                                model.sheet = nil
                                model.open(url)
                            } label: {
                                SiteChip(url: url)
                            }
                            .buttonStyle(.pressable)
                        }
                    }
                    HStack(spacing: 10) {
                        Button {
                            Haptics.summon()
                            if routine.kind == .task { model.sheet = nil }
                            model.routines.runNow(id)
                        } label: {
                            Label(running ? "Running" : "Run Now", systemImage: running ? "ellipsis" : "play.fill")
                        }
                        .buttonStyle(PrimaryButtonStyle())
                        .disabled(running)
                        Button {
                            Haptics.tap()
                            edit(routine)
                        } label: {
                            Label("Edit", systemImage: "slider.horizontal.3")
                        }
                        .buttonStyle(SecondaryButtonStyle())
                        .frame(width: 120)
                    }

                    if running {
                        HStack(spacing: 12) {
                            AgentOrb(look: model.agentIdentity.look, size: 24, isWorking: true)
                            Text(routine.kind == .watch ? "Checking the page…" : routine.kind == .briefing ? "Researching your briefing…" : "Working on it…")
                                .font(AuxFont.row)
                                .foregroundStyle(palette.ink)
                        }
                        .padding(16)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(palette.card, in: .rect(cornerRadius: 22, style: .continuous))
                        .transition(.opacity)
                    } else if let run = shown {
                        RunResult(run: run)
                            .id(run.id)
                            .transition(.opacity)
                    } else {
                        Text("Nothing yet. It runs \(routine.schedule.summary.lowercased()), or tap Run Now.")
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.inkTertiary)
                    }

                    if routine.runs.count > 1 {
                        VStack(alignment: .leading, spacing: 10) {
                            SectionLabel(text: "History")
                            VStack(spacing: 0) {
                                ForEach(routine.runs) { run in
                                    Button {
                                        Haptics.tick()
                                        withAnimation(Motion.snappy) { selectedRun = run.id }
                                    } label: {
                                        HStack(spacing: 10) {
                                            Image(systemName: RoutineFormat.symbol(run.outcome))
                                                .font(.system(size: 12, weight: .semibold))
                                                .foregroundStyle(RoutineFormat.color(run.outcome, palette: palette))
                                                .frame(width: 18)
                                            Text(run.headline)
                                                .font(AuxFont.callout)
                                                .foregroundStyle(palette.ink)
                                                .lineLimit(1)
                                            Spacer(minLength: 8)
                                            Text(run.slot.formatted(.dateTime.month(.abbreviated).day().hour().minute()))
                                                .font(AuxFont.meta)
                                                .foregroundStyle(palette.inkTertiary)
                                        }
                                        .padding(.horizontal, 14)
                                        .padding(.vertical, 12)
                                        .background(run.id == shown?.id ? palette.ink.opacity(0.06) : .clear)
                                        .contentShape(.rect)
                                    }
                                    .buttonStyle(.plain)
                                    if run.id != routine.runs.last?.id { RowDivider(inset: 42) }
                                }
                            }
                            .clipShape(.rect(cornerRadius: 22, style: .continuous))
                            .background(palette.card, in: .rect(cornerRadius: 22, style: .continuous))
                        }
                    }
                }
                .frame(maxWidth: Layout.reading)
                .padding(.horizontal, 20)
                .padding(.bottom, 40)
                .frame(maxWidth: .infinity)
                .animation(Motion.snappy, value: running)
            }
            .background { SpaceBackdrop(palette: palette) }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button(routine.isEnabled ? "Pause" : "Resume", systemImage: routine.isEnabled ? "pause" : "play") {
                            Haptics.tick()
                            model.updateRoutine(id) { $0.isEnabled.toggle() }
                            model.routines.reschedule()
                        }
                        Button("Delete", systemImage: "trash", role: .destructive) {
                            dismiss()
                            model.deleteRoutine(id)
                        }
                    } label: {
                        Image(systemName: "ellipsis")
                    }
                }
            }
            .environment(\.openURL, OpenURLAction { url in
                var target = url
                if url.scheme == "aux-cite", let index = Int(url.host() ?? ""), let source = shown?.sources.first(where: { $0.id == index }) {
                    target = source.url
                }
                model.sheet = nil
                model.open(target)
                return .handled
            })
            .onAppear { model.markRoutineRead(id) }
            .onChange(of: routine.runs.first?.id) { model.markRoutineRead(id) }
        } else {
            Color.clear.onAppear { dismiss() }
        }
    }
}

/// What one run found.
private struct RunResult: View {
    let run: RoutineRun
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 6) {
                Image(systemName: RoutineFormat.symbol(run.outcome))
                    .foregroundStyle(RoutineFormat.color(run.outcome, palette: palette))
                Text(run.slot.formatted(.dateTime.weekday(.wide).hour().minute()))
                    .foregroundStyle(palette.inkTertiary)
            }
            .font(AuxFont.meta)

            if run.text.isEmpty || run.outcome == .changed || run.outcome == .unchanged {
                Text(run.headline)
                    .font(AuxFont.title)
                    .displayTracking()
                    .foregroundStyle(palette.ink)
            }
            if !run.text.isEmpty {
                MarkdownText(text: run.text, citations: run.sources)
            }
            if !run.sources.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(run.sources) { source in
                            Button {
                                model.sheet = nil
                                model.open(source.url)
                            } label: {
                                SiteChip(url: source.url)
                            }
                            .buttonStyle(.pressable)
                        }
                    }
                }
                .scrollClipDisabled()
            }
            if let chatID = run.chatID, model.localChats.contains(where: { $0.id == chatID }) {
                Button {
                    if let chat = model.localChats.first(where: { $0.id == chatID }) {
                        model.agent.openLocal(chat)
                        model.showChat(chatID: chatID, prompt: nil)
                    }
                } label: {
                    Label("Open the chat", systemImage: "bubble.left.and.text.bubble.right")
                        .font(AuxFont.row)
                }
                .foregroundStyle(palette.accentColor)
            }
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular, in: .rect(cornerRadius: 24, style: .continuous))
    }
}

private struct MacRoutineDetail: View {
    let id: String
    var edit: (RoutineDraft) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        if let routine = model.routines.macRoutines.first(where: { $0.id == id }) {
            let kind = Routine.Kind(rawValue: routine.details?.kind ?? "") ?? .task
            let mac = model.link.pairedMac?.name ?? "your Mac"
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    VStack(alignment: .leading, spacing: 16) {
                        RoutineHeader(
                            symbol: kind.symbol,
                            title: routine.name,
                            subtitle: "\(routine.isActive ? (RoutineSchedule(rrule: routine.rrule)?.summary ?? "Custom schedule") : "Paused") · \(mac)"
                        )
                        BriefBlock(text: routine.details?.brief ?? routine.prompt)
                        if let url = routine.details?.url { SiteChip(url: url) }
                    }
                    HStack(spacing: 10) {
                        Button {
                            Haptics.summon()
                            Task { await model.routines.runOnMac(id) }
                        } label: {
                            Label("Run on Mac", systemImage: "play.fill")
                        }
                        .buttonStyle(PrimaryButtonStyle())
                        Button {
                            Haptics.tap()
                            edit(RoutineDraft(mac: routine))
                        } label: {
                            Label("Edit", systemImage: "slider.horizontal.3")
                        }
                        .buttonStyle(SecondaryButtonStyle())
                        .frame(width: 120)
                    }
                    VStack(alignment: .leading, spacing: 6) {
                        if let last = routine.lastRunAt {
                            Label("Last ran \(RoutineFormat.relative(last))", systemImage: "checkmark.circle")
                                .font(AuxFont.meta)
                                .foregroundStyle(palette.inkSecondary)
                        }
                        Text("Each run is a chat on your Mac.")
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkTertiary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: Layout.reading)
                .padding(.horizontal, 20)
                .padding(.bottom, 40)
                .frame(maxWidth: .infinity)
            }
            .background { SpaceBackdrop(palette: palette) }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button(routine.isActive ? "Pause" : "Resume", systemImage: routine.isActive ? "pause" : "play") {
                            Task { await model.routines.setMacActive(id, !routine.isActive) }
                        }
                        Button("Delete", systemImage: "trash", role: .destructive) {
                            dismiss()
                            Task { await model.routines.deleteOnMac(id) }
                        }
                    } label: {
                        Image(systemName: "ellipsis")
                    }
                }
            }
        } else {
            Color.clear.onAppear { dismiss() }
        }
    }
}

private struct RemoteMacRoutineRow: View {
    let routine: RemoteRoutine
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 12) {
            RoutineGlyph(kind: .task)
            VStack(alignment: .leading, spacing: 3) {
                Text(routine.name)
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Text(subtitle)
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkTertiary)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            RowChevron()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 13)
        .opacity(routine.isActive ? 1 : 0.55)
        .contentShape(.rect)
    }

    private var subtitle: String {
        if let elsewhere = routine.runsOn, routine.readOnly { return "Runs on \(elsewhere)" }
        if routine.readOnly { return "Runs on another Mac" }
        guard routine.isActive else { return "Paused" }
        let schedule = routine.rrule.flatMap(RoutineSchedule.init(rrule:))?.summary
        if let next = routine.nextRunAt {
            if let schedule { return "\(schedule) · \(RoutineFormat.next(next))" }
            return RoutineFormat.next(next).prefix(1).uppercased() + RoutineFormat.next(next).dropFirst()
        }
        return schedule ?? "Runs when you start it"
    }
}

private struct RemoteMacRoutineDetail: View {
    let id: String
    var edit: (RoutineDraft) -> Void
    var showTriggers: (RemoteRoutine) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var loaded: RemoteRoutine?

    private var routine: RemoteRoutine? {
        let listed = model.remote.macRoutines.first(where: { $0.id == id })
        if let loaded, loaded.id == id {
            guard let listed else { return loaded }
            var merged = listed
            if merged.prompt == nil { merged.prompt = loaded.prompt }
            if merged.rrule == nil { merged.rrule = loaded.rrule }
            if merged.revision == nil { merged.revision = loaded.revision }
            return merged
        }
        return listed
    }

    var body: some View {
        if let routine {
            let mac = model.remote.host?.name ?? "your Mac"
            let editable = routine.canEdit && model.routines.remoteMacRoutinesEditable
            let scheduleText = routine.rrule.flatMap(RoutineSchedule.init(rrule:))?.summary ?? "Custom schedule"
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    VStack(alignment: .leading, spacing: 16) {
                        RoutineHeader(
                            symbol: Routine.Kind.task.symbol,
                            title: routine.name,
                            subtitle: "\(routine.isActive ? scheduleText : "Paused") · \(routine.readOnly ? (routine.runsOn ?? "Another Mac") : mac)"
                        )
                        if let prompt = routine.prompt, !prompt.isEmpty {
                            BriefBlock(text: prompt)
                        }
                    }
                    HStack(spacing: 10) {
                        if routine.canRunHere {
                            Button {
                                model.remote.run(routine)
                            } label: {
                                Label("Run on Mac", systemImage: "play.fill")
                            }
                            .buttonStyle(PrimaryButtonStyle())
                        }
                        if editable {
                            Button {
                                Haptics.tap()
                                edit(RoutineDraft(remote: routine))
                            } label: {
                                Label("Edit", systemImage: "slider.horizontal.3")
                            }
                            .buttonStyle(SecondaryButtonStyle())
                            .frame(width: 120)
                        }
                    }
                    if !routine.readOnly {
                        Button {
                            Haptics.open()
                            showTriggers(routine)
                        } label: {
                            HStack(spacing: 12) {
                                Image(systemName: "bolt.badge.clock")
                                    .font(.system(size: 15, weight: .medium))
                                    .frame(width: 20)
                                    .accessibilityHidden(true)
                                Text("Triggers & Delivery")
                                    .font(AuxFont.row)
                                Spacer(minLength: 8)
                                RowChevron()
                            }
                            .foregroundStyle(palette.ink)
                            .padding(.horizontal, 14)
                            .frame(minHeight: 52)
                            .background(palette.card, in: .rect(cornerRadius: 22, style: .continuous))
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .accessibilityHint("Webhook, file and git triggers, and where results go.")
                    }
                    VStack(alignment: .leading, spacing: 6) {
                        if let next = routine.nextRunAt, routine.isActive {
                            Label("Next run \(RoutineFormat.relative(next))", systemImage: "clock")
                                .font(AuxFont.meta)
                                .foregroundStyle(palette.inkSecondary)
                        }
                        Text(routine.readOnly ? "This routine runs on another Mac and can’t be edited here." : "Each run is a chat on your Mac.")
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkTertiary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: Layout.reading)
                .padding(.horizontal, 20)
                .padding(.bottom, 40)
                .frame(maxWidth: .infinity)
            }
            .background { SpaceBackdrop(palette: palette) }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if editable {
                    ToolbarItem(placement: .topBarTrailing) {
                        Menu {
                            Button(routine.isActive ? "Pause" : "Resume", systemImage: routine.isActive ? "pause" : "play") {
                                Task { await model.routines.setRemoteActive(routine, !routine.isActive) }
                            }
                            Button("Delete", systemImage: "trash", role: .destructive) {
                                dismiss()
                                Task { await model.routines.deleteRemoteRoutine(routine) }
                            }
                        } label: {
                            Image(systemName: "ellipsis")
                        }
                    }
                }
            }
            .task(id: id) {
                loaded = try? await model.routines.loadRemoteRoutine(id)
            }
        } else {
            Color.clear.onAppear { dismiss() }
        }
    }
}

enum RoutineFormat {
    /// When it runs next, said as briefly as possible since the schedule already shows the time.
    static func next(_ date: Date) -> String {
        let calendar = Calendar.current
        if date.timeIntervalSinceNow < 60 { return "due now" }
        if calendar.isDateInToday(date) { return "next at \(date.formatted(date: .omitted, time: .shortened))" }
        if calendar.isDateInTomorrow(date) { return "next tomorrow" }
        return "next \(date.formatted(.dateTime.weekday(.wide)))"
    }

    static func relative(_ date: Date) -> String {
        let calendar = Calendar.current
        let time = date.formatted(date: .omitted, time: .shortened)
        if calendar.isDateInToday(date) { return date < .now ? "today \(time)" : time }
        if calendar.isDateInTomorrow(date) { return "tomorrow \(time)" }
        if calendar.isDateInYesterday(date) { return "yesterday \(time)" }
        if abs(date.timeIntervalSinceNow) < 6 * 86_400 { return "\(date.formatted(.dateTime.weekday(.wide))) \(time)" }
        return date.formatted(.dateTime.month(.abbreviated).day())
    }

    static func symbol(_ outcome: RoutineRun.Outcome) -> String {
        switch outcome {
        case .done: "checkmark.circle.fill"
        case .changed: "bell.badge.fill"
        case .unchanged: "equal.circle"
        case .failed: "exclamationmark.triangle.fill"
        case .waiting: "hand.tap.fill"
        }
    }

    static func color(_ outcome: RoutineRun.Outcome, palette: AuxPalette) -> Color {
        switch outcome {
        case .done: palette.accentColor
        case .changed: Brand.amber
        case .unchanged: palette.inkTertiary
        case .failed: Brand.danger
        case .waiting: palette.accentColor
        }
    }
}
