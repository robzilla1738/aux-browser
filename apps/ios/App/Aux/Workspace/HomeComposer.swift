import AuxCore
import AuxRemote
import PhotosUI
import SwiftUI

/// The composer's capsule keeps its text legible as rows scroll underneath. Opened up for typing, its card turns
/// nearly solid so the rows behind never read through what's being written; one modifier either way, so the field
/// inside keeps its place (and its focus) as it opens.
struct ComposerCapsule: ViewModifier {
    var expanded = false
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 26, style: .continuous)
        content
            .frame(minHeight: 52)
            .background(palette.card.opacity(reduceTransparency ? 1 : expanded ? 0.95 : 0.76), in: shape)
            .glassEffect(.clear.interactive(), in: shape)
    }
}

/// A text field with a leading symbol or control and a trailing send, clear or voice button. Expanded, the field takes
/// its own row and `footer`'s controls sit under it, beside the model and send.
struct TextComposer<Leading: View>: View {
    @Binding var text: String
    var editing: FocusState<Bool>.Binding
    var placeholder: String
    var isSearch = false
    /// Code's field shows the model the chat will start with.
    var showsModel = false
    var expanded = false
    /// Whether what's written can go yet: attachments still being copied in hold it back.
    var canSend = true
    var footer: AnyView?
    @ViewBuilder var leading: () -> Leading
    var submit: (String) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .body) private var promptWidth: CGFloat = 160

    /// Where the caret is, for a line break from a hardware keyboard.
    @State private var selection: TextSelection?
    /// What the field holds. It's the field's own while you type; `text` follows it (see `DraftSync`).
    @State private var fieldText = ""
    @State private var draftSync = DraftSync()
    /// What the field held when listening began; what's heard is added after it.
    @State private var typedBeforeListening = ""

    static func combineVoiceDraft(prefix: String, heard: String) -> String {
        let base = prefix.trimmingCharacters(in: .whitespacesAndNewlines)
        let spoken = heard.trimmingCharacters(in: .whitespacesAndNewlines)
        if base.isEmpty { return spoken }
        if spoken.isEmpty { return base }
        return "\(base) \(spoken)"
    }

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var field: some View {
        TextField("", text: $fieldText, selection: $selection, prompt: palette.prompt(model.voice.isActive ? "Listening…" : placeholder), axis: isSearch ? .horizontal : .vertical)
            .font(AuxFont.body)
            .foregroundStyle(palette.ink)
            .tint(palette.ink)
            .lineLimit(expanded ? 1...8 : 1...5)
            .multilineTextAlignment(.leading)
            .accessibilityIdentifier("composer.field")
            .focused(editing)
            .submitLabel(isSearch ? .search : .send)
            .syncsDraft($fieldText, with: text, sync: $draftSync) { text = $0 }
    }

    private var hasModelPicker: Bool {
        showsModel && (!model.remote.models.isEmpty || model.agent.remoteComposerProject(forNewChat: true)?.modelPolicy?.hasRules == true)
    }

    var body: some View {
        // The field keeps one place in the tree whether open or not, so opening the composer never takes its focus.
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 0) {
                if !expanded { leading() }
                input
                    // At rest on one line the model's name gives way to its mark before the prompt is cut short. At the
                    // accessibility sizes the model has a line of its own.
                    .frame(minWidth: expanded || typeSize.isAccessibilitySize ? nil : promptWidth)
                    .padding(.leading, expanded ? 16 : 0)
                    .padding(.trailing, expanded ? 12 : 0)
                    .padding(.top, expanded ? 14 : 0)
                    .padding(.bottom, expanded ? 6 : 0)
                if !expanded {
                    if hasModelPicker && !typeSize.isAccessibilitySize {
                        ComposerModelButton(forNewChat: true)
                    }
                    trailing
                }
            }
            .frame(minHeight: 52)
            if expanded, let footer {
                // Pictured at a large size, the controls take a row of their own above the model and send.
                if typeSize.isAccessibilitySize {
                    footer.padding(.horizontal, 6)
                }
                HStack(spacing: 2) {
                    if !typeSize.isAccessibilitySize { footer }
                    Spacer(minLength: 4)
                    if hasModelPicker { ComposerModelButton(forNewChat: true) }
                    trailing
                }
                .padding(.leading, 6)
            } else if hasModelPicker && typeSize.isAccessibilitySize {
                ComposerModelButton(forNewChat: true)
                    .frame(maxWidth: .infinity, alignment: .trailing)
                    .padding(.trailing, 8)
                    .padding(.bottom, 6)
            }
        }
        .modifier(ComposerCapsule(expanded: expanded))
    }

    private var input: some View {
        // A message breaks its line on Shift-Return, as a chat's composer does; a search has one line.
        Group {
            if isSearch { field.onSubmit(send) } else { field.messageReturn(text: $fieldText, selection: $selection, focused: editing, send: send) }
        }
        .accessibilityLabel(placeholder)
        #if DEBUG
        .onAppear { TypingCheck.startIfRequested() }
        #endif
        .onChange(of: model.voice.isActive) { _, listening in
            if listening, typedBeforeListening.isEmpty { typedBeforeListening = trimmed }
        }
        .onChange(of: model.voice.transcript) { _, heard in
            guard model.voice.isActive, !heard.isEmpty else { return }
            text = Self.combineVoiceDraft(prefix: typedBeforeListening, heard: heard)
        }
    }

    @ViewBuilder
    private var trailing: some View {
        if isSearch, !text.isEmpty {
            iconButton("xmark.circle.fill", "Clear search") { text = "" }
        } else if !isSearch, !trimmed.isEmpty, !model.voice.isActive {
            Button(action: send) {
                Image(systemName: "arrow.up")
                    .font(.system(size: 15, weight: .bold))
                    .foregroundStyle(palette.isDark ? Brand.night : Brand.paper)
                    .frame(width: 36, height: 36)
                    .background(palette.ink.opacity(canSend ? 1 : 0.35), in: .circle)
                    .frame(width: 46, height: 46)
            }
            .buttonStyle(.pressable)
            .pointerHighlight(in: .circle)
            .disabled(!canSend)
            .accessibilityLabel("Send")
            .motionTransition(.scale.combined(with: .opacity))
        } else {
            VoiceButton(voice: model.voice, size: 36) {
                if model.voice.isActive {
                    model.voice.finish()
                } else {
                    editing.wrappedValue = false
                    typedBeforeListening = trimmed
                    // What's heard goes into the field to read over; it's sent only when you send it.
                    model.voice.start { heard in
                        text = Self.combineVoiceDraft(prefix: typedBeforeListening, heard: heard)
                        typedBeforeListening = ""
                        if isSearch { send() }
                    }
                }
            }
            .frame(width: 46, height: 46)
        }
    }

    private func iconButton(_ symbol: String, _ label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 18, weight: .medium))
                .foregroundStyle(palette.inkTertiary)
                .frame(width: 46, height: 46)
        }
        .buttonStyle(.plain)
        .pointerHighlight(in: .circle)
        .accessibilityLabel(label)
    }

    private func send() {
        // Return can come in with the keys before it, ahead of the field's last change reaching `text`.
        if let typed = draftSync.fieldChanged(fieldText) { text = typed }
        guard !isSearch else {
            editing.wrappedValue = false
            return
        }
        let message = trimmed
        guard !message.isEmpty, canSend else { return }
        Haptics.summon()
        text = ""
        typedBeforeListening = ""
        editing.wrappedValue = false
        submit(message)
    }
}

