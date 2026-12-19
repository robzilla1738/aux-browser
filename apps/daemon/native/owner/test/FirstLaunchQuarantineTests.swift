// Ordinary-lease admission and the interrupted-first-launch quarantine over synthetic
// homes laid out as on a Mac: the real acquire, receipt and quarantine paths, with the
// policy, home, browser-lifetime and secure-row owners stubbed. Prints "case outcome".
import Foundation
import CryptoKit
import Darwin
import Security

enum AuxFreshColdGuardError:Error {case peer(Int32),path,metadata,installerBusy,io(Int32),wrongProcess}
enum AuxFreshColdBootstrapError:Error {case legacyOrUnknownExistingState}
final class AuxLiveNativeParentConnection {}
enum AuxFreshColdInstallerGuard {
    static let installerName=".aux-native-cold-installer.v1"
    static func lockHeld(parent:Int32,name:String)->Bool {false}
}
enum AuxFreshNativeHome {static let reservationName=".aux-first-installation.v1"}
enum AuxFreshBootstrapPolicyContents {static func validAccessGroup(_ group:String)->Bool {group=="TEAMID.dev.aux.test"}}
struct AuxAuthenticatedFreshBootstrapPolicy {
    struct Contents {
        let browserPreparedRecovery=false
        let browserStartupRoots:[String]?
        let canonicalPrivateParent:String
        let canonicalTaskParent:String?
        let accessGroup="TEAMID.dev.aux.test"
    }
    let contents:Contents
    let policySha256:String
    let lineage:[String]
    init(contents:Contents,policySha256:String=String(repeating:"a",count:64),previous:[String]=[]) {
        self.contents=contents;self.policySha256=policySha256;lineage=previous+[policySha256]
    }
    func revalidateCurrentIdentity()throws {}
}
enum AuxResumedFreshNativeHome {
    struct Reopened {let policy:AuxAuthenticatedFreshBootstrapPolicy;func migrateToCurrentPolicy()->[String] {policy.lineage}}
    static func reopen(policy:AuxAuthenticatedFreshBootstrapPolicy,retainedParentDescriptor:Int32)throws->Reopened {Reopened(policy:policy)}
}
struct AuxOrdinaryBrowserLifetime:Equatable {
    static var live:Set<Int32>=[]
    let pid:Int32
    let seconds:UInt64
    let microseconds:UInt64
    func requireCurrent()throws {}
    func hasExited()->Bool {!Self.live.contains(pid)}
}
struct AuxFreshSecureSelector {let service:String;let account:String;let accessGroup:String}
enum AuxFreshSecureObservation {case absent,present,unavailable(OSStatus),invalid}
// The real selectors and query need the daemon's Keychain entitlement; the test decides
// what a read observes.
enum AuxFreshNativeSecureCapture {
    static var observed=AuxFreshSecureObservation.absent
    static func fixedSelectors(scope:String,transactionId:String,accessGroup:String)throws->[AuxFreshSecureSelector] {
        Array(repeating:.init(service:"aux."+scope,account:transactionId,accessGroup:accessGroup),count:5)
    }
    static func readQuery(_ selector:AuxFreshSecureSelector)->[String:Any] {[:]}
    static func classify(status:OSStatus,result:CFTypeRef?)->AuxFreshSecureObservation {observed}
}
func freshBootstrapDigest(_ bytes:Data)->String {SHA256.hash(data:bytes).map{String(format:"%02x",$0)}.joined()}

