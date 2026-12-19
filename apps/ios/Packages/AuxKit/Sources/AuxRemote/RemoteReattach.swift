import CryptoKit
import Foundation
import Synchronization

/// A version 3 session that lost its transport continues on a new one in one round trip, with the same traffic keys and
/// counters that only move forward (the Mac's apps/daemon/src/remote/reattach.ts). The session ID and reattach key come
/// from the handshake's confirmation key, so only the two ends of that session have them; nothing of it is ever stored.
enum RemoteReattach {
    /// What a Mac lists in `remoteControl.status`, and a relay in its answer to the `/v2` upgrade, when it takes a reattach.
    static let feature = "sealed-reattach-v1"
    /// How long the Mac keeps a session whose transport ended (`REATTACH_PARK_MS`); a ticket older than this is not tried.
    static let window: Duration = .seconds(600)
    /// Long enough for one round trip on any route the phone would reattach over; a full handshake follows on a timeout.
    static let timeout: TimeInterval = 4
    private static let domain = Data("Aux remote reattach v3\0".utf8)

    struct Key: Sendable {
        let sid: String
        let key: SymmetricKey
    }

    /// HKDF-SHA256 over the confirmation key, salted with the handshake's salt (SHA-256 of both hellos): a 16-byte ID that
    /// crosses the relay in the clear, then the 32-byte key that proves it.
    static func derive(confirmation: SymmetricKey, salt: Data) -> Key {
        let material = HKDF<SHA256>.deriveKey(inputKeyMaterial: confirmation, salt: salt, info: Data("aux remote v3 reattach".utf8),
                                              outputByteCount: 48)
        return material.withUnsafeBytes { bytes in
            Key(sid: Data(bytes[0..<16]).base64URL, key: SymmetricKey(data: UnsafeRawBufferPointer(rebasing: bytes[16..<48])))
        }
    }

    struct Claim: Equatable { let sid: String; let nonce: String; let sent: UInt64; let received: UInt64 }
    struct Answer: Equatable { let nonce: String; let sent: UInt64; let received: UInt64 }

    /// What a proof covers: the Mac, the device, the account, the session, both nonces and every counter either side states.
    static func transcript(client: Bool, hostID: String, deviceID: String, accountID: UInt64, claim: Claim, answer: Answer? = nil) -> Data {
        var data = domain
        data.append(client ? 1 : 2)
        func sized(_ bytes: Data) {
            data.append(contentsOf: withUnsafeBytes(of: UInt32(bytes.count).bigEndian, Array.init))
            data.append(bytes)
        }
        func integer(_ value: UInt64) { data.append(contentsOf: withUnsafeBytes(of: value.bigEndian, Array.init)) }
        sized(Data(hostID.utf8))
        sized(Data(deviceID.utf8))
        integer(accountID)
        sized(Data(base64URL: claim.sid) ?? Data())
        sized(Data(base64URL: claim.nonce) ?? Data())
        integer(claim.sent)
        integer(claim.received)
        if let answer {
            sized(Data(base64URL: answer.nonce) ?? Data())
            integer(answer.sent)
            integer(answer.received)
        }
        return data
    }

    static func proof(_ key: SymmetricKey, client: Bool, hostID: String, deviceID: String, accountID: UInt64, claim: Claim, answer: Answer? = nil) -> Data {
        Data(HMAC<SHA256>.authenticationCode(for: transcript(client: client, hostID: hostID, deviceID: deviceID, accountID: accountID,
                                                             claim: claim, answer: answer), using: key))
    }
}

/// What the phone keeps of a version 3 session to reattach it, in memory only: its keys, the counters it reached, and the
/// pairing it was made under. A ticket is spent by the one reattach that takes it.
struct RemoteReattachTicket: Sendable {
    let reattach: RemoteReattach.Key
    let sendKey: SymmetricKey
    let receiveKey: SymmetricKey
    /// The counter the phone's next sealed frame would use, and the one the Mac's next frame would.
    let sent: UInt64
    let received: UInt64
    let host: RemotePairedHost
    let phoneID: String
    let parkedAt: ContinuousClock.Instant

    var expired: Bool { .now - parkedAt >= RemoteReattach.window }
}

/// One ticket for one reattach: whichever route asks first takes it, so two routes racing never both state the same counters.
final class RemoteReattachSource: Sendable {
    private let source: Mutex<(@Sendable () async -> RemoteReattachTicket?)?>
    init(_ take: @escaping @Sendable () async -> RemoteReattachTicket?) { source = Mutex(take) }
    func take() async -> RemoteReattachTicket? {
        guard let take = source.withLock({ value -> (@Sendable () async -> RemoteReattachTicket?)? in defer { value = nil }; return value }) else { return nil }
        return await take()
    }
}
