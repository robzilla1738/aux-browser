// A pq_v1 installation authority without the Secure Enclave's ML-DSA-65 and ML-KEM-768 (before macOS 26): its 32-byte ML-DSA
// seed and 64-byte ML-KEM seed live only in Aux's Data Protection Keychain items, and the keys come from them on use
// (src/aux-pq-software.cc, on the OpenSSL the daemon links). Its root envelope is the Secure Enclave pq_v1 one: ML-KEM-768 to
// a ChaChaPoly key, `aux.wrap.dk.v2` as associated data.
import CryptoKit
import Foundation

@_silgen_name("AuxPqSoftwareGenerate")
private func pqGenerate(_ dsaSeed: UnsafeMutablePointer<UInt8>?, _ dsaPublic: UnsafeMutablePointer<UInt8>?,
                        _ kemSeed: UnsafeMutablePointer<UInt8>?, _ kemPublic: UnsafeMutablePointer<UInt8>?) -> Int32
@_silgen_name("AuxPqSoftwareDerivePublic")
private func pqDerivePublic(_ dsaSeed: UnsafePointer<UInt8>?, _ kemSeed: UnsafePointer<UInt8>?,
                            _ dsaPublic: UnsafeMutablePointer<UInt8>?, _ kemPublic: UnsafeMutablePointer<UInt8>?) -> Int32
@_silgen_name("AuxPqSoftwareSign")
private func pqSign(_ seed: UnsafePointer<UInt8>?, _ message: UnsafePointer<UInt8>?,
                    _ messageSize: Int, _ signature: UnsafeMutablePointer<UInt8>?) -> Int32
@_silgen_name("AuxPqSoftwareVerify")
private func pqVerify(_ publicKey: UnsafePointer<UInt8>?, _ message: UnsafePointer<UInt8>?,
                      _ messageSize: Int, _ signature: UnsafePointer<UInt8>?) -> Int32
@_silgen_name("AuxPqSoftwareEncapsulate")
private func pqEncapsulate(_ publicKey: UnsafePointer<UInt8>?, _ ciphertext: UnsafeMutablePointer<UInt8>?,
                           _ secret: UnsafeMutablePointer<UInt8>?) -> Int32
@_silgen_name("AuxPqSoftwareDecapsulate")
private func pqDecapsulate(_ seed: UnsafePointer<UInt8>?, _ ciphertext: UnsafePointer<UInt8>?,
                           _ secret: UnsafeMutablePointer<UInt8>?) -> Int32

final class AuxSoftwarePqAuthority {
    private var signingSeed: Data
    private var kemSeed: Data
    let signingPublicKey: Data
    let kemPublicKey: Data
    /** The seeds as the signing and KEM rows hold them. Sensitive: only for the Keychain item they are written to. */
    var signingRepresentation: Data { signingSeed }
    var kemRepresentation: Data { kemSeed }

