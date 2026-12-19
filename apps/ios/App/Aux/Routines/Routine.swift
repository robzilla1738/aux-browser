import AuxCore
import Foundation

/// Something Aux does on a schedule: a briefing, a page watch or a task on a site.
/// Phone routines live here; Mac routines live on the Mac and are listed over Aux Link.
struct Routine: Codable, Identifiable, Hashable {
    enum Kind: String, Codable, CaseIterable, Identifiable {
        case briefing, watch, task
        var id: String { rawValue }

        var title: String {
            switch self {
            case .briefing: "Briefing"
            case .watch: "Page Watch"
            case .task: "Task"
            }
        }

        var symbol: String {
            switch self {
            case .briefing: "sun.horizon"
            case .watch: "eye"
            case .task: "checklist"
            }
        }
    }

    var id = UUID()
    var kind: Kind
    var name: String
    /// What to cover, what to look for, or what to do, in the user's words.
    var brief: String
    var url: URL?
    var schedule: RoutineSchedule
    var isEnabled = true
    var createdAt = Date.now
    var runs: [RoutineRun] = []
    /// The page text a watch saw last, to tell what changed.
    var watchBaseline: String?

    init(kind: Kind, name: String, brief: String, url: URL? = nil, schedule: RoutineSchedule) {
        self.kind = kind
        self.name = name
        self.brief = brief
        self.url = url
        self.schedule = schedule
    }

    /// The next time this routine is due: the slot after the last one it ran for.
    var nextDue: Date {
        schedule.next(after: runs.first?.slot ?? createdAt)
    }

    func isDue(at now: Date = .now) -> Bool { isEnabled && nextDue <= now }

    var lastRun: RoutineRun? { runs.first }

    static let maxRuns = 30

    /// What the agent is told, on the phone or the Mac.
    var prompt: String {
        switch kind {
        case .briefing:
            return "Write my briefing: \(brief). Look up what's new right now and keep it short, with sources."
        case .watch:
            let page = url?.absoluteString ?? "the page"
            let focus = brief.isEmpty ? "anything that matters" : brief
            return "Check \(page) for \(focus). Remember what you saw last time and tell me only if it changed."
        case .task:
            if let url { return "\(brief) Start at \(url.absoluteString)." }
            return brief
        }
    }

    var details: LinkRoutineDetails { LinkRoutineDetails(kind: kind.rawValue, url: url, brief: brief) }
}

struct RoutineRun: Codable, Identifiable, Hashable {
    enum Outcome: String, Codable {
        /// A briefing or task that finished.
        case done
        /// A watch that saw what it was waiting for.
        case changed
        /// A watch with nothing new.
        case unchanged
        case failed
        /// A task that's waiting to be started or needs the user.
        case waiting
    }

    var id = UUID()
    /// The scheduled time this run was for; a run started by hand uses its start time.
    var slot: Date
    var startedAt = Date.now
    var outcome: Outcome
    var headline: String
    var text: String = ""
    var sources: [Citation] = []
    var chatID: String?
    var isRead = false
}

struct RoutineSchedule: Codable, Hashable {
    enum Frequency: String, Codable, CaseIterable, Identifiable {
        case daily, weekdays, weekly, hourly
        var id: String { rawValue }

        var title: String {
            switch self {
            case .daily: "Every Day"
            case .weekdays: "Weekdays"
            case .weekly: "Weekly"
            case .hourly: "Every Few Hours"
            }
        }
    }

    var frequency: Frequency = .daily
    var hour = 7
    var minute = 0
    /// Calendar weekday, 1 is Sunday.
    var weekday = 2
    /// Preserved multi-day `BYDAY` weekdays (Calendar weekday 1...7, e.g. Mon/Wed/Fri) when parsed from an RRULE.
    var customWeekdays: [Int] = []
    var everyHours = 3

    /// The first time after `date` that this schedule fires.
    func next(after date: Date, calendar: Calendar = .current) -> Date {
        switch frequency {
        case .daily:
            return calendar.nextDate(after: date, matching: DateComponents(hour: hour, minute: minute), matchingPolicy: .nextTime) ?? date.addingTimeInterval(86_400)
        case .weekly:
            let days = Set(customWeekdays.filter { (1...7).contains($0) })
            if days.count > 1 {
                var candidate = date
                for _ in 0..<8 {
                    guard let next = calendar.nextDate(after: candidate, matching: DateComponents(hour: hour, minute: minute), matchingPolicy: .nextTime) else { break }
                    if days.contains(calendar.component(.weekday, from: next)) { return next }
                    candidate = next
                }
            }
            return calendar.nextDate(after: date, matching: DateComponents(hour: hour, minute: minute, weekday: weekday), matchingPolicy: .nextTime) ?? date.addingTimeInterval(7 * 86_400)
        case .weekdays:
            var candidate = date
            for _ in 0..<8 {
                guard let next = calendar.nextDate(after: candidate, matching: DateComponents(hour: hour, minute: minute), matchingPolicy: .nextTime) else { break }
                if !calendar.isDateInWeekend(next) { return next }
                candidate = next
            }
            return date.addingTimeInterval(86_400)
        case .hourly:
            let step = max(1, everyHours)
            var candidate = date
            for _ in 0..<48 {
                guard let next = calendar.nextDate(after: candidate, matching: DateComponents(minute: minute), matchingPolicy: .nextTime) else { break }
                let offset = calendar.component(.hour, from: next) - hour
                if ((offset % step) + step) % step == 0 { return next }
                candidate = next
            }
            return date.addingTimeInterval(Double(step) * 3_600)
        }
    }

