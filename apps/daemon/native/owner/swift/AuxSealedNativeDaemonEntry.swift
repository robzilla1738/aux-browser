// Fixed supplied entry resource. No argv path, source text or hash is accepted.
import Foundation
import Security
import Darwin

enum AuxSealedDaemonEntryError: Error { case role, file, changed, signature(OSStatus), allocation }

private func sealedEntryMetadata(_ descriptor: Int32, directory: Bool) throws -> stat {
    var value = stat()
    guard fstat(descriptor, &value) == 0,
          value.st_mode & S_IFMT == (directory ? S_IFDIR : S_IFREG),
          value.st_uid == geteuid() || value.st_uid == 0,
          value.st_mode & 0o022 == 0,
          directory || (value.st_nlink == 1 && value.st_size > 0 && value.st_size <= 32 * 1024 * 1024) else {
        throw AuxSealedDaemonEntryError.file
    }
    errno = 0
    let acl = acl_get_fd_np(descriptor, ACL_TYPE_EXTENDED)
    if acl == nil && errno == ENOENT { return value }
    guard let acl else { throw AuxSealedDaemonEntryError.file }
    defer { acl_free(UnsafeMutableRawPointer(acl)) }
        guard auxDenyOnlyACL(acl) else{throw AuxSealedDaemonEntryError.file}
    return value
}

private func sealedEntrySame(_ descriptor: Int32, _ initial: stat) throws {
    let current = try sealedEntryMetadata(descriptor, directory: false)
    guard current.st_dev == initial.st_dev, current.st_ino == initial.st_ino,
          current.st_size == initial.st_size, current.st_mode == initial.st_mode,
          current.st_uid == initial.st_uid,
          current.st_mtimespec.tv_sec == initial.st_mtimespec.tv_sec,
          current.st_mtimespec.tv_nsec == initial.st_mtimespec.tv_nsec,
          current.st_ctimespec.tv_sec == initial.st_ctimespec.tv_sec,
          current.st_ctimespec.tv_nsec == initial.st_ctimespec.tv_nsec else {
        throw AuxSealedDaemonEntryError.changed
    }
}

