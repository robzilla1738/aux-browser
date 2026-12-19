import AuxRemote
import SwiftUI

/// The Mac's workspace heartbeat: how often it reads `HEARTBEAT.md` and checks what it lists, what it found last,
/// and the checklist itself.
struct HeartbeatSheet: View {
    var projectID: String? = nil

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var selectedProjectID: String?
    @State private var phase = Phase.loading
    @State private var saved: RemoteHeartbeatConfig?
    @State private var enabled = false
    @State private var intervalMs = 1_800_000
    @State private var limitsHours = false
    @State private var start = "08:00"
    @State private var end = "20:00"
    @State private var content = ""
    @State private var saving = false
    @State private var running = false

    private enum Phase: Equatable {
        case loading, unsupported, loaded
        case failed(String)
    }

    private static let intervals = [900_000, 1_800_000, 3_600_000, 7_200_000, 14_400_000]

    private var macName: String { model.remote.host?.name ?? "your Mac" }
    private var switchTint: Color { palette.isDark ? palette.ink.opacity(0.36) : palette.ink }
    private var projects: [RemoteProject] { model.remote.sortedProjects.filter { !$0.archived } }

    init(projectID: String? = nil) {
        self.projectID = projectID
        _selectedProjectID = State(initialValue: projectID)
    }

    var body: some View {
        NavigationStack {
            Form {
                Group {
                    switch phase {
                    case .loading:
                        Section {
                            LoadingSkeleton(.rows, count: 3)
                                .padding(.vertical, 6)
                                .accessibilityLabel("Loading heartbeat")
                        }
                    case .unsupported:
                        Section {
                            Text("Update Aux on \(macName) to set up a workspace heartbeat from here.")
                                .font(AuxFont.callout)
                                .foregroundStyle(palette.inkSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    case .failed(let problem):
                        Section {
                            VStack(alignment: .leading, spacing: 10) {
                                Text(problem)
                                    .font(AuxFont.callout)
                                    .foregroundStyle(palette.inkSecondary)
                                    .fixedSize(horizontal: false, vertical: true)
                                Button("Try Again") { Task { await load() } }
                                    .font(AuxFont.row)
                            }
                            .padding(.vertical, 4)
                        }
                    case .loaded:
                        scheduleSection
                        lastRunSection
                        checklistSection
                    }
                }
                .themedRows()
            }
            .environment(\.defaultMinListRowHeight, 44)
            .scrollContentBackground(.hidden)
            .scrollDismissesKeyboard(.interactively)
            .background { SpaceBackdrop(palette: palette) }
            .navigationTitle("Heartbeat")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if saving {
                        ProgressView()
                    } else {
                        Button("Save") { Task { await save() } }
                            .disabled(phase != .loaded)
                    }
                }
            }
        }
        .tint(palette.ink)
        .interactiveDismissDisabled(saving)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .task(id: selectedProjectID) { await load() }
    }

    // MARK: Sections

    private var scheduleSection: some View {
        Section {
            Group {
                Toggle("Enable Heartbeat", isOn: $enabled)
                    .tint(switchTint)
                if !projects.isEmpty {
                    Picker("Project", selection: $selectedProjectID) {
                        Text("Default Workspace").tag(String?.none)
                        ForEach(projects) { Text($0.name).tag(Optional($0.id)) }
                    }
                    .pickerStyle(.menu)
                }
                Picker("Every", selection: $intervalMs) {
                    ForEach(intervalOptions, id: \.self) { Text(verbatim: Self.interval($0)).tag($0) }
                }
                .pickerStyle(.menu)
                Toggle("Active Hours", isOn: $limitsHours)
                    .tint(switchTint)
                if limitsHours {
                    DatePicker("From", selection: clock($start), displayedComponents: .hourAndMinute)
                    DatePicker("Until", selection: clock($end), displayedComponents: .hourAndMinute)
                }
            }
            .font(AuxFont.body)
            .foregroundStyle(palette.ink)
        } header: {
            Text("Schedule")
        } footer: {
            if limitsHours { Text("Outside these hours on \(macName), the heartbeat waits.") }
        }
    }

