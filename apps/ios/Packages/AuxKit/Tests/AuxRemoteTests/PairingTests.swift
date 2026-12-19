import CryptoKit
import Foundation
import Testing
@testable import AuxRemote

@Suite("Private Remote Control pairing")
struct PrivatePairingTests {
    @Test func invitationPinsMacAccountAndCloudHost() throws {
        let key = P256.KeyAgreement.PrivateKey().publicKey.x963Representation
        let secret = Data(repeating: 7, count: 32)
        func url(_ data: Data) -> String {
            data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        }
        let invitation = URL(string: "auxremote://pair?v=2&id=mac-1&name=My%20Mac&account=3&rh=cloud-1&pk=\(url(key))&s=\(url(secret))&h=192.168.1.4,100.88.1.2&p=21530")!
        let parsed = try RemotePairingInvitation(url: invitation)
        #expect(parsed.hostID == "mac-1")
        #expect(parsed.relayHostID == "cloud-1")
        #expect(parsed.accountID == 3)
        #expect(parsed.addresses == ["192.168.1.4", "100.88.1.2"])
        #expect(parsed.port == 21530)
    }

    @Test func malformedInvitationIsRejected() {
        #expect(throws: RemoteSealError.self) { try RemotePairingInvitation(url: URL(string: "auxremote://pair?v=2&account=3")!) }
    }

    private func invitation(email: String? = nil, secret: Data = Data(repeating: 7, count: 32), hostID: String = "mac-1") throws -> RemotePairingInvitation {
        let key = P256.KeyAgreement.PrivateKey().publicKey.x963Representation.base64URL
        let e = email.map { "&e=\($0)" } ?? ""
        return try RemotePairingInvitation(url: URL(string: "auxremote://pair?v=2&id=\(hostID)&name=Mac&account=3&rh=cloud-1&pk=\(key)&s=\(secret.base64URL)&p=21530\(e)")!)
    }

    @Test func invitationCarriesTheAccountEmailWhenTheMacSendsIt() throws {
        #expect(try invitation(email: "%20Taylor@Example.com").email == "taylor@example.com")
        #expect(try invitation().email == nil)
        #expect(try invitation(email: "").email == nil)
    }

    /// The Mac's fixed vector (Aux apps/daemon/test/remote-pairing-sign-in.test.mjs): secret 00…1f, nonce 60…6b, k 40…5f,
    /// the phone's key from private scalar 01…20.
    enum Vector {
        static let secret = Data(0x00...0x1f), hostID = "6f9619ff-8b86-4d01-b42d-00c04fc964ff"
        static let nonce = Data(0x60...0x6b), k = Data(0x40...0x5f), deviceID = "7d444840-9dc0-4b4f-9d6e-1f0b0a3e5c11"
        static let key = "93e063d57f5115a75502508244b0c510958c8661a779ab9b95aa5f083b17f143"
        static let sealed = "YGFiY2RlZmdoaWprATn8cwTU7xvirCP3FGFCWpiIwdYodI4yB1rcv3VjpiqBT_saqG_p_KMc84lOw2IbH7MY0i1X_rkvh0eaJ_PicesBfI5GtlcdXPhIBEnHNwDtzg71jjx4qiqk4eSPaFI8Tt1Jqptz7Oa4FjXorKgdI9SAiWUzEak2pn1xsYCqDGMy4-xogSKPel-gHobdyKoikxBykH0B0IjFoMG8jctT3JOy028EoG-BPbI8BpftI8vS6yj8ulPOS_c1tvw9t6UaaIEABcz9Rv6HLIBflWqhmYty6SkxnV2JN6dHYtlYBaM4BmQ9el5DQXuVAK9-nZAq5zDRSexlcQ"
        static let proofHash = "yipP5yf6rs8W7NEwqG4IhcVUDAU3U0BEUHHAZXVV_UI"
        static func phonePub() throws -> Data { try P256.KeyAgreement.PrivateKey(rawRepresentation: Data(0x01...0x20)).publicKey.x963Representation }
    }

