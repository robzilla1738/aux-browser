import AuxCore
#if DEBUG && targetEnvironment(simulator)
import AuxRemote
import Foundation
import OSLog

@MainActor
struct MacChatTimingFixture: Decodable {
    let apiPort: UInt16
    let token: String
    let hostID: UUID
    let invitation: URL?

    static let active: Self? = {
        guard let config = ProcessInfo.processInfo.environment["AUX_MAC_CHAT_TIMING"] else { return nil }
        do { return try JSONDecoder().decode(Self.self, from: Data(config.utf8)) }
        catch { preconditionFailure("Invalid Mac chat timing fixture configuration") }
    }()

    private var endpoint: URL { URL(string: "http://127.0.0.1:\(apiPort)")! }
    private var account: String { hostID.uuidString.lowercased() }

    func makeStore() -> RemoteStore {
        let user = RemoteUser(id: account, email: "mac-chat-timing@example.test")
        let credentials = RemoteCredentials(user: user, accessToken: token, refreshToken: token,
                                            expiresAt: .now.addingTimeInterval(3600))
        let client = RemoteControl(endpoints: .init(api: endpoint, relay: endpoint),
                                   store: MemoryRemoteCredentialStore(credentials),
                                   pairStore: RemotePairStore(service: "\(AuxIdentity.namespace).mac-chat-timing.\(account)"),
                                   session: URLSession(configuration: .ephemeral))
        return RemoteStore(client: client)
    }

    // Asking for notification permission deactivates the scene, cancels its task and
    // re-enters it on return. The invitation and pairing report are single-use.
    private static var pairing: Task<Void, Never>?

    func pair(_ url: URL, client: RemoteControl) async {
        if let pairing = Self.pairing {
            await pairing.value
            return
        }
        let pairing = Task { await completePairing(url, client: client) }
        Self.pairing = pairing
        await pairing.value
    }

    private func completePairing(_ url: URL, client: RemoteControl) async {
        var request = URLRequest(url: endpoint.appending(path: "/fixture/paired"), timeoutInterval: 5)
        request.httpMethod = "POST"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        do {
            let invitation = try RemotePairingInvitation(url: url)
            guard invitation.addresses == ["127.0.0.1"] else { throw RemoteSealError.invalidInvitation }
            try await client.pairPrivateConnection(invitation, cloudHostID: account, phoneName: "Chat Timing iPhone")
            // As a real sign-in does (RemoteStore.enableAlerts(ask: true)), so the Mac's alerts can show.
            await Notifier.shared.requestIfNeeded()
            request.httpBody = Data("paired".utf8)
        } catch {
            request.httpBody = Data(error.localizedDescription.utf8)
        }
        do { _ = try await URLSession.shared.data(for: request) }
        catch { Logger(subsystem: "\(AuxIdentity.namespace).ios", category: "ChatTiming").error("Could not report fixture pairing") }
    }
}
#endif

import Foundation

/// When Aux did each thing that ends a timed step, by the wall clock the simulator shares with its Mac, so the speed
/// harness (tools/ios-metrics.mjs) reads the app's own time rather than how quickly it could sample the screen:
/// `process` (when this process started), `init` and `model` (the app's init began and its model was made), `frame` (the first frame laid out), `restored` (this device's copy of the
/// Mac read), `rows` (the Mac's chat list drawn), `open` (a chat asked for) and `drawn` (that chat's messages drawn). One JSON line each in tmp/aux-speed-marks.jsonl. Only under the timing fixture.
@MainActor
enum SpeedMarks {
    private static let file: URL? = {
        #if DEBUG && targetEnvironment(simulator)
        guard MacChatTimingFixture.active != nil else { return nil }
        let file = URL.temporaryDirectory.appending(path: "aux-speed-marks.jsonl")
        var info = kinfo_proc(), size = MemoryLayout<kinfo_proc>.stride
        var name: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        if sysctl(&name, 4, &info, &size, nil, 0) == 0 {
            let started = info.kp_proc.p_un.__p_starttime
            append(["mark": "process", "at": Double(started.tv_sec) * 1000 + Double(started.tv_usec) / 1000], to: file)
        }
        return file
        #else
        return nil
        #endif
    }()
    private static var marked: Set<String> = []
    private static var opened: String?

    static func launched() { once("init") }
    static func modelled() { once("model") }
    static func frame() { once("frame") }
    static func restored() { once("restored") }
    static func rows() { once("rows") }

    private static func once(_ mark: String) {
        guard let file, marked.insert(mark).inserted else { return }
        append(["mark": mark, "at": Date.now.timeIntervalSince1970 * 1000], to: file)
    }

    static func open(_ chat: String) {
        guard let file else { return }
        opened = chat
        append(["mark": "open", "chat": chat, "at": Date.now.timeIntervalSince1970 * 1000], to: file)
    }

    static func drawn(_ chat: String?) {
        guard let file, let chat, opened == chat else { return }
        opened = nil
        append(["mark": "drawn", "chat": chat, "at": Date.now.timeIntervalSince1970 * 1000], to: file)
    }

    private static func append(_ mark: [String: Any], to file: URL) {
        guard var line = try? JSONSerialization.data(withJSONObject: mark) else { return }
        line.append(0x0A)
        guard let handle = try? FileHandle(forWritingTo: file) else {
            try? line.write(to: file)
            return
        }
        defer { try? handle.close() }
        _ = try? handle.seekToEnd()
        try? handle.write(contentsOf: line)
    }
}