    private var lastRunSection: some View {
        Section {
            if let saved, let status = saved.lastStatus {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(Self.label(status))
                            .font(AuxFont.row)
                            .foregroundStyle(tone(status))
                        Spacer(minLength: 8)
                        if let ranAt = saved.lastRunAt {
                            Text(ranAt.formatted(.relative(presentation: .named)))
                                .font(AuxFont.meta)
                                .foregroundStyle(palette.inkTertiary)
                        }
                    }
                    if let summary = saved.lastSummary, !summary.isEmpty {
                        Text(summary)
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.inkSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.vertical, 2)
                .accessibilityElement(children: .combine)
            } else {
                Text("Hasn’t run yet.")
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
            }
            Button {
                Task { await runNow() }
            } label: {
                HStack {
                    Label("Run Heartbeat Now", systemImage: "play.fill")
                        .font(AuxFont.row)
                    Spacer()
                    if running { ProgressView().controlSize(.small) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(.rect)
            }
            .disabled(running || saving)
        } header: {
            Text("Last Run")
        }
    }

    private var checklistSection: some View {
        Section {
            TextEditor(text: $content)
                .font(AuxFont.code)
                .foregroundStyle(palette.ink)
                .scrollContentBackground(.hidden)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .frame(minHeight: 180)
                .accessibilityLabel("HEARTBEAT.md")
        } header: {
            Text(verbatim: "HEARTBEAT.md")
        } footer: {
            if let path = saved?.filePath {
                Text(verbatim: saved?.exists == true ? path : "\(path) is created when you save.")
                    .font(AuxFont.meta.monospaced())
                    .foregroundStyle(palette.inkSecondary)
                    .textSelection(.enabled)
            }
        }
    }

    // MARK: Parts

    private var intervalOptions: [Int] {
        Self.intervals.contains(intervalMs) ? Self.intervals : (Self.intervals + [intervalMs]).sorted()
    }

    static func interval(_ milliseconds: Int) -> String {
        let minutes = milliseconds / 60_000
        if minutes < 60 || !minutes.isMultiple(of: 60) { return "\(minutes) min" }
        return minutes == 60 ? "1 hour" : "\(minutes / 60) hours"
    }

    private static func label(_ status: RemoteHeartbeatConfig.Status) -> String {
        switch status {
        case .ok: "All clear"
        case .alert: "Needs attention"
        case .error: "Couldn’t run"
        case .skipped: "Skipped"
        }
    }

    private func tone(_ status: RemoteHeartbeatConfig.Status) -> Color {
        switch status {
        case .ok, .skipped: palette.ink
        case .alert: SwarmTone.warning(palette)
        case .error: RemoteTone.error(palette.isDark)
        }
    }

    /// An "HH:mm" clock time as a date today, for the time picker.
    private func clock(_ text: Binding<String>) -> Binding<Date> {
        Binding(
            get: {
                let parts = text.wrappedValue.split(separator: ":").compactMap { Int($0) }
                return Calendar.current.date(bySettingHour: parts.first ?? 0, minute: parts.dropFirst().first ?? 0, second: 0, of: .now) ?? .now
            },
            set: { date in
                let parts = Calendar.current.dateComponents([.hour, .minute], from: date)
                text.wrappedValue = String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
            }
        )
    }

    // MARK: Actions

    private func load() async {
        guard model.remote.isDemo || model.remote.isReady else {
            phase = .failed("Connect to \(macName) to see its heartbeat.")
            return
        }
        phase = .loading
        do {
            guard let config = try await model.remote.heartbeat(projectID: selectedProjectID) else {
                phase = .unsupported
                return
            }
            apply(config)
            phase = .loaded
        } catch is CancellationError {
        } catch let error as RemoteError where error.isUnsupported {
            phase = .unsupported
        } catch {
            phase = .failed(error.localizedDescription)
        }
    }

    private func apply(_ config: RemoteHeartbeatConfig) {
        saved = config
        enabled = config.enabled
        intervalMs = config.intervalMs
        limitsHours = config.activeHours != nil
        start = config.activeHours?.start ?? "08:00"
        end = config.activeHours?.end ?? "20:00"
        content = config.content
    }

    private func save() async {
        guard phase == .loaded, !saving else { return }
        saving = true
        defer { saving = false }
        do {
            let next = try await model.remote.setHeartbeat(
                projectID: selectedProjectID,
                enabled: enabled,
                intervalMs: intervalMs,
                activeHours: limitsHours ? .init(start: start, end: end) : nil,
                clearActiveHours: !limitsHours && saved?.activeHours != nil,
                content: content == saved?.content ? nil : content
            )
            apply(next)
            Haptics.success()
            model.showToast("heart.text.square", "Heartbeat saved")
            dismiss()
        } catch {
            Haptics.error()
            model.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }

    private func runNow() async {
        guard !running else { return }
        running = true
        defer { running = false }
        Haptics.summon()
        do {
            let result = try await model.remote.runHeartbeatNow(projectID: selectedProjectID)
            saved?.lastRunAt = result.ranAt ?? .now
            saved?.lastStatus = result.status
            saved?.lastSummary = result.summary
            switch result.status {
            case .error:
                Haptics.error()
                model.showToast("exclamationmark.triangle", result.summary.isEmpty ? "Heartbeat couldn’t run" : result.summary)
            case .alert:
                Haptics.warning()
                model.showToast("exclamationmark.triangle", "Heartbeat needs attention")
            case .ok, .skipped:
                Haptics.success()
                model.showToast("heart.text.square", result.ran ? "Heartbeat ran" : "Heartbeat skipped")
            }
        } catch {
            Haptics.error()
            model.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }
}