struct ComposerLeadingIcon: View {
    var symbol: String
    @Environment(\.palette) private var palette

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: 18, weight: .medium))
            .foregroundStyle(palette.inkSecondary)
            .frame(width: 46, height: 46)
            .accessibilityHidden(true)
    }
}

extension TextComposer where Leading == ComposerLeadingIcon {
    init(text: Binding<String>, editing: FocusState<Bool>.Binding, placeholder: String, leadingSymbol: String,
         isSearch: Bool = false, showsModel: Bool = false, submit: @escaping (String) -> Void) {
        self.init(text: text, editing: editing, placeholder: placeholder, isSearch: isSearch, showsModel: showsModel,
                  leading: { ComposerLeadingIcon(symbol: leadingSymbol) }, submit: submit)
    }
}

/// Code's composer: a new chat on a Mac. At rest it's one row; while you write it opens to everything the chat starts
/// with: photos, files and the camera, the Mac, project and worktree, the access and plan mode, and the model.
struct CodeComposer: View {
    @Binding var draft: String
    var editing: FocusState<Bool>.Binding
    var projectID: String?

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// What's picked for the new chat, copied in here until it's sent; then it goes to the chat.
    @State private var attachments = RemoteAttachments()
    @State private var pickingPhotos = false
    @State private var pickedPhotos: [PhotosPickerItem] = []
    @State private var pickingFiles = false
    @State private var takingPhoto = false
    @State private var namingWorktree = false

