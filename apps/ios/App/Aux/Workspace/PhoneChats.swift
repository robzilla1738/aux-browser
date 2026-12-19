import AuxAI
import AuxCore
import SwiftUI

/// Code on this device: the agent's chats that run here, with your own model, the one working first and the rest by
/// day, and this device's projects above them. A project opens to its own chats, and new ones start in it. A new chat
/// starts from the composer below.
struct PhoneChats: View {
    var insets: EdgeInsets

    /// The project on this device Code shows, kept between launches; the composer starts new chats in it.
    static let openProjectKey = "code.phoneProject"

    @Environment(AppModel.self) private var model
    @Environment(\.hasWideWorkspace) private var wide
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @AppStorage(Self.openProjectKey) private var openProjectID: String?
    /// The project being made (nil id) or edited.
    @State private var editing: LocalProject?
    @State private var deletingChat: LocalChat?

    /// The chat working here right now, if any.
    private var activeID: String? {
        model.agent.target == .phone && model.agent.isRunning ? model.agent.chatID : nil
    }

    private var project: LocalProject? { model.localProject(openProjectID) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 28) {
                header
                if wide, project == nil {
                    CodeOverviewColumns { chatGroups } projects: { projects }
                } else {
                    if project == nil { projects }
                    chatGroups
                }
            }
            // The chat just used moves to the top while it covers the list; going back shows it there rather than
            // replaying the move under the transition.
            .animation(nil, value: model.localChats.map(\.id))
            .animation(nil, value: activeID)
            .workspacePanel(expanded: wide && project == nil)
            .padding(.top, insets.top)
            .padding(.bottom, insets.bottom)
            .frame(maxWidth: .infinity)
        }
        .scrollIndicators(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .scrollEdgeEffectStyle(.soft, for: .vertical)
        .sheet(item: $editing) { project in
            LocalProjectSheet(project: project) { saved in
                if model.localProject(saved.id) == nil { withAnimation(Motion.snappy) { openProjectID = saved.id } }
                model.saveLocalProject(saved)
            } onDelete: {
                withAnimation(Motion.snappy) { openProjectID = nil }
                model.deleteLocalProject(project.id)
            }
            .environment(model)
            .environment(\.palette, palette)
        }
        // A project deleted elsewhere (or on another launch) leaves Code on all of this device's chats.
        .onChange(of: model.localProjects.map(\.id), initial: true) { _, ids in
            if let id = openProjectID, !ids.contains(id) { openProjectID = nil }
        }
        .alert(
            "Delete Chat?",
            isPresented: Binding(get: { deletingChat != nil }, set: { if !$0 { deletingChat = nil } }),
            presenting: deletingChat
        ) { chat in
            Button("Delete", role: .destructive) {
                Haptics.close()
                model.deleteChat(chat.id)
                deletingChat = nil
            }
            Button("Cancel", role: .cancel) { deletingChat = nil }
        } message: { chat in
            Text("“\(chat.title.isEmpty ? "New chat" : chat.title)” will be removed from this \(Device.kind).")
        }
    }

    @ViewBuilder
    private var chatGroups: some View {
        let chats = model.localChats.filter { project == nil || $0.projectID == project?.id }
        let active = chats.filter { $0.id == activeID }
        let rest = chats.filter { $0.id != activeID }
        if chats.isEmpty {
            Text(project == nil ? "No chats yet" : "No chats in this project yet. Start one below.")
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
        }
        if !active.isEmpty { section("Active", active, showsTime: false) }
        ForEach(LocalChatDay.group(rest), id: \.day) { group in
            section(group.day.title, group.chats, showsTime: group.day == .today)
        }
    }

    @ViewBuilder
    private var header: some View {
        if let project {
            VStack(alignment: .leading, spacing: 8) {
                Button {
                    Haptics.tap()
                    withAnimation(Motion.snappy) { openProjectID = nil }
                } label: {
                    Label("This \(Device.kind)", systemImage: "chevron.backward")
                        .font(AuxFont.row)
                        .foregroundStyle(palette.inkSecondary)
                        .frame(minHeight: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                Menu {
                    Button("Edit Project…", systemImage: "pencil") { editing = project }
                    Button("New Chat Here", systemImage: "square.and.pencil") { startChat(in: project) }
                } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(project.name)
                            .font(AuxFont.display)
                            .displayTracking()
                            .foregroundStyle(palette.ink)
                            .lineLimit(3)
                            .multilineTextAlignment(.leading)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(palette.inkSecondary)
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .simultaneousGesture(TapGesture().onEnded { Haptics.tap() })
                .accessibilityHint("Edit this project or start a chat in it")
                Text(project.instructions.isEmpty ? answersWith : project.instructions)
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(2)
            }
        } else {
            VStack(alignment: .leading, spacing: 8) {
                Text("This \(Device.kind)")
                    .font(AuxFont.display)
                    .displayTracking()
                    .foregroundStyle(palette.ink)
                Text(answersWith)
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(2)
            }
        }
    }

    private var projects: some View {
        FoldableSection("Projects", count: model.localProjects.count, key: "phone") {
            FlowLayout(spacing: 8) {
                ForEach(model.localProjects) { project in
                    LocalProjectChip(project: project) {
                        withAnimation(Motion.snappy) { openProjectID = project.id }
                    } onNewChat: {
                        startChat(in: project)
                    } onEdit: {
                        editing = project
                    }
                }
                NewProjectChip { editing = LocalProject(name: "") }
            }
        }
    }

    private func startChat(in project: LocalProject) {
        Haptics.summon()
        model.agent.newChat(target: .phone)
        model.agent.phoneProjectID = project.id
        model.showChat()
    }

    private var answersWith: String {
        guard let chosen = model.agent.effectiveModel else { return "Add a model in Settings › AI to chat here" }
        return chosen.provider == .onDevice ? "Answers on this \(Device.kind), privately" : "Answers with your \(chosen.provider.title) key"
    }

    private func section(_ title: String, _ chats: [LocalChat], showsTime: Bool) -> some View {
        FoldableSection(title, count: chats.count, key: "phone") {
            CardRows(items: chats) { chat in row(chat, showsTime: showsTime) }
        }
    }

    private func row(_ chat: LocalChat, showsTime: Bool) -> some View {
        Button {
            Haptics.open()
            model.agent.openLocal(chat)
            model.showChat(chatID: chat.id)
        } label: {
            HStack(spacing: 12) {
                Text(chat.title.isEmpty ? "New chat" : chat.title)
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                Spacer(minLength: 8)
                if chat.id == activeID {
                    RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.5).frame(width: 12, height: 12)
                } else if showsTime {
                    Text(RemoteTime.short(chat.updatedAt))
                        .font(AuxFont.meta)
                        .monospacedDigit()
                        .foregroundStyle(palette.inkTertiary)
                }
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 50)
            .contentShape(.rect)
        }
        .buttonStyle(PressableStyle(scale: 0.98))
        .pointerHighlight(in: .rect(cornerRadius: 18, style: .continuous))
        .contextMenu {
            Button("Delete Chat", systemImage: "trash", role: .destructive) {
                deletingChat = chat
            }
        }
        .accessibilityAction(named: "Delete Chat") {
            deletingChat = chat
        }
    }
}

