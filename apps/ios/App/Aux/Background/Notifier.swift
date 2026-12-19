import AuxRemote
import SwiftUI
import UserNotifications

enum LocalNotificationKind: String, Codable, CaseIterable {
    case needsAttention, results, routines
}

/// Local notifications: a task finishing or needing you while Aux is in the background,
/// and routine results. Asks for permission the first time something would want to notify.
@MainActor
@Observable
final class Notifier: NSObject {
    static let shared = Notifier()

    enum Category: String, CaseIterable {
        case approval = "aux.approval"
        /// A Mac chat's approval, answered with the desktop's own words: Allow once or Decline, and the standing allow
        /// the approval takes, if any (iOS fixes a category's actions, so each standing allow is its own category).
        case remoteApproval = "aux.remote.approval"
        case remoteApprovalChat = "aux.remote.approval.chat"
        case remoteApprovalFile = "aux.remote.approval.file"
        case remoteApprovalAlways = "aux.remote.approval.always"
        /// Needs you, with nothing to answer from the alert itself: it opens the chat.
        case question = "aux.question"
        /// A question answered from its alert by typing, or by one of its options where the phone holds them.
        case questionReply = "aux.question.reply"
        case confirmation = "aux.confirmation"
        case taskDone = "aux.task"
        case routine = "aux.routine"
        case routineTask = "aux.routine.task"
        case previewReady = "aux.preview-ready"

        var localKind: LocalNotificationKind? {
            switch self {
            case .approval, .question, .questionReply, .confirmation: .needsAttention
            case .taskDone: .results
            case .routine, .routineTask: .routines
            case .remoteApproval, .remoteApprovalChat, .remoteApprovalFile, .remoteApprovalAlways, .previewReady: nil
            }
        }

        /// Whether a Mac's alert, sent through Aux's service, can name this category.
        var isFromMac: Bool {
            switch self {
            case .remoteApproval, .remoteApprovalChat, .remoteApprovalFile, .remoteApprovalAlways, .question, .questionReply,
                 .confirmation, .taskDone: true
            case .approval, .routine, .routineTask, .previewReady: false
            }
        }

        /// The registered categories a Mac's alert can name. The phone declares them when it registers for alerts, and
        /// the service sends a category only to a phone that declared it. Every case is registered (`categories`), so
        /// these always are.
        static var fromMac: [Self] { allCases.filter(\.isFromMac) }

        var macKind: RemotePushKind? {
            switch self {
            case .remoteApproval, .remoteApprovalChat, .remoteApprovalFile, .remoteApprovalAlways: .approval
            default: nil
            }
        }

        /// A Mac chat's approval alert: the answers its card would offer, or none when it gives no Allow.
        static func remoteApproval(_ suspension: RemoteSuspension, chatMode: RemotePermissionMode?) -> Self {
            guard let approval = suspension.approval(chatMode: chatMode), approval.refusal == nil else { return .question }
            guard let standing = suspension.standingAllowLabel(chatMode: chatMode) else { return .remoteApproval }
            guard approval.isCLI else { return .remoteApprovalAlways }
            return standing.localizedCaseInsensitiveContains("file") ? .remoteApprovalFile : .remoteApprovalChat
        }
    }

    enum Action: String {
        case allow = "aux.allow"
        case deny = "aux.deny"
        case allowOnce = "aux.allow.once"
        case allowStanding = "aux.allow.standing"
        case decline = "aux.decline"
        case reply = "aux.reply"
        case runNow = "aux.run"

        var decision: RemoteApprovalDecision? {
            switch self {
            case .allowOnce: .allowOnce
            case .allowStanding: .allowStanding
            case .decline: .decline
            default: nil
            }
        }
    }

    /// An option's action on a question alert: `aux.option.<index>`, the option's place in the alert's `choices`.
    private static let optionPrefix = "aux.option."
    /// A question alert names its options in `choices`, joined by this.
    static let choiceSeparator = "\u{1F}"

    private(set) var status: UNAuthorizationStatus = .notDetermined
    @ObservationIgnored weak var app: AppModel?
    private let center = UNUserNotificationCenter.current()
    private let delivery = DispatchQueue(label: "dev.aux.notification-delivery")

    func attach(to app: AppModel) {
        self.app = app
        center.delegate = self
        center.setNotificationCategories(registeredCategories)
        Task { await refreshStatus() }
    }

    // Allowing needs an unlocked phone, iOS's own rule (`authenticationRequired` unlocks a locked phone first and asks
    // nothing of an unlocked one). Nothing opens the app: each answer goes to the Mac from the alert.
    private static let allowOptions: UNNotificationActionOptions = [.authenticationRequired]

