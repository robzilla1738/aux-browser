import AuxRemote
import SwiftUI

/// The chat's canvases, as the Mac keeps them: each one previewed, as code, or as what changed between versions, with
/// every version a tap away and an older one restorable as the new latest. It follows the agent's edits live.
struct CanvasViewerSheet: View {
    var initialArtifactID: String? = nil

    enum Mode: String, Hashable, CaseIterable {
        case preview, code, diff

        var label: String {
            switch self {
            case .preview: "Preview"
            case .code: "Code"
            case .diff: "Diff"
            }
        }
    }

    /// What the artifact load depends on; `reload` forces a fresh read of the same version.
    private struct LoadKey: Hashable {
        var artifactID: String?
        var version: Int?
        var reload: Int
    }

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var selectedArtifactID: String?
    /// The version shown, or nil for the latest.
    @State private var selectedVersion: Int?
    @State private var artifact: RemoteCanvasArtifact?
    @State private var versions: [RemoteCanvasVersion] = []
    @State private var mode: Mode = Self.firstMode
    @State private var compareFrom: Int?
    @State private var problem: String?
    @State private var previewFailed = false
    @State private var confirmingRevert = false
    @State private var reverting = false
    @State private var revertProblem: String?
    @State private var reload = 0

    /// Preview, or in Debug builds Diff when launched with `-AuxCanvasDiffDemo YES`.
    private static var firstMode: Mode {
        #if DEBUG
        if UserDefaults.standard.bool(forKey: "AuxCanvasDiffDemo") { return .diff }
        #endif
        return .preview
    }

    private var agent: AgentStore { model.agent }
    private var summary: RemoteCanvasArtifactSummary? { agent.canvasArtifacts.first { $0.id == selectedArtifactID } }
    private var currentVersion: Int { max(artifact?.currentVersion ?? 1, summary?.currentVersion ?? 1) }
    private var shownVersion: Int { selectedVersion ?? currentVersion }
    private var isLatest: Bool { shownVersion == currentVersion }
    private var versionCount: Int { max(artifact?.versionCount ?? 1, summary?.versionCount ?? 1, versions.count) }
    private var modes: [Mode] { versionCount > 1 ? Mode.allCases : [.preview, .code] }
    private var title: String { artifact?.title ?? summary?.title ?? "Canvas" }

    /// Newest first; numbered placeholders until the Mac's list arrives.
    private var versionList: [RemoteCanvasVersion] {
        versions.isEmpty
            ? (1...currentVersion).reversed().map { RemoteCanvasVersion(version: $0) }
            : versions.sorted { $0.version > $1.version }
    }

    /// The versions compared: the one shown against the one before it, or the first against the latest.
    private var diffRange: (from: Int, to: Int) {
        let to = shownVersion > 1 ? shownVersion : currentVersion
        let from = compareFrom.flatMap { $0 < to ? $0 : nil } ?? max(1, to - 1)
        return (from, to)
    }

