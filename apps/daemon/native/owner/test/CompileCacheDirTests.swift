// Exact AuxSealedNativeDaemonEntry.swift + AuxBenignMetadata.swift compile-cache directory
// hardening tests over synthetic temp directories (never touches owner state or Keychain).
import Foundation
import CryptoKit
import Darwin
import Security

enum AuxTestRole { case daemon, cli }
struct AuxSignedFreshBootstrapPolicyLoader {
    struct Contents { let role: AuxTestRole = .daemon }
    struct Loaded {
        let contents = Contents()
        let bundlePath = "/nonexistent"
        func revalidateCurrentIdentity() throws {}
    }
    static func load() throws -> Loaded { Loaded() }
}

struct AuxNativeCurrentUserLocation {
    static var fixtureHome = ""
    static var failRevalidate = false
    let uid: uid_t
    let home: String
    static func capture() throws -> AuxNativeCurrentUserLocation {
        .init(uid: geteuid(), home: fixtureHome)
    }
    func requireCurrent() throws {
        if Self.failRevalidate { throw AuxCompileCacheDirectoryError.identity }
    }
}

func freshBootstrapDigest(_ bytes: Data) -> String {
    SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
}

private func runChmod(_ args: [String]) throws {
    let task = Process()
    task.executableURL = URL(fileURLWithPath: "/bin/chmod")
    task.arguments = args
    try task.run()
    task.waitUntilExit()
    guard task.terminationStatus == 0 else {
        fatalError("chmod \(args.joined(separator: " ")) failed with \(task.terminationStatus)")
    }
}

