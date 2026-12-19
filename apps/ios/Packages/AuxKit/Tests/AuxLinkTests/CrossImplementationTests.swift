import AuxCore
import CryptoKit
import Foundation
import Testing
@testable import AuxLink

/// Checks Swift against vectors written by tools/aux-link-dev-server/vectors.mjs.
@Suite struct CrossImplementationTests {
    struct Vectors: Decodable {
        struct Exchange: Decodable {
            let clientHello, serverHello, salt, c2s, s2c, confirm, phoneProof, macProof: String
            let authPlaintext, authFrame, welcomePlaintext, welcomeFrame: String
            let requestPlaintext, requestFrame, snapshotPlaintext, snapshotFrame: String?
        }

        let macID, phoneID, pairingCode, invitationURL: String
        let phoneStaticPrivate, phoneStaticPublic, phoneEphemeralPrivate, phoneEphemeralPublic: String
        let macStaticPrivate, macStaticPublic, macEphemeralPrivate, macEphemeralPublic: String
        let pair, resume: Exchange
    }

    let vectors: Vectors

    init() throws {
        let url = try #require(Bundle.module.url(forResource: "vectors", withExtension: "json", subdirectory: "Fixtures"))
        vectors = try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: url))
    }

    func bytes(_ text: String) throws -> Data { try #require(Data(base64URLEncoded: text)) }
    func key(_ text: String) throws -> P256.KeyAgreement.PrivateKey { try .init(rawRepresentation: bytes(text)) }

    @Test func publicKeysMatch() throws {
        #expect(try key(vectors.phoneStaticPrivate).publicKey.x963Representation == bytes(vectors.phoneStaticPublic))
        #expect(try key(vectors.phoneEphemeralPrivate).publicKey.x963Representation == bytes(vectors.phoneEphemeralPublic))
        #expect(try key(vectors.macStaticPrivate).publicKey.x963Representation == bytes(vectors.macStaticPublic))
        #expect(try key(vectors.macEphemeralPrivate).publicKey.x963Representation == bytes(vectors.macEphemeralPublic))
    }

    func derive(_ exchange: Vectors.Exchange, secret: Data?, asMac: Bool = false) throws -> LinkSessionKeys {
        let phoneStatic = try key(vectors.phoneStaticPrivate), phoneEphemeral = try key(vectors.phoneEphemeralPrivate)
        let macStatic = try key(vectors.macStaticPrivate), macEphemeral = try key(vectors.macEphemeralPrivate)
        let ephemeralShared = asMac
            ? try macEphemeral.sharedSecretFromKeyAgreement(with: phoneEphemeral.publicKey)
            : try phoneEphemeral.sharedSecretFromKeyAgreement(with: macEphemeral.publicKey)
        let staticShared = asMac
            ? try macStatic.sharedSecretFromKeyAgreement(with: phoneStatic.publicKey)
            : try phoneStatic.sharedSecretFromKeyAgreement(with: macStatic.publicKey)
        return LinkSessionKeys.derive(
            ephemeralShared: ephemeralShared.rawData,
            staticShared: staticShared.rawData,
            secret: secret,
            clientHello: try bytes(exchange.clientHello),
            serverHello: try bytes(exchange.serverHello)
        )
    }

    func expectKeys(_ keys: LinkSessionKeys, match exchange: Vectors.Exchange) throws {
        #expect(keys.salt == (try bytes(exchange.salt)))
        #expect(keys.clientToServer.withUnsafeBytes { Data($0) } == (try bytes(exchange.c2s)))
        #expect(keys.serverToClient.withUnsafeBytes { Data($0) } == (try bytes(exchange.s2c)))
        #expect(keys.confirm.withUnsafeBytes { Data($0) } == (try bytes(exchange.confirm)))
        #expect(keys.proof("phone") == (try bytes(exchange.phoneProof)))
        #expect(keys.proof("mac") == (try bytes(exchange.macProof)))
    }

    @Test func derivesNodePairKeys() throws {
        let secret = try bytes(vectors.pairingCode)
        try expectKeys(derive(vectors.pair, secret: secret), match: vectors.pair)
        try expectKeys(derive(vectors.pair, secret: secret, asMac: true), match: vectors.pair)
    }

    @Test func derivesNodeResumeKeys() throws {
        try expectKeys(derive(vectors.resume, secret: nil), match: vectors.resume)
        #expect(try derive(vectors.resume, secret: nil).salt != (try bytes(vectors.pair.salt)))
    }

    @Test func sealsAndOpensNodeFrames() throws {
        let keys = try derive(vectors.pair, secret: bytes(vectors.pairingCode))
        var phone = LinkSecureSession(sendKey: keys.clientToServer, receiveKey: keys.serverToClient)

        #expect(try phone.seal(Data(vectors.pair.authPlaintext.utf8)) == (try bytes(vectors.pair.authFrame)))
        let welcomeData = try phone.open(bytes(vectors.pair.welcomeFrame))
        #expect(String(decoding: welcomeData, as: UTF8.self) == vectors.pair.welcomePlaintext)
        let welcome = try LinkJSON.decoder().decode(WelcomeMessage.self, from: welcomeData)
        #expect(keys.verify("mac", proof: try bytes(#require(welcome.mac))))
        #expect(welcome.hosts == ["192.168.1.20", "vector-mac.local"])

        let request = try #require(vectors.pair.requestPlaintext)
        #expect(try phone.seal(Data(request.utf8)) == (try bytes(#require(vectors.pair.requestFrame))))

        let snapshotData = try phone.open(bytes(#require(vectors.pair.snapshotFrame)))
        #expect(String(decoding: snapshotData, as: UTF8.self) == vectors.pair.snapshotPlaintext)

        let snapshot = try LinkJSON.decoder().decode(ResultEnvelope<LinkSnapshot>.self, from: snapshotData).result
        #expect(snapshot.revision == 1)
        #expect(snapshot.spaces.map(\.name) == ["Personal", "Work", "Research"])
        #expect(snapshot.spaces[0].icon == "🏠")
        #expect(snapshot.spaces[0].theme?.tint.hex == "#1F7AE0")
        #expect(snapshot.spaces[0].theme?.modes?.dark.accent.hex == "#6DABDD")
        #expect(snapshot.tabs.count == 8)
        #expect(snapshot.tabs[0].lastActiveAt == Date(timeIntervalSince1970: 1_748_779_200 - 120))
        #expect(snapshot.agent == AgentIdentity(look: .ocean))
        #expect(snapshot.chats.map(\.status) == [.working, .needsApproval, .unread])

        // A frame replayed at the next counter must not open.
        #expect(throws: LinkProtocolError.decryptionFailed) { try phone.open(bytes(vectors.pair.welcomeFrame)) }
    }

    @Test func parsesNodeInvitation() throws {
        let invitation = try PairingInvitation(url: #require(URL(string: vectors.invitationURL)))
        #expect(invitation.macID == vectors.macID)
        #expect(invitation.macName == "Taylor’s MacBook Pro & Co")
        #expect(invitation.macPublicKey == (try bytes(vectors.macStaticPublic)))
        #expect(invitation.secret == (try bytes(vectors.pairingCode)))
        #expect(invitation.hosts == ["192.168.1.20", "vector-mac.local", "vector-mac.tail1234.ts.net", "100.101.102.103"])
        #expect(invitation.port == 21530)
    }
}