    var body: some View {
        NavigationStack {
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .safeAreaBar(edge: .top, spacing: 0) {
                    if artifact != nil { header }
                }
                .safeAreaBar(edge: .bottom, spacing: 0) {
                    if artifact != nil, !isLatest { revertBar }
                }
                .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    if agent.canvasArtifacts.count > 1 {
                        ToolbarItem(placement: .topBarLeading) { switcher }
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(role: .close) { dismiss() }
                    }
                }
        }
        .tint(palette.ink)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .onAppear {
            if selectedArtifactID == nil { selectedArtifactID = initialArtifactID ?? newestArtifactID }
        }
        .onChange(of: agent.canvasArtifacts.map(\.id)) {
            if selectedArtifactID == nil { selectedArtifactID = newestArtifactID }
        }
        .task(id: LoadKey(artifactID: selectedArtifactID, version: selectedVersion, reload: reload)) { await load() }
        .onChange(of: agent.lastCanvasUpdate) { _, event in
            guard let event, event.artifactID == selectedArtifactID else { return }
            if isLatest { selectedVersion = nil; reload += 1 } else { Task { await loadVersions() } }
        }
        .onChange(of: versionCount) {
            if versionCount <= 1, mode == .diff { mode = .preview }
        }
        .confirmationDialog("Revert to v\(shownVersion)?", isPresented: $confirmingRevert, titleVisibility: .visible) {
            Button("Revert to v\(shownVersion)") { Task { await revert() } }
        } message: {
            Text("v\(shownVersion) becomes the latest version, v\(currentVersion + 1). Every version stays in the history.")
        }
        .alert("Couldn’t Revert", isPresented: Binding(get: { revertProblem != nil }, set: { if !$0 { revertProblem = nil } })) {
            Button("OK") {}
        } message: {
            Text(revertProblem ?? "")
        }
    }

    private var newestArtifactID: String? {
        agent.canvasArtifacts.max { ($0.updatedAt ?? .distantPast) < ($1.updatedAt ?? .distantPast) }?.id
    }

    // MARK: Chrome

    private var switcher: some View {
        Menu {
            Picker("Canvas", selection: Binding(get: { selectedArtifactID }, set: { id in
                guard id != selectedArtifactID else { return }
                Haptics.tick()
                artifact = nil
                versions = []
                selectedVersion = nil
                compareFrom = nil
                selectedArtifactID = id
            })) {
                ForEach(agent.canvasArtifacts) { item in
                    Label(item.title, systemImage: item.kind.symbolName).tag(Optional(item.id))
                }
            }
            .pickerStyle(.inline)
        } label: {
            Image(systemName: "square.stack")
                .accessibilityLabel("Switch canvas")
        }
    }

    private var header: some View {
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
            : AnyLayout(HStackLayout(spacing: 8))
        return layout {
            Picker("View", selection: $mode) {
                ForEach(modes, id: \.self) { Text($0.label).tag($0) }
            }
            .pickerStyle(.segmented)
            .frame(maxWidth: 260)
            if !typeSize.isAccessibilitySize { Spacer(minLength: 0) }
            HStack(spacing: 0) {
                versionMenu
                if mode == .code, let artifact { CopyCodeButton(code: artifact.content) }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity)
        .onChange(of: mode) { Haptics.tick() }
    }

    private var versionMenu: some View {
        Menu {
            ForEach(versionList) { entry in
                let name = entry.version == currentVersion ? "v\(entry.version) · Current" : "v\(entry.version)"
                Button {
                    Haptics.tick()
                    selectedVersion = entry.version == currentVersion ? nil : entry.version
                    compareFrom = nil
                } label: {
                    if entry.version == shownVersion { Label(name, systemImage: "checkmark") } else { Text(name) }
                    if let detail = Self.detail(of: entry) { Text(detail) }
                }
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: "clock.arrow.circlepath")
                    .imageScale(.small)
                Text(isLatest ? "v\(shownVersion) · Current" : "v\(shownVersion) of \(currentVersion)")
                    .monospacedDigit()
                    .lineLimit(1)
            }
            .font(AuxFont.meta)
            .foregroundStyle(palette.inkSecondary)
            .padding(.horizontal, 8)
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .accessibilityLabel(isLatest ? "Version \(shownVersion), current" : "Viewing version \(shownVersion) of \(currentVersion)")
        .accessibilityHint("Shows every version")
    }

    /// A version's summary, who made it and when.
    private static func detail(of version: RemoteCanvasVersion) -> String? {
        let parts = [
            version.summary.flatMap { $0.isEmpty ? nil : $0 },
            version.author == .user ? "You" : "Agent",
            version.createdAt?.formatted(.relative(presentation: .named)),
        ].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private var revertBar: some View {
        Button {
            Haptics.tap()
            confirmingRevert = true
        } label: {
            HStack(spacing: 8) {
                if reverting {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: "arrow.uturn.backward")
                }
                Text("Revert to v\(shownVersion)")
            }
        }
        .buttonStyle(PrimaryButtonStyle())
        .disabled(reverting)
        .frame(maxWidth: Layout.reading)
        .padding(.horizontal, 16)
        .padding(.top, 6)
        .padding(.bottom, 8)
        .frame(maxWidth: .infinity)
    }

    // MARK: Content

    @ViewBuilder private var content: some View {
        if let artifact {
            switch mode {
            case .preview: preview(artifact)
            case .code: code(artifact)
            case .diff: CanvasDiffView(artifactID: artifact.id, from: diffRange.from, to: diffRange.to,
                                       versions: versionList.map(\.version), compareFrom: $compareFrom)
            }
        } else if let problem {
            ContentUnavailableView {
                Label("Couldn’t open canvas", systemImage: "square.on.square")
            } description: {
                Text(problem)
            } actions: {
                Button("Try Again") { reload += 1 }
                    .buttonStyle(SecondaryButtonStyle())
                    .fixedSize()
            }
        } else if selectedArtifactID == nil {
            ContentUnavailableView("No canvas yet", systemImage: "square.on.square",
                                   description: Text("Canvases the agent makes in this chat show up here."))
        } else {
            ProgressView()
                .accessibilityLabel("Loading canvas")
        }
    }

    @ViewBuilder private func preview(_ artifact: RemoteCanvasArtifact) -> some View {
        if previewFailed {
            ContentUnavailableView("Preview unavailable", systemImage: "doc",
                                   description: Text("Switch to Code to read this canvas."))
        } else {
            switch artifact.kind {
            case .markdown:
                ScrollView {
                    MarkdownText(text: artifact.content)
                        .frame(maxWidth: Layout.reading, alignment: .leading)
                        .padding(16)
                        .frame(maxWidth: .infinity)
                }
            case .html, .svg:
                let html = artifact.kind == .svg ? Self.svgDocument(artifact.content) : artifact.content
                McpAppWebView(html: html, isDark: palette.isDark, receive: { _, _ in }, fail: { previewFailed = true })
                    .id("\(artifact.id)/\(artifact.version)/\(palette.isDark)")
            case .react:
                ContentUnavailableView {
                    Label("Runs on your Mac", systemImage: artifact.kind.symbolName)
                } description: {
                    Text("React canvases render in Aux on your Mac. Read the component in Code.")
                } actions: {
                    Button("Show Code") { mode = .code }
                        .buttonStyle(SecondaryButtonStyle())
                        .fixedSize()
                }
            }
        }
    }

    private func code(_ artifact: RemoteCanvasArtifact) -> some View {
        ScrollView([.horizontal, .vertical]) {
            Text(verbatim: artifact.content)
                .font(AuxFont.code)
                .foregroundStyle(palette.ink)
                .textSelection(.enabled)
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .topLeading)
        }
        .accessibilityLabel("\(artifact.kind.label) source")
    }

    /// A bare SVG centred on the system's own page colors, scaled to the width it has.
    static func svgDocument(_ svg: String) -> String {
        """
        <!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
        <style>
        :root { color-scheme: light dark; }
        html, body { margin: 0; min-height: 100%; background: Canvas; color: CanvasText; }
        body { display: flex; align-items: center; justify-content: center; padding: 16px; box-sizing: border-box; }
        svg { max-width: 100%; height: auto; }
        </style></head><body>\(svg)</body></html>
        """
    }

    // MARK: Loading

    private func load() async {
        guard let id = selectedArtifactID else { return }
        problem = nil
        do {
            guard let loaded = try await agent.loadCanvasArtifact(id, version: selectedVersion) else {
                if !Task.isCancelled { problem = "Your Mac doesn’t have this canvas." }
                return
            }
            guard !Task.isCancelled, id == selectedArtifactID else { return }
            artifact = loaded
            previewFailed = false
            await loadVersions()
        } catch is CancellationError {
            return
        } catch {
            if !Task.isCancelled { problem = error.localizedDescription }
        }
    }

    private func loadVersions() async {
        guard let id = selectedArtifactID,
              let result = try? await agent.loadCanvasVersions(id), id == selectedArtifactID else { return }
        versions = result.versions
    }

    private func revert() async {
        guard let artifact, !reverting else { return }
        let target = shownVersion
        reverting = true
        defer { reverting = false }
        do {
            let latest = try await agent.revertCanvasArtifact(artifact.id, to: target)
            guard latest.id == selectedArtifactID else { return }
            selectedVersion = nil
            compareFrom = nil
            self.artifact = latest
            previewFailed = false
            await loadVersions()
        } catch {
            Haptics.warning()
            revertProblem = error.localizedDescription
        }
    }
}

