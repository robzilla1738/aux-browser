import AuxCore
import AuxRemote
import SwiftUI

/// Native "Teach Once, Run for $0" Fast Actions / Playbooks launcher and runner on iPhone and iPad.
struct RemotePlaybooksSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var loading = false
    @State private var configuring: RemoteCompiledPlaybook?
    @State private var running: PlaybookRunLaunch?
    @State private var problem: String?
    @State private var deletingID: String?

    struct PlaybookRunLaunch: Identifiable {
        let id = UUID().uuidString
        let playbook: RemoteCompiledPlaybook
        let params: [String: JSONValue]
    }

    private var playbooks: [RemoteCompiledPlaybook] {
        model.remote.compiledPlaybooks
    }

    private var macName: String {
        model.remote.host?.name ?? "your Mac"
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if !model.remote.isReady {
                        notice("macbook", "Connect to \(macName) to run Fast Actions.")
                    } else if loading && playbooks.isEmpty {
                        LoadingSkeleton(.rows, count: 4)
                            .accessibilityLabel("Loading Fast Actions from \(macName)")
                    } else if playbooks.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("No Fast Actions yet")
                                .font(AuxFont.headline)
                                .foregroundStyle(palette.ink)
                            Text("Run a task on \(macName), then tap Compile to Fast Action in chat details (⋯) to replay it deterministically for $0.")
                                .font(AuxFont.callout)
                                .foregroundStyle(palette.inkSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(16)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .workspaceCard()
                    } else {
                        VStack(spacing: 12) {
                            ForEach(playbooks) { playbook in
                                playbookCard(playbook)
                            }
                        }
                    }

                    if let problem {
                        Label(problem, systemImage: "exclamationmark.triangle")
                            .font(AuxFont.callout)
                            .foregroundStyle(RemoteTone.error(palette.isDark))
                    }
                }
                .frame(maxWidth: Layout.panel, alignment: .leading)
                .padding(.horizontal, 20)
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity)
            }
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationTitle("Fast Actions")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(role: .close) { dismiss() }
                }
            }
            .refreshable { await reload() }
            .task { await reload() }
            #if DEBUG
            .task {
                if model.remote.isDemo, UserDefaults.standard.bool(forKey: "AuxPlaybookRunDemo"),
                   let first = playbooks.first, running == nil {
                    try? await Task.sleep(for: .milliseconds(250))
                    if !Task.isCancelled {
                        running = PlaybookRunLaunch(playbook: first, params: ["branch": .string("main")])
                    }
                }
            }
            #endif
        }
        .sheet(item: $configuring) { playbook in
            PlaybookParametersSheet(playbook: playbook) { params in
                configuring = nil
                running = PlaybookRunLaunch(playbook: playbook, params: params)
            }
            .environment(model)
            .environment(\.palette, palette)
        }
        .sheet(item: $running) { launch in
            PlaybookRunSheet(launch: launch)
                .environment(model)
                .environment(\.palette, palette)
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
    }

    private func playbookCard(_ playbook: RemoteCompiledPlaybook) -> some View {
        let deleting = deletingID == playbook.id
        let header = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 10))
            : AnyLayout(HStackLayout(alignment: .top, spacing: 12))
        return VStack(alignment: .leading, spacing: 10) {
            header {
                Image(systemName: playbook.kind.symbol)
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .frame(width: 32, height: 32)
                    .background(palette.ink.opacity(palette.isDark ? 0.1 : 0.06), in: .rect(cornerRadius: 10, style: .continuous))
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 3) {
                    Text(playbook.name)
                        .font(AuxFont.row)
                        .foregroundStyle(palette.ink)
                        .lineLimit(2)
                    if let description = playbook.description, !description.isEmpty {
                        Text(description)
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkSecondary)
                            .lineLimit(2)
                    }
                    Text(metadata(playbook))
                        .font(AuxFont.meta)
                        .monospacedDigit()
                        .foregroundStyle(palette.inkTertiary)
                        .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                        .truncationMode(.middle)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)

                Button {
                    Haptics.tap()
                    start(playbook)
                } label: {
                    Label("Run", systemImage: "play.fill")
                        .font(AuxFont.meta.weight(.semibold))
                        .foregroundStyle(palette.isDark ? Brand.night : Brand.paper)
                        .padding(.horizontal, 14)
                        .frame(minHeight: 32)
                        .background(palette.ink.opacity(palette.isDark ? 0.9 : 0.95), in: .capsule)
                        .frame(minHeight: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.pressable)
                .disabled(deleting)
                .accessibilityLabel("Run \(playbook.name)")
                // The 44-point target centers its 32-point pill on the 32-point icon beside it.
                .alignmentGuide(.top) { $0[.top] + 6 }
            }

            if let latestRepair = playbook.repairs.last {
                let strip = typeSize.isAccessibilitySize
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0))
                    : AnyLayout(HStackLayout(spacing: 8))
                strip {
                    Label {
                        Text("Self-healed: \(latestRepair.summary)")
                            .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                    } icon: {
                        Image(systemName: "wrench.and.screwdriver")
                            .font(.system(size: 11, weight: .semibold))
                    }
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    .padding(.top, typeSize.isAccessibilitySize ? 8 : 0)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    Button {
                        Task { await revertRepair(playbook, repairID: latestRepair.id) }
                    } label: {
                        Text("Revert")
                            .font(AuxFont.meta.weight(.medium))
                            .foregroundStyle(palette.accentColor)
                            .padding(.horizontal, 6)
                            .frame(minHeight: 44)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Revert self-heal repair")
                }
                .padding(.leading, 10)
                .padding(.trailing, 4)
                .background(palette.ink.opacity(palette.isDark ? 0.06 : 0.04), in: .rect(cornerRadius: 12, style: .continuous))
            }
        }
        .padding(14)
        .workspaceCard(cornerRadius: 20)
        .contextMenu {
            Button("Run", systemImage: "play") { start(playbook) }
            if let repair = playbook.repairs.last {
                Button("Revert Self-Heal Repair", systemImage: "arrow.uturn.backward") {
                    Task { await revertRepair(playbook, repairID: repair.id) }
                }
            }
            Divider()
            Button("Delete", systemImage: "trash", role: .destructive) {
                Task { await deletePlaybook(playbook) }
            }
        }
    }

    /// Where it runs, how long it is, and what it costs, as one quiet line: "$0 · github.com · 4 steps · 2.1s".
    private func metadata(_ playbook: RemoteCompiledPlaybook) -> String {
        var parts = ["$0"]
        if !playbook.displayTarget.isEmpty { parts.append(playbook.displayTarget) }
        if !playbook.steps.isEmpty { parts.append(playbook.steps.count == 1 ? "1 step" : "\(playbook.steps.count) steps") }
        if let ms = playbook.stats?.lastDurationMs, ms > 0 { parts.append(Self.formatDuration(ms)) }
        return parts.joined(separator: " · ")
    }

    private func start(_ playbook: RemoteCompiledPlaybook) {
        if playbook.params.isEmpty {
            running = PlaybookRunLaunch(playbook: playbook, params: [:])
        } else {
            configuring = playbook
        }
    }

    private func notice(_ symbol: String, _ text: String) -> some View {
        HStack(spacing: 12) {
            Image(systemName: symbol)
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(palette.inkSecondary)
            Text(text)
                .font(AuxFont.callout)
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(16)
        .workspaceCard()
    }

    private func reload() async {
        loading = true
        problem = nil
        defer { loading = false }
        await model.remote.refreshCompiledPlaybooks()
    }

    private func revertRepair(_ playbook: RemoteCompiledPlaybook, repairID: String) async {
        do {
            try await model.remote.revertPlaybookRepair(playbook, repairID: repairID)
            Haptics.success()
            model.showToast("arrow.uturn.backward", "Repair reverted")
        } catch {
            Haptics.error()
            problem = error.localizedDescription
        }
    }

    private func deletePlaybook(_ playbook: RemoteCompiledPlaybook) async {
        deletingID = playbook.id
        defer { deletingID = nil }
        do {
            try await model.remote.deleteCompiledPlaybook(playbook)
            Haptics.close()
        } catch {
            Haptics.error()
            problem = error.localizedDescription
        }
    }

    static func formatDuration(_ ms: Int) -> String {
        if ms < 1_000 { return "\(ms)ms" }
        let seconds = Double(ms) / 1_000
        return seconds < 10 ? String(format: "%.1fs", seconds) : "\(Int(seconds.rounded()))s"
    }
}

