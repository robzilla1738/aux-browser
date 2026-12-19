import AuxRemote
import Foundation

extension RemoteSuspension {
    /// A question's answer typed or picked on its alert, as the card would send it: an option's number or its label picks
    /// that option, anything else is the person's own words. Only a single question is answered this way; several need
    /// the card.
    func alertAnswer(_ reply: String) -> RemoteSuspensionResponse? {
        let text = reply.trimmingCharacters(in: .whitespacesAndNewlines)
        guard kind == .question, questions.count == 1, let question = questions.first else { return nil }
        if question.secret {
            return reply.isEmpty ? nil : .answersWithEvidence([.init(header: question.header, answer: reply,
                                                                       selectedIndices: question.options.isEmpty ? nil : [])])
        }
        guard !text.isEmpty else { return nil }
        let labels = question.options.map(\.label)
        let matches = labels.indices.filter { labels[$0].compare(text, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame }
        let picked = Int(text).flatMap { $0 > 0 && $0 <= labels.count ? $0 - 1 : nil }
            ?? (matches.count == 1 ? matches.first : nil)
        guard let picked else {
            return .answersWithEvidence([.init(header: question.header, answer: reply,
                                               selectedIndices: labels.isEmpty ? nil : [])])
        }
        return .answersWithEvidence([.init(header: question.header, answer: labels[picked], selectedIndices: [question.options[picked].originalIndex ?? picked])])
    }
}

@MainActor
extension AgentStore {
    /// An answer from an alert for the chat open here: the Mac chat's question, or this device's agent asking.
    func answerFromAlert(_ suspensionID: String?, reply: String) {
        guard let suspensionID else { return answer(reply) }
        guard let suspension = pendingSuspension, suspension.id == suspensionID, let response = suspension.alertAnswer(reply) else { return }
        respond(to: suspension, with: response)
    }
}

@MainActor
extension AppModel {
    /// A Mac chat's question answered from its alert without opening the chat, the way `RemoteStore.answer` answers an
    /// approval: the chat on screen answers through its own card; otherwise the Mac is asked for the chat's current
    /// question first, so one already answered elsewhere isn't answered twice. True once the Mac has the answer.
    func answerQuestion(_ suspensionID: String, in sessionID: String, host: String, reply: String) async -> Bool {
        if remote.isDemo {
            guard var session = remote.session(sessionID), let suspension = session.suspension, suspension.id == suspensionID,
                  suspension.alertAnswer(reply) != nil else { return false }
            session.suspension = nil
            session.status = .running
            remote.upsert(session)
            return true
        }
        await remote.start()
        if agent.isViewingRemoteChat(sessionID, host: host), agent.pendingSuspension?.id == suspensionID {
            agent.answerFromAlert(suspensionID, reply: reply)
            return true
        }
        do {
            let session = try await remote.client.session(sessionID, host: host)
            guard let suspension = session.suspension, suspension.id == suspensionID, suspension.isOpen else { return false }
            guard let response = suspension.alertAnswer(reply) else {
                Notifier.shared.post(id: "agent.\(sessionID).unanswered", title: session.displayTitle,
                                     body: "This has more than one question. Open the chat to answer them.",
                                     category: .question, info: ["sessionId": sessionID, "host": host])
                return false
            }
            try await remote.client.resolve(suspension, in: sessionID, host: host, with: response)
            var answered = session
            answered.suspension?.isOpen = false
            answered.status = .running
            remote.upsert(answered, host: host)
            Notifier.shared.cancelCardAlerts(forMacChat: sessionID)
            return true
        } catch let error as RemoteError where error.code == "NOT_FOUND" || error.code == "CONFLICT" {
            return false
        } catch {
            Notifier.shared.post(id: "agent.\(sessionID).unanswered", title: "Couldn’t answer your Mac", body: "Open the chat to answer it there.",
                                 category: .question, info: ["sessionId": sessionID, "host": host])
            return false
        }
    }
}
