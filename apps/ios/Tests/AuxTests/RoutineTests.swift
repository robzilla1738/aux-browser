import AuxRemote
import Foundation
import Testing
@testable import Aux

private var calendar: Calendar {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(identifier: "America/Chicago")!
    return calendar
}

private func date(_ text: String) -> Date {
    let formatter = ISO8601DateFormatter()
    formatter.timeZone = calendar.timeZone
    formatter.formatOptions = [.withFullDate, .withTime, .withColonSeparatorInTime]
    return formatter.date(from: text)!
}

@Test func dailyScheduleFiresNextMatchingTime() {
    let schedule = RoutineSchedule(frequency: .daily, hour: 7, minute: 30)
    #expect(schedule.next(after: date("2026-03-04T06:00:00"), calendar: calendar) == date("2026-03-04T07:30:00"))
    #expect(schedule.next(after: date("2026-03-04T07:30:00"), calendar: calendar) == date("2026-03-05T07:30:00"))
}

@Test func weekdayScheduleSkipsWeekends() {
    let schedule = RoutineSchedule(frequency: .weekdays, hour: 8)
    // Friday after 8 goes to Monday.
    #expect(schedule.next(after: date("2026-03-06T09:00:00"), calendar: calendar) == date("2026-03-09T08:00:00"))
}

@Test func hourlyScheduleKeepsItsStep() {
    let schedule = RoutineSchedule(frequency: .hourly, hour: 9, minute: 0, everyHours: 3)
    #expect(schedule.next(after: date("2026-03-04T10:15:00"), calendar: calendar) == date("2026-03-04T12:00:00"))
    #expect(schedule.next(after: date("2026-03-04T12:00:00"), calendar: calendar) == date("2026-03-04T15:00:00"))
}