    private var remote: RemoteStore { model.remote }
    private var chosen: String? { projectID ?? remote.newChat.projectID }
    private var worktree: String? { chosen != nil ? remote.newChat.worktreeBranch : nil }
    private var hasAttachments: Bool { !attachments.items.isEmpty || attachments.preparing > 0 }
    private var expanded: Bool { editing.wrappedValue || hasAttachments || !draft.isEmpty }

    var body: some View {
        TextComposer(text: $draft, editing: editing, placeholder: placeholder, showsModel: true, expanded: expanded,
                     canSend: attachments.isReady, footer: AnyView(footer), leading: { projectMenu(showsName: false) }) { text in
            start(text)
        }
        .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: expanded)
        .animation(Motion.snappy, value: attachments.items.map(\.id))
        .photosPicker(isPresented: $pickingPhotos, selection: $pickedPhotos, maxSelectionCount: 6, matching: .images, preferredItemEncoding: .current)
        .onChange(of: pickedPhotos) { _, photos in
            guard !photos.isEmpty else { return }
            attachments.add(photos: photos)
            pickedPhotos = []
        }
        .fileImporter(isPresented: $pickingFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { picked in
            if case .success(let files) = picked { attachments.add(files: files) }
        }
        .fullScreenCover(isPresented: $takingPhoto) {
            CameraCapture { file in attachments.add(files: [file]) }
                .ignoresSafeArea()
        }
        .sheet(isPresented: $namingWorktree) {
            WorktreeSheet(branch: worktree ?? "", base: remote.newChat.worktreeBase ?? "") { branch, base in
                remote.newChat.worktreeBranch = branch
                remote.newChat.worktreeBase = base
            }
            .environment(\.palette, palette)
        }
        #if DEBUG
        .task {
            if remote.isDemo, UserDefaults.standard.bool(forKey: "AuxComposerDemo") {
                try? await Task.sleep(for: .milliseconds(500))
                editing.wrappedValue = true
            }
        }
        #endif
    }

    /// Starts the chat in the project picked, with what's attached, and opens it.
    private func start(_ text: String) {
        let swarm = remote.isDemo || remote.features.contains(.swarm) ? ChatComposer.swarmTask(text) : nil
        let goal = remote.features.contains(.chatGoals) ? RemoteGoalCommand(draft: text) : nil
        if swarm == .some(nil) || goal == .show {
            draft = swarm == nil ? "/goal " : "/swarm "
            editing.wrappedValue = true
            return
        }
        remote.newChat.projectID = chosen
        let files = attachments.items
        model.agent.newChat(target: .mac)
        if !files.isEmpty {
            model.agent.attachments.restore(files, missing: [])
            // The copies now belong to the chat; a fresh holder keeps them from being discarded here.
            attachments = RemoteAttachments()
        }
        if let task = swarm ?? nil {
            model.agent.draft = text
            model.showChat()
            model.agent.startSwarm(task, draft: text)
        } else if goal != nil {
            model.agent.draft = text
            model.showChat()
            model.agent.send()
        } else {
            model.showChat(prompt: text)
        }
    }