    private static func remoteApproval(_ category: Category, standing: String?) -> UNNotificationCategory {
        let actions = [
            UNNotificationAction(identifier: Action.allowOnce.rawValue, title: "Allow Once", options: allowOptions,
                                 icon: UNNotificationActionIcon(systemImageName: "checkmark")),
            standing.map { UNNotificationAction(identifier: Action.allowStanding.rawValue, title: $0, options: allowOptions,
                                                icon: UNNotificationActionIcon(systemImageName: "checkmark.seal")) },
            UNNotificationAction(identifier: Action.decline.rawValue, title: "Decline", options: [.destructive],
                                 icon: UNNotificationActionIcon(systemImageName: "xmark")),
        ]
        return UNNotificationCategory(identifier: category.rawValue, actions: actions.compactMap(\.self), intentIdentifiers: [])
    }

    private static let replyAction = UNTextInputNotificationAction(identifier: Action.reply.rawValue, title: "Reply", options: allowOptions,
                                                                   icon: UNNotificationActionIcon(systemImageName: "arrowshape.turn.up.left"),
                                                                   textInputButtonTitle: "Send", textInputPlaceholder: "Your answer")

    /// What `attach` registers: one category for each `Category`.
    static let categories = Set(Category.allCases.map { notificationCategory($0) })

    private static func notificationCategory(_ category: Category) -> UNNotificationCategory {
        switch category {
        case .approval:
            UNNotificationCategory(identifier: category.rawValue, actions: [
                UNNotificationAction(identifier: Action.allow.rawValue, title: "Allow", options: allowOptions),
                UNNotificationAction(identifier: Action.deny.rawValue, title: "Don't Allow", options: [.destructive]),
            ], intentIdentifiers: [])
        case .remoteApproval: remoteApproval(category, standing: nil)
        case .remoteApprovalChat: remoteApproval(category, standing: "Allow for This Chat")
        case .remoteApprovalFile: remoteApproval(category, standing: "Allow This File for This Chat")
        case .remoteApprovalAlways: remoteApproval(category, standing: "Don’t Ask Again")
        case .questionReply: UNNotificationCategory(identifier: category.rawValue, actions: [replyAction], intentIdentifiers: [])
        case .routineTask:
            UNNotificationCategory(identifier: category.rawValue, actions: [
                UNNotificationAction(identifier: Action.runNow.rawValue, title: "Run Now", options: [.foreground]),
            ], intentIdentifiers: [])
        case .question, .confirmation, .taskDone, .previewReady, .routine:
            UNNotificationCategory(identifier: category.rawValue, actions: [], intentIdentifiers: [])
        }
    }

    /// Question alerts whose options are actions, one category per set of options, newest last and kept across launches
    /// so an alert still in Notification Center keeps its actions. iOS fixes a category's actions, so an alert posted
    /// with options registers their category first.
    @ObservationIgnored private var choiceSets = UserDefaults.standard.stringArray(forKey: choiceSetsKey) ?? []
    private static let choiceSetsKey = "aux.notifications.choiceSets"

    private var registeredCategories: Set<UNNotificationCategory> {
        Self.categories.union(choiceSets.map { set in
            let choices = set.components(separatedBy: Self.choiceSeparator)
            let options = choices.enumerated().map { index, label in
                UNNotificationAction(identifier: Self.optionPrefix + String(index), title: label, options: Self.allowOptions)
            }
            return UNNotificationCategory(identifier: Self.choiceCategory(set), actions: options + [Self.replyAction], intentIdentifiers: [])
        })
    }

    /// A stable name for a set of options (FNV-1a), the same on every launch.
    private static func choiceCategory(_ set: String) -> String {
        let hash = set.utf8.reduce(UInt64(0xcbf29ce484222325)) { ($0 ^ UInt64($1)) &* 0x100000001b3 }
        return "\(Category.questionReply.rawValue).\(String(hash, radix: 36))"
    }

    /// The category for a question with these options: its options as actions beside Reply where they fit (a single
    /// question of up to three options), else Reply alone.
    private func questionCategory(choices: String?) -> String {
        guard let choices, (1...3).contains(choices.components(separatedBy: Self.choiceSeparator).count) else {
            return Category.questionReply.rawValue
        }
        if !choiceSets.contains(choices) {
            choiceSets = Array((choiceSets + [choices]).suffix(12))
            UserDefaults.standard.set(choiceSets, forKey: Self.choiceSetsKey)
            center.setNotificationCategories(registeredCategories)
        }
        return Self.choiceCategory(choices)
    }

