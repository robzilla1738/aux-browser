import AuxRemote
import SwiftUI

/// The inbox's actions on rows from any Mac. One row says what happened itself; several say it once, with one Undo
/// that puts all of them back.
@MainActor
extension AppModel {
    func open(_ row: InboxRow) {
        // Another Mac's chat is opened on its own Mac, so every request takes that Mac's paired route.
        if row.host.id != remote.host?.id, !remote.selectSidebarChatHost(row.host.id) {
            showToast("moon", "\(row.host.name) can’t be reached right now")
            return
        }
        Haptics.open()
        Task { await agent.openRemote(row.session) }
        showChat(chatID: row.session.id)
    }

    /// Allow once, from the list, as the approval card would answer.
    func approve(_ row: InboxRow) {
        guard let suspension = row.session.suspension else { return }
        Task {
            if await remote.answer(suspension.id, in: row.session.id, host: row.host.id, decision: .allowOnce) {
                Haptics.success()
            } else {
                Haptics.error()
                showToast("exclamationmark.triangle", "Couldn’t approve. Open the chat to answer.")
            }
        }
    }

    /// Decline from the inbox list, as the approval card would decline.
    func decline(_ row: InboxRow) {
        guard let suspension = row.session.suspension else { return }
        Task {
            if await remote.answer(suspension.id, in: row.session.id, host: row.host.id, decision: .decline) {
                Haptics.close()
                showToast("xmark.circle", "Declined")
            } else {
                Haptics.error()
                showToast("exclamationmark.triangle", "Couldn’t decline. Open the chat to answer.")
            }
        }
    }

    /// Submits answers to an open question card from the inbox quick-answer sheet.
    func quickAnswerQuestion(_ row: InboxRow, answers: [RemoteSuspensionResponse.QuestionAnswer]) async -> Bool {
        guard let suspension = row.session.suspension else { return false }
        if await remote.answerQuestion(suspension.id, in: row.session.id, host: row.host.id, answers: answers) {
            Haptics.success()
            showToast("checkmark.circle", "Answer sent")
            return true
        }
        Haptics.error()
        showToast("exclamationmark.triangle", "Couldn’t send answer. Open the chat to answer.")
        return false
    }

    /// Cancels an open question card from the inbox quick-answer sheet.
    func cancelQuestion(_ row: InboxRow) async -> Bool {
        guard let suspension = row.session.suspension else { return false }
        if await remote.cancelQuestion(suspension.id, in: row.session.id, host: row.host.id) {
            Haptics.close()
            return true
        }
        Haptics.error()
        showToast("exclamationmark.triangle", "Couldn’t cancel. Open the chat to stop it.")
        return false
    }

    func settle(_ rows: [InboxRow], settled: Bool = true) {
        guard rows.count > 1 else {
            if let row = rows.first { remote.settle(row.session, settled: settled, host: row.host.id) }
            return
        }
        rows.forEach { remote.settle($0.session, settled: settled, host: $0.host.id, announces: false) }
        guard settled else {
            showToast("arrow.uturn.backward", "\(rows.count) chats reopened")
            return
        }
        showToast("checkmark.circle", "\(rows.count) chats settled") { [weak self] in
            rows.forEach { self?.remote.settle($0.session, settled: false, host: $0.host.id, announces: false) }
        }
    }

    func snooze(_ rows: [InboxRow], until: Date, wakeOn: [RemoteSnoozeWakeTrigger] = [.timer, .error, .approval]) {
        guard rows.count > 1 else {
            if let row = rows.first { remote.snooze(row.session, until: until, wakeOn: wakeOn, host: row.host.id) }
            return
        }
        rows.forEach { remote.snooze($0.session, until: until, wakeOn: wakeOn, host: $0.host.id, announces: false) }
        showToast("moon.zzz", "\(rows.count) chats snoozed") { [weak self] in
            rows.forEach { row in
                let wasSnoozed = row.session.snoozedUntil.map { $0 > .now } ?? false
                self?.remote.snooze(row.session, until: wasSnoozed ? row.session.snoozedUntil : nil,
                                    wakeOn: row.session.snoozeWakeOn.compactMap(RemoteSnoozeWakeTrigger.init(rawValue:)),
                                    host: row.host.id, announces: false)
            }
        }
    }

    func archive(_ rows: [InboxRow]) {
        guard rows.count > 1 else {
            if let row = rows.first { remote.archive(row.session, host: row.host.id) }
            return
        }
        rows.forEach { remote.archive($0.session, host: $0.host.id, announces: false) }
        showToast("archivebox", "\(rows.count) chats archived") { [weak self] in
            rows.forEach { self?.remote.unarchive($0.session, host: $0.host.id) }
        }
    }

    func setUnread(_ rows: [InboxRow], _ unread: Bool) {
        rows.filter { $0.session.unread != unread }.forEach { remote.setUnread($0.session, unread, host: $0.host.id) }
    }

    func setPinned(_ rows: [InboxRow], _ pinned: Bool) {
        rows.filter { $0.session.pinned != pinned }.forEach { remote.setPinned($0.session, pinned, host: $0.host.id) }
    }
}

/// When a snooze wakes: the times the snooze sheet offers, as the moment each lands.
enum InboxSnoozeTime: CaseIterable, Identifiable {
    case hour, threeHours, tomorrow

    var id: Self { self }

    var title: String {
        switch self {
        case .hour: "1 Hour"
        case .threeHours: "3 Hours"
        case .tomorrow: "Tomorrow Morning"
        }
    }

    var symbol: String {
        switch self {
        case .hour: "clock"
        case .threeHours: "clock.badge"
        case .tomorrow: "sunrise"
        }
    }

    func date(from now: Date = .now, calendar: Calendar = .current) -> Date {
        switch self {
        case .hour: return now.addingTimeInterval(3_600)
        case .threeHours: return now.addingTimeInterval(3 * 3_600)
        case .tomorrow:
            let tomorrow = calendar.date(byAdding: .day, value: 1, to: now) ?? now.addingTimeInterval(86_400)
            return calendar.date(bySettingHour: 9, minute: 0, second: 0, of: tomorrow) ?? tomorrow
        }
    }
}
