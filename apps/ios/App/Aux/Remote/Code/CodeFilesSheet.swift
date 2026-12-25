import AuxCore
import AuxRemote
import SwiftUI

/// A repository's folders as a tree built from the Mac's flat list of paths.
struct CodeFileTree: Equatable {
    var folders: [String] = []
    var files: [String] = []

    /// What sits directly in `folder` ("" for the top): its folders, then its files, each by name.
    init(paths: [String], in folder: String) {
        let prefix = folder.isEmpty ? "" : folder + "/"
        var folderNames = Set<String>()
        for path in paths where path.hasPrefix(prefix) {
            let rest = path.dropFirst(prefix.count)
            if let slash = rest.firstIndex(of: "/") {
                folderNames.insert(String(rest[..<slash]))
            } else if !rest.isEmpty {
                files.append(String(rest))
            }
        }
        let order: (String, String) -> Bool = { $0.localizedStandardCompare($1) == .orderedAscending }
        folders = folderNames.sorted(by: order)
        files.sort(by: order)
    }
}

/// A Mac chat's or Project's repository to read: its folders, a search across every file, and each file in Geist Mono
/// with line numbers, where lines can be copied or asked about in the chat (a new chat in the Project, for a Project).
struct CodeFilesSheet: View {
    let scope: RemoteRepositoryScope
    /// A file to open straight away, at a line.
    var path: String?
    var line: Int?

    init(session: RemoteSession, path: String? = nil, line: Int? = nil) {
        self.init(scope: .chat(session.id), path: path, line: line)
    }

    init(scope: RemoteRepositoryScope, path: String? = nil, line: Int? = nil) {
        self.scope = scope
        self.path = path
        self.line = line
    }

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var trail: [CodeFilesRoute] = []
    @State private var paths: [String]?
    @State private var truncated = false
    @State private var problem: String?

    var body: some View {
        NavigationStack(path: $trail) {
            CodeFolderList(scope: scope, folder: "", paths: paths, truncated: truncated, problem: problem) { await load() }
                .navigationDestination(for: CodeFilesRoute.self) { route in
                    switch route {
                    case .folder(let folder):
                        CodeFolderList(scope: scope, folder: folder, paths: paths, truncated: truncated, problem: problem) { await load() }
                    case .file(let path, let line):
                        CodeFileView(scope: scope, path: path, line: line)
                    }
                }
        }
        .task {
            if let path, trail.isEmpty { trail = [.file(path, line: line)] }
            await load()
        }
        .presentationSizing(.page)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
        .usesFullWidth()
    }

    private func load() async {
        problem = nil
        do {
            let listed = try await model.remote.repositoryFiles(in: scope)
            paths = listed.paths
            truncated = listed.truncated
        } catch is CancellationError {
            return
        } catch {
            problem = error.localizedDescription
        }
    }
}

enum CodeFilesRoute: Hashable {
    case folder(String)
    case file(String, line: Int?)
}

/// One folder's folders and files, with a search across the whole repository at the top.
private struct CodeFolderList: View {
    let scope: RemoteRepositoryScope
    let folder: String
    let paths: [String]?
    let truncated: Bool
    let problem: String?
    let reload: () async -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var results: RemoteFileSearch?
    @State private var searchProblem: String?

    private var isTop: Bool { folder.isEmpty }
    private var title: String { isTop ? "Files" : folder.split(separator: "/").last.map(String.init) ?? folder }

    var body: some View {
        List {
            if !query.trimmingCharacters(in: .whitespaces).isEmpty {
                searchResults
            } else if let problem {
                CodeNote(text: problem, systemImage: "exclamationmark.triangle") { Task { await reload() } }
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
            } else if let paths {
                let tree = CodeFileTree(paths: paths, in: folder)
                if tree.folders.isEmpty && tree.files.isEmpty {
                    CodeNote(text: "This folder is empty.")
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(Color.clear)
                }
                ForEach(tree.folders, id: \.self) { name in
                    NavigationLink(value: CodeFilesRoute.folder(isTop ? name : "\(folder)/\(name)")) {
                        CodeFileRow(name: name, detail: nil, isFolder: true)
                    }
                }
                ForEach(tree.files, id: \.self) { name in
                    NavigationLink(value: CodeFilesRoute.file(isTop ? name : "\(folder)/\(name)", line: nil)) {
                        CodeFileRow(name: name, detail: nil, isFolder: false)
                    }
                }
                if truncated && isTop {
                    Text("This repository is large, so only part of it is listed. Search finds the rest.")
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                        .listRowBackground(Color.clear)
                }
            } else {
                HStack(spacing: 8) {
                    RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.5).frame(width: 14, height: 14)
                    Text("Reading the files…").font(AuxFont.callout).foregroundStyle(palette.inkSecondary)
                }
                .frame(minHeight: 44)
                .listRowBackground(Color.clear)
            }
        }
        .scrollContentBackground(.hidden)
        .themedRows()
        .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: isTop ? .always : .automatic),
                    prompt: isTop ? "Search files, or name:line" : "Search all files")
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .task(id: query) { await search() }
        .refreshable { await reload() }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if isTop {
                ToolbarItem(placement: .topBarLeading) {
                    Button(role: .close) { dismiss() }.accessibilityLabel("Close Files")
                }
            }
        }
    }

    @ViewBuilder private var searchResults: some View {
        if let searchProblem {
            CodeNote(text: searchProblem, systemImage: "exclamationmark.triangle")
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
        } else if let results {
            if results.paths.isEmpty {
                CodeNote(text: "No files match.")
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
            }
            ForEach(results.paths, id: \.self) { path in
                let name = path.split(separator: "/").last.map(String.init) ?? path
                let folder = path.split(separator: "/").dropLast().joined(separator: "/")
                NavigationLink(value: CodeFilesRoute.file(path, line: results.line)) {
                    CodeFileRow(name: name, detail: [folder.isEmpty ? nil : folder, results.line.map { "line \($0)" }].compactMap { $0 }.joined(separator: " · "),
                                isFolder: false)
                }
            }
            if results.total > results.paths.count {
                Text("\(results.total - results.paths.count) more match. Type more of the name to narrow it down.")
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                    .listRowBackground(Color.clear)
            }
        }
    }

    private func search() async {
        let text = query.trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else {
            results = nil
            return
        }
        do {
            try await Task.sleep(for: .milliseconds(180))
            results = try await model.remote.searchFiles(in: scope, query: text)
            searchProblem = nil
        } catch is CancellationError {
            return
        } catch {
            searchProblem = error.localizedDescription
        }
    }
}