private func loadSealedNativeDaemonEntry() throws -> (Data, String) {
    let policy = try AuxSignedFreshBootstrapPolicyLoader.load()
    guard policy.contents.role == .daemon else { throw AuxSealedDaemonEntryError.role }
    let root = open(policy.bundlePath, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
    guard root >= 0 else { throw AuxSealedDaemonEntryError.file }
    var descriptors = [root]
    defer { for descriptor in descriptors.reversed() { close(descriptor) } }
    _ = try sealedEntryMetadata(root, directory: true)
    for name in ["Contents", "Resources", "node-development"] {
        let next = openat(descriptors.last!, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        guard next >= 0 else { throw AuxSealedDaemonEntryError.file }
        descriptors.append(next)
        _ = try sealedEntryMetadata(next, directory: true)
    }
    let parent = descriptors.last!
    let file = openat(parent, "aux-native-entry.mjs", O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
    guard file >= 0 else { throw AuxSealedDaemonEntryError.file }
    descriptors.append(file)
    let initial = try sealedEntryMetadata(file, directory: false)
    var bytes = Data(count: Int(initial.st_size))
    try bytes.withUnsafeMutableBytes { buffer in
        var offset = 0
        while offset < buffer.count {
            let count = pread(file, buffer.baseAddress!.advanced(by: offset), buffer.count - offset, off_t(offset))
            if count < 0 && errno == EINTR { continue }
            guard count > 0 else { throw AuxSealedDaemonEntryError.file }
            offset += count
        }
    }
    try sealedEntrySame(file, initial)
    var entry = stat()
    guard fstatat(parent, "aux-native-entry.mjs", &entry, AT_SYMLINK_NOFOLLOW) == 0,
          entry.st_dev == initial.st_dev, entry.st_ino == initial.st_ino else {
        throw AuxSealedDaemonEntryError.changed
    }
    var dynamic: SecCode?
    var status = SecCodeCopySelf([], &dynamic)
    guard status == errSecSuccess, let dynamic else { throw AuxSealedDaemonEntryError.signature(status) }
    var code: SecStaticCode?
    status = SecCodeCopyStaticCode(dynamic, [], &code)
    guard status == errSecSuccess, let code else { throw AuxSealedDaemonEntryError.signature(status) }
    status = SecCodeValidateFileResource(code, "Resources/node-development/aux-native-entry.mjs" as CFString, bytes as CFData, [])
    guard status == errSecSuccess else { throw AuxSealedDaemonEntryError.signature(status) }
    try sealedEntrySame(file, initial)
    try policy.revalidateCurrentIdentity()
    return (bytes, URL(fileURLWithPath: policy.bundlePath + "/Contents/Resources/node-development/aux-native-entry.mjs").absoluteString)
}

// Plain malloc buffers cross the native C boundary, never Swift/C++ containers.
// Caller copies them into Node ModuleData, then frees both with free().
@_cdecl("AuxCopySealedNativeDaemonEntry")
func AuxCopySealedNativeDaemonEntry(_ source: UnsafeMutablePointer<UnsafeMutableRawPointer?>?,
                                  _ length: UnsafeMutablePointer<UInt>?,
                                  _ resource: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>?) -> Int32 {
    guard let source, let length, let resource else { return -1 }
    source.pointee = nil; length.pointee = 0; resource.pointee = nil
    do {
        let (bytes, name) = try loadSealedNativeDaemonEntry()
        guard let copy = malloc(bytes.count) else { throw AuxSealedDaemonEntryError.allocation }
        guard let url = strdup(name) else { free(copy); throw AuxSealedDaemonEntryError.allocation }
        bytes.copyBytes(to: copy.assumingMemoryBound(to: UInt8.self), count: bytes.count)
        source.pointee = copy; length.pointee = UInt(bytes.count); resource.pointee = url
        return 0
    } catch { return -1 }
}

enum AuxCompileCacheDirectoryError: Error { case identity, path, permissions, acl, io }

private let auxCompileCacheFolderName = "dev.aux.daemon-compile-cache"
private let auxCompileCacheMaxTagDirs = 64
private let auxCompileCacheMaxEntriesPerTagDir = 512

private func validPrivateCompileCacheKey(_ value: String) -> Bool {
    value.utf8.count == 16 && value.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }
}

private func validPrivateCompileCacheRootSyntax(_ value: String) -> Bool {
    guard value.hasPrefix("/"), value != "/", value.utf8.count <= 4096, !value.utf8.contains(0) else { return false }
    return value.dropFirst().split(separator: "/", omittingEmptySubsequences: false).allSatisfy {
        !$0.isEmpty && $0 != "." && $0 != ".."
    }
}

private func compileCacheAncestorMetadata(_ descriptor: Int32, expectedUid: uid_t) throws -> stat {
    var value = stat()
    guard fstat(descriptor, &value) == 0, (value.st_mode & S_IFMT) == S_IFDIR else {
        throw AuxCompileCacheDirectoryError.path
    }
    guard value.st_uid == expectedUid,
          (value.st_mode & 0o022) == 0,
          (value.st_mode & 0o700) == 0o700 else {
        throw AuxCompileCacheDirectoryError.permissions
    }
    errno = 0
    let acl = acl_get_fd_np(descriptor, ACL_TYPE_EXTENDED)
    if acl == nil && errno == ENOENT { return value }
    guard let acl else { throw AuxCompileCacheDirectoryError.acl }
    defer { acl_free(UnsafeMutableRawPointer(acl)) }
    guard auxDenyOnlyACL(acl) else { throw AuxCompileCacheDirectoryError.acl }
    return value
}

private func privateCompileCacheDirMetadata(_ descriptor: Int32, expectedUid: uid_t) throws -> stat {
    var value = stat()
    guard fstat(descriptor, &value) == 0, (value.st_mode & S_IFMT) == S_IFDIR else {
        throw AuxCompileCacheDirectoryError.path
    }
    guard value.st_uid == expectedUid,
          (value.st_mode & 0o077) == 0,
          (value.st_mode & 0o700) == 0o700 else {
        throw AuxCompileCacheDirectoryError.permissions
    }
    errno = 0
    let acl = acl_get_fd_np(descriptor, ACL_TYPE_EXTENDED)
    if acl == nil && errno == ENOENT { return value }
    guard let acl else { throw AuxCompileCacheDirectoryError.acl }
    defer { acl_free(UnsafeMutableRawPointer(acl)) }
    guard auxDenyOnlyACL(acl) else { throw AuxCompileCacheDirectoryError.acl }
    return value
}

private func listDirectoryNames(_ descriptor: Int32, limit: Int) throws -> [String] {
    let dupFd = fcntl(descriptor, F_DUPFD_CLOEXEC, 0)
    guard dupFd >= 0 else { throw AuxCompileCacheDirectoryError.io }
    guard let dir = fdopendir(dupFd) else {
        close(dupFd)
        throw AuxCompileCacheDirectoryError.io
    }
    defer { closedir(dir) }
    rewinddir(dir)
    var names = [String]()
    while true {
        errno = 0
        guard let entry = readdir(dir) else {
            if errno != 0 { throw AuxCompileCacheDirectoryError.io }
            break
        }
        let capacity = MemoryLayout.size(ofValue: entry.pointee.d_name)
        let name = withUnsafePointer(to: entry.pointee.d_name) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: capacity) {
                String(cString: $0)
            }
        }
        if name == "." || name == ".." { continue }
        names.append(name)
        if names.count > limit { throw AuxCompileCacheDirectoryError.path }
    }
    return names
}