    /// What a question alert carries so it can be answered from the alert: the card's id and, for a single question, its
    /// options.
    static func questionInfo(_ suspension: RemoteSuspension) -> [String: String] {
        var info = ["suspension": suspension.id]
        if suspension.questions.count == 1, let question = suspension.questions.first, !question.multiple, !question.secret {
            info["choices"] = question.options.map(\.label).joined(separator: choiceSeparator)
        }
        return info
    }

    var isAllowed: Bool { status == .authorized || status == .provisional || status == .ephemeral }

    func refreshStatus() async {
        status = await center.notificationSettings().authorizationStatus
    }

    /// Asks once, at a moment the user can see why. Later calls just report the answer.
    @discardableResult
    func requestIfNeeded() async -> Bool {
        await refreshStatus()
        guard status == .notDetermined else { return isAllowed }
        let granted = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        await refreshStatus()
        return granted
    }

    /// Posts now, or at `date` when it's later. Reusing an `id` replaces what's waiting under it.
    func post(id: String, title: String, body: String, category: Category, info: [String: String] = [:], at date: Date? = nil, timeSensitive: Bool = false) {
        guard isAllowed, isEnabled(category) else { return }
        let categoryIdentifier = category == .questionReply ? questionCategory(choices: info["choices"]) : category.rawValue
        let threadIdentifier = category == .routine || category == .routineTask ? "routines" : "agent"
        let triggerParts: DateComponents? = if let date, date.timeIntervalSinceNow > 1 {
            Calendar.current.dateComponents([.year, .month, .day, .hour, .minute, .second], from: date)
        } else {
            nil
        }
        delivery.async {
            let content = UNMutableNotificationContent()
            content.title = title
            content.body = body
            content.sound = .default
            content.categoryIdentifier = categoryIdentifier
            content.threadIdentifier = threadIdentifier
            content.userInfo = info
            if timeSensitive { content.interruptionLevel = .timeSensitive }
            let trigger = triggerParts.map { UNCalendarNotificationTrigger(dateMatching: $0, repeats: false) }
            let request = UNNotificationRequest(identifier: id, content: content, trigger: trigger)
            UNUserNotificationCenter.current().add(request)
        }
    }

    func isEnabled(_ category: Category) -> Bool {
        guard let app else { return true }
        if let macKind = category.macKind {
            return app.settings.macNotificationKinds.contains(macKind)
        }
        if let kind = category.localKind {
            return app.settings.localNotificationKinds.contains(kind)
        }
        return true
    }

    func removeDisabledScheduledAlerts() async {
        let requests = await center.pendingNotificationRequests()
        let disabled = requests.filter { request in
            Category(rawValue: request.content.categoryIdentifier).map { !isEnabled($0) } ?? false
        }
        remove(disabled.map(\.identifier), delivered: false)
    }

    func cancel(_ ids: [String]) {
        remove(ids, delivered: true)
    }

    /// A Mac chat's card was answered or stopped here: its alerts go, the Mac's push with them, which APNs files under
    /// the chat's id (aux-cloud remote-push.ts `apns-collapse-id`).
    func cancelCardAlerts(forMacChat id: String) {
        cancel(["agent.\(id).approval", "agent.\(id).question", String(id.prefix(64))])
    }

    func cancelPending(prefix: String) async {
        let ids = await center.pendingNotificationRequests().map(\.identifier).filter { $0.hasPrefix(prefix) }
        remove(ids, delivered: false)
    }

    private func remove(_ ids: [String], delivered: Bool) {
        guard !ids.isEmpty else { return }
        // UserNotifications can synchronously wait for its service to respond. Keep that
        // round trip on the serial delivery queue, including when called after an OS callback.
        delivery.async {
            let center = UNUserNotificationCenter.current()
            center.removePendingNotificationRequests(withIdentifiers: ids)
            if delivered { center.removeDeliveredNotifications(withIdentifiers: ids) }
        }
    }

    /// The Mac chat open in front of you, which already shows what its alert would say.
    func isShowing(chat id: String?) -> Bool {
        guard let id, let app, UIApplication.shared.applicationState == .active, app.chatIsOpen else { return false }
        return app.agent.chatID == id
    }

    /// Whether Aux is out of sight, so a notification is how the user would find out.
    static var isAway: Bool { UIApplication.shared.applicationState != .active }

    func presentationOptions(category: String, info: [String: String]) async -> UNNotificationPresentationOptions {
        if category == Category.previewReady.rawValue {
            guard !Self.isAway, let app, let notice = RemotePreviewNotice(info: info),
                  await app.agent.isShowingPreviewNotice(notice), !Self.isAway else { return [.banner, .list, .sound] }
            return [.list]
        }
        return isShowing(chat: info["sessionId"]) ? [.list] : [.banner, .list, .sound]
    }

