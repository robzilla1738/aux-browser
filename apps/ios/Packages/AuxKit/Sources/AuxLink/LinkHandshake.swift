import CryptoKit
import Foundation

enum LinkHandshakeMode: String, Codable, Sendable {
    case pair, resume
}

/// The phone's long-term identity: a stable ID and a static P-256 key-agreement key.
struct LinkPhoneIdentity: Sendable {
    let phoneID: String
    let privateKey: P256.KeyAgreement.PrivateKey

    var publicKey: Data { privateKey.publicKey.x963Representation }
}

struct ClientHello: Codable, Sendable, Equatable {
    var type = "hello"
    var v: Int
    var mode: LinkHandshakeMode
    var phoneID: String
    var phoneName: String
    var phonePub: String
    var ephPub: String
    var nonce: String
}

/// A ServerHello, or a plaintext `{type:"reject", reason, v?}`.
struct ServerHello: Codable, Sendable {
    var type: String
    var v: Int?
    var macID: String?
    var ephPub: String?
    var nonce: String?
    var reason: String?
}

struct AuthMessage: Codable, Sendable {
    var type = "auth"
    var mac: String
}

/// The Mac's first encrypted frame: a welcome, or an encrypted `{type:"reject", reason}`.
struct WelcomeMessage: Codable, Sendable {
    var type: String
    var mac: String?
    var macName: String?
    var appVersion: String?
    var capabilities: [String]?
    var hosts: [String]?
    var port: UInt16?
    var reason: String?
}

struct LinkSessionKeys: Sendable {
    static let info = Data("aux-link v1 keys".utf8)

    let clientToServer: SymmetricKey
    let serverToClient: SymmetricKey
    let confirm: SymmetricKey
    let salt: Data

    /// ikm = ECDH(eph, eph) ‖ ECDH(static, static) ‖ secret (pair only); salt = SHA-256(ClientHello ‖ ServerHello).
    static func derive(ephemeralShared: Data, staticShared: Data, secret: Data?, clientHello: Data, serverHello: Data) -> LinkSessionKeys {
        var ikm = ephemeralShared + staticShared
        if let secret { ikm += secret }
        let salt = Data(SHA256.hash(data: clientHello + serverHello))
        let okm = HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: ikm), salt: salt, info: info, outputByteCount: 96)
            .withUnsafeBytes { Data($0) }
        return LinkSessionKeys(
            clientToServer: SymmetricKey(data: okm[0 ..< 32]),
            serverToClient: SymmetricKey(data: okm[32 ..< 64]),
            confirm: SymmetricKey(data: okm[64 ..< 96]),
            salt: salt
        )
    }

    /// HMAC-SHA256(k_confirm, label ‖ salt) with label "phone" or "mac".
    func proof(_ label: String) -> Data {
        Data(HMAC<SHA256>.authenticationCode(for: Data(label.utf8) + salt, using: confirm))
    }

    func verify(_ label: String, proof: Data) -> Bool {
        HMAC<SHA256>.isValidAuthenticationCode(proof, authenticating: Data(label.utf8) + salt, using: confirm)
    }
}

extension SharedSecret {
    var rawData: Data { withUnsafeBytes { Data($0) } }
}

/// The phone's side of the handshake. Build one per connection attempt; it holds a fresh ephemeral key.
struct LinkHandshake: Sendable {
    struct Established: Sendable {
        var session: LinkSecureSession
        let keys: LinkSessionKeys
        let macID: String
        let authFrame: Data
    }

    let mode: LinkHandshakeMode
    let identity: LinkPhoneIdentity
    let macPublicKey: P256.KeyAgreement.PublicKey
    let secret: Data?
    let ephemeral: P256.KeyAgreement.PrivateKey
    /// The exact bytes of the ClientHello frame; they feed the salt.
    let clientHello: Data

