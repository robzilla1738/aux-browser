import AuxCore
import AuxLink
import AuxRemote
import SwiftUI

/// A routine being made or changed, on the phone or the Mac.
struct RoutineDraft: Identifiable {
    var id = UUID()
    var routineID: UUID?
    var macID: String?
    var remoteRoutine: RemoteRoutine?
    var preservedRRule: String?
    var initialSchedule: RoutineSchedule?
    var kind: Routine.Kind
    var name: String
    var brief: String
    var urlText = ""
    var schedule: RoutineSchedule
    var onMac = false
    var isEnabled = true

    var isNew: Bool { routineID == nil && macID == nil && remoteRoutine == nil }

    init(kind: Routine.Kind, name: String = "", brief: String = "", schedule: RoutineSchedule? = nil) {
        self.kind = kind
        self.name = name
        self.brief = brief
        self.schedule = schedule ?? (kind == .watch ? RoutineSchedule(frequency: .hourly, hour: 8, everyHours: 3) : RoutineSchedule(frequency: .daily, hour: 8))
    }

    init(routine: Routine) {
        routineID = routine.id
        kind = routine.kind
        name = routine.name
        brief = routine.brief
        urlText = routine.url?.absoluteString ?? ""
        schedule = routine.schedule
        isEnabled = routine.isEnabled
    }

    init(mac routine: LinkRoutine) {
        macID = routine.id
        kind = Routine.Kind(rawValue: routine.details?.kind ?? "") ?? .task
        name = routine.name
        brief = routine.details?.brief ?? routine.prompt
        urlText = routine.details?.url?.absoluteString ?? ""
        let parsed = RoutineSchedule(rrule: routine.rrule)
        schedule = parsed ?? RoutineSchedule()
        if parsed == nil {
            preservedRRule = routine.rrule
            initialSchedule = schedule
        }
        onMac = true
        isEnabled = routine.isActive
    }

    init(remote routine: RemoteRoutine) {
        remoteRoutine = routine
        kind = .task
        name = routine.name
        brief = routine.prompt ?? ""
        urlText = ""
        let parsed = routine.rrule.flatMap(RoutineSchedule.init(rrule:))
        schedule = parsed ?? RoutineSchedule()
        if parsed == nil, let raw = routine.rrule, !raw.isEmpty {
            preservedRRule = raw
            initialSchedule = schedule
        }
        onMac = true
        isEnabled = routine.isActive
    }

    var url: URL? {
        let trimmed = urlText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains(where: \.isWhitespace) else { return nil }
        let hasExplicitScheme: Bool
        let withScheme: String
        if let schemeMatch = trimmed.firstMatch(of: /^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/) {
            let prefix = String(schemeMatch.output.1).lowercased()
            let rest = schemeMatch.output.2
            if rest.hasPrefix("//") {
                guard prefix == "http" || prefix == "https" else { return nil }
                hasExplicitScheme = true
                withScheme = trimmed
            } else if rest.wholeMatch(of: #/^\d{1,5}(?:[/?#].*)?$/#) != nil {
                // Bare `host:port` (such as `localhost:3000` or `nas:8080`).
                hasExplicitScheme = false
                withScheme = "https://\(trimmed)"
            } else {
                // Reject non-HTTP schemes like `javascript:`, `mailto:`, `data:`, or malformed `http:foo`.
                return nil
            }
        } else {
            hasExplicitScheme = false
            withScheme = "https://\(trimmed)"
        }
        guard let components = URLComponents(string: withScheme),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = components.host, !host.isEmpty,
              let url = components.url else { return nil }
        let bare = host.hasPrefix("[") && host.hasSuffix("]") ? String(host.dropFirst().dropLast()) : host
        if hasExplicitScheme { return url }
        guard bare.contains(".") || bare.lowercased() == "localhost" || components.port != nil || bare.contains(":") else {
            return nil
        }
        return url
    }

    var effectiveRRule: String {
        if let preservedRRule, initialSchedule == schedule { return preservedRRule }
        return schedule.rrule
    }

    var isValid: Bool {
        guard !name.trimmingCharacters(in: .whitespaces).isEmpty else { return false }
        switch kind {
        case .watch: return url != nil
        case .briefing, .task: return !brief.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && (urlText.isEmpty || url != nil)
        }
    }
}

struct RoutineEditor: View {
    @State var draft: RoutineDraft

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var saving = false
    @State private var error: String?
    @FocusState private var focused: Field?

    enum Field { case name, brief, url }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    if draft.isNew {
                        SegmentedChips(title: "Type", selection: $draft.kind, options: Routine.Kind.allCases.map { ($0, $0.title) })
                    }