/// What changed between two versions of a canvas, as a unified diff: added lines on a faint green, removed on a
/// faint red, the rest in ink.
private struct CanvasDiffView: View {
    let artifactID: String
    let from: Int
    let to: Int
    let versions: [Int]
    @Binding var compareFrom: Int?

    private struct Key: Hashable {
        var artifactID: String
        var from: Int
        var to: Int
    }

    private struct Line: Identifiable {
        enum Kind { case added, removed, context, hunk }
        let id: Int
        let kind: Kind
        let text: String
    }

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var diff: RemoteCanvasDiff?
    @State private var problem: String?

    var body: some View {
        Group {
            if let diff {
                let lines = Self.lines(of: diff.diff)
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        summary(diff)
                        if lines.isEmpty {
                            Text("No changes between these versions.")
                                .font(AuxFont.callout)
                                .foregroundStyle(palette.inkSecondary)
                                .padding(16)
                        } else {
                            LazyVStack(alignment: .leading, spacing: 0) {
                                ForEach(lines) { row($0) }
                            }
                            .padding(.vertical, 4)
                            .background(palette.ink.opacity(palette.isDark ? 0.04 : 0.03), in: .rect(cornerRadius: 14, style: .continuous))
                            .clipShape(.rect(cornerRadius: 14, style: .continuous))
                        }
                    }
                    .frame(maxWidth: Layout.reading, alignment: .leading)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 16)
                    .frame(maxWidth: .infinity)
                }
            } else if let problem {
                ContentUnavailableView("Couldn’t compare versions", systemImage: "plus.forwardslash.minus",
                                       description: Text(problem))
            } else {
                ProgressView()
                    .accessibilityLabel("Loading changes")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task(id: Key(artifactID: artifactID, from: from, to: to)) { await load() }
    }

    private func summary(_ diff: RemoteCanvasDiff) -> some View {
        HStack(spacing: 10) {
            Menu {
                Picker("Compare with", selection: Binding(get: { from }, set: { compareFrom = $0 })) {
                    ForEach(versions.filter { $0 < to }, id: \.self) { Text("v\($0)").tag($0) }
                }
                .pickerStyle(.inline)
            } label: {
                HStack(spacing: 4) {
                    Text("v\(from) → v\(to)")
                        .monospacedDigit()
                    Image(systemName: "chevron.up.chevron.down")
                        .imageScale(.small)
                }
                .font(AuxFont.meta)
                .foregroundStyle(palette.ink)
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .accessibilityLabel("Comparing version \(from) with version \(to)")
            .accessibilityHint("Choose an earlier version to compare with")
            Spacer(minLength: 0)
            HStack(spacing: 8) {
                Text(verbatim: "+\(diff.linesAdded)")
                    .foregroundStyle(RemoteTone.attention(palette.isDark))
                Text(verbatim: "−\(diff.linesDeleted)")
                    .foregroundStyle(RemoteTone.error(palette.isDark))
            }
            .font(AuxFont.code)
            .monospacedDigit()
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(diff.linesAdded) lines added, \(diff.linesDeleted) removed")
        }
    }

    @ViewBuilder private func row(_ line: Line) -> some View {
        switch line.kind {
        case .hunk:
            Text(verbatim: line.text)
                .font(AuxFont.code)
                .foregroundStyle(palette.inkTertiary)
                .lineLimit(1)
                .padding(.horizontal, 12)
                .padding(.top, line.id == 0 ? 6 : 14)
                .padding(.bottom, 4)
                .frame(maxWidth: .infinity, alignment: .leading)
        case .added, .removed, .context:
            let tone = tone(of: line.kind)
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(verbatim: line.kind == .added ? "+" : line.kind == .removed ? "-" : " ")
                    .foregroundStyle(tone ?? palette.inkTertiary)
                    .frame(width: 10, alignment: .leading)
                    .accessibilityHidden(true)
                Text(verbatim: line.text.isEmpty ? " " : line.text)
                    .foregroundStyle(palette.ink)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .font(AuxFont.code)
            .padding(.horizontal, 12)
            .padding(.vertical, 1)
            .background((tone ?? .clear).opacity(palette.isDark ? 0.14 : 0.10))
            .accessibilityElement(children: .combine)
            .accessibilityLabel(line.kind == .added ? "Added: \(line.text)" : line.kind == .removed ? "Removed: \(line.text)" : line.text)
        }
    }

    private func tone(of kind: Line.Kind) -> Color? {
        switch kind {
        case .added: RemoteTone.attention(palette.isDark)
        case .removed: RemoteTone.error(palette.isDark)
        case .context, .hunk: nil
        }
    }

    /// The diff's lines, without the `---`/`+++` file headers.
    private static func lines(of diff: String) -> [Line] {
        var parts = diff.split(separator: "\n", omittingEmptySubsequences: false)
        if parts.last?.isEmpty == true { parts.removeLast() }
        return parts
            .filter { !$0.hasPrefix("---") && !$0.hasPrefix("+++") && !$0.hasPrefix("diff ") && !$0.hasPrefix("index ") }
            .enumerated()
            .compactMap { index, part -> Line? in
                let text = String(part)
                if text.hasPrefix("@@") { return Line(id: index, kind: .hunk, text: text) }
                if text.hasPrefix("+") { return Line(id: index, kind: .added, text: String(text.dropFirst())) }
                if text.hasPrefix("-") { return Line(id: index, kind: .removed, text: String(text.dropFirst())) }
                if text.hasPrefix("\\") { return nil }
                return Line(id: index, kind: .context, text: text.hasPrefix(" ") ? String(text.dropFirst()) : text)
            }
    }

    private func load() async {
        problem = nil
        do {
            let loaded = try await model.agent.loadCanvasDiff(artifactID, from: from, to: to)
            guard !Task.isCancelled else { return }
            if let loaded { diff = loaded } else { problem = "Your Mac can’t compare canvas versions yet." }
        } catch is CancellationError {
            return
        } catch {
            if !Task.isCancelled { problem = error.localizedDescription }
        }
    }
}
