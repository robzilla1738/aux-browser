import AuxRemote
import SwiftUI

/// What a message typed while a Mac chat works does: folds into the run after its current step (steer, the default),
/// or waits for the run to end (queue). The desktop's follow-up setting has the same two.
enum ChatFollowUp {
    case steer, queue
}

/// The open chat's actions that reach past the chat itself: its held messages, leaving it with Undo, and comparing
/// models on its first message.
extension AppModel {
    /// How long an Undo toast's action can still be taken back: just past the toast itself.
    static let undoWindow = Duration.seconds(5.5)

    // MARK: Held messages

    /// What waits to go into the open chat: the Mac's steering and queued messages, and one queued on this device.
    var heldInOpenChat: [ChatHeldItem] {
        var items = agent.macHeldMessages.map(ChatHeldItem.mac)
        if let queued = agent.queuedPrompt { items.append(.phone(queued)) }
        return items
    }

    /// Takes a held message out of the queue.
    func removeHeld(_ message: RemoteHeldMessage) async {
        await changeHeld(message) { client, session, host in
            try await client.removeQueuedMessage(message, in: session, host: host)
        } locally: { $0.removeAll { $0.timestamp == message.timestamp } }
    }

    /// Rewrites a held message before it goes.
    func editHeld(_ message: RemoteHeldMessage, to text: String) async {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text != message.text else { return }
        await changeHeld(message) { client, session, host in
            try await client.updateQueuedMessage(message, text: text, in: session, host: host)
        } locally: { held in
            if let index = held.firstIndex(where: { $0.timestamp == message.timestamp }) {
                held[index] = RemoteHeldMessage(kind: message.kind, text: text, timestamp: message.timestamp)
            }
        }
    }

    /// Moves a queued message up or down one place.
    func moveHeld(_ message: RemoteHeldMessage, by offset: Int) async {
        let queue = agent.macHeldMessages.filter { $0.kind == message.kind }
        guard let move = Self.moving(message, by: offset, in: queue) else { return }
        await changeHeld(message) { client, session, host in
            try await client.moveQueuedMessage(message, before: move.before, in: session, host: host)
        } locally: { held in
            held = held.filter { $0.kind != message.kind } + move.queue
        }
    }

    /// The queue with a message moved `offset` places, and the message it then goes before (nil at the end), as the
    /// Mac's move takes it; nil when it can't move that far.
    static func moving(_ message: RemoteHeldMessage, by offset: Int, in queue: [RemoteHeldMessage])
        -> (queue: [RemoteHeldMessage], before: RemoteHeldMessage?)? {
        guard offset != 0, let from = queue.firstIndex(of: message), queue.indices.contains(from + offset) else { return nil }
        var moved = queue
        moved.move(fromOffsets: [from], toOffset: offset > 0 ? from + offset + 1 : from + offset)
        let to = from + offset
        return (moved, moved.indices.contains(to + 1) ? moved[to + 1] : nil)
    }

    /// Sends a held message now: it leaves the queue and goes into the run after its current step, or starts one.
    func sendHeldNow(_ message: RemoteHeldMessage) async {
        await removeHeld(message)
        guard !agent.macHeldMessages.contains(message) else { return }
        agent.send(message.text)
    }

    private func changeHeld(_ message: RemoteHeldMessage,
                            remotely: (RemoteControl, String, String) async throws -> RemoteSession?,
                            locally: (inout [RemoteHeldMessage]) -> Void) async {
        guard let session = agent.remoteSession, let host = remote.host?.id else { return }
        Haptics.tick()
        if remote.isDemo {
            var record = session
            locally(&record.heldMessages)
            agent.remoteRecordArrived(record, host: host)
            return
        }
        do {
            if let record = try await remotely(remote.client, session.id, host) {
                agent.remoteRecordArrived(record, host: host)
            }
        } catch is CancellationError {
        } catch {
            Haptics.error()
            showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }

    // MARK: Leaving a chat

    /// Archives the open Mac chat and goes back to the list; the toast's Undo brings it back.
    func archiveOpenChat() {
        guard let session = agent.remoteSession else { return }
        closeChat()
        remote.archive(remote.session(session.id) ?? session)
    }

    /// Deletes the open chat, on the Mac or this device, and goes back to the list. The toast's Undo puts it back; the
    /// Mac deletes it once the toast has gone.
    func deleteOpenChat() {
        if agent.target == .mac, let session = agent.remoteSession {
            closeChat()
            remote.delete(remote.session(session.id) ?? session)
            return
        }
        guard let id = agent.chatID, let chat = localChats.first(where: { $0.id == id }) else { return }
        Haptics.close()
        closeChat()
        deleteChat(id)
        showToast("trash", "Chat deleted") { [weak self] in self?.upsertChat(chat) }
        // Its unsent draft goes with it once Undo can no longer bring the chat back.
        Task { [weak self] in
            try? await Task.sleep(for: Self.undoWindow)
            guard let self, !localChats.contains(where: { $0.id == id }) else { return }
            agent.deleteLocalDraft(for: id)
        }
    }

    // MARK: Compare

    /// Sends one first message to several models, a chat each on the Mac, and opens the first.
    func startCompare(_ text: String, models: [RemoteModelSelection]) async -> Bool {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, models.count >= 2, let host = remote.host?.id else { return false }
        let choice = remote.newChatRequest
        do {
            let started = try await remote.client.compare(host: host, text: text, models: models, projectID: choice.projectID,
                                                          permissionMode: choice.access, planMode: choice.planMode)
            Haptics.success()
            await remote.refresh()
            if let first = started.started.first {
                var session = remote.session(first)
                if session == nil { session = try? await remote.client.session(first, host: host) }
                if let session {
                    agent.draft = ""
                    await agent.openRemote(session)
                }
            }
            let failed = started.chats.filter { $0.sessionID == nil }.count
            showToast("square.split.2x1", failed == 0 ? "Comparing \(started.started.count) models"
                      : "Comparing \(started.started.count) models; \(failed) didn’t start")
            return true
        } catch is CancellationError {
            return false
        } catch {
            Haptics.error()
            let reason = (error as? RemoteError)?.isUnsupported == true ? "Update Aux on your Mac to compare models from here." : error.localizedDescription
            showToast("exclamationmark.triangle", reason)
            return false
        }
    }
}

/// One message waiting to go into the open chat: held by the Mac, or queued on this device while its agent works.
enum ChatHeldItem: Identifiable, Equatable {
    case mac(RemoteHeldMessage)
    case phone(String)

    var id: String {
        switch self {
        case .mac(let message): "mac-\(message.timestamp)"
        case .phone: "phone"
        }
    }

    var text: String {
        switch self {
        case .mac(let message): message.text
        case .phone(let text): text
        }
    }
}
