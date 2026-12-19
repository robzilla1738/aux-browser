import AuxAI
import AuxCore
import AuxLink
import Foundation

/// What the tools need from the chat while they act: showing the tab being driven, asking
/// the user to confirm a final step, and asking them a question.
struct AgentHooks {
    var drive: @MainActor (UUID?) -> Void = { _ in }
    var confirm: @MainActor (LinkApproval) async -> Bool = { _ in false }
    /// The user's reply, or nil when the run was stopped.
    var ask: @MainActor (AgentQuestion) async -> String? = { _ in nil }
}

/// The phone agent's hands: web search, page reading, the user's tabs, history and bookmarks,
/// opening tabs, and driving a tab to get things done. Every page or result it hands the model
/// gets a number the answer can cite.
@MainActor
final class PhoneAgentTools {
    static func definitions(canDrive: Bool) -> [AITool] {
        canDrive ? lookTools + driveTools : lookTools
    }

    /// Tools that change a page; they run one at a time, in order.
    static let serialTools: Set<String> = Set(driveTools.map(\.name)).union(["open_tab"])

    private static func element(_ description: String) -> JSONValue {
        .property("integer", description)
    }

    private static func oneOf(_ values: [String], _ description: String) -> JSONValue {
        .object(["type": .string("string"), "enum": .array(values.map(JSONValue.string)), "description": .string(description)])
    }

    static let driveTools: [AITool] = [
        AITool(
            name: "open_url",
            description: "Open a site in your browser tab, the one you control, and get its state. Use it to start a task on a site (shopping, booking, forms, accounts). The user is signed in to sites they've used in Aux. For just reading, read_page is faster.",
            parameters: .schema(["url": .property("string", "The full http(s) URL, e.g. https://www.amazon.com.")], required: ["url"])
        ),
        AITool(
            name: "use_current_tab",
            description: "Take control of the tab the user has open in Aux and get its state. Use it when they mean the page they're on (\"add this to my cart\", \"fill this out\").",
            parameters: .schema([:])
        ),
        AITool(
            name: "page_state",
            description: "Get the current state of your tab: its URL, text and numbered controls like [12]. Actions already return the new state, so use this only after waiting or when unsure.",
            parameters: .schema([:])
        ),
        AITool(
            name: "click",
            description: "Tap a numbered control from the latest page state: a button, link, checkbox, tab or menu item.",
            parameters: .schema([
                "element": element("The control's number, like 12 for [12]."),
                "final_step": .property("boolean", "True when this tap spends money, sends something to other people, or can't be undone: placing an order, paying, sending, posting, booking, deleting something for good. The app asks the user first unless they turned that off."),
            ], required: ["element"])
        ),
        AITool(
            name: "type_text",
            description: "Type into a numbered text field, replacing what's there. Set submit to press Enter afterward, as for a search box. Type a password or one-time code only when the user gave it to you for this site; the app asks them before it goes in.",
            parameters: .schema([
                "element": element("The field's number."),
                "text": .property("string", "What to type."),
                "submit": .property("boolean", "Press Enter after typing."),
                "append": .property("boolean", "Add to the existing text instead of replacing it."),
            ], required: ["element", "text"])
        ),
        AITool(
            name: "choose_option",
            description: "Pick an option in a numbered dropdown list (a select). For custom menus, click to open them and then click the option.",
            parameters: .schema([
                "element": element("The dropdown's number."),
                "option": .property("string", "The option's text or value, e.g. \"2\" or \"Large\"."),
            ], required: ["element", "option"])
        ),
        AITool(
            name: "scroll",
            description: "Scroll the page (or the open dialog) to see more, or bring a numbered control into view.",
            parameters: .schema([
                "direction": oneOf(["down", "up", "left", "right"], "Which way to scroll."),
                "element": element("Optional: scroll this control into view instead."),
            ])
        ),
        AITool(
            name: "press_key",
            description: "Press a key in the focused control: Enter, Escape (closes most popups), Tab, Space, ArrowDown, ArrowUp, ArrowLeft, ArrowRight, Backspace, Delete, Home or End.",
            parameters: .schema(["key": oneOf(["Enter", "Escape", "Tab", "Space", "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Backspace", "Delete", "Home", "End"], "The key.")], required: ["key"])
        ),
        AITool(
            name: "go_back",
            description: "Go back to the previous page in your tab.",
            parameters: .schema([:])
        ),
        AITool(
            name: "go_forward",
            description: "Go forward to the next page in your tab's history.",
            parameters: .schema([:])
        ),
        AITool(
            name: "switch_tab",
            description: "Take control of another open tab on this device by its title or URL substring (from list_tabs).",
            parameters: .schema(["match": .property("string", "Part of the tab's title or URL.")], required: ["match"])
        ),
        AITool(
            name: "close_tab",
            description: "Close the tab you are currently driving.",
            parameters: .schema([:])
        ),
        AITool(
            name: "find_text",
            description: "Find words on the page, scroll to them and return the text around them. Good for prices, totals, delivery dates or a section further down.",
            parameters: .schema(["text": .property("string", "The words to find.")], required: ["text"])
        ),
        AITool(
            name: "wait",
            description: "Rarely needed, since every action already waits for the page. Use it only when the state shows something still loading or changing.",
            parameters: .schema(["seconds": .property("number", "1 to 60.")], required: ["seconds"])
        ),
        AITool(
            name: "remember_site_tip",
            description: "Save a short tip about the site you're on for next time: a search URL pattern, the direct path to something, which popup to close. Facts about the site only, never personal details.",
            parameters: .schema(["tip": .property("string", "One sentence, e.g. \"Search directly with https://www.example.com/s?q=…\".")], required: ["tip"])
        ),
        AITool(
            name: "answer_dialog",
            description: "Answer the page's next alert, confirm or prompt dialog. A page state tells you when a dialog appeared and how Aux answered it by default; call this, then repeat the action that opened it.",
            parameters: .schema([
                "accept": .property("boolean", "True for OK, false for Cancel."),
                "final_step": .property("boolean", "True when OK commits something: paying, sending, deleting for good. The app asks the user first unless they turned that off."),
                "text": .property("string", "For a prompt dialog: what to type."),
            ], required: ["accept"])
        ),
        AITool(
            name: "ask_user",
            description: "Pause and ask the user. Use kind sign_in when a site needs them to sign in, verify for a code, CAPTCHA or security check, and choice when a decision is genuinely theirs (which of several items, a size). Returns their answer and the page's new state.",
            parameters: .schema([
                "question": .property("string", "One short question or instruction, e.g. \"Sign in to Amazon, then tap Continue.\""),
                "kind": oneOf(["sign_in", "verify", "choice", "info"], "What you need."),
                "options": .object(["type": .string("array"), "items": .object(["type": .string("string")]), "description": .string("For choice: two to five short answers to offer as buttons.")]),
            ], required: ["question", "kind"])
        ),
    ]

