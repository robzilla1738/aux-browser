import AuxRemote
import Foundation
import UIKit

/// Canned Mac data for the sample Mac on the sign-in screen, screenshots and UI checks (`-AuxRemoteDemo ready`).
enum RemoteDemo {
    static let projects: [RemoteProject] = [
        RemoteProject(id: "p1", name: "Field Notes", workspacePath: "/Users/demo/Code/field-notes", lastActiveAt: .now - 600),
        RemoteProject(id: "p2", name: "Notes Desktop", workspacePath: "/Users/demo/Code/notes-desktop", lastActiveAt: .now - 7_200),
        RemoteProject(id: "p3", name: "Notes Cloud", workspacePath: "/Users/demo/Code/notes-cloud", lastActiveAt: .now - 86_400),
        RemoteProject(id: "p4", name: "Website", workspacePath: "/Users/demo/Code/notes-site", lastActiveAt: .now - 3 * 86_400),
    ]

    static let models: [RemoteModel] = [
        RemoteModel(id: "claude-opus-4-5", name: "Claude Opus 4.5", provider: "claude-code", reasoning: true, thinkingLevels: ["low", "medium", "high", "max"]),
        RemoteModel(id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "claude-code", reasoning: true, thinkingLevels: ["low", "medium", "high"]),
        RemoteModel(id: "gpt-5.2-codex", name: "GPT-5.2 Codex", provider: "openai-codex", reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh"], supportsFastMode: true),
        RemoteModel(id: "pi-coding", name: "Pi", provider: "pi-cli", reasoning: true, thinkingLevels: ["low", "medium", "high"]),
        RemoteModel(id: "droid", name: "Droid", provider: "droid-cli"),
        RemoteModel(id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "anthropic", reasoning: true, thinkingLevels: ["off", "low", "medium", "high"]),
        RemoteModel(id: "gpt-5.4", name: "GPT-5.4", provider: "openai", reasoning: true, thinkingLevels: ["low", "medium", "high"], supportsFastMode: true, availableServiceTiers: ["auto", "default", "priority", "flex"]),
        RemoteModel(id: "gpt-5.2", name: "GPT-5.2", provider: "openai", reasoning: true, thinkingLevels: ["low", "medium", "high"]),
    ]

    static let spaces: [RemoteMacSpace] = [
        RemoteMacSpace(
            id: "00000000-0000-4000-8000-000000000002",
            label: "Work",
            tabs: [
                RemoteMacTab(id: "1", url: URL(string: "https://github.com/example/field-notes/pulls")!, title: "Pull requests · sample-user/field-notes", active: true),
                RemoteMacTab(id: "2", url: URL(string: "https://developer.apple.com/documentation/usernotifications")!,
                             title: "User Notifications | Apple Developer Documentation", folderID: "ios"),
                RemoteMacTab(id: "3", url: URL(string: "https://console.example.org/")!, title: "Sample dashboard"),
            ],
            folders: [
                .init(id: "docs", title: "Documentation"), .init(id: "ios", title: "iOS", parentID: "docs"),
            ],
            profileID: "Profile 1",
            spaceID: "00000000-0000-4000-8000-000000000002",
            icon: "glyph:work",
            colorHex: "#1f62ff",
            order: 0
        ),
        RemoteMacSpace(
            id: "00000000-0000-4000-8000-000000000001",
            label: "Personal",
            tabs: [
                RemoteMacTab(id: "4", url: URL(string: "https://www.youtube.com/")!, title: "YouTube", active: true),
                RemoteMacTab(id: "5", url: URL(string: "https://news.ycombinator.com/")!, title: "Hacker News"),
            ],
            profileID: "Default",
            spaceID: "00000000-0000-4000-8000-000000000001",
            icon: "glyph:home",
            order: 1
        ),
        RemoteMacSpace(
            id: "00000000-0000-4000-8000-000000000003",
            label: "Design Systems & Research",
            tabs: [
                RemoteMacTab(id: "6", url: URL(string: "https://developer.apple.com/design/human-interface-guidelines")!, title: "Human Interface Guidelines"),
            ],
            profileID: "Default",
            spaceID: "00000000-0000-4000-8000-000000000003",
            colorHex: "#16c23c",
            order: 2
        ),
        RemoteMacSpace(
            id: "00000000-0000-4000-8000-000000000004",
            label: "Finance",
            tabs: [],
            profileID: "Profile 2",
            spaceID: "00000000-0000-4000-8000-000000000004",
            icon: "glyph:finance",
            colorHex: "#ff9200",
            order: 3,
            isLoaded: false
        ),
    ]

    static let bookmarkSpaces: [RemoteBookmarkSpace] = [
        RemoteBookmarkSpace(
            id: "00000000-0000-4000-8000-000000000001",
            name: "Personal",
            icon: "glyph:home",
            bookmarkHome: true,
            bar: [
                RemoteBookmarkNode(id: "20000000-0000-4000-8000-000000000001", kind: .url, root: .bar, title: "Aux", url: URL(string: "https://withaux.com/")!),
                RemoteBookmarkNode(id: "20000000-0000-4000-8000-000000000002", kind: .url, root: .bar, title: "Linear", url: URL(string: "https://linear.app/")!),
                RemoteBookmarkNode(id: "10000000-0000-4000-8000-000000000001", kind: .folder, root: .bar, title: "Reading", children: [
                    RemoteBookmarkNode(id: "20000000-0000-4000-8000-000000000003", kind: .url, root: .bar, parentID: "10000000-0000-4000-8000-000000000001", title: "The Verge", url: URL(string: "https://www.theverge.com/")!),
                    RemoteBookmarkNode(id: "20000000-0000-4000-8000-000000000004", kind: .url, root: .bar, parentID: "10000000-0000-4000-8000-000000000001", title: "Daring Fireball", url: URL(string: "https://daringfireball.net/")!),
                ]),
            ],
            other: [
                RemoteBookmarkNode(id: "20000000-0000-4000-8000-000000000005", kind: .url, root: .other, title: "Apple Developer Documentation", url: URL(string: "https://developer.apple.com/documentation/")!),
            ]
        ),
        RemoteBookmarkSpace(
            id: "00000000-0000-4000-8000-000000000002",
            name: "Work",
            icon: "glyph:work",
            bookmarkHome: false,
            space: [
                RemoteBookmarkNode(id: "10000000-0000-4000-8000-000000000002", kind: .folder, root: .space, title: "Engineering", children: [
                    RemoteBookmarkNode(id: "10000000-0000-4000-8000-000000000003", kind: .folder, root: .space, parentID: "10000000-0000-4000-8000-000000000002", title: "iOS", children: [
                        RemoteBookmarkNode(id: "20000000-0000-4000-8000-000000000006", kind: .url, root: .space, parentID: "10000000-0000-4000-8000-000000000003", title: "SwiftUI Documentation", url: URL(string: "https://developer.apple.com/documentation/swiftui")!),
                    ]),
                    RemoteBookmarkNode(id: "20000000-0000-4000-8000-000000000007", kind: .url, root: .space, parentID: "10000000-0000-4000-8000-000000000002", title: "Sample dashboard", url: URL(string: "https://console.example.org/")!),
                ]),
                RemoteBookmarkNode(id: "20000000-0000-4000-8000-000000000008", kind: .url, root: .space, title: "GitHub — sample-user/field-notes", url: URL(string: "https://github.com/example/field-notes")!),
            ]
        ),
    ]

    static let routines: [RemoteRoutine] = [
        RemoteRoutine(id: "r1", name: "Morning brief", nextRunAt: .now + 14 * 3_600),
        RemoteRoutine(id: "r2", name: "Triage new issues", status: "paused"),
        RemoteRoutine(id: "r3", name: "Weekly release notes", readOnly: true, runsOn: "Studio"),
    ]

    static let skills: [RemoteSkill] = [
        RemoteSkill(name: "aux-browser", description: "Drive the browser on your Mac"),
        RemoteSkill(name: "skill-creator", description: "Write and check a new skill"),
    ]

    static let playbooks: [RemoteComputerPlaybook] = [
        RemoteComputerPlaybook(id: "00000000-0000-4000-8000-000000000101", name: "Export PNG", kind: .mac, space: "home", target: "com.apple.Preview"),
        RemoteComputerPlaybook(id: "00000000-0000-4000-8000-000000000102", name: "Weekly triage filter", kind: .browser, space: "home", target: "https://linear.app"),
    ]

    static let compiledPlaybooks: [RemoteCompiledPlaybook] = [
        RemoteCompiledPlaybook(
            id: "pb-deploy-staging",
            slug: "deploy-staging",
            name: "Deploy staging preview",
            description: "Builds the selected branch and deploys a preview URL.",
            kind: .browser,
            space: "Work",
            target: "https://vercel.com",
            params: [
                .init(name: "branch", label: "Branch", type: .string, defaultValue: "main", required: true),
                .init(name: "cleanCache", label: "Skip build cache", type: .boolean, defaultBool: false, required: false),
            ],
            steps: [
                .init(index: 0, domain: "browser", intent: "Open deployments dashboard"),
                .init(index: 1, domain: "browser", intent: "Select branch parameter"),
                .init(index: 2, domain: "browser", intent: "Trigger staging deploy"),
                .init(index: 3, domain: "browser", intent: "Verify preview URL responds 200"),
            ],
            repairs: [
                .init(id: "rep-1", repairedAt: .now - 7_200, stepIndex: 2, reason: "Button selector shifted", summary: "Re-anchored Deploy button by ARIA label"),
            ],
            stats: .init(runs: 14, lastRunAt: .now - 4_200, lastDurationMs: 2_340, lastLlmCalls: 0, lastStatus: "healed")
        ),
        RemoteCompiledPlaybook(
            id: "pb-export-assets",
            slug: "export-assets",
            name: "Export release icons",
            description: "Exports PNG assets from Preview into the release folder.",
            kind: .mac,
            space: "Work",
            target: "com.apple.Preview",
            params: [
                .init(name: "scale", label: "Retina scale", type: .number, defaultValue: "2", required: false),
            ],
            steps: [
                .init(index: 0, domain: "mac", intent: "Focus Preview window"),
                .init(index: 1, domain: "mac", intent: "Open Export dialog"),
                .init(index: 2, domain: "mac", intent: "Save PNGs to release directory"),
            ],
            stats: .init(runs: 6, lastRunAt: .now - 86_400, lastDurationMs: 1_180, lastLlmCalls: 0, lastStatus: "ok")
        ),
    ]

    static let sshInventory = RemoteSshInventory(
        hosts: [
            .init(id: "ssh-build-box", name: "build-box", host: "192.0.2.40", user: "taylor", port: 22, defaultPath: "/srv"),
            .init(id: "ssh-linux-gpu", name: "linux-gpu", host: "gpu.example.org", user: "dev", port: 22, defaultPath: "/home/dev"),
        ],
        bindings: [
            "p3": .init(projectID: "p3", hostID: "ssh-build-box", remotePath: "/srv/notes-cloud"),
        ],
        connectedHostIDs: ["ssh-build-box"]
    )

    static let sshDetectedProjects: [String: [RemoteSshDetectedProject]] = [
        "ssh-build-box": [
            .init(path: "/srv/notes-cloud", name: "notes-cloud", isGit: true, branch: "main"),
            .init(path: "/srv/worker-edge", name: "worker-edge", isGit: true, branch: "feat/tailscale-serve"),
        ],
        "ssh-linux-gpu": [
            .init(path: "/home/dev/eval-runner", name: "eval-runner", isGit: true, branch: "main"),
        ],
    ]

    static let handoffTargets: [RemoteHandoffTarget] = [
        .init(id: "studio", kind: .pairedHost, name: "Mac Studio", detail: "Apple M3 Ultra", available: true, route: "Tailscale Serve"),
        .init(id: "ssh-build-box", kind: .ssh, name: "build-box", detail: "taylor@192.0.2.40", available: true, route: "SSH"),
    ]

    static let codeSubject = RemoteCodeSubject.pull(
        number: 412,
        title: "Add live terminal streaming and diff comments",
        url: URL(string: "https://github.com/example/field-notes/pull/412"),
        state: "open",
        checks: "passing",
        review: "approved",
        unresolvedComments: 0
    )

    static let codeStack = RemoteStackStatus(
        stacked: true,
        rootBase: "main",
        currentBranch: "feat/ios-coding-parity",
        layers: [
            .init(position: 0, branch: "feat/remote-lifecycle", base: "main", head: "a1b2c3d", ahead: 2, behind: 0, isCurrent: false,
                  pr: .init(number: 410, url: URL(string: "https://github.com/example/field-notes/pull/410"), state: "open", checks: "passing", review: "approved")),
            .init(position: 1, branch: "feat/ios-coding-parity", base: "feat/remote-lifecycle", head: "e4f5a6b", ahead: 3, behind: 1, isCurrent: true,
                  pr: .init(number: 412, url: URL(string: "https://github.com/example/field-notes/pull/412"), state: "open", checks: "passing", review: "approved")),
        ]
    )

    static let secretRequest = RemoteSuspension(json: [
        "id": "sp-secret",
        "kind": "secret-request",
        "toolCallId": "sec1",
        "request": [
            "name": "VERCEL_DEPLOY_TOKEN",
            "label": "Vercel Deploy Token",
            "description": "Needed to deploy the staging preview.",
            "lifetimeSeconds": 604_800,
            "delivery": "env",
            "envVar": "VERCEL_DEPLOY_TOKEN",
            "supportsOnePassword": true,
        ],
    ])

    static let approval = RemoteSuspension(json: [
        "id": "sp1", "kind": "approval", "toolCallId": "c5",
        "request": ["scope": ["type": "tool", "tool": "Bash", "args": [
            "command": "xcodebuild test -scheme Aux -destination 'platform=iOS Simulator,name=iPhone 17'",
            "auxApproval": ["kind": "exec", "options": ["once", "always-for-this-chat", "decline", "cancel", "reply"]],
        ]]],
    ])

    /// A send the Mac grants for its site in every chat, so the card offers "Do not ask again on mail.example.com".
    /// `-AuxSiteApprovalDemo YES` puts it on the first chat in place of the command (Debug only).
    static let siteApproval = RemoteSuspension(json: [
        "id": "sp1", "kind": "approval", "toolCallId": "c5",
        "request": ["scope": ["type": "tool", "tool": "browser_act", "args": [
            "action": "Click Send", "risk": "consequential", "site": "mail.example.com",
        ]], "canGrant": true],
    ])

    static let question = RemoteSuspension(json: [
        "id": "sp2", "kind": "ask-user-question", "toolCallId": "q1",
        "request": ["questions": [[
            "header": "Database",
            "question": "Which database should the sync service use?",
            "options": [
                ["label": "Postgres on Neon", "description": "Branches per preview, and it's what the API already uses."],
                ["label": "Cloudflare D1", "description": "Lives next to the relay, but it's SQLite."],
                ["label": "Durable Objects only", "description": "No separate database. Harder to query across accounts."],
            ],
        ]]],
    ])

    static let mcpElicitationQuestion = RemoteSuspension(json: [
        "id": "sp-mcp-elicit", "kind": "ask-user-question", "toolCallId": "q-elicit",
        "request": [
            "mcpElicitation": [
                "mode": "url",
                "server": "linear",
                "url": "https://linear.app/oauth/authorize?client_id=aux-demo",
                "message": "Authorize Linear in your browser so the MCP server can read workspace issues.",
            ],
            "questions": [[
                "header": "Linear Authorization",
                "question": "Open Linear to authorize read-only workspace access, then confirm below.",
                "options": [
                    ["label": "I opened it", "description": "Continue once Linear confirms access."],
                    ["label": "Not now", "description": "Cancel this MCP request and continue without Linear."],
                ],
            ]],
        ],
    ])

    static let chatMcpServers = RemoteChatMcpServers(
        reaches: true,
        own: false,
        inProject: true,
        cliID: "claude-code",
        servers: [
            RemoteMcpServerToggle(
                name: "github",
                on: true,
                duplicateInCli: true,
                cliSources: [.init(cliID: "claude-code", label: "Claude Code", serverName: "github", matchBy: "name")]
            ),
            RemoteMcpServerToggle(name: "linear", on: true),
            RemoteMcpServerToggle(name: "postgres", on: false),
        ]
    )

    static let agentCommands: [RemoteAgentCommand] = [
        RemoteAgentCommand(name: "ship", description: "Run tests, build release notes, and prepare PR", source: "project"),
        RemoteAgentCommand(name: "audit-ui", description: "Check Dynamic Type, VoiceOver, and contrast", source: "project"),
        RemoteAgentCommand(name: "standup", description: "Summarize commits and open PRs since yesterday", source: "user"),
    ]

    static let mcpPrompts: [RemoteMcpPrompt] = [
        RemoteMcpPrompt(server: "github", name: "pr-summary", description: "Summarize diff and risk areas for a pull request"),
        RemoteMcpPrompt(server: "linear", name: "triage-bug", description: "Draft reproduction steps and priority for a bug"),
    ]

    static let mcpResources: [RemoteMcpResource] = [
        RemoteMcpResource(server: "github", uri: "github://aux-app/field-notes/pulls/412", name: "PR #412 · Live streaming & diff comments", description: "Open pull request metadata", mimeType: "application/json"),
        RemoteMcpResource(server: "linear", uri: "linear://issues/AUX-218", name: "AUX-218 · iPhone Wave 2 parity", description: "Active issue specification", mimeType: "text/markdown"),
    ]

    static let demoTelemetry = RemoteLiveTelemetry(
        ttftMs: 420,
        elapsedMs: 3_690,
        outputTokens: 312,
        tokensPerSec: 84.6,
        costUsd: 0.0142
    )

    #if DEBUG
    static let mcpAppDocument = RemoteMcpAppDocument(html: """
        <!doctype html><html><head><meta charset="utf-8">
        <style>
          :root{color-scheme:light dark;font-family:system-ui,sans-serif;background:transparent;color:CanvasText}
          body{margin:0;padding:12px 20px} h2{font-size:22px;margin:6px 0 12px} p{line-height:1.45}
          ul{padding-left:1.25em;line-height:1.65} button{font:inherit;color:inherit;background:color-mix(in srgb,CanvasText 10%,transparent);
          border:0;border-radius:12px;padding:10px 14px;min-height:44px;margin:6px 4px 0 0}
        </style></head><body>
        <h2>Workshop preview</h2><p id="count">Checking mobile layout…</p>
        <ul><li>390-point layout passed</li><li>Review keyboard focus</li><li>Check the primary action in landscape</li></ul>
        <button id="review">Mark reviewed</button><button id="draft">Add notes to draft</button>
        <p id="status" role="status"></p>
        <script>
          const send = value => parent.postMessage({jsonrpc:'2.0', ...value}, '*');
          send({id:'ready',method:'ui/initialize',params:{appInfo:{name:'Workshop',version:'1'},protocolVersion:'2026-01-26'}});
          addEventListener('message',event => {
            if(event.source !== parent)return;
            const result = event.data;
            if(result.id === 'ready')send({method:'ui/notifications/initialized'});
            if(result.method === 'ui/notifications/tool-result')document.querySelector('#count').textContent = result.params.content[0].text;
            if(result.id === 'review' || result.id === 'draft')document.querySelector('#status').textContent =
                result.error ? 'Action denied' : 'Checklist updated';
          });
          document.querySelector('#review').onclick = () => send({id:'review',method:'tools/call',
            params:{name:'mark_reviewed',arguments:{checklist:'workshop-mobile'}}});
          document.querySelector('#draft').onclick = () => send({id:'draft',method:'ui/message',
            params:{role:'user',content:[{type:'text',text:'Review keyboard focus and the primary action in landscape.'}]}});
        </script></body></html>
        """, input: [:], result: ["content": [["type": "text", "text": "Two checks remain."]]],
        tool: ["name": "workshop_checklist", "inputSchema": ["type": "object"]])
    #endif

    static let verifyOnStop = RemoteVerifyOnStopConfig(
        enabled: true,
        source: "chat",
        commands: ["swift test --package-path Packages/NotesKit"],
        detectedCommands: [
            "swift test --package-path Packages/NotesKit",
            "xcodebuild test -scheme Aux -destination 'platform=iOS Simulator,name=iPhone 18 Pro'",
        ],
        autoDetect: true,
        timeoutMs: 120_000,
        runOnReadOnly: false,
        hasChatOverride: true
    )

    static func contextUsage(for sessionID: String, selection: RemoteModelSelection?) -> RemoteContextUsage {
        let provider = selection?.provider ?? "claude-code"
        let modelID = selection?.modelId ?? "claude-opus-4-5"
        #if DEBUG
        let pinExcludeDemo = UserDefaults.standard.bool(forKey: "AuxPinExcludeDemo")
        #else
        let pinExcludeDemo = false
        #endif
        let demoControls = pinExcludeDemo ? RemoteMessageControls(
            pinned: ["demo-\(sessionID)-m0"],
            excluded: ["demo-\(sessionID)-m1"]
        ) : .empty
        return RemoteContextUsage(
            sessionID: sessionID,
            provider: provider,
            modelID: modelID,
            totalUsed: 84_200,
            contextWindow: 200_000,
            windowSource: "catalog",
            autoCompactThreshold: 170_000,
            estimated: false,
            measurement: .init(tokens: 84_200, source: "provider", timestamp: .now - 12),
            schemaSource: "active",
            schemas: [
                .init(name: "Bash", tokens: 1_840),
                .init(name: "Read", tokens: 920),
                .init(name: "Edit", tokens: 1_260),
                .init(name: "list_pull_requests", tokens: 1_540, server: "github"),
                .init(name: "list_issues", tokens: 1_180, server: "linear"),
            ],
            categories: [
                .init(id: "conversation", label: "Conversation", tokens: 38_400, share: 0.456),
                .init(id: "tool_results", label: "Tool output", tokens: 24_600, share: 0.292),
                .init(id: "system", label: "System prompt", tokens: 14_460, share: 0.172),
                .init(id: "tool_schemas", label: "Tool schemas", tokens: 6_740, share: 0.080),
            ],
            topItems: [
                .init(category: "tool_results", label: "OnboardingView.swift", tokens: 9_800, detail: "Read"),
                .init(category: "tool_results", label: "xcodebuild output", tokens: 7_420, detail: "Bash"),
            ],
            cache: .init(
                lastCacheRead: 68_400,
                lastCacheWrite: 11_100,
                ttlMs: 300_000,
                expiresAt: .now + 245,
                routeBehavior: "ephemeral-5m",
                warmEligible: true,
                preExpiryCompactDue: false
            ),
            rateLimits: .init(
                requestsRemaining: 42,
                requestsLimit: 50,
                requestsResetAt: .now + 48,
                tokensRemaining: 318_000,
                tokensLimit: 400_000,
                tokensResetAt: .now + 48,
                updatedAt: .now - 8
            ),
            messageControls: demoControls,
            capturedAt: .now - 8
        )
    }

    static func liveCommandOutput(for toolCallID: String, sessionID: String) -> RemoteCommandOutput {
        let text = """
        $ xcodegen generate && xcodebuild -scheme Aux build
        Generating project FieldNotes.xcodeproj...
        Created project at /Users/demo/Code/field-notes/FieldNotes.xcodeproj
        Building target NotesKit (Debug)...
        Compiling RemoteChatSocket.swift
        Compiling RemoteTranscript.swift
        Compiling OnboardingView.swift
        Linking Aux.app (arm64-apple-ios26.0-simulator)...
        """
        return RemoteCommandOutput(
            sessionID: sessionID,
            toolCallID: toolCallID,
            mode: .replace,
            data: text,
            totalBytes: text.utf8.count,
            truncated: false
        )
    }

    /// The running chat's dev server, as the agent's `dev_server` leaves one.
    static let devServers = ["s3": [RemoteDevServer(id: "demo-server", command: "npm run dev", ports: [5173])]]

    static var sessions: [RemoteSession] {
        let opus = models[0].selection()
        let codex = models[2].selection()
        #if DEBUG
        let images = UserDefaults.standard.bool(forKey: "AuxCodexImagesDemo")
        let isSecretDemo = UserDefaults.standard.bool(forKey: "AuxSecretCardDemo")
        let isMcpElicitDemo = UserDefaults.standard.bool(forKey: "AuxMcpElicitationDemo")
        let firstApproval = isSecretDemo
            ? secretRequest
            : UserDefaults.standard.bool(forKey: "AuxSiteApprovalDemo") ? siteApproval : approval
        let secondQuestion = isMcpElicitDemo ? mcpElicitationQuestion : question
        let missionControl = UserDefaults.standard.bool(forKey: "AuxMissionControlDemo")
        #else
        let images = false
        let isSecretDemo = false
        let isMcpElicitDemo = false
        let firstApproval = approval
        let secondQuestion = question
        let missionControl = false
        #endif
        var list: [RemoteSession] = [
            RemoteSession(id: "s1", title: isSecretDemo ? "Deploy preview to staging" : "Fix the flaky sign-in test",
                          status: .suspended, projectID: "p1", model: opus, permissionMode: .auto,
                          suspension: firstApproval, updatedAt: .now - 120, previewText: "Now I'll run the full suite on the simulator."),
            RemoteSession(id: "s2", title: isMcpElicitDemo ? "Authorize Linear MCP workspace" : "Pick a database for sync", status: .suspended, projectID: "p3", model: codex, permissionMode: .readOnly,
                          suspension: secondQuestion, updatedAt: .now - 1_500, previewText: isMcpElicitDemo ? "Linear needs OAuth authorization before reading issues." : "Two of the three fit the relay."),
            {
                var running = RemoteSession(id: "s3", title: "Polish the onboarding screens", status: .running, projectID: "p1", model: opus,
                                            permissionMode: .auto, updatedAt: .now - 30, previewText: "Editing OnboardingView.swift")
                running.queuedMessages = ["Then check the dark mode screenshots"]
                running.subagents = [
                    RemoteTrackedSubagent(id: "s3-native", description: "Check spacing on every onboarding step", model: opus, isRunning: true,
                                          startedAt: .now - 24, latestAction: "Checking Dynamic Type on slide 3", steps: 4),
                ]
                return running
            }(),
            RemoteSession(id: "s4", title: images ? "Trail guide illustration" : "Release notes for 1.26", status: .idle,
                          projectID: "p2", model: images ? codex : opus, pinned: true, updatedAt: .now - 26 * 3_600,
                          previewText: images ? "Here’s the sunset illustration for the trail guide." : "Here's a draft grouped by what people will notice first."),
            RemoteSession(id: "s5", title: "Summarize this week's pull requests", status: .idle, projectID: "p2", model: codex, unread: true,
                          updatedAt: .now - 2_400, previewText: "Nine merged, two waiting on review."),
            RemoteSession(id: "s6", title: "Deploy the preview to Vercel", status: .errored, projectID: "p4", model: codex,
                          updatedAt: .now - 5_400, previewText: "The build ran out of memory."),
            RemoteSession(id: "s7", title: "Why does the relay drop idle sockets?", status: .idle, projectID: "p3", model: opus,
                          updatedAt: .now - 3 * 86_400, previewText: "Cloudflare closes them after 100 seconds without a frame."),
            RemoteSession(id: "mcp-app", title: "Review the workshop checklist", status: .idle, projectID: "p1", model: opus,
                          updatedAt: .now - 3_600, previewText: "The preview is ready for two follow-up checks."),
            // A sub-agent's own chat: listed under its parent's reply, not among the chats.
            {
                var child = RemoteSession(id: "s3a", title: "Find copy that still mentions pairing codes", projectID: "p1", model: codex,
                                          updatedAt: .now - 60, previewText: "Found two screens.")
                child.parentID = "s3"
                return child
            }(),
        ]
        if missionControl {
            if let i = list.firstIndex(where: { $0.id == "s5" }) {
                list[i].groupID = "grp-release"
                list[i].groupName = "Release 779"
                list[i].needsYouReason = "pr-ready"
            }
            if let i = list.firstIndex(where: { $0.id == "s6" }) {
                list[i].groupID = "grp-release"
                list[i].groupName = "Release 779"
            }
            if let i = list.firstIndex(where: { $0.id == "mcp-app" }) {
                list[i].groupID = "grp-release"
                list[i].groupName = "Release 779"
            }
            var snoozed = RemoteSession(id: "s-snoozed", title: "Audit stale cache keys", status: .idle, projectID: "p2", model: codex,
                                        updatedAt: .now - 4_500, previewText: "Waiting for nightly benchmark run.")
            snoozed.snoozedUntil = .now + 3_600
            snoozed.snoozeWakeOn = ["error", "approval"]
            list.append(snoozed)
            var settled = RemoteSession(id: "s-settled", title: "Migrate dark palette tokens", status: .idle, projectID: "p1", model: opus,
                                        updatedAt: .now - 12_000, previewText: "Merged PR #408 and cleaned up worktree.")
            settled.settledAt = .now - 9_000
            list.append(settled)
        }
        return list
    }

    #if DEBUG
    static let capturePaths = ["artifacts/aux-image-0011223344556677.png", "artifacts/aux-image-8899aabbccddeeff.png"]
    static let codexImagePath = "artifacts/codex-image-2bb55f7602e4dea1.png"
    @MainActor static let codexImagePNG: Data = {
        let size = CGSize(width: 640, height: 418)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let renderer = UIGraphicsImageRenderer(size: size, format: format)
        return renderer.pngData { context in
            let graphics = context.cgContext
            let sky = [UIColor(red: 0.15, green: 0.24, blue: 0.42, alpha: 1).cgColor,
                       UIColor(red: 0.93, green: 0.61, blue: 0.43, alpha: 1).cgColor] as CFArray
            if let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: sky, locations: [0, 1]) {
                graphics.drawLinearGradient(gradient, start: .zero, end: CGPoint(x: 0, y: 330), options: [.drawsAfterEndLocation])
            }
            UIColor(red: 1, green: 0.8, blue: 0.55, alpha: 1).setFill()
            graphics.fillEllipse(in: CGRect(x: 410, y: 78, width: 109, height: 109))
            let ridges: [[CGPoint]] = [
                [.init(x: 0, y: 291), .init(x: 131, y: 163), .init(x: 192, y: 221), .init(x: 273, y: 125),
                 .init(x: 425, y: 285), .init(x: 551, y: 186), .init(x: 640, y: 267)],
                [.init(x: 0, y: 344), .init(x: 99, y: 267), .init(x: 227, y: 321), .init(x: 337, y: 253),
                 .init(x: 462, y: 332), .init(x: 571, y: 269), .init(x: 640, y: 304)]
            ]
            for (index, ridge) in ridges.enumerated() {
                graphics.beginPath()
                graphics.addLines(between: ridge + [.init(x: 640, y: 418), .init(x: 0, y: 418)])
                graphics.closePath()
                graphics.setFillColor(index == 0 ? UIColor(red: 0.36, green: 0.31, blue: 0.44, alpha: 1).cgColor
                                                : UIColor(red: 0.16, green: 0.20, blue: 0.32, alpha: 1).cgColor)
                graphics.fillPath()
            }
        }
    }()
    #endif