    /** New seeds from the system's random source, and their public keys. */
    static func generate() throws -> AuxSoftwarePqAuthority {
        var signingSeed = Data(count: 32), kemSeed = Data(count: 64)
        var signingPublic = Data(count: 1952), kemPublic = Data(count: 1184)
        let made = signingSeed.withUnsafeMutableBytes { dsa in
            signingPublic.withUnsafeMutableBytes { dsaPublic in
                kemSeed.withUnsafeMutableBytes { kem in
                    kemPublic.withUnsafeMutableBytes { kemPublicBytes in
                        pqGenerate(dsa.bindMemory(to: UInt8.self).baseAddress, dsaPublic.bindMemory(to: UInt8.self).baseAddress,
                                   kem.bindMemory(to: UInt8.self).baseAddress, kemPublicBytes.bindMemory(to: UInt8.self).baseAddress)
                    }
                }
            }
        }
        guard made == 1 else { throw EnvelopePortError.unsupportedAuthority }
        let metadata = try InstallationAuthorityMetadata(json: Data(#"{"key_storage":"software","scheme":"pq_v1"}"#.utf8))
        return try AuxSoftwarePqAuthority(metadata: metadata, signingSeed: signingSeed, kemSeed: kemSeed,
                                          signingPublicKey: signingPublic, kemPublicKey: kemPublic)
    }

    init(metadata: InstallationAuthorityMetadata, signingSeed: Data, kemSeed: Data,
         signingPublicKey: Data, kemPublicKey: Data) throws {
        guard metadata.scheme == .pq, metadata.storage == .software,
              signingSeed.count == 32, kemSeed.count == 64,
              signingPublicKey.count == 1952, kemPublicKey.count == 1184 else {
            throw EnvelopePortError.unsupportedAuthority
        }
        var derivedSigning = Data(count: 1952), derivedKem = Data(count: 1184)
        let restored = signingSeed.withUnsafeBytes { dsa in
            kemSeed.withUnsafeBytes { kem in
                derivedSigning.withUnsafeMutableBytes { signing in
                    derivedKem.withUnsafeMutableBytes { keyAgreement in
                        pqDerivePublic(dsa.bindMemory(to: UInt8.self).baseAddress,
                                       kem.bindMemory(to: UInt8.self).baseAddress,
                                       signing.bindMemory(to: UInt8.self).baseAddress,
                                       keyAgreement.bindMemory(to: UInt8.self).baseAddress)
                    }
                }
            }
        }
        guard restored == 1, derivedSigning == signingPublicKey, derivedKem == kemPublicKey else {
            throw EnvelopePortError.authorityMismatch
        }
        self.signingSeed = signingSeed
        self.kemSeed = kemSeed
        self.signingPublicKey = derivedSigning
        self.kemPublicKey = derivedKem
    }

    deinit {
        signingSeed.resetBytes(in: signingSeed.startIndex..<signingSeed.endIndex)
        kemSeed.resetBytes(in: kemSeed.startIndex..<kemSeed.endIndex)
    }

    func signature(for message: Data) throws -> Data {
        var result = Data(count: 3309)
        let signed = signingSeed.withUnsafeBytes { seed in
            message.withUnsafeBytes { bytes in
                result.withUnsafeMutableBytes { signature in
                    pqSign(seed.bindMemory(to: UInt8.self).baseAddress,
                           bytes.bindMemory(to: UInt8.self).baseAddress, message.count,
                           signature.bindMemory(to: UInt8.self).baseAddress)
                }
            }
        }
        guard signed == 1 else { throw EnvelopePortError.unsupportedAuthority }
        return result
    }

    func verifies(signature: Data, message: Data) -> Bool {
        Self.verifies(signature: signature, message: message, publicKey: signingPublicKey)
    }
    /** Whether `signature` is `publicKey`'s ML-DSA-65 signature of `message`, as either storage makes it. */
    static func verifies(signature: Data, message: Data, publicKey signingPublicKey: Data) -> Bool {
        guard signature.count == 3309, signingPublicKey.count == 1952 else { return false }
        return signingPublicKey.withUnsafeBytes { publicKey in
            message.withUnsafeBytes { bytes in
                signature.withUnsafeBytes { proof in
                    pqVerify(publicKey.bindMemory(to: UInt8.self).baseAddress,
                             bytes.bindMemory(to: UInt8.self).baseAddress, message.count,
                             proof.bindMemory(to: UInt8.self).baseAddress) == 1
                }
            }
        }
    }

    func open(_ envelope: PqDkEnvelope) throws -> Data {
        guard envelope.version == .auxV2, envelope.encapsulatedKey.count == 1088 else {
            throw EnvelopePortError.unsupportedFormat
        }
        var shared = Data(count: 32)
        defer { shared.resetBytes(in: shared.startIndex..<shared.endIndex) }
        let restored = kemSeed.withUnsafeBytes { seed in
            envelope.encapsulatedKey.withUnsafeBytes { ciphertext in
                shared.withUnsafeMutableBytes { secret in
                    pqDecapsulate(seed.bindMemory(to: UInt8.self).baseAddress,
                                  ciphertext.bindMemory(to: UInt8.self).baseAddress,
                                  secret.bindMemory(to: UInt8.self).baseAddress)
                }
            }
        }
        guard restored == 1 else { throw EnvelopePortError.unsupportedAuthority }
        let box = try ChaChaPoly.SealedBox(nonce: ChaChaPoly.Nonce(data: envelope.nonce),
            ciphertext: envelope.ciphertextAndTag.dropLast(16), tag: envelope.ciphertextAndTag.suffix(16))
        let root = try ChaChaPoly.open(box, using: SymmetricKey(data: shared),
                                       authenticating: Data("aux.wrap.dk.v2".utf8))
        guard root.count == 32 else { throw EnvelopePortError.rootMismatch }
        return root
    }

    /** `root` wrapped to an ML-KEM-768 public key, which either storage's private key opens. */
    static func wrap(root: Data, kemPublicKey: Data) throws -> PqDkEnvelope {
        guard root.count == 32, kemPublicKey.count == 1184 else { throw EnvelopePortError.rootMismatch }
        var ciphertext = Data(count: 1088), shared = Data(count: 32)
        defer { shared.resetBytes(in: shared.startIndex..<shared.endIndex) }
        let wrapped = kemPublicKey.withUnsafeBytes { publicKey in
            ciphertext.withUnsafeMutableBytes { capsule in
                shared.withUnsafeMutableBytes { secret in
                    pqEncapsulate(publicKey.bindMemory(to: UInt8.self).baseAddress,
                                  capsule.bindMemory(to: UInt8.self).baseAddress,
                                  secret.bindMemory(to: UInt8.self).baseAddress)
                }
            }
        }
        guard wrapped == 1 else { throw EnvelopePortError.unsupportedAuthority }
        let context = Data("aux.wrap.dk.v2".utf8)
        let sealed = try ChaChaPoly.seal(root, using: SymmetricKey(data: shared), authenticating: context)
        return try PqDkEnvelope(version: .auxV2, encapsulatedKey: ciphertext,
                                nonce: sealed.nonce.withUnsafeBytes { Data($0) },
                                ciphertextAndTag: sealed.ciphertext + sealed.tag)
    }
}
