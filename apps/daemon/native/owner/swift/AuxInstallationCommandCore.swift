// Copyright 2026 Aux Authors.
// Licensed under the Apache License, Version 2.0.
// Captured installation authority and native installation command core.
import CryptoKit
import Foundation

final class AuxCapturedCommandAuthority {
    private enum Backend {
        case pqSoftware(AuxSoftwarePqAuthority, PqDkEnvelope)
        case p256(P256InstallationSigningAuthority, P256InstallationAuthority, P256DkEnvelope)
        case pqSecureEnclave(sign: (Data) throws -> Data, verify: (Data, Data) -> Bool, open: () throws -> Data)
    }

    let scheme: String
    let signingPublicKey: Data
    let kemPublicKey: Data
    let rootCommitment: Data
    private let backend: Backend

    private init(
        scheme: String,
        signingPublicKey: Data,
        kemPublicKey: Data,
        rootCommitment: Data,
        backend: Backend
    ) {
        self.scheme = scheme
        self.signingPublicKey = signingPublicKey
        self.kemPublicKey = kemPublicKey
        self.rootCommitment = rootCommitment
        self.backend = backend
    }

    static func imported(
        metadata: InstallationAuthorityMetadata,
        signingPrivate: Data,
        signingPublic: Data,
        kemPrivate: Data,
        kemPublic: Data,
        wrappedRoot: Data
    ) throws -> AuxCapturedCommandAuthority {
        let backend: Backend
        var unwrappedRoot: Data
        switch (metadata.scheme, metadata.storage) {
        case (.pq, .software):
            let authority = try AuxSoftwarePqAuthority(
                metadata: metadata,
                signingSeed: signingPrivate,
                kemSeed: kemPrivate,
                signingPublicKey: signingPublic,
                kemPublicKey: kemPublic
            )
            let envelope = try PqDkEnvelope(json: wrappedRoot)
            unwrappedRoot = try authority.open(envelope)
            backend = .pqSoftware(authority, envelope)
        case (.pq, .secureEnclave):
            guard #available(macOS 26.0, *) else {
                throw EnvelopePortError.unsupportedAuthority
            }
            let signer = try SecureEnclavePqSigningAuthority(
                metadata: metadata,
                privateRepresentation: signingPrivate,
                publicKeyRepresentation: signingPublic
            )
            let kem = try SecureEnclavePqAuthority(
                metadata: metadata,
                privateRepresentation: kemPrivate,
                publicKeyRepresentation: kemPublic
            )
            let envelope = try PqDkEnvelope(json: wrappedRoot)
            unwrappedRoot = try kem.open(envelope)
            backend = .pqSecureEnclave(
                sign: { try signer.signature(for: $0) },
                verify: { signer.verifies(signature: $0, message: $1) },
                open: { try kem.open(envelope) }
            )
        case (.p256, .secureEnclave), (.p256, .software):
            let signer = try P256InstallationSigningAuthority(
                metadata: metadata,
                privateRepresentation: signingPrivate,
                publicKeyRepresentation: signingPublic
            )
            let kem = try P256InstallationAuthority(
                metadata: metadata,
                privateRepresentation: kemPrivate,
                publicKeyRepresentation: kemPublic
            )
            let envelope = try P256DkEnvelope(json: wrappedRoot)
            unwrappedRoot = try kem.open(envelope)
            backend = .p256(signer, kem, envelope)
        }
        defer {
            unwrappedRoot.resetBytes(in: 0..<unwrappedRoot.count)
        }
        guard unwrappedRoot.count == 32 else {
            throw EnvelopePortError.rootMismatch
        }
        let commitment = Data(SHA256.hash(data: unwrappedRoot))
        return AuxCapturedCommandAuthority(
            scheme: metadata.scheme.rawValue,
            signingPublicKey: signingPublic,
            kemPublicKey: kemPublic,
            rootCommitment: commitment,
            backend: backend
        )
    }

    func root() throws -> Data {
        var unwrapped: Data
        switch backend {
        case .pqSoftware(let authority, let envelope):
            unwrapped = try authority.open(envelope)
        case .p256(_, let kem, let envelope):
            unwrapped = try kem.open(envelope)
        case .pqSecureEnclave(_, _, let open):
            unwrapped = try open()
        }
        guard unwrapped.count == 32, Data(SHA256.hash(data: unwrapped)) == rootCommitment else {
            unwrapped.resetBytes(in: 0..<unwrapped.count)
            throw EnvelopePortError.rootMismatch
        }
        return unwrapped
    }

    func signature(for message: Data) throws -> Data {
        switch backend {
        case .pqSoftware(let authority, _):
            return try authority.signature(for: message)
        case .p256(let signer, _, _):
            return try signer.signature(for: message)
        case .pqSecureEnclave(let sign, _, _):
            return try sign(message)
        }
    }

    func verifies(signature: Data, message: Data) -> Bool {
        switch backend {
        case .pqSoftware(let authority, _):
            return authority.verifies(signature: signature, message: message)
        case .p256(let signer, _, _):
            return signer.verifies(signature: signature, message: message)
        case .pqSecureEnclave(_, let verify, _):
            return verify(signature, message)
        }
    }
}

