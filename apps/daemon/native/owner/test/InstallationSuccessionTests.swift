// Software pq_v1 authorities, fresh installations and a p256_v1 installation's successor, on the real Swift sources with a
// fixture Keychain. Built by scripts/release/installation-succession.test.mjs (CryptoKit stands in for the OpenSSL shim) and
// scripts/release/pq-software-openssl.test.mjs (the real shim, -D AUX_PQ_OPENSSL_CROSS).
import CryptoKit
import Foundation
import Security

func check(_ condition: @autoclosure () throws -> Bool, _ label: String) {
    do { if try condition() { return } } catch { print("FAIL \(label): \(error)"); exit(1) }
    print("FAIL \(label)"); exit(1)
}
func json(_ text: String) -> [String: Any] { (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] ?? [:] }
func b64(_ value: Any?) -> Data { Data(base64Encoded: value as? String ?? "") ?? Data() }

/** A Data Protection Keychain stand-in: create-only adds, reads, and switches for the failures a real one can give. */
final class FixtureKeychain {
    var items: [String: Data] = [:]
    var reads = 0, adds = 0
    var readFails = false
    var addOutcome: OSStatus? = nil    // Answer this without writing (an interrupted add).
    var addWritesThenFails = false     // Write, then answer a failure (an outcome the caller cannot see).
    var beforeAdd: (() -> Void)? = nil // Another daemon's add landing first.
    lazy var keychain = AuxSuccessionKeychain(read: { [unowned self] service, account, group in
        reads += 1
        if readFails { return .unavailable }
        return items["\(group)|\(service)|\(account)"].map { .bytes($0) } ?? .absent
    }, add: { [unowned self] service, account, group, data in
        adds += 1
        let landing = beforeAdd; beforeAdd = nil; landing?()
        if let addOutcome { return addOutcome }
        let key = "\(group)|\(service)|\(account)"
        if items[key] != nil { return errSecDuplicateItem }
        items[key] = data
        return addWritesThenFails ? errSecIO : errSecSuccess
    })
}

let scope = String(repeating: "a", count: 64), group = "TEAMID.dev.aux.test"
let root = AuxFreshInstallationFactory.newRoot()