    // MARK: Expanded controls

    private var footer: some View {
        VStack(alignment: .leading, spacing: 6) {
            if hasAttachments { attachedFiles }
            if let notice = attachments.notice {
                Text(notice)
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    .padding(.horizontal, 10)
            }
            ViewThatFits(in: .horizontal) {
                controls(showsNames: true)
                controls(showsNames: false)
            }
        }
    }

    private func controls(showsNames: Bool) -> some View {
        HStack(spacing: 2) {
            attachMenu
            projectMenu(showsName: showsNames)
            accessMenu(showsName: showsNames)
        }
    }

    private var attachMenu: some View {
        Menu {
            Button("Photo Library", systemImage: "photo.on.rectangle") { pickingPhotos = true }
            Button("Take Photo", systemImage: "camera") { takingPhoto = true }
                .disabled(!UIImagePickerController.isSourceTypeAvailable(.camera))
            Button("Choose File", systemImage: "doc") { pickingFiles = true }
        } label: {
            ComposerControlLabel(symbol: "plus", title: nil)
        }
        .menuOrder(.fixed)
        .simultaneousGesture(TapGesture().onEnded { Haptics.tap() })
        .accessibilityLabel("Attach")
    }

    /// The Mac, project and worktree the chat starts in.
    private func projectMenu(showsName: Bool) -> some View {
        Menu {
            if remote.hosts.count > 1, projectID == nil {
                Picker("Mac", selection: Binding(get: { remote.host?.id ?? "" }, set: { id in
                    Haptics.tick()
                    remote.selectedHostID = id
                })) {
                    ForEach(remote.hosts) { mac in
                        Label(mac.name, systemImage: mac.state == .online ? "macbook" : "moon").tag(mac.id)
                    }
                }
                .pickerStyle(.menu)
            }
            if projectID == nil {
                Picker("Project", selection: Binding(get: { remote.newChat.projectID }, set: { next in
                    Haptics.tick()
                    remote.newChat.projectID = next
                    if next == nil {
                        remote.newChat.worktreeBranch = nil
                        remote.newChat.worktreeBase = nil
                    }
                })) {
                    Text("No Project").tag(String?.none)
                    ForEach(remote.sortedProjects.filter { !$0.archived }) { project in
                        if let ssh = remote.sshHost(forProjectID: project.id) {
                            Text("\(project.name) · \(ssh.host.name)").tag(Optional(project.id))
                        } else {
                            Text(project.name).tag(Optional(project.id))
                        }
                    }
                }
            }
            if chosen != nil {
                Section("Worktree") {
                    Button {
                        remote.newChat.worktreeBranch = nil
                        remote.newChat.worktreeBase = nil
                    } label: {
                        Label("Current Branch", systemImage: worktree == nil ? "checkmark" : "arrow.triangle.branch")
                    }
                    Button {
                        remote.newChat.worktreeBranch = ""
                        remote.newChat.worktreeBase = nil
                    } label: {
                        Label("New Worktree (Auto)", systemImage: worktree == "" ? "checkmark" : "plus.square.on.square")
                    }
                    Button {
                        namingWorktree = true
                    } label: {
                        if let worktree, !worktree.isEmpty {
                            Label("Worktree: \(worktree)", systemImage: "checkmark")
                        } else {
                            Label("Named Worktree…", systemImage: "pencil")
                        }
                    }
                }
            }
        } label: {
            if showsName {
                ComposerControlLabel(symbol: worktree != nil ? "arrow.triangle.branch" : "folder", title: projectTitle)
            } else {
                Image(systemName: worktree != nil ? "arrow.triangle.branch" : "folder")
                    .font(.system(size: 18, weight: .medium))
                    .foregroundStyle(palette.inkSecondary)
                    .frame(width: 46, height: 46)
                    .contentShape(.rect)
            }
        }
        .menuOrder(.fixed)
        .pointerHighlight(in: .circle)
        .simultaneousGesture(TapGesture().onEnded { Haptics.tap() })
        .accessibilityLabel(projectID == nil ? "Mac, project and worktree" : "Worktree")
        .accessibilityValue(accessibilitySummary)
    }

