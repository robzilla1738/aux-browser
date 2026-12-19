// Startup settlement of helper lifetime records, and the native host journal's terminal
// steps: the real AuxNativeTaskLayout preflight and AuxNativeHostJournal over a synthetic task
// home, with real child processes standing in for daemons, browsers and helpers. The policy,
// home and runtime owners are stubbed. Prints "case outcome".
import Foundation
import CryptoKit
import Darwin

enum AuxFreshColdGuardError:Error {case peer(Int32),path,metadata,installerBusy,io(Int32),wrongProcess}
enum AuxFreshColdBootstrapError:Error {case legacyOrUnknownExistingState}
enum NativeFreshBootstrapError:Error {case binding}
struct AuxAuthenticatedFreshBootstrapPolicy {
    struct Contents {let canonicalPrivateParent:String;let canonicalTaskParent:String?}
    let contents:Contents
    let policySha256=String(repeating:"a",count:64)
    func revalidateCurrentIdentity()throws {}
}
final class AuxFreshNativeHome {
    static let reservationName=".aux-first-installation.v1"
    let scope=String(repeating:"b",count:64),transactionId=UUID().uuidString,reservation=String(repeating:"c",count:64)
    func validateRetainedIdentity()throws {}
    func currentReservationSha256()throws->String {reservation}
}
enum AuxResumedFreshNativeHome {
    static func reopen(policy:AuxAuthenticatedFreshBootstrapPolicy,retainedParentDescriptor:Int32)throws->AuxFreshNativeHome {throw AuxFreshColdGuardError.path}
}
struct NativeFreshBootstrapJournal {
    let policySha256:String,scope:String,reservationTransactionId:String,reservationSha256:String
    func validate()throws {}
}
struct AuxOrdinaryBrowserLifetime:Equatable {let pid:Int32;let seconds:UInt64;let microseconds:UInt64}
struct AuxMemoryAccountIdentity {
    let accountId:Int64=7,incarnation=UUID(),profileId=UUID()
    let profilePathSha256=Data(repeating:1,count:32),recordSha256=Data(repeating:2,count:32)
}
struct NativeFreshRuntimeCapturedContext {
    struct Owner {let journal:NativeFreshBootstrapJournal}
    let owner:Owner
}

// The test's process namespace includes the harness and every child it spawns.
// A helper of an unrelated running installation must not change these outcomes.
// Only PID enumeration is stubbed. The real census still reads each process and
// decides whether it exited, is suspended or matches an installation's helper.
private var fixturePIDs:Set<pid_t>=[getpid()]
func proc_listallpids(_ destination:UnsafeMutableRawPointer?,_ byteCount:Int32)->Int32 {
    let ids=Array(fixturePIDs)
    guard let destination else{return Int32(ids.count)}
    let count=min(ids.count,Int(byteCount)/MemoryLayout<pid_t>.stride)
    ids.withUnsafeBytes {destination.copyMemory(from:$0.baseAddress!,byteCount:count*MemoryLayout<pid_t>.stride)}
    return Int32(count)
}

