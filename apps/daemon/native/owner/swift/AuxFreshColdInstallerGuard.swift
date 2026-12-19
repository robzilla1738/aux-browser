// a26: adds the first-launch-recovery stage before parent-inventory.
// Real source-paired peer/FD ownership, not a Boolean custody receipt.
import Foundation
import Darwin
import Security
@_silgen_name("AuxInspectRetainedNativeParentConnection")
private func inspectRetainedNativeParent(_ id:UInt64)->Int32
@_silgen_name("AuxCopyAuthenticatedBrowserDrainReport") private func copyAuthenticatedBrowserDrainReport(_ handle:UInt64,_ generation:UInt64,_ challenge:UnsafePointer<UInt8>,_ report:UnsafeMutablePointer<UInt8>)->Int32
@_silgen_name("AuxAcknowledgeAuthenticatedBrowserDrainReport") private func acknowledgeAuthenticatedBrowserDrainReport(_ handle:UInt64,_ report:UnsafePointer<UInt8>)->Int32
@_silgen_name("AuxRetainNativeParentConnection") private func retainNativeParent(_ id:UInt64)->Int32
@_silgen_name("AuxReleaseNativeParentConnection") private func releaseNativeParent(_ id:UInt64)
@_silgen_name("AuxRevalidateNativeParentConnection") private func revalidateNativeParent(_ id:UInt64,_ timeout:UInt32)->Int32

@_silgen_name("AuxCopyAuthenticatedNativeParentBrowserRoot") private func copyNativeParentBrowserRoot(_ id:UInt64,_ role:UInt32,_ generation:UnsafeMutablePointer<UInt64>,_ descriptor:UnsafeMutablePointer<Int32>)->Int32

@_silgen_name("AuxCopyOrdinaryBrowserParentLifetime")
private func copyOrdinaryParentLifetime(_ pid:UnsafeMutablePointer<Int32>,_ seconds:UnsafeMutablePointer<UInt64>,_ microseconds:UnsafeMutablePointer<UInt64>)->Int32
@_silgen_name("AuxOrdinaryPriorBrowserHasExited")
private func ordinaryPriorBrowserExited(_ pid:Int32,_ seconds:UInt64,_ microseconds:UInt64)->Int32
struct AuxOrdinaryBrowserLifetime:Equatable {
    let pid:Int32
    let seconds:UInt64
    let microseconds:UInt64
    private static func current()throws->Self {
        var pid:Int32 = -1,seconds:UInt64=0,microseconds:UInt64=0
        guard copyOrdinaryParentLifetime(&pid,&seconds,&microseconds)==0,pid>1,seconds>0,microseconds<1_000_000 else{throw AuxFreshColdGuardError.path}
        return .init(pid:pid,seconds:seconds,microseconds:microseconds)
    }
    static func capture(peer:AuxLiveNativeParentConnection)throws->Self {
        // Kernel direct-parent facts are sampled between actual retained peer
        // authentication, never supplied as JSON/PID/approval by a caller.
        try peer.revalidate();let value=try current();try peer.revalidate()
        guard try current()==value else{throw AuxFreshColdGuardError.path};return value
    }
    func requireCurrent()throws {guard try Self.current()==self else{throw AuxFreshColdGuardError.path}}
    func hasExited()->Bool {ordinaryPriorBrowserExited(pid,seconds,microseconds)==1}
}

