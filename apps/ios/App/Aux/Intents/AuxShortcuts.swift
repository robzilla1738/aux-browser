import AppIntents
import AuxCore
import Foundation

/// A Space, for Siri and Shortcuts.
struct SpaceEntity: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Space"
    static let defaultQuery = SpaceQuery()

    let id: String
    let name: String
    let icon: String?

    var displayRepresentation: DisplayRepresentation {
        DisplayRepresentation(title: "\(name)", subtitle: icon.map { "\($0)" })
    }
}

struct SpaceQuery: EntityQuery {
    @Dependency private var model: AppModel

    func entities(for identifiers: [SpaceEntity.ID]) async throws -> [SpaceEntity] {
        await spaces(matching: identifiers)
    }

    func suggestedEntities() async throws -> [SpaceEntity] {
        await spaces()
    }

    @MainActor
    private func spaces(matching identifiers: [String]? = nil) async -> [SpaceEntity] {
        if !model.remote.launchReady { await model.remote.start() }
        let choices = model.menuSpaces
        if let identifiers {
            return identifiers.compactMap { requested in
                guard let id = model.resolvedSpaceID(requested), let space = choices.first(where: { $0.id == id }) else { return nil }
                return SpaceEntity(id: requested, name: space.name, icon: space.icon)
            }
        }
        return choices.map { SpaceEntity(id: $0.id, name: $0.name, icon: $0.icon) }
    }
}

struct OpenSpaceIntent: AppIntent {
    static let title: LocalizedStringResource = "Open Space"
    static let description = IntentDescription("Switches Aux to one of your Spaces.")
    static let supportedModes: IntentModes = .foreground

    @Parameter(title: "Space")
    var space: SpaceEntity

    static var parameterSummary: some ParameterSummary {
        Summary("Open \(\.$space) in Aux")
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        AuxIntentRouter.go(AuxDeepLink.make("space", ["id": space.id]))
        return .result()
    }
}

/// A routine on this device, for Shortcuts automations that run it at an exact time.
struct RoutineEntity: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Routine"
    static let defaultQuery = RoutineQuery()

    let id: UUID
    let name: String
    let kind: String

    var displayRepresentation: DisplayRepresentation {
        DisplayRepresentation(title: "\(name)", subtitle: "\(kind)")
    }
}

struct RoutineQuery: EntityQuery {
    @Dependency private var model: AppModel

    func entities(for identifiers: [RoutineEntity.ID]) async throws -> [RoutineEntity] {
        await routines().filter { identifiers.contains($0.id) }
    }

    func suggestedEntities() async throws -> [RoutineEntity] {
        await routines()
    }

    @MainActor
    private func routines() -> [RoutineEntity] {
        model.routineList.map { RoutineEntity(id: $0.id, name: $0.name, kind: $0.kind.title) }
    }
}

struct RunRoutineIntent: AppIntent {
    static let title: LocalizedStringResource = "Run Routine"
    static let description = IntentDescription("Runs one of your Aux routines now. Briefings and page watches run in the background; tasks open Aux to work on the site.")
    static let supportedModes: IntentModes = [.background, .foreground(.dynamic)]

    @Parameter(title: "Routine")
    var routine: RoutineEntity

    @Dependency private var model: AppModel

    static var parameterSummary: some ParameterSummary {
        Summary("Run \(\.$routine)")
    }

    @MainActor
    func perform() async throws -> some IntentResult & ProvidesDialog {
        guard let saved = model.routine(routine.id) else {
            return .result(dialog: "That routine isn't in Aux anymore.")
        }
        if saved.kind == .task {
            try await continueInForeground(alwaysConfirm: false)
            model.openRoutine(saved.id)
            model.routines.runNow(saved.id)
            return .result(dialog: "Starting \(saved.name).")
        }
        let run = await model.routines.run(saved.id, slot: .now, quietly: true)
        return .result(dialog: "\(run?.headline ?? "\(saved.name) is already running.")")
    }
}

/// What Siri, Spotlight and the Shortcuts app offer without any setup. Each one can also go
/// on the Action Button.
struct AuxShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: TalkToAuxIntent(),
            phrases: ["Talk to \(.applicationName)", "Speak to \(.applicationName)", "Start \(.applicationName) listening"],
            shortTitle: "Talk to Aux",
            systemImageName: "waveform"
        )
        AppShortcut(
            intent: AskAuxIntent(),
            phrases: ["Ask \(.applicationName)", "Ask \(.applicationName) a question", "Ask my \(.applicationName) agent"],
            shortTitle: "Ask Aux",
            systemImageName: "bubble.left.and.text.bubble.right"
        )
        AppShortcut(
            intent: BrowseForMeIntent(),
            phrases: ["Browse with \(.applicationName)", "Have \(.applicationName) do something", "\(.applicationName), do something for me"],
            shortTitle: "Browse for Me",
            systemImageName: "hand.tap"
        )
        AppShortcut(
            intent: SearchInAuxIntent(),
            phrases: ["Search with \(.applicationName)", "Search the web in \(.applicationName)"],
            shortTitle: "Search",
            systemImageName: "magnifyingglass"
        )
        AppShortcut(
            intent: NewTabIntent(),
            phrases: ["New \(.applicationName) tab", "Open a new tab in \(.applicationName)"],
            shortTitle: "New Tab",
            systemImageName: "plus.square.on.square"
        )
        AppShortcut(
            intent: NewChatIntent(),
            phrases: ["New \(.applicationName) chat", "Start a chat in \(.applicationName)"],
            shortTitle: "New Chat",
            systemImageName: "bubble.left.and.text.bubble.right"
        )
        AppShortcut(
            intent: AskMyMacIntent(),
            phrases: ["Ask my Mac in \(.applicationName)", "Have my Mac do something with \(.applicationName)", "\(.applicationName), ask my Mac"],
            shortTitle: "Ask My Mac",
            systemImageName: "laptopcomputer"
        )
        AppShortcut(
            intent: NewChatInIntent(),
            phrases: ["New \(.applicationName) chat in \(\.$project)", "Start an \(.applicationName) chat in \(\.$project)"],
            shortTitle: "New Chat In",
            systemImageName: "folder"
        )
        AppShortcut(
            intent: OpenSpaceIntent(),
            phrases: ["Open \(\.$space) in \(.applicationName)", "Switch to \(\.$space) in \(.applicationName)"],
            shortTitle: "Open Space",
            systemImageName: "square.stack"
        )
        AppShortcut(
            intent: RunRoutineIntent(),
            phrases: ["Run \(\.$routine) in \(.applicationName)", "Run my \(.applicationName) routine"],
            shortTitle: "Run Routine",
            systemImageName: "clock.badge.checkmark"
        )
    }

    static var shortcutTileColor: ShortcutTileColor { .navy }

    /// Refreshes Siri and Shortcuts parameters whenever Spaces or Routines are added, renamed, or removed.
    static func refreshShortcuts() {
        updateAppShortcutParameters()
    }
}