/// This device's chats under the days they were last used, as the Mac's are grouped.
enum LocalChatDay {
    static func group(_ chats: [LocalChat], now: Date = .now) -> [(day: RemoteChatDay, chats: [LocalChat])] {
        let grouped = Dictionary(grouping: chats) { RemoteChatDay.of($0.updatedAt, now: now) }
        return RemoteChatDay.allCases.compactMap { day in grouped[day].map { (day, $0) } }
    }
}

/// One of this device's projects, as a chip like the Mac's.
private struct LocalProjectChip: View {
    var project: LocalProject
    var onOpen: () -> Void
    var onNewChat: () -> Void
    var onEdit: () -> Void
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        Button {
            Haptics.open()
            onOpen()
        } label: {
            HStack(spacing: 7) {
                ProjectGlyph(size: 18)
                    .foregroundStyle(palette.inkSecondary)
                Text(project.name)
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                    .multilineTextAlignment(.leading)
            }
            .padding(.leading, 9)
            .padding(.trailing, 14)
            .padding(.vertical, 9)
            .frame(minHeight: 38)
            .background(palette.ink.opacity(palette.isDark ? 0.08 : 0.06), in: .capsule)
            .contentShape(.capsule)
        }
        .buttonStyle(.pressable)
        .pointerHighlight(in: .capsule)
        .contextMenu {
            Button("New Chat Here", systemImage: "square.and.pencil", action: onNewChat)
            Button("Edit Project…", systemImage: "pencil", action: onEdit)
        }
        .accessibilityLabel(project.name)
        .accessibilityHint("Shows its chats. Touch and hold for more.")
    }
}