final class AuxInstallationCommandCore {
    enum Context {
        case unconfigured
        case absent
        case unavailable
        case installed(AuxCapturedCommandAuthority)
    }

    private enum Resolution {
        case authority(AuxCapturedCommandAuthority)
        case reply(String)
    }

    private static let maximumInputBytes = 16_384
    private static let invalidInputReply = #"{"error":"Invalid native command input"}"#
    private static let unconfiguredReply = #"{"error":"Installation context is not configured"}"#
    private static let unavailableReply = #"{"error":"Installation authority is unavailable"}"#
    private static let notInitializedReply = #"{"error":"Installation is not initialized"}"#
    private static let freshCoordinatorUnavailableReply = #"{"error":"Fresh installation coordinator is unavailable"}"#
    private static let destroyCoordinatorUnavailableReply = #"{"error":"Installation destruction coordinator is unavailable"}"#
    private static let operationFailedReply = #"{"error":"Installation authority operation failed"}"#

    let context: Context
    let succession: AuxInstallationSuccession?

    init(context: Context, succession: AuxInstallationSuccession? = nil) {
        self.context = context
        self.succession = succession
    }

    func withCskPublicationRoot<T>(_ body: (Data) throws -> T) throws -> T {
        guard case .installed(let primary) = context else {
            throw EnvelopePortError.unsupportedAuthority
        }
        let active = try succession?.local() ?? primary
        var rootBytes = try active.root()
        defer {
            rootBytes.resetBytes(in: 0..<rootBytes.count)
        }
        return try body(rootBytes)
    }

    func run(command: String, input: String) -> String {
        switch command {
        case "install-status", "keys-status":
            return runInstallStatus(input)
        case "get-public-keys", "public-keys":
            return runPublicKeys(input, initializationShape: false)
        case "install-init", "init-keys":
            return runPublicKeys(input, initializationShape: true)
        case "install-destroy", "destroy-keys":
            guard isEmptyOrEmptyObject(input) else {
                return Self.invalidInputReply
            }
            return Self.destroyCoordinatorUnavailableReply
        case "cdp-sign":
            return runCdpSign(input)
        case "dk-unwrap":
            return runDkUnwrap(input)
        case "inbox-key-v2":
            return runInboxKeyV2(input)
        case "installation-identities":
            return runInstallationIdentities(input, prepareSuccessor: false)
        case "successor-prepare":
            return runInstallationIdentities(input, prepareSuccessor: true)
        case "identity-sign":
            return runIdentitySign(input)
        default:
            return encode(["error": "Unknown command: \(command)"])
        }
    }

    private func runInstallStatus(_ input: String) -> String {
        guard isEmptyOrEmptyObject(input) else {
            return Self.invalidInputReply
        }
        switch context {
        case .unconfigured:
            return Self.unconfiguredReply
        case .unavailable:
            return Self.unavailableReply
        case .absent:
            return #"{"installed":false}"#
        case .installed(let primary):
            do {
                let active = try succession?.local() ?? primary
                return encode(["installed": true, "scheme": active.scheme])
            } catch {
                return Self.unavailableReply
            }
        }
    }

    private func runPublicKeys(_ input: String, initializationShape: Bool) -> String {
        guard isEmptyOrEmptyObject(input) else {
            return Self.invalidInputReply
        }
        let resolved = resolveLocalAuthority(absentReply: initializationShape
            ? Self.freshCoordinatorUnavailableReply
            : Self.notInitializedReply)
        switch resolved {
        case .reply(let reply):
            return reply
        case .authority(let active):
            if initializationShape {
                return encode([
                    "kem_pub": active.kemPublicKey.base64EncodedString(),
                    "scheme": active.scheme,
                    "sig_pub": active.signingPublicKey.base64EncodedString(),
                ])
            }
            return encode(publicDescriptor(active))
        }
    }

    private func runCdpSign(_ input: String) -> String {
        guard let object = parseInputObject(input),
              Set(object.keys) == ["challenge"],
              let challenge = decodeCanonicalBase64(object["challenge"] as? String) else {
            return Self.invalidInputReply
        }
        switch resolveLocalAuthority(absentReply: Self.notInitializedReply) {
        case .reply(let reply):
            return reply
        case .authority(let active):
            do {
                let signature = try active.signature(for: challenge)
                return encode(["signature": signature.base64EncodedString()])
            } catch {
                return Self.operationFailedReply
            }
        }
    }

