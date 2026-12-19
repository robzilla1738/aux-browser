// Fresh-only split layout producer. Native authenticated policy/real home inputs
// only; no JS/env roots and no migration/adoption of previous account data.
import Foundation
import CryptoKit
import Darwin
@_silgen_name("AuxOrdinaryPriorBrowserHasExited")
private func memoryHelperPriorProcessExited(_ pid:Int32,_ seconds:UInt64,_ microseconds:UInt64)->Int32

final class AuxNativeTaskLayout {
    private static let reservationName=".aux-task-installation.v1"
    private let process=getpid()
    private let policy:AuxAuthenticatedFreshBootstrapPolicy
    private let parentPath:String
    private let name:String
    private let expected:Data
    private let parent:Int32
    private let reservation:Int32
    private let home:Int32
    private init(policy:AuxAuthenticatedFreshBootstrapPolicy,parentPath:String,name:String,expected:Data,parent:Int32,reservation:Int32,home:Int32){
        self.policy=policy;self.parentPath=parentPath;self.name=name;self.expected=expected
        self.parent=parent;self.reservation=reservation;self.home=home
    }
    // v1-v4 remain decodable evidence, but cannot admit this new split layout.
    static func openAuthenticatedParent(policy:AuxAuthenticatedFreshBootstrapPolicy)throws->Int32 {
        try policy.revalidateCurrentIdentity()
        guard let path=policy.contents.canonicalTaskParent else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState}
        let control=policy.contents.canonicalPrivateParent
        guard path != control,!path.hasPrefix(control+"/"),!control.hasPrefix(path+"/") else{throw AuxFreshColdGuardError.path}
        guard let canonical=realpath(path,nil) else{throw AuxFreshColdGuardError.io(errno)}
        defer{free(canonical)}
        guard String(cString:canonical)==path else{throw AuxFreshColdGuardError.path}
        let fd=open(path,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
        guard fd>=0 else{throw AuxFreshColdGuardError.io(errno)}
        do{try metadata(fd,directory:true);try pathIdentity(path,fd);try policy.revalidateCurrentIdentity();return fd}
        catch{close(fd);throw error}
    }
    // Read-only before browser lease markers are acquired. These descriptors
    // come from the actual authenticated policy/native guard, never a path or
    // caller readiness flag. Existing records must prove the same real pair.
    // `installerLocked`: this daemon holds the installer lock, so no other daemon of this home can be
    // producing anything, and what an earlier one left mid-call may be cleared.
    static func preflightExistingPair(policy:AuxAuthenticatedFreshBootstrapPolicy,
        retainedControlParent:Int32,retainedTaskParent:Int32,currentBrowser:AuxOrdinaryBrowserLifetime? = nil,installerLocked:Bool=false)throws {
        try policy.revalidateCurrentIdentity()
        let checked=try openAuthenticatedParent(policy:policy);defer{close(checked)}
        try same(checked,retainedTaskParent)
        try metadata(retainedControlParent,directory:true)
        try pathIdentity(policy.contents.canonicalPrivateParent,retainedControlParent)
        var control=stat(),task=stat()
        let controlStatus=fstatat(retainedControlParent,AuxFreshNativeHome.reservationName,&control,AT_SYMLINK_NOFOLLOW)
        guard controlStatus==0 || errno==ENOENT else{throw AuxFreshColdGuardError.io(errno)}
        let taskStatus=fstatat(retainedTaskParent,reservationName,&task,AT_SYMLINK_NOFOLLOW)
        guard taskStatus==0 || errno==ENOENT else{throw AuxFreshColdGuardError.io(errno)}
        guard (controlStatus==0)==(taskStatus==0) else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState}
        if controlStatus != 0 {
            try inventory(retainedTaskParent,allowed:[".",".."])
        }else{
            let home=try AuxResumedFreshNativeHome.reopen(policy:policy,retainedParentDescriptor:retainedControlParent)
            // Use the actual existing-only TaskLayout owner/codec. It verifies
            // raw reservation bytes, scope, transaction, the home's creation
            // policy and home topology; create:false is private native flow and
            // never replays.
            let layout=try acquire(policy:policy,homePolicySha256:recordedPolicySha256(retainedTaskParent),scope:home.scope,transaction:home.transactionId,
                reservationHash:home.currentReservationSha256(),retainedTaskParent:retainedTaskParent,create:false)
            try layout.requireNoUnresolvedMemoryHelperLifetimes(currentBrowser:currentBrowser,installerLocked:installerLocked);try home.validateRetainedIdentity()
        }
        try pathIdentity(policy.contents.canonicalPrivateParent,retainedControlParent)
        try same(checked,retainedTaskParent);try policy.revalidateCurrentIdentity()
    }
    // Startup-only. A live current owner may legitimately have a helper; normal
    // revalidation must not invoke this prior-owner custody observation.
    // `currentBrowser` is this daemon's verified parent. A replacement daemon runs
    // under the browser its lost predecessor recorded, so that one record entry
    // alone may still be alive; every daemon and helper must have exited.
    // Under the installer lock, each record whose processes have all been seen to
    // exit is retired, so no later launch reads it again.
    func requireNoUnresolvedMemoryHelperLifetimes(currentBrowser:AuxOrdinaryBrowserLifetime? = nil,installerLocked:Bool=false)throws {
        try revalidate()
        let pass=LifetimePass(currentBrowser:currentBrowser)
        let families=try [FiniteHelperFamily.memory,.nativeHost,.computerUse].compactMap{
            try Self.readLifetimeRecords(home:home,expected:expected,family:$0,pass:pass)
        }
        // Taken only once every recorded daemon and browser has been seen to exit (or is the
        // current browser), so anything one of them spawned before exiting is in it.
        let prepared=families.flatMap{$0.records}.compactMap{$0.prepared}
        let census=prepared.isEmpty ? nil:AuxProcessCensus.take()
        if let census {
            for question in prepared where !Self.noHiddenSpawn(question,census:census,pass:pass,anyInstallation:false) {
                throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState
            }
        }
        if installerLocked {
            for family in families {try Self.retireSettledRecords(family,home:home,census:census,pass:pass)}
        }
        try Self.settleInterruptedFixedAddonOutputs(home:home,sweep:installerLocked)
        try revalidate()
    }
    // Finite fixed-image staging format: Aux's marker, then one `invocation-<32 hex>` folder per add-on
    // call in flight. A call removes its own folder once it returns, so a folder left at startup belongs
    // to a daemon that stopped mid-call: its staged outputs were never handed back. Every helper and
    // daemon of that launch has already been seen to exit (above). Before the installer lock is held
    // these folders are left alone; under it, each is removed, together with the temporary file it was
    // writing into its destination, and the removal is logged. A name Aux never writes still refuses,
    // with every byte kept.
    private static func settleInterruptedFixedAddonOutputs(home:Int32,sweep:Bool)throws {
        do {
            let name="fixed-addon-outputs"
            let directory=openat(home,name,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
            if directory<0 {
                var missing=stat()
                guard errno==ENOENT,fstatat(home,name,&missing,AT_SYMLINK_NOFOLLOW)<0,errno==ENOENT else{throw AuxFreshColdGuardError.path}
                return
            }
            defer{close(directory)}
            try metadata(directory,directory:true);try entry(home,name,directory)
            let marker=openat(directory,"format",O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
            guard marker>=0 else{throw AuxFreshColdGuardError.path};defer{close(marker)}
            try metadata(marker,directory:false);try entry(directory,"format",marker)
            let expected=Data("aux.fixed-addon-output-staging.v1\n".utf8)
            var before=stat();guard fstat(marker,&before)==0,before.st_size==expected.count else{throw AuxFreshColdGuardError.metadata}
            var bytes=Data(count:expected.count)
            let count=bytes.withUnsafeMutableBytes{pread(marker,$0.baseAddress,$0.count,0)}
            guard count==expected.count,bytes==expected else{throw AuxFreshColdGuardError.metadata}
            for leaf in try names(directory).sorted() where leaf != "format" && !auxIgnorableFinderEntry(leaf) {
                guard isInvocationName(leaf) else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState}
                guard sweep else{continue}
                let invocation=openat(directory,leaf,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
                guard invocation>=0 else{throw AuxFreshColdGuardError.io(errno)}
                do{try metadata(invocation,directory:true);try entry(directory,leaf,invocation)}catch{close(invocation);throw error}
                removePublishingTemporary(invocation)
                close(invocation)
                try removeTree(parent:directory,name:leaf)
                guard fsync(directory)==0 else{throw AuxFreshColdGuardError.io(errno)}
                fputs("Aux cleared \(leaf), an add-on call an earlier launch stopped in the middle of; its outputs were never returned.\n",stderr)
            }
            try metadata(directory,directory:true);try entry(directory,"format",marker);try entry(home,name,directory)
        }catch {
            fputs("Aux fixed-addon output staging holds something Aux didn't write; all bytes were preserved. Review the fixed-addon-outputs directory before retrying startup.\n",stderr)
            throw AuxFixedAddonOutputRecoveryError.interruptedOutputPreserved
        }
    }
    private static func isInvocationName(_ name:String)->Bool {
        let prefix="invocation-"
        guard name.hasPrefix(prefix) else{return false}
        let tail=name.utf8.dropFirst(prefix.utf8.count)
        return tail.count==32 && tail.allSatisfy{(48...57).contains($0)||(97...102).contains($0)}
    }
    private static func names(_ fd:Int32)throws->[String] {
        let copied=openat(fd,".",O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
        guard copied>=0 else{throw AuxFreshColdGuardError.io(errno)}
        guard let stream=fdopendir(copied)else{let error=errno;close(copied);throw AuxFreshColdGuardError.io(error)};defer{closedir(stream)}
        var found=[String]();errno=0
        while let item=readdir(stream) {
            let name=withUnsafePointer(to:&item.pointee.d_name){$0.withMemoryRebound(to:CChar.self,capacity:Int(item.pointee.d_namlen)+1){String(cString:$0)}}
            if name != "." && name != ".." {found.append(name)}
            guard found.count<=4096 else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState};errno=0
        }
        guard errno==0 else{throw AuxFreshColdGuardError.io(errno)};return found
    }
    // Removes a folder this home's add-on made, by descriptor: links are unlinked, never followed, and
    // nothing owned by another user is touched.
    private static func removeTree(parent:Int32,name:String,depth:Int=0)throws {
        guard depth<32 else{throw AuxFreshColdGuardError.path}
        var st=stat()
        guard fstatat(parent,name,&st,AT_SYMLINK_NOFOLLOW)==0 else{if errno==ENOENT{return};throw AuxFreshColdGuardError.io(errno)}
        guard st.st_uid==geteuid() else{throw AuxFreshColdGuardError.metadata}
        if (st.st_mode&S_IFMT) != S_IFDIR {
            guard unlinkat(parent,name,0)==0 || errno==ENOENT else{throw AuxFreshColdGuardError.io(errno)};return
        }
        let fd=openat(parent,name,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
        guard fd>=0 else{throw AuxFreshColdGuardError.io(errno)}
        do{try entry(parent,name,fd);for child in try names(fd){try removeTree(parent:fd,name:child,depth:depth+1)}}catch{close(fd);throw error}
        close(fd)
        guard unlinkat(parent,name,AT_REMOVEDIR)==0 || errno==ENOENT else{throw AuxFreshColdGuardError.io(errno)}
    }
    // A call stopped while publishing had a temporary file `.aux-fixed-publish-<32 hex>` beside its
    // destination; its record names both. Only that exact leaf is removed, and only a regular file of
    // this user's. Best effort: a record that can't be read leaves the destination as it is.
    private static func removePublishingTemporary(_ invocation:Int32) {
        let fd=openat(invocation,"state.json",O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
        guard fd>=0 else{return};defer{close(fd)}
        var st=stat();guard fstat(fd,&st)==0,(st.st_mode&S_IFMT)==S_IFREG,st.st_size>0,st.st_size<=65_536 else{return}
        var bytes=Data(count:Int(st.st_size))
        guard bytes.withUnsafeMutableBytes({pread(fd,$0.baseAddress,$0.count,0)})==bytes.count,
              let record=try? JSONSerialization.jsonObject(with:bytes) as? [String:Any],record["phase"] as? String=="publishing",
              let destination=(record["destinationUtf8Hex"] as? String).flatMap(utf8FromHex),
              let temporary=(record["temporaryLeafUtf8Hex"] as? String).flatMap(utf8FromHex),
              temporary.hasPrefix(".aux-fixed-publish-"),temporary.utf8.count==19+32,!temporary.contains("/"),destination.hasPrefix("/") else{return}
        let folder=URL(fileURLWithPath:destination).deletingLastPathComponent().path
        let parent=open(folder,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
        guard parent>=0 else{return};defer{close(parent)}
        var located=[CChar](repeating:0,count:Int(MAXPATHLEN)),leaf=stat()
        guard fcntl(parent,F_GETPATH,&located)==0,String(cString:located)==folder,
              fstatat(parent,temporary,&leaf,AT_SYMLINK_NOFOLLOW)==0,(leaf.st_mode&S_IFMT)==S_IFREG,leaf.st_uid==geteuid(),
              unlinkat(parent,temporary,0)==0 else{return}
        fputs("Aux removed \(folder)/\(temporary), a file an interrupted add-on call was still writing.\n",stderr)
    }
    private static func utf8FromHex(_ hex:String)->String? {
        let digits=Array(hex.utf8);guard digits.count%2==0,digits.count<=2*Int(PATH_MAX) else{return nil}
        var bytes=[UInt8]();bytes.reserveCapacity(digits.count/2)
        for i in stride(from:0,to:digits.count,by:2) {
            guard let high=Int(String(UnicodeScalar(digits[i])),radix:16),let low=Int(String(UnicodeScalar(digits[i+1])),radix:16) else{return nil}
            bytes.append(UInt8(high*16+low))
        }
        return String(bytes:bytes,encoding:.utf8)
    }
    private struct RecordedProcess:Hashable {
        let pid:Int32
        let seconds:UInt64
        let microseconds:UInt64
    }
    private enum FiniteHelperFamily {
        case memory,nativeHost,computerUse
        var directory:String {
            switch self {
            case .memory:".aux-memory-helper-lifetimes.v1"
            case .nativeHost:".aux-native-host-lifetimes.v1"
            case .computerUse:".aux-computer-use-helper-lifetimes.v1"
            }
        }
        var format:String {
            switch self {
            case .memory:"aux.memory.helper-lifetime.v1"
            case .nativeHost:"aux.native-host-lifetime.v1"
            case .computerUse:"aux.computer-use.helper-lifetime.v1"
            }
        }
        var subject:String {
            switch self {
            case .memory:"memory helper"
            case .nativeHost:"native messaging host"
            case .computerUse:"Computer Use helper"
            }
        }
        // A native host lease also binds the extension, host name and exact image that asked for it.
        var boundHashes:[String] {self == .nativeHost ? ["extensionOriginSha256","nativeHostNameSha256","hostImageSha256"]:[]}
        var boundKeys:Set<String> {self == .nativeHost ? Set(boundHashes+["intentId"]):[]}
    }
    private enum Settlement {case exited,currentBrowser,unsettled}
    // One preflight pass's observations. Each pass makes its own: the locked pass
    // runs later on purpose, so nothing the unlocked one saw is carried into it.
    private final class LifetimePass {
        let currentBrowser:AuxOrdinaryBrowserLifetime?
        private var exited=Set<RecordedProcess>()
        private var digests=[ImageIdentity:String]()
        init(currentBrowser:AuxOrdinaryBrowserLifetime?){self.currentBrowser=currentBrowser}
        // Only the native process observer establishes an exit, and an exit is final, so
        // one seen is not asked again. Anything else is asked afresh.
        func settlement(_ process:RecordedProcess)->Settlement {
            if let browser=currentBrowser,browser==AuxOrdinaryBrowserLifetime(pid:process.pid,seconds:process.seconds,microseconds:process.microseconds) {return .currentBrowser}
            if exited.contains(process) {return .exited}
            guard memoryHelperPriorProcessExited(process.pid,process.seconds,process.microseconds)==1 else{return .unsettled}
            exited.insert(process);return .exited
        }
        // Whether the executable at `path` could be the host image whose SHA-256 a record
        // holds, hashed as the browser hashes it at prepare. The browser leases only a regular
        // file of 4 B to 128 MiB, and a file's contents can't change into the recorded ones
        // without its hash matching, so a file outside those bounds never was that host. One
        // that can't be read whole and unchanged still could be. Hashes are cached by file
        // identity, so each image is read once per pass however many records ask.
        func couldBeHost(_ path:String,image:String)->Bool {
            let fd=open(path,O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
            guard fd>=0 else{return true};defer{close(fd)}
            var before=stat()
            guard fstat(fd,&before)==0 else{return true}
            guard (before.st_mode&S_IFMT)==S_IFREG,before.st_size>=4,before.st_size<=128*1024*1024 else{return false}
            let identity=ImageIdentity(before)
            if let known=digests[identity]{return known==image}
            var digest=SHA256(),block=[UInt8](repeating:0,count:65_536),offset=off_t(0)
            while offset<before.st_size {
                let count=pread(fd,&block,min(block.count,Int(before.st_size-offset)),offset)
                if count<0 && errno==EINTR{continue}
                guard count>0 else{return true}
                digest.update(data:block[..<count]);offset += off_t(count)
            }
            var after=stat();guard fstat(fd,&after)==0,AuxNativeTaskLayout.unchanged(before,after) else{return true}
            let hex=digest.finalize().map{String(format:"%02x",$0)}.joined()
            digests[identity]=hex;return hex==image
        }
    }
    private struct ImageIdentity:Hashable {
        let device:Int64,inode:UInt64,size:Int64,modified:Int,modifiedNanos:Int,changed:Int,changedNanos:Int
        init(_ value:stat) {
            device=Int64(value.st_dev);inode=value.st_ino;size=value.st_size
            modified=value.st_mtimespec.tv_sec;modifiedNanos=value.st_mtimespec.tv_nsec
            changed=value.st_ctimespec.tv_sec;changedNanos=value.st_ctimespec.tv_nsec
        }
    }
    // What a `prepared` record leaves open: whether its spawner started a helper it never
    // published.
    private struct HiddenSpawnQuestion {
        let family:FiniteHelperFamily
        let daemon:RecordedProcess
        let browser:RecordedProcess
        let hostImage:String?
    }
    private struct ReadRecord {
        let name:String
        let held:stat
        let allExited:Bool
        let prepared:HiddenSpawnQuestion?
    }
    // One family's folder as read, held open until the pass has decided what to retire.
    private final class FamilyRecords {
        private let process=getpid()
        let family:FiniteHelperFamily,directory:Int32,names:Set<String>,records:[ReadRecord]
        init(family:FiniteHelperFamily,directory:Int32,names:Set<String>,records:[ReadRecord]) {
            self.family=family;self.directory=directory;self.names=names;self.records=records
        }
        deinit{if getpid()==process{close(directory)}}
    }
    // Refuses unless every record of `family` is settled. Per phase, settled means:
    // - prepared: its daemon and browser are settled, and then the pass's census finds
    //   nothing either could have started and not yet published (`noHiddenSpawn`);
    // - spawned, reaped: its daemon, browser and helper are settled;
    // - not-spawned: its daemon and browser are settled.
    // A process is settled when the native observer sees it exit (no process holds its PID
    // with its birth time), or when it is this daemon's verified parent browser. Only an exit
    // proves the record can never matter again: only its daemon or browser could spawn or
    // resume what it names, and both are gone. A record settled by the current browser may
    // still have a launch of that browser in flight, so it stays.
    private static func readLifetimeRecords(home:Int32,expected:Data,family:FiniteHelperFamily,pass:LifetimePass)throws->FamilyRecords? {
        let directory=openat(home,family.directory,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
        if directory<0 {
            guard errno==ENOENT else{throw AuxFreshColdGuardError.io(errno)}
            var absent=stat();guard fstatat(home,family.directory,&absent,AT_SYMLINK_NOFOLLOW) != 0,errno==ENOENT else{throw AuxFreshColdGuardError.path}
            return nil
        }
        var handedOver=false
        defer{if !handedOver{close(directory)}}
        try metadata(directory,directory:true);try entry(home,family.directory,directory)
        let names=try lifetimeRecordNames(directory);var records=[ReadRecord]()
        for name in names.sorted() {
            let fd=openat(directory,name,O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
            guard fd>=0 else{throw AuxFreshColdGuardError.io(errno)}
            defer{close(fd)}
            try metadata(fd,directory:false);try entry(directory,name,fd)
            var before=stat();guard fstat(fd,&before)==0,before.st_size>0,before.st_size<=16_384 else{throw AuxFreshColdGuardError.metadata}
            var bytes=Data(count:Int(before.st_size))
            try bytes.withUnsafeMutableBytes { raw in
                var offset=0
                while offset<raw.count {
                    let count=pread(fd,raw.baseAddress!.advanced(by:offset),raw.count-offset,off_t(offset))
                    if count<0 && errno==EINTR{continue}
                    guard count>0 else{throw AuxFreshColdGuardError.io(errno)};offset += count
                }
            }
            var after=stat();guard fstat(fd,&after)==0,unchanged(before,after) else{throw AuxFreshColdGuardError.metadata}
            try metadata(fd,directory:false);try entry(directory,name,fd)
            let decoded=try decodeLifetimeRecord(bytes,filename:name,expected:expected,family:family)
            var allExited=true
            for process in decoded.processes {
                switch pass.settlement(process) {
                case .exited:continue
                case .currentBrowser:allExited=false
                case .unsettled:throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState
                }
            }
            records.append(.init(name:name,held:after,allExited:allExited,prepared:decoded.prepared))
        }
        guard try lifetimeRecordNames(directory)==names else{throw AuxFreshColdGuardError.path}
        try metadata(directory,directory:true);try entry(home,family.directory,directory)
        handedOver=true
        return FamilyRecords(family:family,directory:directory,names:names,records:records)
    }
    // Unlinks every record whose processes have all exited and syncs the folder, as the
    // writer's own terminal retirement does. A `prepared` one also needs the census, taken
    // after those exits, to show no helper any Aux installation's spawner could have left:
    // another installation sharing this home records here too, and its record would be
    // the only evidence of its hidden helper. Records not retired stay for a later launch.
    private static func retireSettledRecords(_ family:FamilyRecords,home:Int32,census:AuxProcessCensus?,pass:LifetimePass)throws {
        let retired=family.records.filter{record in
            guard record.allExited else{return false}
            guard let question=record.prepared else{return true}
            guard let census else{return false}
            return noHiddenSpawn(question,census:census,pass:pass,anyInstallation:true)
        }
        guard !retired.isEmpty else{return}
        let directory=family.directory,folder=family.family.directory
        guard try lifetimeRecordNames(directory)==family.names else{throw AuxFreshColdGuardError.path}
        try metadata(directory,directory:true);try entry(home,folder,directory)
        for record in retired {
            var named=stat()
            guard fstatat(directory,record.name,&named,AT_SYMLINK_NOFOLLOW)==0,unchanged(record.held,named) else{throw AuxFreshColdGuardError.path}
            guard unlinkat(directory,record.name,0)==0 else{throw AuxFreshColdGuardError.io(errno)}
        }
        try sync(directory)
        guard try lifetimeRecordNames(directory)==family.names.subtracting(retired.map{$0.name}) else{throw AuxFreshColdGuardError.path}
        try metadata(directory,directory:true);try entry(home,folder,directory)
        fputs("Aux retired \(retired.count) \(family.family.subject) lifetime record(s) from earlier launches; every process each one named had exited.\n",stderr)
    }
    // Same file: identity, size and both change times.
    private static func unchanged(_ a:stat,_ b:stat)->Bool {
        a.st_dev==b.st_dev && a.st_ino==b.st_ino && a.st_size==b.st_size &&
            a.st_mtimespec.tv_sec==b.st_mtimespec.tv_sec && a.st_mtimespec.tv_nsec==b.st_mtimespec.tv_nsec &&
            a.st_ctimespec.tv_sec==b.st_ctimespec.tv_sec && a.st_ctimespec.tv_nsec==b.st_ctimespec.tv_nsec
    }
    // Decoder yields kernel queries, never a clean/ready flag. Persisted PID,
    // account and generation fields are data; only the native process observer
    // can establish that each original finite process has actually exited.
    private static func decodeLifetimeRecord(_ bytes:Data,filename:String,expected:Data,family:FiniteHelperFamily)throws->(processes:[RecordedProcess],prepared:HiddenSpawnQuestion?) {
        let record=try strictEnvelopeObject(bytes),binding=try strictEnvelopeObject(expected)
        func text(_ object:[String:Any],_ key:String)throws->String {
            guard let value=object[key] as? String else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState};return value
        }
        func unsigned(_ object:[String:Any],_ key:String,_ maximum:UInt64,_ minimum:UInt64=0)throws->UInt64 {
            let raw=try text(object,key)
            guard let value=UInt64(raw),String(value)==raw,value>=minimum,value<=maximum else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState};return value
        }
        func canonicalUuid(_ object:[String:Any],_ key:String,lowercase:Bool=false)throws->String {
            let raw=try text(object,key)
            guard let value=UUID(uuidString:raw),(lowercase ? value.uuidString.lowercased():value.uuidString)==raw else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState};return raw
        }
        func hash(_ key:String)throws {
            let raw=try text(record,key)
            guard raw.utf8.count==64,raw.utf8.allSatisfy({(48...57).contains($0)||(97...102).contains($0)}) else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState}
        }
        func process(_ key:String)throws->RecordedProcess {
            guard let value=record[key] as? [String:Any],Set(value.keys)==["pid","seconds","microseconds"] else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState}
            return try .init(pid:Int32(unsigned(value,"pid",UInt64(Int32.max),2)),seconds:unsigned(value,"seconds",UInt64.max,1),microseconds:unsigned(value,"microseconds",999_999))
        }
        guard try text(record,"format")==family.format else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState}
        let lease=try canonicalUuid(record,"leaseId",lowercase:true)
        guard filename==lease+".json" else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState}
        for key in ["controlScope","controlReservationSha256","policySha256","profilePathSha256","recordSha256"]+family.boundHashes {try hash(key)}
        _=try canonicalUuid(record,"controlTransactionId")
        _=try canonicalUuid(record,"accountIncarnation");_=try canonicalUuid(record,"profileId")
        if family == .nativeHost {_=try canonicalUuid(record,"intentId",lowercase:true)}
        for key in ["controlScope","controlTransactionId","controlReservationSha256","policySha256"] {
            guard try text(record,key)==text(binding,key) else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState}
        }
        _=try unsigned(record,"transportGeneration",UInt64.max,1)
        _=try unsigned(record,"accountId",9_007_199_254_740_991)
        let phase=try text(record,"phase")
        let base:Set<String>=Set(["format","leaseId","controlScope","controlTransactionId","controlReservationSha256","policySha256","transportGeneration","accountId","accountIncarnation","profileId","profilePathSha256","recordSha256","daemon","browser","phase"]).union(family.boundKeys)
        let extra:Set<String>
        switch phase {
        case "prepared":extra=[]
        case "spawned":extra=["helper"]
        case "reaped":extra=["helper","waitStatus"]
        case "not-spawned":extra=["spawnError"]
        default:throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState
        }
        guard Set(record.keys)==base.union(extra) else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState}
        let daemon=try process("daemon"),browser=try process("browser")
        guard daemon.pid != browser.pid else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState}
        // A missing PID publication can hide a successful suspended spawn, and
        // parent absence alone cannot resolve that, so once the recorded daemon and
        // browser are settled, only a complete census with none settles it.
        if phase=="prepared" {
            let image=family == .nativeHost ? try text(record,"hostImageSha256"):nil
            return ([daemon,browser],.init(family:family,daemon:daemon,browser:browser,hostImage:image))
        }
        if phase=="not-spawned" {
            _=try unsigned(record,"spawnError",UInt64(Int32.max),1)
            return ([daemon,browser],nil)
        }
        let helper=try process("helper")
        guard helper.pid != daemon.pid,helper.pid != browser.pid else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState}
        if phase=="reaped" {
            let raw=try text(record,"waitStatus")
            guard let value=Int32(raw),String(value)==raw else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState}
        }
        return ([daemon,browser,helper],nil)
    }
    // What a `prepared` record's spawner could have started without publishing it. With
    // `anyInstallation`, a memory or Computer Use helper of any Aux bundle counts, not only
    // this installation's.
    private static func noHiddenSpawn(_ question:HiddenSpawnQuestion,census:AuxProcessCensus,pass:LifetimePass,anyInstallation:Bool)->Bool {
        let (daemon,browser)=(question.daemon,question.browser)
        switch question.family {
        case .memory:
            // A hidden memory helper is still a live aux-memory process (reparented to
            // launchd). Exited (zombie) helpers cannot hold a lease.
            guard let helper=helperImage("aux-memory",anyInstallation:anyInstallation) else{return false}
            return census.noLiveProcess(named:"aux-memory",image:helper)
        case .computerUse:
            // A lease left `prepared` (its daemon stopped between recording the lease and
            // the PID) settles the way a memory one does, and also needs no suspended
            // sandbox-exec its daemon could have started and not yet resumed.
            guard let helper=helperImage("aux-computer-use",anyInstallation:anyInstallation) else{return false}
            return census.noLiveProcess(named:"aux-computer-use",image:helper) &&
                census.noLiveProcess(named:"sandbox-exec",where:{process in
                    (process.parent==1 || process.parent==UInt32(daemon.pid)) && process.startSeconds>=browser.seconds
                }){image in image=="/usr/bin/sandbox-exec"}
        case .nativeHost:
            // The lease's child is spawned suspended and resumes only after publication,
            // which a `prepared` record never got; once its browser has gone it is
            // launchd's. It is younger than the record's browser, and the record may come
            // from another install. It starts as sandbox-exec, or, for a host under its own
            // App Sandbox, as the leased image itself: a process stopped before running any
            // instruction of its own (a job stopped after it ran, as by Ctrl-Z, never was
            // this child) leaves the record unproven when its executable could be the
            // recorded image. One whose path the kernel no longer gives could be anything,
            // so it counts. Only those few candidates are read.
            guard let hostImage=question.hostImage else{return false}
            let candidate={(process:AuxProcessCensus.Process) in
                (process.parent==1 || process.parent==UInt32(browser.pid)) && process.startSeconds>=browser.seconds
            }
            return census.noLiveProcess(named:"sandbox-exec",where:candidate){image in image=="/usr/bin/sandbox-exec"} &&
                census.noLiveProcess(named:nil,where:{process in process.suspendedUnrun && candidate(process)}){image in
                    pass.couldBeHost(image,image:hostImage)
                }
        }
    }
    // An Aux helper's executable: inside this installation's bundle, or with `anyInstallation`
    // inside any app bundle. nil when this installation's root is unknown.
    private static func helperImage(_ name:String,anyInstallation:Bool)->((String)->Bool)? {
        if anyInstallation {return {image in image.contains("/Contents/") && image.hasSuffix("/"+name)}}
        guard let root=installationRoot() else{return nil}
        return {image in image.hasPrefix(root+"/Contents/") && image.hasSuffix("/"+name)}
    }
    // This installation's bundle root, from the daemon's own resolved executable:
    // <root>/Contents/Resources/aux/apps/daemon/Aux Daemon.app/Contents/MacOS/aux-daemon.
    private static func installationRoot()->String? {
        var size=UInt32(0)
        _=_NSGetExecutablePath(nil,&size)
        var raw=[CChar](repeating:0,count:Int(size)+1)
        guard _NSGetExecutablePath(&raw,&size)==0,let resolved=realpath(raw,nil) else{return nil}
        defer{free(resolved)}
        let path=String(cString:resolved),marker="/Contents/Resources/aux/apps/daemon/"
        guard let range=path.range(of:marker) else{return nil}
        return String(path[..<range.lowerBound])
    }
    private static func lifetimeRecordNames(_ directory:Int32)throws->Set<String> {
        let copied=openat(directory,".",O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
        guard copied>=0 else{throw AuxFreshColdGuardError.io(errno)}
        guard let stream=fdopendir(copied)else{let error=errno;close(copied);throw AuxFreshColdGuardError.io(error)};defer{closedir(stream)}
        var names=Set<String>();errno=0
        while let item=readdir(stream) {
            let name=withUnsafePointer(to:&item.pointee.d_name){$0.withMemoryRebound(to:CChar.self,capacity:Int(item.pointee.d_namlen)+1){String(cString:$0)}}
            if name != "." && name != ".." && !auxIgnorableFinderEntry(name) {
                guard name.hasSuffix(".json"),let id=UUID(uuidString:String(name.dropLast(5))),id.uuidString.lowercased()+".json"==name,
                      names.insert(name).inserted,names.count<=256 else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState}
            }
            errno=0
        }
        guard errno==0 else{throw AuxFreshColdGuardError.io(errno)};return names
    }
    // A home keeps the policy hash that created it. The reservation, journals,
    // Keychain stage row and helper records are bound to that hash and to each
    // other, so an update adds a succession record and never rewrites them.
    private static func recordedPolicySha256(_ parent:Int32)throws->String {
        let fd=openat(parent,reservationName,O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
        guard fd>=0 else{throw AuxFreshColdGuardError.io(errno)};defer{close(fd)}
        try metadata(fd,directory:false);try entry(parent,reservationName,fd)
        var bytes=Data(count:4096)
        let count=bytes.withUnsafeMutableBytes{pread(fd,$0.baseAddress,$0.count,0)}
        guard count>0,let hash=try strictEnvelopeObject(bytes.prefix(count))["policySha256"] as? String else{throw NativeFreshBootstrapError.binding}
        return hash
    }
    private static func binding(policySha256:String,scope:String,transaction:String,reservationHash:String)throws->(String,Data) {
        guard UUID(uuidString:transaction)?.uuidString==transaction,
              [scope,reservationHash,policySha256].allSatisfy({$0.utf8.count==64 && $0.utf8.allSatisfy{(48...57).contains($0)||(97...102).contains($0)}}) else{throw NativeFreshBootstrapError.binding}
        let name="aux-task-"+transaction.lowercased()
        let bytes=try JSONSerialization.data(withJSONObject:["format":"aux.native.task-reservation.v1","taskHome":name,"controlScope":scope,"controlTransactionId":transaction,"controlReservationSha256":reservationHash,"policySha256":policySha256],options:[.sortedKeys,.withoutEscapingSlashes])
        return(name,bytes)
    }
    static func create(policy:AuxAuthenticatedFreshBootstrapPolicy,home:AuxFreshNativeHome,retainedTaskParent:Int32)throws->AuxNativeTaskLayout {
        try home.validateRetainedIdentity()
        return try acquire(policy:policy,homePolicySha256:policy.policySha256,scope:home.scope,transaction:home.transactionId,reservationHash:home.currentReservationSha256(),retainedTaskParent:retainedTaskParent,create:true)
    }
    static func reopen(policy:AuxAuthenticatedFreshBootstrapPolicy,journal:NativeFreshBootstrapJournal,retainedTaskParent:Int32)throws->AuxNativeTaskLayout {
        try journal.validate()
        return try acquire(policy:policy,homePolicySha256:journal.policySha256,scope:journal.scope,transaction:journal.reservationTransactionId,reservationHash:journal.reservationSha256,retainedTaskParent:retainedTaskParent,create:false)
    }
    private static func acquire(policy:AuxAuthenticatedFreshBootstrapPolicy,homePolicySha256:String,scope:String,transaction:String,reservationHash:String,retainedTaskParent:Int32,create:Bool)throws->AuxNativeTaskLayout {
        // 'create' is private implementation flow, never a public admission flag.
        let checked=try openAuthenticatedParent(policy:policy);defer{close(checked)}
        try same(checked,retainedTaskParent)
        let parent=fcntl(retainedTaskParent,F_DUPFD_CLOEXEC,0)
        guard parent>=0 else{throw AuxFreshColdGuardError.io(errno)}
        var reservation:Int32 = -1,home:Int32 = -1;var transferred=false
        do {
            let(name,bytes)=try binding(policySha256:homePolicySha256,scope:scope,transaction:transaction,reservationHash:reservationHash)
            if create{try inventory(parent,allowed:[".",".."])}
            reservation=openat(parent,reservationName,(create ? O_RDWR|O_CREAT|O_EXCL:O_RDONLY)|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK,0o600)
            guard reservation>=0 else{throw AuxFreshColdGuardError.io(errno)}
            try metadata(reservation,directory:false);try entry(parent,reservationName,reservation)
            if create {
                try sync(parent)
                try bytes.withUnsafeBytes { raw in
                    var offset=0
                    while offset<raw.count {
                        let count=Darwin.write(reservation,raw.baseAddress!.advanced(by:offset),raw.count-offset)
                        if count<0 && errno==EINTR{continue}
                        guard count>0 else{throw AuxFreshColdGuardError.io(errno)};offset += count
                    }
                }
                try sync(reservation);try sync(parent)
                guard mkdirat(parent,name,0o700)==0 else{throw AuxFreshColdGuardError.io(errno)}
            }
            home=openat(parent,name,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
            guard home>=0 else{throw AuxFreshColdGuardError.io(errno)}
            try metadata(home,directory:true);try entry(parent,name,home)
            if create{try sync(home);try sync(parent);try inventory(home,allowed:[".",".."])}
            let owner=AuxNativeTaskLayout(policy:policy,parentPath:policy.contents.canonicalTaskParent!,name:name,expected:bytes,parent:parent,reservation:reservation,home:home)
            transferred=true
            try owner.revalidate()
            return owner
        }catch{if !transferred{if home>=0{close(home)};if reservation>=0{close(reservation)};close(parent)};throw error}
        // Partial durable marker/directory remains. Resume is existing-only;
        // missing/truncated/mismatched records never trigger recreation/reset.
    }
    func revalidate()throws {
        guard getpid()==process else{throw AuxFreshColdGuardError.wrongProcess}
        try policy.revalidateCurrentIdentity();try Self.pathIdentity(parentPath,parent)
        try Self.metadata(parent,directory:true);try Self.metadata(reservation,directory:false);try Self.metadata(home,directory:true)
        try Self.entry(parent,Self.reservationName,reservation);try Self.entry(parent,name,home)
        var value=stat();guard fstat(reservation,&value)==0,value.st_size==expected.count,value.st_size<=4096 else{throw NativeFreshBootstrapError.binding}
        var bytes=Data(count:expected.count)
        try bytes.withUnsafeMutableBytes { raw in
            var offset=0
            while offset<raw.count {
                let count=pread(reservation,raw.baseAddress!.advanced(by:offset),raw.count-offset,off_t(offset))
                if count<0 && errno==EINTR{continue}
                guard count>0 else{throw AuxFreshColdGuardError.io(errno)};offset += count
            }
        }
        guard bytes==expected else{throw NativeFreshBootstrapError.binding}
        try Self.inventory(parent,allowed:[".","..",Self.reservationName,name])
        try Self.entry(parent,Self.reservationName,reservation);try Self.pathIdentity(parentPath,parent)
        try policy.revalidateCurrentIdentity()
    }
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
    func revalidateRetainedIdentity()throws {
        guard getpid()==process else{throw AuxFreshColdGuardError.wrongProcess}
        try Self.pathIdentity(parentPath,parent)
        try Self.metadata(parent,directory:true);try Self.metadata(reservation,directory:false);try Self.metadata(home,directory:true)
        try Self.entry(parent,Self.reservationName,reservation);try Self.entry(parent,name,home)
        var value=stat();guard fstat(reservation,&value)==0,value.st_size==expected.count,value.st_size<=4096 else{throw NativeFreshBootstrapError.binding}
        var bytes=Data(count:expected.count)
        try bytes.withUnsafeMutableBytes { raw in
            var offset=0
            while offset<raw.count {
                let count=pread(reservation,raw.baseAddress!.advanced(by:offset),raw.count-offset,off_t(offset))
                if count<0 && errno==EINTR{continue}
                guard count>0 else{throw AuxFreshColdGuardError.io(errno)};offset += count
            }
        }
        guard bytes==expected else{throw NativeFreshBootstrapError.binding}
        try Self.inventory(parent,allowed:[".","..",Self.reservationName,name])
        try Self.entry(parent,Self.reservationName,reservation);try Self.pathIdentity(parentPath,parent)
    }
    func duplicateRetainedTaskHome()throws->Int32 {
        try revalidateRetainedIdentity()
        let fd=fcntl(home,F_DUPFD_CLOEXEC,0)
        guard fd>=0 else{throw AuxFreshColdGuardError.io(errno)}
        do{try revalidateRetainedIdentity();return fd}catch{close(fd);throw error}
    }
#endif
    func duplicateTaskHome()throws->Int32 {
        try revalidate();let fd=fcntl(home,F_DUPFD_CLOEXEC,0)
        guard fd>=0 else{throw AuxFreshColdGuardError.io(errno)}
        do{try revalidate();return fd}catch{close(fd);throw error}
    }
    private static func metadata(_ fd:Int32,directory:Bool)throws {
        var value=stat();guard fstat(fd,&value)==0,value.st_uid==geteuid(),(value.st_mode&S_IFMT)==(directory ? S_IFDIR:S_IFREG),value.st_mode&0o7777==(directory ? 0o700:0o600),directory || value.st_nlink==1 else{throw AuxFreshColdGuardError.metadata}
        errno=0;let acl=acl_get_fd_np(fd,ACL_TYPE_EXTENDED)
        if acl==nil && errno==ENOENT{return}
        guard let acl else{throw AuxFreshColdGuardError.metadata};defer{acl_free(UnsafeMutableRawPointer(acl))}
                guard auxDenyOnlyACL(acl) else{throw AuxFreshColdGuardError.metadata}
    }
    private static func same(_ a:Int32,_ b:Int32)throws {
        var x=stat(),y=stat();guard fstat(a,&x)==0,fstat(b,&y)==0,x.st_dev==y.st_dev,x.st_ino==y.st_ino else{throw AuxFreshColdGuardError.path}
    }
    private static func entry(_ parent:Int32,_ name:String,_ fd:Int32)throws {
        var held=stat(),actual=stat();guard fstat(fd,&held)==0,fstatat(parent,name,&actual,AT_SYMLINK_NOFOLLOW)==0,held.st_dev==actual.st_dev,held.st_ino==actual.st_ino else{throw AuxFreshColdGuardError.path}
    }
    private static func pathIdentity(_ path:String,_ fd:Int32)throws {
        guard let canonical=realpath(path,nil) else{throw AuxFreshColdGuardError.path};defer{free(canonical)}
        var located=[CChar](repeating:0,count:Int(MAXPATHLEN))
        guard String(cString:canonical)==path,fcntl(fd,F_GETPATH,&located)==0,String(cString:located)==path else{throw AuxFreshColdGuardError.path}
        var held=stat(),actual=stat();guard fstat(fd,&held)==0,lstat(path,&actual)==0,held.st_dev==actual.st_dev,held.st_ino==actual.st_ino else{throw AuxFreshColdGuardError.path}
    }
    private static func sync(_ fd:Int32)throws{guard fsync(fd)==0 else{throw AuxFreshColdGuardError.io(errno)}}
    private static func inventory(_ fd:Int32,allowed:Set<String>)throws {
        let copied=openat(fd,".",O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
        guard copied>=0 else{throw AuxFreshColdGuardError.io(errno)}
        guard let stream=fdopendir(copied)else{let error=errno;close(copied);throw AuxFreshColdGuardError.io(error)};defer{closedir(stream)}
        errno=0
        while let entry=readdir(stream) {
            let name=withUnsafePointer(to:&entry.pointee.d_name){$0.withMemoryRebound(to:CChar.self,capacity:Int(entry.pointee.d_namlen)+1){String(cString:$0)}}
            guard allowed.contains(name) || auxIgnorableFinderEntry(name) else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState};errno=0
        }
        guard errno==0 else{throw AuxFreshColdGuardError.io(errno)}
    }
    deinit{if getpid()==process{close(home);close(reservation);close(parent)}}
}

// Actionable recovery identity; no automatic cleanup/replay or ready flag.
enum AuxFixedAddonOutputRecoveryError:Error {case interruptedOutputPreserved}

// One walk of every live process of this user, which each `prepared` record's census
// question is then asked of. `processes` is nil unless the PID list was complete and every
// listed process's record read in full, so every question over an incomplete walk answers
// "not proven", as a walk per question did.
struct AuxProcessCensus {
    struct Process {
        let parent:UInt32
        let startSeconds:UInt64
        let image:String?  // nil: the executable was replaced on disk, or its path is unreadable
        let name:String    // the kernel's (truncated) process name
        let suspendedUnrun:Bool  // stopped before running any instruction of its own, as a child spawned suspended is
    }
    let processes:[Process]?
    static func take()->AuxProcessCensus {
        let estimate=proc_listallpids(nil,0)
        guard estimate>0 else{return .init(processes:nil)}
        var pids=[pid_t](repeating:0,count:Int(estimate)+256)
        let count=proc_listallpids(&pids,Int32(pids.count*MemoryLayout<pid_t>.size))
        guard count>0,Int(count)<pids.count else{return .init(processes:nil)}
        var path=[CChar](repeating:0,count:4096),processes=[Process]()
        for pid in pids.prefix(Int(count)) where pid>0 {
            var info=proc_bsdinfo()
            let size=proc_pidinfo(pid,PROC_PIDTBSDINFO,0,&info,Int32(MemoryLayout<proc_bsdinfo>.size))
            if size<=0 {continue}  // exited, or not visible to this user
            guard size==Int32(MemoryLayout<proc_bsdinfo>.size) else{return .init(processes:nil)}
            if info.pbi_uid != geteuid() || info.pbi_status == UInt32(SZOMB) {continue}
            var suspendedUnrun=false
            if info.pbi_status==UInt32(SSTOP) {
                // Rare, so only these pay for a second read.
                var task=proc_taskinfo()
                let read=proc_pidinfo(pid,PROC_PIDTASKINFO,0,&task,Int32(MemoryLayout<proc_taskinfo>.size))
                if read<=0 {continue}  // exited since
                guard read==Int32(MemoryLayout<proc_taskinfo>.size) else{return .init(processes:nil)}
                suspendedUnrun=task.pti_total_user==0
            }
            let image=proc_pidpath(pid,&path,UInt32(path.count))>0 ? String(cString:path):nil
            let name=withUnsafeBytes(of:info.pbi_comm){String(cString:$0.bindMemory(to:CChar.self).baseAddress!)}
            processes.append(.init(parent:info.pbi_ppid,startSeconds:info.pbi_start_tvsec,image:image,name:name,suspendedUnrun:suspendedUnrun))
        }
        return .init(processes:processes)
    }
    // False unless the walk was complete and no eligible process matches. A process whose
    // executable was replaced on disk has no path, so its kernel name stands in: a match by
    // name alone counts, which errs toward refusing. With no name, any such process counts.
    func noLiveProcess(named name:String?,where eligible:(Process)->Bool={_ in true},image matches:(String)->Bool)->Bool {
        guard let processes else{return false}
        for process in processes where eligible(process) {
            if let image=process.image {
                if matches(image) {return false}
                continue
            }
            guard let name else{return false}
            if process.name==name || (process.name.utf8.count>=15 && name.hasPrefix(process.name)) {return false}
        }
        return true
    }
}