                    card {
                        TextField("Name", text: $draft.name, prompt: palette.prompt("Name"))
                            .font(AuxFont.headline)
                            .foregroundStyle(palette.ink)
                            .focused($focused, equals: .name)
                            .submitLabel(.next)
                            .onSubmit { focused = .brief }
                            .padding(.horizontal, 16)
                            .frame(minHeight: 52)
                        divider
                        TextField(briefPrompt, text: $draft.brief, prompt: palette.prompt(briefPrompt), axis: .vertical)
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.ink)
                            .lineLimit(3...6)
                            .focused($focused, equals: .brief)
                            .padding(16)
                    }

                    if draft.kind != .briefing {
                        card("Page", footer: !draft.urlText.isEmpty && draft.url == nil ? "That doesn't look like a web address." : nil) {
                            TextField(urlPrompt, text: $draft.urlText, prompt: palette.prompt(urlPrompt))
                                .font(AuxFont.callout)
                                .foregroundStyle(palette.ink)
                                .keyboardType(.URL)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .focused($focused, equals: .url)
                                .padding(.horizontal, 16)
                                .frame(minHeight: 52)
                            let open = model.agentTabs.compactMap { tab in tab.url.map { (tab.title, $0) } }
                            if !open.isEmpty {
                                divider
                                Menu {
                                    ForEach(Array(open.enumerated()), id: \.offset) { _, page in
                                        Button(page.0.isEmpty ? OmniboxInput.displayHost(page.1) : page.0) {
                                            Haptics.tick()
                                            draft.urlText = page.1.absoluteString
                                        }
                                    }
                                } label: {
                                    Label("Use an Open Tab", systemImage: "square.on.square")
                                        .font(AuxFont.row)
                                        .foregroundStyle(palette.ink)
                                        .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
                                        .padding(.horizontal, 16)
                                        .contentShape(.rect)
                                }
                            }
                        }
                    }

                    card("Schedule") {
                        row("Repeat") {
                            Picker("Repeat", selection: $draft.schedule.frequency) {
                                ForEach(RoutineSchedule.Frequency.allCases) { Text($0.title).tag($0) }
                            }
                            .pickerStyle(.menu)
                            .labelsHidden()
                            .fixedSize()
                        }
                        if draft.schedule.frequency == .weekly {
                            divider
                            row("Day") {
                                Picker("Day", selection: $draft.schedule.weekday) {
                                    ForEach(1...7, id: \.self) { day in
                                        Text(Calendar.current.weekdaySymbols[day - 1]).tag(day)
                                    }
                                }
                                .pickerStyle(.menu)
                                .labelsHidden()
                                .fixedSize()
                            }
                        }
                        if draft.schedule.frequency == .hourly {
                            divider
                            Stepper(value: $draft.schedule.everyHours, in: 1...12) {
                                Text(draft.schedule.everyHours == 1 ? "Every hour" : "Every \(draft.schedule.everyHours) hours")
                                    .font(AuxFont.row)
                                    .foregroundStyle(palette.ink)
                            }
                            .padding(.horizontal, 16)
                            .frame(minHeight: 52)
                        }
                        divider
                        row(draft.schedule.frequency == .hourly ? "Starting at" : "Time") {
                            DatePicker("Time", selection: time, displayedComponents: .hourAndMinute)
                                .labelsHidden()
                        }
                    }

                    if model.routines.hasAnyMacConnection {
                        VStack(alignment: .leading, spacing: 10) {
                            SectionLabel(text: "Runs on")
                            SegmentedChips(title: "Runs on", selection: $draft.onMac,
                                           options: [(false, "This \(Device.kind)"), (true, model.routines.macName)])
                                .disabled(!draft.isNew || !model.routines.macAvailable)
                            if !model.routines.macAvailable, !draft.onMac {
                                Text("Update Aux on \(model.routines.macName) to create or edit routines there.")
                                    .font(AuxFont.meta)
                                    .foregroundStyle(palette.inkTertiary)
                            }
                        }
                    }

                    if !draft.isNew {
                        card {
                            Toggle(isOn: $draft.isEnabled) {
                                Text("On").font(AuxFont.row).foregroundStyle(palette.ink)
                            }
                            .padding(.horizontal, 16)
                            .frame(minHeight: 52)
                        }
                    }

                    if let error {
                        Text(error)
                            .font(AuxFont.callout)
                            .foregroundStyle(Brand.dangerText(isDark: palette.isDark))
                    }
                }
                .frame(maxWidth: Layout.reading)
                .padding(.horizontal, 20)
                .padding(.top, 8)
                .padding(.bottom, 40)
                .frame(maxWidth: .infinity)
                .animation(Motion.snappy, value: draft.kind)
                .animation(Motion.snappy, value: draft.schedule.frequency)
            }
            .scrollDismissesKeyboard(.interactively)
            .background { SpaceBackdrop(palette: palette) }
            .navigationTitle(draft.isNew ? "New \(draft.kind.title)" : "Edit Routine")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    if saving {
                        ProgressView()
                    } else {
                        Button("Save") { save() }
                            .fontWeight(.semibold)
                            .disabled(!draft.isValid)
                    }
                }
            }
            .onChange(of: draft.kind) { _, kind in
                Haptics.tick()
                if kind == .watch, draft.schedule.frequency != .hourly { draft.schedule = RoutineSchedule(frequency: .hourly, hour: 8, everyHours: 3) }
            }
            .onChange(of: draft.schedule.frequency) { _, _ in draft.schedule.customWeekdays = [] }
            .onChange(of: draft.schedule.weekday) { _, _ in draft.schedule.customWeekdays = [] }
            .onChange(of: draft.onMac) { Haptics.tick() }
            .onAppear { if draft.name.isEmpty { focused = .name } }
        }
        .presentationDetents([.large])
        .presentationCornerRadius(34)
        .tint(palette.ink)
    }

    private var divider: some View {
        Divider().overlay(palette.hairline).padding(.leading, 16)
    }

    /// Grouped rows on the Space's card surface, as Settings draws them.
    private func card<Content: View>(_ title: String? = nil, footer: String? = nil, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if let title { SectionLabel(text: title) }
            VStack(spacing: 0) { content() }
                .background(palette.card, in: .rect(cornerRadius: 22, style: .continuous))
            if let footer {
                Text(footer)
                    .font(AuxFont.meta)
                    .foregroundStyle(Brand.dangerText(isDark: palette.isDark))
                    .transition(.opacity)
            }
        }
    }

    /// A label with its control beside it, or under it once accessibility text sizes leave no room.
    private func row<Trailing: View>(_ title: String, @ViewBuilder trailing: () -> Trailing) -> some View {
        let label = Text(title)
            .font(AuxFont.row)
            .foregroundStyle(palette.ink)
        return Group {
            if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 4) {
                    label
                    trailing()
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            } else {
                HStack {
                    label
                    Spacer(minLength: 12)
                    trailing()
                }
                .padding(.leading, 16)
                .padding(.trailing, 10)
                .frame(minHeight: 52)
            }
        }
    }

    private var urlPrompt: String { draft.kind == .watch ? "Page to watch" : "Start on (optional)" }

    private var briefPrompt: String {
        switch draft.kind {
        case .briefing: "Top news, the weather in Austin, Apple stock…"
        case .watch: "The price going under $200, or back in stock"
        case .task: "Reorder my usual coffee and stop before paying"
        }
    }

    private var time: Binding<Date> {
        Binding {
            Calendar.current.date(from: DateComponents(hour: draft.schedule.hour, minute: draft.schedule.minute)) ?? .now
        } set: { date in
            let parts = Calendar.current.dateComponents([.hour, .minute], from: date)
            draft.schedule.hour = parts.hour ?? 0
            draft.schedule.minute = parts.minute ?? 0
        }
    }
    private func save() {
        var routine = Routine(kind: draft.kind, name: draft.name.trimmingCharacters(in: .whitespaces), brief: draft.brief.trimmingCharacters(in: .whitespacesAndNewlines), url: draft.url, schedule: draft.schedule)
        if draft.onMac {
            saving = true
            let rrule = draft.effectiveRRule
            Task {
                do {
                    if draft.remoteRoutine != nil || (draft.macID == nil && model.routines.remoteMacRoutinesEditable) {
                        try await model.routines.saveRemoteRoutine(routine, existing: draft.remoteRoutine, rrule: rrule, active: draft.isEnabled)
                    } else {
                        try await model.routines.saveOnMac(routine, macID: draft.macID, rrule: rrule, active: draft.isEnabled)
                    }
                    Haptics.success()
                    dismiss()
                } catch {
                    Haptics.error()
                    self.error = error.localizedDescription
                }
                saving = false
            }
            return
        }
        if let id = draft.routineID, let existing = model.routine(id) {
            routine.id = id
            routine.createdAt = existing.createdAt
            routine.runs = existing.runs
            routine.isEnabled = draft.isEnabled
            if existing.url == routine.url { routine.watchBaseline = existing.watchBaseline }
            if existing.schedule != routine.schedule, let last = existing.runs.first {
                // A new schedule starts from now, so the change doesn't fire a missed run.
                routine.runs[0].slot = max(last.slot, .now)
            } else if existing.schedule != routine.schedule {
                routine.createdAt = .now
            }
        }
        model.saveRoutine(routine)
        Haptics.success()
        Task { await Notifier.shared.requestIfNeeded() }
        if draft.isNew, routine.kind == .watch { model.routines.runNow(routine.id) }
        dismiss()
    }
}
