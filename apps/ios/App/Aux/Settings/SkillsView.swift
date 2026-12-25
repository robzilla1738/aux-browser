import SwiftUI

struct SkillsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var query = ""
    @State private var editing: AgentSkill?

    static func filter(_ skills: [AgentSkill], query: String) -> [AgentSkill] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return skills }
        return skills.filter {
            $0.name.localizedCaseInsensitiveContains(trimmed)
                || $0.summary.localizedCaseInsensitiveContains(trimmed)
                || $0.instructions.localizedCaseInsensitiveContains(trimmed)
        }
    }

    private var filtered: [AgentSkill] {
        Self.filter(model.settings.skills, query: query)
    }

    var body: some View {
        List {
            Group {
                Section {
                    ForEach(filtered) { skill in
                        HStack(spacing: 12) {
                            Button {
                                editing = skill
                            } label: {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(skill.name).font(AuxFont.row).foregroundStyle(palette.ink)
                                    Text(skill.summary.isEmpty ? skill.instructions : skill.summary)
                                        .font(AuxFont.meta)
                                        .foregroundStyle(palette.inkSecondary)
                                        .lineLimit(2)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            Toggle("Use \(skill.name)", isOn: Binding {
                                model.settings.skills.first { $0.id == skill.id }?.isEnabled ?? false
                            } set: { enabled in
                                guard let index = model.settings.skills.firstIndex(where: { $0.id == skill.id }) else { return }
                                model.settings.skills[index].isEnabled = enabled
                            })
                            .labelsHidden()
                        }
                        .padding(.vertical, 4)
                    }
                } footer: {
                    if !model.settings.skills.isEmpty {
                        Text("For chats on this \(Device.kind). Your Mac uses its own.")
                    }
                }
            }
            .themedRows()
        }
        .overlay {
            if model.settings.skills.isEmpty {
                ContentUnavailableView {
                    Label("Teach your agent", systemImage: "book.closed")
                } description: {
                    Text("A writing style, a research method, or steps you repeat.")
                } actions: {
                    Button { editing = AgentSkill() } label: {
                        Label("Create Skill", systemImage: "plus").foregroundStyle(palette.onAccent)
                    }
                    .buttonStyle(.borderedProminent)
                }
            } else if filtered.isEmpty {
                ContentUnavailableView.search(text: query)
            }
        }
        .scrollDismissesKeyboard(.interactively)
        .scrollContentBackground(.hidden)
        .background { SpaceBackdrop(palette: palette) }
        .toggleStyle(AuxSwitchToggleStyle(tint: palette.controlTintColor))
        .navigationTitle("Skills")
        .searchable(text: $query, prompt: "Find a skill")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("Create Skill", systemImage: "plus") { editing = AgentSkill() }
            }
        }
        .sheet(item: $editing) { SkillEditor(skill: $0) }
    }
}

private struct SkillEditor: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State var skill: AgentSkill
    @State private var confirmDelete = false

    private var isNew: Bool { !model.settings.skills.contains { $0.id == skill.id } }
    private var validation: String? { skill.validationError(in: model.settings.skills) }

    var body: some View {
        NavigationStack {
            Form {
                Group {
                    Section("Name") {
                        TextField("For example, Research brief", text: $skill.name, prompt: palette.prompt("For example, Research brief"))
                            .accessibilityLabel("Skill name")
                            .font(AuxFont.body)
                    }
                    Section("Description") {
                        TextField("What should this skill help with?", text: $skill.summary, prompt: palette.prompt("What should this skill help with?"), axis: .vertical)
                            .accessibilityLabel("Skill description")
                            .lineLimit(2...4)
                    }
                    Section {
                        TextEditor(text: $skill.instructions)
                            .font(AuxFont.body)
                            .frame(minHeight: 220)
                            .accessibilityLabel("Skill instructions")
                    } header: {
                        Text("Instructions")
                    } footer: {
                        Text("When to use it, the steps, and the result you want. No passwords or keys. \(skill.instructions.count.formatted()) / \(AgentSkill.instructionsLimit.formatted())")
                    }
                    Section {
                        Toggle("Use this skill", isOn: $skill.isEnabled)
                    }
                    if let validation, !skill.name.isEmpty || !skill.instructions.isEmpty {
                        Section { Text(validation).foregroundStyle(Brand.warningText(isDark: palette.isDark)) }
                    }
                    if !isNew {
                        Section {
                            Button("Delete Skill", role: .destructive) { confirmDelete = true }
                                .foregroundStyle(Brand.dangerText(isDark: palette.isDark))
                        }
                    }
                }
                .themedRows()
            }
            .scrollDismissesKeyboard(.interactively)
            .scrollContentBackground(.hidden)
            .background { SpaceBackdrop(palette: palette) }
            .toggleStyle(AuxSwitchToggleStyle(tint: palette.controlTintColor))
            .navigationTitle(isNew ? "New Skill" : "Edit Skill")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        let saved = skill.trimmed
                        if let index = model.settings.skills.firstIndex(where: { $0.id == saved.id }) {
                            model.settings.skills[index] = saved
                        } else {
                            model.settings.skills.append(saved)
                        }
                        Haptics.success()
                        dismiss()
                    }
                    .disabled(validation != nil)
                    .fontWeight(.semibold)
                }
            }
            .confirmationDialog("Delete “\(skill.name)”?", isPresented: $confirmDelete, titleVisibility: .visible) {
                Button("Delete Skill", role: .destructive) {
                    model.settings.skills.removeAll { $0.id == skill.id }
                    dismiss()
                }
            } message: {
                Text("This removes its instructions from future replies. Your chats stay unchanged.")
            }
        }
        .tint(palette.ink)
        .interactiveDismissDisabled(skill != model.settings.skills.first { $0.id == skill.id } && (!skill.name.isEmpty || !skill.instructions.isEmpty))
        .usesFullWidth()
    }
}