// The native observers, with the daemon's semantics, over processes this test names.
func birth(_ pid:Int32)->(UInt64,UInt64)? {
    var info=proc_bsdinfo()
    guard proc_pidinfo(pid,PROC_PIDTBSDINFO,0,&info,Int32(MemoryLayout<proc_bsdinfo>.size))==Int32(MemoryLayout<proc_bsdinfo>.size) else{return nil}
    return (info.pbi_start_tvsec,info.pbi_start_tvusec)
}
// Set by a case that needs a recorded process to act the moment it is first observed.
var onObserve:(pid:Int32,act:()->Void)?
@_cdecl("AuxOrdinaryPriorBrowserHasExited")
func priorProcessExited(_ pid:Int32,_ seconds:UInt64,_ microseconds:UInt64)->Int32 {
    if let hook=onObserve,hook.pid==pid {onObserve=nil;hook.act()}
    guard let (s,u)=birth(pid) else{return 1}
    return s != seconds || u != microseconds ? 1:0
}
var journalDaemon:Int32=0,journalBrowser:Int32=0
func copy(_ pid:Int32,_ p:UnsafeMutablePointer<Int32>,_ s:UnsafeMutablePointer<UInt64>,_ u:UnsafeMutablePointer<UInt64>)->Int32 {
    guard let (seconds,micros)=birth(pid) else{return -1}
    p.pointee=pid;s.pointee=seconds;u.pointee=micros;return 0
}
@_cdecl("AuxMemoryCopyCurrentLifetime")
func currentLifetime(_ p:UnsafeMutablePointer<Int32>,_ s:UnsafeMutablePointer<UInt64>,_ u:UnsafeMutablePointer<UInt64>)->Int32 {copy(journalDaemon,p,s,u)}
@_cdecl("AuxCopyOrdinaryBrowserParentLifetime")
func browserLifetime(_ p:UnsafeMutablePointer<Int32>,_ s:UnsafeMutablePointer<UInt64>,_ u:UnsafeMutablePointer<UInt64>)->Int32 {copy(journalBrowser,p,s,u)}
@_cdecl("AuxNativeHostCopyStoppedBrowserChildLifetime")
func stoppedChild(_ pid:Int32,_ s:UnsafeMutablePointer<UInt64>,_ u:UnsafeMutablePointer<UInt64>)->Int32 {
    var info=proc_bsdinfo()
    guard proc_pidinfo(pid,PROC_PIDTBSDINFO,0,&info,Int32(MemoryLayout<proc_bsdinfo>.size))==Int32(MemoryLayout<proc_bsdinfo>.size),
          info.pbi_ppid==UInt32(getpid()) else{return -1}
    s.pointee=info.pbi_start_tvsec;u.pointee=info.pbi_start_tvusec;return 0
}

// The per-question walk the census replaced, kept as the reference its answers must match.
func referenceNoLiveProcess(named name:String,where eligible:(proc_bsdinfo)->Bool={_ in true},image matches:(String)->Bool)->Bool {
    let estimate=proc_listallpids(nil,0)
    guard estimate>0 else{return false}
    var pids=[pid_t](repeating:0,count:Int(estimate)+256)
    let count=proc_listallpids(&pids,Int32(pids.count*MemoryLayout<pid_t>.size))
    guard count>0,Int(count)<pids.count else{return false}
    var path=[CChar](repeating:0,count:4096)
    for pid in pids.prefix(Int(count)) where pid>0 {
        var info=proc_bsdinfo()
        let size=proc_pidinfo(pid,PROC_PIDTBSDINFO,0,&info,Int32(MemoryLayout<proc_bsdinfo>.size))
        if size<=0 {continue}
        guard size==Int32(MemoryLayout<proc_bsdinfo>.size) else{return false}
        if info.pbi_uid != geteuid() || info.pbi_status == UInt32(SZOMB) {continue}
        guard eligible(info) else{continue}
        if proc_pidpath(pid,&path,UInt32(path.count))>0 {
            if matches(String(cString:path)) {return false}
            continue
        }
        let comm=withUnsafeBytes(of:info.pbi_comm){String(cString:$0.bindMemory(to:CChar.self).baseAddress!)}
        if comm==name || (comm.utf8.count>=15 && name.hasPrefix(comm)) {return false}
    }
    return true
}

final class Child {
    let pid:Int32
    let seconds:UInt64,micros:UInt64
    private(set) var reaped=false
    init(_ path:String,_ arguments:[String],suspended:Bool=false) {
        var attributes:posix_spawnattr_t?=nil;posix_spawnattr_init(&attributes)
        if suspended {posix_spawnattr_setflags(&attributes,Int16(POSIX_SPAWN_START_SUSPENDED))}
        var argv=([path]+arguments).map{strdup($0)}+[nil];var pid:Int32=0
        precondition(posix_spawn(&pid,path,nil,&attributes,&argv,environ)==0)
        argv.forEach{free($0)};posix_spawnattr_destroy(&attributes)
        fixturePIDs.insert(pid)
        self.pid=pid;(seconds,micros)=birth(pid)!
    }
    var lifetime:[String:String] {["pid":String(pid),"seconds":String(seconds),"microseconds":String(micros)]}
    @discardableResult func end()->Int32 {
        if reaped{return 0}
        kill(pid,SIGKILL);var status:Int32=0;while waitpid(pid,&status,0)<0 && errno==EINTR {}
        reaped=true;return status
    }
}
func sleeper()->Child {Child("/bin/sleep",["600"])}
func real(_ path:String)->String {
    guard let resolved=realpath(path,nil) else{return path};defer{free(resolved)};return String(cString:resolved)
}