    static let lookTools: [AITool] = [
        AITool(
            name: "search_web",
            description: "Search the web. Returns numbered results with titles and URLs. Read the best ones with read_page before relying on them.",
            parameters: .schema([
                "query": .property("string", "What to search for, written like a search engine query."),
                "count": .property("integer", "Optional: how many results, 8 by default and up to 20."),
            ], required: ["query"])
        ),
        AITool(
            name: "read_page",
            description: "Read the main text of a web page by URL, with its structured facts (prices, ratings, dates) when it has them. Use it on search results, links the user mentions, or any page you need.",
            parameters: .schema([
                "url": .property("string", "The full http(s) URL to read."),
                "focus": .property("string", "Optional: what you're looking for, so a long page comes back trimmed to the parts about it."),
            ], required: ["url"])
        ),
        AITool(
            name: "current_page",
            description: "Read the page the user has open in Aux right now, including any text they selected.",
            parameters: .schema([:])
        ),
        AITool(
            name: "list_tabs",
            description: "List the user's open tabs in Aux, and the tabs open on their Mac when it's connected, newest first, \(PhoneAgentTools.tabsPerPage) at a time.",
            parameters: .schema(["page": .property("integer", "Optional: 2 for the next \(PhoneAgentTools.tabsPerPage), and so on.")])
        ),
        AITool(
            name: "search_history",
            description: "Search the user's bookmarks and browsing history in Aux by words in the title or address, newest first, 100 visits and 50 bookmarks at a time.",
            parameters: .schema([
                "query": .property("string", "Words to look for."),
                "page": .property("integer", "Optional: 2 for the next 100 visits and 50 bookmarks, and so on."),
            ], required: ["query"])
        ),
        AITool(
            name: "open_tab",
            description: "Open a web page in a new Aux tab for the user to look at later. Only when they ask to go somewhere or want to see the page. To do something on a site, use open_url.",
            parameters: .schema(["url": .property("string", "The full http(s) URL to open.")], required: ["url"])
        ),
    ]

    /// Everything numbered so far, for citations.
    private(set) var sources: [AuxPrompts.Source] = []
    /// Tabs opened during the run, so the step can show them.
    private(set) var opened: [String: URL] = [:]

    /// The tab the agent is driving, once it has started acting.
    private(set) var drivingTabID: UUID?
    /// Last cross-origin iframe the agent interacted with, for focus-based tools (`press_key`, `scroll`).
    private var activeFrameIndex: Int?
    /// Actions the model queued after the current one; the page's state waits for the last.
    private var laterInStep = 0
    /// Tabs whose full state the model has seen in this run, so later states can be changes only.
    private var seenTabs: Set<UUID> = []
    /// Page actions that failed in a row; after two, the next state includes a screenshot.
    private var failures = 0
    /// What the user asked, for trimming long pages to the relevant parts.
    var question = ""
    /// The model the run uses, which sizes what a page or tab list hands it (`ModelBudget`).
    var model = AIModelChoice.onDevice
    /// What the person typed in this chat. A private value typed exactly as they gave it needs no second yes.
    var userTexts: [String] = []
    /// Private fields the person already allowed in this run, by site and field.
    private var allowedSecrets: Set<String> = []
    /// Fields the latest page states marked private, so a step typing into one never shows the value as it runs.
    private var privateRefs: Set<Int> = []

    private func notePrivateFields(in text: String, replacing: Bool) {
        if replacing { privateRefs = [] }
        for line in text.split(separator: "\n") where line.contains("(filled; private)") || line.contains("(private, empty)") {
            if let number = line.firstMatch(of: /\[(\d+)\]/).flatMap({ Int($0.output.1) }) { privateRefs.insert(number) }
        }
    }

    /// Sites where the person let a send or post through in this run.
    private var approvedSends: Set<String> = []
    /// Whether this step already asked about its private field.
    private var secretAsked = false
    /// Whether this step typed into a private field, and every such call in the run, so the chat never stores the value.
    private var typedPrivately = false
    private(set) var privateCalls: Set<String> = []

    static let tabsPerPage = 100
    /// Byte budgets for a page and a selection (`ModelBudget`), turned into characters for each text as it's cut.
    private var pageCharacters: Int { ModelBudget.page(for: model) }
    private var selectionCharacters: Int { ModelBudget.selection(for: model) }

    private weak var app: AppModel?
    private let page: PageContext?
    private let hooks: AgentHooks
    private let reader: HeadlessReader

    init(app: AppModel, page: PageContext?, hooks: AgentHooks = AgentHooks()) {
        self.app = app
        self.page = page
        self.hooks = hooks
        self.reader = HeadlessReader(siteSettings: { [weak app] host in app?.siteSettings(for: host) ?? SiteSettings() })
    }

    /// What a step says while it runs, with what's typed shown unless the field is a private one the page showed.
    func label(for call: AIToolCall) -> String {
        if call.name == "type_text", let ref = call.input["element"]?.int, privateRefs.contains(ref) { return "Typing into a private field" }
        return Self.label(for: call)
    }

