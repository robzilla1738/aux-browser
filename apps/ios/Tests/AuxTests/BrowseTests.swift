import AuxCore
import Foundation
import Testing
@testable import Aux

@MainActor
@Test func completedResearchRestoresWithoutSearchingAgain() throws {
    let source = BrowseRun.Source(id: 1, title: "Example", url: URL(string: "https://example.com")!, text: "Evidence", state: .read)
    let checkpoint = BrowseCheckpoint(sources: [source], answer: "An answer [1].", citations: [], isComplete: true)
    var state = LocalState.initial
    state.browseResults["tab"] = checkpoint
    let saved = try JSONEncoder().encode(state)
    let restored = try JSONDecoder().decode(LocalState.self, from: saved)
    let restoredCheckpoint = try #require(restored.browseResults["tab"])
    let run = BrowseRun(query: "A question", checkpoint: restoredCheckpoint)
    #expect(run.phase == .done)
    #expect(!run.isWorking)
    #expect(run.answer == checkpoint.answer)
    #expect(run.readCount == 1)
    #expect(run.sources.first?.text == "Evidence")
}

@MainActor
@Test func interruptedResearchRestoresAsPausedWithItsPartialAnswer() {
    let checkpoint = BrowseCheckpoint(sources: [], answer: "Partly written", citations: [], macName: "Mac", isComplete: false)
    let run = BrowseRun(query: "Question", checkpoint: checkpoint)
    #expect(run.phase == .paused)
    #expect(!run.isWorking)
    #expect(run.answer == "Partly written")
    #expect(run.macName == "Mac")
}

@MainActor
@Test func failedResearchRetainsItsFailureOnRelaunch() {
    let checkpoint = BrowseCheckpoint(sources: [], answer: "", citations: [], isComplete: false, failure: "Connection lost")
    #expect(BrowseRun(query: "Question", checkpoint: checkpoint).phase == .failed("Connection lost"))
}

@Test func researchTablesBecomeReadableStackedEntries() {
    let table = """
    A short answer.

    | Option | Price | Best for |
    | :--- | ---: | :---: |
    | Alpha | $20 | Travel |
    | Beta | $30 | Home |

    Final note.
    """
    let formatted = Markdown.narrowTables(table)
    #expect(formatted.contains("### Alpha\n- **Price:** $20\n- **Best for:** Travel"))
    #expect(formatted.contains("### Beta\n- **Price:** $30"))
    #expect(!formatted.contains("|"))
    #expect(formatted.hasSuffix("Final note."))
}

@Test func researchTableFormattingPreservesCodeAndOrdinaryText() {
    let code = "```\n| a | b |\n| --- | --- |\n| 1 | 2 |\n```"
    #expect(Markdown.narrowTables(code) == code)
    #expect(Markdown.narrowTables("Choose a | b, then continue.") == "Choose a | b, then continue.")
    let table = "| Name | Example |\n| --- | --- |\n| Shell | `a | b` |"
    #expect(Markdown.narrowTables(table).contains("- **Example:** `a | b`"))
}