/// Collects typed parameters cleanly before triggering a deterministic Fast Action run.
struct PlaybookParametersSheet: View {
    let playbook: RemoteCompiledPlaybook
    let onRun: ([String: JSONValue]) -> Void

    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var textValues: [String: String] = [:]
    @State private var boolValues: [String: Bool] = [:]

    private var canRun: Bool {
        playbook.params.allSatisfy { param in
            guard param.required else { return true }
            switch param.type {
            case .boolean: return true
            case .string:
                return !(textValues[param.name] ?? param.initialText).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            case .number:
                let raw = (textValues[param.name] ?? param.initialText).trimmingCharacters(in: .whitespacesAndNewlines)
                return Double(raw) != nil
            }
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                Group {
                    Section {
                        ForEach(playbook.params) { param in
                            switch param.type {
                            case .boolean:
                                Toggle(param.label, isOn: boolBinding(param))
                                    .font(AuxFont.callout)
                                    .toggleStyle(AuxSwitchToggleStyle(tint: palette.controlTintColor))
                            case .number:
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(param.required ? "\(param.label) *" : param.label)
                                        .font(AuxFont.meta)
                                        .foregroundStyle(palette.inkSecondary)
                                        .accessibilityHidden(true)
                                    TextField(param.label, text: textBinding(param), prompt: palette.prompt(param.defaultValue ?? "0"))
                                        .keyboardType(.decimalPad)
                                        .font(AuxFont.code)
                                        .accessibilityLabel(param.required ? "\(param.label), required" : param.label)
                                }
                            case .string:
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(param.required ? "\(param.label) *" : param.label)
                                        .font(AuxFont.meta)
                                        .foregroundStyle(palette.inkSecondary)
                                        .accessibilityHidden(true)
                                    TextField(param.label, text: textBinding(param), prompt: palette.prompt(param.defaultValue ?? param.label))
                                        .font(AuxFont.callout)
                                        .textInputAutocapitalization(.never)
                                        .autocorrectionDisabled()
                                        .accessibilityLabel(param.required ? "\(param.label), required" : param.label)
                                }
                            }
                        }
                    } header: {
                        Text("Parameters")
                    } footer: {
                        Text("Runs deterministically on your Mac with 0 model calls.")
                    }

                    Section {
                        Button {
                            Haptics.tap()
                            onRun(Self.encode(params: playbook.params, textValues: textValues, boolValues: boolValues))
                        } label: {
                            HStack {
                                Spacer()
                                Label("Run Fast Action", systemImage: "play.fill")
                                    .font(AuxFont.row)
                                Spacer()
                            }
                        }
                        .disabled(!canRun)
                    }
                }
                .themedRows()
            }
            .scrollContentBackground(.hidden)
            .scrollDismissesKeyboard(.interactively)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationTitle(playbook.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(role: .close) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
    }

    private func textBinding(_ param: RemotePlaybookParam) -> Binding<String> {
        Binding(
            get: { textValues[param.name] ?? param.initialText },
            set: { textValues[param.name] = $0 }
        )
    }

    private func boolBinding(_ param: RemotePlaybookParam) -> Binding<Bool> {
        Binding(
            get: { boolValues[param.name] ?? param.initialBool },
            set: { boolValues[param.name] = $0 }
        )
    }

    static func encode(params: [RemotePlaybookParam], textValues: [String: String], boolValues: [String: Bool]) -> [String: JSONValue] {
        var encoded: [String: JSONValue] = [:]
        for param in params {
            switch param.type {
            case .boolean:
                encoded[param.name] = .bool(boolValues[param.name] ?? param.initialBool)
            case .number:
                let raw = (textValues[param.name] ?? param.initialText).trimmingCharacters(in: .whitespacesAndNewlines)
                if let value = Double(raw) { encoded[param.name] = .number(value) }
            case .string:
                let raw = (textValues[param.name] ?? param.initialText).trimmingCharacters(in: .whitespacesAndNewlines)
                if !raw.isEmpty { encoded[param.name] = .string(raw) }
            }
        }
        return encoded
    }
}