// A browser that, once told, spawns its host suspended, reports the PID and exits.
func spawnerMain() {
    var go:UInt8=0
    guard read(0,&go,1)==1 else{exit(1)}
    let hidden=Child("/usr/bin/sandbox-exec",["-p","(version 1)(allow default)","/usr/bin/true"],suspended:true)
    print(hidden.pid);exit(0)
}
final class Spawner {
    let pid:Int32,lifetime:[String:String]
    private let go:Int32,answer:Int32
    init() {
        var input:[Int32]=[0,0],output:[Int32]=[0,0];precondition(pipe(&input)==0 && pipe(&output)==0)
        var actions:posix_spawn_file_actions_t?=nil;posix_spawn_file_actions_init(&actions)
        posix_spawn_file_actions_adddup2(&actions,input[0],0);posix_spawn_file_actions_adddup2(&actions,output[1],1)
        posix_spawn_file_actions_addclose(&actions,input[1]);posix_spawn_file_actions_addclose(&actions,output[0])
        let path=CommandLine.arguments[0]
        var argv=[strdup(path),strdup("--spawner"),nil];var pid:Int32=0
        precondition(posix_spawn(&pid,path,&actions,nil,&argv,environ)==0)
        argv.forEach{free($0)};posix_spawn_file_actions_destroy(&actions)
        close(input[0]);close(output[1]);go=input[1];answer=output[0]
        fixturePIDs.insert(pid)
        self.pid=pid;let (seconds,micros)=birth(pid)!
        lifetime=["pid":String(pid),"seconds":String(seconds),"microseconds":String(micros)]
    }
    // Spawns the hidden host, waits for this browser to exit, and returns the host's PID.
    func spawnAndExit()->Int32 {
        var byte:UInt8=1;precondition(write(go,&byte,1)==1)
        var bytes=[UInt8](repeating:0,count:32),count=0
        // To the end of the line: the host shares this pipe, so it never reaches end of file.
        while count==0 || bytes[count-1] != 10 {let n=read(answer,&bytes[count],bytes.count-count);precondition(n>0);count+=n}
        var status:Int32=0;while waitpid(pid,&status,0)<0 && errno==EINTR {}
        close(go);close(answer)
        let hidden=Int32(String(decoding:bytes[..<count],as:UTF8.self).trimmingCharacters(in:.whitespacesAndNewlines))!
        fixturePIDs.insert(hidden) // Now orphaned, but still part of this test.
        return hidden
    }
}