    var timeText: String {
        var components = DateComponents()
        components.hour = hour
        components.minute = minute
        let date = Calendar.current.date(from: components) ?? .now
        return date.formatted(date: .omitted, time: .shortened)
    }

    var summary: String {
        switch frequency {
        case .daily: return "Every day at \(timeText)"
        case .weekdays: return "Weekdays at \(timeText)"
        case .weekly:
            if customWeekdays.count > 1 {
                let names = customWeekdays.map { Calendar.current.shortWeekdaySymbols[($0 - 1 + 7) % 7] }
                return "\(names.joined(separator: ", ")) at \(timeText)"
            }
            return "\(Calendar.current.weekdaySymbols[(weekday - 1 + 7) % 7])s at \(timeText)"
        case .hourly: return everyHours == 1 ? "Every hour" : "Every \(everyHours) hours"
        }
    }

    private static let days = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"]

    /// RFC 5545 recurrence rule sent to the Mac.
    var rrule: String {
        let time = "BYHOUR=\(hour);BYMINUTE=\(minute)"
        switch frequency {
        case .daily: return "FREQ=DAILY;\(time)"
        case .weekdays: return "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;\(time)"
        case .weekly:
            let byDay = customWeekdays.count > 1
                ? customWeekdays.map { Self.days[($0 - 1 + 7) % 7] }.joined(separator: ",")
                : Self.days[(weekday - 1 + 7) % 7]
            return "FREQ=WEEKLY;BYDAY=\(byDay);\(time)"
        case .hourly:
            return "FREQ=HOURLY;INTERVAL=\(max(1, everyHours));BYMINUTE=\(minute)"
        }
    }

    /// Reads back RFC 5545 rules supported by this app, preserving multi-day `BYDAY` lists cleanly.
    init?(rrule: String) {
        let stripped = rrule.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: #"^(?i)RRULE:"#, with: "", options: .regularExpression)
        let parts = Dictionary(stripped.split(separator: ";").compactMap { part -> (String, String)? in
            let kv = part.split(separator: "=", maxSplits: 1)
            return kv.count == 2 ? (String(kv[0]).uppercased(), String(kv[1]).uppercased()) : nil
        }, uniquingKeysWith: { $1 })
        hour = parts["BYHOUR"].flatMap(Int.init) ?? 9
        minute = parts["BYMINUTE"].flatMap(Int.init) ?? 0
        switch parts["FREQ"] {
        case "DAILY":
            frequency = .daily
        case "HOURLY":
            frequency = .hourly
            everyHours = max(1, parts["INTERVAL"].flatMap(Int.init) ?? 1)
        case "WEEKLY":
            let rawDays = (parts["BYDAY"] ?? "").split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
            guard !rawDays.isEmpty else { return nil }
            let indices = rawDays.compactMap { Self.days.firstIndex(of: $0).map { $0 + 1 } }
            guard indices.count == rawDays.count else { return nil }
            if Set(rawDays) == ["MO", "TU", "WE", "TH", "FR"], rawDays.count == 5 {
                frequency = .weekdays
            } else if indices.count == 1, let only = indices.first {
                frequency = .weekly
                weekday = only
            } else {
                frequency = .weekly
                weekday = indices[0]
                var seen = Set<Int>()
                customWeekdays = indices.filter { seen.insert($0).inserted }
            }
        default:
            return nil
        }
    }

    init(frequency: Frequency = .daily, hour: Int = 7, minute: Int = 0, weekday: Int = 2, customWeekdays: [Int] = [], everyHours: Int = 3) {
        self.frequency = frequency
        self.hour = hour
        self.minute = minute
        self.weekday = weekday
        self.customWeekdays = customWeekdays
        self.everyHours = everyHours
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        frequency = try c.decodeIfPresent(Frequency.self, forKey: .frequency) ?? .daily
        hour = try c.decodeIfPresent(Int.self, forKey: .hour) ?? 7
        minute = try c.decodeIfPresent(Int.self, forKey: .minute) ?? 0
        weekday = try c.decodeIfPresent(Int.self, forKey: .weekday) ?? 2
        customWeekdays = try c.decodeIfPresent([Int].self, forKey: .customWeekdays) ?? []
        everyHours = try c.decodeIfPresent(Int.self, forKey: .everyHours) ?? 3
    }
}
