import AuxAI
import AuxCore
import Foundation
import UIKit

/// Launch arguments for screenshots and UI checks in the simulator, e.g.
/// `-AuxDemo tabs -AuxScreen agent`. Debug builds only.
@MainActor
enum DemoLaunch {
    static func apply(to model: AppModel) {
        #if DEBUG
        let defaults = UserDefaults.standard
        #if targetEnvironment(simulator)
        if let orientation = defaults.string(forKey: "AuxOrientation"),
           let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first {
            let mask: UIInterfaceOrientationMask = orientation == "landscape" ? .landscapeRight : .portrait
            scene.requestGeometryUpdate(.iOS(interfaceOrientations: mask))
        }
        #endif
        if defaults.bool(forKey: "AuxSkipOnboarding") { model.hasCompletedOnboarding = true }
        if defaults.bool(forKey: "AuxShowOnboarding") { model.hasCompletedOnboarding = false }
        // simctl can only put text on the simulator's pasteboard, never empty it.
        if defaults.bool(forKey: "AuxClearPasteboard") { UIPasteboard.general.items = [] }
        // Live agent runs in the simulator: SIMCTL_CHILD_AUX_DEMO_KEY plus AUX_DEMO_PROVIDER, optional AUX_DEMO_MODEL.
        let env = ProcessInfo.processInfo.environment
        if let key = env["AUX_DEMO_KEY"], let provider = env["AUX_DEMO_PROVIDER"].flatMap(AIProviderKind.init(rawValue:)) {
            model.ai.keys.setKey(key, for: provider)
            model.settings.model = AIModelChoice(provider: provider, modelID: env["AUX_DEMO_MODEL"] ?? AIService.defaultModel(for: provider))
            model.settings.preferMac = false
            model.settings.browseOnMac = false
        }
        if let confirm = env["AUX_DEMO_CONFIRM"].flatMap(AgentConfirm.init(rawValue:)) {
            model.settings.agentConfirm = confirm
        }
        if defaults.string(forKey: "AuxDemo") == "tabs", model.tabs.isEmpty {
            model.hasCompletedOnboarding = true
            for url in ["https://www.apple.com/iphone/", "https://github.com/vercel/geist-font", "https://news.ycombinator.com"] {
                model.open(URL(string: url)!, present: false)
            }
        }
        if let layout = defaults.string(forKey: "AuxTabLayout").flatMap(TabLayout.init(rawValue:)) {
            model.settings.tabLayout = layout
        }
        if defaults.bool(forKey: "AuxDemoBookmarks"), model.bookmarks.isEmpty {
            for (url, title) in [("https://www.apple.com/iphone/", "iPhone - Apple"), ("https://news.ycombinator.com", "Hacker News"), ("https://github.com/vercel/geist-font", "Geist Font")] {
                model.toggleBookmark(url: URL(string: url)!, title: title)
            }
        }
        if defaults.string(forKey: "AuxOrientation") == "landscape" {
            Task {
                try? await Task.sleep(for: .seconds(1))
                let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene
                scene?.requestGeometryUpdate(.iOS(interfaceOrientations: .landscapeRight))
            }
        }
        if let text = defaults.string(forKey: "AuxPairLink"), let url = URL(string: text) {
            model.handle(url)
        }
        // `-AuxRemoteDemo ready` (or signed-out, allow, connecting, connected, email, code, offline, off) fakes the Mac; `-AuxRemoteChat s1` opens one of its chats.
        if let mode = defaults.string(forKey: "AuxRemoteDemo") {
            model.remote.loadDemo(mode)
        }
        // `-AuxTheme Tide` gives the current Space one of the Aura themes.
        if let preset = defaults.string(forKey: "AuxTheme").flatMap(ThemePreset.named) {
            model.setActiveTheme(preset.theme)
        }
        // `-AuxSpaceMode light` (or dark, auto) for checking both appearances.
        if let mode = defaults.string(forKey: "AuxSpaceMode").flatMap(SpaceTheme.Mode.init(rawValue:)) {
            var theme = model.theme(for: model.activeSpace)
            theme.mode = mode
            model.setActiveTheme(theme)
        }
        if defaults.bool(forKey: "AuxOutboxDemo") {
            do {
                try model.remote.loadOutboxDemo()
                model.settings.chatsOn = .mac
            }
            catch { model.showToast("exclamationmark.triangle", error.localizedDescription) }
        }
        // `-AuxPins "routines,project:p1:Aux iOS"` sets what's pinned to the dock.
        if let pins = defaults.string(forKey: "AuxPins") {
            model.settings.dockPins = pins.split(separator: ",").compactMap { item -> DockPin? in
                let parts = item.split(separator: ":", maxSplits: 2).map(String.init)
                if parts.count == 3, parts[0] == "project" { return .project(id: parts[1], name: parts[2], host: nil) }
                return Tool(rawValue: String(item)).map { .tool($0) }
            }
        }
        switch defaults.string(forKey: "AuxScreen") {
        case "search": model.beginSearch(text: defaults.string(forKey: "AuxQuery") ?? "")
        case "ask": model.beginSearch(ask: true)
        case "listen": model.beginSearch(listen: true)
        case "agent":
            if defaults.string(forKey: "AuxAgentTarget") == "mac" { model.agent.newChat(target: .mac) }
            // `-AuxAttachDemo picked` attaches a sample picture and a long-named text file to the Mac chat's composer;
            // `sent` sends them too.
            if let mode = defaults.string(forKey: "AuxAttachDemo") {
                let folder = FileManager.default.temporaryDirectory.appending(path: "attach-demo")
                try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                let picture = folder.appending(path: "IMG_0042.png")
                let notes = folder.appending(path: "Quarterly planning review, meeting notes and follow-ups (final draft).txt")
                try? UIGraphicsImageRenderer(size: CGSize(width: 240, height: 180)).pngData { context in
                    UIColor.systemTeal.setFill()
                    context.fill(CGRect(x: 0, y: 0, width: 240, height: 180))
                    UIColor.systemYellow.setFill()
                    context.cgContext.fillEllipse(in: CGRect(x: 150, y: 30, width: 60, height: 60))
                }.write(to: picture)
                try? Data(String(repeating: "Notes from the review.\n", count: 400).utf8).write(to: notes)
                model.agent.attachments.add(files: [picture, notes])
                if mode == "sent" {
                    Task {
                        while model.agent.attachments.preparing > 0 { try? await Task.sleep(for: .milliseconds(50)) }
                        model.agent.send("What changed between these two?")
                    }
                }
            }
            if let mode = defaults.string(forKey: "AuxAgentDemo") { model.agent.demoChat(mode: mode) }
            if let id = defaults.string(forKey: "AuxRemoteChat"), let session = model.remote.session(id) {
                Task {
                    await model.agent.openRemote(session)
                    if model.remote.isDemo, defaults.bool(forKey: "AuxPreviewFollowup") {
                        let agent = model.agent
                        agent.messages = (1...12).flatMap { number in
                            [DisplayMessage(role: .user, text: "Review item \(number)"),
                             DisplayMessage(role: .assistant, text: "Item \(number) looks good.")]
                        }
                        agent.messages.append(DisplayMessage(role: .user, text: "Check the last screen"))
                        agent.messages.append(DisplayMessage(role: .assistant, text: "Checking the last screen now.", isStreaming: true))
                        agent.isRunning = true
                        agent.pendingSend = UUID()
                    }
                }
            }
            model.showChat(chatID: nil, prompt: defaults.string(forKey: "AuxQuery"))
        case "settings": model.sheet = .settings
        case "mac", "code": model.go(to: .code)
        case "home": model.go(to: .browse)
        case "more": model.go(to: .more)
        case "chats":
            model.settings.chatsOn = .phone
            model.go(to: .code)
        case "mac-tabs": model.sheet = .macTabs
        case "playbooks": model.sheet = .playbooks
        case "swarm": model.sheet = .swarm(swarmID: defaults.string(forKey: "AuxQuery"))
        case "project": model.go(to: .project(id: defaults.string(forKey: "AuxQuery") ?? "p1"))
        case "space": model.sheet = .spaceEditor(spaceID: model.activeSpace.id)
        case "new-space": model.sheet = .newSpace
        case "bookmarks": model.sheet = .library(history: false)
        case "history": model.sheet = .library(history: true)
        case "widgets": model.sheet = .widgets
        case "routines": model.sheet = .routines(focus: nil)
        case "extensions": model.sheet = .extensions
        case "mac-link": model.sheet = .macLink
        case "pairing": model.sheet = .pairing
        case "site": model.sheet = .siteSettings(host: defaults.string(forKey: "AuxQuery") ?? "github.com")
        case "browse":
            let query = defaults.string(forKey: "AuxQuery") ?? "best espresso grinder under $300"
            model.browseForMe(query)
            if let mode = defaults.string(forKey: "AuxBrowseDemo"), let id = model.presentedTabID {
                let run = model.browseRun(for: id, query: query)
                run.sources = [
                    ("Wirecutter", "https://www.nytimes.com/wirecutter/"),
                    ("Serious Eats", "https://www.seriouseats.com/"),
                    ("Coffee Geek", "https://coffeegeek.com/"),
                    ("Seattle Coffee Gear", "https://www.seattlecoffeegear.com/"),
                    ("Baratza", "https://www.baratza.com/"),
                    ("Breville", "https://www.breville.com/"),
                ].enumerated().map { index, site in
                    BrowseRun.Source(id: index + 1, title: site.0, url: URL(string: site.1)!, state: index < 3 || mode == "done" ? .read : .reading)
                }
                run.phase = mode == "done" ? .done : .reading
                if mode == "done" {
                    run.citations = run.sources.map { source in
                        Citation(id: source.id, title: source.title, url: source.url)
                    }
                    run.answer = """
                    **Pick the Baratza Encore ESP** for a straightforward espresso setup under $300. It offers the most useful balance of adjustment, repairability, and price. [1][5]

                    ## The shortlist
                    - **Encore ESP:** best all-around choice for espresso and filter coffee. [5]
                    - **Breville Smart Grinder Pro:** useful if you prefer timed doses and a digital display. [4][6]

                    ## Before you buy
                    Check local pricing and the seller's return policy. Good beans and a consistent dose matter as much as the grinder. [2][3]
                    """
                }
            }
        case "tab", "drive", "reader":
            let index = defaults.integer(forKey: "AuxTabIndex")
            guard model.tabs.indices.contains(index) else { break }
            let id = model.tabs[index].id
            model.show(id)
            if defaults.string(forKey: "AuxScreen") == "reader" {
                Task {
                    try? await Task.sleep(for: .seconds(5))
                    model.sheet = .reader(tabID: id)
                }
            }
            if defaults.string(forKey: "AuxScreen") == "drive" {
                model.agent.demoDrive(id, mode: defaults.string(forKey: "AuxDrive") ?? "running")
                // `-AuxDrivePoint "Search"` shows the agent's highlight on the first control whose line has that text.
                if let wanted = defaults.string(forKey: "AuxDrivePoint"), let tab = model.tab(id) {
                    let session = model.session(for: tab)
                    Task {
                        try? await Task.sleep(for: .seconds(5))
                        let driver = PageDriver(session: session)
                        guard let state = try? await driver.snapshot(),
                              let line = state.split(separator: "\n").first(where: { $0.hasPrefix("[") && $0.localizedCaseInsensitiveContains(wanted) }),
                              let ref = line.firstMatch(of: /^\[(\d+)\]/).flatMap({ Int($0.output.1) })
                        else { return }
                        _ = try? await driver.run("point", ["ref": ref])
                    }
                }
            }
            let scroll = defaults.integer(forKey: "AuxScrollY")
            if scroll > 0 {
                Task {
                    try? await Task.sleep(for: .seconds(5))
                    _ = try? await model.sessions[id]?.webView?.evaluateJavaScript("window.scrollTo(0, \(scroll))")
                }
            }
        default: break
        }
        // `-AuxCode changes` opens one of the sample Mac's code screens; `CodeRoute.sample` lists them.
        if let name = defaults.string(forKey: "AuxCode"), let route = CodeRoute.sample(name) { model.sheet = .code(route) }
        #endif
    }
}