/// Live step-by-step deterministic execution view for a Fast Action run.
struct PlaybookRunSheet: View {
    let launch: RemotePlaybooksSheet.PlaybookRunLaunch

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var result: RemotePlaybookRunResult?
    @State private var failure: String?
    @State private var reverting = false
    @State private var reverted = false

    private var liveProgress: RemotePlaybookRunProgress? {
        model.remote.activePlaybookProgress[launch.id]
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    statusHeader
                    stepList
                    if let result, result.repaired, !reverted {
                        HStack(spacing: 12) {
                            Image(systemName: "wrench.and.screwdriver")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(palette.inkSecondary)
                                .accessibilityHidden(true)
                            Text(result.repairEntry?.summary ?? "A step selector changed and was self-healed.")
                                .font(AuxFont.callout)
                                .foregroundStyle(palette.inkSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            Button {
                                Task { await revertRepair(result.repairEntry?.id) }
                            } label: {
                                Text("Revert")
                                    .font(AuxFont.meta)
                                    .foregroundStyle(palette.accentColor)
                                    .opacity(reverting ? 0 : 1)
                                    .overlay { if reverting { ProgressView().controlSize(.small) } }
                                    .padding(.horizontal, 6)
                                    .frame(minHeight: 44)
                                    .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .disabled(reverting)
                            .accessibilityLabel("Revert self-heal repair")
                        }
                        .padding(.vertical, 4)
                        .padding(.leading, 12)
                        .padding(.trailing, 6)
                        .workspaceCard(cornerRadius: 16)
                    }
                    if let failure {
                        Label(failure, systemImage: "exclamationmark.triangle")
                            .font(AuxFont.callout)
                            .foregroundStyle(RemoteTone.error(palette.isDark))
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .workspaceCard(cornerRadius: 16)
                    }
                }
                .frame(maxWidth: Layout.panel, alignment: .leading)
                .padding(.horizontal, 20)
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity)
            }
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationTitle(launch.playbook.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                        .fontWeight(.semibold)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .task { await run() }
    }

