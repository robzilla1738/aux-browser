import AuxCore
import AuxRemote
import SwiftUI

/// Bookmarks (on this device + synced from your Mac per Space) and history in one searchable sheet.
struct LibrarySheet: View {
    enum Section: String, CaseIterable, Identifiable {
        case bookmarks = "Bookmarks"
        case history = "History"
        var id: String { rawValue }
    }

    private struct NewFolderTarget: Identifiable {
        let id = UUID()
        let spaceID: String
        let spaceName: String
        let root: RemoteBookmarkRoot?
        let parentID: String?
    }

    @State var section: Section
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var query = ""
    @State private var renamingLocal: Bookmark?
    @State private var renamingMac: RemoteBookmarkNode?
    @State private var draftTitle = ""
    @State private var newFolderTarget: NewFolderTarget?
    @State private var newFolderName = ""
    @State private var confirmingDeleteFolder: RemoteBookmarkNode?
    @State private var confirmingClearHistory = false

    private var showsMacSection: Bool {
        model.remote.reachesMacs || !model.macBookmarkSpaces.isEmpty
    }

    private var macName: String {
        model.remote.host?.name ?? "Mac"
    }

    var body: some View {
        NavigationStack {
            List {
                Group {
                    switch section {
                    case .bookmarks: bookmarks
                    case .history: history
                    }
                }
                .themedRows()
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background { SpaceBackdrop(palette: palette) }
            .safeAreaBar(edge: .top) {
                SegmentedChips(title: "Show", selection: $section, options: Section.allCases.map { ($0, $0.rawValue) })
                    .padding(.horizontal, 16)
                    .padding(.bottom, 8)
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search \(section.rawValue.lowercased())")
            .refreshable {
                if section == .bookmarks, model.remote.reachesMacs {
                    await model.remote.refreshMacBookmarks(force: true)
                }
            }
            .task(id: "\(section.rawValue):\(model.remote.host?.id ?? "")") {
                if section == .bookmarks, model.remote.reachesMacs {
                    await model.remote.refreshMacBookmarks()
                }
            }
            .navigationTitle("Bookmarks & History")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if section == .history, !model.history.isEmpty {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("Clear") {
                            confirmingClearHistory = true
                        }
                        .foregroundStyle(Brand.dangerText(isDark: palette.isDark))
                        .accessibilityLabel("Clear History")
                    }
                } else if section == .bookmarks, query.isEmpty, model.canSaveBookmarksToMac {
                    ToolbarItem(placement: .topBarLeading) {
                        newFolderToolbarButton
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }.fontWeight(.semibold)
                }
            }
            .onChange(of: section) { Haptics.tick() }
            .confirmationDialog("Clear all browsing history?", isPresented: $confirmingClearHistory, titleVisibility: .visible) {
                Button("Clear History", role: .destructive) {
                    Haptics.close()
                    model.clearHistory()
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("Bookmarks and open tabs stay.")
            }
            .sheet(isPresented: Binding(get: { renamingLocal != nil }, set: { if !$0 { renamingLocal = nil } })) {
                FieldSheet(title: "Rename Bookmark", placeholder: "Title", initial: draftTitle) { title in
                    if let renamingLocal { model.renameBookmark(renamingLocal, to: title) }
                    renamingLocal = nil
                }
            }
            .sheet(isPresented: Binding(get: { renamingMac != nil }, set: { if !$0 { renamingMac = nil } })) {
                FieldSheet(title: renamingMac?.isFolder == true ? "Rename Folder" : "Rename Bookmark", placeholder: "Title",
                           initial: draftTitle) { title in
                    if let node = renamingMac { performRenameMac(node, to: title) }
                    renamingMac = nil
                }
            }
            .sheet(isPresented: Binding(get: { newFolderTarget != nil }, set: { if !$0 { newFolderTarget = nil } })) {
                FieldSheet(title: "New Folder", placeholder: "Folder name", initial: newFolderName,
                           footer: newFolderTarget.map { "Added to \($0.spaceName) on \(macName)." }) { name in
                    if let target = newFolderTarget { performAddMacFolder(target, title: name) }
                    newFolderTarget = nil
                }
            }
            .confirmationDialog(
                "Delete “\(confirmingDeleteFolder?.displayTitle ?? "Folder")”?",
                isPresented: Binding(get: { confirmingDeleteFolder != nil }, set: { if !$0 { confirmingDeleteFolder = nil } }),
                titleVisibility: .visible
            ) {
                Button("Delete Folder", role: .destructive) {
                    if let folder = confirmingDeleteFolder { performRemoveMac(folder) }
                    confirmingDeleteFolder = nil
                }
                Button("Cancel", role: .cancel) { confirmingDeleteFolder = nil }
            } message: {
                if let folder = confirmingDeleteFolder {
                    let count = folder.bookmarkCount
                    Text(count == 1 ? "This also removes 1 bookmark inside it on \(macName)." : "This also removes \(count) bookmarks inside it on \(macName).")
                }
            }
        }
        .presentationDetents([.large])
        .presentationCornerRadius(34)
        .tint(palette.ink)
    }

    @ViewBuilder
    private var newFolderToolbarButton: some View {
        let spaces = model.macBookmarkSpaces
        if spaces.count == 1, let only = spaces.first {
            Button {
                newFolderName = ""
                newFolderTarget = NewFolderTarget(spaceID: only.id, spaceName: only.displayName, root: only.defaultRoot, parentID: nil)
            } label: {
                Image(systemName: "folder.badge.plus")
            }
            .accessibilityLabel("New Bookmark Folder")
        } else if spaces.count > 1 {
            Menu {
                ForEach(spaces) { space in
                    Button {
                        newFolderName = ""
                        newFolderTarget = NewFolderTarget(spaceID: space.id, spaceName: space.displayName, root: space.defaultRoot, parentID: nil)
                    } label: {
                        if let symbol = space.symbolName {
                            Label(space.displayName, systemImage: symbol)
                        } else if let emoji = space.emojiIcon {
                            Text("\(emoji) \(space.displayName)")
                        } else {
                            Text(space.displayName)
                        }
                    }
                }
            } label: {
                Image(systemName: "folder.badge.plus")
            }
            .accessibilityLabel("New Bookmark Folder")
        }
    }

    // MARK: - Bookmarks

    @ViewBuilder
    private var bookmarks: some View {
        if !query.isEmpty {
            bookmarkSearchResults
        } else {
            bookmarkBrowseContent
        }
    }

    @ViewBuilder
    private var bookmarkSearchResults: some View {
        let localMatches = model.bookmarks.filter { matches($0.title, $0.url) }
        let macMatches = model.macBookmarks.filter { matches($0.title, $0.url, extra: $0.locationLabel) }
        if localMatches.isEmpty && macMatches.isEmpty {
            empty(symbol: "bookmark", title: "No matches", detail: "Try other words.")
        } else {
            if !localMatches.isEmpty {
                if macMatches.isEmpty {
                    ForEach(localMatches) { localBookmarkRow($0) }
                } else {
                    SwiftUI.Section {
                        ForEach(localMatches) { localBookmarkRow($0) }
                    } header: {
                        Text("On This \(Device.kind)").textCase(nil)
                    }
                }
            }
            if !macMatches.isEmpty {
                SwiftUI.Section {
                    ForEach(macMatches) { item in
                        row(
                            url: item.url,
                            title: item.title,
                            detail: "\(item.locationLabel) · \(OmniboxInput.displayHost(item.url))"
                        )
                        .contextMenu {
                            menu(for: item.url)
                            macNodeEditMenu(item.node)
                        }
                        .swipeActions {
                            if item.isEditable, model.canSaveBookmarksToMac {
                                Button("Delete", systemImage: "trash", role: .destructive) {
                                    performRemoveMac(item.node)
                                }
                            }
                        }
                    }
                } header: {
                    Label(macName, systemImage: "macbook").textCase(nil)
                }
            }
        }
    }

    @ViewBuilder
    private var bookmarkBrowseContent: some View {
        let localItems = model.bookmarks
        let macSpaces = model.macBookmarkSpaces.filter { !$0.displayEntries.isEmpty || !$0.complete }
        let hasAny = !localItems.isEmpty || !macSpaces.isEmpty

        if !hasAny {
            if model.remote.macBookmarksLoading {
                SwiftUI.Section {
                    LoadingSkeleton(.rows, count: 4)
                        .padding(.vertical, 8)
                        .accessibilityLabel("Syncing bookmarks from \(macName)")
                }
            } else if let problem = model.remote.macBookmarksProblem {
                SwiftUI.Section {
                    VStack(spacing: 12) {
                        Image(systemName: "macbook")
                            .font(.system(size: 28, weight: .light))
                            .foregroundStyle(palette.inkTertiary)
                        Text(problem)
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.inkSecondary)
                            .multilineTextAlignment(.center)
                        if model.remote.macOffersBookmarks {
                            Button("Try Again") {
                                Task { await model.remote.refreshMacBookmarks(force: true) }
                            }
                            .font(AuxFont.row)
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 28)
                    .listRowBackground(Color.clear)
                }
            } else {
                empty(
                    symbol: "bookmark",
                    title: "No bookmarks yet",
                    detail: showsMacSection
                        ? "Bookmarks you save on \(macName) or here appear in this list."
                        : "Bookmark a page from its ••• menu, or hold Aux's orb and slide to Bookmark."
                )
            }
        } else {
            if !localItems.isEmpty {
                if showsMacSection {
                    SwiftUI.Section {
                        ForEach(localItems) { localBookmarkRow($0) }
                    } header: {
                        Text("On This \(Device.kind)").textCase(nil)
                    }
                } else {
                    ForEach(localItems) { localBookmarkRow($0) }
                }
            }

            ForEach(Array(macSpaces.enumerated()), id: \.element.id) { index, space in
                let isLast = index == macSpaces.count - 1
                SwiftUI.Section {
                    if space.displayEntries.isEmpty && !space.complete {
                        HStack(spacing: 10) {
                            Image(systemName: "macbook")
                                .font(.system(size: 14, weight: .medium))
                                .foregroundStyle(palette.inkTertiary)
                            Text("Open \(space.displayName) on \(macName) to sync its bookmarks.")
                                .font(AuxFont.callout)
                                .foregroundStyle(palette.inkSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.vertical, 2)
                    } else {
                        ForEach(space.displayEntries) { entry in
                            macEntryRow(entry, in: space)
                        }
                    }
                } header: {
                    macSpaceHeader(space)
                } footer: {
                    if isLast, let footer = macSyncStatusText {
                        macSyncFooter(footer)
                    }
                }
            }

            if macSpaces.isEmpty, showsMacSection {
                if model.remote.macBookmarksLoading {
                    SwiftUI.Section {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Syncing bookmarks from \(macName)…")
                                .font(AuxFont.callout)
                                .foregroundStyle(palette.inkSecondary)
                        }
                    }
                } else if let footer = macSyncStatusText {
                    SwiftUI.Section {
                        macSyncFooter(footer)
                            .listRowBackground(Color.clear)
                    }
                }
            }
        }
    }

    private var macSyncStatusText: String? {
        let remote = model.remote
        if remote.macBookmarksLoading && !model.macBookmarkSpaces.isEmpty {
            return "Syncing with \(macName)…"
        }
        if let problem = remote.macBookmarksProblem {
            return problem
        }
        if let syncedAt = remote.macBookmarksSyncedAt {
            if !remote.isReady {
                return "Saved from \(macName) · Offline"
            }
            if !remote.macBookmarksCanWrite {
                return "Synced from \(macName) · Update Aux on Mac to edit"
            }
            let age = syncedAt.formatted(.relative(presentation: .named))
            return "Synced with \(macName) · \(age)"
        }
        return nil
    }

    @ViewBuilder
    private func macSyncFooter(_ text: String) -> some View {
        let canRetry = model.remote.macBookmarksProblem != nil && model.remote.macOffersBookmarks && model.remote.isReady
        Group {
            if typeSize.isAccessibilitySize && canRetry {
                VStack(alignment: .leading, spacing: 6) {
                    Text(text)
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkTertiary)
                    Button("Try Again") {
                        Task { await model.remote.refreshMacBookmarks(force: true) }
                    }
                    .font(AuxFont.meta)
                }
            } else {
                HStack(spacing: 8) {
                    Text(text)
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkTertiary)
                    if canRetry {
                        Spacer(minLength: 4)
                        Button("Try Again") {
                            Task { await model.remote.refreshMacBookmarks(force: true) }
                        }
                        .font(AuxFont.meta)
                    }
                }
            }
        }
        .padding(.top, 2)
    }

    @ViewBuilder
    private func macSpaceHeader(_ space: RemoteBookmarkSpace) -> some View {
        HStack(spacing: 6) {
            if let symbol = space.symbolName {
                Image(systemName: symbol)
                    .imageScale(.small)
            } else if let emoji = space.emojiIcon {
                Text(emoji)
            }
            Text(space.displayName)
        }
        .textCase(nil)
    }

    @ViewBuilder
    private func macEntryRow(_ entry: RemoteBookmarkSpace.DisplayEntry, in space: RemoteBookmarkSpace) -> some View {
        switch entry {
        case .node(let node):
            if node.isFolder {
                NavigationLink {
                    MacBookmarkFolderView(
                        spaceID: space.id,
                        root: node.root,
                        folderID: node.id,
                        fallbackTitle: node.displayTitle,
                        onOpen: openURL,
                        onDismissSheet: { dismiss() }
                    )
                } label: {
                    MacBookmarkFolderRowLabel(title: node.displayTitle, count: node.bookmarkCount)
                }
                .contextMenu {
                    if node.isEditable, model.canSaveBookmarksToMac {
                        Button("New Folder", systemImage: "folder.badge.plus") {
                            newFolderName = ""
                            newFolderTarget = NewFolderTarget(spaceID: space.id, spaceName: node.displayTitle, root: node.root, parentID: node.id)
                        }
                        macNodeEditMenu(node)
                    }
                }
                .swipeActions {
                    if node.isEditable, model.canSaveBookmarksToMac {
                        Button("Delete", systemImage: "trash", role: .destructive) {
                            requestRemoveMac(node)
                        }
                    }
                }
            } else if let url = node.url {
                row(url: url, title: node.displayTitle, detail: OmniboxInput.displayHost(url))
                    .contextMenu {
                        menu(for: url)
                        macNodeEditMenu(node)
                    }
                    .swipeActions {
                        if node.isEditable, model.canSaveBookmarksToMac {
                            Button("Delete", systemImage: "trash", role: .destructive) {
                                performRemoveMac(node)
                            }
                        }
                    }
            }
        case .rootFolder(let root, let children):
            NavigationLink {
                MacBookmarkFolderView(
                    spaceID: space.id,
                    root: root,
                    folderID: nil,
                    fallbackTitle: root.title,
                    onOpen: openURL,
                    onDismissSheet: { dismiss() }
                )
            } label: {
                let count = children.reduce(0) { $0 + $1.bookmarkCount }
                MacBookmarkFolderRowLabel(title: root.title, count: count)
            }
            .contextMenu {
                if model.canSaveBookmarksToMac {
                    Button("New Folder", systemImage: "folder.badge.plus") {
                        newFolderName = ""
                        newFolderTarget = NewFolderTarget(spaceID: space.id, spaceName: root.title, root: root, parentID: nil)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func macNodeEditMenu(_ node: RemoteBookmarkNode) -> some View {
        if node.isEditable, model.canSaveBookmarksToMac {
            Button("Rename", systemImage: "pencil") {
                draftTitle = node.title
                renamingMac = node
            }
            Button("Delete", systemImage: "trash", role: .destructive) {
                requestRemoveMac(node)
            }
        }
    }

    private func localBookmarkRow(_ bookmark: Bookmark) -> some View {
        row(url: bookmark.url, title: bookmark.title, detail: OmniboxInput.displayHost(bookmark.url))
            .contextMenu {
                menu(for: bookmark.url)
                saveToMacMenu(url: bookmark.url, title: bookmark.title)
                Button("Rename", systemImage: "pencil") {
                    draftTitle = bookmark.title
                    renamingLocal = bookmark
                }
                Button("Delete", systemImage: "trash", role: .destructive) { model.removeBookmark(bookmark) }
            }
            .swipeActions {
                Button("Delete", systemImage: "trash", role: .destructive) { model.removeBookmark(bookmark) }
            }
    }

    @ViewBuilder
    private func saveToMacMenu(url: URL, title: String) -> some View {
        if model.canSaveBookmarksToMac {
            let spaces = model.macBookmarkSpaces
            if spaces.count == 1, let only = spaces.first {
                Button("Save to \(macName)", systemImage: "bookmark.circle") {
                    model.saveBookmarkToMac(url: url, title: title, spaceID: only.id)
                }
            } else if spaces.count > 1 {
                Menu("Save to \(macName)", systemImage: "bookmark.circle") {
                    ForEach(spaces) { space in
                        Button {
                            model.saveBookmarkToMac(url: url, title: title, spaceID: space.id)
                        } label: {
                            if let symbol = space.symbolName {
                                Label(space.displayName, systemImage: symbol)
                            } else if let emoji = space.emojiIcon {
                                Text("\(emoji) \(space.displayName)")
                            } else {
                                Text(space.displayName)
                            }
                        }
                    }
                }
            }
        }
    }

    // MARK: - History

    @ViewBuilder
    private var history: some View {
        // Every visit kept (up to 25,000); the List builds only the rows on screen.
        let items = model.history.filter { matches($0.displayTitle, $0.url) }
        if items.isEmpty {
            empty(symbol: "clock", title: query.isEmpty ? "No history" : "No matches", detail: query.isEmpty ? "Pages you visit show up here." : "Try other words.")
        } else {
            let days = Dictionary(grouping: items) { Calendar.current.startOfDay(for: $0.visitedAt) }
            ForEach(days.keys.sorted(by: >), id: \.self) { day in
                SwiftUI.Section(Self.dayTitle(day)) {
                    ForEach(days[day] ?? [], id: \.url) { item in
                        row(url: item.url, title: item.displayTitle, detail: "\(OmniboxInput.displayHost(item.url)) · \(item.visitedAt.formatted(date: .omitted, time: .shortened))")
                            .contextMenu {
                                menu(for: item.url)
                                if !model.isBookmarked(item.url) {
                                    Button("Bookmark", systemImage: "bookmark") { model.toggleBookmark(url: item.url, title: item.displayTitle) }
                                }
                                saveToMacMenu(url: item.url, title: item.displayTitle)
                                Button("Delete", systemImage: "trash", role: .destructive) { model.removeHistory(item) }
                            }
                            .swipeActions {
                                Button("Delete", systemImage: "trash", role: .destructive) { model.removeHistory(item) }
                            }
                    }
                }
            }
        }
    }

    // MARK: - Rows & Actions

    private func openURL(_ url: URL) {
        Haptics.tap()
        dismiss()
        model.open(url)
    }

    private func row(url: URL, title: String, detail: String) -> some View {
        Button {
            openURL(url)
        } label: {
            HStack(spacing: 12) {
                FaviconView(url: url, size: 26, cornerRadius: 7)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(AuxFont.row)
                        .foregroundStyle(palette.ink)
                        .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                    Text(detail)
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkTertiary)
                        .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                }
                Spacer(minLength: 0)
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private func menu(for url: URL) -> some View {
        Button("Open", systemImage: "arrow.up.right.square") {
            openURL(url)
        }
        Button("Open in Background", systemImage: "square.stack") {
            model.open(url, present: false)
            model.showToast("square.stack", "Opened in a new tab")
        }
        if model.canOpenOnMac {
            Button("Open on \(model.openOnMacName)", systemImage: "macbook") { model.sendToMac(url) }
        }
        Button("Copy Link", systemImage: "link") {
            UIPasteboard.general.url = url
            model.showToast("link", "Link copied")
        }
    }

    private func requestRemoveMac(_ node: RemoteBookmarkNode) {
        if node.isFolder, node.bookmarkCount > 0 {
            confirmingDeleteFolder = node
        } else {
            performRemoveMac(node)
        }
    }

    private func performRenameMac(_ node: RemoteBookmarkNode, to title: String) {
        Task {
            do {
                let deferred = try await model.remote.renameMacBookmark(node, to: title)
                Haptics.success()
                if deferred { model.showToast("clock", "Rename queued on \(macName)") }
            } catch {
                Haptics.error()
                model.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }

    private func performAddMacFolder(_ target: NewFolderTarget, title: String) {
        Task {
            do {
                let deferred = try await model.remote.addMacBookmarkFolder(spaceID: target.spaceID, root: target.root, parentID: target.parentID, title: title)
                Haptics.success()
                model.showToast("folder.badge.plus", deferred ? "Folder queued on \(macName)" : "Folder created")
            } catch {
                Haptics.error()
                model.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }

    private func performRemoveMac(_ node: RemoteBookmarkNode) {
        Task {
            do {
                let deferred = try await model.remote.removeMacBookmark(node)
                Haptics.close()
                if deferred { model.showToast("clock", "Removal queued on \(macName)") }
            } catch {
                Haptics.error()
                model.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }

    private func empty(symbol: String, title: String, detail: String) -> some View {
        VStack(spacing: 10) {
            Image(systemName: symbol)
                .font(.system(size: 30, weight: .light))
                .foregroundStyle(palette.inkTertiary)
            Text(title)
                .font(AuxFont.headline)
                .foregroundStyle(palette.ink)
            Text(detail)
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 40)
        .listRowBackground(Color.clear)
    }

    private func matches(_ title: String, _ url: URL, extra: String = "") -> Bool {
        let words = query.lowercased().split(whereSeparator: \.isWhitespace)
        let haystack = (title + " " + url.absoluteString + " " + extra).lowercased()
        return words.allSatisfy { haystack.contains($0) }
    }

    private static func dayTitle(_ day: Date) -> String {
        if Calendar.current.isDateInToday(day) { return "Today" }
        if Calendar.current.isDateInYesterday(day) { return "Yesterday" }
        return day.formatted(.dateTime.weekday(.wide).month(.abbreviated).day())
    }
}

// MARK: - Folder Row & Drill-Down View

private struct MacBookmarkFolderRowLabel: View {
    let title: String
    let count: Int
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        HStack(spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(palette.accentColor.opacity(palette.isDark ? 0.18 : 0.12))
                Image(systemName: "folder.fill")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(palette.accentColor)
            }
            .frame(width: 26, height: 26)
            .accessibilityHidden(true)

            if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(AuxFont.row)
                        .foregroundStyle(palette.ink)
                        .lineLimit(2)
                    Text(count == 1 ? "1 bookmark" : "\(count) bookmarks")
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkTertiary)
                }
            } else {
                Text(title)
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Spacer(minLength: 8)
                if count > 0 {
                    Text("\(count)")
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkTertiary)
                }
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(title), folder, \(count == 1 ? "1 bookmark" : "\(count) bookmarks")")
    }
}

/// Nested bookmark folder drill-down inside a Mac Space.
/// Reads live children from `model.macBookmarkSpaces` so renames, deletes, and refreshes update in place.
private struct MacBookmarkFolderView: View {
    let spaceID: String
    let root: RemoteBookmarkRoot
    let folderID: String?
    let fallbackTitle: String
    let onOpen: (URL) -> Void
    let onDismissSheet: () -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var renaming: RemoteBookmarkNode?
    @State private var draftTitle = ""
    @State private var addingFolder = false
    @State private var newFolderName = ""
    @State private var confirmingDeleteFolder: RemoteBookmarkNode?

    private var space: RemoteBookmarkSpace? {
        model.macBookmarkSpaces.first { $0.id == spaceID }
    }

    private var folderNode: RemoteBookmarkNode? {
        guard let folderID else { return nil }
        return space?.folder(id: folderID)
    }

    private var title: String {
        folderNode?.displayTitle ?? fallbackTitle
    }

    private var children: [RemoteBookmarkNode] {
        if folderID != nil {
            return folderNode?.children ?? []
        }
        return space?.nodes(in: root) ?? []
    }

    private var macName: String {
        model.remote.host?.name ?? "Mac"
    }

    var body: some View {
        List {
            Group {
                if children.isEmpty {
                    VStack(spacing: 10) {
                        Image(systemName: "folder")
                            .font(.system(size: 30, weight: .light))
                            .foregroundStyle(palette.inkTertiary)
                        Text("This folder is empty")
                            .font(AuxFont.headline)
                            .foregroundStyle(palette.ink)
                        if model.canSaveBookmarksToMac {
                            Button("New Folder") {
                                newFolderName = ""
                                addingFolder = true
                            }
                            .font(AuxFont.row)
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 40)
                    .listRowBackground(Color.clear)
                } else {
                    ForEach(children) { node in
                        if node.isFolder {
                            NavigationLink {
                                MacBookmarkFolderView(
                                    spaceID: spaceID,
                                    root: node.root,
                                    folderID: node.id,
                                    fallbackTitle: node.displayTitle,
                                    onOpen: onOpen,
                                    onDismissSheet: onDismissSheet
                                )
                            } label: {
                                MacBookmarkFolderRowLabel(title: node.displayTitle, count: node.bookmarkCount)
                            }
                            .contextMenu {
                                editMenu(for: node)
                            }
                            .swipeActions {
                                if node.isEditable, model.canSaveBookmarksToMac {
                                    Button("Delete", systemImage: "trash", role: .destructive) {
                                        requestRemove(node)
                                    }
                                }
                            }
                        } else if let url = node.url {
                            Button {
                                onOpen(url)
                            } label: {
                                HStack(spacing: 12) {
                                    FaviconView(url: url, size: 26, cornerRadius: 7)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(node.displayTitle)
                                            .font(AuxFont.row)
                                            .foregroundStyle(palette.ink)
                                            .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                                        Text(OmniboxInput.displayHost(url))
                                            .font(AuxFont.meta)
                                            .foregroundStyle(palette.inkTertiary)
                                            .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                                    }
                                    Spacer(minLength: 0)
                                }
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .contextMenu {
                                Button("Open", systemImage: "arrow.up.right.square") { onOpen(url) }
                                Button("Open in Background", systemImage: "square.stack") {
                                    model.open(url, present: false)
                                    model.showToast("square.stack", "Opened in a new tab")
                                }
                                if model.canOpenOnMac {
                                    Button("Open on \(model.openOnMacName)", systemImage: "macbook") { model.sendToMac(url) }
                                }
                                Button("Copy Link", systemImage: "link") {
                                    UIPasteboard.general.url = url
                                    model.showToast("link", "Link copied")
                                }
                                editMenu(for: node)
                            }
                            .swipeActions {
                                if node.isEditable, model.canSaveBookmarksToMac {
                                    Button("Delete", systemImage: "trash", role: .destructive) {
                                        performRemove(node)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .themedRows()
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background { SpaceBackdrop(palette: palette) }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .refreshable {
            if model.remote.reachesMacs {
                await model.remote.refreshMacBookmarks(force: true)
            }
        }
        .toolbar {
            if model.canSaveBookmarksToMac {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        newFolderName = ""
                        addingFolder = true
                    } label: {
                        Image(systemName: "folder.badge.plus")
                    }
                    .accessibilityLabel("New Folder")
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button("Done") { onDismissSheet() }.fontWeight(.semibold)
            }
        }
        .sheet(isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            FieldSheet(title: renaming?.isFolder == true ? "Rename Folder" : "Rename Bookmark", placeholder: "Title",
                       initial: draftTitle) { title in
                if let node = renaming { performRename(node, to: title) }
                renaming = nil
            }
        }
        .sheet(isPresented: $addingFolder) {
            FieldSheet(title: "New Folder", placeholder: "Folder name", initial: newFolderName,
                       footer: "Added to \(title) on \(macName).") { name in
                performAddFolder(title: name)
            }
        }
        .confirmationDialog(
            "Delete “\(confirmingDeleteFolder?.displayTitle ?? "Folder")”?",
            isPresented: Binding(get: { confirmingDeleteFolder != nil }, set: { if !$0 { confirmingDeleteFolder = nil } }),
            titleVisibility: .visible
        ) {
            Button("Delete Folder", role: .destructive) {
                if let folder = confirmingDeleteFolder { performRemove(folder) }
                confirmingDeleteFolder = nil
            }
            Button("Cancel", role: .cancel) { confirmingDeleteFolder = nil }
        } message: {
            if let folder = confirmingDeleteFolder {
                let count = folder.bookmarkCount
                Text(count == 1 ? "This also removes 1 bookmark inside it on \(macName)." : "This also removes \(count) bookmarks inside it on \(macName).")
            }
        }
    }

    @ViewBuilder
    private func editMenu(for node: RemoteBookmarkNode) -> some View {
        if node.isEditable, model.canSaveBookmarksToMac {
            Button("Rename", systemImage: "pencil") {
                draftTitle = node.title
                renaming = node
            }
            Button("Delete", systemImage: "trash", role: .destructive) {
                requestRemove(node)
            }
        }
    }

    private func requestRemove(_ node: RemoteBookmarkNode) {
        if node.isFolder, node.bookmarkCount > 0 {
            confirmingDeleteFolder = node
        } else {
            performRemove(node)
        }
    }

    private func performRename(_ node: RemoteBookmarkNode, to title: String) {
        Task {
            do {
                let deferred = try await model.remote.renameMacBookmark(node, to: title)
                Haptics.success()
                if deferred { model.showToast("clock", "Rename queued on \(macName)") }
            } catch {
                Haptics.error()
                model.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }

    private func performAddFolder(title: String) {
        Task {
            do {
                let deferred = try await model.remote.addMacBookmarkFolder(spaceID: spaceID, root: root, parentID: folderID, title: title)
                Haptics.success()
                model.showToast("folder.badge.plus", deferred ? "Folder queued on \(macName)" : "Folder created")
            } catch {
                Haptics.error()
                model.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }

    private func performRemove(_ node: RemoteBookmarkNode) {
        Task {
            do {
                let deferred = try await model.remote.removeMacBookmark(node)
                Haptics.close()
                if deferred { model.showToast("clock", "Removal queued on \(macName)") }
            } catch {
                Haptics.error()
                model.showToast("exclamationmark.triangle", error.localizedDescription)
            }
        }
    }
}
