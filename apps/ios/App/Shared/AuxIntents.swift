import AppIntents
import AuxCore
import Foundation

/// `aux://` links for each screen Aux can open. Siri, Shortcuts, controls and the share sheet
/// all reach the app through these.
enum AuxDeepLink {
    static func make(_ action: String, _ items: [String: String?] = [:]) -> URL {
        var components = URLComponents()
        components.scheme = "aux"
        components.host = action
        let query = items.compactMap { key, value in value.map { URLQueryItem(name: key, value: $0) } }.sorted { $0.name < $1.name }
        if !query.isEmpty { components.queryItems = query }
        return components.url!
    }
}

/// Hands an intent's screen to the app. The system may run a control's intent outside the app,
/// so when no app is listening the link waits in the app group until Aux comes up.
@MainActor
enum AuxIntentRouter {
    static var handler: ((URL) -> Void)?

    static func go(_ url: URL) {
        if let handler { handler(url) } else { SharedInbox.appendRoute(url) }
    }
}

struct TalkToAuxIntent: AppIntent {
    static let title: LocalizedStringResource = "Talk to Aux"
    static let description = IntentDescription("Opens Aux listening, so you can say a search or something for Aux to do.")
    static let supportedModes: IntentModes = .foreground

    @MainActor
    func perform() async throws -> some IntentResult {
        AuxIntentRouter.go(AuxDeepLink.make("listen"))
        return .result()
    }
}

struct NewChatIntent: AppIntent {
    static let title: LocalizedStringResource = "New Chat"
    static let description = IntentDescription("Opens a new chat with your Aux agent.")
    static let supportedModes: IntentModes = .foreground

    @MainActor
    func perform() async throws -> some IntentResult {
        AuxIntentRouter.go(AuxDeepLink.make("chat"))
        return .result()
    }
}

struct NewTabIntent: AppIntent {
    static let title: LocalizedStringResource = "New Tab"
    static let description = IntentDescription("Opens a new tab in Aux, ready to search or type an address.")
    static let supportedModes: IntentModes = .foreground

    @MainActor
    func perform() async throws -> some IntentResult {
        AuxIntentRouter.go(AuxDeepLink.make("new-tab"))
        return .result()
    }
}

struct AskAuxIntent: AppIntent {
    static let title: LocalizedStringResource = "Ask Aux"
    static let description = IntentDescription("Starts a chat with your Aux agent. Add a link to ask about that page.")
    static let supportedModes: IntentModes = .foreground

    @Parameter(title: "Question", requestValueDialog: "What do you want to ask?")
    var question: String

    @Parameter(title: "About Link")
    var link: URL?

    static var parameterSummary: some ParameterSummary {
        Summary("Ask Aux \(\.$question)") { \.$link }
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        AuxIntentRouter.go(AuxDeepLink.make("ask", ["q": question, "url": link?.absoluteString]))
        return .result()
    }
}

struct BrowseForMeIntent: AppIntent {
    static let title: LocalizedStringResource = "Browse for Me"
    static let description = IntentDescription("Aux researches the web for an answer, or does a task on a site for you, like adding something to your cart.")
    static let supportedModes: IntentModes = .foreground

    @Parameter(title: "Request", requestValueDialog: "What should Aux do?")
    var request: String

    static var parameterSummary: some ParameterSummary {
        Summary("Have Aux \(\.$request)")
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        AuxIntentRouter.go(AuxDeepLink.make("browse", ["q": request]))
        return .result()
    }
}

struct SearchInAuxIntent: AppIntent {
    static let title: LocalizedStringResource = "Search in Aux"
    static let description = IntentDescription("Searches the web in a new Aux tab.")
    static let supportedModes: IntentModes = .foreground

    @Parameter(title: "Search", requestValueDialog: "What do you want to search for?")
    var query: String

    static var parameterSummary: some ParameterSummary {
        Summary("Search Aux for \(\.$query)")
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        AuxIntentRouter.go(AuxDeepLink.make("search", ["q": query, "go": "1"]))
        return .result()
    }
}

struct OpenInAuxIntent: AppIntent {
    static let title: LocalizedStringResource = "Open in Aux"
    static let description = IntentDescription("Opens a link in a new Aux tab.")
    static let supportedModes: IntentModes = .foreground

    @Parameter(title: "Link")
    var link: URL

    static var parameterSummary: some ParameterSummary {
        Summary("Open \(\.$link) in Aux")
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        AuxIntentRouter.go(AuxDeepLink.make("open", ["url": link.absoluteString]))
        return .result()
    }
}

struct SummarizeWithAuxIntent: AppIntent {
    static let title: LocalizedStringResource = "Summarize with Aux"
    static let description = IntentDescription("Opens a chat where Aux reads the page and sums it up.")
    static let supportedModes: IntentModes = .foreground

    @Parameter(title: "Link")
    var link: URL

    static var parameterSummary: some ParameterSummary {
        Summary("Summarize \(\.$link) with Aux")
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        AuxIntentRouter.go(AuxDeepLink.make("summarize", ["url": link.absoluteString]))
        return .result()
    }
}
