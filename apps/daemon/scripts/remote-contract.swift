// Read the actual daemon payloads from remote-contract.mjs through AuxRemote's public decoders.
import Foundation
import AuxRemote

func check(_ condition: Bool, _ name: String) {
    guard condition else {
        print("FAILED", name)
        exit(1)
    }
    print("PASS", name)
}

let wire = try JSONDecoder().decode([String: JSONValue].self, from: FileHandle.standardInput.readDataToEndOfFile())
guard let latest = wire["page"], let earlier = wire["earlier"] else { fatalError("Missing history pages") }
let page = try RemoteHistoryPage(json: latest)
let rows = page.messageRows ?? []
check(rows.count == 8 && page.turns.count == 8, "eight rows, eight turns")
check(rows.map(\.turnID) == page.turns.map(\.id), "durable turn and row scope")
check(page.activeRows(in: rows).map(\.turnID) == ["turn-9999"], "one active row out of 10,000")
var window = RemoteHistoryWindow()
window.refresh(page)
window.applyMessageRows(rows)
check(window.turns.map { $0.summary.first?.id } == rows.map(\.id), "durable message IDs with tied timestamps")
let previous = try RemoteHistoryPage(json: earlier)
guard let cursor = page.olderCursor else { fatalError("Missing earlier page cursor") }
check(window.prepend(previous, requested: cursor), "previous page")

func job(_ name: String) -> RemoteUpdateJob {
    guard let status = wire[name], let job = RemoteUpdatesStatus(json: status).jobs?.first else {
        fatalError("Missing job in \(name)")
    }
    return job
}
guard let response = wire["start"], let start = RemoteUpdateJob(json: response) else { fatalError("Missing start receipt") }
let progress = job("progress")
let unknown = job("unknown")
let done = job("done")
check(start.active && start.id == done.id && start.startedAt != nil, "same identity on acceptance and completion")
check(progress.active && progress.targets == ["one", "two"] && progress.results.map(\.id) == ["one"], "progress")
check(unknown.status == .unknown && unknown.results.first?.ok == true, "restart while running")
check(done.status == .failed && done.results.map(\.ok) == [true, false] && done.results.last?.error == "mixed"
      && done.updatedAt != nil, "restart after mixed outcomes")
