import AuxRemote
import Foundation

enum RunAnnouncementMode: String, Codable, CaseIterable, Identifiable {
    case status, replies, tools

    var id: Self { self }

    var title: String {
        switch self {
        case .status: "Status Only"
        case .replies: "Completed Replies"
        case .tools: "Tool Updates"
        }
    }
}

/// Chooses a single announcement from a visible chat's state changes. Streaming text is never announced.
struct RunAnnouncements {
    struct Scope: Equatable {
        let chat: String
        let target: AgentTarget
        let account: String?
        let mac: String?
    }

    enum DecisionKind: Equatable {
        case approval, question, confirmation, secret, other

        var message: String {
            switch self {
            case .approval: "Approval requested."
            case .question: "The agent has a question."
            case .confirmation: "The agent is waiting for confirmation."
            case .secret: "Secret requested privately."
            case .other: "The agent is waiting for you."
            }
        }
    }

    struct Decision: Equatable {
        let id: String
        let kind: DecisionKind
    }

    struct Entry: Equatable {
        let id: String
        let text: String
    }

    enum Outcome: Equatable {
        case finished, stopped, failed

        var message: String {
            switch self {
            case .finished: "Agent finished."
            case .stopped: "Agent stopped."
            case .failed: "Agent stopped with an error."
            }
        }
    }

    struct Snapshot: Equatable {
        let scope: Scope
        let running: Bool
        var decision: Decision?
        var independentQuestion: String?
        var reply: Entry?
        var tool: Entry?
        var outcome = Outcome.finished
    }

    struct Spoken: Equatable {
        let text: String
        var urgent = false
    }

    private var previous: Snapshot?
    private var lastToolTime = -Double.infinity
    private var lastToolID: String?

    mutating func next(_ snapshot: Snapshot?, mode: RunAnnouncementMode, now: TimeInterval) -> Spoken? {
        guard let snapshot else {
            self = Self()
            return nil
        }
        let last = previous?.scope == snapshot.scope ? previous : nil
        previous = snapshot
        if last == nil || (snapshot.running && last?.running != true) {
            lastToolTime = now
            lastToolID = nil
        }

        if let decision = snapshot.decision, last?.decision != decision {
            return Spoken(text: decision.kind.message, urgent: true)
        }
        if let question = snapshot.independentQuestion, last?.independentQuestion != question {
            return Spoken(text: DecisionKind.question.message, urgent: true)
        }
        if snapshot.decision != nil { return nil }
        if snapshot.running {
            if last?.decision != nil { return Spoken(text: "Agent resumed.") }
            if last?.running != true { return Spoken(text: "Agent working.") }
            guard mode == .tools, let tool = snapshot.tool, last?.tool != tool,
                  tool.id != lastToolID, now - lastToolTime >= 8 else { return nil }
            lastToolTime = now
            lastToolID = tool.id
            return Spoken(text: tool.text)
        }

        guard last?.running == true else { return nil }
        if mode == .replies, snapshot.outcome == .finished, let reply = snapshot.reply, last?.reply?.id != reply.id {
            return Spoken(text: reply.text)
        }
        return Spoken(text: snapshot.outcome.message)
    }
}

@MainActor
extension AgentStore {
    func announcementSnapshot(mode: RunAnnouncementMode, account: String?, mac: String?) -> RunAnnouncements.Snapshot? {
        guard let chatID else { return nil }
        if target == .mac, remoteSession != nil {
            guard usesRemote, let mac, isViewingRemoteChat(chatID, host: mac) else { return nil }
        }
        let scope = RunAnnouncements.Scope(chat: chatID, target: target,
                                           account: target == .mac ? account : nil, mac: target == .mac ? mac : nil)
        let decision: RunAnnouncements.Decision?
        if let suspension = pendingSuspension {
            let kind: RunAnnouncements.DecisionKind = switch suspension.kind {
            case .approval: .approval
            case .question: .question
            case .confirmation: .confirmation
            case .secretRequest: .secret
            case .other: .other
            }
            decision = .init(id: suspension.id, kind: kind)
        } else if let approval = pendingApproval {
            decision = .init(id: approval.id, kind: .approval)
        } else if let question = pendingQuestion {
            decision = .init(id: question.id, kind: .question)
        } else {
            decision = nil
        }

        let lastReply = messages.last { $0.role == .assistant }
        let outcome: RunAnnouncements.Outcome = if lastReply?.error != nil || remoteSession?.status == .errored {
            .failed
        } else if localStopped || remoteSession?.status == .aborted || remoteSession?.status == .interrupted {
            .stopped
        } else {
            .finished
        }
        let independent = activeProviderQuestions.last(where: { $0.status == .pending })?.id
        var snapshot = RunAnnouncements.Snapshot(scope: scope, running: isRunning, decision: decision,
                                                 independentQuestion: independent, outcome: outcome)
        if mode == .replies, !isRunning, let lastReply, !lastReply.isStreaming, lastReply.error == nil,
           let text = Self.preview(of: lastReply.text, limit: lastReply.text.count).nilIfEmpty {
            snapshot.reply = .init(id: lastReply.id, text: text)
        }
        if mode == .tools, isRunning, decision == nil {
            if let step = lastReply?.steps.last(where: { $0.name != DisplayMessage.Step.note }) {
                let text = Self.preview(of: step.summary.isEmpty ? step.name : step.summary, limit: 100)
                if !text.isEmpty { snapshot.tool = .init(id: step.id, text: text) }
            } else if !activity.isEmpty, activity != "Thinking" {
                let text = Self.preview(of: activity, limit: 100)
                if !text.isEmpty { snapshot.tool = .init(id: text, text: text) }
            }
        }
        return snapshot
    }
}
