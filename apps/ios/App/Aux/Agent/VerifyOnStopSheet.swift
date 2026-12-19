import AuxRemote
import SwiftUI

struct VerifyOnStopSheet: View {
    let agent: AgentStore
    private let timeouts: [Int]
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var draft: RemoteVerifyOnStopConfig
    @State private var command = ""
    @State private var saveFailed = false

    init(agent: AgentStore, config: RemoteVerifyOnStopConfig) {
        self.agent = agent
        var draft = config
        draft.timeoutMs = RemoteVerifyOnStopConfig.clampedTimeout(config.timeoutMs)
        _draft = State(initialValue: draft)
        let presets = [30_000, 60_000, 120_000, 300_000, 600_000, 900_000]
        timeouts = presets.contains(draft.timeoutMs) ? presets : (presets + [draft.timeoutMs]).sorted()
    }

    var body: some View {
        NavigationStack {
            Form {
                Group {
                    Section {
                        Toggle("Enable Verify on Stop", isOn: $draft.enabled)
                        Toggle("Auto-detect project checks", isOn: $draft.autoDetect)
                    } footer: {
                        if !draft.detectedCommands.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("Detected").font(AuxFont.meta)
                                Text(verbatim: draft.detectedCommands.joined(separator: "\n"))
                                    .font(AuxFont.code)
                                    .textSelection(.enabled)
                            }
                            .foregroundStyle(palette.inkSecondary)
                            .padding(.top, 2)
                            .accessibilityElement(children: .ignore)
                            .accessibilityLabel("Detected commands")
                            .accessibilityValue(draft.detectedCommands.joined(separator: ", "))
                        }
                    }
                    customCommands
                    Section {
                        Picker("Timeout", selection: $draft.timeoutMs) {
                            ForEach(timeouts, id: \.self) { milliseconds in
                                Text(verbatim: Self.timeoutLabel(milliseconds)).tag(milliseconds)
                            }
                        }
                        .pickerStyle(.menu)
                        Toggle("Run on read-only chats", isOn: $draft.runOnReadOnly)
                    }
                    if draft.hasChatOverride {
                        Section {
                            Button("Reset to Project Default") { save(clearOverride: true) }
                        }
                    }
                }
                .themedRows()
            }
            .font(AuxFont.body)
            .foregroundStyle(palette.ink)
            .toggleStyle(AuxSwitchToggleStyle(tint: palette.isDark ? palette.ink.opacity(0.36) : palette.ink))
            .environment(\.defaultMinListRowHeight, 44)
            .scrollContentBackground(.hidden)
            .background { SpaceBackdrop(palette: palette) }
            .navigationTitle("Verify on Stop")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { save() }
                }
            }
        }
        .tint(palette.ink)
        .disabled(agent.changingVerifyOnStop)
        .interactiveDismissDisabled(agent.changingVerifyOnStop)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .alert("Couldn’t Save Verify on Stop", isPresented: $saveFailed) {
            Button("OK") {}
        } message: {
            Text("Your edits are still here. Try saving again.")
        }
    }

    private var customCommands: some View {
        Section {
            ForEach(Array(draft.commands.enumerated()), id: \.offset) { index, item in
                HStack(spacing: 8) {
                    Text(verbatim: item)
                        .font(AuxFont.code)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button {
                        draft.commands.remove(at: index)
                        Haptics.tick()
                    } label: {
                        Image(systemName: "minus.circle")
                            .foregroundStyle(palette.inkSecondary)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Remove \(item)")
                }
            }
            .onDelete { draft.commands.remove(atOffsets: $0) }
            if draft.commands.count < RemoteVerifyOnStopConfig.maxCommands {
                let layout = typeSize.isAccessibilitySize
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0))
                    : AnyLayout(HStackLayout(spacing: 8))
                layout {
                    TextField("Shell command", text: $command)
                        .font(AuxFont.code)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.done)
                        .onSubmit(addCommand)
                        .frame(minHeight: 44)
                    Button(action: addCommand) {
                        Text("Add")
                            .font(AuxFont.row)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .disabled(trimmedCommand.isEmpty)
                    .accessibilityLabel("Add command")
                }
            }
        } header: {
            Text("Custom Commands").font(AuxFont.meta)
        }
    }

    private var trimmedCommand: String { command.trimmingCharacters(in: .whitespacesAndNewlines) }

    private func addCommand() {
        guard !trimmedCommand.isEmpty, draft.commands.count < RemoteVerifyOnStopConfig.maxCommands else { return }
        draft.commands.append(trimmedCommand)
        command = ""
        Haptics.tick()
    }

    private func save(clearOverride: Bool = false) {
        if !clearOverride { addCommand() }
        Task {
            guard !agent.changingVerifyOnStop else { return }
            if await agent.saveVerifyOnStop(draft, clearOverride: clearOverride) {
                dismiss()
            } else {
                saveFailed = true
            }
        }
    }

    static func timeoutLabel(_ milliseconds: Int) -> String {
        if milliseconds.isMultiple(of: 60_000) { return "\(milliseconds / 60_000)m" }
        let seconds = Double(milliseconds) / 1_000
        return "\(seconds.formatted(.number.precision(.fractionLength(0...3))))s"
    }
}