@main struct CompileCacheDirTests {
    static func main() throws {
        alarm(15)
        defer { alarm(0) }
        guard CommandLine.arguments.count == 2 else { fatalError("fixture directory required") }
        let root = CommandLine.arguments[1]
        let fm = FileManager.default
        guard !fm.fileExists(atPath: root) else { fatalError("fixture root must be new") }
        try fm.createDirectory(atPath: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let cacheTag = "0123456789abcdef"
        let folderName = "dev.aux.daemon-compile-cache"
        var checks = 0

        func makeDir(_ path: String, mode: mode_t = 0o700) throws {
            try fm.createDirectory(atPath: path, withIntermediateDirectories: true, attributes: [.posixPermissions: Int(mode)])
            guard chmod(path, mode) == 0 else { fatalError("chmod failed for \(path)") }
        }
        func makeHome(_ name: String, homeMode: mode_t = 0o755, libraryMode: mode_t = 0o755, cachesMode: mode_t = 0o700) throws -> String {
            let home = root + "/" + name
            try makeDir(home, mode: homeMode)
            try makeDir(home + "/Library", mode: libraryMode)
            try makeDir(home + "/Library/Caches", mode: cachesMode)
            return home
        }
        func refused(_ label: String, _ body: () throws -> Void) {
            do {
                try body()
                fatalError("expected refusal for \(label)")
            } catch is AuxCompileCacheDirectoryError {
                checks += 1
            } catch {
                fatalError("unexpected error for \(label): \(error)")
            }
        }

        // 1. Fresh creation under realistic macOS home (0755 ~/ & ~/Library, 0700 or 0755 ~/Library/Caches)
        // produces strictly 0700 dev.aux.daemon-compile-cache/<buildKey>.
        let homeA = try makeHome("home-a", homeMode: 0o755, libraryMode: 0o755, cachesMode: 0o700)
        let created = try auxPreparePrivateCompileCacheDir(userHome: homeA, buildKey: cacheTag)
        let cachesA = homeA + "/Library/Caches"
        guard created == cachesA + "/" + folderName + "/" + cacheTag else { fatalError("unexpected created path \(created)") }
        for checkPath in [cachesA + "/" + folderName, created] {
            var st = stat()
            guard lstat(checkPath, &st) == 0, (st.st_mode & S_IFMT) == S_IFDIR, (st.st_mode & 0o7777) == 0o700 else {
                fatalError("expected 0700 directory at \(checkPath)")
            }
        }
        guard !fm.fileExists(atPath: cachesA + "/Aux") else { fatalError("must never create ~/Library/Caches/Aux") }
        checks += 1

        // 1b. Non-writable 0755 ~/Library/Caches is also accepted, while Aux's own child stays 0700.
        let home755 = try makeHome("home-755", homeMode: 0o755, libraryMode: 0o755, cachesMode: 0o755)
        let created755 = try auxPreparePrivateCompileCacheDir(userHome: home755, buildKey: cacheTag)
        var st755 = stat()
        guard lstat(home755 + "/Library/Caches/" + folderName, &st755) == 0, (st755.st_mode & 0o7777) == 0o700,
              created755 == home755 + "/Library/Caches/" + folderName + "/" + cacheTag else {
            fatalError("expected 0700 child under 0755 Caches")
        }
        checks += 1

        // 2. Idempotent reuse with valid 0700 tag subdir and 0600 regular .cache file succeeds.
        let tagDir = created + "/v26.5.0-arm64-12345678-\(geteuid())"
        try makeDir(tagDir, mode: 0o700)
        let cacheFile = tagDir + "/deadbeef"
        try Data("bytecode".utf8).write(to: URL(fileURLWithPath: cacheFile))
        guard chmod(cacheFile, 0o600) == 0 else { fatalError("chmod file failed") }
        let reused = try auxPreparePrivateCompileCacheDir(userHome: homeA, buildKey: cacheTag)
        guard reused == created else { fatalError("unexpected reused path") }
        checks += 1

        // 3. Fresh-home regression: C ABI creates ~/Library/Caches/dev.aux.daemon-compile-cache/<key>
        // while leaving sibling ~/Library/Caches/Aux (with only .aux-browser-ordinary-lease.v1) 100% untouched.
        let freshHome = try makeHome("fresh-home")
        let browserCacheRoot = freshHome + "/Library/Caches/Aux"
        try makeDir(browserCacheRoot, mode: 0o700)
        let leaseFile = browserCacheRoot + "/.aux-browser-ordinary-lease.v1"
        try Data("{\"phase\":\"prepared\"}".utf8).write(to: URL(fileURLWithPath: leaseFile))
        guard chmod(leaseFile, 0o600) == 0 else { fatalError("chmod lease failed") }

        AuxNativeCurrentUserLocation.fixtureHome = freshHome
        AuxNativeCurrentUserLocation.failRevalidate = false
        let sampleEntry = Data("export const daemon = true;\n".utf8)
        let expectedKey = String(freshBootstrapDigest(sampleEntry).prefix(16))
        var outPath: UnsafeMutablePointer<CChar>?
        let status = sampleEntry.withUnsafeBytes { buf in
            AuxCopyNativeDaemonCompileCacheDir(buf.baseAddress, UInt(sampleEntry.count), &outPath)
        }
        guard status == 0, let raw = outPath else { fatalError("C ABI failed") }
        let cPath = String(cString: raw)
        free(raw)
        guard cPath == freshHome + "/Library/Caches/" + folderName + "/" + expectedKey else {
            fatalError("unexpected C ABI path \(cPath)")
        }
        let browserEntries = try fm.contentsOfDirectory(atPath: browserCacheRoot)
        guard browserEntries == [".aux-browser-ordinary-lease.v1"] else {
            fatalError("fresh ~/Library/Caches/Aux was modified: \(browserEntries)")
        }
        checks += 1

        AuxNativeCurrentUserLocation.failRevalidate = true
        var failedOut: UnsafeMutablePointer<CChar>?
        let failedStatus = sampleEntry.withUnsafeBytes { buf in
            AuxCopyNativeDaemonCompileCacheDir(buf.baseAddress, UInt(sampleEntry.count), &failedOut)
        }
        guard failedStatus != 0, failedOut == nil else { fatalError("expected C ABI refusal on failed revalidate") }
        AuxNativeCurrentUserLocation.failRevalidate = false
        checks += 1

        // 4. Reject invalid build keys, non-canonical/relative/missing ancestors, and symlinked home/Library/Caches.
        for badKey in ["", "short", "0123456789ABCDEF", "0123456789abcdeg", "../0123456789abc", "0123456789abcdef0"] {
            refused("bad key \(badKey)") { _ = try auxPreparePrivateCompileCacheDir(userHome: homeA, buildKey: badKey) }
        }
        for badRoot in ["", "/", "relative/path", homeA + "/.", homeA + "/.."] {
            refused("bad root \(badRoot)") { _ = try auxPreparePrivateCompileCacheDir(userHome: badRoot, buildKey: cacheTag) }
        }
        let missingCaches = root + "/missing-caches"
        try makeDir(missingCaches + "/Library", mode: 0o755)
        refused("missing Library/Caches") { _ = try auxPreparePrivateCompileCacheDir(userHome: missingCaches, buildKey: cacheTag) }

        let decoy = root + "/decoy"
        try makeDir(decoy, mode: 0o700)

        let homeLink = root + "/home-link"
        guard symlink(homeA, homeLink) == 0 else { fatalError("symlink home failed") }
        refused("symlink userHome") { _ = try auxPreparePrivateCompileCacheDir(userHome: homeLink, buildKey: cacheTag) }

        let symLibHome = root + "/sym-lib-home"
        try makeDir(symLibHome, mode: 0o755)
        guard symlink(homeA + "/Library", symLibHome + "/Library") == 0 else { fatalError("symlink Library failed") }
        refused("symlink Library") { _ = try auxPreparePrivateCompileCacheDir(userHome: symLibHome, buildKey: cacheTag) }

        let symCachesHome = root + "/sym-caches-home"
        try makeDir(symCachesHome + "/Library", mode: 0o755)
        guard symlink(cachesA, symCachesHome + "/Library/Caches") == 0 else { fatalError("symlink Caches failed") }
        refused("symlink Caches") { _ = try auxPreparePrivateCompileCacheDir(userHome: symCachesHome, buildKey: cacheTag) }

        // 5. Reject group/other-writable ancestors (0o022) and wider-than-0700 (0o077) Aux-owned dirs/files.
        for badMode: mode_t in [0o775, 0o770, 0o757, 0o777] {
            let wideCaches = try makeHome("wide-caches-\(badMode)", cachesMode: badMode)
            refused("writable Caches \(badMode)") { _ = try auxPreparePrivateCompileCacheDir(userHome: wideCaches, buildKey: cacheTag) }
        }
        let wideLib = try makeHome("wide-lib", libraryMode: 0o775)
        refused("writable Library 0775") { _ = try auxPreparePrivateCompileCacheDir(userHome: wideLib, buildKey: cacheTag) }

        for badMode: mode_t in [0o755, 0o750, 0o705, 0o701] {
            let wideMid = try makeHome("wide-mid-\(badMode)")
            try makeDir(wideMid + "/Library/Caches/" + folderName, mode: badMode)
            refused("wide \(folderName) \(badMode)") { _ = try auxPreparePrivateCompileCacheDir(userHome: wideMid, buildKey: cacheTag) }
        }

        let wideLeaf = try makeHome("wide-leaf")
        try makeDir(wideLeaf + "/Library/Caches/" + folderName + "/" + cacheTag, mode: 0o755)
        refused("wide buildKey leaf") { _ = try auxPreparePrivateCompileCacheDir(userHome: wideLeaf, buildKey: cacheTag) }

        let wideTag = try makeHome("wide-tag")
        let wideTagPath = wideTag + "/Library/Caches/" + folderName + "/" + cacheTag + "/v26.5.0-arm64-00000000-\(geteuid())"
        try makeDir(wideTagPath, mode: 0o755)
        refused("wide tag subdir") { _ = try auxPreparePrivateCompileCacheDir(userHome: wideTag, buildKey: cacheTag) }

        let wideFileHome = try makeHome("wide-file")
        let wideFileTag = wideFileHome + "/Library/Caches/" + folderName + "/" + cacheTag + "/v26.5.0-arm64-00000000-\(geteuid())"
        try makeDir(wideFileTag, mode: 0o700)
        try Data("x".utf8).write(to: URL(fileURLWithPath: wideFileTag + "/abcd1234"))
        guard chmod(wideFileTag + "/abcd1234", 0o644) == 0 else { fatalError("chmod wideFile failed") }
        refused("group/other readable .cache file") { _ = try auxPreparePrivateCompileCacheDir(userHome: wideFileHome, buildKey: cacheTag) }

        // 6. Reject symlinks at dev.aux.daemon-compile-cache, buildKey, tag subdir, or .cache file, plus FIFO / hardlink.
        let symMid = try makeHome("sym-mid")
        guard symlink(decoy, symMid + "/Library/Caches/" + folderName) == 0 else { fatalError("symlink mid failed") }
        refused("symlink \(folderName)") { _ = try auxPreparePrivateCompileCacheDir(userHome: symMid, buildKey: cacheTag) }

        let symLeaf = try makeHome("sym-leaf")
        try makeDir(symLeaf + "/Library/Caches/" + folderName, mode: 0o700)
        guard symlink(decoy, symLeaf + "/Library/Caches/" + folderName + "/" + cacheTag) == 0 else { fatalError("symlink leaf failed") }
        refused("symlink buildKey") { _ = try auxPreparePrivateCompileCacheDir(userHome: symLeaf, buildKey: cacheTag) }

        let symTag = try makeHome("sym-tag")
        try makeDir(symTag + "/Library/Caches/" + folderName + "/" + cacheTag, mode: 0o700)
        guard symlink(decoy, symTag + "/Library/Caches/" + folderName + "/" + cacheTag + "/v26.5.0-arm64-00000000-\(geteuid())") == 0 else { fatalError("symlink tag failed") }
        refused("symlink tag dir") { _ = try auxPreparePrivateCompileCacheDir(userHome: symTag, buildKey: cacheTag) }

        let symFileHome = try makeHome("sym-file")
        let symFileTag = symFileHome + "/Library/Caches/" + folderName + "/" + cacheTag + "/v26.5.0-arm64-00000000-\(geteuid())"
        try makeDir(symFileTag, mode: 0o700)
        guard symlink(cacheFile, symFileTag + "/abcd1234") == 0 else { fatalError("symlink .cache failed") }
        refused("symlink .cache file") { _ = try auxPreparePrivateCompileCacheDir(userHome: symFileHome, buildKey: cacheTag) }

        let hardFileHome = try makeHome("hard-file")
        let hardFileTag = hardFileHome + "/Library/Caches/" + folderName + "/" + cacheTag + "/v26.5.0-arm64-00000000-\(geteuid())"
        try makeDir(hardFileTag, mode: 0o700)
        guard link(cacheFile, hardFileTag + "/abcd1234") == 0 else { fatalError("hardlink .cache failed") }
        refused("hardlinked .cache file") { _ = try auxPreparePrivateCompileCacheDir(userHome: hardFileHome, buildKey: cacheTag) }

        let fifoHome = try makeHome("fifo-file")
        let fifoTag = fifoHome + "/Library/Caches/" + folderName + "/" + cacheTag + "/v26.5.0-arm64-00000000-\(geteuid())"
        try makeDir(fifoTag, mode: 0o700)
        guard mkfifo(fifoTag + "/abcd1234", 0o600) == 0 else { fatalError("mkfifo failed") }
        refused("fifo in tag dir") { _ = try auxPreparePrivateCompileCacheDir(userHome: fifoHome, buildKey: cacheTag) }

        // 7. Extended ACL policy: macOS deny-only ACL allowed on Caches, allow ACL refused on Caches or child.
        let denyAclHome = try makeHome("deny-acl")
        let denyCaches = denyAclHome + "/Library/Caches"
        try runChmod(["+a", "everyone deny delete", denyCaches])
        let denyResult = Result { try auxPreparePrivateCompileCacheDir(userHome: denyAclHome, buildKey: cacheTag) }
        try? runChmod(["-N", denyCaches])
        _ = try denyResult.get()
        checks += 1

        let allowAclHome = try makeHome("allow-acl")
        let allowCaches = allowAclHome + "/Library/Caches"
        try runChmod(["+a", "everyone allow list", allowCaches])
        let allowResult = Result { try auxPreparePrivateCompileCacheDir(userHome: allowAclHome, buildKey: cacheTag) }
        try? runChmod(["-N", allowCaches])
        refused("allow ACL on Caches") { _ = try allowResult.get() }

        print("{\"checks\":\(checks),\"ownerState\":false,\"result\":\"pass\"}")
    }
}
