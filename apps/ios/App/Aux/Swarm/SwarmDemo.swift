import AuxRemote
import Foundation

/// The sample Mac's swarms (`-AuxRemoteDemo ready`): one at work on the onboarding screens, with a coordinator, four
/// workers, a narrator and a monitor on three channels; one finished; one stopped. Built through the same readers the
/// Mac's answers go through, so the screens and their tests see what a real Mac would send.
extension RemoteDemo {
    static let swarmID = "swarm-onboarding"

    struct DemoSwarm {
        var detail: SwarmDetail
        var board: SwarmBoardPage
    }

    static var swarms: [DemoSwarm] {
        [onboardingSwarm, cacheSwarm, paletteSwarm, notesSwarm]
    }

    // MARK: Onboarding (working)

    private static var onboardingSwarm: DemoSwarm {
        let start = Date.now - 44 * 60
        var seq = 0
        var posts: [SwarmMessage] = []
        func post(_ agent: String, _ text: String, kind: SwarmMessage.Kind = .message, channel: String = "main",
                  control: SwarmMessage.Control? = nil, after seconds: TimeInterval = 95) {
            seq += 1
            posts.append(SwarmMessage(seq: seq, agent: agent, text: text, time: start + Double(seq) * seconds,
                                      channel: channel, kind: kind, control: control))
        }
        // The person's task goes to the coordinator's chat, not the board; the coordinator says what it took on.
        post("coordinator", "The task: polish the onboarding screens. Tighten the copy, fix Dynamic Type clipping, smooth the ring motion, keep the tests green.")
        post("coordinator", "Splitting this four ways. @designer owns motion and layout, @copy owns the words, @a11y owns Dynamic Type and VoiceOver, @tests keeps the suite green. Report with [done] when you finish.")
        post("coordinator", "@designer Smooth the ring orbit on slides 2 to 4: ease the chip handoff between rings and keep everything still with Reduce Motion. Work in #ui with me.",
             kind: .brief)
        post("coordinator", "@copy Rewrite each slide's headline in six words or fewer, sentence case, no em dashes. Post drafts here before you apply them.",
             kind: .brief)
        post("coordinator", "@a11y Fix clipping at the largest accessibility sizes on every slide and give each orbiting chip a VoiceOver label.",
             kind: .brief)
        post("coordinator", "@tests Run OnboardingTests and the snapshot suite after each change lands, and flag any regression to its owner.",
             kind: .brief)
        post("coordinator", "opened #ui: Onboarding visuals and motion", kind: .control, channel: "ui",
             control: .init(op: "open", channel: "ui", topic: "Onboarding visuals and motion", members: ["coordinator", "designer"]))
        post("coordinator", "opened #qa: Accessibility and tests", kind: .control, channel: "qa",
             control: .init(op: "open", channel: "qa", topic: "Accessibility and tests", members: ["a11y", "tests"]))
        post("designer", "Ring chips jump at the slide 2 to 3 boundary because two springs fight each other. Moving both rings onto one TimelineView clock.",
             channel: "ui")
        post("copy", "Drafts for @coordinator:\n1. Your Mac, in your pocket\n2. Answer from anywhere\n3. Private by default\n4. Pick your model")
        post("coordinator", "@copy #10 reads well. Ship 1 to 3; for 4 try \"Choose how it thinks\".")
        post("a11y", "The largest size clips the subtitle on slides 3 and 4. Switching those stacks to ViewThatFits. @tests heads-up, the layout tree changes.",
             channel: "qa")
        post("tests", "@a11y Got it. Holding the snapshot run until you land.", channel: "qa")
        post("designer", "One clock in. Chips hand off without a hitch now, and Reduce Motion holds both rings still. @coordinator [done] ring motion, in OnboardingView.swift.",
             channel: "ui")
        post("copy", "@coordinator [done] Headlines applied; slide 4 now reads \"Choose how it thinks\".")
        post("a11y", "VoiceOver labels on all 14 chips. Still checking slide 5 at the largest size.", channel: "qa")
        post("tests", "[stall] The snapshot suite wants the iPhone 17 simulator and this Mac only has iPhone 16 Pro. @coordinator switch device or install it?",
             channel: "qa")
        post("coordinator", "@tests Use iPhone 16 Pro for now and say so in the run. @monitor keep an eye on #qa.")
        post("monitor", "@#qa Nudge: @tests is unblocked by #18.", channel: "qa")
        post("tests", "Snapshots on iPhone 16 Pro: 41 passed, 2 changed (slides 3 and 4, expected from #12).", channel: "qa")
        post("a11y", "@coordinator [done] Largest sizes are clean on every slide and the labels are in. #16 is resolved.", channel: "qa")
        post("coordinator", "@designer One more: the last slide's glass mark pops in. Can it fade in with the ring?")
        post("aux", "a11y now runs on claude-code/claude-sonnet-4-5, switched from Aux", kind: .system)
        post("designer", "On it. Matching the ring's half-second glide.", channel: "ui")
        post("tests", "[quota] Codex usage is at 92% for the week. The next full run may stop partway.", channel: "qa")
        post("coordinator", "@all Nearly there. Left: the last slide's fade (@designer) and one more snapshot pass (@tests). Then I report back.")

        let since = { (minutes: Double) in (Date.now - minutes * 60).ISO8601Format() }
        let opus = #"{"provider": "claude-code", "modelId": "claude-opus-4-5"}"#
        let sonnet = #"{"provider": "claude-code", "modelId": "claude-sonnet-4-5"}"#
        let codex = #"{"provider": "openai-codex", "modelId": "gpt-5.2-codex"}"#
        let path = #""workspace": {"mode": "%@", "path": "/Users/demo/Code/field-notes"}"#
        let members = json("""
        [
          {"name": "coordinator", "role": "coordinator", "sessionId": "s3", "state": "waiting", "wakeMode": "mentions",
           "model": \(opus), "channels": ["main", "ui", "qa"], \(path.replacingOccurrences(of: "%@", with: "inherit")),
           "addedBy": "you", "lastReadSeq": \(seq), "lastPostSeq": 26, "waitSince": "\(since(1))",
           "createdAt": "\(start.ISO8601Format())", "killedAt": null, "now": "Waiting on two reports"},
          {"name": "designer", "role": "worker", "sessionId": "swarm-designer", "state": "working", "wakeMode": "mentions",
           "model": \(sonnet), "channels": ["ui"], \(path.replacingOccurrences(of: "%@", with: "share")),
           "addedBy": "coordinator", "lastReadSeq": \(seq), "lastPostSeq": 24, "waitSince": null,
           "createdAt": "\(start.ISO8601Format())", "now": "Fading the last slide"},
          {"name": "copy", "role": "worker", "sessionId": "swarm-copy", "state": "waiting", "wakeMode": "mentions",
           "model": \(codex), "channels": [], \(path.replacingOccurrences(of: "%@", with: "inherit")),
           "addedBy": "coordinator", "lastReadSeq": 23, "lastPostSeq": 15, "waitSince": "\(since(22))", "quotaPaused": true,
           "createdAt": "\(start.ISO8601Format())", "now": "Headlines shipped"},
          {"name": "a11y", "role": "worker", "sessionId": "swarm-a11y", "state": "waiting", "wakeMode": "mentions",
           "model": \(sonnet), "channels": ["qa"], \(path.replacingOccurrences(of: "%@", with: "inherit")),
           "addedBy": "coordinator", "lastReadSeq": \(seq), "lastPostSeq": 21, "waitSince": "\(since(9))",
           "createdAt": "\(start.ISO8601Format())", "now": "Largest sizes clean"},
          {"name": "tests", "role": "worker", "sessionId": "swarm-tests", "state": "working", "wakeMode": "mentions",
           "model": \(codex), "channels": ["qa"], \(path.replacingOccurrences(of: "%@", with: "branch")),
           "addedBy": "coordinator", "lastReadSeq": \(seq), "lastPostSeq": 25, "waitSince": null,
           "createdAt": "\(start.ISO8601Format())", "now": "Second snapshot pass"},
          {"name": "narrator", "role": "narrator", "sessionId": "swarm-narrator", "state": "waiting", "wakeMode": "anything",
           "model": \(sonnet), "channels": [], \(path.replacingOccurrences(of: "%@", with: "inherit")),
           "addedBy": "coordinator", "lastReadSeq": \(seq), "lastPostSeq": null, "waitSince": "\(since(1))",
           "createdAt": "\(start.ISO8601Format())"},
          {"name": "monitor", "role": "monitor", "sessionId": "swarm-monitor", "state": "waiting", "wakeMode": "anything",
           "model": \(sonnet), "channels": [], \(path.replacingOccurrences(of: "%@", with: "inherit")),
           "addedBy": "coordinator", "lastReadSeq": \(seq), "lastPostSeq": 19, "waitSince": "\(since(14))",
           "createdAt": "\(start.ISO8601Format())", "now": "Watching #qa"}
        ]
        """)
        let channels = json("""
        [
          {"name": "main", "topic": "Everyone", "creator": "coordinator", "subscribers": [], "archived": false},
          {"name": "ui", "topic": "Onboarding visuals and motion", "creator": "coordinator", "subscribers": ["coordinator", "designer"], "archived": false},
          {"name": "qa", "topic": "Accessibility and tests", "creator": "coordinator", "subscribers": ["a11y", "tests"], "archived": false}
        ]
        """)
        let view = json("""
        {
          "version": 1, "as_of_seq": 25, "updated_at": "\(since(1))",
          "headline": "Polishing onboarding; copy and accessibility done, motion and tests finishing.",
          "goal": {"title": "Polish the onboarding screens", "line": "Smoother motion, tighter words, nothing clipped"},
          "running_summary": "The designer is fading in the last slide while tests rerun snapshots on iPhone 16 Pro.",
          "phase": {"label": "Finishing", "index": 3, "total": 4},
          "progress": {"done": 3, "total": 5},
          "now": {"coordinator": "Waiting on two reports", "designer": "Fading the last slide", "copy": "Headlines shipped",
                  "a11y": "Largest sizes clean", "tests": "Second snapshot pass", "monitor": "Watching #qa"},
          "attention": [
            {"id": "att-quota", "kind": "quota", "severity": "medium", "title": "Codex is near its weekly limit",
             "why": "tests runs on Codex at 92% of the week; a full run may stop partway",
             "short": {"title": "Codex near its limit", "line": "92% of the week used by tests"},
             "refs": [{"seq": 25}, {"member": "tests"}],
             "actions": [{"type": "board_post", "target": 25, "label": "Jump to #25"}]},
            {"id": "att-device", "kind": "decision", "severity": "low", "title": "Snapshots run on iPhone 16 Pro, not 17",
             "why": "The coordinator chose the installed simulator; install iPhone 17 to match CI",
             "short": {"title": "Snapshot device differs", "line": "16 Pro stands in for 17"},
             "refs": [{"seq": 17}, {"seq": 18}],
             "actions": [{"type": "open_conv", "target": "coordinator", "label": "Open coordinator"}]},
            {"id": "att-snapshots", "kind": "review", "severity": "high", "title": "Two snapshots changed on purpose",
             "why": "Slides 3 and 4 moved to ViewThatFits; approve the new references",
             "short": {"title": "Approve two snapshots", "line": "Slides 3 and 4 changed by design"},
             "refs": [{"seq": 20}, {"seq": 12}]}
          ],
          "workstreams": [
            {"id": "ws-motion", "title": "Ring motion", "owners": ["designer"], "state": "active", "note": "Last slide fade",
             "short": {"title": "Motion nearly done", "line": "One fade left"}, "refs": [{"seq": 14}, {"seq": 22}]},
            {"id": "ws-copy", "title": "Headlines", "owners": ["copy"], "state": "done", "note": "Four headlines shipped",
             "short": {"title": "Headlines shipped", "line": "Slide 4 reworded"}, "refs": [{"seq": 15}]},
            {"id": "ws-a11y", "title": "Dynamic Type and VoiceOver", "owners": ["a11y"], "state": "done",
             "short": {"title": "Accessibility done", "line": "No clipping, 14 labels"}, "refs": [{"seq": 21}]},
            {"id": "ws-tests", "title": "Snapshot suite", "owners": ["tests"], "state": "review",
             "short": {"title": "Snapshots in review", "line": "41 passed, 2 changed"}, "refs": [{"seq": 20}]}
          ],
          "threads": [
            {"id": "t-feel", "title": "Feel", "goal": "Motion that never hitches", "now": "Fading the last slide",
             "workstreams": ["ws-motion"], "attention": []},
            {"id": "t-words", "title": "Words and access", "goal": "Clear at every size", "now": "Done",
             "workstreams": ["ws-copy", "ws-a11y"], "attention": []},
            {"id": "t-proof", "title": "Proof", "goal": "Green suite before reporting", "now": "Second pass running",
             "workstreams": ["ws-tests"], "attention": ["att-snapshots", "att-device", "att-quota"]}
          ],
          "milestones": [
            {"id": "m-ring", "text": "Rings share one clock", "refs": [{"seq": 14}]},
            {"id": "m-copy", "text": "Headlines applied", "refs": [{"seq": 15}]},
            {"id": "m-a11y", "text": "Largest sizes clean", "refs": [{"seq": 21}]}
          ],
          "risks": [{"id": "r-quota", "text": "Codex quota may cut the final run short", "refs": [{"seq": 25}]}]
        }
        """)
        let last = posts.last!
        var detailJSON: [String: JSONValue] = [
            "swarm": summaryJSON(id: swarmID, coordinator: "s3", title: "Polish the onboarding screens", start: start,
                                 updated: last.time ?? .now, head: seq, status: "working",
                                 counts: SwarmCounts(working: 2, waiting: 5), last: last),
            "members": members,
            "channels": channels,
            "view": view,
        ]
        #if DEBUG
        if UserDefaults.standard.bool(forKey: "AuxSwarmStoragePressureDemo") {
            detailJSON["storagePressure"] = ["availableGB": 3.4, "area": "aux"]
        }
        #endif
        let detail = SwarmDetail(json: .object(detailJSON))!
        return DemoSwarm(detail: detail, board: SwarmBoardPage(head: seq, messages: posts, hasEarlier: false))
    }