enum AuxFreshColdGuardError:Error {case peer(Int32),path,metadata,installerBusy,io(Int32),wrongProcess}
@_silgen_name("AuxRequestAuthenticatedNativeHostStop") private func requestAuthenticatedNativeHostStop(_ handle:UInt64,_ lease:UnsafePointer<UInt8>)->Int32
final class AuxLiveNativeParentConnection {
    private let process=getpid()
    private let handle:UInt64
    private init(_ handle:UInt64){self.handle=handle}
    // Existing actual private-Connect registry only. No observed status/JSON or
    // requirement/evidence bytes accepted here; arbitrary IDs cannot mint peers.
    static func retainingNativeConnection(_ handle:UInt64)throws->AuxLiveNativeParentConnection {
        let status=retainNativeParent(handle);guard status==0 else{throw AuxFreshColdGuardError.peer(status)}
        let peer=AuxLiveNativeParentConnection(handle)
        try peer.revalidate();return peer
    }
    func requestNativeHostStop(_ lease:UUID)throws {
        try revalidate();var bytes=lease.uuid
        let status=withUnsafeBytes(of:&bytes){requestAuthenticatedNativeHostStop(handle,$0.baseAddress!.assumingMemoryBound(to:UInt8.self))}
        guard status==0 else{throw AuxFreshColdGuardError.peer(status)}
    }
    func revalidate()throws {
        guard getpid()==process else{throw AuxFreshColdGuardError.wrongProcess}
        let status=revalidateNativeParent(handle,2_000)
        guard status==0 else{throw AuxFreshColdGuardError.peer(status)}
    }
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
    func inspectRetained()throws {
        guard getpid()==process else{throw AuxFreshColdGuardError.wrongProcess}
        let status=inspectRetainedNativeParent(handle)
        guard status==0 else{throw AuxFreshColdGuardError.peer(status)}
    }
#endif
    // Finite native capability. Every successful query transfers one new FD;
    // no path, caller PID, environment field or claimed generation is accepted.
    func copyAuthenticatedBrowserRoot(role:UInt32)throws->(generation:UInt64,descriptor:Int32) {
        guard getpid()==process else{throw AuxFreshColdGuardError.wrongProcess}
        guard role==1 || role==2 else{throw AuxFreshColdGuardError.metadata}
#if !AUX_BROWSER_ONLY_NATIVE_STARTUP
        try revalidate()
#endif
        var generation:UInt64=0,descriptor:Int32 = -1
        let status=copyNativeParentBrowserRoot(handle,role,&generation,&descriptor)
        do {
            guard status==0,generation != 0,descriptor>=0 else{throw AuxFreshColdGuardError.peer(status)}
            var value=stat();let flags=fcntl(descriptor,F_GETFD)
            guard fstat(descriptor,&value)==0,(value.st_mode&S_IFMT)==S_IFDIR,value.st_uid==geteuid(),
                  flags>=0,flags&FD_CLOEXEC != 0 else{throw AuxFreshColdGuardError.metadata}
#if !AUX_BROWSER_ONLY_NATIVE_STARTUP
            try revalidate()
#endif
            return(generation,descriptor)
        }catch{if descriptor>=0{close(descriptor)};throw error}
    }
    func authenticatedBrowserDrainReceipt(generation:UInt64)throws->Data {
        guard getpid()==process,generation>0 else{throw AuxFreshColdGuardError.wrongProcess}
        // Fresh challenge is generated here, never supplied by JavaScript or a
        // previous disk record. Native transport authenticates the retained peer.
        var challenge=[UInt8](repeating:0,count:32),report=[UInt8](repeating:0,count:128)
        guard SecRandomCopyBytes(kSecRandomDefault,challenge.count,&challenge)==errSecSuccess else{throw AuxFreshColdGuardError.metadata}
        let status=challenge.withUnsafeBufferPointer { input in report.withUnsafeMutableBufferPointer { output in
            copyAuthenticatedBrowserDrainReport(handle,generation,input.baseAddress!,output.baseAddress!)
        }}
        guard status==0 else{throw AuxFreshColdGuardError.peer(status)}
        func be(_ offset:Int,_ count:Int)->UInt64 {report[offset..<offset+count].reduce(UInt64(0)){($0<<8)|UInt64($1)}}
        guard be(0,4)==1,be(4,4)==0,be(8,8)==generation,be(16,8)>0,
              be(24,4)==6,be(28,4)==0,Array(report[32..<64])==challenge,
              report[64..<96].contains(where:{$0 != 0}),report[96..<128].contains(where:{$0 != 0}) else{throw AuxFreshColdGuardError.metadata}
        // status=settled must mean all physical browser/service/descendant
        // writers settled, not merely phase 6 or an absent/disconnected peer.
        return Data(report)
    }
    func acknowledgeBrowserDrainReceipt(_ report:Data)throws {
        guard getpid()==process,report.count==128 else{throw AuxFreshColdGuardError.wrongProcess}
        let status=report.withUnsafeBytes { bytes in acknowledgeAuthenticatedBrowserDrainReport(handle,bytes.bindMemory(to:UInt8.self).baseAddress!) }
        guard status==0 else{throw AuxFreshColdGuardError.peer(status)}
    }
    deinit{if getpid()==process{releaseNativeParent(handle)}}
}
// Bound together at acquisition, retained through the real fresh/resumed Owner.
// These roots establish browser provenance, never all-writer closure or task IO policy.
private final class AuxAuthenticatedBrowserRootSet {
    private let process=getpid()
    private let generation:UInt64
    private let data:Int32
    private let cache:Int32
    private init(generation:UInt64,data:Int32,cache:Int32){self.generation=generation;self.data=data;self.cache=cache}
    static func capture(peer:AuxLiveNativeParentConnection)throws->AuxAuthenticatedBrowserRootSet {
        let data=try peer.copyAuthenticatedBrowserRoot(role:1)
        var transferred=false
        do {
            let cache=try peer.copyAuthenticatedBrowserRoot(role:2)
            guard data.generation==cache.generation else{close(cache.descriptor);throw AuxFreshColdGuardError.path}
            let roots=AuxAuthenticatedBrowserRootSet(generation:data.generation,data:data.descriptor,cache:cache.descriptor)
            transferred=true
#if !AUX_BROWSER_ONLY_NATIVE_STARTUP
            // Transfer before revalidation; failure releases only the new owner.
            try roots.revalidate(peer:peer)
#endif
            return roots
        }catch{if !transferred{close(data.descriptor)};throw error}
    }
    private func requireSame(_ held:Int32,_ observed:Int32)throws {
        var a=stat(),b=stat()
        guard fstat(held,&a)==0,fstat(observed,&b)==0,a.st_dev==b.st_dev,a.st_ino==b.st_ino,
              (a.st_mode&S_IFMT)==S_IFDIR,a.st_uid==geteuid() else{throw AuxFreshColdGuardError.path}
    }
    func revalidate(peer:AuxLiveNativeParentConnection)throws {
        guard getpid()==process else{throw AuxFreshColdGuardError.wrongProcess}
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
        var a=stat(),b=stat()
        guard fstat(data,&a)==0,fstat(cache,&b)==0,
              (a.st_mode&S_IFMT)==S_IFDIR,a.st_uid==geteuid(),
              (b.st_mode&S_IFMT)==S_IFDIR,b.st_uid==geteuid() else{throw AuxFreshColdGuardError.path}
        try peer.inspectRetained()
#else
        let observedData=try peer.copyAuthenticatedBrowserRoot(role:1);defer{close(observedData.descriptor)}
        let observedCache=try peer.copyAuthenticatedBrowserRoot(role:2);defer{close(observedCache.descriptor)}
        guard observedData.generation==generation,observedCache.generation==generation else{throw AuxFreshColdGuardError.path}
        try requireSame(data,observedData.descriptor);try requireSame(cache,observedCache.descriptor)
        try peer.revalidate()
#endif
    }
    var retainedGeneration:UInt64 { generation }
    func duplicate(role:UInt32,peer:AuxLiveNativeParentConnection)throws->(generation:UInt64,descriptor:Int32) {
        guard getpid()==process else{throw AuxFreshColdGuardError.wrongProcess}
        guard role==1 || role==2 else{throw AuxFreshColdGuardError.metadata}
        try revalidate(peer:peer)
        let fd=fcntl(role==1 ? data:cache,F_DUPFD_CLOEXEC,0)
        guard fd>=0 else{throw AuxFreshColdGuardError.io(errno)}
        do{try revalidate(peer:peer);return(generation,fd)}catch{close(fd);throw error}
    }
    deinit{if getpid()==process{close(data);close(cache)}}
}
// Startup refusals reach the browser as one status, so the reason goes to stderr and
// to a file that outlives the process. Stage names and error types only: no paths,
// keys or account data. A failure to record it never changes the refusal.
func auxReportStartupRefusal(stage:String,reason:String) {
    let detail=AuxStartupRefusalDetail.consume()
    let suffix=detail.map{" detail="+$0} ?? ""
    var line="Aux daemon startup refused: stage="+stage+" reason="+reason+suffix+" pid="+String(getpid())+"\n"
#if AUX_DEVELOPMENT_BUILD
    if detail==AuxStartupRefusalDetail.homeOfAnotherBuild {
        line="Aux daemon startup refused: this development home belongs to another build, whose Keychain items this "
            + "build can't read. Start with a fresh home (scripts/aux.mjs without --home). pid="+String(getpid())+"\n"
    }
#endif
    line.withCString{_ = fputs($0,stderr)}
#if AUX_DEVELOPMENT_BUILD
    guard let home=try? AuxNativeCurrentUserLocation.capture().home else{return}
#else
    let home=NSHomeDirectory()
#endif
    let folder=home+"/Library/Logs/Aux"
    try? FileManager.default.createDirectory(atPath:folder,withIntermediateDirectories:true)
    try? Data((ISO8601DateFormatter().string(from:Date())+" "+line).utf8).write(to:URL(fileURLWithPath:folder+"/startup-refusal.log"),options:.atomic)
}
final class AuxFreshColdInstallerGuard {
    static let installerName=".aux-native-cold-installer.v1"
    let policy:AuxAuthenticatedFreshBootstrapPolicy
    private let peer:AuxLiveNativeParentConnection
    private let browserRoots:AuxAuthenticatedBrowserRootSet
    private let browserAdmission:AuxBrowserFreshRootAdmission
    private let process=getpid()
    private let parentFD:Int32
    private let installerFD:Int32
    private let taskParentFD:Int32
    private init(policy:AuxAuthenticatedFreshBootstrapPolicy,peer:AuxLiveNativeParentConnection,parentFD:Int32,installerFD:Int32,taskParentFD:Int32,browserRoots:AuxAuthenticatedBrowserRootSet,browserAdmission:AuxBrowserFreshRootAdmission){
        self.policy=policy;self.peer=peer;self.parentFD=parentFD;self.installerFD=installerFD;self.taskParentFD=taskParentFD;self.browserRoots=browserRoots;self.browserAdmission=browserAdmission
    }
    // Probes with its own descriptor, whose close drops the lock. Missing or
    // unsafe entries are not "held": the exact checks refuse those.
    static func lockHeld(parent:Int32,name:String)->Bool {
        let fd=openat(parent,name,O_RDWR|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
        guard fd>=0 else{return false}
        defer{close(fd)}
        return flock(fd,LOCK_EX|LOCK_NB) != 0 && (errno==EWOULDBLOCK || errno==EAGAIN)
    }
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
    // A relaunch right after quit, which is every Sparkle update, can start while
    // the prior daemon drains. It holds these locks to its exit and its helpers
    // may outlive it briefly. Shutdown ends 25 s after it starts at worst (15 s JS
    // budget, 10 s peer-loss deadline), inside the browser's 90 s startup limit.
    // Waiting decides nothing: the exact checks that follow remain the only refusal.
    private static let priorDaemonExitLimit=DispatchTimeInterval.seconds(30)
    private static func waitForPriorDaemonExit(policy:AuxAuthenticatedFreshBootstrapPolicy,parent:Int32,taskParent:Int32,data:Int32,cache:Int32,browser:AuxOrdinaryBrowserLifetime)->Bool {
        let deadline=DispatchTime.now()+priorDaemonExitLimit
        repeat {
            if !AuxBrowserFreshRootAdmission.priorDaemonHoldsLease(data:data,cache:cache),
               !lockHeld(parent:parent,name:installerName),
               !AuxBrowserFreshRootAdmission.priorBrowserStillRunning(data:data,cache:cache,currentBrowser:browser) {
                do{
                    try AuxNativeTaskLayout.preflightExistingPair(policy:policy,retainedControlParent:parent,retainedTaskParent:taskParent,currentBrowser:browser)
                    return true
                }catch AuxFreshColdBootstrapError.legacyOrUnknownExistingState{
                    // A prior helper may still be exiting.
                }catch{return false}
            }
            usleep(100_000)
        }while DispatchTime.now()<deadline
        return false
    }
#endif
    static func acquire(peer:AuxLiveNativeParentConnection)throws->AuxFreshColdInstallerGuard {
        AuxStartupRefusalDetail.reset()
        var stage="policy"
        do{return try acquire(peer:peer,stage:&stage)}
        catch{auxReportStartupRefusal(stage:stage,reason:String(reflecting:error));throw error}
    }
    private static func acquire(peer:AuxLiveNativeParentConnection,stage:inout String)throws->AuxFreshColdInstallerGuard {
        try peer.revalidate()
        let policy=try AuxSignedFreshBootstrapPolicyLoader.load()
        stage="browser-roots"
        let browserRoots=try AuxAuthenticatedBrowserRootSet.capture(peer:peer)
        let data=try browserRoots.duplicate(role:1,peer:peer);defer{close(data.descriptor)}
        let cache=try browserRoots.duplicate(role:2,peer:peer);defer{close(cache.descriptor)}
        guard data.generation==cache.generation else{throw AuxFreshColdGuardError.path}
        let taskParent=try AuxNativeTaskLayout.openAuthenticatedParent(policy:policy)
        var objectOwnsDescriptors=false
        defer{if !objectOwnsDescriptors{close(taskParent)}}
        let path=policy.contents.canonicalPrivateParent
        guard let canonical=realpath(path,nil)else{throw AuxFreshColdGuardError.io(errno)}
        defer{free(canonical)}
        guard String(cString:canonical)==path else{throw AuxFreshColdGuardError.path}
        let parent=open(path,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
        guard parent>=0 else{throw AuxFreshColdGuardError.io(errno)}
        var installer:Int32 = -1
        do {
            try requirePrivate(parent,directory:true);try requirePath(path,fd:parent)
            var controlMetadata=stat(),taskMetadata=stat()
            guard fstat(parent,&controlMetadata)==0,fstat(taskParent,&taskMetadata)==0,
                  controlMetadata.st_dev != taskMetadata.st_dev || controlMetadata.st_ino != taskMetadata.st_ino else{throw AuxFreshColdGuardError.path}
    #if AUX_BROWSER_ONLY_NATIVE_STARTUP
            // a26: before any stage reads the installation, finish or start moving an
            // untouched first launch aside, under the installer and marker locks.
            stage="first-launch-recovery"
            try AuxBrowserFreshRootAdmission.quarantineInterruptedFirstLaunch(policy:policy,data:data.descriptor,cache:cache.descriptor,control:parent,tasks:taskParent)
    #endif
            stage="parent-inventory"
            try requireFreshParentInventory(policy:policy,parentFD:parent)
    #if AUX_BROWSER_ONLY_NATIVE_STARTUP
            let browserLifetime=try AuxOrdinaryBrowserLifetime.capture(peer:peer)
            stage="prior-daemon-wait"
            let preflightOk=waitForPriorDaemonExit(policy:policy,parent:parent,taskParent:taskParent,data:data.descriptor,cache:cache.descriptor,browser:browserLifetime)
            if !preflightOk {
                stage="preflight"
                try AuxNativeTaskLayout.preflightExistingPair(policy:policy,
                    retainedControlParent:parent,retainedTaskParent:taskParent,currentBrowser:browserLifetime)
            }
    #else
            stage="preflight"
            try AuxNativeTaskLayout.preflightExistingPair(policy:policy,
                retainedControlParent:parent,retainedTaskParent:taskParent)
    #endif
            stage="root-admission"
    #if AUX_BROWSER_ONLY_NATIVE_STARTUP
            let browserAdmission=try AuxBrowserFreshRootAdmission.acquire(policy:policy,generation:data.generation,data:data.descriptor,cache:cache.descriptor,ordinaryBrowser:browserLifetime)
    #else
            let browserAdmission=try AuxBrowserFreshRootAdmission.acquire(policy:policy,generation:data.generation,data:data.descriptor,cache:cache.descriptor)
    #endif
            stage="installer-lock"
            installer=openat(parent,installerName,O_RDWR|O_CREAT|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK,0o600)
            guard installer>=0 else{throw AuxFreshColdGuardError.io(errno)}
            try requirePrivate(installer,directory:false);try requireInstaller(parent:parent,fd:installer)
            guard flock(installer,LOCK_EX|LOCK_NB)==0 else{
                if errno==EWOULDBLOCK || errno==EAGAIN{throw AuxFreshColdGuardError.installerBusy}
                throw AuxFreshColdGuardError.io(errno)
            }
            stage="preflight-locked"
            // Repeat prior-helper observation only after the actual installer
            // lock excludes a prior daemon from publishing another launch; only
            // here may what an interrupted prior launch left be cleared.
    #if AUX_BROWSER_ONLY_NATIVE_STARTUP
            try AuxNativeTaskLayout.preflightExistingPair(policy:policy,
                retainedControlParent:parent,retainedTaskParent:taskParent,currentBrowser:browserLifetime,installerLocked:true)
    #else
            try AuxNativeTaskLayout.preflightExistingPair(policy:policy,
                retainedControlParent:parent,retainedTaskParent:taskParent,installerLocked:true)
    #endif
            stage="owner-revalidation"
            // Actual owner retains both descriptors and the live parent object.
            let guardOwner=AuxFreshColdInstallerGuard(policy:policy,peer:peer,parentFD:parent,installerFD:installer,taskParentFD:taskParent,browserRoots:browserRoots,browserAdmission:browserAdmission)
            // Ownership moved before callback-capable revalidation. Destruction
            // alone closes these FDs on failure; no duplicate close/reopen path.
            objectOwnsDescriptors=true
            try guardOwner.revalidate()
            try requireFreshParentInventory(policy:policy,parentFD:parent)
            return guardOwner
        }catch{
            if !objectOwnsDescriptors{if installer>=0{close(installer)};close(parent)}
            throw error
        }
    }
    func revalidate()throws {
        guard getpid()==process else{throw AuxFreshColdGuardError.wrongProcess}
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
        try revalidateOrdinaryStorageBinding()
#else
        try peer.revalidate();try policy.revalidateCurrentIdentity()
        try browserRoots.revalidate(peer:peer)
        try browserAdmission.revalidate()
        let checkedTask=try AuxNativeTaskLayout.openAuthenticatedParent(policy:policy);defer{close(checkedTask)}
        var heldTask=stat(),freshTask=stat()
        guard fstat(taskParentFD,&heldTask)==0,fstat(checkedTask,&freshTask)==0,
              heldTask.st_dev==freshTask.st_dev,heldTask.st_ino==freshTask.st_ino else{throw AuxFreshColdGuardError.path}
        try Self.requirePrivate(parentFD,directory:true)
        try Self.requirePath(policy.contents.canonicalPrivateParent,fd:parentFD)
        try Self.requirePrivate(installerFD,directory:false)
        try Self.requireInstaller(parent:parentFD,fd:installerFD)
#endif
    }
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
    var ordinaryStorageGeneration:UInt64 { browserRoots.retainedGeneration }
    func revalidateOrdinaryStorageBinding()throws {
        guard getpid()==process else{throw AuxFreshColdGuardError.wrongProcess}
        try peer.inspectRetained()
        try policy.revalidateRetainedOrdinaryIdentity()
        try browserAdmission.revalidateOrdinaryStorageBinding(generation:ordinaryStorageGeneration)
        try Self.requirePrivate(parentFD,directory:true)
        try Self.requirePath(policy.contents.canonicalPrivateParent,fd:parentFD)
        try Self.requirePrivate(installerFD,directory:false)
        try Self.requireInstaller(parent:parentFD,fd:installerFD)
        guard let taskPath=policy.contents.canonicalTaskParent else{throw AuxFreshColdGuardError.path}
        try Self.requirePrivate(taskParentFD,directory:true)
        try Self.requirePath(taskPath,fd:taskParentFD)
        try peer.inspectRetained()
    }
#endif
    func duplicateAuthenticatedBrowserRoot(role:UInt32)throws->(generation:UInt64,descriptor:Int32) {
        try revalidate()
        let root=try browserRoots.duplicate(role:role,peer:peer)
        do{try revalidate();return root}catch{close(root.descriptor);throw error}
    }
    func requestNativeHostStop(_ lease:UUID)throws {try peer.requestNativeHostStop(lease)}
    func verifyUiCaptureJournalAdmission()throws {
        try revalidate()
        try browserAdmission.verifyUiCaptureJournalAdmission()
        try revalidate()
    }
    func browserStartupReceipt()throws->Data {
        try revalidate()
        let receipt=try browserAdmission.receipt()
        try revalidate()
        return receipt
    }
    func completeBrowserCleanShutdown()throws {
        try revalidate()
        try browserAdmission.completeCleanShutdown(peer:peer)
        // Transport stays retained through durable completion; it is released
        // by the real Owner only after registry clean acknowledgement.
    }
    func createFreshHome()throws->AuxFreshNativeHome {
        try revalidate()
        let home=try AuxFreshNativeHome.create(inCanonicalPrivateParent:policy.contents.canonicalPrivateParent,retainedParentDescriptor:parentFD)
        let task=try AuxNativeTaskLayout.create(policy:policy,home:home,retainedTaskParent:taskParentFD)
        try task.revalidate();try revalidate()
        return home
    }
    func reopenTaskLayout(journal:NativeFreshBootstrapJournal)throws->AuxNativeTaskLayout {
        try revalidate()
        let task=try AuxNativeTaskLayout.reopen(policy:policy,journal:journal,retainedTaskParent:taskParentFD)
        try revalidate();return task
    }
    func duplicateRetainedParentDescriptor()throws->Int32 {
        try revalidate()
        let fd=fcntl(parentFD,F_DUPFD_CLOEXEC,0)
        guard fd>=0 else{throw AuxFreshColdGuardError.io(errno)};return fd
    }
    private static func requireFreshParentInventory(policy:AuxAuthenticatedFreshBootstrapPolicy,parentFD:Int32)throws {
        var marker=stat();let exists=fstatat(parentFD,AuxFreshNativeHome.reservationName,&marker,AT_SYMLINK_NOFOLLOW)==0
        if !exists && errno != ENOENT{throw AuxFreshColdGuardError.io(errno)}
        var allowed:Set<String>=[".","..",installerName]
        if exists {
            // Pure existing-only FD owner: malformed/partial reservation never
            // authorizes creating a lock in an unknown legacy/owner directory.
            let owner=try AuxResumedFreshNativeHome.reopen(policy:policy,retainedParentDescriptor:parentFD)
            allowed.insert(AuxFreshNativeHome.reservationName)
            allowed.insert(String(owner.canonicalHome.split(separator:"/").last!))
        }
        let copied=openat(parentFD,".",O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
        guard copied>=0 else{throw AuxFreshColdGuardError.io(errno)}
        guard let stream=fdopendir(copied)else{let error=errno;close(copied);throw AuxFreshColdGuardError.io(error)}
        defer{closedir(stream)};errno=0
        while let entry=readdir(stream) {
            let name=withUnsafePointer(to:&entry.pointee.d_name){$0.withMemoryRebound(to:CChar.self,capacity:Int(entry.pointee.d_namlen)+1){String(cString:$0)}}
            // A home that exists names its folder, and nothing reads another name here: an entry someone else left
            // (a tool's output folder, a Full access command's file) is passed over, never a launch refused for it.
            // A first launch still refuses a folder it did not make (legacy or partial data).
            guard allowed.contains(name) || auxIgnorableFinderEntry(name) || exists else {
                AuxStartupRefusalDetail.record("unknown-entry-in-control-parent")
                throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState
            }
            errno=0
        }
        guard errno==0 else{throw AuxFreshColdGuardError.io(errno)}
    }
    private static func requirePath(_ path:String,fd:Int32)throws {
        var held=stat(),entry=stat()
        guard fstat(fd,&held)==0,lstat(path,&entry)==0,held.st_dev==entry.st_dev,held.st_ino==entry.st_ino else{throw AuxFreshColdGuardError.path}
    }
    private static func requireInstaller(parent:Int32,fd:Int32)throws {
        var held=stat(),entry=stat()
        guard fstat(fd,&held)==0,fstatat(parent,installerName,&entry,AT_SYMLINK_NOFOLLOW)==0,
              held.st_dev==entry.st_dev,held.st_ino==entry.st_ino else{throw AuxFreshColdGuardError.path}
    }
    private static func requirePrivate(_ fd:Int32,directory:Bool)throws {
        var value=stat()
        guard fstat(fd,&value)==0,value.st_uid==geteuid(),(value.st_mode&S_IFMT)==(directory ? S_IFDIR:S_IFREG),
              value.st_mode&0o7777==(directory ? 0o700:0o600),directory || (value.st_nlink==1 && value.st_size==0)else{throw AuxFreshColdGuardError.metadata}
        errno=0;let acl=acl_get_fd_np(fd,ACL_TYPE_EXTENDED)
        if acl==nil && errno==ENOENT{return}
        guard let acl else{throw AuxFreshColdGuardError.metadata};defer{acl_free(UnsafeMutableRawPointer(acl))}
                guard auxDenyOnlyACL(acl) else{throw AuxFreshColdGuardError.metadata}
    }
    deinit{if getpid()==process{close(installerFD);close(parentFD);close(taskParentFD)}} // no unlock/unlink/replacement API
}
