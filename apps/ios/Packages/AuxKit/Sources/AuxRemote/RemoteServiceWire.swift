import CryptoKit
import Foundation
import zlib

/// Paired service channel v1. See packages/service-channel/protocol.ts and the shared test vectors.
/// An offline ML-DSA-65 root delegates an online signer. For each client nonce
/// the signer signs an offer carrying a fresh ML-KEM-768 key; HKDF turns the encapsulated secret into one key per direction,
/// and every request and response is a sealed head, its body in sealed 64 KiB chunks and a sealed end frame.
enum RemoteServiceWire {
    static let signatureBytes = 3309, kemCiphertextBytes = 1088, nonceBytes = 32, idBytes = 16, chunkBytes = 65_536
    static let productionAudiences: Set<String> = ["api.withaux.com", "relay.withaux.com"]
    private static let maxHeadBytes = 256 * 1024, maxSafe: UInt64 = (1 << 53) - 1
    private static func domain(_ text: String) -> Data { Data("\(text)\0".utf8) }
    private static let signer = domain("Aux service signer v2"), offer = domain("Aux service offer v1"), unstarted = domain("Aux service unstarted v1")
    private static let sessionInfo = domain("Aux service session v1"), requestInfo = domain("Aux service request v1"), responseInfo = domain("Aux service response v1")
    private static let frame = domain("Aux service frame v2"), requestHead = domain("Aux service request head v1"), responseHead = domain("Aux service response head v1")
    // The DER prefixes of the only SPKI wrappers taken: SEQUENCE { AlgorithmIdentifier { OID }, BIT STRING }.
    private static let dsaPrefix = Data([0x30, 0x82, 0x07, 0xb2, 0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03, 0x12, 0x03, 0x82, 0x07, 0xa1, 0x00])
    private static let kemPrefix = Data([0x30, 0x82, 0x04, 0xb2, 0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x04, 0x02, 0x03, 0x82, 0x04, 0xa1, 0x00])

    /// Bytes that are not what the format allows.
    struct Malformed: Error {}
    /// A service identity that does not verify against the pinned root, or an answer meant for another request.
    struct Untrusted: Error {}
    /// A genuine signer older than one this device already accepted: never taken, and only a dropped connection, since the
    /// service may still be rolling the new signer out.
    struct Stale: Error {}

    // MARK: Encoding

    struct Writer {
        private(set) var bytes = Data()
        mutating func u8(_ value: UInt8) { bytes.append(value) }
        mutating func u16(_ value: Int) throws {
            guard (0...0xffff).contains(value) else { throw Malformed() }
            bytes.append(contentsOf: [UInt8(value >> 8), UInt8(value & 0xff)])
        }
        mutating func u32(_ value: UInt32) { withUnsafeBytes(of: value.bigEndian) { bytes.append(contentsOf: $0) } }
        mutating func u64(_ value: UInt64) throws {
            guard value <= maxSafe else { throw Malformed() }
            withUnsafeBytes(of: value.bigEndian) { bytes.append(contentsOf: $0) }
        }
        mutating func raw(_ value: Data) { bytes.append(value) }
        mutating func exact(_ value: Data, _ count: Int) throws {
            guard value.count == count else { throw Malformed() }
            bytes.append(value)
        }
        mutating func sized(_ value: Data) throws {
            try u16(value.count)
            bytes.append(value)
        }
        mutating func text(_ value: String) throws { try sized(Data(value.utf8)) }
    }