    // MARK: Finished and stopped

    private static var cacheSwarm: DemoSwarm {
        let start = Date.now - 26 * 3_600
        let posts = [
            SwarmMessage(seq: 1, agent: "coordinator", text: "The task: audit stale cache keys across the daemon and the relay.", time: start),
            SwarmMessage(seq: 2, agent: "coordinator", text: "@scan-1 @scan-2 split the key prefixes alphabetically and list anything unread for 30 days.",
                         time: start + 60, kind: .brief),
            SwarmMessage(seq: 3, agent: "scan-1", text: "@coordinator [done] 11 stale keys under a–m, list in #2's thread.", time: start + 900),
            SwarmMessage(seq: 4, agent: "scan-2", text: "@coordinator [done] 4 stale keys under n–z.", time: start + 1_020),
            SwarmMessage(seq: 5, agent: "coordinator", text: "[done] 15 stale keys found and removed behind a flag; report sent to you.", time: start + 1_400),
        ]
        let detail = SwarmDetail(json: [
            "swarm": summaryJSON(id: "swarm-cache", coordinator: "s-snoozed", title: "Audit stale cache keys", start: start,
                                 updated: start + 1_400, head: 5, status: "done",
                                 counts: SwarmCounts(waiting: 1, killed: 2), last: posts.last!),
            "members": json("""
            [
              {"name": "coordinator", "role": "coordinator", "sessionId": "s-snoozed", "state": "waiting",
               "model": {"provider": "openai-codex", "modelId": "gpt-5.2-codex"}, "channels": ["main"], "lastPostSeq": 5},
              {"name": "scan-1", "role": "worker", "sessionId": "swarm-scan-1", "state": "killed",
               "model": {"provider": "openai-codex", "modelId": "gpt-5.2-codex"}, "lastPostSeq": 3, "now": null},
              {"name": "scan-2", "role": "worker", "sessionId": "swarm-scan-2", "state": "killed",
               "model": {"provider": "openai-codex", "modelId": "gpt-5.2-codex"}, "lastPostSeq": 4, "now": null}
            ]
            """),
            "channels": json(#"[{"name": "main", "topic": "Everyone", "subscribers": []}]"#),
            "view": .null,
        ])!
        return DemoSwarm(detail: detail, board: SwarmBoardPage(head: 5, messages: posts, hasEarlier: false))
    }

    private static var paletteSwarm: DemoSwarm {
        let start = Date.now - 3 * 3_600
        let posts = [
            SwarmMessage(seq: 1, agent: "coordinator", text: "The task: migrate the dark palette tokens to the new ramp.", time: start),
            SwarmMessage(seq: 2, agent: "coordinator", text: "@tokens Move every dark token to the new ramp and keep 4.5:1.", time: start + 40, kind: .brief),
            SwarmMessage(seq: 3, agent: "tokens", text: "[error] The contrast test crashed on a missing ramp step. @coordinator", time: start + 700),
        ]
        let detail = SwarmDetail(json: [
            "swarm": summaryJSON(id: "swarm-palette", coordinator: "s-settled", title: "Migrate dark palette tokens", start: start,
                                 updated: start + 700, head: 3, status: "stopped",
                                 counts: SwarmCounts(waiting: 1, stopped: 1), last: posts.last!),
            "members": json("""
            [
              {"name": "coordinator", "role": "coordinator", "sessionId": "s-settled", "state": "waiting",
               "model": {"provider": "claude-code", "modelId": "claude-opus-4-5"}, "channels": ["main"], "lastPostSeq": 2},
              {"name": "tokens", "role": "worker", "sessionId": "swarm-tokens", "state": "stopped",
               "model": {"provider": "claude-code", "modelId": "claude-sonnet-4-5"}, "lastPostSeq": 3, "now": "Stopped on a crash"}
            ]
            """),
            "channels": json(#"[{"name": "main", "topic": "Everyone", "subscribers": []}]"#),
        ])!
        return DemoSwarm(detail: detail, board: SwarmBoardPage(head: 3, messages: posts, hasEarlier: false))
    }

    // MARK: Archived

    private static var notesSwarm: DemoSwarm {
        let start = Date.now - 3 * 86_400
        let posts = [
            SwarmMessage(seq: 1, agent: "coordinator", text: "@writer Draft the 1.1 release notes from the merged pull requests, five bullets at most.",
                         time: start + 30, kind: .brief),
            SwarmMessage(seq: 2, agent: "writer", text: "@coordinator Draft is in notes/1.1.md. Holding for the pricing line.", time: start + 1_100),
            SwarmMessage(seq: 3, agent: "aux", text: "The swarm was archived from Aux", time: start + 2_000, kind: .system),
        ]
        let detail = SwarmDetail(json: [
            "swarm": summaryJSON(id: "swarm-notes", coordinator: "s-notes", title: "Draft the 1.1 release notes", start: start,
                                 updated: start + 2_000, head: 3, status: "stopped",
                                 counts: SwarmCounts(waiting: 1, stopped: 1), last: posts.last!, archivedAt: start + 2_000),
            "members": json("""
            [
              {"name": "coordinator", "role": "coordinator", "sessionId": "s-notes", "state": "waiting",
               "model": {"provider": "claude-code", "modelId": "claude-opus-4-5"}, "channels": ["main"], "lastPostSeq": 1},
              {"name": "writer", "role": "worker", "sessionId": "swarm-writer", "state": "stopped",
               "model": {"provider": "claude-code", "modelId": "claude-sonnet-4-5"}, "lastPostSeq": 2, "now": "Holding for pricing"}
            ]
            """),
            "channels": json(#"[{"name": "main", "topic": "Everyone", "subscribers": []}]"#),
        ])!
        return DemoSwarm(detail: detail, board: SwarmBoardPage(head: 3, messages: posts, hasEarlier: false))
    }

    private static func json(_ text: String) -> JSONValue {
        (try? JSONDecoder().decode(JSONValue.self, from: Data(text.utf8))) ?? .null
    }

    private static func summaryJSON(id: String, coordinator: String, title: String, start: Date, updated: Date, head: Int,
                                    status: String, counts: SwarmCounts, last: SwarmMessage, archivedAt: Date? = nil) -> JSONValue {
        let counts: JSONValue = [
            "working": .number(Double(counts.working)), "waiting": .number(Double(counts.waiting)),
            "stopped": .number(Double(counts.stopped)), "killed": .number(Double(counts.killed)), "total": .number(Double(counts.total)),
        ]
        return [
            "swarmId": .string(id), "coordinatorId": .string(coordinator), "title": .string(title),
            "cwd": "/Users/demo/Code/field-notes", "createdAt": .string(start.ISO8601Format()),
            "updatedAt": .string(updated.ISO8601Format()), "head": .number(Double(head)), "done": .bool(status == "done"),
            "status": .string(status), "counts": counts, "lastMessage": messageJSON(last),
            "stopped": .bool(status == "stopped"), "archivedAt": archivedAt.map { .string($0.ISO8601Format()) } ?? .null,
        ]
    }

    static func messageJSON(_ message: SwarmMessage) -> JSONValue {
        [
            "seq": .number(Double(message.seq)), "agent": .string(message.agent), "text": .string(message.text),
            "time": .string((message.time ?? .now).ISO8601Format()), "channel": .string(message.channel),
            "kind": .string(message.kind.raw), "mentions": .array(message.mentions.map { .string($0) }),
            "channelMentions": .array(message.channelMentions.map { .string($0) }), "all": .bool(message.all),
        ]
    }

    /// What the sample swarm says next while its board is open, so the live feed can be seen moving.
    static let swarmDrip: [(agent: String, text: String, channel: String)] = [
        ("designer", "@coordinator [done] The last slide's mark now fades in with the ring.", "ui"),
        ("tests", "Second pass: 43 passed on iPhone 16 Pro. @coordinator [done]", "qa"),
        ("coordinator", "@you [done] Onboarding is polished: motion, copy, accessibility and snapshots. Summary in my chat.", "main"),
    ]
}
