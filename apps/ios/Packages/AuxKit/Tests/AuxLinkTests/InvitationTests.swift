import CryptoKit
import Foundation
import Testing
@testable import AuxLink

@Suite struct InvitationTests {
    let key = P256.KeyAgreement.PrivateKey().publicKey.x963Representation
    let secret = Data.random(count: 32)

    func url(_ query: String) -> URL { URL(string: "auxlink://pair?\(query)")! }

    var validQuery: String {
        "v=1&id=mac-1&name=Studio&pk=\(key.base64URLEncodedString)&s=\(secret.base64URLEncodedString)&h=192.168.1.4,studio.local&p=21530"
    }

    @Test func roundTrips() throws {
        let invitation = PairingInvitation(
            macID: "8C0F-11",
            macName: "Taylor’s Mac & Co + 🍎 = 100%",
            macPublicKey: key,
            secret: secret,
            hosts: ["192.168.1.4", "studio.local", "studio.tail1234.ts.net", "100.101.1.2", "fe80::1"],
            port: 21531
        )
        let parsed = try PairingInvitation(url: invitation.url)
        #expect(parsed == invitation)
        #expect(invitation.url.absoluteString.hasPrefix("auxlink://pair?v=1&id=8C0F-11&name=Taylor%E2%80%99s%20Mac%20%26%20Co%20%2B"))
    }

    @Test func defaultsThePort() throws {
        let parsed = try PairingInvitation(url: url(validQuery.replacingOccurrences(of: "&p=21530", with: "")))
        #expect(parsed.port == 21530)
        #expect(parsed.hosts == ["192.168.1.4", "studio.local"])
    }

    @Test func acceptsPaddedBase64() throws {
        let padded = validQuery.replacingOccurrences(of: "&s=\(secret.base64URLEncodedString)", with: "&s=\(secret.base64URLEncodedString)=")
        #expect(try PairingInvitation(url: url(padded)).secret == secret)
    }

    @Test func rejectsOtherLinks() {
        #expect(throws: LinkError.invalidInvitation("It isn't an auxlink://pair link.")) {
            try PairingInvitation(url: URL(string: "https://aux.app/pair?\(validQuery)")!)
        }
        #expect(throws: LinkError.invalidInvitation("It isn't an auxlink://pair link.")) {
            try PairingInvitation(url: URL(string: "auxlink://open?\(validQuery)")!)
        }
    }

    @Test func rejectsNewerVersions() {
        #expect(throws: LinkError.unsupportedVersion(2)) {
            try PairingInvitation(url: url(validQuery.replacingOccurrences(of: "v=1", with: "v=2")))
        }
    }

    @Test(arguments: [
        ("id=mac-1&", "", "It doesn't say which Mac it came from."),
        ("name=Studio&", "", "It's missing the Mac's name."),
        ("v=1&", "", "It doesn't say which version of Aux Link it uses."),
        ("h=192.168.1.4,studio.local", "h=,", "It has no addresses for your Mac."),
        ("p=21530", "p=0", "The port 0 isn't valid."),
        ("p=21530", "p=70000", "The port 70000 isn't valid."),
    ])
    func explainsWhatIsWrong(find: String, replace: String, message: String) {
        #expect(throws: LinkError.invalidInvitation(message)) {
            try PairingInvitation(url: url(validQuery.replacingOccurrences(of: find, with: replace)))
        }
    }

    @Test func rejectsDamagedKeys() {
        let shortKey = validQuery.replacingOccurrences(of: key.base64URLEncodedString, with: Data(key.prefix(33)).base64URLEncodedString)
        #expect(throws: LinkError.invalidInvitation("The Mac's key is damaged.")) { try PairingInvitation(url: url(shortKey)) }

        var offCurve = key
        offCurve[64] ^= 0xFF
        let badPoint = validQuery.replacingOccurrences(of: key.base64URLEncodedString, with: offCurve.base64URLEncodedString)
        #expect(throws: LinkError.invalidInvitation("The Mac's key is damaged.")) { try PairingInvitation(url: url(badPoint)) }

        let shortSecret = validQuery.replacingOccurrences(of: secret.base64URLEncodedString, with: Data(secret.prefix(16)).base64URLEncodedString)
        #expect(throws: LinkError.invalidInvitation("The pairing secret is missing or damaged.")) { try PairingInvitation(url: url(shortSecret)) }
    }
}