    /// Reads one encoded value front to back; `end()` refuses trailing bytes.
    struct Reader {
        private let bytes: Data
        private var at = 0
        init(_ bytes: Data) { self.bytes = Data(bytes) }
        mutating func take(_ count: Int) throws -> Data {
            guard count >= 0, count <= bytes.count - at else { throw Malformed() }
            defer { at += count }
            return bytes.subdata(in: at..<at + count)
        }
        mutating func u8() throws -> UInt8 { try take(1)[0] }
        mutating func u16() throws -> Int { try take(2).reduce(0) { $0 << 8 | Int($1) } }
        mutating func u32() throws -> UInt32 { try take(4).reduce(0) { $0 << 8 | UInt32($1) } }
        mutating func u64() throws -> UInt64 {
            let value = try take(8).reduce(UInt64(0)) { $0 << 8 | UInt64($1) }
            guard value <= maxSafe else { throw Malformed() }
            return value
        }
        mutating func sized() throws -> Data { try take(u16()) }
        mutating func text() throws -> String {
            guard let text = String(data: try sized(), encoding: .utf8) else { throw Malformed() }
            return text
        }
        mutating func magic(_ expected: Data) throws { guard try take(expected.count) == expected else { throw Malformed() } }
        func end() throws { guard at == bytes.count else { throw Malformed() } }
    }

    /// base64url without padding, refused unless it is the one canonical encoding of its bytes.
    static func decode64(_ text: String) throws -> Data {
        guard text.utf8.allSatisfy({ $0.isASCIIAlphanumeric || $0 == UInt8(ascii: "-") || $0 == UInt8(ascii: "_") }),
              let bytes = Data(base64URL: text), bytes.base64URL == text else { throw Malformed() }
        return bytes
    }

    static func mlDsaKey(spki: Data) throws -> MLDSA65.PublicKey {
        guard spki.count == dsaPrefix.count + 1952, spki.prefix(dsaPrefix.count) == dsaPrefix else { throw Malformed() }
        return try MLDSA65.PublicKey(rawRepresentation: spki.dropFirst(dsaPrefix.count))
    }
    static func mlKemKey(spki: Data) throws -> MLKEM768.PublicKey {
        guard spki.count == kemPrefix.count + 1184, spki.prefix(kemPrefix.count) == kemPrefix else { throw Malformed() }
        return try MLKEM768.PublicKey(rawRepresentation: spki.dropFirst(kemPrefix.count))
    }

    // MARK: Audiences