private struct CodeFileRow: View {
    let name: String
    let detail: String?
    let isFolder: Bool

    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: isFolder ? "folder" : "doc.text")
                .font(AuxFont.row)
                .foregroundStyle(palette.inkSecondary)
                .frame(width: 22)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(name)
                    .font(AuxFont.code)
                    .foregroundStyle(palette.ink)
                    .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                    .truncationMode(.middle)
                if let detail, !detail.isEmpty {
                    Text(detail)
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                        .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                        .truncationMode(.head)
                }
            }
        }
        .frame(minHeight: 44)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(isFolder ? "\(name), folder" : name)
    }
}

/// One file read whole, in Geist Mono with line numbers. Lines can be chosen to copy or to ask about in the chat.
struct CodeFileView: View {
    let scope: RemoteRepositoryScope
    let path: String
    var line: Int?

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var file: RemoteSourceFile?
    @State private var problem: String?
    @State private var wrapLines = false
    @State private var showsPreview = false
    @State private var selection: DiffSelection?

    private var preview: ReplyDocumentKind? { ReplyDocumentKind(filename: name) }
    private var name: String { path.split(separator: "/").last.map(String.init) ?? path }
    private var isProject: Bool { if case .project = scope { true } else { false } }

    var body: some View {
        content
            .safeAreaBar(edge: .bottom, spacing: 0) { selectionBar }
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationTitle(name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if case .text? = file?.content, preview != nil {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(showsPreview ? "Source" : "Preview") { showsPreview.toggle() }
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        if !showsPreview {
                            Toggle(isOn: $wrapLines) { Label("Wrap Lines", systemImage: "arrow.turn.down.left") }
                        }
                        Button("Copy Path", systemImage: "doc.on.doc") { UIPasteboard.copy(path, model: model) }
                    } label: {
                        Label("More", systemImage: "ellipsis")
                    }
                    .accessibilityLabel("More for this file")
                }
            }
            .task { await load() }
    }

    private var section: DiffFileSection? {
        guard case .text(let text)? = file?.content else { return nil }
        return DiffFileSection(id: path, name: name, detail: "", content: .rows(DiffLayout(fileText: text), language: .detect(fileName: name), truncated: false))
    }

    @ViewBuilder private var content: some View {
        if let problem {
            ScrollView { CodeNote(text: problem, systemImage: "exclamationmark.triangle") { Task { await load() } } }
        } else if let file {
            switch file.content {
            case .text(let text):
                if showsPreview, let preview {
                    ReplyDocumentPreview(kind: preview, source: text)
                } else if let section {
                    NativeDiffTableView(sections: [section], wrapLines: wrapLines, selection: $selection, jump: .constant(nil),
                                        showsFileHeaders: false, numbersOnly: true, bottomInset: selection == nil ? 24 : 84,
                                        onRefresh: { await load() })
                        .ignoresSafeArea(edges: .bottom)
                }
            case .binary:
                ScrollView { CodeNote(text: "A binary file, so there’s no text to show.", systemImage: "doc") }
            case .tooLarge:
                ScrollView { CodeNote(text: "\(file.size.map { "At \($0.formatted(.byteCount(style: .file))), this" } ?? "This") file is too large to send to your phone. Open it on your Mac.", systemImage: "doc") }
            case .missing:
                ScrollView { CodeNote(text: "This file isn’t in the repository anymore.", systemImage: "questionmark.folder") }
            }
        } else {
            LoadingSkeleton(.code)
                .accessibilityLabel("Loading \(name)")
        }
    }

    @ViewBuilder private var selectionBar: some View {
        if !showsPreview, let chosen = selection, let layout = section?.layout {
            DiffSelectionBar(summary: layout.selectionSummary(for: chosen.rows), commentTitle: isProject ? "Ask in New Chat" : "Ask in Chat") {
                let lines = layout.lineLabel(for: chosen.rows), code = layout.selectedCodeText(in: chosen.rows)
                selection = nil
                guard case .project(let projectID) = scope else {
                    model.agent.appendCodeReference(path: path, lines: lines, code: code)
                    model.showToast("text.bubble", "Added to the chat’s message")
                    return
                }
                // A Project's files have no chat of their own: the lines start a new chat on the Mac, in that Project.
                model.remote.newChat.projectID = projectID
                model.agent.newChat(target: .mac)
                model.agent.appendCodeReference(path: path, lines: lines, code: code)
                model.showChat()
            } copy: {
                UIPasteboard.copy(layout.selectedCodeText(in: chosen.rows), model: model)
                selection = nil
            } clear: {
                selection = nil
            }
            .frame(maxWidth: Layout.panel)
            .padding(.horizontal, 16)
            .padding(.bottom, 8)
        }
    }

    private func load() async {
        problem = nil
        do {
            let loaded = try await model.remote.sourceFile(path, in: scope)
            file = loaded
            if let line, case .text(let text) = loaded.content {
                let count = DiffLayout(fileText: text).rows.count
                if line >= 1, line <= count { selection = DiffSelection(section: 0, rows: (line - 1)...(line - 1)) }
            }
        } catch is CancellationError {
            return
        } catch {
            problem = error.localizedDescription
        }
    }
}