    private var statusHeader: some View {
        let llmCalls = result?.llmCalls ?? liveProgress?.llmCalls ?? 0
        let duration = result?.durationMs ?? liveProgress?.durationMs ?? 0
        let finished = result != nil || failure != nil
        return HStack(spacing: 12) {
            if !finished {
                RemoteSpinner(color: palette.ink, lineWidth: 1.8)
                    .frame(width: 18, height: 18)
            } else if result?.ok == true {
                Image(systemName: result?.repaired == true ? "wrench.and.screwdriver" : "checkmark.circle.fill")
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(RemoteTone.attention(palette.isDark))
            } else {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(RemoteTone.error(palette.isDark))
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(!finished ? "Running on \(model.macName)…" : result?.ok == true ? (result?.repaired == true ? "Completed · Self-healed" : "Completed") : "Run failed")
                    .font(AuxFont.headline)
                    .foregroundStyle(palette.ink)
                HStack(spacing: 8) {
                    Text(llmCalls == 0 ? "$0 · 0 model calls" : "\(llmCalls) model repair call\(llmCalls == 1 ? "" : "s")")
                    if duration > 0 {
                        Text("· \(RemotePlaybooksSheet.formatDuration(duration))")
                            .monospacedDigit()
                    }
                }
                .font(AuxFont.meta)
                .foregroundStyle(palette.inkSecondary)
            }
            Spacer(minLength: 0)
        }
        .padding(14)
        .workspaceCard(cornerRadius: 18)
        .accessibilityElement(children: .combine)
    }