@Test func schedulesRoundTripThroughRRule() {
    let schedules = [
        RoutineSchedule(frequency: .daily, hour: 6, minute: 45),
        RoutineSchedule(frequency: .weekdays, hour: 8),
        RoutineSchedule(frequency: .weekly, hour: 18, minute: 15, weekday: 6),
        RoutineSchedule(frequency: .hourly, hour: 7, everyHours: 4),
    ]
    for schedule in schedules {
        let rrule = schedule.rrule
        let parsed = RoutineSchedule(rrule: rrule)
        #expect(parsed?.frequency == schedule.frequency)
        if schedule.frequency == .hourly {
            #expect(!rrule.contains("BYHOUR="))
            #expect(parsed?.everyHours == schedule.everyHours)
        } else {
            #expect(parsed?.hour == schedule.hour)
        }
        #expect(parsed?.minute == schedule.minute)
        if schedule.frequency == .weekly { #expect(parsed?.weekday == schedule.weekday) }
    }
    #expect(RoutineSchedule(rrule: "FREQ=MONTHLY") == nil)
}

@Test func hourlyRRuleOmitsByHourAndMultiDayWeeklyRoundTrips() {
    let hourly = RoutineSchedule(frequency: .hourly, hour: 7, minute: 15, everyHours: 4)
    #expect(hourly.rrule == "FREQ=HOURLY;INTERVAL=4;BYMINUTE=15")
    #expect(!hourly.rrule.contains("BYHOUR="))

    let multi = RoutineSchedule(rrule: "FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=30")
    #expect(multi?.frequency == .weekly)
    #expect(multi?.customWeekdays == [2, 4, 6])
    #expect(multi?.rrule == "FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=30")
    // Wednesday 10:00 should advance to Friday 09:30, then Monday 09:30.
    let fri = multi?.next(after: date("2026-03-04T10:00:00"), calendar: calendar)
    #expect(fri == date("2026-03-06T09:30:00"))
    let mon = multi?.next(after: date("2026-03-06T09:30:00"), calendar: calendar)
    #expect(mon == date("2026-03-09T09:30:00"))
}

@MainActor
@Test func routineDraftUrlAcceptsLocalhostIPv6AndRejectsNonHttpSchemes() {
    func parse(_ text: String) -> URL? {
        var draft = RoutineDraft(kind: .watch)
        draft.urlText = text
        return draft.url
    }
    #expect(parse("https://example.com/status")?.absoluteString == "https://example.com/status")
    #expect(parse("example.com")?.absoluteString == "https://example.com")
    #expect(parse("localhost:3000")?.absoluteString == "https://localhost:3000")
    #expect(parse("http://localhost:8080/health")?.absoluteString == "http://localhost:8080/health")
    #expect(parse("http://nas:8080")?.absoluteString == "http://nas:8080")
    #expect(parse("[::1]:8080")?.absoluteString == "https://[::1]:8080")
    #expect(parse("192.168.1.5:8080")?.absoluteString == "https://192.168.1.5:8080")

    #expect(parse("javascript:alert(1)") == nil)
    #expect(parse("mailto:person@example.com") == nil)
    #expect(parse("file:///etc/passwd") == nil)
    #expect(parse("ftp://files.example.com") == nil)
    #expect(parse("not a url") == nil)
    #expect(parse("justaword") == nil)
}

@Test func latestSlotHandlesLongIdleGapsWithoutIterationCutoff() {
    var routine = Routine(kind: .briefing, name: "Hourly", brief: "Check", schedule: RoutineSchedule(frequency: .hourly, hour: 0, minute: 0, everyHours: 1))
    routine.createdAt = date("2026-01-01T00:00:00")
    // 60 days = ~1,440 hourly intervals, well past the old 500-iteration limit.
    let now = date("2026-03-02T14:25:00")
    #expect(routine.latestSlot(before: now, calendar: calendar) == date("2026-03-02T14:00:00"))
}

@MainActor
@Test func remoteRoutineDraftAndSummaryCountMacRoutines() {
    let remote = RemoteRoutine(
        id: "r1",
        name: "Nightly check",
        prompt: "Review failed tests.",
        rrule: "FREQ=MONTHLY;BYMONTHDAY=1",
        status: "paused",
        revision: 3,
        projectID: "p1",
        readOnly: false
    )
    let draft = RoutineDraft(remote: remote)
    #expect(draft.name == "Nightly check")
    #expect(draft.brief == "Review failed tests.")
    #expect(!draft.isEnabled)
    #expect(draft.effectiveRRule == "FREQ=MONTHLY;BYMONTHDAY=1")

    #expect(RoutinesSheet.summaryText(running: false, nextPhone: nil, totalCount: 2) == "2 routines")
    #expect(RoutinesSheet.summaryText(running: false, nextPhone: nil, totalCount: 1) == "1 routine")
    #expect(RoutinesSheet.summaryText(running: false, nextPhone: nil, totalCount: 3) == "3 routines")
    #expect(RoutinesSheet.summaryText(running: false, nextPhone: nil, totalCount: 0) == "0 routines")
}

@MainActor
@Test func quietTaskRoutineRecordsWaitingWithoutHijackingActiveChat() async {
    let app = AppModel()
    app.agent.newChat(target: .phone)
    app.agent.draft = "Unsent message"
    let openChatID = app.agent.chatID
    let routine = Routine(
        kind: .task,
        name: "Daily triage",
        brief: "Check inbox",
        schedule: RoutineSchedule(frequency: .daily, hour: 9)
    )
    app.saveRoutine(routine)
    defer { app.deleteRoutine(routine.id) }
    let run = await app.routines.run(routine.id, slot: .now, quietly: true)
    #expect(app.agent.chatID == openChatID)
    #expect(app.agent.draft == "Unsent message")
    #expect(run?.outcome == .waiting)
    #expect(app.routine(routine.id)?.lastRun?.outcome == .waiting)
}

@Test func routineIsDueAfterItsNextSlot() {
    var routine = Routine(kind: .briefing, name: "Morning", brief: "Tech news", schedule: RoutineSchedule(frequency: .hourly, everyHours: 1))
    routine.createdAt = .now.addingTimeInterval(-2 * 3_600)
    #expect(routine.isDue())
    routine.isEnabled = false
    #expect(!routine.isDue())
}

@MainActor
@Test func crxHeaderIsStripped() throws {
    let zip: [UInt8] = [0x50, 0x4B, 0x03, 0x04, 1, 2, 3]
    let header: [UInt8] = [9, 9, 9, 9, 9]
    var crx = Array("Cr24".utf8)
    crx += [3, 0, 0, 0, UInt8(header.count), 0, 0, 0]
    crx += header + zip
    #expect(try ExtensionStore.zipData(fromCRX: Data(crx)) == Data(zip))
    #expect(try ExtensionStore.zipData(fromCRX: Data(zip)) == Data(zip))
    #expect(throws: ExtensionStore.InstallError.self) { try ExtensionStore.zipData(fromCRX: Data("nope, not a package".utf8)) }
}

@Test func serviceWorkerBecomesBackgroundScripts() throws {
    let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    try FileManager.default.createDirectory(at: folder.appending(path: "bg"), withIntermediateDirectories: true)
    let manifest = #"{"manifest_version": 3, "background": {"service_worker": "bg/worker.js"}}"#
    try Data(manifest.utf8).write(to: folder.appending(path: "manifest.json"))
    try Data("importScripts('lib.js', \"/shared/util.js\");".utf8).write(to: folder.appending(path: "bg/worker.js"))

    try ExtensionPackage.adaptBackground(in: folder)

    let result = try JSONSerialization.jsonObject(with: Data(contentsOf: folder.appending(path: "manifest.json"))) as? [String: Any]
    let background = result?["background"] as? [String: Any]
    #expect(background?["service_worker"] == nil)
    #expect(background?["scripts"] as? [String] == ["aux-worker-shim.js", "bg/lib.js", "shared/util.js", "bg/worker.js"])
    #expect(FileManager.default.fileExists(atPath: folder.appending(path: "aux-worker-shim.js").path()))
}

@Test func moduleWorkerImportsTheShimFirst() throws {
    let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let manifest = #"{"manifest_version": 3, "background": {"service_worker": "/worker.js", "type": "module"}}"#
    try Data(manifest.utf8).write(to: folder.appending(path: "manifest.json"))
    try Data("import './a.js';".utf8).write(to: folder.appending(path: "worker.js"))

    try ExtensionPackage.adaptBackground(in: folder)

    let result = try JSONSerialization.jsonObject(with: Data(contentsOf: folder.appending(path: "manifest.json"))) as? [String: Any]
    #expect((result?["background"] as? [String: Any])?["scripts"] as? [String] == ["worker.js"])
    let worker = try String(contentsOf: folder.appending(path: "worker.js"), encoding: .utf8)
    #expect(worker.hasPrefix("import \"/aux-worker-shim.js\";\nimport './a.js';"))
}

@MainActor
@Test func storeLinksGiveExtensionIDs() {
    let id = "ddkjiahejlhfcafbddmgiahcphecmpfh"
    #expect(ExtensionStore.storeID(in: "https://chromewebstore.google.com/detail/ublock-origin-lite/\(id)") == id)
    #expect(ExtensionStore.storeID(in: "https://chromewebstore.google.com/detail/ublock-origin-lite/\(id)?hl=en") == id)
    #expect(ExtensionStore.storeID(in: id) == id)
    #expect(ExtensionStore.storeID(in: "https://example.com") == nil)
    #expect(ExtensionStore.isStorePage(URL(string: "https://chromewebstore.google.com/detail/x/\(id)")))
    #expect(!ExtensionStore.isStorePage(URL(string: "https://chromewebstore.google.com/")))
}