    init(
        mode: LinkHandshakeMode,
        identity: LinkPhoneIdentity,
        phoneName: String,
        macPublicKey: Data,
        secret: Data?,
        ephemeral: P256.KeyAgreement.PrivateKey = .init(),
        nonce: Data = .random(count: 16)
    ) throws {
        guard let macKey = try? P256.KeyAgreement.PublicKey(x963Representation: macPublicKey) else {
            throw LinkError.handshakeFailed("The Mac's key is damaged.")
        }
        if mode == .pair, secret?.count != 32 {
            throw LinkError.handshakeFailed("Pairing needs the 32-byte secret from the QR code.")
        }
        self.mode = mode
        self.identity = identity
        self.macPublicKey = macKey
        self.secret = mode == .pair ? secret : nil
        self.ephemeral = ephemeral
        self.clientHello = try LinkJSON.encoder().encode(ClientHello(
            v: LinkProtocol.version,
            mode: mode,
            phoneID: identity.phoneID,
            phoneName: String(phoneName.prefix(64)),
            phonePub: identity.publicKey.base64URLEncodedString,
            ephPub: ephemeral.publicKey.x963Representation.base64URLEncodedString,
            nonce: nonce.base64URLEncodedString
        ))
    }

    func receiveServerHello(_ bytes: Data, expectedMacID: String?) throws -> Established {
        guard let hello = try? LinkJSON.decoder().decode(ServerHello.self, from: bytes) else {
            throw LinkError.handshakeFailed("The Mac's hello didn't make sense.")
        }
        if hello.type == "reject" {
            if let v = hello.v, v != LinkProtocol.version { throw LinkError.unsupportedVersion(v) }
            throw LinkError.rejected(hello.reason ?? "")
        }
        guard hello.type == "hello" else { throw LinkError.handshakeFailed("The Mac's hello didn't make sense.") }
        guard hello.v == LinkProtocol.version else { throw LinkError.unsupportedVersion(hello.v ?? 0) }
        guard let macID = hello.macID, !macID.isEmpty else { throw LinkError.handshakeFailed("The Mac didn't say who it is.") }
        if let expectedMacID, macID != expectedMacID {
            throw LinkError.handshakeFailed("That address belongs to a different Mac.")
        }
        guard let ephText = hello.ephPub, let ephData = Data(base64URLEncoded: ephText),
              let macEphemeral = try? P256.KeyAgreement.PublicKey(x963Representation: ephData),
              let nonceText = hello.nonce, Data(base64URLEncoded: nonceText)?.count == 16 else {
            throw LinkError.handshakeFailed("The Mac's hello has a malformed key.")
        }

        let keys = LinkSessionKeys.derive(
            ephemeralShared: try ephemeral.sharedSecretFromKeyAgreement(with: macEphemeral).rawData,
            staticShared: try identity.privateKey.sharedSecretFromKeyAgreement(with: macPublicKey).rawData,
            secret: secret,
            clientHello: clientHello,
            serverHello: bytes
        )
        var session = LinkSecureSession(sendKey: keys.clientToServer, receiveKey: keys.serverToClient)
        let auth = try LinkJSON.encoder().encode(AuthMessage(mac: keys.proof("phone").base64URLEncodedString))
        let authFrame = try session.seal(auth)
        return Established(session: session, keys: keys, macID: macID, authFrame: authFrame)
    }

    func receiveWelcome(_ frame: Data, established: inout Established) throws -> WelcomeMessage {
        let plaintext: Data
        do {
            plaintext = try established.session.open(frame)
        } catch {
            // A Mac that couldn't verify our proof has no shared keys, so it rejects in plaintext.
            if let reject = try? LinkJSON.decoder().decode(ServerHello.self, from: frame), reject.type == "reject" {
                throw LinkError.rejected(reject.reason ?? "")
            }
            throw LinkError.handshakeFailed("Couldn't read the Mac's reply.")
        }
        guard let welcome = try? LinkJSON.decoder().decode(WelcomeMessage.self, from: plaintext) else {
            throw LinkError.handshakeFailed("The Mac's welcome didn't make sense.")
        }
        if welcome.type == "reject" { throw LinkError.rejected(welcome.reason ?? "") }
        guard welcome.type == "welcome", let proofText = welcome.mac, let proof = Data(base64URLEncoded: proofText),
              established.keys.verify("mac", proof: proof) else {
            throw LinkError.handshakeFailed("The Mac couldn't prove it's the one you paired with.")
        }
        return welcome
    }
}

