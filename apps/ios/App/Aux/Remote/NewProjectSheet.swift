import AuxCore
import AuxRemote
import SwiftUI

/// A new Project on the Mac on screen, as its Projects page makes one: a new folder in Aux's Projects folder, a folder
/// already on the Mac, or a GitHub link cloned there. It opens the Project once the Mac has made it.
struct NewProjectSheet: View {
    enum Source: Hashable { case newFolder, macFolder, gitHub, ssh }

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var source = Source.newFolder
    @State private var name = ""
    @State private var color = RemoteProjectColor.mono
    @State private var folder = ""
    @State private var link = ""
    @State private var selectedSshHostID = ""
    @State private var detectedSshProjects: [RemoteSshDetectedProject] = []
    @State private var loadingSshProjects = false
    @State private var busy: String?
    @State private var problem: String?
    @State private var clone: RemoteClonePlan?
    @State private var work: Task<Void, Never>?
    @FocusState private var focused: Field?

    private enum Field { case name, folder, link }

    private var remote: RemoteStore { model.remote }
    private var macName: String { remote.host?.name ?? "your Mac" }

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                Form {
                    Group {
                        Section {
                            sourceRow(.newFolder, "New Folder in Aux", "An empty folder in Aux’s Projects folder", "folder.badge.plus")
                            sourceRow(.macFolder, "Folder on \(macName)", "A folder that’s already there", "macbook")
                            if remote.canCloneProjects {
                                sourceRow(.gitHub, "Clone from GitHub", "A repository, branch or pull request", "arrow.down.circle")
                            }
                            if !remote.sshInventory.hosts.isEmpty {
                                sourceRow(.ssh, "Remote SSH Host", "A folder on a configured SSH machine", "server.rack")
                            }
                        } header: {
                            Text("Where it lives")
                        }
                        switch source {
                        case .newFolder: details
                        case .macFolder: folderSection; details
                        case .gitHub: linkSection
                        case .ssh: sshSection; details
                        }
                    }
                    .themedRows()
                    .disabled(busy != nil)
                }
                .scrollContentBackground(.hidden)
                .scrollDismissesKeyboard(.interactively)
                // A solid bar, so what scrolls under it never shows through the title and its buttons.
                .toolbarBackground(palette.background, for: .navigationBar)
                .toolbarBackgroundVisibility(.visible, for: .navigationBar)
                .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
                .navigationTitle("New Project")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(role: .close) { cancel() }
                            .accessibilityLabel("Cancel")
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        if busy != nil {
                            ProgressView().tint(palette.ink)
                        } else {
                            Button(role: .confirm) { create() }
                                .disabled(!canCreate)
                                .accessibilityLabel(source == .gitHub ? "Clone" : "Create")
                        }
                    }
                }
                .safeAreaInset(edge: .bottom) { status }
                .revealsFocus(focused, in: proxy)
            }
        }
        .tint(palette.ink)
        .presentationDetents([.large])
        .presentationCornerRadius(34)
        .interactiveDismissDisabled(busy != nil)
        .onChange(of: source) { _, source in
            problem = nil
            focused = switch source {
            case .newFolder: .name
            case .macFolder: .folder
            case .gitHub: .link
            case .ssh: .folder
            }
            if source == .ssh {
                if selectedSshHostID.isEmpty, let first = remote.sshInventory.hosts.first?.id {
                    selectedSshHostID = first
                }
                Task { await loadSshProjects() }
            }
        }
        .onChange(of: selectedSshHostID) { _, _ in
            guard source == .ssh else { return }
            Task { await loadSshProjects() }
        }
        #if DEBUG
        .task {
            if remote.isDemo, UserDefaults.standard.bool(forKey: "AuxNewSshProjectDemo"),
               let first = remote.sshInventory.hosts.first?.id {
                selectedSshHostID = first
                source = .ssh
                await loadSshProjects()
            }
        }
        #endif
    }

    // MARK: Sections

    private func sourceRow(_ value: Source, _ title: String, _ detail: String, _ symbol: String) -> some View {
        Button {
            Haptics.tick()
            withAnimation(Motion.snappy) { source = value }
        } label: {
            HStack(spacing: 14) {
                Image(systemName: symbol)
                    .font(.system(size: 18, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .frame(width: 28)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(AuxFont.row).foregroundStyle(palette.ink)
                    Text(detail).font(AuxFont.meta).foregroundStyle(palette.inkSecondary)
                }
                Spacer(minLength: 8)
                Image(systemName: "checkmark")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(palette.accentColor)
                    .opacity(source == value ? 1 : 0)
            }
            .padding(.vertical, 4)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(source == value ? [.isButton, .isSelected] : .isButton)
    }

    @ViewBuilder
    private var details: some View {
        Section {
            TextField("Name", text: $name, prompt: palette.prompt("Project name"))
                .font(AuxFont.body)
                .textInputAutocapitalization(.words)
                .submitLabel(.done)
                .focused($focused, equals: .name)
                .onSubmit { if canCreate { create() } }
                .id(Field.name)
        } header: {
            Text("Name")
        } footer: {
            if let problem = nameProblem { Text(problem) }
        }
        Section {
            colors
        } header: {
            Text("Color on \(macName)")
        }
    }

    private var colors: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 10) {
                ForEach(RemoteProjectColor.allCases) { each in
                    Button {
                        Haptics.tick()
                        color = each
                    } label: {
                        Circle()
                            .fill(swatch(each))
                            .frame(width: 26, height: 26)
                            .overlay { Circle().strokeBorder(palette.ink.opacity(each == color ? 0.9 : 0), lineWidth: 2).padding(-4) }
                            .frame(width: 40, height: 40)
                            .contentShape(.circle)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(each.rawValue.capitalized)
                    .accessibilityAddTraits(each == color ? [.isButton, .isSelected] : .isButton)
                }
            }
            .padding(.vertical, 2)
        }
        .scrollIndicators(.hidden)
    }

    private var folderSection: some View {
        Section {
            TextField("Folder", text: $folder, prompt: palette.prompt("/Users/you/Code/project"))
                .font(AuxFont.body.monospaced())
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .focused($focused, equals: .folder)
                .id(Field.folder)
                .onChange(of: folder) { old, new in
                    // The folder's name is the Project's until one is typed, as on the Mac.
                    if name.isEmpty || name == Self.lastPart(old) { name = String(Self.lastPart(new).prefix(RemoteProject.nameLimit)) }
                }
            if !suggestions.isEmpty {
                ScrollView(.horizontal) {
                    HStack(spacing: 8) {
                        ForEach(suggestions, id: \.self) { parent in
                            Button {
                                Haptics.tick()
                                folder = parent.hasSuffix("/") ? parent : parent + "/"
                                focused = .folder
                            } label: {
                                Label(MacHome.shortPath(parent), systemImage: "folder")
                                    .font(AuxFont.meta)
                                    .foregroundStyle(palette.ink)
                                    .padding(.horizontal, 12)
                                    .frame(minHeight: 34)
                                    .background(palette.ink.opacity(palette.isDark ? 0.08 : 0.06), in: .capsule)
                                    .frame(minHeight: 44)
                                    .contentShape(.rect)
                            }
                            .buttonStyle(.pressable)
                        }
                    }
                }
                .scrollIndicators(.hidden)
            }
        } header: {
            Text("Folder on \(macName)")
        } footer: {
            Text("The folder’s full path on the Mac. Aux works in it and keeps its files where they are.")
        }
    }

    private var linkSection: some View {
        Section {
            TextField("Link", text: $link, prompt: palette.prompt("https://github.com/owner/repository"))
                .font(AuxFont.body)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .submitLabel(.go)
                .focused($focused, equals: .link)
                .onSubmit { if canCreate { create() } }
                .id(Field.link)
            if UIPasteboard.general.hasURLs, link.isEmpty {
                PasteButton(payloadType: URL.self) { urls in
                    if let url = urls.first { link = url.absoluteString }
                }
                .labelStyle(.titleAndIcon)
                .buttonBorderShape(.capsule)
            }
        } header: {
            Text("GitHub link")
        } footer: {
            Text("\(macName) clones it into Aux’s Projects folder and names the Project after the repository. Private repositories use the Mac’s own Git sign-in.")
        }
    }

    @ViewBuilder
    private var sshSection: some View {
        Section {
            Picker("SSH Host", selection: $selectedSshHostID) {
                ForEach(remote.sshInventory.hosts) { host in
                    Text("\(host.name) · \(host.displayAddress)").tag(host.id)
                }
            }
            TextField("Remote Path", text: $folder, prompt: palette.prompt("/srv/project"))
                .font(AuxFont.body.monospaced())
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .focused($focused, equals: .folder)
                .id(Field.folder)
                .onChange(of: folder) { old, new in
                    if name.isEmpty || name == Self.lastPart(old) { name = String(Self.lastPart(new).prefix(RemoteProject.nameLimit)) }
                }
            if loadingSshProjects {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Scanning repositories…")
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                }
            } else if !detectedSshProjects.isEmpty {
                ScrollView(.horizontal) {
                    HStack(spacing: 8) {
                        ForEach(detectedSshProjects) { candidate in
                            Button {
                                Haptics.tick()
                                folder = candidate.path
                                name = String(candidate.name.prefix(RemoteProject.nameLimit))
                            } label: {
                                Label(candidate.name, systemImage: candidate.isGit ? "arrow.triangle.branch" : "folder")
                                    .font(AuxFont.meta)
                                    .foregroundStyle(palette.ink)
                                    .padding(.horizontal, 12)
                                    .frame(minHeight: 34)
                                    .background(palette.ink.opacity(palette.isDark ? 0.08 : 0.06), in: .capsule)
                                    .frame(minHeight: 44)
                                    .contentShape(.rect)
                            }
                            .buttonStyle(.pressable)
                            .accessibilityValue(candidate.isGit ? "Git repository" : "Folder")
                            .accessibilityAddTraits(folder == candidate.path ? .isSelected : [])
                        }
                    }
                }
                .scrollIndicators(.hidden)
            }
        } header: {
            Text("SSH Machine")
        } footer: {
            Text("Creates a Project on \(macName) connected to this remote directory over SSH.")
        }
    }

    private func loadSshProjects() async {
        guard !selectedSshHostID.isEmpty else { return }
        loadingSshProjects = true
        defer { loadingSshProjects = false }
        let hostID = selectedSshHostID
        let defaultPath = remote.sshInventory.hosts.first(where: { $0.id == hostID })?.defaultPath
        detectedSshProjects = (try? await remote.loadSshDetectedProjects(sshHostID: hostID, rootPath: defaultPath)) ?? []
    }

    /// What's under way, or why it stopped, over the bottom edge where the keyboard can't hide it.
    @ViewBuilder
    private var status: some View {
        if busy != nil || problem != nil {
            HStack(spacing: 10) {
                if let busy {
                    ProgressView().controlSize(.small).tint(palette.inkSecondary)
                    Text(busy)
                } else if let problem {
                    Image(systemName: "exclamationmark.circle")
                    Text(problem)
                }
                Spacer(minLength: 0)
            }
            .font(AuxFont.callout)
            .foregroundStyle(palette.inkSecondary)
            .padding(.horizontal, 18)
            .padding(.vertical, 14)
            .glassEffect(.regular, in: .rect(cornerRadius: 20, style: .continuous))
            .padding(.horizontal, 16)
            .padding(.bottom, 8)
            .transition(.move(edge: .bottom).combined(with: .opacity))
            .accessibilityElement(children: .combine)
        }
    }

    // MARK: Making it

    private var nameProblem: String? {
        name.isEmpty ? nil : RemoteProject.nameProblem(name)
    }

    private var trimmedFolder: String {
        var path = folder.trimmingCharacters(in: .whitespacesAndNewlines)
        while path.count > 1, path.hasSuffix("/") { path.removeLast() }
        return path
    }

    private var canCreate: Bool {
        guard busy == nil, remote.host != nil else { return false }
        switch source {
        case .newFolder: return RemoteProject.nameProblem(name) == nil
        case .macFolder: return RemoteProject.nameProblem(name) == nil && trimmedFolder.hasPrefix("/")
        case .gitHub: return link.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().hasPrefix("https://github.com/")
        case .ssh: return !selectedSshHostID.isEmpty && RemoteProject.nameProblem(name) == nil && trimmedFolder.hasPrefix("/")
        }
    }

    /// The folders the Mac's Projects already sit in, most used first: where a new one most likely is.
    private var suggestions: [String] {
        let folders = remote.projects.flatMap { (project: RemoteProject) -> [String] in
            [project.workspacePath].compactMap { $0 } + project.additionalFolders
        }
        let parents = folders.map { ($0 as NSString).deletingLastPathComponent }.filter { $0.count > 1 }
        let counts = Dictionary(parents.map { ($0, 1) }, uniquingKeysWith: +)
        return counts.keys.sorted { (counts[$0]!, $1) > (counts[$1]!, $0) }.prefix(4).map { $0 }
    }

    private static func lastPart(_ path: String) -> String {
        path.split(separator: "/").last.map(String.init) ?? ""
    }

    private func create() {
        guard canCreate, let host = remote.host?.id else { return }
        focused = nil
        problem = nil
        let source = source, name = name, color = color, folder = trimmedFolder, link = link
        work = Task {
            do {
                let project: RemoteProject?
                switch source {
                case .newFolder, .macFolder:
                    withAnimation(Motion.snappy) { busy = "Making it on \(macName)…" }
                    project = try await remote.createProject(name: name, color: color, location: source == .newFolder ? .newFolder : .folder(folder), host: host)
                case .gitHub:
                    withAnimation(Motion.snappy) { busy = "Reading the link…" }
                    let plan = try await remote.planProjectClone(link, host: host)
                    clone = plan
                    withAnimation(Motion.snappy) { busy = "Cloning \(plan.name)\(plan.targetName.isEmpty ? "" : " · \(plan.targetName)")…" }
                    project = try await remote.cloneProject(plan, host: host)
                    clone = nil
                case .ssh:
                    let sshHostName = remote.sshInventory.hosts.first(where: { $0.id == selectedSshHostID })?.name ?? "SSH host"
                    withAnimation(Motion.snappy) { busy = "Connecting to \(sshHostName)…" }
                    project = try await remote.createSshProject(sshHostID: selectedSshHostID, remotePath: folder, name: name, color: color, host: host)
                }
                guard !Task.isCancelled else { return }
                guard let project else {
                    withAnimation(Motion.snappy) { busy = nil }
                    return
                }
                Haptics.success()
                dismiss()
                model.go(to: .project(id: project.id))
            } catch {
                guard !Task.isCancelled else { return }
                Haptics.error()
                withAnimation(Motion.snappy) {
                    busy = nil
                    problem = error.localizedDescription
                }
            }
        }
    }

    /// Cancel stops a clone on the Mac too, so nothing half made is left in its Projects folder.
    private func cancel() {
        work?.cancel()
        if let clone, let host = remote.host?.id { Task { await remote.cancelProjectClone(clone, host: host) } }
        dismiss()
    }

    private func swatch(_ color: RemoteProjectColor) -> Color {
        switch color {
        case .mono: palette.inkSecondary
        case .red: Color(RGBColor("#FF6467"))
        case .orange: Color(RGBColor("#FF6900"))
        case .amber: Color(RGBColor("#FE9A00"))
        case .yellow: Color(RGBColor("#F0B100"))
        case .lime: Color(RGBColor("#7CCF00"))
        case .green: Color(RGBColor("#00C950"))
        case .emerald: Color(RGBColor("#00BC7D"))
        case .cyan: Color(RGBColor("#00B8DB"))
        case .sky: Color(RGBColor("#00A6F4"))
        case .blue: Color(RGBColor("#2B7FFF"))
        case .indigo: Color(RGBColor("#615FFF"))
        case .violet: Color(RGBColor("#8E51FF"))
        case .fuchsia: Color(RGBColor("#E12AFB"))
        case .pink: Color(RGBColor("#F6339A"))
        case .slate: Color(RGBColor("#62748E"))
        }
    }
}
