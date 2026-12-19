// A p256_v1 installation's post-quantum successor is one create-only
// Data Protection Keychain item beside the installation's four rows: a pq_v1 authority (Secure Enclave on macOS 26, else
// software seeds) wrapping the SAME root, so every key derived from the root (tokens, sync, inbox, sealed state) is unchanged.
// It is written once, read back and never changed or deleted; the four rows stay as they are.
//
// Two uses. Toward the Aux service, each account session moves to it by the service's rebind, signed by both authorities
// (`identity-sign`); until then a session keeps the primary's identity. Locally, an Aux launch after the one that wrote it uses
// it for everything the installation key does on this Mac. Not the launch that wrote it: the browser holds the key it read at
// start for its DevTools connection, and a daemon it relaunches must keep answering with that key. So the choice is made from a
// read of the item that answers, at the first use, never from one that cannot: a Keychain or Secure Enclave error decides
// nothing and answers unavailable, as an installation row that cannot be read does, and the next use reads again.
import CryptoKit
import Darwin
import Foundation
import Security

enum AuxSuccessionError: Error { case unavailable, invalid, changed }
enum AuxSuccessionRead { case absent, bytes(Data), unavailable }

/** The Keychain item's reads and its one create-only write. The real one is the Data Protection Keychain; tests give a fixture. */
struct AuxSuccessionKeychain {
    let read: (_ service: String, _ account: String, _ accessGroup: String) -> AuxSuccessionRead
    let add: (_ service: String, _ account: String, _ accessGroup: String, _ data: Data) -> OSStatus

    static let dataProtection = AuxSuccessionKeychain(read: { service, account, group in
        var result: CFTypeRef?
        let status = SecItemCopyMatching(AuxKeychainPlacement.place([kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service, kSecAttrAccount as String: account,
            kSecUseAuthenticationUI as String: kSecUseAuthenticationUIFail, kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne], accessGroup: group) as CFDictionary, &result)
        if status == errSecItemNotFound { return .absent }
        guard status == errSecSuccess, let data = result as? Data else { return .unavailable }
        return .bytes(data)
    }, add: { service, account, group, data in
        SecItemAdd(AuxKeychainPlacement.place([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
            kSecAttrAccount as String: account, kSecUseAuthenticationUI as String: kSecUseAuthenticationUIFail,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, kSecValueData as String: data],
            accessGroup: group) as CFDictionary, nil)
    })
}

final class AuxInstallationSuccession {
    static let format = "aux.install.successor.v1"
    static let maximumBytes = 65_536
    private let primary: AuxCapturedCommandAuthority
    private let service: String, account: String, accessGroup: String
    private let keychain: AuxSuccessionKeychain
    private let kind: FreshAuthorityKind
    private let launch: String
    private let lock = NSLock()
    private var read = false
    private var held: AuxCapturedCommandAuthority?
    private var chosen: AuxCapturedCommandAuthority?

    /** The successor when an earlier Aux launch wrote it: the authority this Mac uses locally. Nil: the primary. */
    func local() throws -> AuxCapturedCommandAuthority? { lock.lock(); defer { lock.unlock() }; try settle(); return chosen }
    /** The successor, once written (by this launch or an earlier one). */
    func successor() throws -> AuxCapturedCommandAuthority? { lock.lock(); defer { lock.unlock() }; try settle(); return held }

    /** For a p256_v1 primary, its succession; nil for any other (a pq_v1 home needs none). Nothing is read until it is used. */
    static func attach(primary: AuxCapturedCommandAuthority, scope: String, accessGroup: String,
                       keychain: AuxSuccessionKeychain = .dataProtection, kind: FreshAuthorityKind = AuxFreshInstallationFactory.currentHost,
                       launch: String = currentLaunch()) -> AuxInstallationSuccession? {
        guard primary.scheme == "p256_v1" else { return nil }
        return AuxInstallationSuccession(primary: primary, scope: scope, accessGroup: accessGroup, keychain: keychain, kind: kind, launch: launch)
    }

    private init(primary: AuxCapturedCommandAuthority, scope: String, accessGroup: String, keychain: AuxSuccessionKeychain,
                 kind: FreshAuthorityKind, launch: String) {
        self.primary = primary; self.keychain = keychain; self.kind = kind; self.launch = launch
        service = "aux.\(scope).installation.successor.v1"; account = service + ".bundle"; self.accessGroup = accessGroup
    }

    /** Reads the item once it answers, and keeps what it said for this process. Caller holds the lock. */
    private func settle() throws {
        if read { return }
        let found = try load()
        held = found?.authority
        chosen = found.flatMap { $0.launch == launch ? nil : $0.authority }
        read = true
    }
    /** The item as this installation's successor; nil when there is none, or what is there is not one (never used, on any read
     * alike). Throws only when it cannot be told now. */
    private func load() throws -> (authority: AuxCapturedCommandAuthority, launch: String)? {
        do { return try Self.decode(keychain.read(service, account, accessGroup), primary: primary) }
        catch AuxSuccessionError.unavailable { throw AuxSuccessionError.unavailable }
        catch { return nil }
    }