/// The Mac's side of the handshake. The app never plays this role; it exists so tests can run
/// both ends in-process, and as a Swift reference for a native desktop implementation.
struct LinkHandshakeResponder: Sendable {
    struct Pending: Sendable {
        let hello: ClientHello
        let phonePublicKey: Data
        let serverHello: Data
        let keys: LinkSessionKeys
        var session: LinkSecureSession
    }

    let macID: String
    let staticKey: P256.KeyAgreement.PrivateKey
    var ephemeral = P256.KeyAgreement.PrivateKey()
    var nonce = Data.random(count: 16)
    var capabilities = ["state", "tabs", "pins", "favicons", "agent"]

    /// `pairingSecret` is the open invitation's secret (nil when none is open); `knownPhoneKeys` are trusted phones.
    func respond(to clientHello: Data, pairingSecret: Data?, knownPhoneKeys: Set<Data>) throws -> Pending {
        guard let hello = try? LinkJSON.decoder().decode(ClientHello.self, from: clientHello), hello.type == "hello" else {
            throw LinkError.handshakeFailed("Expected a hello.")
        }
        guard hello.v == LinkProtocol.version else { throw LinkError.unsupportedVersion(hello.v) }
        guard let phoneData = Data(base64URLEncoded: hello.phonePub),
              let phoneKey = try? P256.KeyAgreement.PublicKey(x963Representation: phoneData),
              let ephData = Data(base64URLEncoded: hello.ephPub),
              let phoneEphemeral = try? P256.KeyAgreement.PublicKey(x963Representation: ephData) else {
            throw LinkError.handshakeFailed("The hello has a malformed key.")
        }
        switch hello.mode {
        case .pair where pairingSecret == nil: throw LinkError.rejected("No pairing code is open.")
        case .resume where !knownPhoneKeys.contains(phoneData): throw LinkError.rejected("This phone isn't paired.")
        default: break
        }

        let serverHello = try LinkJSON.encoder().encode(ServerHello(
            type: "hello",
            v: LinkProtocol.version,
            macID: macID,
            ephPub: ephemeral.publicKey.x963Representation.base64URLEncodedString,
            nonce: nonce.base64URLEncodedString
        ))
        let keys = LinkSessionKeys.derive(
            ephemeralShared: try ephemeral.sharedSecretFromKeyAgreement(with: phoneEphemeral).rawData,
            staticShared: try staticKey.sharedSecretFromKeyAgreement(with: phoneKey).rawData,
            secret: hello.mode == .pair ? pairingSecret : nil,
            clientHello: clientHello,
            serverHello: serverHello
        )
        return Pending(
            hello: hello,
            phonePublicKey: phoneData,
            serverHello: serverHello,
            keys: keys,
            session: LinkSecureSession(sendKey: keys.serverToClient, receiveKey: keys.clientToServer)
        )
    }

    /// Verifies the phone's auth frame and returns the sealed welcome to send back.
    func acceptAuth(_ frame: Data, pending: inout Pending, macName: String) throws -> Data {
        guard let plaintext = try? pending.session.open(frame),
              let auth = try? LinkJSON.decoder().decode(AuthMessage.self, from: plaintext),
              auth.type == "auth",
              let proof = Data(base64URLEncoded: auth.mac),
              pending.keys.verify("phone", proof: proof) else {
            throw LinkError.handshakeFailed("The phone's proof didn't match.")
        }
        let welcome = WelcomeMessage(
            type: "welcome",
            mac: pending.keys.proof("mac").base64URLEncodedString,
            macName: macName,
            appVersion: "responder",
            capabilities: capabilities
        )
        return try pending.session.seal(LinkJSON.encoder().encode(welcome))
    }
}
