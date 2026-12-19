import CryptoKit
import Foundation
import Testing
@testable import AuxLink

@Suite struct HandshakeTests {
    let macKey = P256.KeyAgreement.PrivateKey()
    let identity = LinkPhoneIdentity(phoneID: "phone-1", privateKey: .init())
    let secret = Data.random(count: 32)

    func phone(_ mode: LinkHandshakeMode, secret: Data? = nil, macKey: P256.KeyAgreement.PublicKey? = nil) throws -> LinkHandshake {
        try LinkHandshake(
            mode: mode,
            identity: identity,
            phoneName: "Test iPhone",
            macPublicKey: (macKey ?? self.macKey.publicKey).x963Representation,
            secret: secret
        )
    }

    var responder: LinkHandshakeResponder { LinkHandshakeResponder(macID: "mac-1", staticKey: macKey) }

    @Test func pairsAndTalksBothWays() throws {
        let phone = try phone(.pair, secret: secret)
        let hello = try LinkJSON.decoder().decode(ClientHello.self, from: phone.clientHello)
        #expect(hello.mode == .pair && hello.v == 1 && hello.phoneName == "Test iPhone")
        #expect(Data(base64URLEncoded: hello.nonce)?.count == 16)

        var mac = try responder.respond(to: phone.clientHello, pairingSecret: secret, knownPhoneKeys: [])
        #expect(mac.phonePublicKey == identity.publicKey)
        var established = try phone.receiveServerHello(mac.serverHello, expectedMacID: "mac-1")
        let welcomeFrame = try responder.acceptAuth(established.authFrame, pending: &mac, macName: "Studio")
        let welcome = try phone.receiveWelcome(welcomeFrame, established: &established)
        #expect(welcome.macName == "Studio")
        #expect(welcome.capabilities?.contains("agent") == true)

        let up = try established.session.seal(Data(#"{"id":1,"method":"ping","params":{}}"#.utf8))
        #expect(try mac.session.open(up) == Data(#"{"id":1,"method":"ping","params":{}}"#.utf8))
        let down = try mac.session.seal(Data(#"{"id":1,"result":{}}"#.utf8))
        #expect(try established.session.open(down) == Data(#"{"id":1,"result":{}}"#.utf8))
        #expect(established.session.sendCounter == 2 && established.session.receiveCounter == 2)
    }

    @Test func resumesOnlyForKnownPhones() throws {
        let unknown = try phone(.resume)
        #expect(throws: LinkError.rejected("This phone isn't paired.")) {
            try responder.respond(to: unknown.clientHello, pairingSecret: nil, knownPhoneKeys: [])
        }

        let phone = try phone(.resume)
        var mac = try responder.respond(to: phone.clientHello, pairingSecret: secret, knownPhoneKeys: [identity.publicKey])
        var established = try phone.receiveServerHello(mac.serverHello, expectedMacID: "mac-1")
        let welcome = try phone.receiveWelcome(try responder.acceptAuth(established.authFrame, pending: &mac, macName: "Studio"), established: &established)
        #expect(welcome.type == "welcome")
    }

    @Test func wrongSecretFailsTheProof() throws {
        let phone = try phone(.pair, secret: Data.random(count: 32))
        var mac = try responder.respond(to: phone.clientHello, pairingSecret: secret, knownPhoneKeys: [])
        let established = try phone.receiveServerHello(mac.serverHello, expectedMacID: nil)
        #expect(throws: LinkError.handshakeFailed("The phone's proof didn't match.")) {
            try responder.acceptAuth(established.authFrame, pending: &mac, macName: "Studio")
        }
    }

    @Test func impostorMacCannotProveItself() throws {
        // The phone expects `macKey`, but a different Mac answers. It can't produce matching keys.
        let impostor = LinkHandshakeResponder(macID: "mac-1", staticKey: .init())
        let phone = try phone(.resume)
        var fake = try impostor.respond(to: phone.clientHello, pairingSecret: nil, knownPhoneKeys: [identity.publicKey])
        let established = try phone.receiveServerHello(fake.serverHello, expectedMacID: "mac-1")
        #expect(throws: LinkError.self) { try impostor.acceptAuth(established.authFrame, pending: &fake, macName: "Fake") }
    }

    @Test func rejectsADifferentMacID() throws {
        let phone = try phone(.resume)
        let mac = try responder.respond(to: phone.clientHello, pairingSecret: nil, knownPhoneKeys: [identity.publicKey])
        #expect(throws: LinkError.handshakeFailed("That address belongs to a different Mac.")) {
            try phone.receiveServerHello(mac.serverHello, expectedMacID: "mac-2")
        }
    }

    @Test func surfacesRejections() throws {
        let phone = try phone(.pair, secret: secret)
        #expect(throws: LinkError.rejected("No pairing code is open.")) {
            try phone.receiveServerHello(Data(#"{"type":"reject","reason":"No pairing code is open."}"#.utf8), expectedMacID: nil)
        }
        #expect(throws: LinkError.unsupportedVersion(2)) {
            try phone.receiveServerHello(Data(#"{"type":"reject","reason":"v2 only","v":2}"#.utf8), expectedMacID: nil)
        }

        let mac = try responder.respond(to: phone.clientHello, pairingSecret: secret, knownPhoneKeys: [])
        var established = try phone.receiveServerHello(mac.serverHello, expectedMacID: nil)
        #expect(throws: LinkError.rejected("The pairing code didn't match.")) {
            try phone.receiveWelcome(Data(#"{"type":"reject","reason":"The pairing code didn't match."}"#.utf8), established: &established)
        }
    }

    @Test func encryptedRejectAfterAuth() throws {
        let phone = try phone(.pair, secret: secret)
        var mac = try responder.respond(to: phone.clientHello, pairingSecret: secret, knownPhoneKeys: [])
        var established = try phone.receiveServerHello(mac.serverHello, expectedMacID: nil)
        _ = try mac.session.open(established.authFrame)
        let reject = try mac.session.seal(Data(#"{"type":"reject","reason":"Taylor declined."}"#.utf8))
        #expect(throws: LinkError.rejected("Taylor declined.")) { try phone.receiveWelcome(reject, established: &established) }
    }

    @Test func rejectsReplayedAndReorderedFrames() throws {
        let key = SymmetricKey(size: .bits256)
        var sender = LinkSecureSession(sendKey: key, receiveKey: key)
        var receiver = LinkSecureSession(sendKey: key, receiveKey: key)
        let first = try sender.seal(Data("first".utf8))
        let second = try sender.seal(Data("second".utf8))

        #expect(throws: LinkProtocolError.decryptionFailed) { try receiver.open(second) }
        #expect(try receiver.open(first) == Data("first".utf8))
        #expect(throws: LinkProtocolError.decryptionFailed) { try receiver.open(first) }
        #expect(try receiver.open(second) == Data("second".utf8))

        var tampered = try sender.seal(Data("third".utf8))
        tampered[0] ^= 1
        #expect(throws: LinkProtocolError.decryptionFailed) { try receiver.open(tampered) }
        #expect(throws: LinkProtocolError.frameTooShort) { try receiver.open(Data(count: 15)) }
        #expect(receiver.receiveCounter == 2)
    }

    @Test func pairModeNeedsTheSecret() {
        #expect(throws: LinkError.self) { try phone(.pair, secret: nil) }
    }
}