    private var stepList: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(launch.playbook.steps.enumerated()), id: \.element.id) { idx, step in
                let state = stepState(for: idx)
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    stepMarker(state)
                        .frame(width: 16, height: 16)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(step.intent)
                            .font(AuxFont.callout)
                            .foregroundStyle(state == .pending ? palette.inkTertiary : palette.ink)
                            .fixedSize(horizontal: false, vertical: true)
                        if state == .healed {
                            Text("Self-healed")
                                .font(AuxFont.label.weight(.medium))
                                .foregroundStyle(RemoteTone.attention(palette.isDark))
                        }
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(step.intent)
                .accessibilityValue(state.spoken)
            }
        }
        .padding(.vertical, 4)
        .workspaceCard(cornerRadius: 18)
    }

    private enum StepVisualState {
        case pending, running, ok, healed, failed

        var spoken: String {
            switch self {
            case .pending: "Waiting"
            case .running: "Running"
            case .ok: "Done"
            case .healed: "Done, self-healed"
            case .failed: "Failed"
            }
        }
    }

    private func stepState(for index: Int) -> StepVisualState {
        if let result {
            if let executed = result.steps.first(where: { $0.index == index }) {
                switch executed.status {
                case .ok: return .ok
                case .healed: return .healed
                case .failed: return .failed
                case .running: return .running
                case .skipped: return .pending
                }
            }
            return result.ok ? .ok : .pending
        }
        guard let progress = liveProgress else { return index == 0 ? .running : .pending }
        if index < progress.stepIndex { return .ok }
        if index == progress.stepIndex {
            switch progress.status {
            case "healed": return .healed
            case "ok": return .ok
            case "failed": return .failed
            default: return .running
            }
        }
        return .pending
    }

    @ViewBuilder
    private func stepMarker(_ state: StepVisualState) -> some View {
        switch state {
        case .pending:
            Circle().fill(palette.inkTertiary.opacity(0.35)).frame(width: 6, height: 6)
        case .running:
            RemoteSpinner(color: palette.ink, lineWidth: 1.5).frame(width: 12, height: 12)
        case .ok:
            Image(systemName: "checkmark").font(.system(size: 11, weight: .bold)).foregroundStyle(RemoteTone.attention(palette.isDark))
        case .healed:
            Image(systemName: "wrench.and.screwdriver").font(.system(size: 11, weight: .semibold)).foregroundStyle(RemoteTone.attention(palette.isDark))
        case .failed:
            Image(systemName: "xmark").font(.system(size: 11, weight: .bold)).foregroundStyle(RemoteTone.error(palette.isDark))
        }
    }

    private func run() async {
        do {
            let outcome = try await model.remote.runCompiledPlaybook(launch.playbook, params: launch.params, runID: launch.id)
            withAnimation(Motion.snappy) { result = outcome }
            if outcome.ok { Haptics.success() } else {
                Haptics.error()
                failure = outcome.error ?? "Fast Action stopped with an error."
            }
        } catch {
            Haptics.error()
            failure = error.localizedDescription
        }
    }

    private func revertRepair(_ repairID: String?) async {
        reverting = true
        defer { reverting = false }
        do {
            try await model.remote.revertPlaybookRepair(launch.playbook, repairID: repairID)
            Haptics.success()
            reverted = true
            model.showToast("arrow.uturn.backward", "Repair reverted")
        } catch {
            Haptics.error()
            failure = error.localizedDescription
        }
    }
}

/// Compiles a settled Mac chat into a reusable $0 Fast Action directly from iPhone/iPad.
struct CompilePlaybookSheet: View {
    let preview: RemotePlaybookCompilePreview
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var name: String
    @State private var description: String
    @State private var compiling = false
    @State private var compiled: RemoteCompiledPlaybook?
    @State private var problem: String?
    @State private var runningLaunch: RemotePlaybooksSheet.PlaybookRunLaunch?