    /// What the new chat may do, and whether it plans first.
    private func accessMenu(showsName: Bool) -> some View {
        let access = remote.newChat.access
        let planning = remote.newChat.planMode
        return Menu {
            Picker("Access", selection: Binding(get: { access }, set: { mode in
                Haptics.tick()
                remote.newChat.access = mode
            })) {
                ForEach(RemotePermissionMode.all) { option in
                    Label {
                        Text(option.title)
                        Text(option.detail)
                    } icon: {
                        Image(systemName: Self.accessSymbol(option))
                    }
                    .tag(option)
                }
            }
            if remote.features.contains(.planMode) || planning {
                Section {
                    Toggle(isOn: Binding(get: { planning }, set: { on in
                        Haptics.tick()
                        remote.newChat.planMode = on
                    })) {
                        Label("Plan Mode", systemImage: "list.clipboard")
                        Text("Plans first, and asks before it changes anything.")
                    }
                }
            }
        } label: {
            ComposerControlLabel(symbol: planning ? "list.clipboard" : Self.accessSymbol(access),
                                 title: showsName ? (planning ? "Plan" : access.title) : nil)
        }
        .menuOrder(.fixed)
        .simultaneousGesture(TapGesture().onEnded { Haptics.tap() })
        .accessibilityLabel("Access")
        .accessibilityValue(planning ? "Plan mode, \(access.title)" : access.title)
    }

    static func accessSymbol(_ mode: RemotePermissionMode) -> String {
        switch mode {
        case .readOnly: "book"
        case .fullAccess: "bolt"
        default: "checkmark.shield"
        }
    }

    /// The photos and files going with the new chat, in a row that scrolls sideways when it's full.
    private var attachedFiles: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                ForEach(attachments.items) { item in
                    attachedFile(item).motionTransition(.scale(scale: 0.9).combined(with: .opacity))
                }
                if attachments.preparing > 0 {
                    ProgressView()
                        .controlSize(.small)
                        .frame(width: 30, height: 30)
                        .background(palette.ink.opacity(0.06), in: .rect(cornerRadius: 10, style: .continuous))
                        .accessibilityLabel("Adding attachments")
                }
            }
            .padding(.horizontal, 10)
        }
        .scrollIndicators(.hidden)
    }

    private func attachedFile(_ item: PendingAttachment) -> some View {
        HStack(spacing: 8) {
            Group {
                if let thumbnail = item.thumbnail {
                    Image(uiImage: thumbnail).resizable().scaledToFill()
                } else {
                    Image(systemName: item.isImage ? "photo" : "doc")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(palette.inkTertiary)
                }
            }
            .frame(width: 20, height: 20)
            .clipShape(.rect(cornerRadius: 5, style: .continuous))
            Text(item.name)
                .font(AuxFont.meta)
                .foregroundStyle(palette.ink)
                .lineLimit(1)
                .truncationMode(.middle)
                .frame(maxWidth: 150)
            Button {
                Haptics.tap()
                attachments.remove(item.id)
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(palette.inkTertiary)
                    .frame(width: 36, height: 30)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .padding(.leading, -8)
            .padding(.trailing, -6)
            .accessibilityLabel("Remove \(item.name)")
        }
        .padding(.leading, 5)
        .frame(height: 30)
        .background(palette.ink.opacity(0.06), in: .rect(cornerRadius: 10, style: .continuous))
    }

    private var projectTitle: String {
        guard let project = remote.project(chosen) else { return remote.hosts.count > 1 ? remote.host?.name ?? "No project" : "No project" }
        guard let worktree else { return project.name }
        return worktree.isEmpty ? "\(project.name) · new worktree" : "\(project.name) · \(worktree)"
    }

    private var accessibilitySummary: String {
        let mac = remote.hosts.count > 1 ? "\(remote.host?.name ?? "Mac"), " : ""
        let project = remote.project(chosen)?.name ?? "No project"
        guard let worktree else { return mac + project }
        return mac + (worktree.isEmpty ? "\(project), new worktree" : "\(project), worktree \(worktree)")
    }

    private var placeholder: String {
        if let project = remote.project(chosen) {
            if let worktree {
                return worktree.isEmpty ? "New worktree in \(project.name)" : "New worktree \(worktree)"
            }
            return "New chat in \(project.name)"
        }
        if !remote.isReady { return "Queue for \(remote.host?.name ?? "your Mac")" }
        return "Ask \(remote.host?.name ?? "your Mac")"
    }
}