    fileprivate func respond(action: String, reply: String?, category: String, title: String, info: [String: String]) async {
        guard let app else { return }
        if category == Category.previewReady.rawValue {
            if action == UNNotificationDefaultActionIdentifier, let notice = RemotePreviewNotice(info: info) {
                await app.agent.openPreviewNotice(notice)
            }
            return
        }
        let answer = reply ?? option(action, info: info)
        // A Mac's alert, pushed through Aux or posted here when the app couldn't hear the Mac's: it names the chat and its Mac.
        if let session = info["sessionId"], let host = info["host"] {
            if let suspension = info["suspension"], let decision = Action(rawValue: action)?.decision {
                if await app.remote.answer(suspension, in: session, host: host, decision: decision) {
                    confirm(answered: session, title: title, saying: decision.confirmation)
                }
            } else if let suspension = info["suspension"], let answer {
                if await app.answerQuestion(suspension, in: session, host: host, reply: answer) {
                    confirm(answered: session, title: title, saying: "Answered: \(answer)")
                }
            } else if action == UNNotificationDefaultActionIdentifier {
                await app.remote.openChat(session, host: host)
            }
            return
        }
        switch (Category(rawValue: category), Action(rawValue: action)) {
        case (.approval, .allow?), (.approval, .deny?):
            if let approval = app.agent.pendingApproval, approval.id == info["approval"] {
                app.agent.respond(to: approval, allow: action == Action.allow.rawValue)
            }
        case (.routine, _), (.routineTask, _):
            guard let id = info["routine"].flatMap(UUID.init(uuidString:)) else { return }
            if action == Action.runNow.rawValue {
                app.routines.runNow(id)
            } else {
                app.openRoutine(id)
            }
        default:
            if let decision = Action(rawValue: action)?.decision {
                app.agent.answerApproval(info["suspension"], decision: decision)
            } else if let answer {
                app.agent.answerFromAlert(info["suspension"], reply: answer)
            } else if let id = info["tab"].flatMap(UUID.init(uuidString:)), app.tab(id) != nil {
                app.show(id)
            } else {
                app.showAgentWork()
            }
        }
    }

    /// The label of the option an action names, from the alert's `choices`.
    private func option(_ action: String, info: [String: String]) -> String? {
        guard action.hasPrefix(Self.optionPrefix), let index = Int(action.dropFirst(Self.optionPrefix.count)) else { return nil }
        let choices = info["choices"]?.components(separatedBy: Self.choiceSeparator) ?? []
        return choices.indices.contains(index) ? choices[index] : nil
    }

    /// An answer given from an alert takes the alert's place, quietly, saying what was sent: the Mac's push is filed
    /// under the chat's id (`cancelCardAlerts`), which this replaces.
    private func confirm(answered session: String, title: String, saying body: String) {
        Haptics.success()
        let id = String(session.prefix(64))
        delivery.async {
            let content = UNMutableNotificationContent()
            content.title = title
            content.body = body
            content.threadIdentifier = "agent"
            content.interruptionLevel = .passive
            UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
        }
    }
}

private extension RemoteApprovalDecision {
    var confirmation: String {
        switch self {
        case .allowOnce: "Allowed once"
        case .allowStanding: "Allowed for this chat"
        case .decline: "Declined"
        }
    }
}

extension Notifier: UNUserNotificationCenterDelegate {
    // The completion-handler forms, answered on the main actor: UIKit runs its own work after the handler (the app
    // switcher's snapshot, state restoration), and from the `async` forms that ran off the main thread, which UIKit
    // asserts against, so a notification tapped while Aux was in the background quit it.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler done: @escaping @Sendable (UNNotificationPresentationOptions) -> Void) {
        let content = notification.request.content
        let category = content.categoryIdentifier, info = Self.stringInfo(content.userInfo)
        Task { @MainActor in
            done(await Notifier.shared.presentationOptions(category: category, info: info))
        }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler done: @escaping @Sendable () -> Void) {
        let action = response.actionIdentifier
        let content = response.notification.request.content
        let category = content.categoryIdentifier, title = content.title, info = Self.stringInfo(content.userInfo)
        let typed = (response as? UNTextInputNotificationResponse)?.userText.trimmingCharacters(in: .whitespacesAndNewlines)
        let reply = typed?.isEmpty == false ? typed : nil
        Task { @MainActor in
            await Notifier.shared.respond(action: action, reply: reply, category: category, title: title, info: info)
            done()
        }
    }

    private nonisolated static func stringInfo(_ userInfo: [AnyHashable: Any]) -> [String: String] {
        userInfo.reduce(into: [:]) { result, pair in
            if let key = pair.key as? String, let value = pair.value as? String { result[key] = value }
        }
    }
}