@main enum HelperLifetimeRecordsTests {
    static func main()throws {
        if CommandLine.arguments[1]=="--spawner" {spawnerMain()}
        let work=CommandLine.arguments[1]
        let control=work+"/control",tasks=work+"/tasks"
        for folder in [control,tasks] {precondition(mkdir(folder,0o700)==0)}
        let policy=AuxAuthenticatedFreshBootstrapPolicy(contents:.init(canonicalPrivateParent:control,canonicalTaskParent:tasks))
        let home=AuxFreshNativeHome()
        let parent=open(tasks,O_RDONLY|O_DIRECTORY|O_CLOEXEC);precondition(parent>=0)
        let layout=try AuxNativeTaskLayout.create(policy:policy,home:home,retainedTaskParent:parent)
        let taskHome=try layout.duplicateTaskHome()
        let binding:[String:String]=["controlScope":home.scope,"controlTransactionId":home.transactionId,
                                     "controlReservationSha256":home.reservation,"policySha256":policy.policySha256]
        let me=AuxOrdinaryBrowserLifetime(pid:getpid(),seconds:birth(getpid())!.0,microseconds:birth(getpid())!.1)
        let meLifetime=["pid":String(me.pid),"seconds":String(me.seconds),"microseconds":String(me.microseconds)]
        let hostFolder=".aux-native-host-lifetimes.v1",memoryFolder=".aux-memory-helper-lifetimes.v1"
        for folder in [hostFolder,memoryFolder] {precondition(mkdirat(taskHome,folder,0o700)==0)}

        func record(_ folder:String,phase:String,daemon:[String:String],browser:[String:String],helper:[String:String]?=nil,extra:[String:String]=[:],hostImage:String?=nil)->String {
            let lease=UUID().uuidString.lowercased(),hash=String(repeating:"d",count:64)
            var fields:[String:Any]=["leaseId":lease,"transportGeneration":"1","accountId":"7",
                "accountIncarnation":UUID().uuidString,"profileId":UUID().uuidString,"profilePathSha256":hash,"recordSha256":hash,
                "daemon":daemon,"browser":browser,"phase":phase]
            for (key,value) in binding.merging(extra,uniquingKeysWith:{$1}) {fields[key]=value}
            fields["format"]=folder==hostFolder ? "aux.native-host-lifetime.v1":"aux.memory.helper-lifetime.v1"
            if folder==hostFolder {
                for key in ["extensionOriginSha256","nativeHostNameSha256"] {fields[key]=hash}
                fields["hostImageSha256"]=hostImage ?? hash
                fields["intentId"]=UUID().uuidString.lowercased()
            }
            if let helper{fields["helper"]=helper}
            let bytes=try! JSONSerialization.data(withJSONObject:fields,options:[.sortedKeys])
            let directory=openat(taskHome,folder,O_RDONLY|O_DIRECTORY);defer{close(directory)}
            let fd=openat(directory,lease+".json",O_WRONLY|O_CREAT|O_EXCL,0o600);defer{close(fd)}
            precondition(fd>=0 && bytes.withUnsafeBytes{write(fd,$0.baseAddress,$0.count)}==bytes.count)
            return lease
        }
        func present(_ folder:String,_ lease:String)->Bool {
            var st=stat();return fstatat(taskHome,folder+"/"+lease+".json",&st,AT_SYMLINK_NOFOLLOW)==0
        }
        func preflight(locked:Bool,browser:AuxOrdinaryBrowserLifetime?=nil)->String {
            do{try layout.requireNoUnresolvedMemoryHelperLifetimes(currentBrowser:browser,installerLocked:locked);return "accepted"}
            catch AuxFreshColdBootstrapError.legacyOrUnknownExistingState{return "refused"}
            catch{return "error \(error)"}
        }
        func report(_ name:String,_ outcome:String) {print(name,outcome)}

        // (a) A record whose daemon, browser and helper have all exited is kept by the unlocked
        // pass and retired by the locked one; the next pass doesn't see it.
        let (daemon,browser,helper)=(sleeper(),sleeper(),sleeper())
        let settledHost=record(hostFolder,phase:"spawned",daemon:daemon.lifetime,browser:browser.lifetime,helper:helper.lifetime)
        let settledMemory=record(memoryFolder,phase:"spawned",daemon:daemon.lifetime,browser:browser.lifetime,helper:helper.lifetime)
        let reaped=record(hostFolder,phase:"reaped",daemon:daemon.lifetime,browser:browser.lifetime,helper:helper.lifetime,extra:["waitStatus":"15"])
        report("live-helper-unlocked",preflight(locked:false)+(present(hostFolder,settledHost) ? " kept":" gone"))
        report("live-helper-locked",preflight(locked:true)+(present(hostFolder,settledHost) && present(memoryFolder,settledMemory) ? " kept":" gone"))
        helper.end()
        report("helper-alone-live-daemon",preflight(locked:true)+(present(hostFolder,settledHost) ? " kept":" gone"))
        daemon.end();browser.end()
        report("settled-unlocked",preflight(locked:false)+(present(hostFolder,settledHost) && present(memoryFolder,settledMemory) && present(hostFolder,reaped) ? " kept":" gone"))
        report("settled-locked",preflight(locked:true)+(present(hostFolder,settledHost) || present(memoryFolder,settledMemory) || present(hostFolder,reaped) ? " kept":" retired"))
        report("settled-next-pass",preflight(locked:true))

        // (b) The current browser settles its own record but keeps it: a launch of that
        // browser may still be in flight under it.
        let replaced=sleeper();replaced.end()
        let ownBrowser=record(hostFolder,phase:"not-spawned",daemon:replaced.lifetime,browser:meLifetime,extra:["spawnError":"1"])
        report("current-browser-record",preflight(locked:true,browser:me)+(present(hostFolder,ownBrowser) ? " kept":" retired"))
        report("current-browser-unexempted",preflight(locked:true))

        // (b, c) A prepared host record settles only on a census with no suspended
        // sandbox-exec its browser could have started; the census answers as the walk did.
        let hidden=Child("/usr/bin/sandbox-exec",["-p","(version 1)(allow default)","/usr/bin/true"],suspended:true)
        let prepared=record(hostFolder,phase:"prepared",daemon:replaced.lifetime,browser:meLifetime)
        let isSandbox:(String)->Bool={$0=="/usr/bin/sandbox-exec"}
        let ownChild:(proc_bsdinfo)->Bool={$0.pbi_ppid==UInt32(getpid()) && $0.pbi_start_tvsec>=me.seconds}
        func agree()->String {
            let census=AuxProcessCensus.take(),own=real(CommandLine.arguments[0])
            let isOwn:(String)->Bool={real($0)==own}
            let pairs=[
                (census.noLiveProcess(named:"sandbox-exec",where:{$0.parent==UInt32(getpid()) && $0.startSeconds>=me.seconds},image:isSandbox),
                 referenceNoLiveProcess(named:"sandbox-exec",where:ownChild,image:isSandbox)),
                (census.noLiveProcess(named:"sandbox-exec",image:isSandbox),referenceNoLiveProcess(named:"sandbox-exec",image:isSandbox)),
                (census.noLiveProcess(named:"no-such-image"){$0=="/no/such/image"},referenceNoLiveProcess(named:"no-such-image"){$0=="/no/such/image"}),
                (census.noLiveProcess(named:"own",image:isOwn),referenceNoLiveProcess(named:"own",image:isOwn)),
            ]
            return pairs.allSatisfy{$0.0==$0.1} ? pairs.map{$0.0 ? "none":"found"}.joined(separator:","):"DISAGREE \(pairs)"
        }
        report("census-with-hidden-spawn",agree())
        report("prepared-hidden-spawn",preflight(locked:true,browser:me)+(present(hostFolder,prepared) ? " kept":" retired"))
        hidden.end()
        report("census-without-hidden-spawn",agree())
        report("prepared-no-hidden-spawn",preflight(locked:true,browser:me)+(present(hostFolder,prepared) ? " kept":" retired"))

        // A host under its own App Sandbox is spawned suspended as its own image: a stopped
        // process whose executable hashes to the recorded image leaves the record unproven.
        let image=SHA256.hash(data:FileManager.default.contents(atPath:"/bin/sleep")!).map{String(format:"%02x",$0)}.joined()
        let stoppedHost=Child("/bin/sleep",["600"],suspended:true),runningHost=sleeper()
        report("stopped-other-image",preflight(locked:true,browser:me))
        let selfSandboxed=record(hostFolder,phase:"prepared",daemon:replaced.lifetime,browser:meLifetime,hostImage:image)
        report("stopped-recorded-image",preflight(locked:true,browser:me)+(present(hostFolder,selfSandboxed) ? " kept":" retired"))
        stoppedHost.end()
        let stoppedJob=sleeper();usleep(200_000);kill(stoppedJob.pid,SIGSTOP)  // a job stopped after it ran, as by Ctrl-Z
        report("ran-then-stopped-recorded-image",preflight(locked:true,browser:me)+(present(hostFolder,selfSandboxed) ? " kept":" retired"))
        stoppedJob.end()
        report("running-recorded-image",preflight(locked:true,browser:me)+(present(hostFolder,selfSandboxed) ? " kept":" retired"))
        runningHost.end()
        for lease in [ownBrowser,prepared,selfSandboxed] {precondition(unlinkat(taskHome,hostFolder+"/"+lease+".json",0)==0)}

        // (d) The journal's terminal steps: a child whose publication never happened retires
        // its prepared record on the reaper's exact wait; the published path still retires.
        let journalDaemonProcess=sleeper();journalDaemon=journalDaemonProcess.pid;journalBrowser=getpid()
        let context=NativeFreshRuntimeCapturedContext(owner:.init(journal:.init(policySha256:policy.policySha256,scope:home.scope,
            reservationTransactionId:home.transactionId,reservationSha256:home.reservation)))
        func journal()throws->AuxNativeHostJournal {
            try AuxNativeHostJournal(identity:AuxMemoryAccountIdentity(),taskRoot:taskHome,generation:1,context:context,
                extensionOrigin:"chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/",hostName:"com.example.host",
                imageSha256:String(repeating:"e",count:64),intentId:UUID().uuidString.lowercased())
        }
        func attempt(_ body:()throws->Void)->String {
            do{try body();return "ok"}catch{return "\(error)"}
        }
        let unpublished=try journal();try unpublished.prepare()
        let unpublishedChild=Child("/usr/bin/true",[],suspended:true);let unpublishedStatus=unpublishedChild.end()
        let unpublishedOutcome=attempt{try unpublished.terminal(pid:unpublishedChild.pid,waitStatus:unpublishedStatus,spawnError:0)}
        report("unpublished-terminal",unpublishedOutcome+(present(hostFolder,unpublished.leaseId) ? " kept":" retired")+" release=\((try? unpublished.canRelease()) ?? false)")
        let published=try journal();try published.prepare()
        let publishedChild=Child("/usr/bin/true",[],suspended:true);try published.publishSuspended(publishedChild.pid)
        let publishedStatus=publishedChild.end()
        report("published-wrong-pid",attempt{try published.terminal(pid:unpublishedChild.pid,waitStatus:publishedStatus,spawnError:0)})
        let publishedOutcome=attempt{try published.terminal(pid:publishedChild.pid,waitStatus:publishedStatus,spawnError:0)}
        report("published-terminal",publishedOutcome+(present(hostFolder,published.leaseId) ? " kept":" retired"))
        let refused=try journal();try refused.prepare()
        let refusedOutcome=attempt{try refused.terminal(pid:0,waitStatus:0,spawnError:ECANCELED)}
        report("not-spawned-terminal",refusedOutcome+(present(hostFolder,refused.leaseId) ? " kept":" retired"))
        journalDaemonProcess.end()
        report("journal-leftovers",preflight(locked:true))

        // A browser that spawns a hidden host and exits just as it is observed: retirement
        // must see that host, so the census comes after the exits.
        let spawner=Spawner(),exitedDaemon=sleeper();exitedDaemon.end()
        let raced=record(hostFolder,phase:"prepared",daemon:exitedDaemon.lifetime,browser:spawner.lifetime)
        var hiddenHost:Int32=0
        onObserve=(spawner.pid,{hiddenHost=spawner.spawnAndExit()})
        report("spawned-while-observed",preflight(locked:true)+(present(hostFolder,raced) ? " kept":" retired"))
        kill(hiddenHost,SIGKILL);usleep(100_000)
        report("spawned-while-observed-gone",preflight(locked:true)+(present(hostFolder,raced) ? " kept":" retired"))

        // Another Aux installation sharing this home: its live memory helper doesn't refuse
        // this one, but its record is kept until that helper is gone. Run from inside an
        // installation's bundle (the runner does), with an other installation beside it.
        let other=CommandLine.arguments[2]+"/Contents/MacOS/aux-memory"
        try FileManager.default.createDirectory(atPath:(other as NSString).deletingLastPathComponent,withIntermediateDirectories:true)
        try FileManager.default.copyItem(atPath:"/bin/sleep",toPath:other)
        let otherHelper=Child(other,["600"]),otherBrowser=sleeper();otherBrowser.end()
        let otherRecord=record(memoryFolder,phase:"prepared",daemon:exitedDaemon.lifetime,browser:otherBrowser.lifetime)
        report("other-installation-helper",preflight(locked:true)+(present(memoryFolder,otherRecord) ? " kept":" retired"))
        otherHelper.end()
        report("other-installation-helper-gone",preflight(locked:true)+(present(memoryFolder,otherRecord) ? " kept":" retired"))
    }
}