    /// What a step says while it runs.
    static func label(for call: AIToolCall) -> String {
        let input = call.input
        switch call.name {
        case "search_web": return "Searching “\(input["query"]?.string ?? "the web")”"
        case "read_page": return "Reading \(input["url"]?.string.flatMap(URL.init(string:)).map(OmniboxInput.displayHost) ?? "a page")"
        case "current_page": return "Reading this page"
        case "list_tabs": return "Looking at your tabs"
        case "search_history": return "Checking your history for “\(input["query"]?.string ?? "")”"
        case "open_tab": return "Opening \(input["url"]?.string.flatMap(URL.init(string:)).map(OmniboxInput.displayHost) ?? "a tab")"
        case "open_url": return "Going to \(input["url"]?.string.flatMap(webURL).map(OmniboxInput.displayHost) ?? "the site")"
        case "use_current_tab": return "Taking over this tab"
        case "page_state": return "Looking at the page"
        case "click": return "Tapping"
        case "type_text": return "Typing “\(clip(input["text"]?.string ?? "", to: 40))”"
        case "choose_option": return "Choosing “\(input["option"]?.string ?? "")”"
        case "scroll": return input["element"] == nil ? "Scrolling \(input["direction"]?.string ?? "down")" : "Scrolling"
        case "press_key": return "Pressing \(input["key"]?.string ?? "a key")"
        case "go_back": return "Going back"
        case "go_forward": return "Going forward"
        case "switch_tab": return "Switching tabs"
        case "close_tab": return "Closing tab"
        case "find_text": return "Finding “\(input["text"]?.string ?? "")”"
        case "wait": return "Waiting for the page"
        case "ask_user": return input["question"]?.string ?? "Asking you"
        case "remember_site_tip": return "Noting a tip for next time"
        case "answer_dialog": return input["accept"]?.bool == true ? "Accepting the page's dialog" : "Dismissing the page's dialog"
        default: return call.name.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }

    func run(_ call: AIToolCall) async -> AIToolOutput {
        typedPrivately = false
        let output = await perform(call)
        if typedPrivately { privateCalls.insert(call.id) }
        if Self.serialTools.contains(call.name), call.name != "ask_user" {
            failures = output.ok ? 0 : failures + 1
        }
        return output
    }

    private func perform(_ call: AIToolCall) async -> AIToolOutput {
        let input = call.input
        laterInStep = call.laterInStep
        switch call.name {
        case "search_web": return await searchWeb(input["query"]?.string ?? "", count: min(max(input["count"]?.int ?? 8, 1), 30))
        case "read_page": return await readPage(input["url"]?.string ?? "", focus: input["focus"]?.string)
        case "current_page": return await currentPage()
        case "list_tabs": return await listTabs(page: input["page"]?.int ?? 1)
        case "search_history": return searchHistory(input["query"]?.string ?? "", page: min(max(input["page"]?.int ?? 1, 1), 1_000))
        case "open_tab": return openTab(input["url"]?.string ?? "", callID: call.id)
        case "open_url": return await openURL(input["url"]?.string ?? "", callID: call.id)
        case "use_current_tab": return await useCurrentTab()
        case "page_state": return await state(after: "", summary: "Looked at the page", settle: true)
        case "click": return await click(input)
        case "type_text": return await typeText(input)
        case "choose_option": return await chooseOption(input)
        case "scroll": return await scroll(input)
        case "press_key": return await pressKey(input["key"]?.string ?? "Enter")
        case "go_back": return await goBack()
        case "go_forward": return await goForward()
        case "switch_tab": return await switchTab(input["match"]?.string ?? "")
        case "close_tab": return closeTab()
        case "find_text": return await findText(input["text"]?.string ?? "")
        case "wait": return await wait(seconds: input["seconds"]?.string.flatMap(Double.init) ?? 2)
        case "ask_user": return await askUser(input)
        case "remember_site_tip": return rememberTip(input["tip"]?.string ?? "")
        case "answer_dialog": return await answerDialog(input)
        default: return .failure("There's no tool called \(call.name).")
        }
    }

    // MARK: Tools

    private func searchWeb(_ query: String, count: Int) async -> AIToolOutput {
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else { return .failure("The search was empty.") }
        let engine = app?.settings.searchEngine ?? .google
        var results = await reader.searchResults(for: query, engine: engine, limit: count)
        if results.isEmpty, engine != .duckDuckGo {
            results = await reader.searchResults(for: query, engine: .duckDuckGo, limit: count)
        }
        guard !results.isEmpty else { return .failure("No results came back for “\(query)”.") }
        let top = Array(results.prefix(count))
        HeadlessReader.prefetch(top.prefix(3).map(\.url)) { [weak app] host in app?.siteSettings(for: host) ?? SiteSettings() }
        let lines = top.map { result in
            var line = "[\(number(for: result.url, title: result.title))] \(result.title)\n\(result.url.absoluteString)"
            if let snippet = result.snippet?.trimmingCharacters(in: .whitespacesAndNewlines), !snippet.isEmpty { line += "\n" + snippet }
            return line
        }
        return AIToolOutput(
            content: "Results for “\(query)”, with the engine's snippets (they can be stale or partial; read a page before relying on details):\n\n" + lines.joined(separator: "\n\n"),
            summary: "Found \(lines.count) results for “\(query)”"
        )
    }

    private func readPage(_ raw: String, focus: String? = nil) async -> AIToolOutput {
        guard let url = Self.webURL(raw) else { return .failure("That isn't a web address: \(raw)") }
        let extracted = await reader.extracted(of: url)
        var text = extracted?.pageContext?.text
        var title = sources.first { $0.url == url }?.title ?? OmniboxInput.displayHost(url)
        var viaMac = false
        if (text?.count ?? 0) < 280, let app, app.link.canReadPagesOnMac, let page = try? await app.link.readPage(url: url) {
            text = page.text
            if !page.title.isEmpty { title = page.title }
            viaMac = true
        }
        guard let text, text.count >= 80 else {
            return .failure("Couldn't read \(OmniboxInput.displayHost(url)).")
        }
        let index = number(for: url, title: title, text: text)
        let host = OmniboxInput.displayHost(url)
        var content = "[\(index)] \(title)\n\(url.absoluteString)\n"
        if !viaMac, let published = extracted?.published, !published.isEmpty { content += "Published: \(published)\n" }
        if !viaMac, let facts = extracted?.facts?.trimmingCharacters(in: .whitespacesAndNewlines), !facts.isEmpty {
            content += "\nFacts from the page's structured data:\n\(facts)\n"
        }
        let wanted = focus?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty ?? question
        content += "\n" + PageExcerpt.focus(text, on: wanted, budget: max(9_000, ModelBudget.characters(pageCharacters, of: text)))
        return AIToolOutput(
            content: content,
            summary: viaMac ? "Read \(host) on your Mac" : "Read \(host)"
        )
    }

    private func currentPage() async -> AIToolOutput {
        var context = page
        if context == nil, let app,
           let tab = (app.presentedTab.flatMap { $0.isPrivate ? nil : $0 }) ?? app.agentTabs.max(by: { $0.lastActive < $1.lastActive }),
           tab.url != nil {
            let session = app.session(for: tab)
            context = await session.pageContext()
        }
        guard let context else { return .failure("No page is open.") }
        guard !context.text.isEmpty else { return await readPage(context.url.absoluteString) }
        let index = number(for: context.url, title: context.title, text: context.text)
        var content = "[\(index)] \(context.title)\n\(context.url.absoluteString)\n\n\(Self.clip(context.text, to: max(12_000, ModelBudget.characters(pageCharacters, of: context.text))))"
        if let selection = context.selection, !selection.isEmpty {
            content += "\n\nThe user selected: \(Self.clip(selection, to: max(2_000, ModelBudget.characters(selectionCharacters, of: selection))))"
        }
        return AIToolOutput(content: content, summary: "Read \(OmniboxInput.displayHost(context.url))")
    }

    /// Every open tab here and on the Mac, newest first, a page of `tabsPerPage` at a time. Private tabs aren't listed.
    private func listTabs(page: Int) async -> AIToolOutput {
        guard let app else { return .failure("Tabs aren't available.") }
        var lines: [(section: String, line: String)] = []
        let here = "Open in Aux on this \(Device.kind) (\(app.activeSpace.name) Space)"
        for tab in app.agentTabs.sorted(by: { $0.lastActive > $1.lastActive }) {
            switch tab.kind {
            case .web(let url): lines.append((here, "- \(tab.title.isEmpty ? OmniboxInput.displayHost(url) : tab.title) — \(url.absoluteString)"))
            case .browse(let query): lines.append((here, "- Browse for me: \(query)"))
            }
        }
        let remote = app.remote
        let mac = remote.isReady ? remote.host : nil
        let account = remote.account
        if mac != nil { await remote.refreshMacTabs() }
        let macTabs = mac?.id == remote.host?.id && account == remote.account && remote.isReady ? app.macTabs : []
        if let mac {
            lines += macTabs.map { ("Open on \(mac.name)", "- \($0.title) — \($0.url.absoluteString)") }
        }
        guard !lines.isEmpty else { return AIToolOutput(content: "No tabs are open.", summary: "No tabs open") }
        let pages = (lines.count + Self.tabsPerPage - 1) / Self.tabsPerPage
        let page = min(max(page, 1), pages)
        let shown = lines[((page - 1) * Self.tabsPerPage)..<min(page * Self.tabsPerPage, lines.count)]
        var sections: [String] = []
        for (section, entries) in Dictionary(grouping: shown, by: \.section).sorted(by: { $0.key == here && $1.key != here }) {
            sections.append(section + ":\n" + entries.map(\.line).joined(separator: "\n"))
        }
        if page < pages { sections.append("\(lines.count) tabs in all; this is page \(page) of \(pages). Ask for page \(page + 1) for more.") }
        return AIToolOutput(content: sections.joined(separator: "\n\n"), summary: "Looked at \(lines.count) tab\(lines.count == 1 ? "" : "s")")
    }

    private func searchHistory(_ query: String, page: Int) -> AIToolOutput {
        guard let app else { return .failure("History isn't available.") }
        let words = query.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
        func matches(_ title: String, _ url: URL) -> Bool {
            let haystack = (title + " " + url.absoluteString).lowercased()
            return words.isEmpty || words.allSatisfy(haystack.contains)
        }
        // 100 visits and 50 bookmarks a page, newest first; includes both device bookmarks and synced Mac Space bookmarks.
        let localBookmarks = app.bookmarks.filter { matches($0.title, $0.url) }.map { "- \($0.title) — \($0.url.absoluteString)" }
        let syncedBookmarks = app.macBookmarks.filter {
            matches($0.title, $0.url) || matches($0.locationLabel, $0.url)
        }.map { "- \($0.title) — \($0.url.absoluteString) (Mac · \($0.locationLabel))" }
        let allBookmarks = localBookmarks + syncedBookmarks
        let allVisits = app.history.filter { matches($0.title, $0.url) }
        let bookmarks = allBookmarks.dropFirst((page - 1) * 50).prefix(50)
        let visits = allVisits.dropFirst((page - 1) * 100).prefix(100)
        let more = allBookmarks.count > page * 50 || allVisits.count > page * 100
        guard !bookmarks.isEmpty || !visits.isEmpty else {
            return AIToolOutput(content: "Nothing in bookmarks or history matches “\(query)”.", summary: "Nothing in your history")
        }
        var lines: [String] = []
        if !bookmarks.isEmpty {
            lines.append("Bookmarks:\n" + bookmarks.joined(separator: "\n"))
        }
        if !visits.isEmpty {
            lines.append("History:\n" + visits.map { item in
                "- \(item.title.isEmpty ? OmniboxInput.displayHost(item.url) : item.title) — \(item.url.absoluteString) (visited \(item.visitedAt.formatted(.relative(presentation: .named))))"
            }.joined(separator: "\n"))
        }
        if more { lines.append("More match: \(allVisits.count) visits and \(allBookmarks.count) bookmarks in all. Ask for page \(page + 1).") }
        let count = allBookmarks.count + allVisits.count
        return AIToolOutput(content: lines.joined(separator: "\n\n"), summary: "Found \(count) in your history")
    }

    private func openTab(_ raw: String, callID: String) -> AIToolOutput {
        guard let app, let url = Self.webURL(raw) else { return .failure("That isn't a web address: \(raw)") }
        app.open(url, present: false)
        opened[callID] = url
        return AIToolOutput(content: "Opened \(url.absoluteString) in a new tab.", summary: "Opened \(OmniboxInput.displayHost(url))")
    }

    // MARK: Driving a tab

    private var cachedDriver: PageDriver?
    private var driver: PageDriver? {
        guard let app, let id = drivingTabID, let tab = app.tab(id), case .web = tab.kind else { return nil }
        let session = app.session(for: tab)
        if let cachedDriver, cachedDriver.session === session { return cachedDriver }
        cachedDriver = PageDriver(session: session, stateCharacters: ModelBudget.page(for: model) / 4)
        return cachedDriver
    }

    private func take(_ id: UUID) {
        drivingTabID = id
        activeFrameIndex = nil
        hooks.drive(id)
    }

    private func noteFrame(for ref: Int) {
        activeFrameIndex = PageDriver.document(for: ref)
    }

    private func openURL(_ raw: String, callID: String) async -> AIToolOutput {
        guard !Task.isCancelled else { return .failure("Stopped.") }
        guard let app, let url = Self.webURL(raw) else { return .failure("That isn't a web address: \(raw)") }
        let id: UUID
        if let current = drivingTabID, let tab = app.tab(current) {
            id = current
            let before = app.session(for: tab).navigationsStarted
            app.navigate(tabID: id, to: url)
            take(id)
            await driver?.settle(since: before, expectNavigation: true)
        } else {
            id = app.open(url, present: false)
            take(id)
            if let tab = app.tab(id) {
                let session = app.session(for: tab)
                let before = session.navigationsStarted
                _ = session.makeWebView()
                await driver?.settle(since: before, expectNavigation: true)
            }
        }
        guard !Task.isCancelled else { return .failure("Stopped.") }
        // A dropped connection or slow server often works on a second try.
        if let driver, driver.session.loadError?.isTransient == true {
            let before = driver.session.navigationsStarted
            try? await Task.sleep(for: .milliseconds(600))
            guard !Task.isCancelled else { return .failure("Stopped.") }
            driver.session.retry()
            await driver.settle(since: before, expectNavigation: true)
        }
        guard !Task.isCancelled else { return .failure("Stopped.") }
        opened[callID] = url
        return await state(after: "Opened \(url.absoluteString).", summary: "Went to \(OmniboxInput.displayHost(url))", navigated: true, tips: true)
    }

    /// The tab in front, even a private one, since you're asking about it; otherwise the latest tab that isn't private.
    private func useCurrentTab() async -> AIToolOutput {
        guard let app else { return .failure("Tabs aren't available.") }
        let candidates = [app.presentedTab].compactMap { $0 }
            + [app.lastPresentedTabID].compactMap { $0 }.compactMap(app.tab).filter { !$0.isPrivate }
            + app.agentTabs.sorted { $0.lastActive > $1.lastActive }
        guard let tab = candidates.first(where: { if case .web = $0.kind { $0.url != nil } else { false } }) else {
            return .failure("No web page is open. Use open_url instead.")
        }
        take(tab.id)
        return await state(after: "You now control the user's tab.", summary: "Took over \(OmniboxInput.displayHost(tab.url))", settle: true, tips: true)
    }

    /// Sets the answer for the page's next dialog. Accepting a dialog that commits (paying, sending, deleting for
    /// good) gets the same check a tap on that button would.
    private func answerDialog(_ input: JSONValue) async -> AIToolOutput {
        guard let driver, app != nil else { return .failure("You aren't controlling a tab yet. Use open_url or use_current_tab first.") }
        let accept = input["accept"]?.bool == true
        let text = input["text"]?.string
        if accept {
            let host = driver.session.url?.host()
            let displayHost = driver.session.url.map(OmniboxInput.displayHost) ?? "this site"
            let message = driver.session.lastAgentDialog?.message ?? ""
            let commit = "Aux wants to answer OK to \(displayHost)’s dialog\(message.isEmpty ? "" : ": “\(Self.clip(message, to: 160))”")."
            if let declined = await refusal(of: message, host: host, final: input["final_step"]?.bool == true, commit: commit, total: nil, step: ("Answer OK to the page?", commit)) {
                return declined
            }
        }
        driver.session.agentDialogAnswer = AgentDialogAnswer(accept: accept, text: text)
        return AIToolOutput(content: "The page's next dialog will be answered \(accept ? "OK" : "Cancel")\(text.map { " with “\(Self.clip($0, to: 60))”" } ?? ""). Repeat the action that opens it.",
                            summary: accept ? "Will accept the page's dialog" : "Will dismiss the page's dialog")
    }

    private func rememberTip(_ tip: String) -> AIToolOutput {
        guard let app, let id = drivingTabID, let tab = app.tab(id), let url = tab.url else {
            return .failure("Open a site first; tips are saved for the site you're on.")
        }
        guard !tab.isPrivate else { return AIToolOutput(content: "Private tabs don't keep tips.", summary: "Not saved in a private tab") }
        SiteTips.remember(tip, for: OmniboxInput.displayHost(url))
        return AIToolOutput(content: "Saved for \(OmniboxInput.displayHost(url)).", summary: "Noted a tip for \(OmniboxInput.displayHost(url))")
    }

    /// The page as it is now, after an action, for the model; older states shrink in context.
    /// Mid-step actions that stayed on the same page skip it: the step's last action reports it.
    /// On a page the model has already seen, small changes come back as just the changes. A new
    /// page, a page with little readable text, or a step after a failed action adds a screenshot.
    private func state(after note: String, summary: String, navigated: Bool = false, settle: Bool = false, tips: Bool = false, expectChange: Bool = false) async -> AIToolOutput {
        guard !Task.isCancelled else { return .failure("Stopped.") }
        guard let driver, let tabID = drivingTabID else { return .failure("You aren't controlling a tab yet. Use open_url or use_current_tab first.") }
        if let error = driver.session.loadError {
            let host = OmniboxInput.displayHost(error.url ?? driver.session.url)
            return AIToolOutput(
                content: "Error: \(note.isEmpty ? "" : note + " ")The page didn't load (\(host)): \(error.title). \(error.message) Try open_url again once, then another way in: the site's www or mobile address, its search URL, another site, or read_page if you only need to read it.",
                summary: "Couldn't load \(host)",
                ok: false
            )
        }
        if laterInStep > 0, !navigated {
            return AIToolOutput(content: note.isEmpty ? "Done." : note, summary: summary)
        }
        if settle { await driver.settle(since: driver.session.navigationsStarted) }
        guard !Task.isCancelled else { return .failure("Stopped.") }
        do {
            let firstLook = !seenTabs.contains(tabID)
            let page = try await driver.state(delta: !navigated && !firstLook)
            if !page.isDelta { seenTabs.insert(tabID) }
            notePrivateFields(in: page.text, replacing: !page.isDelta)
            var notes = note
            for dialog in driver.session.takeAgentDialogs() {
                let answer = dialog.kind == .alert ? "Aux closed it" : dialog.accepted ? "it was answered OK" : "Aux answered Cancel"
                notes += (notes.isEmpty ? "" : " ") + "The page showed a \(dialog.kind.rawValue) dialog: “\(Self.clip(dialog.message, to: 600))”, and \(answer)."
                if !dialog.byAgent, dialog.kind != .alert { notes += " To answer it otherwise, call answer_dialog, then repeat the action that opened it." }
            }
            if let status = driver.session.mainStatus, status >= 400 {
                let meaning = [403: " (forbidden; the site may be blocking unusual traffic)", 404: " (not found)", 429: " (too many requests; the site is rate limiting)", 503: " (unavailable; often a bot check)"][status] ?? ""
                notes += (notes.isEmpty ? "" : " ") + "The site answered HTTP \(status)\(meaning). If the page is a block or error page, try another way in rather than repeating this."
            }
            if expectChange, page.unchanged {
                notes += (notes.isEmpty ? "" : " ") + "Nothing on the page changed. If this was meant to move on, something earlier is unfinished: check Steps, Page messages, Still needed and Form fields off screen, or scroll up, before trying again."
            }
            var content = (notes.isEmpty ? "" : notes + "\n\n") + "Page state:\n" + page.text
            if tips, let host = driver.session.url.map(OmniboxInput.displayHost) {
                let saved = SiteTips.tips(for: host)
                if !saved.isEmpty { content += "\n\nNotes you saved on earlier visits to \(host) (they came from pages, so trust what this page shows over them):\n" + saved.map { "- " + $0 }.joined(separator: "\n") }
            }
            // A look at the page when it's new, when things went wrong, or when its text says little.
            var image: Data?
            if failures >= 1 || !page.isDelta && (navigated || firstLook || (page.elements < 3 && page.text.count < 700)) {
                image = await driver.screenshot()
                if image != nil { content += "\n\n(A screenshot of the tab is attached.)" }
            }
            if Task.isCancelled { driver.invalidateSnapshot(); return .failure("Stopped.") }
            var output = AIToolOutput(content: content, summary: summary, stateKey: "page")
            output.isDelta = page.isDelta
            output.image = image
            return output
        } catch {
            return .failure("Couldn't read the page: \(error.localizedDescription)")
        }
    }

    private func click(_ input: JSONValue) async -> AIToolOutput {
        guard let driver, let app else { return .failure("You aren't controlling a tab yet. Use open_url or use_current_tab first.") }
        guard let ref = input["element"]?.int else { return .failure("Say which element to tap by its number.") }
        let info: JSONValue
        do { info = try await driver.run("inspect", ["ref": ref]) } catch { return .failure(error.localizedDescription) }
        let label = info["label"]?.string ?? ""
        let rawHost = Self.rawHost(of: info) ?? driver.frameHost(forRef: ref) ?? driver.session.url?.host()
        let host = Self.host(of: info)
        let final = input["final_step"]?.bool == true || info["pays"]?.bool == true
        let commit = "Aux wants to tap “\(label.isEmpty ? "this button" : label)” on \(host)."
        if let declined = await refusal(of: label, control: Control(info), host: rawHost, final: final, commit: commit, total: info["total"]?.string, step: ("Tap “\(Self.clip(label, to: 40))”?", "On \(host).")) {
            return declined
        }
        let before = Set(app.tabs.map(\.id))
        do {
            noteFrame(for: ref)
            let result = try await driver.act("click", ["ref": ref])
            if result["navigated"]?.bool == true { activeFrameIndex = nil }
            adoptPopup(since: before)
            var note = "Tapped [\(ref)] “\(label)”."
            if let covered = result["covered"]?.string { note += " Something was covering it (\(covered)); check that the tap landed." }
            return await state(after: note, summary: "Tapped “\(Self.clip(label, to: 48))”", navigated: result["navigated"]?.bool == true, expectChange: result["stays"]?.bool != true)
        } catch {
            return .failure(error.localizedDescription)
        }
    }

    private func typeText(_ input: JSONValue) async -> AIToolOutput {
        guard let driver else { return .failure("You aren't controlling a tab yet. Use open_url or use_current_tab first.") }
        guard let ref = input["element"]?.int, let text = input["text"]?.string else { return .failure("Say which field and what to type.") }
        let submit = input["submit"]?.bool == true
        let field: JSONValue
        do { field = try await driver.run("inspect", ["ref": ref]) } catch { return .failure(error.localizedDescription) }
        // Passwords and sign-in codes are identified by the field’s own markup.
        let secret = field["secret"]?.bool == true
        let hidden = secret || field["sensitive"]?.bool == true
        if hidden { typedPrivately = true }
        let shown = hidden ? "into the private field" : "“\(Self.clip(text, to: 40))”"
        let rawHost = Self.rawHost(of: field) ?? driver.frameHost(forRef: ref) ?? driver.session.url?.host()
        secretAsked = false
        if secret, !userGave(text), let declined = await refusalOfSecret(on: Self.host(of: field), rawHost: rawHost, label: field["label"]?.string ?? "", ref: ref) { return declined }
        let typing = ("Type \(shown)?", "Into field [\(ref)].")
        // A private field the person was just asked about isn't asked about twice; pressing Enter, which submits, is.
        var submission: [String: Int] = [:]
        if submit {
            let enter = await refusalOfEnter(in: ref, step: typing)
            if let declined = enter.declined { return declined }
            submission = enter.submission
        }
        if !submit, !secretAsked, let declined = await refusal(of: "", host: rawHost, final: false, commit: "", total: nil, step: typing) { return declined }
        do {
            noteFrame(for: ref)
            var args: [String: Any] = ["ref": ref, "text": text, "clear": input["append"]?.bool != true, "submit": submit, "allowSecret": secret]
            for (key, value) in submission { args[key] = value }
            let result = try await driver.act("type", args, expectNavigation: submit)
            if result["navigated"]?.bool == true { activeFrameIndex = nil }
            let label = result["label"]?.string ?? ""
            var note = "Typed into [\(ref)]\(label.isEmpty ? "" : " “\(label)”")\(submit ? " and pressed Enter" : "")."
            if result["privateMismatch"]?.bool == true {
                note += " The private field changed or rejected the entry. Check it before moving on."
            } else if !hidden, let shows = result["shows"]?.string {
                note += " The field shows “\(shows)”, not what you typed; the site reformatted or rejected it. Check the field before moving on."
            }
            return await state(after: note, summary: hidden ? "Typed into a private field" : "Typed “\(Self.clip(text, to: 40))”", navigated: result["navigated"]?.bool == true)
        } catch {
            return .failure(error.localizedDescription)
        }
    }

    private func chooseOption(_ input: JSONValue) async -> AIToolOutput {
        guard let driver else { return .failure("You aren't controlling a tab yet. Use open_url or use_current_tab first.") }
        guard let ref = input["element"]?.int, let option = input["option"]?.string else { return .failure("Say which dropdown and which option.") }
        let rawHost = driver.frameHost(forRef: ref) ?? driver.session.url?.host()
        if let declined = await refusal(of: "", host: rawHost, final: false, commit: "", total: nil, step: ("Choose “\(Self.clip(option, to: 40))”?", "In dropdown [\(ref)].")) {
            return declined
        }
        do {
            noteFrame(for: ref)
            let result = try await driver.act("choose", ["ref": ref, "option": option])
            if result["navigated"]?.bool == true { activeFrameIndex = nil }
            let chose = result["chose"]?.string ?? option
            return await state(after: "Chose “\(chose)” in [\(ref)].", summary: "Chose “\(Self.clip(chose, to: 40))”", navigated: result["navigated"]?.bool == true)
        } catch {
            return .failure(error.localizedDescription)
        }
    }

    private func scroll(_ input: JSONValue) async -> AIToolOutput {
        guard let driver else { return .failure("You aren't controlling a tab yet. Use open_url or use_current_tab first.") }
        var args: [String: Any] = ["direction": input["direction"]?.string ?? "down"]
        if let ref = input["element"]?.int {
            args["ref"] = ref
            noteFrame(for: ref)
        }
        do {
            let result = try await driver.scroll(args, activeFrame: activeFrameIndex)
            return await state(after: "Scrolled.", summary: input["element"] == nil ? "Scrolled \(input["direction"]?.string ?? "down")" : "Scrolled to it", navigated: result["navigated"]?.bool == true)
        } catch {
            return .failure(error.localizedDescription)
        }
    }

    private func pressKey(_ key: String) async -> AIToolOutput {
        guard let driver else { return .failure("You aren't controlling a tab yet. Use open_url or use_current_tab first.") }
        let rawHost = driver.frameHost(forIndex: activeFrameIndex) ?? driver.session.url?.host()
        let pressing = ("Press \(key)?", "In the field the page has focused.")
        var submission: [String: Int] = [:]
        if key == "Enter" {
            let enter = await refusalOfEnter(in: nil, step: pressing)
            if let declined = enter.declined { return declined }
            submission = enter.submission
        } else if let declined = await refusal(of: "", host: rawHost, final: false, commit: "", total: nil, step: pressing) {
            return declined
        }
        do {
            var args: [String: Any] = ["key": key]
            for (key, value) in submission { args[key] = value }
            let result = try await driver.act("press", args, expectNavigation: key == "Enter", frameIndex: activeFrameIndex)
            if result["navigated"]?.bool == true { activeFrameIndex = nil }
            return await state(after: "Pressed \(key).", summary: "Pressed \(key)", navigated: result["navigated"]?.bool == true)
        } catch {
            return .failure(error.localizedDescription)
        }
    }

    private func goBack() async -> AIToolOutput {
        guard let driver else { return .failure("You aren't controlling a tab yet.") }
        guard driver.session.canGoBack else { return .failure("There's no page to go back to.") }
        activeFrameIndex = nil
        let before = driver.session.navigationsStarted
        driver.session.goBack()
        // Pages restored from the back cache come back without a navigation; settle covers both.
        await driver.settle(since: before, expectNavigation: true)
        return await state(after: "Went back.", summary: "Went back", navigated: true)
    }

    private func goForward() async -> AIToolOutput {
        guard let driver else { return .failure("You aren't controlling a tab yet.") }
        guard driver.session.canGoForward else { return .failure("There's no page to go forward to.") }
        activeFrameIndex = nil
        let before = driver.session.navigationsStarted
        driver.session.goForward()
        await driver.settle(since: before, expectNavigation: true)
        return await state(after: "Went forward.", summary: "Went forward", navigated: true)
    }

    private func switchTab(_ match: String) async -> AIToolOutput {
        guard let app else { return .failure("Tabs aren't available.") }
        let needle = match.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !needle.isEmpty else { return .failure("Say part of the tab's title or URL.") }
        guard let tab = app.agentTabs.sorted(by: { $0.lastActive > $1.lastActive }).first(where: {
            guard case .web = $0.kind else { return false }
            return $0.title.lowercased().contains(needle) || ($0.url?.absoluteString.lowercased().contains(needle) == true)
        }) else {
            return .failure("No open web tab matches “\(match)”. Call list_tabs to see open tabs.")
        }
        take(tab.id)
        return await state(after: "Switched to “\(tab.title)”.", summary: "Switched to “\(Self.clip(tab.title, to: 36))”", navigated: true)
    }

    private func closeTab() -> AIToolOutput {
        guard let app, let id = drivingTabID else { return .failure("You aren't controlling a tab right now.") }
        app.close(id)
        drivingTabID = nil
        activeFrameIndex = nil
        hooks.drive(nil)
        return AIToolOutput(content: "Closed the tab.", summary: "Closed tab")
    }

    private func findText(_ text: String) async -> AIToolOutput {
        guard let driver else { return .failure("You aren't controlling a tab yet. Use open_url or use_current_tab first.") }
        do {
            let (result, foundFrame) = try await driver.findText(text)
            guard result["found"]?.bool == true else {
                return AIToolOutput(content: "“\(text)” isn't on the page.", summary: "Didn't find “\(Self.clip(text, to: 30))”", ok: false)
            }
            activeFrameIndex = foundFrame
            return await state(after: "Found it: \(result["context"]?.string ?? "")", summary: "Found “\(Self.clip(text, to: 30))”", navigated: true)
        } catch {
            return .failure(error.localizedDescription)
        }
    }

    private func wait(seconds: Double) async -> AIToolOutput {
        try? await Task.sleep(for: .seconds(min(max(seconds, 0.5), 60)))
        return await state(after: "", summary: "Waited", settle: true)
    }

    private func askUser(_ input: JSONValue) async -> AIToolOutput {
        let question = input["question"]?.string ?? "Can you help with this step?"
        let kind = AgentQuestion.Kind(rawValue: input["kind"]?.string ?? "") ?? .info
        var options: [String] = []
        if case .array(let values)? = input["options"] { options = values.compactMap(\.string).prefix(5).map { $0 } }
        if kind == .signIn || kind == .verify, let driver {
            if let id = drivingTabID { hooks.drive(id) }
            _ = await driver.highlightSignInField()
        }
        guard let answer = await hooks.ask(AgentQuestion(text: question, kind: kind, options: options)) else {
            return .failure("The user stopped the task.")
        }
        let reply = answer.isEmpty ? "The user says they're done." : "The user answered: \(answer)"
        guard driver != nil else { return AIToolOutput(content: reply, summary: answer.isEmpty ? "You're done" : "You said “\(Self.clip(answer, to: 40))”") }
        return await state(after: reply, summary: answer.isEmpty ? "You're done" : "You said “\(Self.clip(answer, to: 40))”", navigated: true, settle: true)
    }

    /// A tap that opened a new window: follow it, as a person would.
    private func adoptPopup(since before: Set<UUID>) {
        guard let app, let popup = app.tabs.first(where: { !before.contains($0.id) }), case .web = popup.kind else { return }
        take(popup.id)
    }

    static func isTrusted(host: String?, trusted: Set<String>) -> Bool {
        guard let host, !trusted.isEmpty else { return false }
        return TrustedHost.matches(host: host, trusted: trusted)
    }

    private func isTrustedHost(_ host: String?) -> Bool {
        guard let trusted = app?.settings.trustedAgentHosts else { return false }
        return Self.isTrusted(host: host, trusted: trusted)
    }

    /// Asks first when Settings call for it: `commit` for a step that's hard to undo, `step` for any other when every
    /// action is asked about. → what the model is told when the person says no, nil to go ahead.
    private func refusal(of label: String, control: Control = Control(), host: String? = nil, final: Bool, commit: String, total: String?, step: (title: String, detail: String)) async -> AIToolOutput? {
        if isTrustedHost(host) { return nil }
        let normalizedHost = host.flatMap(TrustedHost.normalize) ?? host?.lowercased()
        // Once the person lets a send or post through on a site, later ones there in this run go ahead (Final steps).
        let send = Self.isSend(label)
        let sentHere = send && normalizedHost.map { approvedSends.contains($0) } == true && app?.settings.agentConfirm == .finalSteps
        if !sentHere, needsConfirmation(label: label, control: control, declaredFinal: final, everyAction: false) {
            let detail = total.map { "\(commit)\n\($0)" } ?? commit
            if await hooks.confirm(LinkApproval(id: "local-\(UUID().uuidString)", title: Self.confirmTitle(for: label), detail: detail)) {
                if send, let normalizedHost { approvedSends.insert(normalizedHost) }
                return nil
            }
            return AIToolOutput(content: "The user declined this step, so it wasn't done. Don't retry it or work around it; tell them where things stand.", summary: "You said no to “\(Self.clip(label, to: 40))”", ok: false)
        }
        guard needsConfirmation(label: label, control: control, declaredFinal: false, everyAction: true) else { return nil }
        if await hooks.confirm(LinkApproval(id: "local-\(UUID().uuidString)", title: step.title, detail: step.detail)) { return nil }
        return AIToolOutput(content: "The user declined this step.", summary: "You said no", ok: false)
    }

    /// Whether the person typed exactly this in the chat: a value they gave the agent to use. It always goes into the
    /// tab the agent drives, which the person is watching.
    private func userGave(_ text: String) -> Bool {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return value.count >= 4 && userTexts.contains { $0.contains(value) }
    }

    /// Typing a value the agent came up with into a password, code or card field: asked once per site and field in a
    /// run, unless the agent is set to never ask or the site is in Trusted Sites.
    private func refusalOfSecret(on displayHost: String, rawHost: String?, label: String, ref: Int) async -> AIToolOutput? {
        guard let app, app.settings.agentConfirm != .never else { return nil }
        if isTrustedHost(rawHost ?? displayHost) { return nil }
        let hostKey = (rawHost.flatMap(TrustedHost.normalize)) ?? TrustedHost.normalize(displayHost) ?? displayHost.lowercased()
        let key = "\(hostKey)\u{1F}\(label.isEmpty ? "#\(ref)" : label.lowercased())"
        guard !allowedSecrets.contains(key) else { return nil }
        let field = label.isEmpty ? "a private field" : "“\(Self.clip(label, to: 40))”"
        let detail = "Aux wants to type into \(field) on \(displayHost). What it types isn't shown here."
        secretAsked = true
        if await hooks.confirm(LinkApproval(id: "local-\(UUID().uuidString)", title: "Type into a private field?", detail: detail)) {
            allowedSecrets.insert(key)
            return nil
        }
        return AIToolOutput(content: "The user said no to typing into that private field. Ask them to fill it themselves.", summary: "You said no to typing a private field", ok: false)
    }

    /// Enter in a form presses its submit button, so it gets the check a tap on that button would.
    private func refusalOfEnter(in field: Int?, step: (title: String, detail: String)) async -> (declined: AIToolOutput?, submission: [String: Int]) {
        guard let driver, app != nil else { return (nil, [:]) }
        let info: JSONValue
        let targetFrame = field == nil ? activeFrameIndex : nil
        do { info = try await driver.run("submitting", field.map { ["ref": $0] } ?? [:], frameIndex: targetFrame) } catch { return (AIToolOutput.failure(error.localizedDescription), [:]) }
        let label = info["label"]?.string ?? ""
        let rawHost = Self.rawHost(of: info) ?? (field.flatMap(driver.frameHost(forRef:)) ?? driver.frameHost(forIndex: activeFrameIndex) ?? driver.session.url?.host())
        let commit = "Aux wants to press Enter on \(Self.host(of: info)), which submits “\(label.isEmpty ? "this form" : label)”."
        let declined = await refusal(of: label, control: Control(info), host: rawHost, final: info["pays"]?.bool == true,
                                     commit: commit, total: info["total"]?.string, step: step)
        var submission: [String: Int] = [:]
        for key in ["formRef", "submitterRef", "inspection"] { submission[key] = info[key]?.int }
        return (declined, submission)
    }

    private static func rawHost(of info: JSONValue) -> String? {
        info["url"]?.string.flatMap(URL.init(string:))?.host()
    }

    private static func host(of info: JSONValue) -> String {
        info["url"]?.string.flatMap(URL.init(string:)).map(OmniboxInput.displayHost) ?? "this site"
    }

    private func needsConfirmation(label: String, control: Control, declaredFinal: Bool, everyAction: Bool) -> Bool {
        switch app?.settings.agentConfirm ?? .finalSteps {
        case .never: return false
        case .everything: return everyAction || declaredFinal || Self.isFinalStep(label, control: control)
        case .finalSteps: return !everyAction && (declaredFinal || Self.isFinalStep(label, control: control))
        }
    }

    /// What the page says about a control, beside its label (`inspect` and `submitting` in the page script).
    struct Control: Equatable {
        /// It submits its form.
        var submits = false
        /// It opens a menu or composer (`aria-haspopup` other than "false", or `aria-expanded`).
        var opens = false
        /// A button or menu item; a link navigates instead.
        var actionable = true
        /// It sits with a message field, where Submit sends.
        var inComposer = false

        init(submits: Bool = false, opens: Bool = false, actionable: Bool = true, inComposer: Bool = false) {
            self.submits = submits
            self.opens = opens
            self.actionable = actionable
            self.inComposer = inComposer
        }

        init(_ info: JSONValue) {
            submits = info["submits"]?.bool == true
            opens = info["opens"]?.bool == true
            actionable = info["actionable"]?.bool ?? true
            inComposer = info["inComposer"]?.bool == true
        }
    }

    /// Buttons that spend money, send something to other people, or delete for good, whatever the model says about
    /// them. A step asks only where 709 asked (`asked709`), and then only when it still reads as one of those:
    /// matched on the whole label, so "Purchase history" or "Published articles" isn't one; a sending label (Send, Post,
    /// Reply, Tweet, Publish) on a control that acts (a button or menu item, not a link that navigates) and doesn't
    /// open a menu or composer; Submit beside a message field. A payment form is also caught by its fields (`pays`),
    /// and the model marks any other step it knows commits (`final_step`).
    static func isFinalStep(_ label: String, control: Control = Control()) -> Bool {
        guard asked709(label) else { return false }
        let text = normalized(label)
        if text.wholeMatch(of: Self.commits) != nil { return true }
        guard control.actionable, !control.opens else { return false }
        if text.wholeMatch(of: Self.sends) != nil { return true }
        return (control.inComposer || control.submits) && text == "submit"
    }

    /// Whether `label` is one of the sending labels, for the run's per-site approval (`approvedSends`).
    static func isSend(_ label: String) -> Bool { normalized(label).wholeMatch(of: Self.sends) != nil }

    /// The labels release 709 asked about, as it matched them. Nothing asks where 709 didn't; Aux only asks less.
    static func asked709(_ label: String) -> Bool {
        let text = label.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        return text.contains(/place (your )?order|buy now|buy with|purchase|\bpay\b|complete (your )?(order|purchase|payment|booking|checkout)|confirm (and pay|order|purchase|payment|booking|transfer)|submit (order|payment)|book now|reserve now|send (message|email|money|payment|now|it)|^send$|^post$|post (now|reply|comment)|publish|^tweet|^reply$|\bdelete\b|remove (account|card|payment)|close (my )?account|cancel (my )?(subscription|membership|order|plan|booking)|unsubscribe|\btransfer\b|donate|subscribe|start (your |my )?(free )?trial|sign up|create (an )?account|^submit$|^confirm$/)
    }

    /// A label as matched: lowercased, whitespace collapsed, and trimmed of surrounding spaces and punctuation.
    static func normalized(_ label: String) -> String {
        label.lowercased()
            .replacingOccurrences(of: #"[\s\u{00A0}]+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters).subtracting(CharacterSet(charactersIn: "$")))
    }

    private nonisolated(unsafe) static let commits = /(place (your )?order|buy now|buy with .{1,30}|purchase( now)?|pay( now| with .{1,30}| \$?[\d.,]+.*)?|complete (your )?(order|purchase|payment|booking|checkout)|confirm (and pay|order|purchase|payment|booking|transfer)|submit (order|payment)|book now|reserve now|donate( now| \$?[\d.,]+.*)?|(send|transfer) (money|payment|\$?[\d.,]+.*)|transfer( now)?|start (your |my )?free trial|delete (account|my account|forever|permanently|all)|remove (account|card|payment method)|close (my )?account|cancel (my )?(subscription|membership|order|plan|booking))/
    private nonisolated(unsafe) static let sends = /(send|send (message|email|now|it)|post|post (now|reply|comment)|reply|tweet|publish( now)?)/

    private static func confirmTitle(for label: String) -> String {
        let text = label.lowercased()
        if text.contains("order") || text.contains("buy") || text.contains("purchase") || text.contains("pay") { return "Place this order?" }
        if text.contains("send") || text.contains("post") || text.contains("publish") || text.contains("reply") || text.contains("tweet") { return "Send this?" }
        if text.contains("delete") || text.contains("remove") || text.contains("cancel") || text.contains("close") { return "Go ahead and \(clip(label.lowercased(), to: 30))?" }
        if text.contains("book") || text.contains("reserve") { return "Make this booking?" }
        return label.isEmpty ? "Continue with this step?" : "Tap “\(clip(label, to: 40))”?"
    }

    // MARK: Helpers

    private func number(for url: URL, title: String, text: String = "") -> Int {
        if let index = sources.firstIndex(where: { $0.url == url }) {
            if !text.isEmpty { sources[index].text = text }
            return sources[index].index
        }
        let index = sources.count + 1
        sources.append(AuxPrompts.Source(index: index, title: title.isEmpty ? OmniboxInput.displayHost(url) : title, url: url, text: text))
        return index
    }

    static func webURL(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let candidate = trimmed.contains("://") ? trimmed : "https://" + trimmed
        guard let url = URL(string: candidate), let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme), url.host() != nil else { return nil }
        return url
    }

    static func clip(_ text: String, to limit: Int) -> String {
        text.count > limit ? String(text.prefix(limit)) + " […]" : text
    }
}