private func validateExistingCompileCacheLeaf(_ leafFd: Int32, expectedUid: uid_t) throws {
    let tagDirs = try listDirectoryNames(leafFd, limit: auxCompileCacheMaxTagDirs)
    for tagName in tagDirs {
        var childStat = stat()
        guard fstatat(leafFd, tagName, &childStat, AT_SYMLINK_NOFOLLOW) == 0,
              (childStat.st_mode & S_IFMT) == S_IFDIR else {
            throw AuxCompileCacheDirectoryError.path
        }
        let tagFd = openat(leafFd, tagName, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        guard tagFd >= 0 else { throw AuxCompileCacheDirectoryError.path }
        defer { close(tagFd) }
        let verifiedDir = try privateCompileCacheDirMetadata(tagFd, expectedUid: expectedUid)
        guard verifiedDir.st_dev == childStat.st_dev, verifiedDir.st_ino == childStat.st_ino else {
            throw AuxCompileCacheDirectoryError.path
        }
        let files = try listDirectoryNames(tagFd, limit: auxCompileCacheMaxEntriesPerTagDir)
        for fileName in files {
            var fileStat = stat()
            guard fstatat(tagFd, fileName, &fileStat, AT_SYMLINK_NOFOLLOW) == 0,
                  (fileStat.st_mode & S_IFMT) == S_IFREG,
                  fileStat.st_nlink == 1 else {
                throw AuxCompileCacheDirectoryError.path
            }
            guard fileStat.st_uid == expectedUid, (fileStat.st_mode & 0o077) == 0 else {
                throw AuxCompileCacheDirectoryError.permissions
            }
        }
    }
}

/// Validates `<userHome>/Library/Caches` (owner-owned, non-group/other-writable, no-symlink, deny-only ACL,
/// matching `AuxNativeParentColdLaunch`) and creates `<userHome>/Library/Caches/dev.aux.daemon-compile-cache/<buildKey>`
/// strictly as an owner-only `0700` no-symlink directory chain with deny-only/no extended ACLs — strictly outside
/// browser startup root `~/Library/Caches/Aux`, whose fresh-home admission requires emptiness before phase 6.
func auxPreparePrivateCompileCacheDir(userHome: String, buildKey: String, expectedUid: uid_t = geteuid()) throws -> String {
    guard expectedUid != 0, getuid() == expectedUid, geteuid() == expectedUid else {
        throw AuxCompileCacheDirectoryError.identity
    }
    guard validPrivateCompileCacheRootSyntax(userHome), validPrivateCompileCacheKey(buildKey) else {
        throw AuxCompileCacheDirectoryError.path
    }
    guard let resolved = realpath(userHome, nil) else { throw AuxCompileCacheDirectoryError.path }
    defer { free(resolved) }
    guard String(cString: resolved) == userHome else { throw AuxCompileCacheDirectoryError.path }

    let homeFd = open(userHome, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
    guard homeFd >= 0 else { throw AuxCompileCacheDirectoryError.path }
    var descriptors = [homeFd]
    defer { for descriptor in descriptors.reversed() { close(descriptor) } }

    let homeStat = try compileCacheAncestorMetadata(homeFd, expectedUid: expectedUid)
    var namedHome = stat()
    guard lstat(userHome, &namedHome) == 0,
          namedHome.st_dev == homeStat.st_dev,
          namedHome.st_ino == homeStat.st_ino else {
        throw AuxCompileCacheDirectoryError.path
    }

    for ancestor in ["Library", "Caches"] {
        let parent = descriptors.last!
        let childFd = openat(parent, ancestor, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        guard childFd >= 0 else { throw AuxCompileCacheDirectoryError.path }
        descriptors.append(childFd)
        let childStat = try compileCacheAncestorMetadata(childFd, expectedUid: expectedUid)
        var namedChild = stat()
        guard fstatat(parent, ancestor, &namedChild, AT_SYMLINK_NOFOLLOW) == 0,
              namedChild.st_dev == childStat.st_dev,
              namedChild.st_ino == childStat.st_ino else {
            throw AuxCompileCacheDirectoryError.path
        }
    }

    for segment in [auxCompileCacheFolderName, buildKey] {
        let parent = descriptors.last!
        var childFd = openat(parent, segment, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        if childFd < 0 && errno == ENOENT {
            if mkdirat(parent, segment, 0o700) != 0 && errno != EEXIST {
                throw AuxCompileCacheDirectoryError.io
            }
            childFd = openat(parent, segment, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        }
        guard childFd >= 0 else { throw AuxCompileCacheDirectoryError.path }
        descriptors.append(childFd)
        let childStat = try privateCompileCacheDirMetadata(childFd, expectedUid: expectedUid)
        var namedChild = stat()
        guard fstatat(parent, segment, &namedChild, AT_SYMLINK_NOFOLLOW) == 0,
              namedChild.st_dev == childStat.st_dev,
              namedChild.st_ino == childStat.st_ino else {
            throw AuxCompileCacheDirectoryError.path
        }
    }

    let leafFd = descriptors.last!
    try validateExistingCompileCacheLeaf(leafFd, expectedUid: expectedUid)

    var pathBuffer = [CChar](repeating: 0, count: Int(PATH_MAX))
    guard fcntl(leafFd, F_GETPATH, &pathBuffer) == 0 else { throw AuxCompileCacheDirectoryError.path }
    let expectedPath = userHome + "/Library/Caches/" + auxCompileCacheFolderName + "/" + buildKey
    guard String(cString: pathBuffer) == expectedPath else { throw AuxCompileCacheDirectoryError.path }
    return expectedPath
}

@_cdecl("AuxCopyNativeDaemonCompileCacheDir")
func AuxCopyNativeDaemonCompileCacheDir(_ entryBytes: UnsafeRawPointer?,
                                        _ entryLength: UInt,
                                        _ outPath: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>?) -> Int32 {
    guard let entryBytes, entryLength > 0, entryLength <= 32 * 1024 * 1024, let outPath else { return -1 }
    outPath.pointee = nil
    do {
        let location = try AuxNativeCurrentUserLocation.capture()
        let entryData = Data(bytes: entryBytes, count: Int(entryLength))
        let buildKey = String(freshBootstrapDigest(entryData).prefix(16))
        let dir = try auxPreparePrivateCompileCacheDir(userHome: location.home, buildKey: buildKey, expectedUid: location.uid)
        try location.requireCurrent()
        guard let copy = strdup(dir) else { return -1 }
        outPath.pointee = copy
        return 0
    } catch {
        return -1
    }
}