    /// What a signer names for a service address: the bare host for Aux's two production hosts, else the exact canonical
    /// origin and path prefix (`http://127.0.0.1:8787`).
    static func audience(of base: URL) throws -> String {
        guard let parts = URLComponents(url: base, resolvingAgainstBaseURL: false), let scheme = parts.scheme?.lowercased(),
              scheme == "https" || scheme == "http", let host = parts.host?.lowercased(), !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil else { throw Malformed() }
        let port = parts.port.flatMap { $0 == (scheme == "https" ? 443 : 80) ? nil : ":\($0)" } ?? ""
        var path = parts.percentEncodedPath
        while path.hasSuffix("/") { path.removeLast() }
        if scheme == "https", port.isEmpty, path.isEmpty, productionAudiences.contains(host) { return host }
        return "\(scheme)://\(host)\(port)\(path)"
    }
    private static func validAudience(_ value: String) -> Bool {
        guard !value.isEmpty, value.utf8.count <= 512 else { return false }
        return productionAudiences.contains(value) || URL(string: value).flatMap { try? audience(of: $0) } == value
    }
    private static func validSigner(_ id: String) -> Bool {
        let bytes = Array(id.utf8)
        func allowed(_ byte: UInt8) -> Bool { (UInt8(ascii: "a")...UInt8(ascii: "z")).contains(byte) || (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(byte) }
        return (1...32).contains(bytes.count) && allowed(bytes[0]) && bytes.dropFirst().allSatisfy { allowed($0) || $0 == UInt8(ascii: "-") }
    }

    // MARK: Delegation, offer, bundle

    /// The root's signature over an online signer: its ID, epoch, expiry and the audiences it may serve.
    struct Delegation: Equatable {
        var signerID: String
        var epoch: UInt64
        var notAfter: UInt64
        var audiences: [String]
        var signerSPKI: Data

        func encoded() throws -> Data {
            guard validSigner(signerID), epoch >= 1, notAfter >= 1, (1...16).contains(audiences.count), Set(audiences).count == audiences.count,
                  audiences.allSatisfy(validAudience) else { throw Malformed() }
            _ = try mlDsaKey(spki: signerSPKI)
            var out = Writer()
            out.raw(signer)
            try out.text(signerID)
            try out.u64(epoch)
            try out.u64(notAfter)
            out.u8(UInt8(audiences.count))
            for audience in audiences { try out.text(audience) }
            out.raw(signerSPKI)
            return out.bytes
        }

        init(signerID: String, epoch: UInt64, notAfter: UInt64, audiences: [String], signerSPKI: Data) {
            (self.signerID, self.epoch, self.notAfter, self.audiences, self.signerSPKI) = (signerID, epoch, notAfter, audiences, signerSPKI)
        }

        init(decoding bytes: Data) throws {
            var read = Reader(bytes)
            try read.magic(signer)
            signerID = try read.text()
            epoch = try read.u64()
            notAfter = try read.u64()
            audiences = try (0..<Int(read.u8())).map { _ in try read.text() }
            signerSPKI = try read.take(dsaPrefix.count + 1952)
            try read.end()
            guard try encoded() == bytes else { throw Malformed() }
        }
    }

    /// The signer's ML-KEM key for one client nonce and audience.
    struct Offer: Equatable {
        var audience: String
        var clientNonce: Data
        var serverNonce: Data
        var offerID: Data
        var epoch: UInt64
        var expiresAt: UInt64
        var signerID: String
        var kemSPKI: Data

        func encoded() throws -> Data {
            guard validAudience(audience), validSigner(signerID), epoch >= 1 else { throw Malformed() }
            _ = try mlKemKey(spki: kemSPKI)
            var out = Writer()
            out.raw(offer)
            try out.text(audience)
            try out.exact(clientNonce, nonceBytes)
            try out.exact(serverNonce, nonceBytes)
            try out.exact(offerID, idBytes)
            try out.u64(epoch)
            try out.u64(expiresAt)
            try out.text(signerID)
            out.raw(kemSPKI)
            return out.bytes
        }

        init(audience: String, clientNonce: Data, serverNonce: Data, offerID: Data, epoch: UInt64, expiresAt: UInt64, signerID: String, kemSPKI: Data) {
            (self.audience, self.clientNonce, self.serverNonce, self.offerID) = (audience, clientNonce, serverNonce, offerID)
            (self.epoch, self.expiresAt, self.signerID, self.kemSPKI) = (epoch, expiresAt, signerID, kemSPKI)
        }

        init(decoding bytes: Data) throws {
            var read = Reader(bytes)
            try read.magic(offer)
            audience = try read.text()
            clientNonce = try read.take(nonceBytes)
            serverNonce = try read.take(nonceBytes)
            offerID = try read.take(idBytes)
            epoch = try read.u64()
            expiresAt = try read.u64()
            signerID = try read.text()
            kemSPKI = try read.take(kemPrefix.count + 1184)
            try read.end()
            guard try encoded() == bytes else { throw Malformed() }
        }
    }

    /// The answer to `GET <base>/pq/offer`, and the proof a request never started: the delegation and the root's signature,
    /// then what the signer signed and its signature.
    struct Bundle: Equatable {
        var delegation: Data
        var delegationSignature: Data
        var signed: Data
        var signature: Data

        func encoded() throws -> Data {
            var out = Writer()
            try out.sized(delegation)
            try out.exact(delegationSignature, signatureBytes)
            try out.sized(signed)
            try out.exact(signature, signatureBytes)
            return out.bytes
        }

        init(delegation: Data, delegationSignature: Data, signed: Data, signature: Data) {
            (self.delegation, self.delegationSignature, self.signed, self.signature) = (delegation, delegationSignature, signed, signature)
        }

        init(decoding bytes: Data) throws {
            var read = Reader(bytes)
            delegation = try read.sized()
            delegationSignature = try read.take(signatureBytes)
            signed = try read.sized()
            signature = try read.take(signatureBytes)
            try read.end()
        }
    }

    /// What the signer signs when a request sent under `offerID` never started.
    static func unstarted(audience: String, offerID: Data, requestID: Data) throws -> Data {
        guard validAudience(audience) else { throw Malformed() }
        var out = Writer()
        out.raw(unstarted)
        try out.text(audience)
        try out.exact(offerID, idBytes)
        try out.exact(requestID, idBytes)
        return out.bytes
    }

    // MARK: Verification

    /// A delegation the pinned root signed, for this audience, at or above the epoch floor and not expired by this clock
    /// (its months-long validity is read as a certificate's is): the delegation, and its signer's key.
    static func verifyDelegation(root: MLDSA65.PublicKey, _ bundle: Bundle, audience: String, minimumEpoch: UInt64,
                                 now: UInt64) throws -> (Delegation, MLDSA65.PublicKey) {
        guard root.isValidSignature(bundle.delegationSignature, for: bundle.delegation),
              let delegation = try? Delegation(decoding: bundle.delegation),
              delegation.audiences.contains(audience), delegation.notAfter > now,
              let signer = try? mlDsaKey(spki: delegation.signerSPKI) else { throw Untrusted() }
        guard delegation.epoch >= minimumEpoch else { throw Stale() }
        return (delegation, signer)
    }

    /// An offer the delegated signer made for exactly this nonce and audience. The nonce makes it fresh, so the offer's own
    /// expiry is not read against this clock.
    static func verifyOffer(root: MLDSA65.PublicKey, _ bundle: Bundle, audience: String, clientNonce: Data, minimumEpoch: UInt64,
                            now: UInt64) throws -> Offer {
        let (delegation, signer) = try verifyDelegation(root: root, bundle, audience: audience, minimumEpoch: minimumEpoch, now: now)
        guard signer.isValidSignature(bundle.signature, for: bundle.signed), let offer = try? Offer(decoding: bundle.signed),
              offer.audience == audience, offer.clientNonce == clientNonce, offer.signerID == delegation.signerID,
              offer.epoch == delegation.epoch, offer.expiresAt <= delegation.notAfter else { throw Untrusted() }
        return offer
    }

    /// Whether `bundle` is the signer's word that this request, under this offer, never started.
    static func verifyUnstarted(root: MLDSA65.PublicKey, _ bundle: Bundle, audience: String, offerID: Data, requestID: Data,
                                minimumEpoch: UInt64, now: UInt64) -> Bool {
        guard let (_, signer) = try? verifyDelegation(root: root, bundle, audience: audience, minimumEpoch: minimumEpoch, now: now),
              let expected = try? unstarted(audience: audience, offerID: offerID, requestID: requestID) else { return false }
        return bundle.signed == expected && signer.isValidSignature(bundle.signature, for: bundle.signed)
    }

    // MARK: Keys

    struct SessionKeys {
        let offerHash: Data
        let clientToServer: SymmetricKey
        let serverToClient: SymmetricKey
    }

    /// One key per direction for the session, from the ML-KEM secret and the exact offer and ciphertext.
    static func session(secret: SymmetricKey, offer: Data, ciphertext: Data) -> SessionKeys {
        let salt = Data(SHA256.hash(data: offer + ciphertext))
        let material = HKDF<SHA256>.deriveKey(inputKeyMaterial: secret, salt: salt, info: sessionInfo, outputByteCount: 64).withUnsafeBytes { Data($0) }
        return SessionKeys(offerHash: Data(SHA256.hash(data: offer)), clientToServer: SymmetricKey(data: material.prefix(32)),
                           serverToClient: SymmetricKey(data: material.suffix(32)))
    }

    enum Direction: UInt8 { case request = 1, response = 2 }

    /// A request's or response's AES-256 key and 8-byte nonce prefix, bound to the session and the request ID.
    struct MessageKey {
        let key: SymmetricKey
        let noncePrefix: Data
        let direction: Direction

        init(bytes: Data, direction: Direction) {
            key = SymmetricKey(data: bytes.prefix(32))
            noncePrefix = Data(bytes.suffix(8))
            self.direction = direction
        }
    }

    static func messageKeyBytes(_ session: SessionKeys, requestID: Data, _ direction: Direction) -> Data {
        HKDF<SHA256>.deriveKey(inputKeyMaterial: direction == .request ? session.clientToServer : session.serverToClient,
                               salt: session.offerHash + requestID, info: direction == .request ? requestInfo : responseInfo,
                               outputByteCount: 40).withUnsafeBytes { Data($0) }
    }
    static func messageKey(_ session: SessionKeys, requestID: Data, _ direction: Direction) -> MessageKey {
        MessageKey(bytes: messageKeyBytes(session, requestID: requestID, direction), direction: direction)
    }

    // MARK: Frames

    enum Kind: UInt8 { case head = 0, data = 1, end = 2 }
    private static let maxFrame = max(chunkBytes, maxHeadBytes) + 16

    private static func nonceAndAAD(_ key: MessageKey, _ sequence: UInt32, _ kind: Kind) throws -> (AES.GCM.Nonce, Data) {
        var nonce = Writer(), aad = Writer()
        nonce.raw(key.noncePrefix)
        nonce.u32(sequence)
        aad.raw(frame)
        aad.u8(key.direction.rawValue)
        aad.u32(sequence)
        aad.u8(kind.rawValue)
        return (try AES.GCM.Nonce(data: nonce.bytes), aad.bytes)
    }

    /// One frame on the wire: kind, ciphertext length, AES-256-GCM ciphertext and tag.
    static func sealFrame(_ key: MessageKey, sequence: UInt32, _ kind: Kind, _ plaintext: Data) throws -> Data {
        let (nonce, aad) = try nonceAndAAD(key, sequence, kind)
        let box = try AES.GCM.seal(plaintext, using: key.key, nonce: nonce, authenticating: aad)
        var out = Writer()
        out.u8(kind.rawValue)
        out.u32(UInt32(box.ciphertext.count + 16))
        out.raw(box.ciphertext)
        out.raw(box.tag)
        return out.bytes
    }
    static func openFrame(_ key: MessageKey, sequence: UInt32, _ kind: Kind, _ ciphertext: Data) throws -> Data {
        let (nonce, aad) = try nonceAndAAD(key, sequence, kind)
        guard ciphertext.count >= 16, let box = try? AES.GCM.SealedBox(nonce: nonce, ciphertext: ciphertext.dropLast(16), tag: ciphertext.suffix(16)),
              let plaintext = try? AES.GCM.open(box, using: key.key, authenticating: aad) else { throw Malformed() }
        return plaintext
    }

    /// One message: its head, the body in chunks of at most 64 KiB, and the end frame with the body's length.
    static func sealMessage(_ key: MessageKey, head: Data, body: Data) throws -> Data {
        var out = Writer(), sequence: UInt32 = 0
        func next(_ kind: Kind, _ plaintext: Data) throws {
            out.raw(try sealFrame(key, sequence: sequence, kind, plaintext))
            sequence += 1
        }
        try next(.head, head)
        var at = body.startIndex
        while at < body.endIndex {
            let end = body.index(at, offsetBy: chunkBytes, limitedBy: body.endIndex) ?? body.endIndex
            try next(.data, body[at..<end])
            at = end
        }
        var length = Writer()
        try length.u64(UInt64(body.count))
        try next(.end, length.bytes)
        return out.bytes
    }

    /// Opens one whole sealed response: its head and body, the body accepted only once its end frame authenticates its length.
    static func openResponse(_ key: MessageKey, _ bytes: Data) throws -> (ResponseHead, Data) {
        var read = Reader(bytes), sequence: UInt32 = 0
        func next() throws -> (Kind, Data) {
            guard let kind = Kind(rawValue: try read.u8()) else { throw Malformed() }
            let length = Int(try read.u32())
            guard (16...maxFrame).contains(length) else { throw Malformed() }
            defer { sequence += 1 }
            return (kind, try openFrame(key, sequence: sequence, kind, try read.take(length)))
        }
        let (first, headBytes) = try next()
        guard first == .head else { throw Malformed() }
        let head = try ResponseHead(decoding: headBytes)
        var body = Data()
        while true {
            let (kind, plaintext) = try next()
            if kind == .data {
                guard (1...chunkBytes).contains(plaintext.count), head.length.map({ body.count + plaintext.count <= $0 }) ?? true else { throw Malformed() }
                body.append(plaintext)
                continue
            }
            guard kind == .end else { throw Malformed() }
            var end = Reader(plaintext)
            let length = try end.u64()
            try end.end()
            guard length == UInt64(body.count), head.length.map({ $0 == length }) ?? true else { throw Malformed() }
            try read.end()
            return (head, body)
        }
    }

    /// The relay's first message on a socket the channel opened: `{"ch":"pq","ack":…}`, its sealed answer to the upgrade.
    static func socketAnswer(_ message: Data, _ key: MessageKey) throws -> ResponseHead {
        guard let ack = try? JSONSerialization.jsonObject(with: message) as? [String: Any], ack["ch"] as? String == "pq",
              let frames = ack["ack"] as? String else { throw Malformed() }
        let (head, body) = try openResponse(key, decode64(frames))
        guard body.isEmpty else { throw Malformed() }
        return head
    }

    // MARK: Heads

    typealias Headers = [(name: String, value: String)]
    /// Hop-by-hop and framing fields: the channel carries the body length itself, and never a cookie.
    private static let notCarried: Set<String> = ["host", "connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade",
                                                  "content-length", "cookie", "set-cookie", "expect"]
    static func carried(_ name: String) -> Bool { !notCarried.contains(name) && !name.hasPrefix("proxy-") }
    private static func token(_ name: String) -> Bool {
        !name.isEmpty && name.utf8.allSatisfy { $0.isASCIIDigit || (UInt8(ascii: "a")...UInt8(ascii: "z")).contains($0) || "!#$%&'*+.^_`|~-".utf8.contains($0) }
    }

    /// A request's header fields as the channel carries them: lowercase names, in order, each once, the carried fields only.
    static func headers(_ fields: [String: String]) -> Headers {
        Dictionary(fields.map { ($0.key.lowercased(), $0.value) }, uniquingKeysWith: { _, last in last })
            .filter { carried($0.key) }.sorted { $0.key < $1.key }.map { (name: $0.key, value: $0.value) }
    }

    private static func write(_ headers: Headers, to out: inout Writer) throws {
        guard headers.count <= 512 else { throw Malformed() }
        try out.u16(headers.count)
        for (index, (name, value)) in headers.enumerated() {
            guard token(name), carried(name), index == 0 || headers[index - 1].name < name,
                  !value.unicodeScalars.contains(where: { $0.value > 0xff || $0 == "\0" || $0 == "\r" || $0 == "\n" }) else { throw Malformed() }
            try out.text(name)
            try out.sized(Data(value.unicodeScalars.map { UInt8($0.value) }))
        }
    }
    private static func readHeaders(_ read: inout Reader) throws -> Headers {
        try (0..<read.u16()).map { _ in
            let latin1 = { (bytes: Data) in String(bytes.map { Character(Unicode.Scalar($0)) }) }
            return (name: latin1(try read.sized()), value: latin1(try read.sized()))
        }
    }
    private static func write(length: Int?, to out: inout Writer) throws {
        guard let length else { return out.u8(0) }
        out.u8(1)
        try out.u64(UInt64(length))
    }

    /// The plain request a sealed message carries. The Worker checks the target is canonical; this side sends the one its
    /// URL has.
    static func requestHead(method: String, target: String, headers: Headers, length: Int?) throws -> Data {
        guard (1...16).contains(method.utf8.count), method.utf8.allSatisfy({ (UInt8(ascii: "A")...UInt8(ascii: "Z")).contains($0) }),
              target.hasPrefix("/"), !target.hasPrefix("//"), target.utf8.count <= 16_384,
              target.utf8.allSatisfy({ (0x21...0x7e).contains($0) && $0 != UInt8(ascii: "#") }) else { throw Malformed() }
        var out = Writer()
        out.raw(requestHead)
        try out.text(method)
        try out.text(target)
        try write(headers, to: &out)
        try write(length: length, to: &out)
        guard out.bytes.count <= maxHeadBytes else { throw Malformed() }
        return out.bytes
    }

    struct ResponseHead {
        var status: Int
        var headers: Headers
        var length: Int?

        func encoded() throws -> Data {
            guard (100...599).contains(status) else { throw Malformed() }
            var out = Writer()
            out.raw(responseHead)
            try out.u16(status)
            try write(headers, to: &out)
            try write(length: length, to: &out)
            guard out.bytes.count <= maxHeadBytes else { throw Malformed() }
            return out.bytes
        }

        init(status: Int, headers: Headers, length: Int?) { (self.status, self.headers, self.length) = (status, headers, length) }

        init(decoding bytes: Data) throws {
            var read = Reader(bytes)
            try read.magic(responseHead)
            status = try read.u16()
            headers = try readHeaders(&read)
            switch try read.u8() {
            case 0: length = nil
            case 1: length = Int(try read.u64())
            default: throw Malformed()
            }
            try read.end()
            guard try encoded() == bytes else { throw Malformed() }
        }
    }

    /// Before a request's frames: 1 and the ML-KEM ciphertext until the session has answered once, else 2; then the request ID.
    static func dispatchPrefix(requestID: Data, ciphertext: Data?) -> Data {
        guard let ciphertext else { return Data([2]) + requestID }
        return Data([1]) + ciphertext + requestID
    }

    /// A gzip answer's body, as the Worker compresses it under the seal (one member, nothing after it).
    static func gunzip(_ compressed: Data) throws -> Data {
        var stream = z_stream()
        guard inflateInit2_(&stream, 16 + MAX_WBITS, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK else { throw Malformed() }
        defer { inflateEnd(&stream) }
        var output = Data(), buffer = [UInt8](repeating: 0, count: chunkBytes)
        try compressed.withUnsafeBytes { (input: UnsafeRawBufferPointer) in
            stream.next_in = UnsafeMutablePointer(mutating: input.bindMemory(to: Bytef.self).baseAddress)
            stream.avail_in = uInt(input.count)
            var status = Z_OK
            while status != Z_STREAM_END {
                status = buffer.withUnsafeMutableBufferPointer { out in
                    stream.next_out = out.baseAddress
                    stream.avail_out = uInt(out.count)
                    return inflate(&stream, Z_NO_FLUSH)
                }
                guard status == Z_OK || status == Z_STREAM_END else { throw Malformed() }
                output.append(buffer, count: buffer.count - Int(stream.avail_out))
            }
        }
        guard stream.avail_in == 0 else { throw Malformed() }
        return output
    }
}

private extension UInt8 {
    var isASCIIDigit: Bool { (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(self) }
    var isASCIIAlphanumeric: Bool {
        isASCIIDigit || (UInt8(ascii: "a")...UInt8(ascii: "z")).contains(self) || (UInt8(ascii: "A")...UInt8(ascii: "Z")).contains(self)
    }
}
