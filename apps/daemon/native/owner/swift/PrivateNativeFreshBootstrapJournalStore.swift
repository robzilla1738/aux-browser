// Source-pinned successor of reviewed private fresh journal FD mechanics.
// Typed NONSECRET v2 initial journal only. No secret byte/path callback API or Security calls.
import Foundation
import Darwin

enum NativeFreshBootstrapStoreError:Error { case unsafePath,unsafeMetadata,io(Int32),busy,corruptBinding,mismatch,wrongPhase }
struct StoredNativeFreshBootstrapJournal {
    let journal:NativeFreshBootstrapJournal
    let sha256:String
}
enum NativeFreshPolicySuccessionError:Error { case downgrade,unordered }
// The initial journal is immutable: it names the policy that created the home,
// and the target journal and Keychain stage row are bound to it. This versioned
// record carries the home forward: policies[0] created it, the last entry is the
// one policy the home now admits. Only admitPolicy below advances it.
//
// v2 records each policy's generation (the assembling build's number, carried in
// the signed policy) and admits only a newer one, so an older build can't reopen a
// home a newer one has used. v1 recorded hashes only; its entries read as
// generation 0. Daemons that know only v1 refuse a v2 record, which is the
// downgrade refusal for builds from before v2.
struct NativeFreshPolicySuccession:Equatable {
    struct Policy:Codable,Equatable {
        let generation:UInt64
        let sha256:String
    }
    static let file="policy-succession.json"
    static let legacyFormat="aux.install.native-fresh.policy-succession.v1"
    static let currentFormat="aux.install.native-fresh.policy-succession.v2"
    static let maximumPolicies=64
    static let maximumGeneration=UInt64(UInt32.max)
    let transactionId:String
    let initialJournalSha256:String
    let policies:[Policy]
    var current:Policy{policies[policies.count-1]}
    var lineage:[String]{policies.map(\.sha256)}
    private struct Legacy:Codable { let format:String;let transactionId:String;let initialJournalSha256:String;let policies:[String] }
    private struct Current:Codable { let format:String;let transactionId:String;let initialJournalSha256:String;let policies:[Policy] }
    private static func canonical<T:Encodable>(_ value:T)throws->Data {
        let encoder=JSONEncoder();encoder.outputFormatting=[.sortedKeys,.withoutEscapingSlashes]
        return try encoder.encode(value)
    }
    func encoded()throws->Data {
        try Self.canonical(Current(format:Self.currentFormat,transactionId:transactionId,initialJournalSha256:initialJournalSha256,policies:policies))
    }
    // A home with no record yet. The creator's generation is known only when the
    // running policy is the one that created the home.
    static func created(journal:NativeFreshBootstrapJournal,initialJournalSha256:String,running:Policy)->Self {
        .init(transactionId:journal.transactionId,initialJournalSha256:initialJournalSha256,
              policies:[.init(generation:running.sha256==journal.policySha256 ? running.generation:0,sha256:journal.policySha256)])
    }
    // Exact binding to one home's initial journal; anything else is refused, never reset.
    static func decode(_ bytes:Data,journal:NativeFreshBootstrapJournal,initialJournalSha256:String)throws->Self {
        let object=try strictEnvelopeObject(bytes)
        guard Set(object.keys)==["format","transactionId","initialJournalSha256","policies"] else{throw NativeFreshBootstrapError.record}
        let record:Self
        switch object["format"] as? String {
        case legacyFormat?:
            let legacy=try JSONDecoder().decode(Legacy.self,from:bytes)
            guard (2...maximumPolicies).contains(legacy.policies.count),try canonical(legacy)==bytes else{throw NativeFreshBootstrapError.binding}
            record=Self(transactionId:legacy.transactionId,initialJournalSha256:legacy.initialJournalSha256,
                         policies:legacy.policies.map{.init(generation:0,sha256:$0)})
        case currentFormat?:
            guard let entries=object["policies"] as? [Any],
                  entries.allSatisfy({($0 as? [String:Any]).map{Set($0.keys)==["generation","sha256"]} ?? false}) else{throw NativeFreshBootstrapError.record}
            let current=try JSONDecoder().decode(Current.self,from:bytes)
            record=Self(transactionId:current.transactionId,initialJournalSha256:current.initialJournalSha256,policies:current.policies)
            guard (1...maximumPolicies).contains(record.policies.count),try record.encoded()==bytes else{throw NativeFreshBootstrapError.binding}
        default:
            throw NativeFreshBootstrapError.record
        }
        guard record.transactionId==journal.transactionId,record.initialJournalSha256==initialJournalSha256,
              record.policies[0].sha256==journal.policySha256,
              record.policies.allSatisfy({$0.generation<=maximumGeneration && $0.sha256.utf8.count==64 && $0.sha256.utf8.allSatisfy{(48...57).contains($0)||(97...102).contains($0)}}),
              zip(record.policies,record.policies.dropFirst()).allSatisfy({$1.generation>$0.generation || ($1.generation==0 && $0.generation==0)})
        else{throw NativeFreshBootstrapError.binding}
        return record
    }
    // The record with `candidate` admitted, or nil when it is already current.
    // Bytes that hash the same can't carry another generation; an older or
    // unordered generation is a downgrade or a policy from another line.
    func admitting(_ candidate:Policy)throws->Self? {
        if candidate==current {return nil}
        guard candidate.sha256 != current.sha256 else{throw NativeFreshBootstrapError.binding}
        guard candidate.generation>current.generation else{
            throw candidate.generation<current.generation ? NativeFreshPolicySuccessionError.downgrade:NativeFreshPolicySuccessionError.unordered
        }
        guard candidate.generation<=Self.maximumGeneration,!policies.contains(where:{$0.sha256==candidate.sha256}) else{throw NativeFreshBootstrapError.binding}
        let next=policies+[candidate]
        let kept=next.count<=Self.maximumPolicies ? next:[next[0]]+next.suffix(Self.maximumPolicies-1)
        return .init(transactionId:transactionId,initialJournalSha256:initialJournalSha256,policies:kept)
    }
}
final class PrivateNativeFreshBootstrapJournalStore {
    private let root:String
    private let transactionId:String
    private let expectedJournal:NativeFreshBootstrapJournal
    private let directoryName:String
    private let rootFD:Int32
    private let directoryFD:Int32
    init(canonicalDisposableRoot:String,journal:NativeFreshBootstrapJournal,
         retainedRootDescriptor:Int32? = nil)throws {
        try journal.validate()
        let transactionId=journal.transactionId
        guard canonicalDisposableRoot.hasPrefix("/"),let uuid=UUID(uuidString:transactionId),uuid.uuidString==transactionId,
              let resolved=realpath(canonicalDisposableRoot,nil)else{throw NativeFreshBootstrapStoreError.unsafePath}
        defer{free(resolved)}
        guard String(cString:resolved)==canonicalDisposableRoot else{throw NativeFreshBootstrapStoreError.unsafePath}
        let rootFD:Int32
        if let retainedRootDescriptor {
            rootFD=fcntl(retainedRootDescriptor,F_DUPFD_CLOEXEC,0)
        } else {
            rootFD=open(canonicalDisposableRoot,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC)
        }
        guard rootFD>=0 else{throw NativeFreshBootstrapStoreError.io(errno)}
        do {
            try Self.metadata(rootFD,directory:true)
            try Self.requireRootIdentity(canonicalDisposableRoot,fd:rootFD)
            let name=".aux-native-fresh-initial-journal-v2-"+transactionId.lowercased()
            if mkdirat(rootFD,name,0o700) != 0 && errno != EEXIST{throw NativeFreshBootstrapStoreError.io(errno)}
            try Self.sync(rootFD)
            let directoryFD=openat(rootFD,name,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC)
            guard directoryFD>=0 else{throw NativeFreshBootstrapStoreError.io(errno)}
            do { try Self.metadata(directoryFD,directory:true);try Self.sameEntry(parent:rootFD,name:name,fd:directoryFD) }
            catch { close(directoryFD);throw error }
            self.expectedJournal=journal;self.root=canonicalDisposableRoot;self.transactionId=transactionId;self.directoryName=name;self.rootFD=rootFD;self.directoryFD=directoryFD
        }catch{close(rootFD);throw error}
    }
    deinit{close(directoryFD);close(rootFD)}
    private static func statFD(_ fd:Int32)throws->stat { var value=stat();guard fstat(fd,&value)==0 else{throw NativeFreshBootstrapStoreError.io(errno)};return value }
    private static func metadata(_ fd:Int32,directory:Bool)throws {
        let value=try statFD(fd)
        guard value.st_uid==getuid(),value.st_mode & mode_t(S_IFMT)==mode_t(directory ? S_IFDIR:S_IFREG),
              value.st_mode & 0o7777 == (directory ? 0o700:0o600),directory || (value.st_nlink==1 && value.st_size>=0 && value.st_size<=16_384)else{throw NativeFreshBootstrapStoreError.unsafeMetadata}
        // POSIX mode bits alone do not exclude inherited extended ACL grants.
        errno=0
        let capturedACL=acl_get_fd_np(fd,ACL_TYPE_EXTENDED)
        // Darwin reports ENOENT for no extended ACL on an already-valid fd.
        if capturedACL==nil && errno==ENOENT{return}
        guard let acl=capturedACL else{throw NativeFreshBootstrapStoreError.unsafeMetadata}
        defer{acl_free(UnsafeMutableRawPointer(acl))}
        guard auxDenyOnlyACL(acl) else{throw NativeFreshBootstrapStoreError.unsafeMetadata}
    }
    private static func sameEntry(parent:Int32,name:String,fd:Int32)throws {
        var entry=stat();guard fstatat(parent,name,&entry,AT_SYMLINK_NOFOLLOW)==0 else{throw NativeFreshBootstrapStoreError.io(errno)}
        let current=try statFD(fd)
        guard entry.st_dev==current.st_dev,entry.st_ino==current.st_ino,entry.st_mode==current.st_mode,entry.st_uid==current.st_uid else{throw NativeFreshBootstrapStoreError.unsafePath}
    }
    private static func sync(_ fd:Int32)throws { guard fsync(fd)==0 else{throw NativeFreshBootstrapStoreError.io(errno)} }
    private static func requireRootIdentity(_ path:String,fd:Int32)throws {
        let current=open(path,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC)
        guard current>=0 else{throw NativeFreshBootstrapStoreError.io(errno)}
        defer{close(current)}
        let retained=try statFD(fd),observed=try statFD(current)
        guard retained.st_dev==observed.st_dev,retained.st_ino==observed.st_ino else{
            throw NativeFreshBootstrapStoreError.unsafePath
        }
    }
    private func validateDirectories()throws {
        try Self.metadata(rootFD,directory:true);try Self.metadata(directoryFD,directory:true)
        guard let resolved=realpath(root,nil)else{throw NativeFreshBootstrapStoreError.unsafePath};defer{free(resolved)}
        guard String(cString:resolved)==root else{throw NativeFreshBootstrapStoreError.unsafePath}
        let fresh=open(root,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);guard fresh>=0 else{throw NativeFreshBootstrapStoreError.io(errno)};defer{close(fresh)}
        let before=try Self.statFD(rootFD),after=try Self.statFD(fresh)
        guard before.st_dev==after.st_dev,before.st_ino==after.st_ino else{throw NativeFreshBootstrapStoreError.unsafePath}
        try Self.sameEntry(parent:rootFD,name:directoryName,fd:directoryFD)
    }
    private func locked<T>(_ action:()throws->T)throws->T {
        try validateDirectories()
        let fd=openat(directoryFD,"LOCK",O_RDWR|O_CREAT|O_NONBLOCK|O_NOFOLLOW|O_CLOEXEC,0o600)
        guard fd>=0 else{throw NativeFreshBootstrapStoreError.io(errno)};defer{close(fd)}
        try Self.metadata(fd,directory:false);try Self.sameEntry(parent:directoryFD,name:"LOCK",fd:fd)
        guard try Self.statFD(fd).st_size==0 else{throw NativeFreshBootstrapStoreError.unsafeMetadata}
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
        while flock(fd,LOCK_EX) != 0 {
            guard errno==EINTR else{throw NativeFreshBootstrapStoreError.io(errno)}
        }
#else
        guard flock(fd,LOCK_EX|LOCK_NB)==0 else{throw NativeFreshBootstrapStoreError.busy}
#endif
        defer{_ = flock(fd,LOCK_UN)}
        try Self.sync(fd);try Self.sync(directoryFD);try validateDirectories()
        let result=try action();try Self.sameEntry(parent:directoryFD,name:"LOCK",fd:fd);try validateDirectories();return result
    }
    private func readFile(_ name:String)throws->Data? {
        let fd=openat(directoryFD,name,O_RDONLY|O_NONBLOCK|O_NOFOLLOW|O_CLOEXEC)
        if fd<0 {if errno==ENOENT{return nil};throw NativeFreshBootstrapStoreError.io(errno)}
        defer{close(fd)};try Self.metadata(fd,directory:false);try Self.sameEntry(parent:directoryFD,name:name,fd:fd)
        let before=try Self.statFD(fd);let size=Int(before.st_size);var bytes=[UInt8](repeating:0,count:size);var offset=0
        while offset<bytes.count {
            let amount=bytes.withUnsafeMutableBytes{Darwin.read(fd,$0.baseAddress!.advanced(by:offset),size-offset)}
            if amount<0 && errno==EINTR{continue};guard amount>0 else{throw NativeFreshBootstrapStoreError.corruptBinding};offset += amount
        }
        var trailing:UInt8=0
        guard Darwin.read(fd,&trailing,1)==0 else{throw NativeFreshBootstrapStoreError.corruptBinding}
        let after=try Self.statFD(fd);try Self.metadata(fd,directory:false);try Self.sameEntry(parent:directoryFD,name:name,fd:fd)
        guard before.st_size==after.st_size,before.st_mtimespec.tv_sec==after.st_mtimespec.tv_sec,before.st_mtimespec.tv_nsec==after.st_mtimespec.tv_nsec,
              before.st_ctimespec.tv_sec==after.st_ctimespec.tv_sec,before.st_ctimespec.tv_nsec==after.st_ctimespec.tv_nsec else{throw NativeFreshBootstrapStoreError.corruptBinding}
        return Data(bytes)
    }
    private func exclusiveWrite(_ name:String,bytes:Data)throws {
        guard bytes.count<=16_384 else{throw NativeFreshBootstrapStoreError.corruptBinding}
        let fd=openat(directoryFD,name,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0o600)
        guard fd>=0 else{throw NativeFreshBootstrapStoreError.io(errno)};defer{close(fd)}
        try Self.metadata(fd,directory:false);var offset=0
        while offset<bytes.count {
            let amount=bytes.withUnsafeBytes{Darwin.write(fd,$0.baseAddress!.advanced(by:offset),bytes.count-offset)}
            if amount<0 && errno==EINTR{continue};guard amount>0 else{throw NativeFreshBootstrapStoreError.io(errno)};offset += amount
        }
        try Self.sync(fd);try Self.metadata(fd,directory:false);try Self.sameEntry(parent:directoryFD,name:name,fd:fd);try Self.sync(directoryFD)
    }
    private func syncFile(_ name:String)throws {
        let fd=openat(directoryFD,name,O_RDONLY|O_NONBLOCK|O_NOFOLLOW|O_CLOEXEC);guard fd>=0 else{throw NativeFreshBootstrapStoreError.io(errno)};defer{close(fd)}
        try Self.metadata(fd,directory:false);try Self.sameEntry(parent:directoryFD,name:name,fd:fd);try Self.sync(fd);try Self.sync(directoryFD)
    }
    private func decode(_ bytes:Data)throws->NativeFreshBootstrapJournal {
        let journal=try NativeFreshBootstrapJournal.decode(bytes)
        guard journal==expectedJournal,try journal.encoded()==bytes else{throw NativeFreshBootstrapStoreError.mismatch}
        return journal
    }
    private func loadUnlocked()throws->StoredNativeFreshBootstrapJournal? {
        guard let bytes=try readFile("initial-journal.json") else{return nil}
        let journal=try decode(bytes)
        try syncFile("initial-journal.json")
        guard try readFile("initial-journal.json")==bytes else{throw NativeFreshBootstrapStoreError.corruptBinding}
        return .init(journal:journal,sha256:nativeBootstrapHash(bytes))
    }
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
    func loadRetained()throws->StoredNativeFreshBootstrapJournal? {
        try validateDirectories()
        let fd=openat(directoryFD,"LOCK",O_RDONLY|O_NONBLOCK|O_NOFOLLOW|O_CLOEXEC)
        guard fd>=0 else{throw NativeFreshBootstrapStoreError.io(errno)};defer{close(fd)}
        try Self.metadata(fd,directory:false);try Self.sameEntry(parent:directoryFD,name:"LOCK",fd:fd)
        guard try Self.statFD(fd).st_size==0 else{throw NativeFreshBootstrapStoreError.unsafeMetadata}
        while flock(fd,LOCK_SH) != 0 {
            guard errno==EINTR else{throw NativeFreshBootstrapStoreError.io(errno)}
        }
        defer{_ = flock(fd,LOCK_UN)}
        guard let bytes=try readFile("initial-journal.json") else{return nil}
        let journal=try decode(bytes)
        guard try readFile("initial-journal.json")==bytes else{throw NativeFreshBootstrapStoreError.corruptBinding}
        let result=StoredNativeFreshBootstrapJournal(journal:journal,sha256:nativeBootstrapHash(bytes))
        try Self.sameEntry(parent:directoryFD,name:"LOCK",fd:fd);try validateDirectories()
        return result
    }
#endif
    func load()throws->StoredNativeFreshBootstrapJournal?{try locked{try loadUnlocked()}}
    // Admits `running` and returns the home's lineage. The caller holds an
    // authenticated policy. A missing or v1 record is written as v2 even when the
    // policy is unchanged, so builds from before v2 can no longer reopen the home.
    // The rename is atomic, so a crash leaves the prior record or none. The staged
    // name is only ever this writer's own.
    func admitPolicy(_ running:NativeFreshPolicySuccession.Policy,initialJournalSha256:String)throws->[String] {
        try locked {
            guard let stored=try loadUnlocked(),stored.sha256==initialJournalSha256 else{throw NativeFreshBootstrapStoreError.mismatch}
            let existingBytes=try readFile(NativeFreshPolicySuccession.file)
            let base=try existingBytes.map{
                try NativeFreshPolicySuccession.decode($0,journal:expectedJournal,initialJournalSha256:initialJournalSha256)}
                ?? .created(journal:expectedJournal,initialJournalSha256:initialJournalSha256,running:running)
            let next=try base.admitting(running) ?? base
            let bytes=try next.encoded()
            guard bytes != existingBytes else{return next.lineage}
            let staged=NativeFreshPolicySuccession.file+".next"
            guard unlinkat(directoryFD,staged,0)==0 || errno==ENOENT else{throw NativeFreshBootstrapStoreError.io(errno)}
            try exclusiveWrite(staged,bytes:bytes)
            guard renameat(directoryFD,staged,directoryFD,NativeFreshPolicySuccession.file)==0 else{throw NativeFreshBootstrapStoreError.io(errno)}
            try Self.sync(directoryFD)
            return next.lineage
        }
    }
    // Typed immutable nonsecret record only; no arbitrary secret Data/path API.
    func publish()throws->StoredNativeFreshBootstrapJournal {
        try locked {
            let bytes=try expectedJournal.encoded();_ = try decode(bytes)
            if let existing=try readFile("initial-journal.json") {
                guard existing==bytes else{throw NativeFreshBootstrapStoreError.mismatch}
            } else {try exclusiveWrite("initial-journal.json",bytes:bytes)}
            try syncFile("initial-journal.json")
            guard let stored=try loadUnlocked(),stored.sha256==nativeBootstrapHash(bytes)else{throw NativeFreshBootstrapStoreError.corruptBinding}
            return stored
        }
    }
}
