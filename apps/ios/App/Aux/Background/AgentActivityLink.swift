import AuxRemote
import Foundation

@MainActor
extension AppModel {
    var detachedLiveActivities: Set<AgentLiveActivities.Destination> {
        agentLiveActivities.tracked.filter { destination in
            guard case .mac(let account, let host, let chat) = destination, remote.account == account,
                  remote.hosts.contains(where: { $0.id == host && $0.state == .online }),
                  !agent.isViewingRemoteChat(chat, host: host) else { return false }
            if remote.host?.id == host, let listed = remote.session(chat), listed.parentID == nil { return false }
            return true
        }
    }

    func liveActivityInput(foreground: Bool) -> AgentLiveActivities.Input {
        var enabled = settings.liveActivities
        #if DEBUG
        if UserDefaults.standard.string(forKey: "AuxRemoteDemo") != nil,
           UserDefaults.standard.bool(forKey: "AuxLiveActivityDemo") { enabled = true }
        #endif
        guard enabled else {
            return .init(enabled: false, foreground: foreground, showTitle: false, selected: nil, followed: [], account: remote.user?.id)
        }
        return .init(enabled: true, foreground: foreground, showTitle: settings.liveActivityChatTitles,
                     selected: selectedLiveActivity(), followed: agentLiveActivities.tracked.compactMap(readLiveActivity),
                     account: remote.user?.id)
    }

    func selectedLiveActivity() -> AgentLiveActivities.Reading? {
        guard let chat = agent.chatID else { return nil }
        if agent.target == .phone { return readLiveActivity(.phone(chat: chat)) }
        if let account = remote.account, let host = remote.host?.id, agent.isViewingRemoteChat(chat, host: host) {
            return readLiveActivity(.mac(account: account, host: host, chat: chat))
        }
        return nil
    }

    private func readLiveActivity(_ destination: AgentLiveActivities.Destination) -> AgentLiveActivities.Reading? {
        switch destination {
        case .phone(let chat):
            let here = agent.target == .phone && agent.chatID == chat
            let phase: AgentRunActivity.Phase = if here && (agent.pendingQuestion != nil || agent.pendingApproval != nil) {
                .waiting
            } else if here && agent.isRunning {
                .working
            } else {
                .finished
            }
            let startedAt = agentLiveActivities.phoneStart(for: chat, active: phase.ongoing)
            return .init(destination: destination, title: here ? agent.chatTitle : "", phase: phase, startedAt: startedAt)
        case .mac(let account, let host, let chat):
            guard remote.account == account else {
                return remote.hasLoaded ? nil : .init(destination: destination, title: "", phase: .stale)
            }
            guard remote.hosts.contains(where: { $0.id == host && $0.state == .online }) else {
                return .init(destination: destination, title: "", phase: .stale)
            }
            let visible = agent.isViewingRemoteChat(chat, host: host)
            guard let session = visible ? agent.remoteSession : remote.activitySession(chat, host: host) else {
                return .init(destination: destination, title: "", phase: .stale)
            }
            let phase: AgentRunActivity.Phase = if session.status == .suspended || (visible && agent.pendingSuspension != nil) {
                .waiting
            } else if session.status == .running || (visible && agent.isRunning) {
                .working
            } else if session.status.isSettled {
                .finished
            } else {
                .stale
            }
            let currentMac = remote.host?.id == host
            let existingStart = agentLiveActivities.startedAt(for: destination)
            let recordedStart = session.status == .running || session.status == .suspended ? session.latestRunAt : nil
            let startedAt = existingStart ?? recordedStart ?? (visible ? agent.remoteWorkingSince : nil)
            return .init(destination: destination, title: session.ephemeral ? "" : session.displayTitle, phase: phase,
                         startedAt: startedAt, canRequestPush: !session.ephemeral && !remote.isDemo && currentMac
                            && remote.features.contains(.liveActivityStage),
                         supportsConcurrentPush: currentMac && remote.features.contains(.concurrentLiveActivities),
                         provider: session.model?.provider)
        }
    }

    func openLiveActivity(_ id: UUID) async {
        guard settings.liveActivities, let destination = agentLiveActivities.destination(for: id) else { return }
        switch destination {
        case .phone(let chat):
            let current = agent.target == .phone && agent.chatID == chat
            guard current || localChats.contains(where: { $0.id == chat }) else { return }
            if presentedTabID != nil { hideBrowser() }
            if !current, let entry = localChats.first(where: { $0.id == chat }) { agent.openLocal(entry) }
            showChat(chatID: chat)
        case .mac(let account, let host, let chat):
            await remote.openChat(chat, host: host, requiredAccount: account)
        }
    }
}
