// Ordinary macOS state that never makes a private Aux folder unsafe, so startup carries on past it
// instead of refusing. Anything else (another owner, wider mode bits, an ACL that grants, a link, a
// name Aux didn't write) still refuses where the callers check it.
import Darwin
import Foundation

/// Non-secret diagnostic code naming the exact check that refused native startup
/// (never paths, keys, or account data). Recorded at the failure site and read once
/// by `auxReportStartupRefusal` so refusal logs name what actually failed.
enum AuxStartupRefusalDetail {
#if AUX_DEVELOPMENT_BUILD
    /// A Keychain item of this development home answered only another build: macOS gives a development build's items
    /// to the exact build that stored them.
    static let homeOfAnotherBuild = "home-of-another-build"
#endif
    private static let lock = NSLock()
    private static var value: String?

    static func reset() {
        lock.lock()
        value = nil
        lock.unlock()
    }

    static func record(_ detail: String) {
        lock.lock()
        value = detail
        lock.unlock()
    }

    static func consume() -> String? {
        lock.lock()
        defer { lock.unlock() }
        let current = value
        value = nil
        return current
    }
}

private let auxHexAlphabet:[UInt8]=Array("0123456789abcdef".utf8)
/// Lowercase hex encoding without Foundation `String(format:)` / `NSString` overhead.
func auxHexString<S:Sequence>(_ bytes:S)->String where S.Element==UInt8 {
    var out=[UInt8]()
    out.reserveCapacity(bytes.underestimatedCount*2)
    for byte in bytes {
        out.append(auxHexAlphabet[Int(byte>>4)])
        out.append(auxHexAlphabet[Int(byte&0x0f)])
    }
    return String(decoding:out,as:UTF8.self)
}

/// Finder's view state (`.DS_Store`) and AppleDouble sidecars (`._name`), which Finder, Spotlight
/// importers and copy tools leave in any folder a person opens or copies. Aux never writes either.
func auxIgnorableFinderEntry(_ name:String)->Bool {
    name == ".DS_Store" || (name.hasPrefix("._") && name.count > 2)
}

/// True when an extended ACL can only take access away: every entry is a deny. A deny (for example
/// "everyone deny delete", or one inherited from a backup or management tool) never lets another
/// principal read or write, so it is as private as no ACL. An allow entry for anyone still refuses,
/// as does an ACL the system can't read or validate.
func auxDenyOnlyACL(_ acl:acl_t)->Bool {
    guard acl_valid(acl)==0 else{return false}
    var entry:acl_entry_t?
    var which=Int32(ACL_FIRST_ENTRY.rawValue)
    while true {
        errno=0
        guard acl_get_entry(acl,which,&entry)==0,let current=entry else{return errno==EINVAL}
        var tag=ACL_UNDEFINED_TAG
        guard acl_get_tag_type(current,&tag)==0,tag==ACL_EXTENDED_DENY else{return false}
        which=Int32(ACL_NEXT_ENTRY.rawValue)
    }
}