    init(preview: RemotePlaybookCompilePreview) {
        self.preview = preview
        _name = State(initialValue: preview.draftName)
        _description = State(initialValue: preview.draftDescription)
    }

    var body: some View {
        NavigationStack {
            Form {
                Group {
                    if let compiled {
                        Section {
                            VStack(alignment: .leading, spacing: 8) {
                                HStack(spacing: 8) {
                                    Image(systemName: "checkmark.circle.fill")
                                        .font(.system(size: 18, weight: .semibold))
                                        .foregroundStyle(RemoteTone.attention(palette.isDark))
                                    Text("Saved “\(compiled.name)”")
                                        .font(AuxFont.headline)
                                        .foregroundStyle(palette.ink)
                                }
                                Text("\(compiled.steps.count) deterministic \(compiled.steps.count == 1 ? "step" : "steps") · replays for $0 without model calls.")
                                    .font(AuxFont.callout)
                                    .foregroundStyle(palette.inkSecondary)
                            }
                            .padding(.vertical, 4)
                            Button("Run Now") {
                                runningLaunch = .init(playbook: compiled, params: [:])
                            }
                            .font(AuxFont.row)
                            Button("Done") { dismiss() }
                        }
                    } else {
                        Section("Fast Action") {
                            TextField("Name", text: $name, prompt: palette.prompt("Action name"))
                                .font(AuxFont.body)
                            TextField("Description (optional)", text: $description, prompt: palette.prompt("What it automates"), axis: .vertical)
                                .font(AuxFont.body)
                                .lineLimit(2...4)
                        }
                        Section("Compiled Plan") {
                            HStack {
                                Text("Deterministic Steps")
                                    .foregroundStyle(palette.inkSecondary)
                                Spacer()
                                Text("\(preview.stepCount) · $0/run")
                                    .monospacedDigit()
                                    .foregroundStyle(palette.ink)
                            }
                            .font(AuxFont.callout)
                            .accessibilityElement(children: .combine)
                            if !preview.draftParams.isEmpty {
                                HStack {
                                    Text("Parameters")
                                        .font(AuxFont.callout)
                                        .foregroundStyle(palette.inkSecondary)
                                    Spacer()
                                    Text(preview.draftParams.map(\.name).joined(separator: ", "))
                                        .font(AuxFont.code)
                                        .foregroundStyle(palette.ink)
                                        .lineLimit(2)
                                        .truncationMode(.middle)
                                }
                                .accessibilityElement(children: .combine)
                            }
                        }
                        if let problem {
                            Section {
                                Label(problem, systemImage: "exclamationmark.triangle")
                                    .font(AuxFont.callout)
                                    .foregroundStyle(RemoteTone.error(palette.isDark))
                            }
                        }
                        Section {
                            Button {
                                Task { await compile() }
                            } label: {
                                Label("Compile to Fast Action", systemImage: "bolt.horizontal")
                                    .font(AuxFont.row)
                                    .opacity(compiling ? 0 : 1)
                                    .overlay { if compiling { ProgressView().controlSize(.small) } }
                                    .frame(maxWidth: .infinity, minHeight: 44)
                                    .contentShape(.rect)
                            }
                            .disabled(compiling || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        }
                    }
                }
                .themedRows()
            }
            .scrollContentBackground(.hidden)
            .scrollDismissesKeyboard(.interactively)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationTitle("Compile Fast Action")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(role: .close) { dismiss() }
                }
            }
        }
        .sheet(item: $runningLaunch) { launch in
            PlaybookRunSheet(launch: launch)
                .environment(model)
                .environment(\.palette, palette)
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
    }

    private func compile() async {
        compiling = true
        problem = nil
        defer { compiling = false }
        do {
            let saved = try await model.agent.compileCurrentChatToPlaybook(name: name, description: description)
            Haptics.success()
            withAnimation(Motion.snappy) { compiled = saved }
        } catch {
            Haptics.error()
            problem = error.localizedDescription
        }
    }
}