    /// The sample chat’s stored transcript.
    private static let messageStart = Date.now - 600

    @MainActor static func messages(for id: String) -> [RemoteMessage] {
        func at(_ offset: TimeInterval) -> Date { messageStart + offset }
        func call(_ id: String, _ name: String, _ args: JSONValue) -> RemoteMessage.Part { .toolCall(RemoteToolCall(id: id, name: name, arguments: args)) }
        func result(_ id: String, _ offset: TimeInterval) -> RemoteMessage {
            RemoteMessage(role: "toolResult", parts: [.text("ok")], timestamp: at(offset), toolCallID: id)
        }
        #if DEBUG
        if id == "s4", UserDefaults.standard.bool(forKey: "AuxLongCitationDemo") {
            let numbers = 1...118
            let sources: [JSONValue] = numbers.map { number in
                ["id": .string("record-\(number)"), "url": .string("https://example.invalid/record/\(number)"),
                 "title": .string("Record \(number)")]
            }
            let refs = numbers.map { "record-\($0)" }.joined(separator: ",")
            return [
                .user("Compare the release audit records.", at: at(0)),
                .init(role: "toolResult", parts: [], timestamp: at(5), toolName: "websearch", details: ["sources": .array(sources)]),
                .init(role: "assistant", parts: [.text("""
                    <citation refs="\(refs)">Records reviewed.</citation>

                    The release checklist, compatibility notes, and approval are documented [99][105][118].
                    Record [999] was not available.
                    """)], timestamp: at(8), stopReason: "stop"),
            ]
        }
        if id == "s4", UserDefaults.standard.bool(forKey: "AuxChatCapturesDemo") {
            let captures: JSONValue = .array(capturePaths.map { path in
                ["path": .string(path), "mimeType": "image/png", "bytes": .number(Double(codexImagePNG.count))]
            })
            return [
                .user("Show me both renders of the trail illustration.", at: at(0)),
                .init(role: "assistant", parts: [call("captures", "attach_image", [:])], timestamp: at(5)),
                .init(role: "toolResult", parts: [.text("Attached both renders.")], timestamp: at(8), toolCallID: "captures",
                      toolName: "attach_image", details: ["providerName": "Aux", "images": captures]),
                .init(role: "assistant", parts: [.text("The window and headless renders match.")], timestamp: at(9)),
            ]
        }
        if id == "s4", UserDefaults.standard.bool(forKey: "AuxCodexImagesDemo") {
            let images: JSONValue = [["path": .string(codexImagePath), "mimeType": "image/png", "bytes": .number(Double(codexImagePNG.count))]]
            return [
                .user("Generate a sunset illustration of a mountain ridge for the trail guide.", at: at(0)),
                .init(role: "assistant", parts: [call("cli_image", "generate_image", [:])], timestamp: at(5)),
                .init(role: "toolResult", parts: [.text("Saved \(codexImagePath).")], timestamp: at(8), toolCallID: "cli_image",
                      toolName: "generate_image", details: ["providerName": "Codex", "images": images]),
                .init(role: "assistant", parts: [.text("Here’s the sunset illustration for the trail guide.")], timestamp: at(9)),
            ]
        }
        #endif
        switch id {
        case "plan-ready":
            return [
                .user("Plan an update to the search filter.", at: at(0)),
                .init(role: "assistant", parts: [.text("1. Add the filter beside the search field.\n2. Keep its selection while editing a query.\n3. Test clearing the query and resetting the filter.")],
                      timestamp: at(4), stopReason: "stop"),
            ]
        case "s1":
            #if DEBUG
            if UserDefaults.standard.bool(forKey: "AuxSecretCardDemo") {
                return [
                    .user("Deploy the latest preview branch to Vercel staging.", at: at(0)),
                    RemoteMessage(role: "assistant", parts: [
                        .text("The preview build passed locally. I need the staging token to trigger the deploy without saving it to chat history."),
                        call("sec1", "request_secret", ["name": "VERCEL_DEPLOY_TOKEN"]),
                    ], timestamp: at(5)),
                ]
            }
            #endif
            return [
                .user("The sign-in test fails about one run in five on CI. Find out why and fix it.", at: at(0)),
                RemoteMessage(role: "assistant", parts: [
                    .text("I'll start with the test and the sign-in loop it drives."),
                    call("c1", "Read", ["file_path": "/Users/demo/Code/field-notes/Packages/NotesKit/Tests/AuxRemoteTests/ClientTests.swift"]),
                    call("c2", "Grep", ["pattern": "finishSignIn"]),
                    call("c3", "Bash", ["command": "swift test --filter ClientTests --repeat 20"]),
                ], timestamp: at(5)),
                result("c1", 6), result("c2", 7), result("c3", 40),
                RemoteMessage(role: "assistant", parts: [
                    .text("The poll loop sleeps on the real clock, so a slow CI machine sometimes passes the code's expiry before the second poll. I moved the test onto the injected sleep."),
                    call("c4", "Edit", ["file_path": "/Users/demo/Code/field-notes/Packages/NotesKit/Tests/AuxRemoteTests/ClientTests.swift"]),
                ], timestamp: at(60)),
                result("c4", 61),
                RemoteMessage(role: "assistant", parts: [
                    .text("Now I'll run the full suite on the simulator to make sure nothing else depends on timing."),
                    call("c5", "Bash", ["command": "xcodebuild test -scheme Aux -destination 'platform=iOS Simulator,name=iPhone 17'"]),
                ], timestamp: at(70)),
            ]
        case "s2":
            return [
                .user("We need somewhere to keep synced Spaces and pins. Look at the relay and the API and tell me what fits.", at: at(0)),
                RemoteMessage(role: "assistant", parts: [
                    call("d1", "Read", ["file_path": "/Users/demo/Code/notes-cloud/src/remote-protocol.ts"]),
                    call("d2", "Read", ["file_path": "/Users/demo/Code/notes-cloud/wrangler.toml"]),
                    .text("Two of the three options fit the relay. Before I write the schema I need one decision from you."),
                    call("q1", "AskUserQuestion", [:]),
                ], timestamp: at(5)),
                result("d1", 6), result("d2", 7),
            ]
        case "s3":
            return [
                .user("Tighten the onboarding screens: even spacing, one accent, and make the Mac step say what Remote Control actually is.", at: at(0)),
                RemoteMessage(role: "assistant", parts: [
                    call("e1", "Read", ["file_path": "/Users/demo/Code/field-notes/App/Aux/Onboarding/OnboardingView.swift"]),
                    .text("The Mac step still promises a pairing code the desktop doesn't have. I'll rewrite it around signing in."),
                    call("e2", "Edit", ["file_path": "/Users/demo/Code/field-notes/App/Aux/Onboarding/OnboardingView.swift"]),
                    call("e4", "subagent", ["action": "spawn", "description": "Check spacing on every onboarding step"]),
                    call("e5", "subagent", ["action": "spawn", "description": "Find copy that still mentions pairing codes"]),
                    call("e3", "Bash", ["command": "xcodegen generate && xcodebuild -scheme Aux build"]),
                ], timestamp: at(5)),
                result("e1", 6), result("e2", 20),
                RemoteMessage(role: "toolResult", parts: [.text("Checking Dynamic Type on slide 3")], timestamp: at(28), toolCallID: "e4",
                              details: ["taskId": "s3-native", "cliAgent": ["model": ["provider": "claude-code", "modelId": "claude-opus-4-5"],
                                                     "startedAt": .number((at(20).timeIntervalSince1970 * 1000).rounded()),
                                                     "latestAction": "Checking Dynamic Type on slide 3",
                                                     "steps": 4]]),
                RemoteMessage(role: "toolResult", parts: [.text("Found two screens.")], timestamp: at(40), toolCallID: "e5",
                              details: ["taskId": "s3a", "cliAgent": ["model": ["provider": "openai-codex", "modelId": "gpt-5.2-codex"],
                                                     "startedAt": .number((at(21).timeIntervalSince1970 * 1000).rounded()),
                                                     "endedAt": .number((at(40).timeIntervalSince1970 * 1000).rounded()),
                                                     "steps": 3]]),
            ]
        case "mcp-app":
            return [
                .user("Review the mobile preview before we publish the workshop.", at: at(0)),
                RemoteMessage(role: "assistant", parts: [call("checklist", "workshop_checklist", [:])], timestamp: at(4)),
                RemoteMessage(role: "toolResult", parts: [.text("Two checks remain.")], timestamp: at(7), toolCallID: "checklist",
                              details: ["mcpApp": ["title": "Mobile preview checklist", "server": "Workshop",
                                  "result": ["content": [["type": "text", "text": "390-point layout passed.\n\nReview keyboard focus and check the primary action in landscape."]]]]]),
                RemoteMessage(role: "assistant", parts: [.text("The preview is ready for two follow-up checks.")], timestamp: at(8)),
            ]
        case "s3a":
            return [
                .user("Find copy that still mentions pairing codes", at: at(0)),
                RemoteMessage(role: "assistant", parts: [
                    call("g1", "Grep", ["pattern": "pairing code"]),
                    .text("Found two screens: the Mac step in onboarding and the empty state on Code. Both still tell you to enter a code."),
                ], timestamp: at(5)),
                result("g1", 6),
            ]
        default:
            #if DEBUG
            if UserDefaults.standard.bool(forKey: "AuxVerifyDemo") {
                let verify = RemoteVerifyEvidence(
                    turnID: "turn-verify-demo",
                    timestamp: at(12),
                    passed: true,
                    durationMs: 3_420,
                    cwd: "/Users/demo/Code/field-notes",
                    checks: [
                        .init(command: "swift test --package-path Packages/NotesKit", exitCode: 0, durationMs: 2_180, passed: true, summary: "134 tests passed"),
                        .init(command: "./tools/check-service-roots.sh", exitCode: 0, durationMs: 1_240, passed: true, summary: "All service roots match"),
                    ]
                )
                return [
                    .user("Verify the release parity changes and service-root pins.", at: at(0)),
                    RemoteMessage(role: "assistant", parts: [
                        call("f1", "Bash", ["command": "swift test --package-path Packages/NotesKit"]),
                        .text("All 134 NotesKit tests and the production service-root check passed cleanly with zero warnings."),
                    ], timestamp: at(5)),
                    result("f1", 9),
                    RemoteMessage(role: "verify-evidence", parts: [], timestamp: at(12), verifyEvidence: verify),
                ]
            }
            #endif
            return [
                .user("Draft release notes for 1.26 from the merged pull requests.", at: at(0)),
                RemoteMessage(role: "assistant", parts: [
                    call("f1", "Bash", ["command": "gh pr list --state merged --limit 40"]),
                    .text("""
                    Here's a draft grouped by what people will notice first.

                    ## New
                    - **Remote Control.** Start and answer chats on your Mac from your phone.
                    - **Projects in the sidebar.** Chats sit under the folder they work in.

                    ## Better
                    - Approvals show the exact command before you allow it.
                    - Spaces switch without a flash.
                    """),
                ], timestamp: at(5), telemetry: demoTelemetry),
                result("f1", 9),
            ]
        }
    }
}