/// A piece of a file or terminal quoted into a chat, read again on its own, with a way to the whole file at those lines.
struct CodeExcerptSheet: View {
    let session: RemoteSession
    let excerpt: RemoteSourceExcerpt

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var wrapLines = false
    @State private var selection: DiffSelection?
    @State private var openingFile = false

    private var name: String {
        switch excerpt.kind {
        case .code: excerpt.source.split(separator: "/").last.map(String.init) ?? excerpt.source
        case .terminal: "Terminal \(excerpt.source)"
        }
    }

    private var range: String {
        let unit = excerpt.kind == .code ? "Lines" : "Rows"
        return excerpt.first == excerpt.last ? "\(unit == "Lines" ? "Line" : "Row") \(excerpt.first)" : "\(unit) \(excerpt.first)–\(excerpt.last)"
    }

    private var section: DiffFileSection {
        DiffFileSection(id: excerpt.source, name: name, detail: "", firstLine: excerpt.first,
                        content: .rows(DiffLayout(fileText: excerpt.body), language: excerpt.kind == .code ? .detect(fileName: name) : .plain, truncated: false))
    }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 0) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(range)
                        .font(AuxFont.headline)
                        .foregroundStyle(palette.ink)
                    if !excerpt.context.isEmpty {
                        Text(excerpt.kind == .code ? "At version \(excerpt.context.prefix(7))" : excerpt.context)
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkSecondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    if excerpt.kind == .code {
                        Text(excerpt.source)
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkSecondary)
                            .lineLimit(1)
                            .truncationMode(.head)
                    }
                }
                .accessibilityElement(children: .combine)
                .padding(.horizontal, 16)
                .padding(.bottom, 10)
                NativeDiffTableView(sections: [section], wrapLines: wrapLines, selection: $selection, jump: .constant(nil),
                                    showsFileHeaders: false, numbersOnly: true, bottomInset: selection == nil ? 24 : 84)
                    .ignoresSafeArea(edges: .bottom)
            }
            .safeAreaBar(edge: .bottom, spacing: 0) {
                if let chosen = selection, let layout = section.layout {
                    DiffSelectionBar(summary: layout.selectionSummary(for: chosen.rows, firstLine: excerpt.first), commentTitle: "Ask in Chat") {
                        model.agent.appendCodeReference(path: excerpt.source, lines: layout.lineLabel(for: chosen.rows, firstLine: excerpt.first),
                                                        code: layout.selectedCodeText(in: chosen.rows))
                        dismiss()
                    } copy: {
                        UIPasteboard.copy(layout.selectedCodeText(in: chosen.rows), model: model)
                        selection = nil
                    } clear: {
                        selection = nil
                    }
                    .frame(maxWidth: Layout.panel)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 8)
                }
            }
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationTitle(name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(role: .close) { dismiss() }.accessibilityLabel("Close")
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Menu {
                        Toggle(isOn: $wrapLines) { Label("Wrap Lines", systemImage: "arrow.turn.down.left") }
                        Button("Copy All", systemImage: "doc.on.doc") { UIPasteboard.copy(excerpt.body, model: model) }
                    } label: {
                        Label("More", systemImage: "ellipsis")
                    }
                    .accessibilityLabel("More for this excerpt")
                    if excerpt.kind == .code {
                        Button("Open File") {
                            Haptics.tap()
                            openingFile = true
                        }
                        .fontWeight(.semibold)
                    }
                }
            }
        }
        .sheet(isPresented: $openingFile) {
            CodeFilesSheet(session: session, path: excerpt.source, line: excerpt.first)
                .environment(\.palette, palette)
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
    }
}