@main enum FirstLaunchQuarantineTests {
    struct Home {
        let policy:AuxAuthenticatedFreshBootstrapPolicy
        let recovery:String
        var control:String {policy.contents.canonicalPrivateParent}
        var tasks:String {policy.contents.canonicalTaskParent!}
        var data:String {policy.contents.browserStartupRoots![0]}
        var cache:String {policy.contents.browserStartupRoots![1]}
    }
    static let marker=".aux-browser-ordinary-lease.v1"
    static func main()throws {
        let base=CommandLine.arguments[1]
        var homes=0
        func home()throws->Home {
            homes+=1
            let root="\(base)/\(homes)",aux=root+"/Application Support/Aux"
            for path in [root,root+"/Application Support",aux,aux+"/Control",aux+"/Tasks",aux+"/User Data",root+"/Caches",root+"/Caches/Aux"] {
                guard mkdir(path,0o700)==0 else{throw AuxFreshColdGuardError.io(errno)}
            }
            return Home(policy:.init(contents:.init(browserStartupRoots:[aux+"/User Data",root+"/Caches/Aux"],canonicalPrivateParent:aux+"/Control",
                canonicalTaskParent:aux+"/Tasks")),recovery:root+"/Application Support/Aux Recovery")
        }
        func fds(_ paths:[String])->[Int32] {paths.map{open($0,O_RDONLY|O_DIRECTORY|O_CLOEXEC)}}
        func launch(_ home:Home,browser:Int32)throws->AuxBrowserFreshRootAdmission {
            let roots=fds([home.data,home.cache]);defer{roots.forEach{close($0)}}
            return try AuxBrowserFreshRootAdmission.acquire(policy:home.policy,generation:1,data:roots[0],cache:roots[1],
                ordinaryBrowser:.init(pid:browser,seconds:1,microseconds:0))
        }
        func quarantine(_ home:Home)throws {
            let held=fds([home.data,home.cache,home.control,home.tasks]);defer{held.forEach{close($0)}}
            try AuxBrowserFreshRootAdmission.quarantineInterruptedFirstLaunch(policy:home.policy,data:held[0],cache:held[1],control:held[2],tasks:held[3])
        }
        func write(_ path:String,_ bytes:Data)throws {
            unlink(path)
            let fd=open(path,O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC,0o600)
            guard fd>=0 else{throw AuxFreshColdGuardError.io(errno)};defer{close(fd)}
            guard bytes.withUnsafeBytes({Darwin.write(fd,$0.baseAddress,$0.count)})==bytes.count else{throw AuxFreshColdGuardError.io(errno)}
        }
        func json(_ object:[String:Any])throws->Data {try JSONSerialization.data(withJSONObject:object,options:[.sortedKeys,.withoutEscapingSlashes])}
        func hash(_ bytes:Data)->String {freshBootstrapDigest(bytes)}
        func install(_ home:Home,_ transaction:String)throws {
            try write(home.control+"/"+AuxFreshNativeHome.reservationName,json(["format":"aux.first-installation.reservation.v1","transactionId":transaction]))
        }
        // What a first launch leaves when it stops after creating its installation: the
        // installer lock, the reservation, its empty home and its empty task folder.
        func untouched(_ home:Home,browser:Int32,journal:Bool=false)throws->String {
            _=try launch(home,browser:browser)
            let transaction=UUID().uuidString,name="aux-home-"+UUID().uuidString.lowercased()
            try write(home.control+"/"+AuxFreshColdInstallerGuard.installerName,Data())
            let scope=hash(Data((home.control+"/"+name).utf8))
            let reservation=try json(["format":"aux.first-installation.reservation.v1","home":name,"scope":scope,"transactionId":transaction])
            try write(home.control+"/"+AuxFreshNativeHome.reservationName,reservation)
            guard mkdir(home.control+"/"+name,0o700)==0,mkdir(home.tasks+"/aux-task-"+transaction.lowercased(),0o700)==0 else{throw AuxFreshColdGuardError.io(errno)}
            try write(home.tasks+"/.aux-task-installation.v1",json(["format":"aux.native.task-reservation.v1","taskHome":"aux-task-"+transaction.lowercased(),
                "controlScope":scope,"controlTransactionId":transaction,"controlReservationSha256":hash(reservation),"policySha256":home.policy.policySha256]))
            if journal {
                let folder=home.control+"/"+name+"/.aux-native-fresh-initial-journal-v2-"+transaction.lowercased()
                guard mkdir(folder,0o700)==0 else{throw AuxFreshColdGuardError.io(errno)}
                let service="aux."+scope+".installation.v2",group=home.policy.contents.accessGroup
                let targets=Dictionary(uniqueKeysWithValues:nativeFreshBootstrapRoles.map{($0,hash(Data($0.utf8)))})
                let descriptor=["scheme":"p256_v1","sig_pub":Data("s".utf8).base64EncodedString(),"kem_pub":Data("k".utf8).base64EncodedString()]
                let record=NativeFreshBootstrapJournal(format:"aux.install.native-fresh.initial-journal.v2",reservationTransactionId:transaction,
                    reservationSha256:hash(reservation),policySha256:home.policy.policySha256,scope:scope,role:"daemon",accessGroup:group,
                    targetBindings:zip(nativeFreshBootstrapRoles,["meta","sig","kem","dk"]).map{.init(row:$0,target:.init(service:service,account:service+"."+$1,accessGroup:group))},
                    stageSelector:.init(service:"aux."+scope+".install.secure-stage.v1",account:"aux."+scope+".fresh."+transaction.lowercased(),accessGroup:group),
                    initialObservedAbsentRoles:["metadata","signing","kem","wrappedRoot","secureStage"],
                    candidateSha256:hash(try json(["format":"aux.install.fresh.cohort.v1","targets":targets,"public":descriptor])),
                    publicDescriptor:descriptor,targetHashes:targets,stagePayloadSha256:hash(Data("stage".utf8)))
                try write(folder+"/initial-journal.json",record.encoded())
                try write(folder+"/policy-succession.json",Data("{}".utf8))
                try write(folder+"/LOCK",Data())
            }
            return name
        }
        func names(_ path:String)->Set<String> {Set((try? FileManager.default.contentsOfDirectory(atPath:path)) ?? [])}
        func inode(_ path:String)->UInt64 {var value=stat();return lstat(path,&value)==0 ? value.st_ino:0}
        func folders(_ home:Home)->[String] {names(home.recovery).sorted().map{home.recovery+"/"+$0}}
        // Moved, every entry kept by inode, and nothing left for this installation.
        func moved(_ home:Home,_ before:[String:UInt64])->Bool {
            guard names(home.control)==[AuxFreshColdInstallerGuard.installerName],names(home.tasks).isEmpty,
                  names(home.data).isEmpty,names(home.cache).isEmpty else{return false}
            return folders(home).contains{folder in names(folder).contains("complete.json") && before.allSatisfy{inode(folder+"/"+$0.key)==$0.value}}
        }
        func entries(_ home:Home)->[String:UInt64] {
            var found=[String:UInt64]()
            for (side,path) in [("control",home.control),("tasks",home.tasks),("data",home.data),("cache",home.cache)] {
                for name in names(path) where name != AuxFreshColdInstallerGuard.installerName {found[side+"/"+name]=inode(path+"/"+name)}
            }
            return found
        }
        func report(_ name:String,_ body:()throws->String) {
            do {print(name,try body())}catch{print(name,"refused",error)}
        }

        // Ordinary-lease admission (a25 behaviour, unchanged).
        var current=try home()
        _=try launch(current,browser:100);try install(current,"x")
        report("interrupted-first-launch") {_=try launch(current,browser:101).receipt();return "accepted"}
        report("then-reopens") {_=try launch(current,browser:102);return "accepted"}
        current=try home()
        _=try launch(current,browser:200);try install(current,"x")
        AuxOrdinaryBrowserLifetime.live=[200]
        report("interrupted-with-live-browser") {_=try launch(current,browser:201);return "accepted"}
        AuxOrdinaryBrowserLifetime.live=[]
        current=try home()
        try install(current,"x");_=try launch(current,browser:500).receipt();try install(current,"y")
        report("admitted-for-another-installation") {_=try launch(current,browser:501);return "accepted"}

        // Cache cleaners may remove the entire cache, including the lease.
        let existing=try home()
        try install(existing,"x");_=try launch(existing,browser:510).receipt()
        let profile=existing.data+"/Local State",profileContents=Data("profile".utf8)
        try write(profile,profileContents)
        let originalInode=inode(profile)
        report("cleared-cache-reopens") {
            let updated=Home(policy:.init(contents:existing.policy.contents,policySha256:String(repeating:"b",count:64),
                previous:[existing.policy.policySha256]),recovery:existing.recovery)
            for attempt in 0..<2 {
                try FileManager.default.moveItem(atPath:existing.cache,toPath:existing.cache+"-old-\(attempt)")
                guard mkdir(existing.cache,0o700)==0 else{throw AuxFreshColdGuardError.io(errno)}
                if attempt==1 {try write(existing.cache+"/"+marker+".rebuilding",Data())}
                _=try launch(updated,browser:511+Int32(attempt)).receipt()
            }
            let reopened=try launch(updated,browser:513)
            _=try reopened.receipt()
            let sameProfile=try Data(contentsOf:URL(fileURLWithPath:profile))==profileContents
            return inode(profile)==originalInode && sameProfile ? "accepted" : "profile-changed"
        }
        // Cache missing its lease but holding Aux's own benign cache artifacts
        // (sealed-pass.v1, Default/, Profile 1/, GraphiteDawnCache/) still recovers.
        report("cache-with-aux-benign-entries") {
            let h=try home()
            try install(h,"x");_=try launch(h,browser:514).receipt()
            let prof=h.data+"/Local State",profBytes=Data("keep".utf8)
            try write(prof,profBytes);let origIno=inode(prof)
            try FileManager.default.removeItem(atPath:h.cache+"/"+marker)
            try write(h.cache+"/sealed-pass.v1",Data("seal".utf8))
            guard mkdir(h.cache+"/Default",0o700)==0,mkdir(h.cache+"/Profile 1",0o700)==0,mkdir(h.cache+"/GraphiteDawnCache",0o700)==0 else{throw AuxFreshColdGuardError.io(errno)}
            _=try launch(h,browser:515).receipt()
            return try inode(prof)==origIno && Data(contentsOf:URL(fileURLWithPath:prof))==profBytes ? "accepted":"profile-changed"
        }
        report("cache-with-symlink-default") {
            let h=try home()
            try install(h,"x");_=try launch(h,browser:516).receipt()
            try FileManager.default.removeItem(atPath:h.cache+"/"+marker)
            guard symlink(h.data,h.cache+"/Default")==0 else{throw AuxFreshColdGuardError.io(errno)}
            let before=entries(h)
            AuxStartupRefusalDetail.reset()
            do {_=try launch(h,browser:517);return "accepted"}
            catch AuxFreshColdBootstrapError.legacyOrUnknownExistingState {
                let detail=AuxStartupRefusalDetail.consume() ?? ""
                return entries(h)==before && detail=="cache-rebuild-unexpected-entry" ? "refused-unchanged":"wrong-\(detail)"
            }
        }
        // Interrupted dual-marker updates (User Data updated, Caches/Aux stale or empty)
        // recover cleanly across multi-build upgrades while preserving profile data.
        report("interrupted-admit-desync") {
            let h=try home()
            try install(h,"x");_=try launch(h,browser:530).receipt()
            let prof=h.data+"/Local State",profBytes=Data("admit-keep".utf8)
            try write(prof,profBytes);let origIno=inode(prof)
            let updated=Home(policy:.init(contents:h.policy.contents,policySha256:String(repeating:"b",count:64),
                previous:[h.policy.policySha256]),recovery:h.recovery)
            // Start launch 531 (writes prepared to both), snapshot cache lease, then admit (writes admitted to both),
            // then restore stale prepared cache lease to simulate kill between markers[0] and markers[1].
            let staleCacheLease:Data = try {
                let admission=try launch(updated,browser:531)
                let snap=try Data(contentsOf:URL(fileURLWithPath:h.cache+"/"+marker))
                _=try admission.receipt()
                return snap
            }()
            try write(h.cache+"/"+marker,staleCacheLease)
            _=try launch(updated,browser:532).receipt()
            return try inode(prof)==origIno && Data(contentsOf:URL(fileURLWithPath:prof))==profBytes ? "accepted":"profile-changed"
        }
        report("interrupted-reopen-desync-upgrade") {
            let h=try home()
            try install(h,"x");_=try launch(h,browser:533).receipt()
            let prof=h.data+"/Local State",profBytes=Data("reopen-keep".utf8)
            try write(prof,profBytes);let origIno=inode(prof)
            let oldCacheLease=try Data(contentsOf:URL(fileURLWithPath:h.cache+"/"+marker))
            let updated=Home(policy:.init(contents:h.policy.contents,policySha256:String(repeating:"c",count:64),
                previous:[h.policy.policySha256]),recovery:h.recovery)
            // Simulate new build writing prepared to User Data and dying before updating Caches/Aux.
            _=try launch(updated,browser:534)
            try write(h.cache+"/"+marker,oldCacheLease)
            _=try launch(updated,browser:535).receipt()
            return try inode(prof)==origIno && Data(contentsOf:URL(fileURLWithPath:prof))==profBytes ? "accepted":"profile-changed"
        }
        report("interrupted-first-admit-desync") {
            let h=try home()
            let staleCacheLease:Data = try {
                let admission=try launch(h,browser:536)
                let snap=try Data(contentsOf:URL(fileURLWithPath:h.cache+"/"+marker))
                try install(h,"x")
                _=try admission.receipt()
                return snap
            }()
            try write(h.cache+"/"+marker,staleCacheLease)
            _=try launch(h,browser:537).receipt()
            return "accepted"
        }
        report("empty-cache-lease-recovers") {
            let h=try home()
            try install(h,"x");_=try launch(h,browser:538).receipt()
            let prof=h.data+"/Local State",profBytes=Data("empty-cache-keep".utf8)
            try write(prof,profBytes);let origIno=inode(prof)
            try write(h.cache+"/"+marker,Data())
            _=try launch(h,browser:539).receipt()
            return try inode(prof)==origIno && Data(contentsOf:URL(fileURLWithPath:prof))==profBytes ? "accepted":"profile-changed"
        }
        report("desync-with-live-cache-browser-refused") {
            let h=try home()
            try install(h,"x");_=try launch(h,browser:540).receipt()
            let oldCacheLease=try Data(contentsOf:URL(fileURLWithPath:h.cache+"/"+marker))
            _=try launch(h,browser:541)
            try write(h.cache+"/"+marker,oldCacheLease)
            AuxOrdinaryBrowserLifetime.live=[540]
            defer{AuxOrdinaryBrowserLifetime.live=[]}
            AuxStartupRefusalDetail.reset()
            do {_=try launch(h,browser:542);return "accepted"}
            catch AuxFreshColdBootstrapError.legacyOrUnknownExistingState {
                return (AuxStartupRefusalDetail.consume() ?? "")=="lease-mismatch-prior-browser-alive" ? "refused-detail":"wrong"
            }
        }
        report("desync-with-foreign-cache-install-refused") {
            let h=try home()
            try install(h,"x");_=try launch(h,browser:543).receipt()
            let foreignCacheLease=try Data(contentsOf:URL(fileURLWithPath:h.cache+"/"+marker))
            try install(h,"y")
            let h2=Home(policy:h.policy,recovery:h.recovery)
            try FileManager.default.removeItem(atPath:h2.data+"/"+marker)
            try FileManager.default.removeItem(atPath:h2.cache+"/"+marker)
            _=try launch(h2,browser:544).receipt()
            try write(h2.cache+"/"+marker,foreignCacheLease)
            AuxStartupRefusalDetail.reset()
            do {_=try launch(h2,browser:545);return "accepted"}
            catch AuxFreshColdBootstrapError.legacyOrUnknownExistingState {
                return (AuxStartupRefusalDetail.consume() ?? "")=="lease-mismatch-installation" ? "refused-detail":"wrong"
            }
        }
        report("prior-browser-probe") {
            let h=try home()
            try install(h,"x");_=try launch(h,browser:546).receipt()
            let roots=fds([h.data,h.cache]);defer{roots.forEach{close($0)}}
            AuxOrdinaryBrowserLifetime.live=[546]
            defer{AuxOrdinaryBrowserLifetime.live=[]}
            let liveForOther=AuxBrowserFreshRootAdmission.priorBrowserStillRunning(data:roots[0],cache:roots[1],currentBrowser:.init(pid:547,seconds:1,microseconds:0))
            let sameParent=AuxBrowserFreshRootAdmission.priorBrowserStillRunning(data:roots[0],cache:roots[1],currentBrowser:.init(pid:546,seconds:1,microseconds:0))
            AuxOrdinaryBrowserLifetime.live=[]
            let afterExit=AuxBrowserFreshRootAdmission.priorBrowserStillRunning(data:roots[0],cache:roots[1],currentBrowser:.init(pid:547,seconds:1,microseconds:0))
            return liveForOther && !sameParent && !afterExit ? "ok":"wrong"
        }
        for (caseName,changedPath) in [("cache-with-unknown-content","cache"),("cache-for-another-installation","control"),("cache-with-live-browser","browser"),("cache-without-profile-lease","data")] {
            report(caseName) {
                let existing=try home()
                try install(existing,"x");_=try launch(existing,browser:520).receipt()
                let cacheLease=existing.cache+"/"+marker
                if changedPath=="data" {
                    try FileManager.default.removeItem(atPath:existing.data+"/"+marker)
                }else{
                    try FileManager.default.removeItem(atPath:cacheLease)
                    if changedPath=="cache" {try write(existing.cache+"/unknown",Data())}
                    if changedPath=="control" {try install(existing,"y")}
                    if changedPath=="browser" {AuxOrdinaryBrowserLifetime.live=[520]}
                }
                defer{AuxOrdinaryBrowserLifetime.live=[]}
                let before=entries(existing)
                do {_=try launch(existing,browser:521);return "accepted"}
                catch AuxFreshColdGuardError.path where changedPath=="data" {}
                catch AuxFreshColdBootstrapError.legacyOrUnknownExistingState {}
                return entries(existing)==before ? "refused-unchanged" : "refused-changed"
            }
        }

        // An untouched first launch moves aside and this launch starts fresh.
        for (name,journal) in [("untouched-reservation",false),("untouched-journal",true)] {
            let home=try home();_=try untouched(home,browser:300,journal:journal)
            let before=entries(home)
            report(name) {
                try quarantine(home)
                guard moved(home,before) else{return "not-moved"}
                // This launch goes on as a first launch: it creates its installation, then admits.
                let admission=try launch(home,browser:301);try install(home,UUID().uuidString)
                _=try admission.receipt()
                return "moved-then-started"
            }
        }

        // Each excluded state is left exactly as it was.
        func left(_ name:String,prepare:(Home)throws->Void,undo:()->Void={}) {
            report(name) {
                let home=try home();try prepare(home)
                let before=entries(home)
                defer{undo()}
                try quarantine(home)
                return entries(home)==before && names(home.recovery).isEmpty ? "left":"changed"
            }
        }
        left("live-browser",prepare:{_=try untouched($0,browser:400);AuxOrdinaryBrowserLifetime.live=[400]},undo:{AuxOrdinaryBrowserLifetime.live=[]})
        left("secure-row-present",prepare:{_=try untouched($0,browser:401);AuxFreshNativeSecureCapture.observed = .present},undo:{AuxFreshNativeSecureCapture.observed = .absent})
        left("secure-row-unreadable",prepare:{_=try untouched($0,browser:402);AuxFreshNativeSecureCapture.observed = .unavailable(-25308)},undo:{AuxFreshNativeSecureCapture.observed = .absent})
        left("data-in-root",prepare:{_=try untouched($0,browser:403);try write($0.data+"/Local State",Data("{}".utf8))})
        left("admitted-lease",prepare:{try install($0,"x");_=try launch($0,browser:404).receipt()
            try write($0.control+"/"+AuxFreshColdInstallerGuard.installerName,Data())})
        left("lease-for-an-installation",prepare:{try install($0,"x");_=try launch($0,browser:405)
            try write($0.control+"/"+AuxFreshColdInstallerGuard.installerName,Data())})
        left("targets-in-home",prepare:{let name=try untouched($0,browser:406,journal:true)
            guard mkdir($0.control+"/"+name+"/.aux-native-fresh-targets-v2-x",0o700)==0 else{throw AuxFreshColdGuardError.io(errno)}})
        left("file-in-task-folder",prepare:{_=try untouched($0,browser:407)
            let task=names($0.tasks).first{$0.hasPrefix("aux-task-")}!;try write($0.tasks+"/"+task+"/memory",Data("m".utf8))})
        left("unknown-in-control",prepare:{_=try untouched($0,browser:408);try write($0.control+"/unknown",Data("u".utf8))})
        left("task-reservation-for-another",prepare:{_=try untouched($0,browser:409)
            let path=$0.tasks+"/.aux-task-installation.v1"
            var task=try JSONSerialization.jsonObject(with:Data(contentsOf:URL(fileURLWithPath:path))) as! [String:Any]
            task["controlTransactionId"]=UUID().uuidString;try write(path,json(task))})
        left("one-lease",prepare:{_=try untouched($0,browser:410);try FileManager.default.moveItem(atPath:$0.cache+"/"+marker,toPath:$0.cache+"/../moved-lease")})
        var busy:Int32 = -1
        left("lease-locked-by-a-live-daemon",prepare:{_=try untouched($0,browser:411)
            busy=open($0.data+"/"+marker,O_RDONLY|O_CLOEXEC);guard flock(busy,LOCK_EX|LOCK_NB)==0 else{throw AuxFreshColdGuardError.installerBusy}},undo:{close(busy)})

        // Interrupted after the record (k=0), after each of the six moves (k=1...6), and
        // after the last move before the record was marked complete (k=6): a later launch
        // finishes the same quarantine, and nothing is lost or moved twice.
        let order=["tasks","tasks","control","control","data","cache"]
        for k in 0...6 {
            report("interrupted-after-\(k)-moves") {
                let home=try home();_=try untouched(home,browser:500+Int32(k))
                let before=entries(home)
                try quarantine(home)
                let folder=folders(home).last!
                let record=try JSONSerialization.jsonObject(with:Data(contentsOf:URL(fileURLWithPath:folder+"/complete.json"))) as! [String:Any]
                let listed=(record["entries"] as! [[String:String]]).map{($0["parent"]!,$0["name"]!)}
                guard listed.map(\.0)==order,rename(folder+"/complete.json",folder+"/record.json")==0 else{return "bad-record"}
                let paths=["control":home.control,"tasks":home.tasks,"data":home.data,"cache":home.cache]
                for (side,name) in listed[k...].reversed() {
                    guard rename(folder+"/"+side+"/"+name,paths[side]!+"/"+name)==0 else{throw AuxFreshColdGuardError.io(errno)}
                }
                try quarantine(home)
                return folders(home).count==1 && moved(home,before) ? "finished":"not-finished"
            }
        }
        report("interrupted-before-record") {
            let home=try home();_=try untouched(home,browser:520)
            let before=entries(home)
            guard mkdir(home.recovery,0o700)==0,mkdir(home.recovery+"/0-unpublished",0o700)==0 else{throw AuxFreshColdGuardError.io(errno)}
            try write(home.recovery+"/0-unpublished/record.partial",Data("{".utf8))
            try quarantine(home)
            return folders(home).count==2 && moved(home,before) && names(home.recovery+"/0-unpublished")==["record.partial"] ? "started-again":"wrong"
        }
        report("record-and-entry-disagree") {
            let home=try home();_=try untouched(home,browser:521)
            try quarantine(home)
            let folder=folders(home).last!
            guard rename(folder+"/complete.json",folder+"/record.json")==0 else{throw AuxFreshColdGuardError.io(errno)}
            try write(home.data+"/"+marker,Data("{}".utf8))
            let before=entries(home)
            do{try quarantine(home)}catch{return entries(home)==before && names(folder).contains("record.json") ? "refused-unchanged":"changed"}
            return "accepted"
        }
        report("finder-file-in-recovery") {
            let home=try home();_=try untouched(home,browser:522)
            try quarantine(home);try write(home.recovery+"/.DS_Store",Data("d".utf8))
            _=try untouched(home,browser:523)
            let before=entries(home)
            try quarantine(home)
            return folders(home).count==3 && moved(home,before) ? "moved":"not-moved"
        }
    }
}
