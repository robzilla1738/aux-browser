import AppIntents
import AuxRemote
import Foundation

/// A connected Mac, for Siri and Shortcuts.
struct MacEntity: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Mac"
    static let defaultQuery = MacQuery()

    let id: String
    let name: String

    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)") }
}

struct MacQuery: EntityQuery {
    @Dependency private var model: AppModel

    func entities(for identifiers: [MacEntity.ID]) async throws -> [MacEntity] {
        try await suggestedEntities().filter { identifiers.contains($0.id) }
    }

    @MainActor
    func suggestedEntities() async throws -> [MacEntity] {
        await model.remote.start()
        return model.remote.hosts.map { MacEntity(id: $0.id, name: $0.name) }
    }

    @MainActor
    func defaultResult() async -> MacEntity? {
        model.remote.host.map { MacEntity(id: $0.id, name: $0.name) }
    }
}

/// One of a Mac's projects, for Siri and Shortcuts. Its id names the Mac too.
struct ProjectEntity: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Project"
    static let defaultQuery = ProjectQuery()

    let id: String
    let name: String
    let macName: String

    init(project: RemoteProject, host: RemoteHost) {
        id = "\(host.id)/\(project.id)"
        name = project.name
        macName = host.name
    }

    var host: String { String(id.prefix { $0 != "/" }) }
    var project: String { String(id.drop { $0 != "/" }.dropFirst()) }

    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)", subtitle: "\(macName)") }
}

struct ProjectQuery: EntityQuery {
    @Dependency private var model: AppModel

    func entities(for identifiers: [ProjectEntity.ID]) async throws -> [ProjectEntity] {
        try await suggestedEntities().filter { identifiers.contains($0.id) }
    }

    /// Every connected Mac's projects, newest Mac answers first; a Mac that can't be reached is left out.
    @MainActor
    func suggestedEntities() async throws -> [ProjectEntity] {
        let remote = model.remote
        await remote.start()
        let macs = remote.hosts.filter { $0.state == .online }
        var found: [ProjectEntity] = []
        for host in macs {
            let projects = host.id == remote.host?.id && !remote.projects.isEmpty
                ? remote.projects
                : (try? await remote.client.projects(host: host.id, retrying: false)) ?? []
            found += projects.filter { !$0.archived }.map { ProjectEntity(project: $0, host: host) }
        }
        return found
    }
}

/// Sends a prompt to a new chat on a Mac, from Siri, Shortcuts or the Action Button, without opening Aux.
struct AskMyMacIntent: AppIntent {
    static let title: LocalizedStringResource = "Ask My Mac"
    static let description = IntentDescription("Starts a new chat in Aux on your computer with what you ask, in a project if you pick one.")
    static let supportedModes: IntentModes = [.background, .foreground(.dynamic)]

    @Parameter(title: "Prompt", inputOptions: .init(multiline: true), requestValueDialog: "What should your Mac do?")
    var prompt: String

    @Parameter(title: "Mac", description: "The computer to ask. Leave empty for the one Aux shows, or the project's.")
    var mac: MacEntity?

    @Parameter(title: "Project")
    var project: ProjectEntity?

    @Parameter(title: "Open the Chat", default: false)
    var opensChat: Bool

    @Dependency private var model: AppModel

    static var parameterSummary: some ParameterSummary {
        Summary("Ask \(\.$mac) \(\.$prompt)") {
            \.$project
            \.$opensChat
        }
    }

    @MainActor
    func perform() async throws -> some IntentResult & ProvidesDialog {
        let text = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { throw $prompt.needsValueError("What should your Mac do?") }
        let remote = model.remote
        await remote.start()
        guard let account = remote.user?.id else {
            return .result(dialog: "Sign in to Aux on this iPhone to ask your Mac.")
        }
        let hostID = project?.host ?? mac?.id ?? remote.host?.id
        guard let host = remote.hosts.first(where: { $0.id == hostID }) else {
            return .result(dialog: "That Mac isn’t connected to Aux.")
        }
        let started = try await model.askMac(text, account: account, host: host, project: project?.project)
        guard let session = started else {
            return .result(dialog: "\(host.name) is offline. Aux will send it when it’s back.")
        }
        if opensChat {
            try await continueInForeground(alwaysConfirm: false)
            model.openMacLink(.chat(host: host.id, id: session.id))
        }
        return .result(dialog: "Sent to \(host.name).")
    }
}

/// Opens Aux to a new chat in one of a Mac's projects.
struct NewChatInIntent: AppIntent {
    static let title: LocalizedStringResource = "New Chat In"
    static let description = IntentDescription("Opens a new chat in one of your computer's projects.")
    static let supportedModes: IntentModes = .foreground

    @Parameter(title: "Project")
    var project: ProjectEntity

    @Dependency private var model: AppModel

    static var parameterSummary: some ParameterSummary {
        Summary("New chat in \(\.$project)")
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        model.newMacChat(project: project.project, host: project.host)
        return .result()
    }
}

@MainActor
extension AppModel {
    /// A new chat on a Mac with this prompt, as the composer would start it there. Nil when the Mac is offline: the
    /// prompt waits in the outbox and goes when the Mac is back, as one typed here would.
    func askMac(_ text: String, account: String, host: RemoteHost, project: String?) async throws -> RemoteSession? {
        var choice = host.id == remote.host?.id ? remote.newChatRequest : RemoteStore.NewChat(access: remote.newChat.access)
        choice.projectID = project
        choice.planMode = false
        choice.worktreeBranch = nil
        guard host.state == .online else {
            try remote.outbox.enqueue(text: text, attachments: [], account: account, host: host, session: nil, newChat: choice)
            return nil
        }
        let requestID = UUID().uuidString
        do {
            let session = try await remote.client.createAndPrompt(host: host.id, requestID: requestID, text: text, projectID: project,
                                                                  model: choice.model, permissionMode: choice.access)
            remote.upsert(session, host: host.id)
            return session
        } catch let error as RemoteError where error.mayHaveRun {
            // The answer was lost, not necessarily the chat: if the Mac has it, it started.
            if let session = try? await remote.client.session(RemoteControl.sessionID(for: requestID), host: host.id) { return session }
            throw error
        }
    }

    /// Opens a new Mac chat in a project, on the Mac it belongs to.
    func newMacChat(project: String, host: String) {
        if host != remote.selectedHostID, remote.hosts.contains(where: { $0.id == host }) { remote.selectedHostID = host }
        remote.newChat.projectID = project
        agent.newChat(target: .mac)
        showChat()
    }
}
