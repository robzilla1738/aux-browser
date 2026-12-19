import Foundation
import Testing
@testable import Aux

/// Projects on this device: kept with the chats they hold, and told to the agent in each of their chats.
struct LocalProjectTests {
    @Test func projectsAndTheirChatsSurviveASaveAndAnOlderFile() throws {
        var state = LocalState.initial
        let project = LocalProject(name: "Trip", instructions: "Budgets in euros.")
        state.projects = [project]
        state.chats = [LocalChat(id: "c1", title: "Dinner", updatedAt: .now, messages: [], projectID: project.id)]
        let restored = try JSONDecoder().decode(LocalState.self, from: JSONEncoder().encode(state))
        #expect(restored.projects == [project])
        #expect(restored.chats.first?.projectID == project.id)

        // A file from before projects reads as none, with its chats outside any.
        var json = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(state)) as? [String: Any])
        json["projects"] = nil
        var chats = try #require(json["chats"] as? [[String: Any]])
        chats[0]["projectID"] = nil
        json["chats"] = chats
        let older = try JSONDecoder().decode(LocalState.self, from: JSONSerialization.data(withJSONObject: json))
        #expect(older.projects.isEmpty)
        #expect(older.chats.first?.projectID == nil)
    }

    @Test func thePromptNamesTheProjectAndCarriesItsInstructions() {
        #expect(LocalProject(name: "Trip").prompt == "This chat is part of the project “Trip” on this device.")
        let prompt = LocalProject(name: "Trip", instructions: "  Budgets in euros.\n").prompt
        #expect(prompt.contains("<project-instructions>\nBudgets in euros.\n</project-instructions>"))
    }
}