    private func open(_ sealed: String, hostID: String = Vector.hostID) throws -> RemotePairingSignIn.Payload {
        let box = try AES.GCM.SealedBox(combined: try #require(Data(base64URL: sealed)))
        let key = RemotePairingSignIn.key(secret: Vector.secret, hostID: hostID)
        return try JSONDecoder().decode(RemotePairingSignIn.Payload.self, from: AES.GCM.open(box, using: key, authenticating: RemotePairingSignIn.aad))
    }

    @Test func pairingSignInSealsWhatTheMacOpens() throws {
        let expected = RemotePairingSignIn.Payload(k: Vector.k.base64URL, deviceId: Vector.deviceID, phonePub: try Vector.phonePub().base64URL, name: "Aux on iPhone")
        #expect(RemotePairingSignIn.key(secret: Vector.secret, hostID: Vector.hostID).withUnsafeBytes { Data($0) }.map { String(format: "%02x", $0) }.joined() == Vector.key)
        #expect(try open(Vector.sealed) == expected)

        let request = try RemotePairingSignIn(invitation: invitation(secret: Vector.secret, hostID: Vector.hostID), deviceID: Vector.deviceID,
                                              phonePub: Vector.phonePub(), name: "Aux on iPhone", k: Vector.k, nonce: AES.GCM.Nonce(data: Vector.nonce))
        #expect(try open(request.sealed) == expected)
        #expect(request.proofHash == Vector.proofHash && request.proofHash.count == 43)
        #expect(!request.sealed.contains("=") && Data(base64URL: request.sealed)?.prefix(12) == Vector.nonce)
        // Bound to that Mac: another host's id derives another key.
        #expect(throws: Error.self) { try open(request.sealed, hostID: "00000000-0000-4000-8000-000000000000") }
    }

    @Test func rescanningTheSameCodeRepeatsItsProof() throws {
        let first = try invitation(secret: Data(repeating: 9, count: 32), hostID: "mac-rescan")
        let again = try invitation(secret: Data(repeating: 9, count: 32), hostID: "mac-rescan")
        let other = try invitation(secret: Data(repeating: 8, count: 32), hostID: "mac-rescan")
        #expect(PairingProofs.shared.k(for: first) == PairingProofs.shared.k(for: again))
        #expect(PairingProofs.shared.k(for: first) != PairingProofs.shared.k(for: other))
    }

    @Test func nodeCiphertextOpensWithTheSameBoundHeader() throws {
        let aad = try remoteSealedAAD(hostID: "host", phoneID: "phone", accountID: 3, role: "client",
                                      ch: "ws", id: "request", dir: "frame", path: "/agents/chat/s1")
        #expect(String(decoding: aad, as: UTF8.self) == "[2,\"host\",\"phone\",3,\"client\",\"ws\",\"request\",\"frame\",\"/agents/chat/s1\"]")
        let text = "Y5ohWY_chKZgQ3BDxidsHdrDloSUyCgoztTedkNHV2ZQbnoMvIsecb_xOVAMLDoetMGRO7ApKuFuQisLHuZr727QXb3eJv20CIWwlAvhAhlaARxZKoff2ZfC4U0Nj-Nr9U7y86D3xKMiuXoH"
        let normalized = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        let bytes = Data(base64Encoded: normalized + String(repeating: "=", count: (4 - normalized.count % 4) % 4))!
        let box = try ChaChaPoly.SealedBox(nonce: ChaChaPoly.Nonce(data: Data(repeating: 0, count: 12)),
                                           ciphertext: bytes.dropLast(16), tag: bytes.suffix(16))
        let opened = try ChaChaPoly.open(box, using: SymmetricKey(data: Data(0..<32)), authenticating: aad)
        #expect(String(decoding: opened, as: UTF8.self) == "{\"ch\":\"ws\",\"id\":\"request\",\"dir\":\"frame\",\"path\":\"/agents/chat/s1\",\"payload\":{\"op\":\"command\"}}")
        let wrong = try remoteSealedAAD(hostID: "host", phoneID: "phone", accountID: 3, role: "client",
                                        ch: "ws", id: "request", dir: "frame", path: "/agents/chat/other")
        #expect(throws: Error.self) { try ChaChaPoly.open(box, using: SymmetricKey(data: Data(0..<32)), authenticating: wrong) }
    }

    @Test func nodeHandshakeDerivesTheSameKeysAndProof() throws {
        func pair(_ scalar: UInt8) throws -> P256.KeyAgreement.PrivateKey {
            try P256.KeyAgreement.PrivateKey(rawRepresentation: Data(repeating: 0, count: 31) + Data([scalar]))
        }
        let phone = try pair(1), mac = try pair(2), phoneEphemeral = try pair(3), macEphemeral = try pair(4)
        let keys = RemoteSealedKeys(
            ephemeral: try phoneEphemeral.sharedSecretFromKeyAgreement(with: macEphemeral.publicKey),
            identity: try phone.sharedSecretFromKeyAgreement(with: mac.publicKey),
            secret: Data(repeating: 7, count: 32),
            client: Data("{\"type\":\"hello\",\"v\":2,\"deviceId\":\"phone\"}".utf8),
            host: Data("{\"type\":\"hello\",\"v\":2,\"hostId\":\"host\"}".utf8))
        let combined = keys.clientToHost.withUnsafeBytes { Data($0) } + keys.hostToClient.withUnsafeBytes { Data($0) }
            + keys.confirmation.withUnsafeBytes { Data($0) }
        #expect(combined.map { String(format: "%02x", $0) }.joined() == "10c18d15212e6e9655f8b31f7078fb4886b06c09cd92244439303e0a52d7275901d022f21901f142653a28fda544540d9f52097aee380b6b5f952f315969c03afb9196ce16ccd7e7e3fcfb3bb43c3532fe2c0c939e1a9fe46aa37c6bd810ba3c")
        #expect(keys.proof("client").map { String(format: "%02x", $0) }.joined() == "c3e3584b99f6c81dfa8e10d6b91317c184a7af2caa6a2105370f1d770d750503")
    }

    @Test func lanProbePrefersTheWorkingAddressAndBacksOffOffNetwork() {
        let now = Date(timeIntervalSince1970: 1_000)
        var route = RemoteDirectRouteState()
        #expect(route.candidates(["192.168.1.9", "10.0.0.3", "100.70.1.4"]) == ["192.168.1.9", "100.70.1.4"])
        route.succeeded(address: "100.70.1.4", at: now)
        #expect(route.candidates(["192.168.1.9", "100.70.1.4"]) == ["100.70.1.4", "192.168.1.9"])
        let reserved = route.reserveProbe(at: now)
        let concurrent = route.reserveProbe(at: now)
        #expect(reserved && !concurrent)
        #expect(!route.mayAttempt(at: now.addingTimeInterval(10)))
        route.failed(at: now)
        #expect(route.mayAttempt(at: now.addingTimeInterval(30)))
        route.failed(at: now.addingTimeInterval(30))
        #expect(!route.mayAttempt(at: now.addingTimeInterval(59)))
        #expect(route.mayAttempt(at: now.addingTimeInterval(90)))
        route.succeeded(address: "192.168.1.9", at: now.addingTimeInterval(90))
        #expect(route.mayAttempt(at: now.addingTimeInterval(90)))
        #expect(route.failures == 0)
    }

    @Test func aSealedStatusCanReplacePrivateAddressesWithoutChangingThePairing() throws {
        let pair = RemotePairedHost(hostID: "mac", hostName: "Mac", relayHostID: "cloud", accountID: 42,
                                    publicKey: Data(repeating: 1, count: 65), addresses: ["192.168.1.9"], port: 21530)
        #expect(pair.withStatusAddresses([:]) == nil)
        #expect(pair.withStatusAddresses(["privateAddresses": ["192.168.1.9", "8.8.8.8"]]) == nil)
        #expect(pair.withStatusAddresses(["privateAddresses": ["100.63.1.9"]]) == nil)
        #expect(pair.withStatusAddresses(["privateAddresses": ["192.168.01.9"]]) == nil)
        #expect(pair.withStatusAddresses(["privateAddresses": ["127.0.0.1"]]) == nil)
        #expect(pair.withStatusAddresses(["privateAddresses": ["192.168.1.9"]]) == nil)

        let refreshed = try #require(pair.withStatusAddresses(["privateAddresses": ["10.0.0.3", "100.70.1.4", "100.70.1.4"]]))
        #expect(refreshed == RemotePairedHost(hostID: pair.hostID, hostName: pair.hostName, relayHostID: pair.relayHostID,
                                             accountID: pair.accountID, publicKey: pair.publicKey,
                                             addresses: ["10.0.0.3", "100.70.1.4"], port: pair.port))
        #expect(refreshed.withStatusAddresses(["privateAddresses": []])?.addresses == [])
        #expect(RemoteLocalReach(lan: false, tunnel: true).reachable(refreshed.addresses) == ["100.70.1.4"])
    }

}
