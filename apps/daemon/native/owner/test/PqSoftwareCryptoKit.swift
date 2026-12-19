// The AuxPqSoftware* C ABI (src/aux-pq-software.h) on CryptoKit's ML-DSA-65 and ML-KEM-768 (macOS 26), for tests that run
// without the daemon's OpenSSL archive. The same FIPS 203/204 seeds restore the same keys in both, which
// scripts/release/pq-software-openssl.test.mjs checks against the real shim.
import CryptoKit
import Foundation

private func bytes(_ pointer: UnsafePointer<UInt8>?, _ count: Int) -> Data { Data(bytes: pointer!, count: count) }
private func copy(_ data: Data, _ pointer: UnsafeMutablePointer<UInt8>?) { data.copyBytes(to: pointer!, count: data.count) }

@_cdecl("AuxPqSoftwareGenerate")
func testPqGenerate(_ dsaSeed: UnsafeMutablePointer<UInt8>?, _ dsaPublic: UnsafeMutablePointer<UInt8>?,
                    _ kemSeed: UnsafeMutablePointer<UInt8>?, _ kemPublic: UnsafeMutablePointer<UInt8>?) -> Int32 {
    guard let dsa = try? MLDSA65.PrivateKey(), let kem = try? MLKEM768.PrivateKey() else { return 0 }
    copy(dsa.seedRepresentation, dsaSeed); copy(dsa.publicKey.rawRepresentation, dsaPublic)
    copy(kem.seedRepresentation, kemSeed); copy(kem.publicKey.rawRepresentation, kemPublic)
    return 1
}
@_cdecl("AuxPqSoftwareDerivePublic")
func testPqDerivePublic(_ dsaSeed: UnsafePointer<UInt8>?, _ kemSeed: UnsafePointer<UInt8>?,
                        _ dsaPublic: UnsafeMutablePointer<UInt8>?, _ kemPublic: UnsafeMutablePointer<UInt8>?) -> Int32 {
    guard let dsa = try? MLDSA65.PrivateKey(seedRepresentation: bytes(dsaSeed, 32), publicKey: nil),
          let kem = try? MLKEM768.PrivateKey(seedRepresentation: bytes(kemSeed, 64), publicKey: nil) else { return 0 }
    copy(dsa.publicKey.rawRepresentation, dsaPublic); copy(kem.publicKey.rawRepresentation, kemPublic)
    return 1
}
@_cdecl("AuxPqSoftwareSign")
func testPqSign(_ seed: UnsafePointer<UInt8>?, _ message: UnsafePointer<UInt8>?, _ size: Int,
                _ signature: UnsafeMutablePointer<UInt8>?) -> Int32 {
    guard let key = try? MLDSA65.PrivateKey(seedRepresentation: bytes(seed, 32), publicKey: nil),
          let made = try? key.signature(for: size == 0 ? Data() : bytes(message, size)) else { return 0 }
    copy(made, signature); return 1
}
@_cdecl("AuxPqSoftwareVerify")
func testPqVerify(_ publicKey: UnsafePointer<UInt8>?, _ message: UnsafePointer<UInt8>?, _ size: Int,
                  _ signature: UnsafePointer<UInt8>?) -> Int32 {
    guard let key = try? MLDSA65.PublicKey(rawRepresentation: bytes(publicKey, 1952)) else { return 0 }
    return key.isValidSignature(bytes(signature, 3309), for: size == 0 ? Data() : bytes(message, size)) ? 1 : 0
}
@_cdecl("AuxPqSoftwareEncapsulate")
func testPqEncapsulate(_ publicKey: UnsafePointer<UInt8>?, _ ciphertext: UnsafeMutablePointer<UInt8>?,
                       _ secret: UnsafeMutablePointer<UInt8>?) -> Int32 {
    guard let key = try? MLKEM768.PublicKey(rawRepresentation: bytes(publicKey, 1184)),
          let result = try? key.encapsulate() else { return 0 }
    copy(result.encapsulated, ciphertext); copy(result.sharedSecret.withUnsafeBytes { Data($0) }, secret)
    return 1
}
@_cdecl("AuxPqSoftwareDecapsulate")
func testPqDecapsulate(_ seed: UnsafePointer<UInt8>?, _ ciphertext: UnsafePointer<UInt8>?,
                       _ secret: UnsafeMutablePointer<UInt8>?) -> Int32 {
    guard let key = try? MLKEM768.PrivateKey(seedRepresentation: bytes(seed, 64), publicKey: nil),
          let shared = try? key.decapsulate(bytes(ciphertext, 1088)) else { return 0 }
    copy(shared.withUnsafeBytes { Data($0) }, secret); return 1
}