    private func runDkUnwrap(_ input: String) -> String {
        guard isEmptyOrEmptyObject(input) else {
            return Self.invalidInputReply
        }
        switch resolveLocalAuthority(absentReply: Self.notInitializedReply) {
        case .reply(let reply):
            return reply
        case .authority(let active):
            do {
                var rootBytes = try active.root()
                defer {
                    rootBytes.resetBytes(in: 0..<rootBytes.count)
                }
                return encode(["dk": rootBytes.base64EncodedString()])
            } catch {
                return Self.operationFailedReply
            }
        }
    }

    private func runInboxKeyV2(_ input: String) -> String {
        guard isEmptyOrEmptyObject(input) else {
            return Self.invalidInputReply
        }
        switch resolveLocalAuthority(absentReply: Self.notInitializedReply) {
        case .reply(let reply):
            return reply
        case .authority(let active):
            do {
                var rootBytes = try active.root()
                defer {
                    rootBytes.resetBytes(in: 0..<rootBytes.count)
                }
                var inboxKey = try AuxInboxV2Key.derive(from: rootBytes)
                defer {
                    inboxKey.resetBytes(in: 0..<inboxKey.count)
                }
                return encode(["key": inboxKey.base64EncodedString()])
            } catch {
                return Self.operationFailedReply
            }
        }
    }

    private func runInstallationIdentities(_ input: String, prepareSuccessor: Bool) -> String {
        guard isEmptyOrEmptyObject(input) else {
            return Self.invalidInputReply
        }
        guard case .installed(let primary) = context else {
            return contextErrorReply(absentReply: Self.notInitializedReply)
        }
        if prepareSuccessor, let succession {
            do {
                try succession.prepare()
            } catch AuxSuccessionError.unavailable {
                return Self.unavailableReply
            } catch {
                return Self.operationFailedReply
            }
        }
        do {
            let localSuccessor = try succession?.local()
            let currentSuccessor = try succession?.successor()
            var reply: [String: Any] = [
                "local": localSuccessor != nil ? "successor" : "primary",
                "primary": publicDescriptor(primary),
            ]
            if let currentSuccessor {
                reply["successor"] = publicDescriptor(currentSuccessor)
            }
            return encode(reply)
        } catch {
            return Self.unavailableReply
        }
    }

    private func runIdentitySign(_ input: String) -> String {
        guard let object = parseInputObject(input),
              Set(object.keys) == ["identity", "challenge"],
              let identity = object["identity"] as? String,
              identity == "primary" || identity == "successor",
              let challenge = decodeCanonicalBase64(object["challenge"] as? String) else {
            return Self.invalidInputReply
        }
        guard case .installed(let primary) = context else {
            return contextErrorReply(absentReply: Self.notInitializedReply)
        }
        let target: AuxCapturedCommandAuthority
        if identity == "primary" {
            target = primary
        } else {
            do {
                guard let successor = try succession?.successor() else {
                    return Self.unavailableReply
                }
                target = successor
            } catch {
                return Self.unavailableReply
            }
        }
        do {
            let signature = try target.signature(for: challenge)
            return encode(["signature": signature.base64EncodedString()])
        } catch {
            return Self.operationFailedReply
        }
    }

    private func resolveLocalAuthority(absentReply: String) -> Resolution {
        guard case .installed(let primary) = context else {
            return .reply(contextErrorReply(absentReply: absentReply))
        }
        do {
            let active = try succession?.local() ?? primary
            return .authority(active)
        } catch {
            return .reply(Self.unavailableReply)
        }
    }

    private func contextErrorReply(absentReply: String) -> String {
        switch context {
        case .unconfigured:
            return Self.unconfiguredReply
        case .unavailable:
            return Self.unavailableReply
        case .absent:
            return absentReply
        case .installed:
            return Self.operationFailedReply
        }
    }

    private func publicDescriptor(_ authority: AuxCapturedCommandAuthority) -> [String: String] {
        [
            "kem": authority.kemPublicKey.base64EncodedString(),
            "scheme": authority.scheme,
            "sig": authority.signingPublicKey.base64EncodedString(),
        ]
    }

    private func isEmptyOrEmptyObject(_ input: String) -> Bool {
        if input.isEmpty {
            return true
        }
        guard let object = parseInputObject(input) else {
            return false
        }
        return object.isEmpty
    }

    private func parseInputObject(_ input: String) -> [String: Any]? {
        let bytes = Data(input.utf8)
        guard bytes.count <= Self.maximumInputBytes else {
            return nil
        }
        return try? strictEnvelopeObject(bytes, maximumBytes: Self.maximumInputBytes)
    }

    private func decodeCanonicalBase64(_ text: String?) -> Data? {
        guard let text, !text.isEmpty,
              let data = Data(base64Encoded: text), !data.isEmpty,
              data.base64EncodedString() == text else {
            return nil
        }
        return data
    }

    private func encode(_ object: [String: Any]) -> String {
        guard let data = try? JSONSerialization.data(
            withJSONObject: object,
            options: [.sortedKeys]
        ) else {
            return Self.operationFailedReply
        }
        return String(decoding: data, as: UTF8.self)
    }
}