extension RemoteDemo {
    /// The sample Mac's working chat, live: a drawing app's window with a smiley being painted into it, a stroke at a
    /// time, as Computer Use would show it.
    static func liveFrames() -> AsyncStream<RemoteLiveView?> {
        AsyncStream { continuation in
            let task = Task { @MainActor in
                var step = 0
                while !Task.isCancelled {
                    let image = picture(progress: Double(step % 40) / 30)
                    continuation.yield(RemoteLiveView(kind: .mac, live: true, at: step + 1, app: "Sketchbook", image: image, width: 640, height: 420, controllable: true))
                    step += 1
                    try? await Task.sleep(for: .milliseconds(450))
                }
                continuation.finish()
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    @MainActor
    private static func picture(progress: Double) -> Data? {
        let size = CGSize(width: 640, height: 420)
        #if DEBUG
        let light = UserDefaults.standard.bool(forKey: "AuxLightLivePreview")
        #else
        let light = false
        #endif
        let image = UIGraphicsImageRenderer(size: size).image { context in
            let cg = context.cgContext
            UIColor(white: light ? 1 : 0.17, alpha: 1).setFill()
            cg.fill(CGRect(origin: .zero, size: size))
            UIColor(white: light ? 0.97 : 0.23, alpha: 1).setFill()
            cg.fill(CGRect(x: 0, y: 0, width: size.width, height: 34))
            for (index, color) in [UIColor.systemRed, .systemYellow, .systemGreen].enumerated() {
                color.setFill()
                cg.fillEllipse(in: CGRect(x: 14 + CGFloat(index) * 20, y: 11, width: 12, height: 12))
            }
            let canvas = CGRect(x: 170, y: 70, width: 300, height: 300)
            UIColor.white.setFill()
            cg.fill(canvas)
            UIColor.black.setStroke()
            cg.setLineWidth(9)
            cg.setLineCap(.round)
            let center = CGPoint(x: canvas.midX, y: canvas.midY)
            let face = min(1, progress / 0.5)
            if face > 0 {
                cg.addArc(center: center, radius: 120, startAngle: -.pi / 2, endAngle: -.pi / 2 + face * 2 * .pi, clockwise: false)
                cg.strokePath()
            }
            UIColor.black.setFill()
            if progress > 0.55 { cg.fillEllipse(in: CGRect(x: center.x - 50, y: center.y - 50, width: 18, height: 18)) }
            if progress > 0.65 { cg.fillEllipse(in: CGRect(x: center.x + 32, y: center.y - 50, width: 18, height: 18)) }
            let smile = min(1, max(0, (progress - 0.7) / 0.3))
            if smile > 0 {
                cg.addArc(center: CGPoint(x: center.x, y: center.y + 5), radius: 65, startAngle: 0.15 * .pi, endAngle: 0.15 * .pi + smile * 0.7 * .pi, clockwise: false)
                cg.strokePath()
            }
        }
        return image.jpegData(compressionQuality: 0.8)
    }
}

#if DEBUG
extension RemoteDemo {
    /// A Mac run to check streaming by eye, timed like a real Computer Use turn: five quick Mac steps with short
    /// thinking gaps between them, then an answer with inline code. Played into the sample Mac's working chat when the
    /// app is launched with `-AuxDemoReplay YES` (with `-AuxRemoteDemo sample -AuxRemoteChat s3`).
    static func replay() -> [(delay: Int, event: JSONValue)] {
        var events: [(Int, JSONValue)] = [(300, ["type": "agent_start"])]
        func now() -> JSONValue { .number(Date.now.timeIntervalSince1970 * 1000) }
        for step in 1...5 {
            let id = JSONValue.string("r\(step)")
            events.append((450, ["type": "message_start", "message": ["role": "assistant", "content": [["type": "toolCall", "id": id, "name": "mac_act", "arguments": [:]]], "timestamp": now()]]))
            events.append((0, ["type": "tool_execution_start", "toolCallId": id]))
            events.append((700, ["type": "tool_execution_end", "toolCallId": id]))
            events.append((0, ["type": "message_end", "message": ["role": "toolResult", "content": "ok", "toolCallId": id, "toolName": "mac_act", "timestamp": now()]]))
        }
        let cli = UserDefaults.standard.bool(forKey: "AuxDemoReplayCLI")
        let answer = cli ? "The app is running at http://localhost:3000." : "**-1,244**\n\nCalculator shows `420 + 125 − 1,789 = negative 1,244`, and is left open in the Calculator app."
        events.append((900, ["type": "message_start", "message": ["role": "assistant", "content": [["type": "text", "text": ""]], "timestamp": now()]]))
        var rest = Substring(answer)
        while !rest.isEmpty {
            let chunk = rest.prefix(9)
            rest = rest.dropFirst(chunk.count)
            events.append((60, ["type": "message_update", "assistantMessageEvent": ["type": "text_delta", "contentIndex": 0, "delta": .string(String(chunk))]]))
        }
        var finalContent: [JSONValue] = [["type": "text", "text": .string(answer)]]
        if cli {
            finalContent.append(["type": "toolCall", "id": "start", "name": "Bash", "arguments": ["command": "npm run dev"]])
        }
        events.append((200, ["type": "message_end", "message": ["role": "assistant", "content": .array(finalContent), "stopReason": "stop", "timestamp": now()]]))
        events.append((0, ["type": "agent_end"]))
        return events
    }
}
#endif


#if DEBUG
extension RemoteDemo {
    static let gitHubIssues: [RemoteGitHubIssue] = [
        ["number": 128, "title": "Checkout loses a line item after refresh", "url": "https://github.com/aux-example/checkout/issues/128",
         "state": "OPEN", "linked": true],
        ["number": 132, "title": "Add preview database reset test", "url": "https://github.com/aux-example/checkout/issues/132", "state": "OPEN"],
        ["number": 114, "title": "Show running check status", "url": "https://github.com/aux-example/checkout/issues/114", "state": "CLOSED"],
    ].compactMap(RemoteGitHubIssue.init(json:))

    static var gitHubIssueDetails: RemoteGitHubIssueDetails? { gitHubIssues.first.flatMap(gitHubIssueDetail) }

    static func gitHubIssueDetail(_ issue: RemoteGitHubIssue) -> RemoteGitHubIssueDetails? {
        RemoteGitHubIssueDetails(json: [
            "number": .number(Double(issue.number)), "title": .string(issue.title), "url": .string(issue.url.absoluteString),
            "state": .string(issue.state.rawValue), "linked": .bool(issue.linked),
            "body": "Checkout loses the selected line item after refresh.",
            "labels": [["name": "needs-review"]], "assignees": [["login": "sample-maintainer"]],
        ])
    }

    static func previewGitHubIssue(_ draft: RemoteGitHubIssueDraft, original: RemoteGitHubIssueDetails?) -> RemoteGitHubIssuePublication? {
        var fields: [String: JSONValue] = [:]
        if let title = draft.fields.title { fields["title"] = .string(title) }
        if let body = draft.fields.body { fields["body"] = .string(body) }
        if let reason = draft.fields.reason { fields["reason"] = .string(reason.rawValue) }
        for (name, values) in [("addLabels", draft.fields.addLabels), ("removeLabels", draft.fields.removeLabels),
                               ("addAssignees", draft.fields.addAssignees), ("removeAssignees", draft.fields.removeAssignees)]
            where !values.isEmpty { fields[name] = .array(values.map(JSONValue.string)) }
        var response: [String: JSONValue] = [
            "revision": .string(String(repeating: "a", count: 64)), "repository": "aux-example/checkout", "login": "sample-maintainer", "host": "github.com",
            "fields": .object(fields),
        ]
        if let original {
            response["number"] = .number(Double(original.issue.number))
            response["title"] = .string(original.issue.title)
        }
        return RemoteGitHubIssuePreview(json: .object(response)).map { .init(draft: draft, preview: $0) }
    }

    static var providerModel: RemoteModel { .init(id: "kiro-model", name: "Kiro", provider: "kiro-cli") }

    static var providerRuntime: RemoteProviderRuntime? {
        RemoteProviderRuntime(json: [
            "generation": "751a7251-caae-4fbe-9976-1ee031dc039f",
            "provider": .string(providerModel.provider), "modelId": .string(providerModel.id),
            "options": [["id": "custom-agent", "label": "Custom Agent", "value": "review", "choices": [
                ["value": "review", "label": "Review"], ["value": "build", "label": "Build"],
            ]]],
            "commands": [
                ["prefix": "/", "name": "review", "description": "Review the current changes."],
                ["prefix": "$", "name": "review", "description": "Use Kiro’s review skill."],
            ],
        ])
    }

    static func modelUsage(period: RemoteModelUsageReport.Period,
                           project: RemoteModelUsageReport.ProjectFilter) -> RemoteModelUsageReport? {
        let now = Date.now
        let date = ISO8601DateFormatter()
        let usage: [JSONValue] = [
            ["projectId": "p1", "projectName": "Field Notes", "provider": .string(models[2].provider), "modelId": .string(models[2].id),
             "input": 61_250, "output": 8_760, "cacheRead": 25_400, "cacheWrite": 1_750, "totalTokens": 97_160,
             "reportedUsd": nil, "estimatedUsd": nil, "equivalentUsd": 1.42, "unknownPrices": 0],
            ["projectId": "p2", "projectName": "Aux", "provider": .string(models[0].provider), "modelId": .string(models[0].id),
             "input": 3_000, "output": 1_200, "cacheRead": 400, "cacheWrite": 0, "totalTokens": 4_600,
             "reportedUsd": 0, "estimatedUsd": 0.08, "equivalentUsd": nil, "unknownPrices": 1],
            ["totalTokens": 306, "input": 300, "output": 6, "unknownPrices": 1],
        ].filter { row in
            switch project {
            case .all: true
            case .unassigned: row["projectId"]?.text == nil
            case .project(let id): row["projectId"]?.text == id
            }
        }
        let windows: [JSONValue] = project == .unassigned || project == .project("p2") ? [] : [
            ["provider": .string(models[2].provider), "observedAt": .string(date.string(from: now - 600)),
             "limits": [
                ["id": "fiveHour", "label": "Five-hour", "usedPercent": 24, "resetsAt": .string(date.string(from: now + 4_800))],
                ["id": "weekly", "label": "Weekly", "usedPercent": 37, "resetsAt": .string(date.string(from: now + 76_000))],
             ]],
        ]
        return RemoteModelUsageReport(json: [
            "days": .number(Double(period.rawValue)), "from": .string(date.string(from: now - Double(period.rawValue) * 86_400)),
            "to": .string(date.string(from: now)), "projects": [["id": "p1", "name": "Field Notes"], ["id": "p2", "name": "Aux"]],
            "groups": .array(usage), "windows": .array(windows),
        ])
    }
}
#endif

// MARK: - Demo Fixtures (Canvas, Triggers, Heartbeat, Custom Tools, Warm CLI Pool)

extension RemoteDemo {
    static let canvasHTMLV1 = """
    <!doctype html>
    <html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>
      :root{color-scheme:light dark;font-family:-apple-system,system-ui,sans-serif}
      body{margin:0;padding:20px;background:Canvas;color:CanvasText}
      .card{border:1px solid color-mix(in srgb,CanvasText 14%,transparent);border-radius:16px;padding:18px}
      h2{margin:0 0 6px;font-size:18px;font-weight:600}
      p{margin:0 0 14px;font-size:13px;opacity:0.72}
      .metric{font-size:28px;font-weight:600;font-variant-numeric:tabular-nums}
    </style></head><body>
      <div class="card">
        <h2>Relay Round-Trip Latency</h2>
        <p>Sealed channel p50 across 24 hours</p>
        <div class="metric">18 ms</div>
      </div>
    </body></html>
    """

    static let canvasHTMLV2 = """
    <!doctype html>
    <html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>
      :root{color-scheme:light dark;font-family:-apple-system,system-ui,sans-serif}
      body{margin:0;padding:20px;background:Canvas;color:CanvasText}
      .card{border:1px solid color-mix(in srgb,CanvasText 14%,transparent);border-radius:16px;padding:18px}
      h2{margin:0 0 4px;font-size:18px;font-weight:600}
      .sub{margin:0 0 16px;font-size:13px;opacity:0.68}
      .row{display:flex;gap:20px;margin-bottom:14px;font-variant-numeric:tabular-nums}
      .k{font-size:11px;opacity:0.6;text-transform:uppercase;letter-spacing:0.04em}
      .v{font-size:24px;font-weight:600;margin-top:2px}
      svg{width:100%;height:76px;display:block}
    </style></head><body>
      <div class="card">
        <h2>Relay Round-Trip Latency</h2>
        <p class="sub">Sealed channel p50 & p95 across 24 hours · 0 dropped frames</p>
        <div class="row">
          <div><div class="k">p50</div><div class="v">14 ms</div></div>
          <div><div class="k">p95</div><div class="v">31 ms</div></div>
          <div><div class="k">Warm hit</div><div class="v">98.4%</div></div>
        </div>
        <svg viewBox="0 0 320 76" aria-label="Latency sparkline">
          <polyline fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
            points="4,52 38,48 72,44 106,50 140,38 174,34 208,36 242,26 276,22 316,20"/>
          <circle cx="316" cy="20" r="3.5" fill="currentColor"/>
        </svg>
      </div>
    </body></html>
    """

    static let canvasMarkdownV1 = """
    # Wave 3 Architecture Summary

    - **Canvas Artifacts:** Sandboxed HTML, SVG, Markdown, and React previews with multi-turn version history and unified diffs.
    - **Context Controls:** Pin key instructions to keep them across compaction, or exclude noisy tool turns from future prompts.
    - **Proactive Automation:** Webhook, file-watch, and Git triggers paired with workspace `HEARTBEAT.md` checks.
    """

    static let canvasUnifiedDiff = """
    @@ -11,6 +11,18 @@
     <body>
       <div class="card">
         <h2>Relay Round-Trip Latency</h2>
    -    <p>Sealed channel p50 across 24 hours</p>
    -    <div class="metric">18 ms</div>
    +    <p class="sub">Sealed channel p50 & p95 across 24 hours · 0 dropped frames</p>
    +    <div class="row">
    +      <div><div class="k">p50</div><div class="v">14 ms</div></div>
    +      <div><div class="k">p95</div><div class="v">31 ms</div></div>
    +      <div><div class="k">Warm hit</div><div class="v">98.4%</div></div>
    +    </div>
    +    <svg viewBox="0 0 320 76" aria-label="Latency sparkline">
    +      <polyline fill="none" stroke="currentColor" stroke-width="2"
    +        points="4,52 38,48 72,44 106,50 140,38 174,34 208,36 242,26 276,22 316,20"/>
    +    </svg>
       </div>
     </body>
    """

    static func canvasArtifacts(for sessionID: String) -> [RemoteCanvasArtifactSummary] {
        guard sessionID == "s1" || sessionID == "s3" || sessionID == "s4" else { return [] }
        return [
            RemoteCanvasArtifactSummary(
                id: "relay-latency",
                title: "Relay Latency Card",
                kind: .html,
                language: "html",
                currentVersion: 2,
                versionCount: 2,
                sizeBytes: canvasHTMLV2.utf8.count,
                createdAt: .now - 420,
                updatedAt: .now - 45
            ),
            RemoteCanvasArtifactSummary(
                id: "demo-notes",
                title: "Wave 3 Summary",
                kind: .markdown,
                language: "markdown",
                currentVersion: 1,
                versionCount: 1,
                sizeBytes: canvasMarkdownV1.utf8.count,
                createdAt: .now - 180,
                updatedAt: .now - 180
            ),
        ]
    }

    static func canvasArtifact(sessionID: String, artifactID: String, version: Int?) -> RemoteCanvasArtifact? {
        if artifactID == "relay-latency" {
            let v = version == 1 ? 1 : 2
            return RemoteCanvasArtifact(
                id: "relay-latency",
                sessionID: sessionID,
                title: "Relay Latency Card",
                kind: .html,
                language: "html",
                currentVersion: 2,
                version: v,
                versionCount: 2,
                content: v == 1 ? canvasHTMLV1 : canvasHTMLV2,
                summary: v == 1 ? "Initial p50 card" : "Added p95, warm hit rate, and SVG sparkline",
                author: .agent,
                createdAt: .now - 420,
                updatedAt: .now - 45
            )
        }
        if artifactID == "demo-notes" {
            return RemoteCanvasArtifact(
                id: "demo-notes",
                sessionID: sessionID,
                title: "Wave 3 Summary",
                kind: .markdown,
                language: "markdown",
                currentVersion: 1,
                version: 1,
                versionCount: 1,
                content: canvasMarkdownV1,
                summary: "Architecture overview",
                author: .agent,
                createdAt: .now - 180,
                updatedAt: .now - 180
            )
        }
        return nil
    }

    static func canvasVersions(artifactID: String) -> RemoteCanvasVersionsResult? {
        if artifactID == "relay-latency" {
            return RemoteCanvasVersionsResult(
                artifactID: "relay-latency",
                title: "Relay Latency Card",
                kind: .html,
                currentVersion: 2,
                versions: [
                    RemoteCanvasVersion(version: 1, summary: "Initial p50 card", author: .agent, createdAt: .now - 420, sizeBytes: canvasHTMLV1.utf8.count),
                    RemoteCanvasVersion(version: 2, summary: "Added p95, warm hit rate, and SVG sparkline", author: .agent, createdAt: .now - 45, sizeBytes: canvasHTMLV2.utf8.count),
                ]
            )
        }
        if artifactID == "demo-notes" {
            return RemoteCanvasVersionsResult(
                artifactID: "demo-notes",
                title: "Wave 3 Summary",
                kind: .markdown,
                currentVersion: 1,
                versions: [
                    RemoteCanvasVersion(version: 1, summary: "Architecture overview", author: .agent, createdAt: .now - 180, sizeBytes: canvasMarkdownV1.utf8.count),
                ]
            )
        }
        return nil
    }

    static func routineTriggers(for routineID: String) -> RemoteRoutineTriggers {
        RemoteRoutineTriggers(
            routineID: routineID,
            webhook: .init(
                enabled: true,
                secret: "whsec_aux_demo_9f2a7c4e1b",
                url: "http://127.0.0.1:21520/webhooks/routines/\(routineID)"
            ),
            fileWatch: .init(
                enabled: true,
                cwd: "/Users/demo/Code/field-notes",
                patterns: ["Packages/NotesKit/Sources/**/*.swift", "project.yml"],
                debounceMs: 2_000
            ),
            gitEvent: .init(
                enabled: true,
                cwd: "/Users/demo/Code/field-notes",
                events: [.commit, .merge],
                pollIntervalMs: 15_000
            ),
            channelDelivery: .init(
                enabled: true,
                connectionID: "slack-eng",
                transportThreadID: "C07AUXDEV",
                platform: .slack
            )
        )
    }

    static let heartbeatConfig = RemoteHeartbeatConfig(
        enabled: true,
        intervalMs: 1_800_000,
        activeHours: .init(start: "08:00", end: "20:00"),
        channelDelivery: .init(enabled: true, connectionID: "slack-eng", transportThreadID: "C07AUXDEV", platform: .slack),
        filePath: "/Users/demo/Code/field-notes/HEARTBEAT.md",
        exists: true,
        content: """
        # Workspace Heartbeat

        - Check CI status on `main` and open release branches.
        - Flag any failed Swift tests or stuck Tartelet runner jobs.
        - Reply `HEARTBEAT_OK` when everything is green.
        """,
        lastRunAt: .now - 900,
        lastStatus: .ok,
        lastSummary: "HEARTBEAT_OK — all 1,109 iOS checks green."
    )

    static let customTools = RemoteCustomToolsResult(
        cwd: "/Users/demo/Code/field-notes",
        trustStatus: .untrusted,
        fingerprint: "sha256:9f4b1c2d8e7a",
        tools: [
            RemoteCustomTool(
                name: "deploy_preview",
                filePath: "/Users/demo/Code/field-notes/.aux/tools/deploy_preview.ts",
                source: .aux,
                description: "Build and upload a TestFlight preview archive",
                trusted: false
            ),
            RemoteCustomTool(
                name: "audit_tokens",
                filePath: "/Users/demo/Code/field-notes/.aux/tools/audit_tokens.mjs",
                source: .aux,
                description: "Verify palette token contrast across Light and Dark",
                trusted: false
            ),
            RemoteCustomTool(
                name: "release_notes",
                filePath: "/Users/demo/.config/aux/tools/release_notes.mjs",
                source: .global,
                description: "Draft release notes from recent commits",
                trusted: true
            ),
        ]
    )

    static let cliPoolStatus = RemoteCliPoolStatus(
        processes: [
            RemoteCliPoolProcess(
                pid: 48210,
                provider: "claude-code",
                cliID: "claude",
                driver: "claude-stream",
                kind: .warm,
                sessionID: "s3",
                cwd: "/Users/demo/Code/field-notes",
                model: "claude-opus-4-5",
                effort: "high",
                state: .busy,
                startedAt: .now - 420,
                uptimeMs: 420_000,
                rssBytes: 184_500_000,
                mcpStatus: "connected"
            ),
            RemoteCliPoolProcess(
                pid: 48244,
                provider: "openai-codex",
                cliID: "codex",
                driver: "codex-rpc",
                kind: .warm,
                sessionID: "s1",
                cwd: "/Users/demo/Code/field-notes",
                model: "gpt-5.4",
                state: .idle,
                startedAt: .now - 1_260,
                uptimeMs: 1_260_000,
                rssBytes: 126_200_000,
                mcpStatus: "connected"
            ),
            RemoteCliPoolProcess(
                pid: 48301,
                provider: "opencode-cli",
                cliID: "opencode",
                driver: "opencode-server",
                kind: .openCodeServer,
                cwd: "/Users/demo/Code/notes-desktop",
                model: "claude-sonnet-4-5",
                state: .idle,
                startedAt: .now - 310,
                uptimeMs: 310_000,
                rssBytes: 98_400_000,
                mcpStatus: "bridged"
            ),
        ]
    )
}