/// A control in the open composer's foot: an icon, and a short label when there's room, in the muted ink.
private struct ComposerControlLabel: View {
    var symbol: String
    var title: String?
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: symbol)
                .font(.system(size: 15, weight: .medium))
            if let title {
                Text(title)
                    .font(AuxFont.meta)
                    .lineLimit(1)
                    .fixedSize()
            }
        }
        .foregroundStyle(palette.inkSecondary)
        .padding(.horizontal, title == nil ? 6 : 9)
        .frame(minWidth: 36, minHeight: 36)
        .contentShape(.capsule)
        .pointerHighlight(in: .capsule)
    }
}

/// Names the worktree a new chat starts in, and optionally the branch it starts from.
private struct WorktreeSheet: View {
    var save: (String, String?) -> Void
    @State private var branch: String
    @State private var base: String
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @FocusState private var focused: Bool

    init(branch: String, base: String, save: @escaping (String, String?) -> Void) {
        _branch = State(initialValue: branch)
        _base = State(initialValue: base)
        self.save = save
    }

    var body: some View {
        NavigationStack {
            Form {
                Group {
                    Section {
                        TextField("Branch name (e.g. feat/auth)", text: $branch)
                            .focused($focused)
                        TextField("Base branch (optional)", text: $base)
                    } footer: {
                        Text("Starts this coding chat in an isolated APFS worktree on your Mac.").font(AuxFont.meta)
                    }
                    .font(AuxFont.body)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.done)
                    .onSubmit(use)
                }
                .themedRows()
            }
            .scrollContentBackground(.hidden)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .sheetHeader("New Worktree", done: use)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(role: .close) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .onAppear { focused = true }
    }

    private func use() {
        let cleanBranch = branch.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanBranch.isEmpty else { return }
        let cleanBase = base.trimmingCharacters(in: .whitespacesAndNewlines)
        save(cleanBranch, cleanBase.isEmpty ? nil : cleanBase)
        dismiss()
    }
}

/// The camera, for a photo to attach: the shot is saved as a JPEG for the attachments to copy in.
private struct CameraCapture: UIViewControllerRepresentable {
    var captured: (URL) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ picker: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: CameraCapture
        init(_ parent: CameraCapture) { self.parent = parent }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let image = info[.originalImage] as? UIImage, let data = image.jpegData(compressionQuality: 0.85) {
                let file = FileManager.default.temporaryDirectory.appending(path: "Photo \(Date.now.formatted(.iso8601.dateSeparator(.dash).timeSeparator(.omitted))).jpg")
                if (try? data.write(to: file)) != nil { parent.captured(file) }
            }
            parent.dismiss()
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            parent.dismiss()
        }
    }
}
