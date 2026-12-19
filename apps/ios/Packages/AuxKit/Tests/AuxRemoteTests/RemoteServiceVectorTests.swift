import CryptoKit
import Foundation
import Testing
@testable import AuxRemote

/// The post-quantum service channel's frozen vectors (the monorepo's packages/service-channel/vectors.json): every
/// deterministic value byte for byte, and the same inputs accepted or refused as the reference and the Worker do.
@Suite("The service channel matches the frozen vectors")
struct RemoteServiceVectorTests {
    typealias Wire = RemoteServiceWire

    nonisolated(unsafe) static let v: [String: Any] = {
        let url = Bundle.module.url(forResource: "service-channel-vectors", withExtension: "json", subdirectory: "Fixtures")!
        return try! JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any]
    }()
    static func at(_ path: String) -> Any { path.split(separator: ".").reduce(v as Any) { ($0 as! [String: Any])[String($1)]! } }
    static func bytes(_ path: String) -> Data { try! Wire.decode64(at(path) as! String) }
    static func number(_ path: String) -> UInt64 { (at(path) as! NSNumber).uint64Value }
    static var now: UInt64 { number("now") }
    static var root: MLDSA65.PublicKey { try! Wire.mlDsaKey(spki: bytes("keys.root.spki")) }
    static var bundle: Wire.Bundle { try! Wire.Bundle(decoding: bytes("offer.bundle")) }
    static var session: Wire.SessionKeys {
        Wire.session(secret: SymmetricKey(data: bytes("session.sharedSecret")), offer: bytes("offer.bytes"), ciphertext: bytes("session.kemCiphertext"))
    }
    static func headers(_ path: String) -> Wire.Headers { (at(path) as! [[String]]).map { (name: $0[0], value: $0[1]) } }
    static func same(_ a: Wire.Headers, _ b: Wire.Headers) -> Bool { a.map { [$0.name, $0.value] } == b.map { [$0.name, $0.value] } }

    @Test func theKeysComeFromTheirSeeds() throws {
        let root = try MLDSA65.PrivateKey(seedRepresentation: Self.bytes("keys.root.seed"), publicKey: nil)
        let signer = try MLDSA65.PrivateKey(seedRepresentation: Self.bytes("keys.signer.seed"), publicKey: nil)
        let kem = try MLKEM768.PrivateKey(seedRepresentation: Self.bytes("keys.kem.seed"), publicKey: nil)
        #expect(try Wire.mlDsaKey(spki: Self.bytes("keys.root.spki")).rawRepresentation == root.publicKey.rawRepresentation)
        #expect(try Wire.mlDsaKey(spki: Self.bytes("keys.signer.spki")).rawRepresentation == signer.publicKey.rawRepresentation)
        #expect(try Wire.mlKemKey(spki: Self.bytes("keys.kem.spki")).rawRepresentation == kem.publicKey.rawRepresentation)
    }

    @Test func theDelegationAndOfferEncodeAndDecodeExactly() throws {
        let fields = Wire.Delegation(signerID: Self.at("delegation.fields.signerId") as! String, epoch: Self.number("delegation.fields.epoch"),
                                     notAfter: Self.number("delegation.fields.notAfter"), audiences: Self.at("delegation.fields.audiences") as! [String],
                                     signerSPKI: Self.bytes("delegation.fields.signerSpki"))
        #expect(try fields.encoded() == Self.bytes("delegation.bytes"))
        #expect(try Wire.Delegation(decoding: Self.bytes("delegation.bytes")) == fields)
        let offer = Wire.Offer(audience: Self.at("offer.fields.audience") as! String, clientNonce: Self.bytes("offer.fields.clientNonce"),
                               serverNonce: Self.bytes("offer.fields.serverNonce"), offerID: Self.bytes("offer.fields.offerId"),
                               epoch: Self.number("offer.fields.epoch"), expiresAt: Self.number("offer.fields.expiresAt"),
                               signerID: Self.at("offer.fields.signerId") as! String, kemSPKI: Self.bytes("offer.fields.kemSpki"))
        #expect(try offer.encoded() == Self.bytes("offer.bytes"))
        #expect(try Wire.Offer(decoding: Self.bytes("offer.bytes")) == offer)
        let bundle = Self.bundle
        #expect(bundle == Wire.Bundle(delegation: Self.bytes("delegation.bytes"), delegationSignature: Self.bytes("delegation.rootSignature"),
                                      signed: Self.bytes("offer.bytes"), signature: Self.bytes("offer.signature")))
        #expect(try bundle.encoded() == Self.bytes("offer.bundle"))
    }

    @Test func theOfferVerifiesOnlyForItsRequest() throws {
        let nonce = Self.bytes("offer.fields.clientNonce"), now = Self.now
        let offer = try Wire.verifyOffer(root: Self.root, Self.bundle, audience: "api.withaux.com", clientNonce: nonce, minimumEpoch: 1, now: now)
        #expect(offer.offerID == Self.bytes("offer.fields.offerId"))
        func refused(root: MLDSA65.PublicKey = Self.root, _ bundle: Wire.Bundle = Self.bundle, audience: String = "api.withaux.com",
                     nonce: Data = nonce, floor: UInt64 = 1, at time: UInt64 = now) -> Bool {
            (try? Wire.verifyOffer(root: root, bundle, audience: audience, clientNonce: nonce, minimumEpoch: floor, now: time)) == nil
        }
        #expect(refused(root: try MLDSA65.PrivateKey().publicKey))
        #expect(refused(audience: "relay.withaux.com"))
        #expect(refused(nonce: Data(repeating: 0x40, count: 32)))
        #expect(throws: Wire.Stale.self) {
            try Wire.verifyOffer(root: Self.root, Self.bundle, audience: "api.withaux.com", clientNonce: nonce, minimumEpoch: 2, now: now)
        }
        #expect(refused(at: Self.number("delegation.fields.notAfter")))
        for path in [\Wire.Bundle.delegation, \.delegationSignature, \.signed, \.signature] {
            var tampered = Self.bundle
            tampered[keyPath: path][100] ^= 1
            #expect(refused(tampered))
        }
    }

    @Test func theSessionAndMessageKeysMatch() throws {
        let kem = try MLKEM768.PrivateKey(seedRepresentation: Self.bytes("keys.kem.seed"), publicKey: nil)
        #expect(try kem.decapsulate(Self.bytes("session.kemCiphertext")).withUnsafeBytes { Data($0) } == Self.bytes("session.sharedSecret"))
        let session = Self.session
        #expect(session.offerHash == Self.bytes("session.offerHash"))
        #expect(session.clientToServer.withUnsafeBytes { Data($0) } == Self.bytes("session.clientToServer"))
        #expect(session.serverToClient.withUnsafeBytes { Data($0) } == Self.bytes("session.serverToClient"))
        let id = Self.bytes("request.requestId")
        #expect(Wire.messageKeyBytes(session, requestID: id, .request) == Self.bytes("request.messageKey"))
        #expect(Wire.messageKeyBytes(session, requestID: id, .response) == Self.bytes("response.messageKey"))
    }

    @Test func theRequestSealsByteForByte() throws {
        let head = try Wire.requestHead(method: Self.at("request.head.method") as! String, target: Self.at("request.head.target") as! String,
                                        headers: Self.headers("request.head.headers"), length: Int(Self.number("request.head.length")))
        #expect(head == Self.bytes("request.headBytes"))
        let body = Data((0..<70_000).map { UInt8($0 % 251) })
        let key = Wire.messageKey(Self.session, requestID: Self.bytes("request.requestId"), .request)
        #expect(try Wire.sealMessage(key, head: head, body: body) == Self.bytes("request.sealed"))
        #expect(Wire.dispatchPrefix(requestID: Self.bytes("request.requestId"), ciphertext: Self.bytes("session.kemCiphertext")) == Self.bytes("request.dispatchPrefixFirst"))
        #expect(Wire.dispatchPrefix(requestID: Self.bytes("request.requestId"), ciphertext: nil) == Self.bytes("request.dispatchPrefixLater"))
    }

    @Test func theResponseOpensAndSealsByteForByte() throws {
        let key = Wire.messageKey(Self.session, requestID: Self.bytes("request.requestId"), .response)
        let (head, body) = try Wire.openResponse(key, Self.bytes("response.sealed"))
        #expect(head.status == 200 && head.length == 16 && Self.same(head.headers, Self.headers("response.head.headers")))
        #expect(body == Self.bytes("response.body"))
        #expect(try head.encoded() == Self.bytes("response.headBytes"))
        #expect(try Wire.sealMessage(key, head: try head.encoded(), body: body) == Self.bytes("response.sealed"))
        // A frame changed, cut short, under the request's key, or with bytes after it: never opened.
        var flipped = Self.bytes("response.sealed")
        flipped[40] ^= 1
        #expect((try? Wire.openResponse(key, flipped)) == nil)
        #expect((try? Wire.openResponse(key, Self.bytes("response.sealed").dropLast(30))) == nil)
        #expect((try? Wire.openResponse(Wire.messageKey(Self.session, requestID: Self.bytes("request.requestId"), .request), Self.bytes("response.sealed"))) == nil)
        #expect((try? Wire.openResponse(key, Self.bytes("response.sealed") + Data([0]))) == nil)
    }

    @Test func theUnstartedProofVerifiesForItsRequestOnly() throws {
        let offerID = Self.bytes("offer.fields.offerId"), requestID = Self.bytes("request.requestId")
        #expect(try Wire.unstarted(audience: "api.withaux.com", offerID: offerID, requestID: requestID) == Self.bytes("unstarted.bytes"))
        let proof = try Wire.Bundle(decoding: Self.bytes("unstarted.bundle"))
        #expect(Wire.verifyUnstarted(root: Self.root, proof, audience: "api.withaux.com", offerID: offerID, requestID: requestID, minimumEpoch: 1, now: Self.now))
        #expect(!Wire.verifyUnstarted(root: Self.root, proof, audience: "api.withaux.com", offerID: offerID, requestID: Data(count: 16), minimumEpoch: 1, now: Self.now))
        #expect(!Wire.verifyUnstarted(root: Self.root, Self.bundle, audience: "api.withaux.com", offerID: offerID, requestID: requestID, minimumEpoch: 1, now: Self.now))
    }

    @Test func theSocketAckOpensUnderTheResponseKey() throws {
        let key = Wire.messageKey(Self.session, requestID: Self.bytes("request.requestId"), .response)
        let head = try Wire.socketAnswer(Data((Self.at("socketAck") as! String).utf8), key)
        #expect(head.status == 101 && Self.same(head.headers, [(name: "aux-relay-features", value: "sealed-v2,sealed-refuse-v1")]))
        #expect((try? Wire.socketAnswer(Data(#"{"ch":"auth","ack":"AA"}"#.utf8), key)) == nil)
    }

    @Test func onlyCanonicalEncodingsAreTaken() throws {
        let offer = Self.at("offer.fields.offerId") as! String
        #expect(throws: Wire.Malformed.self) { try Wire.decode64(offer + "=") }
        #expect(throws: Wire.Malformed.self) { try Wire.decode64(String(offer.dropLast()) + "x") }
        #expect(throws: Wire.Malformed.self) { try Wire.Delegation(decoding: Self.bytes("delegation.bytes") + Data([0])) }
        // Header names in order, lowercase and carried, or nothing is sealed.
        #expect(throws: Wire.Malformed.self) { try Wire.requestHead(method: "GET", target: "/a", headers: [(name: "b", value: ""), (name: "a", value: "")], length: 0) }
        #expect(throws: Wire.Malformed.self) { try Wire.requestHead(method: "GET", target: "/a", headers: [(name: "Accept", value: "")], length: 0) }
        #expect(throws: Wire.Malformed.self) { try Wire.requestHead(method: "GET", target: "/a", headers: [(name: "cookie", value: "a")], length: 0) }
        #expect(throws: Wire.Malformed.self) { try Wire.requestHead(method: "get", target: "/a", headers: [], length: 0) }
        #expect(throws: Wire.Malformed.self) { try Wire.requestHead(method: "GET", target: "//elsewhere/a", headers: [], length: 0) }
        #expect(Self.same(Wire.headers(["Authorization": "Bearer t", "Cookie": "c", "Content-Type": "application/json", "Host": "h"]),
                          [(name: "authorization", value: "Bearer t"), (name: "content-type", value: "application/json")]))
    }

    @Test func audiencesAreTheReferencesOwn() throws {
        #expect(try Wire.audience(of: URL(string: "https://api.withaux.com")!) == "api.withaux.com")
        #expect(try Wire.audience(of: URL(string: "https://relay.withaux.com/")!) == "relay.withaux.com")
        #expect(try Wire.audience(of: URL(string: "https://dev-cloud.withaux.com")!) == "https://dev-cloud.withaux.com")
        #expect(try Wire.audience(of: URL(string: "http://127.0.0.1:8787/team/")!) == "http://127.0.0.1:8787/team")
        #expect(try Wire.audience(of: URL(string: "https://API.withaux.com:443")!) == "api.withaux.com")
    }

    @Test func aGzipAnswerDecodes() throws {
        // `printf '{"applied":true}' | gzip -n`
        let compressed = Data(base64Encoded: "H4sIAAAAAAAAA6tWSiwoyMlMTVGyKikqTa0FAICU46cQAAAA")!
        #expect(try Wire.gunzip(compressed) == Data(#"{"applied":true}"#.utf8))
        #expect((try? Wire.gunzip(compressed.dropLast(4))) == nil)
        #expect((try? Wire.gunzip(compressed + Data([1]))) == nil)
    }
}
