import AuxRemote
import SwiftUI

/// What the Code inbox is doing beyond its rows: which Macs it lists, a search, a selection, the one row whose swipe
/// actions are open, and the small sheets it asks for. The workspace owns it, so the header, the list and the bottom
/// bar share it.
@MainActor
@Observable
final class InboxState {
    static let groupByDayKey = "inbox.groupByDay"
    static let allMacsKey = "inbox.allMacs"

    /// Lists every online Mac's chats together; off, only the Mac picked in the title menu.
    var allMacs = UserDefaults.standard.object(forKey: InboxState.allMacsKey) as? Bool ?? true {
        didSet { UserDefaults.standard.set(allMacs, forKey: Self.allMacsKey) }
    }

    // Search
    var searching = false
    var query = ""
    var result = InboxSearchResult()
    var searchPending = false

    // Selection
    var selecting = false
    var selection: Set<String> = []
    /// The rows the list shows, top to bottom, for Select All and the bulk bar.
    private(set) var listed: [InboxRow] = []

    func updateListed(_ rows: [InboxRow]) {
        listed = rows
        if !selection.isEmpty { selection.formIntersection(rows.map(\.id)) }
        if let openSwipe, !rows.contains(where: { $0.id == openSwipe }) { self.openSwipe = nil }
    }

    var selectedRows: [InboxRow] { listed.filter { selection.contains($0.id) } }

    /// The row whose swipe actions show; opening another closes it.
    var openSwipe: String?

    /// Snoozed and Settled, behind their row at the end of the list.
    var showsResting = false
    var showsArchived = false
    var showsAllRecent = false
    /// Lists only what needs you: what Focus was, now a choice in the filter menu.
    var needsYouOnly = false

    // Sheets
    var renaming: InboxRow?
    var grouping: [InboxRow]?
    var snoozing: [InboxRow]?
    var answeringQuestion: InboxRow?
    var renamingMac: RemoteHost?
    var forgettingMac: RemoteHost?
    var addingMac = false
    var showsNewProject = false
    var confirmsSignOut = false
    var confirmsDeleteAccount = false

    func beginSearch() {
        selecting = false
        selection = []
        openSwipe = nil
        searching = true
    }

    func endSearch() {
        searching = false
        query = ""
        result = InboxSearchResult()
        searchPending = false
    }

    func beginSelecting(_ row: InboxRow? = nil) {
        // Keep a search result selected in its actual scope, even for a message-only
        // match that isn't on the first page of the inbox.
        openSwipe = nil
        selection = row.map { [$0.id] } ?? []
        selecting = true
    }

    func endSelecting() {
        selecting = false
        selection = []
    }

    func toggle(_ row: InboxRow) {
        if selection.remove(row.id) == nil { selection.insert(row.id) }
    }
}

/// Contributed only by expanded lists, in display order. Rows hidden by a fold, search
/// or the recent preview limit must never become targets of bulk actions.
struct ListedInboxRows: PreferenceKey {
    static let defaultValue: [InboxRow] = []
    static func reduce(value: inout [InboxRow], nextValue: () -> [InboxRow]) {
        value.append(contentsOf: nextValue())
    }
}