    /** Makes the successor unless it exists: new keys wrapping the primary's root, checked to open to it and to sign, then added
     * create-only and read back. Another daemon of this home may add it first; theirs is the one kept. */
    func prepare() throws {
        lock.lock(); defer { lock.unlock() }
        try settle()
        if held != nil { return }
        if let found = try Self.decode(keychain.read(service, account, accessGroup), primary: primary) { held = found.authority; return }
        var root = try primary.root(); defer { root.resetBytes(in: 0..<root.count) }
        let material = try AuxFreshInstallationFactory.generate(kind: kind, root: root)
        let rows = try AuxFreshFourRowPreparation.verifiedRows(material)
        let record: [String: String] = ["format": Self.format, "predecessor": Self.fingerprint(primary.signingPublicKey), "launch": launch,
            "key_storage": material.keyStorage, "signing": material.signingPrivateRepresentation.base64EncodedString(),
            "kem": material.kemPrivateRepresentation.base64EncodedString(), "wrappedRoot": rows.wrappedRoot.base64EncodedString(),
            "sig_pub": material.signingPublicRepresentation.base64EncodedString(), "kem_pub": material.kemPublicRepresentation.base64EncodedString()]
        let bytes = try JSONSerialization.data(withJSONObject: record, options: [.sortedKeys])
        // Whatever the add answers (written, a duplicate, or a failure that may have written), the item decides.
        _ = keychain.add(service, account, accessGroup, bytes)
        guard let found = try Self.decode(keychain.read(service, account, accessGroup), primary: primary) else { throw AuxSuccessionError.unavailable }
        held = found.authority
    }

    private static func decode(_ read: AuxSuccessionRead, primary: AuxCapturedCommandAuthority) throws -> (authority: AuxCapturedCommandAuthority, launch: String)? {
        let bytes: Data
        switch read {
        case .absent: return nil
        case .unavailable: throw AuxSuccessionError.unavailable
        case .bytes(let data): bytes = data
        }
        guard !bytes.isEmpty, bytes.count <= maximumBytes else { throw AuxSuccessionError.invalid }
        let object = try strictEnvelopeObject(bytes)
        let fields = ["format", "predecessor", "launch", "key_storage", "signing", "kem", "wrappedRoot", "sig_pub", "kem_pub"]
        guard Set(object.keys) == Set(fields), let record = object as? [String: String], record["format"] == format,
              record["predecessor"] == fingerprint(primary.signingPublicKey), let launch = record["launch"], let storage = record["key_storage"],
              let signing = bytesOf(record["signing"]), let kem = bytesOf(record["kem"]), let wrapped = bytesOf(record["wrappedRoot"]),
              let sig = bytesOf(record["sig_pub"]), let kemPublic = bytesOf(record["kem_pub"]) else { throw AuxSuccessionError.invalid }
        let metadata = try InstallationAuthorityMetadata(json: JSONSerialization.data(withJSONObject: ["scheme": "pq_v1", "key_storage": storage], options: [.sortedKeys]))
        // Software keys are checked by computation alone, so a failure is the record's. Secure Enclave keys: before macOS 26 they
        // cannot be used at all; on it a failure may be the enclave's, now, and decides nothing.
        let enclave = metadata.storage == .secureEnclave
        if enclave, #unavailable(macOS 26.0) { throw AuxSuccessionError.invalid }
        let authority: AuxCapturedCommandAuthority
        do {
            authority = try AuxCapturedCommandAuthority.imported(metadata: metadata, signingPrivate: signing, signingPublic: sig,
                                                                 kemPrivate: kem, kemPublic: kemPublic, wrappedRoot: wrapped)
        } catch { throw enclave ? AuxSuccessionError.unavailable : AuxSuccessionError.invalid }
        // The same root as the primary's, or nothing on this Mac could read what it already keeps.
        guard authority.rootCommitment == primary.rootCommitment else { throw AuxSuccessionError.changed }
        return (authority, launch)
    }
    private static func bytesOf(_ text: String?) -> Data? {
        guard let text, let data = Data(base64Encoded: text), !data.isEmpty, data.base64EncodedString() == text else { return nil }
        return data
    }
    static func fingerprint(_ key: Data) -> String { "sha256:" + SHA256.hash(data: key).map { String(format: "%02x", $0) }.joined() }

    /** This Aux launch: the browser that started this daemon (its pid and start time), which stays the same when it relaunches
     * the daemon and differs at the next launch of Aux. */
    static func currentLaunch() -> String {
        let parent = getppid()
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard proc_pidinfo(parent, PROC_PIDTBSDINFO, 0, &info, size) == size else { return "\(parent)" }
        return "\(parent):\(info.pbi_start_tvsec).\(info.pbi_start_tvusec)"
    }
}