/** A software p256_v1 installation of `root`, as its four rows import. */
func p256Primary(_ root: Data) throws -> AuxCapturedCommandAuthority {
    let signing = P256.Signing.PrivateKey(), kem = P256.KeyAgreement.PrivateKey()
    let metadata = try InstallationAuthorityMetadata(json: Data(#"{"key_storage":"software","scheme":"p256_v1"}"#.utf8))
    let wrapped = try AuxNativeEnvelopeV2.seal(root: root, recipientPublicKey: kem.publicKey).auxJson()
    return try .imported(metadata: metadata, signingPrivate: signing.rawRepresentation, signingPublic: signing.publicKey.x963Representation,
                         kemPrivate: kem.rawRepresentation, kemPublic: kem.publicKey.x963Representation, wrappedRoot: wrapped)
}
func core(_ primary: AuxCapturedCommandAuthority, _ fixture: FixtureKeychain, launch: String) -> AuxInstallationCommandCore {
    .init(context: .installed(primary), succession: .attach(primary: primary, scope: scope, accessGroup: group,
          keychain: fixture.keychain, kind: .pqSoftware, launch: launch))
}
func run(_ core: AuxInstallationCommandCore, _ command: String, _ input: [String: String] = [:]) -> [String: Any] {
    let text = String(data: try! JSONSerialization.data(withJSONObject: input), encoding: .utf8)!
    return json(core.run(command: command, input: input.isEmpty ? "" : text))
}
func sign(_ core: AuxInstallationCommandCore, _ identity: String, _ challenge: Data) -> Data {
    b64(run(core, "identity-sign", ["identity": identity, "challenge": challenge.base64EncodedString()])["signature"])
}

@main struct InstallationSuccessionTests {
    static func main() throws {
        // A software pq_v1 authority: seeds restore the keys, sign, and open the root the Secure Enclave envelope wraps.
        let fresh = try AuxFreshInstallationFactory.generate(kind: .pqSoftware, root: root)
        let rows = try AuxFreshFourRowPreparation.verifiedRows(fresh)
        check(String(data: rows.metadata, encoding: .utf8) == #"{"key_storage":"software","scheme":"pq_v1"}"#, "software pq metadata")
        check(fresh.signingPrivateRepresentation.count == 32 && fresh.kemPrivateRepresentation.count == 64, "seed sizes")
        check(try rows.authority.root() == root, "software pq root round trip")
        let message = Data("aux.test".utf8), signature = try rows.authority.signature(for: message)
        check(rows.authority.verifies(signature: signature, message: message), "software pq signature verifies")
        var altered = signature; altered[0] ^= 1
        check(!rows.authority.verifies(signature: altered, message: message), "altered signature is refused")
        let metadata = try InstallationAuthorityMetadata(json: rows.metadata)
        var otherSeed = fresh.signingPrivateRepresentation; otherSeed[0] ^= 1
        check((try? AuxCapturedCommandAuthority.imported(metadata: metadata, signingPrivate: otherSeed, signingPublic: fresh.signingPublicRepresentation,
              kemPrivate: fresh.kemPrivateRepresentation, kemPublic: fresh.kemPublicRepresentation, wrappedRoot: rows.wrappedRoot)) == nil,
              "a seed that does not make the recorded public key is refused")
        // Fresh homes are pq_v1: in the Secure Enclave on macOS 26 with one, else software.
        let admission = CallerAssertedFreshAdmission(assertedFreshHome: true, scope: scope)
        func storage(_ enclave: Bool, _ macOS26: Bool) -> String? {
            try? AuxFreshInstallationFactory.prepare(admission: admission, secureEnclaveAvailable: enclave, macOS26Available: macOS26).keyStorage
        }
        // Asking for the Secure Enclave makes an enclave key, which only a Mac with one can (the key is never stored).
        check(storage(true, true) == (AuxFreshInstallationFactory.currentHost == .pqSecureEnclave ? "secure_enclave" : nil), "SE + macOS 26")
        check(storage(true, false) == "software", "macOS 15")
        check(storage(false, true) == "software", "no SE")
        check(storage(false, false) == "software", "neither")
        check((try? AuxFreshInstallationFactory.prepare(admission: CallerAssertedFreshAdmission(assertedFreshHome: false, scope: scope),
              secureEnclaveAvailable: false, macOS26Available: true)) == nil, "a home not asserted fresh makes no key")

        // A pq_v1 home has no successor; successor-prepare changes nothing and writes nothing.
        let pqFixture = FixtureKeychain()
        let pqCore = core(rows.authority, pqFixture, launch: "1:1.1")
        check(pqCore.succession == nil && run(pqCore, "successor-prepare")["successor"] == nil && pqFixture.adds == 0 && pqFixture.reads == 0, "pq_v1 needs none")
        check(run(pqCore, "installation-identities")["local"] as? String == "primary", "pq_v1 local is primary")

        // A p256_v1 home before its successor: everything stays on the primary.
        let primary = try p256Primary(root), fixture = FixtureKeychain()
        let first = core(primary, fixture, launch: "100:1.1")
        var identities = run(first, "installation-identities")
        check(identities["successor"] == nil && identities["local"] as? String == "primary", "no successor yet")
        check(b64(run(first, "get-public-keys")["sig"]) == primary.signingPublicKey, "public keys stay the primary's")
        check(run(first, "identity-sign", ["identity": "successor", "challenge": "AQ=="])["error"] as? String == "Installation authority is unavailable",
              "no successor to sign with")

        // Preparing writes one item; the launch that wrote it keeps the primary locally.
        identities = run(first, "successor-prepare")
        check(fixture.items.count == 1 && fixture.adds == 1, "one create-only item")
        let successorKey = b64((identities["successor"] as? [String: String])?["sig"])
        check((identities["successor"] as? [String: String])?["scheme"] == "pq_v1" && successorKey.count == 1952, "successor is pq_v1")
        check(identities["local"] as? String == "primary" && b64(run(first, "get-public-keys")["sig"]) == primary.signingPublicKey,
              "the writing launch stays on the primary")
        _ = run(first, "successor-prepare")
        check(fixture.adds == 1, "preparing again writes nothing")
        let challenge = Data("aux.installation-rebind.v1\u{0}test".utf8)
        check(primary.verifies(signature: sign(first, "primary", challenge), message: challenge), "primary identity signs")
        check(AuxSoftwarePqAuthority.verifies(signature: sign(first, "successor", challenge), message: challenge, publicKey: successorKey), "successor identity signs")
        check(run(first, "identity-sign", ["identity": "other", "challenge": "AQ=="])["error"] as? String == "Invalid native command input",
              "unknown identity refused")

        // The browser relaunching its daemon is the same launch: still the primary.
        check(run(core(primary, fixture, launch: "100:1.1"), "installation-identities")["local"] as? String == "primary", "daemon relaunch keeps primary")

        // The next launch of Aux uses the successor for everything local, on the same root.
        let next = core(primary, fixture, launch: "200:2.2")
        identities = run(next, "installation-identities")
        check(identities["local"] as? String == "successor" && b64((identities["primary"] as? [String: String])?["sig"]) == primary.signingPublicKey,
              "next launch: successor local, primary still named")
        let keys = run(next, "get-public-keys")
        check(keys["scheme"] as? String == "pq_v1" && b64(keys["sig"]) == successorKey, "next launch publishes the successor")
        check(b64(run(next, "dk-unwrap")["dk"]) == root, "same root, same data")
        let cdp = b64(run(next, "cdp-sign", ["challenge": challenge.base64EncodedString()])["signature"])
        check(AuxSoftwarePqAuthority.verifies(signature: cdp, message: challenge, publicKey: successorKey), "DevTools challenge signed by the successor")
        check(primary.verifies(signature: sign(next, "primary", challenge), message: challenge), "primary still signs for rebinding")
        check(fixture.adds == 1, "attaching never writes")

        // Two daemons of one home racing: the one that adds second adopts the first's successor.
        let race = FixtureKeychain(), mine = core(primary, race, launch: "300:3.3"), theirs = core(primary, race, launch: "300:3.3")
        _ = run(theirs, "successor-prepare")
        let theirKey = race.items.values.first!
        identities = run(mine, "successor-prepare")
        check(race.items.values.first! == theirKey && b64((identities["successor"] as? [String: String])?["sig"]) == b64((run(theirs, "installation-identities")["successor"] as? [String: String])?["sig"]),
              "loser adopts the stored successor")
        let lateRace = FixtureKeychain(), late = core(primary, lateRace, launch: "300:3.3")
        lateRace.beforeAdd = { _ = run(core(primary, lateRace, launch: "300:3.3"), "successor-prepare") }
        identities = run(late, "successor-prepare")
        check(lateRace.items.count == 1 && b64((identities["successor"] as? [String: String])?["sig"]) == b64((run(core(primary, lateRace, launch: "x"), "installation-identities")["successor"] as? [String: String])?["sig"]),
              "an add that loses mid-flight adopts the winner")

        // An interrupted add leaves the home on its primary, and the next try finishes.
        let interrupted = FixtureKeychain(); interrupted.addOutcome = errSecInteractionNotAllowed
        let stalled = core(primary, interrupted, launch: "400:4.4")
        check(run(stalled, "successor-prepare")["error"] != nil && interrupted.items.isEmpty, "unwritten add fails")
        check(run(stalled, "installation-identities")["local"] as? String == "primary" && b64(run(stalled, "dk-unwrap")["dk"]) == root, "still works on the primary")
        interrupted.addOutcome = nil
        check(run(stalled, "successor-prepare")["successor"] != nil && interrupted.items.count == 1, "retry writes it")
        let unseen = FixtureKeychain(); unseen.addWritesThenFails = true
        check(run(core(primary, unseen, launch: "500:5.5"), "successor-prepare")["successor"] != nil, "an add whose answer was lost is adopted")

        // A Keychain that cannot be read decides nothing: the core answers unavailable, as for an installation row it cannot read,
        // writes nothing, and reads again at the next use. So a daemon the browser relaunches never answers with another key than
        // the one before it, whichever read fails.
        let locked = FixtureKeychain(); locked.items = fixture.items; locked.readFails = true
        let lockedCore = core(primary, locked, launch: "600:6.6")
        check(run(lockedCore, "installation-identities")["error"] as? String == "Installation authority is unavailable"
              && run(lockedCore, "cdp-sign", ["challenge": "AQ=="])["error"] != nil, "unreadable: unavailable, never the primary instead")
        check(run(lockedCore, "successor-prepare")["error"] != nil && locked.adds == 0, "unreadable: never written over")
        locked.readFails = false
        check(run(lockedCore, "installation-identities")["local"] as? String == "successor", "readable again: the launch's successor")
        locked.readFails = true
        check(b64(run(lockedCore, "get-public-keys")["sig"]) == successorKey, "then kept for the process, whatever later reads say")
        let relaunched = core(primary, locked, launch: "600:6.6")
        check(run(relaunched, "get-public-keys")["error"] != nil, "a relaunch that cannot read does not fall back to the primary")
        locked.readFails = false
        check(b64(run(relaunched, "get-public-keys")["sig"]) == successorKey, "and answers with the launch's key once it can")

        // Start-up reads nothing; one read decides for the process. The roots are compared by the commitment each authority made
        // when its constructor opened its envelope, so the primary's is not unwrapped again.
        let counted = FixtureKeychain(); counted.items = fixture.items
        let quiet = core(primary, counted, launch: "800:8.8")
        check(counted.reads == 0, "attaching reads nothing")
        _ = run(quiet, "get-public-keys"); _ = run(quiet, "installation-identities"); _ = run(quiet, "cdp-sign", ["challenge": "AQ=="])
        check(counted.reads == 1, "one read for the process")
        check(try p256Primary(root).rootCommitment == primary.rootCommitment
              && (try p256Primary(AuxFreshInstallationFactory.newRoot())).rootCommitment != primary.rootCommitment, "the commitment names the root")

        // An item that is not this installation's successor is never used and never replaced.
        let otherPrimary = try p256Primary(root), foreign = FixtureKeychain(); foreign.items = fixture.items
        let foreignCore = core(otherPrimary, foreign, launch: "700:7.7")
        check(run(foreignCore, "installation-identities")["local"] as? String == "primary" && run(foreignCore, "installation-identities")["successor"] == nil, "another predecessor's item is ignored")
        check(run(foreignCore, "successor-prepare")["error"] != nil && foreign.items == fixture.items, "and never replaced")
        let otherRoot = try p256Primary(AuxFreshInstallationFactory.newRoot()), rootFixture = FixtureKeychain()
        _ = run(core(otherRoot, rootFixture, launch: "1"), "successor-prepare")
        var record = json(String(data: rootFixture.items.values.first!, encoding: .utf8)!)
        record["predecessor"] = AuxInstallationSuccession.fingerprint(primary.signingPublicKey)
        let mismatched = FixtureKeychain()
        mismatched.items = [rootFixture.items.keys.first!: try JSONSerialization.data(withJSONObject: record, options: [.sortedKeys])]
        check(run(core(primary, mismatched, launch: "2"), "installation-identities")["local"] as? String == "primary", "a successor of another root is ignored")
        let garbage = FixtureKeychain(); garbage.items = [fixture.items.keys.first!: Data("{".utf8)]
        check(run(core(primary, garbage, launch: "2"), "installation-identities")["local"] as? String == "primary", "garbage is ignored")

        let launch = AuxInstallationSuccession.currentLaunch()
        check(launch == AuxInstallationSuccession.currentLaunch() && launch.hasPrefix("\(getppid()):"), "launch is the parent and its start")
#if AUX_PQ_OPENSSL_CROSS
        try crossChecks()
#endif
        print("Installation succession: all checks passed")
    }
}

#if AUX_PQ_OPENSSL_CROSS
/** The OpenSSL shim's seeds and outputs against CryptoKit's (macOS 26): the same FIPS 203/204 keys either way. */
func crossChecks() throws {
    guard #available(macOS 26.0, *) else { print("cross checks need macOS 26"); exit(1) }
    let fresh = try AuxFreshInstallationFactory.generate(kind: .pqSoftware, root: root)
    let dsa = try MLDSA65.PrivateKey(seedRepresentation: fresh.signingPrivateRepresentation, publicKey: nil)
    let kem = try MLKEM768.PrivateKey(seedRepresentation: fresh.kemPrivateRepresentation, publicKey: nil)
    check(dsa.publicKey.rawRepresentation == fresh.signingPublicRepresentation && kem.publicKey.rawRepresentation == fresh.kemPublicRepresentation,
          "OpenSSL and CryptoKit restore the same keys from the seeds")
    let authority = try AuxFreshFourRowPreparation.verifiedRows(fresh).authority, message = Data("aux.cross".utf8)
    check(dsa.publicKey.isValidSignature(try authority.signature(for: message), for: message), "CryptoKit verifies the shim's signature")
    check(authority.verifies(signature: try dsa.signature(for: message), message: message), "the shim verifies CryptoKit's signature")
    let sealed = try MLKEM768.PublicKey(rawRepresentation: fresh.kemPublicRepresentation).encapsulate()
    check(try kem.decapsulate(sealed.encapsulated) == sealed.sharedSecret, "CryptoKit decapsulates")
    let envelope = try AuxSoftwarePqAuthority.wrap(root: root, kemPublicKey: kem.publicKey.rawRepresentation)
    check(try kem.decapsulate(envelope.encapsulatedKey).withUnsafeBytes({ Data($0) }).count == 32, "CryptoKit opens the shim's capsule")
}
#endif
