// a25: a first launch stopped after it created the installation but before admission starts again.
// a26: an untouched first launch (installation created, no secure row yet) moves aside intact.
// Standard profile isolation: paired, authenticated-owner clean shutdown permits reopen.
// Interrupted ADMITTED/partial/mixed records remain unknown; never reset user data.
import Foundation
import CryptoKit
import Darwin
import Security
final class AuxBrowserFreshRootAdmission {
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
    private static let marker=".aux-browser-ordinary-lease.v1"
#else
    private static let marker=".aux-browser-startup-lease.v2"
#endif
    static func priorDaemonHoldsLease(data:Int32,cache:Int32)->Bool {
        AuxFreshColdInstallerGuard.lockHeld(parent:data,name:marker) || AuxFreshColdInstallerGuard.lockHeld(parent:cache,name:marker)
    }
    private let ordinaryBrowser:AuxOrdinaryBrowserLifetime?
    private var ordinaryInstallationSha=""
    private let process=getpid()
    private let policy:AuxAuthenticatedFreshBootstrapPolicy
    private let generation:UInt64
    private let paths:[String]
    private let roots:[Int32]
    private let markers:[Int32]
    private var records:[Data]
    private let reservation:String
    private let lock=NSLock()
    private enum Phase{case prepared,admitted,clean,failed}
    private let permitsExistingData:Bool
    private let priorCleanReceipt:String
    private var pendingCleanAcknowledgement:Data?
    private var phase=Phase.prepared
    private init(policy:AuxAuthenticatedFreshBootstrapPolicy,generation:UInt64,paths:[String],roots:[Int32],markers:[Int32],records:[Data],reservation:String,permitsExistingData:Bool,priorCleanReceipt:String,ordinaryBrowser:AuxOrdinaryBrowserLifetime? = nil) {
        self.policy=policy;self.generation=generation;self.paths=paths;self.roots=roots;self.markers=markers;self.records=records;self.reservation=reservation;self.permitsExistingData=permitsExistingData;self.priorCleanReceipt=priorCleanReceipt;self.ordinaryBrowser=ordinaryBrowser
    }
    static func acquire(policy:AuxAuthenticatedFreshBootstrapPolicy,generation:UInt64,data:Int32,cache:Int32,ordinaryBrowser:AuxOrdinaryBrowserLifetime? = nil)throws->AuxBrowserFreshRootAdmission {
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
        guard let browser=ordinaryBrowser else{throw AuxFreshColdGuardError.path}
        return try acquireOrdinary(policy:policy,generation:generation,data:data,cache:cache,browser:browser)
#else
        try policy.revalidateCurrentIdentity()
        guard generation != 0,policy.contents.browserPreparedRecovery,
              let paths=policy.contents.browserStartupRoots,paths.count==2 else{throw AuxFreshColdGuardError.path}
        var roots=[Int32](),markers=[Int32](),records=[Data]();var transferred=false
        defer{if !transferred{for fd in markers+roots{close(fd)}}}
        var existing=[Bool]()
        for (i,source) in [data,cache].enumerated() {
            let root=fcntl(source,F_DUPFD_CLOEXEC,0)
            guard root>=0 else{throw AuxFreshColdGuardError.io(errno)};roots.append(root)
            try metadata(root,directory:true);try pathIdentity(paths[i],root)
            // Existing contents are considered only after BOTH exact records
            // establish clean provenance. Missing markers still require emptiness.
            var st=stat();let status=fstatat(root,marker,&st,AT_SYMLINK_NOFOLLOW)
            if status != 0 && errno != ENOENT{throw AuxFreshColdGuardError.io(errno)}
            existing.append(status==0)
        }
        guard existing[0]==existing[1] else{throw AuxFreshColdGuardError.path}
        let reopening=existing[0]
        for root in roots {
            let fd=openat(root,marker,O_RDWR|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK|(reopening ? 0:O_CREAT|O_EXCL),0o600)
            guard fd>=0 else{throw AuxFreshColdGuardError.io(errno)};markers.append(fd)
            try metadata(fd,directory:false);try entry(root,marker,fd)
            guard flock(fd,LOCK_EX|LOCK_NB)==0 else{throw AuxFreshColdGuardError.installerBusy}
        }
        // Locks exclude concurrent Aux owners, never prove writer settlement.
        var permitsExistingData=false,priorCleanReceipt=""
        let reservation:String
        if reopening {
            for fd in markers {records.append(try readRecord(fd))}
            let first=try decodeRecord(records[0],policy:policy,role:1,root:roots[0])
            let second=try decodeRecord(records[1],policy:policy,role:2,root:roots[1])
            guard first==second else{throw AuxFreshColdGuardError.path}
            guard first.phase=="prepared" || first.phase=="clean" else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState}
            permitsExistingData=first.existing || first.phase=="clean"
            priorCleanReceipt=first.cleanReceipt
            reservation=first.phase=="clean" ? UUID().uuidString:first.reservation
            if !permitsExistingData {for root in roots{try inventory(root,allowed:[".","..",marker])}}
        }else {
            for root in roots{try inventory(root,allowed:[".","..",marker])}
            reservation=UUID().uuidString
        }
        // Explicit canonical v2 PREPARED -> v3 migration; v2 ADMITTED cannot
        // reach here. Consume clean provenance before granting any browser work.
        records=[]
        for i in roots.indices {
            let record=try bindingV3(policy:policy,role:i+1,root:roots[i],reservation:reservation,generation:generation,phase:"prepared",existing:permitsExistingData,cleanReceipt:priorCleanReceipt)
            try writeRecord(record,fd:markers[i]);guard fsync(roots[i])==0 else{throw AuxFreshColdGuardError.io(errno)}
            records.append(record)
        }
        let owned=AuxBrowserFreshRootAdmission(policy:policy,generation:generation,paths:paths,roots:roots,markers:markers,records:records,reservation:reservation,permitsExistingData:permitsExistingData,priorCleanReceipt:priorCleanReceipt)
        transferred=true;try owned.revalidate();return owned
        // Missing/mixed/truncated/mismatched records never recreate or reset.
#endif
    }
    private static func binding(policy:AuxAuthenticatedFreshBootstrapPolicy,role:Int,root:Int32,reservation:String,generation:UInt64,phase:String)throws->Data {
        var value=stat();guard fstat(root,&value)==0 else{throw AuxFreshColdGuardError.metadata}
        return try JSONSerialization.data(withJSONObject:["format":"aux.browser.recoverable-root-lease.v2","policySha256":policy.policySha256,"role":role,"device":String(value.st_dev),"inode":String(value.st_ino),"generation":String(generation),"reservation":reservation,"phase":phase],options:[.sortedKeys,.withoutEscapingSlashes])
    }
    private struct Stored:Equatable {
        let reservation:String
        let generation:UInt64
        let phase:String
        let existing:Bool
        let cleanReceipt:String
    }
    private static func bindingV3(policy:AuxAuthenticatedFreshBootstrapPolicy,role:Int,root:Int32,reservation:String,generation:UInt64,phase:String,existing:Bool,cleanReceipt:String)throws->Data {
        var value=stat();guard fstat(root,&value)==0 else{throw AuxFreshColdGuardError.metadata}
        return try JSONSerialization.data(withJSONObject:["format":"aux.browser.recoverable-root-lease.v3","policySha256":policy.policySha256,"role":role,"device":String(value.st_dev),"inode":String(value.st_ino),"generation":String(generation),"reservation":reservation,"phase":phase,"existingData":existing,"cleanReceiptSha256":cleanReceipt],options:[.sortedKeys,.withoutEscapingSlashes])
    }
    private static func decodeRecord(_ record:Data,policy:AuxAuthenticatedFreshBootstrapPolicy,role:Int,root:Int32)throws->Stored {
        let object=try strictEnvelopeObject(record)
        guard let reservation=object["reservation"] as? String,UUID(uuidString:reservation)?.uuidString==reservation,
              let g=object["generation"] as? String,let generation=UInt64(g),generation>0,String(generation)==g else{throw AuxFreshColdGuardError.path}
        if object["format"] as? String == "aux.browser.recoverable-root-lease.v2" {
            guard record == (try binding(policy:policy,role:role,root:root,reservation:reservation,generation:generation,phase:"prepared")) else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState}
            return Stored(reservation:reservation,generation:generation,phase:"prepared",existing:false,cleanReceipt:"")
        }
        guard let phase=object["phase"] as? String,["prepared","admitted","clean"].contains(phase),
              let existing=object["existingData"] as? Bool,let receipt=object["cleanReceiptSha256"] as? String,
              receipt.isEmpty || (receipt.count==64 && receipt.allSatisfy({"0123456789abcdef".contains($0)})),
              !(existing || phase=="clean") || !receipt.isEmpty,
              record == (try bindingV3(policy:policy,role:role,root:root,reservation:reservation,generation:generation,phase:phase,existing:existing,cleanReceipt:receipt)) else{throw AuxFreshColdGuardError.path}
        return Stored(reservation:reservation,generation:generation,phase:phase,existing:existing,cleanReceipt:receipt)
    }
    private static func readRecord(_ fd:Int32)throws->Data {
        var st=stat();guard fstat(fd,&st)==0,st.st_size>0,st.st_size<=4096 else{throw AuxFreshColdGuardError.metadata}
        var data=Data(count:Int(st.st_size));var offset=0
        try data.withUnsafeMutableBytes {raw in
            while offset<raw.count {
                let n=pread(fd,raw.baseAddress!.advanced(by:offset),raw.count-offset,off_t(offset))
                if n<0 && errno==EINTR{continue};guard n>0 else{throw AuxFreshColdGuardError.io(errno)};offset += n
            }
        };return data
    }
    private static func writeRecord(_ record:Data,fd:Int32)throws {
        // Write from offset 0 before truncating so an abrupt kill never leaves
        // a 0-byte marker file when the record fits in a single page.
        try record.withUnsafeBytes {raw in
            var offset=0
            while offset<raw.count {
                let n=pwrite(fd,raw.baseAddress!.advanced(by:offset),raw.count-offset,off_t(offset))
                if n<0 && errno==EINTR{continue};guard n>0 else{throw AuxFreshColdGuardError.io(errno)};offset += n
            }
        }
        guard ftruncate(fd,off_t(record.count))==0 else{throw AuxFreshColdGuardError.io(errno)}
        guard fsync(fd)==0 else{throw AuxFreshColdGuardError.io(errno)}
    }
    // Both inventories are checked together while this Owner still withholds
    // the first browser grant. Use only its retained authenticated root FDs.
    private func validateStartupInventoriesLocked()throws {
        if !permitsExistingData {for root in roots{try Self.inventory(root,allowed:[".","..",Self.marker])}}
    }
    private func validateLocked()throws {
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
        try validateOrdinaryLocked()
#else
        guard phase != .failed else{throw AuxFreshColdGuardError.path}
        try policy.revalidateCurrentIdentity()
        for i in roots.indices {
            try Self.metadata(roots[i],directory:true);try Self.pathIdentity(paths[i],roots[i])
            try Self.metadata(markers[i],directory:false);try Self.entry(roots[i],Self.marker,markers[i])
            guard try Self.readRecord(markers[i])==records[i] else{throw AuxFreshColdGuardError.path}
        }
        if phase == .prepared {
            // An observed unexpected entry permanently refuses this startup
            // Owner; removing the entry later cannot turn it into a grant.
            do{try validateStartupInventoriesLocked()}catch{phase = .failed;throw error}
        }
#endif
    }
    func revalidate()throws {
        guard getpid()==process else{throw AuxFreshColdGuardError.wrongProcess}
        lock.lock();defer{lock.unlock()};try validateLocked()
    }
    // Read-only: journal copies cannot invalidate the fresh PREPARED inventory.
    func verifyUiCaptureJournalAdmission()throws {
        guard getpid()==process else{throw AuxFreshColdGuardError.wrongProcess}
        lock.lock();defer{lock.unlock()}
        try validateLocked()
        guard phase == .admitted else{throw AuxFreshColdGuardError.path}
    }
    func receipt()throws->Data {
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
        return try ordinaryReceipt()
#else
        guard getpid()==process else{throw AuxFreshColdGuardError.wrongProcess}
        lock.lock();defer{lock.unlock()};try validateLocked()
        guard phase == .prepared || phase == .admitted else{throw AuxFreshColdGuardError.path}
        if phase == .prepared {
            // Poison BEFORE any durable write. A late/partial result cannot be
            // retried into a fresh grant, and no receipt leaves before both fsyncs.
            phase = .failed
            var admitted=[Data]()
            for i in roots.indices {
                if !permitsExistingData {try Self.inventory(roots[i],allowed:[".","..",Self.marker])}
                let record=try Self.bindingV3(policy:policy,role:i+1,root:roots[i],reservation:reservation,generation:generation,phase:"admitted",existing:permitsExistingData,cleanReceipt:priorCleanReceipt)
                try Self.writeRecord(record,fd:markers[i]);admitted.append(record)
            }
            records=admitted;phase = .admitted
            do {
                try validateLocked()
                // The first root may have changed while the other marker was
                // written. Recheck the entire pair after both durable writes
                // and before any receipt bytes can leave this Owner.
                try validateStartupInventoriesLocked()
            }catch{phase = .failed;throw error}
        }
        var g=generation.littleEndian
        var bytes=withUnsafeBytes(of:&g){Data($0)}
        for path in paths {bytes.append(contentsOf:SHA256.hash(data:Data(path.utf8)))}
        return bytes
#endif
    }
    // Called only by the retained authenticated Owner after registry admission
    // is closed and every daemon/worker/utility writer has physically settled.
    // The peer method independently demands an authenticated all-browser report;
    // caller-supplied records, masks, PIDs and elapsed time cannot mint one.
    func completeCleanShutdown(peer:AuxLiveNativeParentConnection)throws {
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
        throw AuxFreshColdGuardError.path // Ordinary mode never emits ES CLEAN.
#else
        guard getpid()==process else{throw AuxFreshColdGuardError.wrongProcess}
        lock.lock();defer{lock.unlock()};try validateLocked()
        if phase == .clean {
            guard let report=pendingCleanAcknowledgement else{return}
            try peer.acknowledgeBrowserDrainReceipt(report)
            pendingCleanAcknowledgement=nil;return
        }
        guard phase == .admitted else{throw AuxFreshColdGuardError.path}
        let report=try peer.authenticatedBrowserDrainReceipt(generation:generation)
        try validateLocked()
        let digest=SHA256.hash(data:report).map{String(format:"%02x",$0)}.joined()
        phase = .failed // partial writes stay unknown; never retry into CLEAN
        var clean=[Data]()
        for i in roots.indices {
            let record=try Self.bindingV3(policy:policy,role:i+1,root:roots[i],reservation:reservation,generation:generation,phase:"clean",existing:true,cleanReceipt:digest)
            try Self.writeRecord(record,fd:markers[i]);guard fsync(roots[i])==0 else{throw AuxFreshColdGuardError.io(errno)}
            clean.append(record)
        }
        records=clean;phase = .clean;pendingCleanAcknowledgement=report
        do{try validateLocked()}catch{phase = .failed;throw error}
        // This ACK informs the parent of already durable CLEAN. Its loss keeps
        // the parent observer unknown; it cannot undo physical settled writes.
        // Retain the exact report for idempotent ACK retry, never rewrite CLEAN.
        try peer.acknowledgeBrowserDrainReceipt(report)
        pendingCleanAcknowledgement=nil
#endif
    }
    // Ordinary mode is a distinct sealed-policy/storage contract. Its ADMITTED
    // history does not mean ES CLEAN and is never accepted by supervised mode.
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
    private struct OrdinaryStored:Equatable {
        let reservation:String
        let generation:UInt64
        let phase:String
        let installation:String
        let existing:Bool
        let browser:AuxOrdinaryBrowserLifetime
    }
    private static func ordinaryParent(_ path:String)throws->Int32 {
        let fd=open(path,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
        guard fd>=0 else{throw AuxFreshColdGuardError.io(errno)}
        do{try metadata(fd,directory:true);try pathIdentity(path,fd);return fd}
        catch{close(fd);throw error}
    }
    private static func ordinaryInstallation(_ policy:AuxAuthenticatedFreshBootstrapPolicy)throws->String {
        let parent=try ordinaryParent(policy.contents.canonicalPrivateParent);defer{close(parent)}
        let fd=openat(parent,AuxFreshNativeHome.reservationName,O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
        if fd<0 {guard errno==ENOENT else{throw AuxFreshColdGuardError.io(errno)};return ""}
        defer{close(fd)}
        try metadata(fd,directory:false);try entry(parent,AuxFreshNativeHome.reservationName,fd)
        let bytes=try readRecord(fd)
        let object=try strictEnvelopeObject(bytes)
        guard object["format"] as? String=="aux.first-installation.reservation.v1" else{throw AuxFreshColdGuardError.path}
        return freshBootstrapDigest(bytes)
    }
    private static func ordinaryBinding(policy:AuxAuthenticatedFreshBootstrapPolicy,role:Int,root:Int32,
        reservation:String,generation:UInt64,phase:String,installation:String,existing:Bool,browser:AuxOrdinaryBrowserLifetime,recordedPolicySha256:String? = nil,recordedDevices:[String]? = nil)throws->Data {
        guard let taskPath=policy.contents.canonicalTaskParent else{throw AuxFreshColdGuardError.path}
        let control=try ordinaryParent(policy.contents.canonicalPrivateParent);defer{close(control)}
        let task=try ordinaryParent(taskPath);defer{close(task)}
        var r=stat(),c=stat(),t=stat()
        guard fstat(root,&r)==0,fstat(control,&c)==0,fstat(task,&t)==0 else{throw AuxFreshColdGuardError.metadata}
        let devices=recordedDevices ?? [String(r.st_dev),String(c.st_dev),String(t.st_dev)]
        return try JSONSerialization.data(withJSONObject:[
            "format":"aux.browser.ordinary-root-lease.v1","policySha256":recordedPolicySha256 ?? policy.policySha256,
            "role":role,"device":devices[0],"inode":String(r.st_ino),
            "controlDevice":devices[1],"controlInode":String(c.st_ino),
            "taskDevice":devices[2],"taskInode":String(t.st_ino),
            "generation":String(generation),"reservation":reservation,"phase":phase,
            "installationReservationSha256":installation,
            "existingData":existing,
            "browserPid":String(browser.pid),"browserBirthSeconds":String(browser.seconds),
            "browserBirthMicroseconds":String(browser.microseconds)
        ],options:[.sortedKeys,.withoutEscapingSlashes])
    }
    private static func decodeOrdinary(_ bytes:Data,policy:AuxAuthenticatedFreshBootstrapPolicy,lineage:[String],role:Int,root:Int32)throws->OrdinaryStored {
        let side=role==1 ? "data":"cache"
        let object:[String:Any]
        do { object=try strictEnvelopeObject(bytes) }
        catch { AuxStartupRefusalDetail.record("\(side)-lease-json"); throw error }
        // A marker written by an earlier build of this home keeps that policy's
        // hash; one outside the home's lineage is refused.
        guard let recorded=object["policySha256"] as? String,lineage.contains(recorded) else {
            AuxStartupRefusalDetail.record("\(side)-lease-policy-lineage")
            throw AuxFreshColdGuardError.path
        }
        guard let reservation=object["reservation"] as? String,UUID(uuidString:reservation)?.uuidString==reservation,
              let gs=object["generation"] as? String,let g=UInt64(gs),g>0,String(g)==gs,
              let phase=object["phase"] as? String,["prepared","admitted"].contains(phase),
              let installation=object["installationReservationSha256"] as? String,
              let existing=object["existingData"] as? Bool,
              installation.isEmpty || (installation.count==64 && installation.allSatisfy({"0123456789abcdef".contains($0)})),
              !(existing || phase=="admitted") || !installation.isEmpty,
              let ps=object["browserPid"] as? String,let pid=Int32(ps),pid>1,String(pid)==ps,
              let ss=object["browserBirthSeconds"] as? String,let seconds=UInt64(ss),seconds>0,String(seconds)==ss,
              let us=object["browserBirthMicroseconds"] as? String,let microseconds=UInt64(us),microseconds<1_000_000,String(microseconds)==us,
              let device=object["device"] as? String,let controlDevice=object["controlDevice"] as? String,let taskDevice=object["taskDevice"] as? String else {
            AuxStartupRefusalDetail.record("\(side)-lease-fields")
            throw AuxFreshColdGuardError.path
        }
        let browser=AuxOrdinaryBrowserLifetime(pid:pid,seconds:seconds,microseconds:microseconds)
        // A volume's device number is given at mount and can change across a restart, so
        // the record names these roots by inode and the device is only carried along.
        guard bytes == (try ordinaryBinding(policy:policy,role:role,root:root,reservation:reservation,generation:g,phase:phase,installation:installation,existing:existing,browser:browser,recordedPolicySha256:recorded,recordedDevices:[device,controlDevice,taskDevice])) else {
            AuxStartupRefusalDetail.record("\(side)-lease-binding-mismatch")
            throw AuxFreshColdGuardError.path
        }
        return .init(reservation:reservation,generation:g,phase:phase,installation:installation,existing:existing,browser:browser)
    }
    private static func migratedLineage(_ policy:AuxAuthenticatedFreshBootstrapPolicy)throws->[String] {
        let parent=try ordinaryParent(policy.contents.canonicalPrivateParent);defer{close(parent)}
        return try AuxResumedFreshNativeHome.reopen(policy:policy,retainedParentDescriptor:parent).migrateToCurrentPolicy()
    }
    // Read-only probe for waitForPriorDaemonExit: true when an ordinary lease
    // records a different browser process still finishing teardown (e.g. during
    // a Sparkle relaunch after its daemon already released the file locks).
    static func priorBrowserStillRunning(data:Int32,cache:Int32,currentBrowser:AuxOrdinaryBrowserLifetime)->Bool {
        for root in [data,cache] {
            let fd=openat(root,marker,O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
            guard fd>=0 else{continue}
            defer{close(fd)}
            guard let bytes=try? readRecord(fd),
                  let object=try? strictEnvelopeObject(bytes),
                  object["format"] as? String=="aux.browser.ordinary-root-lease.v1",
                  let ps=object["browserPid"] as? String,let pid=Int32(ps),pid>1,String(pid)==ps,
                  let ss=object["browserBirthSeconds"] as? String,let seconds=UInt64(ss),seconds>0,String(seconds)==ss,
                  let us=object["browserBirthMicroseconds"] as? String,let microseconds=UInt64(us),microseconds<1_000_000,String(microseconds)==us else{continue}
            let prior=AuxOrdinaryBrowserLifetime(pid:pid,seconds:seconds,microseconds:microseconds)
            if prior != currentBrowser && !prior.hasExited() {return true}
        }
        return false
    }
    private static func noSupervisedMarker(_ root:Int32,role:Int)throws {
        for name in [".aux-browser-startup-lease.v1",".aux-browser-startup-lease.v2"] {
            var st=stat()
            guard fstatat(root,name,&st,AT_SYMLINK_NOFOLLOW) != 0,errno==ENOENT else {
                AuxStartupRefusalDetail.record("supervised-marker-in-\(role==1 ? "data":"cache")")
                throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState
            }
        }
    }
    private static func lockOrdinaryMarker(_ root:Int32,name:String=marker,flags:Int32=0)throws->Int32 {
        let fd=openat(root,name,O_RDWR|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK|flags,0o600)
        guard fd>=0 else{throw AuxFreshColdGuardError.io(errno)}
        do {
            try metadata(fd,directory:false);try entry(root,name,fd)
            guard flock(fd,LOCK_EX|LOCK_NB)==0 else{throw AuxFreshColdGuardError.installerBusy}
            return fd
        }catch{close(fd);throw error}
    }
    // Exact cache entries Aux/Chromium itself creates under ~/Library/Caches/Aux.
    // Unknown entries (and any symlink or foreign-owned entry) still refuse so
    // rebuilding a missing/empty cache lease never adopts foreign state.
    private static let benignCacheFiles:Set<String>=["sealed-pass.v1","sealed-pass.v1.tmp"]
    private static let benignCacheDirs:Set<String>=[
        "Default","Guest Profile","System Profile",
        "Cache","Media Cache","GPUCache",
        "GraphiteDawnCache","DawnGraphiteCache","DawnWebGPUCache",
        "GrShaderCache","ShaderCache","Code Cache",
        "component_crx_cache","extensions_crx_cache"
    ]
    private static func isChromiumProfileCacheDir(_ name:String)->Bool {
        guard name.hasPrefix("Profile ") else{return false}
        let suffix=name.utf8.dropFirst("Profile ".utf8.count)
        guard let first=suffix.first,first>=49 && first<=57 else{return false}
        return suffix.allSatisfy{$0>=48 && $0<=57}
    }
    private static func isAuxBenignCacheEntry(root:Int32,name:String)->Bool {
        var st=stat()
        guard fstatat(root,name,&st,AT_SYMLINK_NOFOLLOW)==0,st.st_uid==geteuid() else{return false}
        let kind=st.st_mode & S_IFMT
        if benignCacheFiles.contains(name) {return kind==S_IFREG}
        if benignCacheDirs.contains(name) || isChromiumProfileCacheDir(name) {return kind==S_IFDIR}
        return false
    }
    private static func cacheRebuildInventory(_ fd:Int32,allowed:Set<String>)throws {
        let copied=openat(fd,".",O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
        guard copied>=0 else{throw AuxFreshColdGuardError.io(errno)}
        guard let stream=fdopendir(copied)else{let error=errno;close(copied);throw AuxFreshColdGuardError.io(error)};defer{closedir(stream)}
        errno=0
        while let entry=readdir(stream) {
            let name=withUnsafePointer(to:&entry.pointee.d_name){$0.withMemoryRebound(to:CChar.self,capacity:Int(entry.pointee.d_namlen)+1){String(cString:$0)}}
            guard allowed.contains(name) || auxIgnorableFinderEntry(name) || isAuxBenignCacheEntry(root:fd,name:name) else {
                AuxStartupRefusalDetail.record("cache-rebuild-unexpected-entry")
                throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState
            }
            errno=0
        }
        guard errno==0 else{throw AuxFreshColdGuardError.io(errno)}
    }
    private static func restoreCacheMarker(policy:AuxAuthenticatedFreshBootstrapPolicy,root:Int32,stored:OrdinaryStored)throws->Int32 {
        let temporary=marker+".rebuilding"
        try cacheRebuildInventory(root,allowed:[".","..",temporary])
        let fd=try lockOrdinaryMarker(root,name:temporary,flags:O_CREAT)
        do {
            let record=try ordinaryBinding(policy:policy,role:2,root:root,reservation:stored.reservation,
                generation:stored.generation,phase:stored.phase,installation:stored.installation,
                existing:stored.existing,browser:stored.browser)
            try writeRecord(record,fd:fd)
            // A stopped repair leaves either its staging file or a complete matching lease.
            try cacheRebuildInventory(root,allowed:[".","..",temporary]);try entry(root,temporary,fd)
            guard renameatx_np(root,temporary,root,marker,UInt32(RENAME_EXCL))==0,fsync(root)==0 else{throw AuxFreshColdGuardError.io(errno)}
            return fd
        }catch{close(fd);throw error}
    }
    private static func acquireOrdinary(policy:AuxAuthenticatedFreshBootstrapPolicy,generation:UInt64,
        data:Int32,cache:Int32,browser:AuxOrdinaryBrowserLifetime)throws->AuxBrowserFreshRootAdmission {
        try policy.revalidateCurrentIdentity();try browser.requireCurrent()
        guard generation>0,let paths=policy.contents.browserStartupRoots,paths.count==2 else{throw AuxFreshColdGuardError.path}
        var roots=[Int32](),markers=[Int32](),records=[Data]();var transferred=false
        defer{if !transferred{for fd in markers+roots{close(fd)}}}
        var existing=[Bool]()
        for (i,source) in [data,cache].enumerated() {
            let fd=fcntl(source,F_DUPFD_CLOEXEC,0);guard fd>=0 else{throw AuxFreshColdGuardError.io(errno)};roots.append(fd)
            try metadata(fd,directory:true);try pathIdentity(paths[i],fd);try noSupervisedMarker(fd,role:i+1)
            var st=stat();let status=fstatat(fd,marker,&st,AT_SYMLINK_NOFOLLOW)
            guard status==0 || errno==ENOENT else{throw AuxFreshColdGuardError.io(errno)};existing.append(status==0)
        }
        // The durable profile lease stays required. The cache lease can be
        // reconstructed from it and the same authenticated installation.
        guard existing[0] || !existing[1] else {
            AuxStartupRefusalDetail.record("cache-lease-without-profile-lease")
            throw AuxFreshColdGuardError.path
        }
        let reopening=existing[0], rebuildingCache=reopening && !existing[1]
        markers.append(try lockOrdinaryMarker(roots[0],flags:reopening ? 0:O_CREAT|O_EXCL))
        if !rebuildingCache {
            markers.append(try lockOrdinaryMarker(roots[1],flags:reopening ? 0:O_CREAT|O_EXCL))
        }
        let installation=try ordinaryInstallation(policy)
        // The durable marker lock excludes a prior daemon. No home yet means
        // nothing to migrate and only the current policy is known.
        let lineage=installation.isEmpty ? [policy.policySha256]:try migratedLineage(policy)
        var permitsExisting=false
        if reopening {
            let first=try decodeOrdinary(readRecord(markers[0]),policy:policy,lineage:lineage,role:1,root:roots[0])
            // The marker locks prove the prior daemon is gone. Only a browser
            // that has exited, or this daemon's own verified parent replacing
            // a daemon it lost, may carry the record forward.
            let installationMatches=first.installation==installation
            let browserSettled=first.browser==browser || first.browser.hasExited()
            let carried=installationMatches && browserSettled
            // A first launch writes its lease before it creates the installation. One
            // stopped before admission leaves that installation behind with roots that
            // must still hold nothing but the markers (below).
            let interruptedFirstLaunch=first.phase=="prepared" && first.installation.isEmpty && !first.existing && first.browser.hasExited()
            permitsExisting=first.phase=="admitted" || first.existing
            if rebuildingCache {
                guard carried,permitsExisting else {
                    AuxStartupRefusalDetail.record(
                        !installationMatches ? "cache-rebuild-installation-mismatch" :
                        !browserSettled ? "cache-rebuild-prior-browser-alive" : "cache-rebuild-not-admitted"
                    )
                    throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState
                }
                markers.append(try restoreCacheMarker(policy:policy,root:roots[1],stored:first))
            }else{
                var cacheStat=stat()
                guard fstat(markers[1],&cacheStat)==0 else{throw AuxFreshColdGuardError.metadata}
                if cacheStat.st_size==0 {
                    // Interrupted in-place write on an older build left an empty cache lease.
                    // Recover only when the durable profile lease proves this admitted installation
                    // and the cache holds nothing unexpected.
                    guard carried,permitsExisting else {
                        AuxStartupRefusalDetail.record("cache-lease-empty")
                        throw AuxFreshColdGuardError.metadata
                    }
                    try cacheRebuildInventory(roots[1],allowed:[".","..",marker,marker+".rebuilding"])
                    fputs("Aux recovered an empty cache startup lease from the validated profile lease; profile data preserved.\n",stderr)
                }else{
                    let second=try decodeOrdinary(readRecord(markers[1]),policy:policy,lineage:lineage,role:2,root:roots[1])
                    if first==second {
                        guard carried || interruptedFirstLaunch else {
                            AuxStartupRefusalDetail.record(
                                !browserSettled ? "prior-browser-alive" :
                                !installationMatches ? "installation-mismatch" : "lease-not-carried"
                            )
                            throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState
                        }
                    }else{
                        // Both markers validated against this home's signed lineage and inodes,
                        // so they disagree only when an earlier daemon stopped between writing
                        // User Data's lease and Caches/Aux's lease during acquire or receipt.
                        let secondBrowserSettled=second.browser==browser || second.browser.hasExited()
                        let interruptedAdmit=first.reservation==second.reservation &&
                            first.generation==second.generation &&
                            first.browser==second.browser &&
                            first.existing==second.existing &&
                            first.phase=="admitted" && second.phase=="prepared" &&
                            carried &&
                            (second.installation==installation || (!first.existing && second.installation.isEmpty))
                        let interruptedReopen=carried && permitsExisting &&
                            second.installation==installation &&
                            secondBrowserSettled &&
                            (second.phase=="admitted" || second.existing)
                        let interruptedFirst=interruptedFirstLaunch &&
                            second.phase=="prepared" &&
                            second.installation.isEmpty &&
                            !second.existing &&
                            second.browser.hasExited()
                        guard interruptedAdmit || interruptedReopen || interruptedFirst else {
                            AuxStartupRefusalDetail.record(
                                !browserSettled || !secondBrowserSettled ? "lease-mismatch-prior-browser-alive" :
                                first.installation != installation || second.installation != installation ? "lease-mismatch-installation" :
                                "lease-mismatch(\(first.phase):\(second.phase))"
                            )
                            throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState
                        }
                        fputs("Aux recovered an interrupted startup lease transition (\(first.phase)/\(second.phase)); profile data preserved.\n",stderr)
                    }
                }
            }
            if !permitsExisting {
                for (i,root) in roots.enumerated() {
                    do { try inventory(root,allowed:[".","..",marker]) }
                    catch { AuxStartupRefusalDetail.record("non-empty-\(i==0 ? "data":"cache")-before-admission"); throw error }
                }
            }
        }else{
            // A missing ordinary marker never adopts pre-existing browser data.
            for (i,root) in roots.enumerated() {
                do { try inventory(root,allowed:[".","..",marker]) }
                catch { AuxStartupRefusalDetail.record("non-empty-\(i==0 ? "data":"cache")-without-lease"); throw error }
            }
        }
        let reservation=UUID().uuidString
        for i in roots.indices {
            let record=try ordinaryBinding(policy:policy,role:i+1,root:roots[i],reservation:reservation,generation:generation,phase:"prepared",installation:installation,existing:permitsExisting,browser:browser)
            try writeRecord(record,fd:markers[i]);if !reopening{guard fsync(roots[i])==0 else{throw AuxFreshColdGuardError.io(errno)}};records.append(record)
        }
        let owned=AuxBrowserFreshRootAdmission(policy:policy,generation:generation,paths:paths,roots:roots,markers:markers,records:records,reservation:reservation,permitsExistingData:permitsExisting,priorCleanReceipt:"",ordinaryBrowser:browser)
        owned.ordinaryInstallationSha=installation
        transferred=true;try owned.revalidate();return owned
    }
    private func validateOrdinaryLocked()throws {
        try policy.revalidateCurrentIdentity()
        try validateRetainedOrdinaryLocked()
    }
    func revalidateOrdinaryStorageBinding(generation expected:UInt64)throws {
        guard getpid()==process else{throw AuxFreshColdGuardError.wrongProcess}
        lock.lock();defer{lock.unlock()}
        guard expected>0,expected==generation else{throw AuxFreshColdGuardError.path}
        try validateRetainedOrdinaryLocked()
    }
    private func validateRetainedOrdinaryLocked()throws {
        guard phase == .prepared || phase == .admitted,let browser=ordinaryBrowser else{throw AuxFreshColdGuardError.path}
        try browser.requireCurrent()
        if phase == .admitted || !ordinaryInstallationSha.isEmpty {
            guard try Self.ordinaryInstallation(policy)==ordinaryInstallationSha else{throw AuxFreshColdGuardError.path}
        }
        for i in roots.indices {
            try Self.metadata(roots[i],directory:true);try Self.pathIdentity(paths[i],roots[i]);try Self.noSupervisedMarker(roots[i],role:i+1)
            try Self.metadata(markers[i],directory:false);try Self.entry(roots[i],Self.marker,markers[i])
            let expected=try Self.ordinaryBinding(policy:policy,role:i+1,root:roots[i],reservation:reservation,generation:generation,phase:phase == .admitted ? "admitted":"prepared",installation:ordinaryInstallationSha,existing:permitsExistingData,browser:browser)
            guard expected==records[i],try Self.readRecord(markers[i])==records[i] else{throw AuxFreshColdGuardError.path}
        }
        if phase == .prepared {do{try validateStartupInventoriesLocked()}catch{phase = .failed;throw error}}
    }
    private func ordinaryReceipt()throws->Data {
        guard getpid()==process else{throw AuxFreshColdGuardError.wrongProcess}
        lock.lock();defer{lock.unlock()};try validateOrdinaryLocked()
        guard phase == .prepared || phase == .admitted,let browser=ordinaryBrowser else{throw AuxFreshColdGuardError.path}
        if phase == .prepared {
            let installation=try Self.ordinaryInstallation(policy)
            guard !installation.isEmpty else{throw AuxFreshColdGuardError.path}
            phase = .failed // Any partial record remains refused; never reset/retry it.
            var admitted=[Data]()
            for i in roots.indices {
                if !permitsExistingData {try Self.inventory(roots[i],allowed:[".","..",Self.marker])}
                let record=try Self.ordinaryBinding(policy:policy,role:i+1,root:roots[i],reservation:reservation,generation:generation,phase:"admitted",installation:installation,existing:permitsExistingData,browser:browser)
                try Self.writeRecord(record,fd:markers[i]);admitted.append(record)
            }
            records=admitted;ordinaryInstallationSha=installation;phase = .admitted
            do{try validateOrdinaryLocked();try validateStartupInventoriesLocked()}catch{phase = .failed;throw error}
        }
        var g=generation.littleEndian
        var bytes=withUnsafeBytes(of:&g){Data($0)}
        for path in paths{bytes.append(contentsOf:SHA256.hash(data:Data(path.utf8)))}
        return bytes // Existing authenticated generation+root-digest contract,72bytes.
    }

    // A first launch that stopped after creating its installation but before adding any
    // secure row can never resume: its journal, if it has one, binds key material that died
    // with it. Its files move aside intact, to a sibling of the Aux folder, and this launch
    // starts as a first launch. A record published before the first move lets a later
    // launch finish a move that was itself interrupted. Anything else is left as it is.
    private static let quarantineFormat="aux.interrupted-first-launch.quarantine.v1"
    private static let taskReservationName=".aux-task-installation.v1" // AuxNativeTaskLayout's
    static func quarantineInterruptedFirstLaunch(policy:AuxAuthenticatedFreshBootstrapPolicy,data:Int32,cache:Int32,control:Int32,tasks:Int32)throws {
        let installer=openat(control,AuxFreshColdInstallerGuard.installerName,O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
        if installer<0 {guard errno==ENOENT else{throw AuxFreshColdGuardError.io(errno)};return}
        defer{close(installer)}
        // A live daemon holds these locks, and then there is nothing to recover.
        guard flock(installer,LOCK_EX|LOCK_NB)==0 else{return}
        var leases=[Int32]();defer{leases.forEach{close($0)}}
        for root in [data,cache] {
            let fd=openat(root,marker,O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
            if fd<0 {guard errno==ENOENT else{throw AuxFreshColdGuardError.io(errno)};continue}
            leases.append(fd)
            guard flock(fd,LOCK_EX|LOCK_NB)==0 else{return}
        }
        let parents=["control":control,"tasks":tasks,"data":data,"cache":cache]
        let recovery=URL(fileURLWithPath:policy.contents.canonicalPrivateParent).deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("Aux Recovery").path
        try finishQuarantines(in:recovery,parents:parents)
        guard leases.count==2,let found=untouchedFirstLaunch(policy:policy,parents:parents) else{return}
        try quarantine(found,in:recovery,policy:policy,parents:parents)
    }
    private struct UntouchedFirstLaunch {
        let transaction:String
        let journal:Bool
        let entries:[(parent:String,name:String)]
    }
    // Exactly the state such a launch leaves, or nil: both leases prepared before any
    // installation, for these folders, with nothing in the roots and the recorded browser
    // gone; the reservation, its empty home (or only its initial journal) and its empty task
    // folder; and none of the five secure rows a fresh capture checks.
    private static func untouchedFirstLaunch(policy:AuxAuthenticatedFreshBootstrapPolicy,parents:[String:Int32])->UntouchedFirstLaunch? {
        do {
            let control=parents["control"]!,tasks=parents["tasks"]!
            var browsers=Set<String>()
            let controlInode=try inode(control),taskInode=try inode(tasks)
            for (role,root) in [(1,parents["data"]!),(2,parents["cache"]!)] {
                guard try names(root)==[marker] else{return nil}
                let lease=try strictEnvelopeObject(readFile(root,marker)),rootInode=try inode(root)
                guard Set(lease.keys)==["format","policySha256","role","device","inode","controlDevice","controlInode","taskDevice","taskInode",
                        "generation","reservation","phase","installationReservationSha256","existingData","browserPid","browserBirthSeconds","browserBirthMicroseconds"],
                      lease["format"] as? String=="aux.browser.ordinary-root-lease.v1",lease["phase"] as? String=="prepared",
                      lease["installationReservationSha256"] as? String=="",lease["existingData"] as? Bool==false,lease["role"] as? Int==role,
                      lease["inode"] as? String==rootInode,lease["controlInode"] as? String==controlInode,lease["taskInode"] as? String==taskInode,
                      let ps=lease["browserPid"] as? String,let pid=Int32(ps),pid>1,String(pid)==ps,
                      let ss=lease["browserBirthSeconds"] as? String,let seconds=UInt64(ss),seconds>0,String(seconds)==ss,
                      let us=lease["browserBirthMicroseconds"] as? String,let microseconds=UInt64(us),microseconds<1_000_000,String(microseconds)==us,
                      AuxOrdinaryBrowserLifetime(pid:pid,seconds:seconds,microseconds:microseconds).hasExited() else{return nil}
                browsers.insert("\(ps).\(ss).\(us)")
            }
            guard browsers.count==1 else{return nil}
            let reservationBytes=try readFile(control,AuxFreshNativeHome.reservationName)
            let reservation=try strictEnvelopeObject(reservationBytes)
            guard Set(reservation.keys)==["format","home","scope","transactionId"],reservation["format"] as? String=="aux.first-installation.reservation.v1",
                  let home=reservation["home"] as? String,isName(home,prefix:"aux-home-"),let scope=reservation["scope"] as? String,
                  let transaction=reservation["transactionId"] as? String,UUID(uuidString:transaction)?.uuidString==transaction,
                  scope==freshBootstrapDigest(Data((policy.contents.canonicalPrivateParent+"/"+home).utf8)),
                  try names(control)==[AuxFreshColdInstallerGuard.installerName,AuxFreshNativeHome.reservationName,home] else{return nil}
            let homeFD=try openDirectory(control,home);defer{close(homeFD)}
            let journalName=".aux-native-fresh-initial-journal-v2-"+transaction.lowercased()
            let homeNames=try names(homeFD)
            if !homeNames.isEmpty {
                guard homeNames==[journalName] else{return nil}
                let folder=try openDirectory(homeFD,journalName);defer{close(folder)}
                guard try names(folder)==["LOCK","initial-journal.json","policy-succession.json"] else{return nil}
                let journal=try NativeFreshBootstrapJournal.decode(readFile(folder,"initial-journal.json"))
                guard journal.reservationTransactionId==transaction,journal.scope==scope,journal.accessGroup==policy.contents.accessGroup,
                      journal.reservationSha256==nativeBootstrapHash(reservationBytes) else{return nil}
            }
            let taskHome="aux-task-"+transaction.lowercased()
            guard try names(tasks)==[taskReservationName,taskHome] else{return nil}
            let task=try strictEnvelopeObject(readFile(tasks,taskReservationName))
            guard Set(task.keys)==["format","taskHome","controlScope","controlTransactionId","controlReservationSha256","policySha256"],
                  task["format"] as? String=="aux.native.task-reservation.v1",task["taskHome"] as? String==taskHome,task["controlScope"] as? String==scope,
                  task["controlTransactionId"] as? String==transaction,task["controlReservationSha256"] as? String==nativeBootstrapHash(reservationBytes) else{return nil}
            let taskFD=try openDirectory(tasks,taskHome);defer{close(taskFD)}
            guard try names(taskFD).isEmpty else{return nil}
            for selector in try AuxFreshNativeSecureCapture.fixedSelectors(scope:scope,transactionId:transaction,accessGroup:policy.contents.accessGroup) {
                var result:CFTypeRef?
                let status=SecItemCopyMatching(AuxFreshNativeSecureCapture.readQuery(selector) as CFDictionary,&result)
                guard case .absent=AuxFreshNativeSecureCapture.classify(status:status,result:result) else{return nil}
            }
            return .init(transaction:transaction,journal:!homeNames.isEmpty,entries:[("tasks",taskHome),("tasks",taskReservationName),
                ("control",home),("control",AuxFreshNativeHome.reservationName),("data",marker),("cache",marker)])
        }catch{return nil}
    }
    private static func quarantine(_ found:UntouchedFirstLaunch,in recovery:String,policy:AuxAuthenticatedFreshBootstrapPolicy,parents:[String:Int32])throws {
        guard mkdir(recovery,0o700)==0 || errno==EEXIST else{throw AuxFreshColdGuardError.io(errno)}
        let parent=try openDirectory(recovery);defer{close(parent)}
        // Each move is one rename, so every source must be on the recovery folder's volume.
        var held=stat();guard fstat(parent,&held)==0 else{throw AuxFreshColdGuardError.io(errno)}
        for source in parents.values {
            var value=stat();guard fstat(source,&value)==0,value.st_dev==held.st_dev else{return}
        }
        let time=ISO8601DateFormatter.string(from:Date(),timeZone:TimeZone(identifier:"UTC")!,formatOptions:[.withYear,.withMonth,.withDay,.withTime,.withTimeZone])
        let name=time+"-"+UUID().uuidString.lowercased()
        guard mkdirat(parent,name,0o700)==0 else{throw AuxFreshColdGuardError.io(errno)}
        let folder=try openDirectory(parent,name);defer{close(folder)}
        for sub in parents.keys {guard mkdirat(folder,sub,0o700)==0 else{throw AuxFreshColdGuardError.io(errno)}}
        let entries=try found.entries.map{["parent":$0.parent,"name":$0.name,"inode":try inode(parents[$0.parent]!,$0.name)]}
        let record=try JSONSerialization.data(withJSONObject:["format":quarantineFormat,"transactionId":found.transaction,
            "stage":found.journal ? "initial-journal":"reservation","policySha256":policy.policySha256,"entries":entries],options:[.sortedKeys,.withoutEscapingSlashes])
        let partial=openat(folder,"record.partial",O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0o600)
        guard partial>=0 else{throw AuxFreshColdGuardError.io(errno)}
        do{try writeRecord(record,fd:partial)}catch{close(partial);throw error}
        close(partial)
        guard renameat(folder,"record.partial",folder,"record.json")==0,fsync(folder)==0,fsync(parent)==0 else{throw AuxFreshColdGuardError.io(errno)}
        try finish(folder,parents:parents)
        fputs("Aux moved an interrupted first launch aside to \(recovery)/\(name); nothing was deleted.\n",stderr)
    }
    // Only folders holding a published record count; anything else there, such as Finder's
    // .DS_Store or a completed quarantine, is left alone.
    private static func finishQuarantines(in recovery:String,parents:[String:Int32])throws {
        var existing=stat()
        guard lstat(recovery,&existing)==0 else{guard errno==ENOENT else{throw AuxFreshColdGuardError.io(errno)};return}
        let parent=try openDirectory(recovery);defer{close(parent)}
        for name in try names(parent).sorted() {
            let folder=openat(parent,name,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
            if folder<0 {continue}
            defer{close(folder)}
            var record=stat()
            guard fstatat(folder,"record.json",&record,AT_SYMLINK_NOFOLLOW)==0 else{continue}
            try metadata(folder,directory:true);try entry(parent,name,folder)
            try finish(folder,parents:parents)
        }
    }
    // Moves whatever the record still lists in place, then marks the record complete. An
    // entry that is neither in place nor moved, by inode, stops startup with every byte kept.
    private static func finish(_ folder:Int32,parents:[String:Int32])throws {
        let record=try strictEnvelopeObject(readFile(folder,"record.json"))
        guard record["format"] as? String==quarantineFormat,let transaction=record["transactionId"] as? String,
              UUID(uuidString:transaction)?.uuidString==transaction,let entries=record["entries"] as? [[String:Any]],
              entries.compactMap({$0["parent"] as? String})==["tasks","tasks","control","control","data","cache"] else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState}
        let expected=["aux-task-"+transaction.lowercased(),taskReservationName,nil,AuxFreshNativeHome.reservationName,marker,marker]
        for (entry,name) in zip(entries,expected) {
            guard Set(entry.keys)==["parent","name","inode"],let side=entry["parent"] as? String,let source=parents[side],
                  let moved=entry["name"] as? String,let recorded=entry["inode"] as? String,
                  moved==name || (name==nil && isName(moved,prefix:"aux-home-")) else{throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState}
            let destination=try openDirectory(folder,side);defer{close(destination)}
            let here=try inodeIfPresent(source,moved),there=try inodeIfPresent(destination,moved)
            if here==recorded && there==nil {
                guard renameat(source,moved,destination,moved)==0,fsync(destination)==0,fsync(source)==0 else{throw AuxFreshColdGuardError.io(errno)}
            }else if here != nil || there != recorded {
                fputs("Aux could not finish moving an interrupted first launch aside; all bytes were preserved. Review the Aux Recovery folder.\n",stderr)
                throw AuxFreshColdBootstrapError.legacyOrUnknownExistingState
            }
        }
        guard renameat(folder,"record.json",folder,"complete.json")==0,fsync(folder)==0 else{throw AuxFreshColdGuardError.io(errno)}
    }
    private static func isName(_ name:String,prefix:String)->Bool {
        name.hasPrefix(prefix) && UUID(uuidString:String(name.dropFirst(prefix.count)))?.uuidString.lowercased()==String(name.dropFirst(prefix.count))
    }
    private static func names(_ fd:Int32)throws->Set<String> {
        let copied=openat(fd,".",O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
        guard copied>=0 else{throw AuxFreshColdGuardError.io(errno)}
        guard let stream=fdopendir(copied)else{let error=errno;close(copied);throw AuxFreshColdGuardError.io(error)};defer{closedir(stream)}
        var found=Set<String>();errno=0
        while let entry=readdir(stream) {
            let name=withUnsafePointer(to:&entry.pointee.d_name){$0.withMemoryRebound(to:CChar.self,capacity:Int(entry.pointee.d_namlen)+1){String(cString:$0)}}
            if name != "." && name != ".." {found.insert(name)};errno=0
        }
        guard errno==0 else{throw AuxFreshColdGuardError.io(errno)};return found
    }
    private static func openDirectory(_ path:String)throws->Int32 {
        let fd=open(path,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
        guard fd>=0 else{throw AuxFreshColdGuardError.io(errno)}
        do{try metadata(fd,directory:true);return fd}catch{close(fd);throw error}
    }
    private static func openDirectory(_ parent:Int32,_ name:String)throws->Int32 {
        let fd=openat(parent,name,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
        guard fd>=0 else{throw AuxFreshColdGuardError.io(errno)}
        do{try metadata(fd,directory:true);try entry(parent,name,fd);return fd}catch{close(fd);throw error}
    }
    private static func readFile(_ parent:Int32,_ name:String)throws->Data {
        let fd=openat(parent,name,O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
        guard fd>=0 else{throw AuxFreshColdGuardError.io(errno)};defer{close(fd)}
        try metadata(fd,directory:false);try entry(parent,name,fd)
        var st=stat();guard fstat(fd,&st)==0,st.st_size>0,st.st_size<=16_384 else{throw AuxFreshColdGuardError.metadata}
        var data=Data(count:Int(st.st_size))
        let count=data.withUnsafeMutableBytes{pread(fd,$0.baseAddress,$0.count,0)}
        guard count==data.count else{throw AuxFreshColdGuardError.io(errno)};return data
    }
    private static func inode(_ fd:Int32)throws->String {
        var value=stat();guard fstat(fd,&value)==0 else{throw AuxFreshColdGuardError.io(errno)};return String(value.st_ino)
    }
    private static func inode(_ parent:Int32,_ name:String)throws->String {
        guard let value=try inodeIfPresent(parent,name) else{throw AuxFreshColdGuardError.path};return value
    }
    private static func inodeIfPresent(_ parent:Int32,_ name:String)throws->String? {
        var value=stat()
        if fstatat(parent,name,&value,AT_SYMLINK_NOFOLLOW) != 0 {guard errno==ENOENT else{throw AuxFreshColdGuardError.io(errno)};return nil}
        return String(value.st_ino)
    }
#endif

    private static func metadata(_ fd:Int32,directory:Bool)throws {
        var value=stat();guard fstat(fd,&value)==0,value.st_uid==geteuid(),(value.st_mode&S_IFMT)==(directory ? S_IFDIR:S_IFREG),value.st_mode&0o7777==(directory ? 0o700:0o600),directory || value.st_nlink==1 else{throw AuxFreshColdGuardError.metadata}
        errno=0;let acl=acl_get_fd_np(fd,ACL_TYPE_EXTENDED)
        if acl==nil && errno==ENOENT{return}
        guard let acl else{throw AuxFreshColdGuardError.metadata};defer{acl_free(UnsafeMutableRawPointer(acl))}
                guard auxDenyOnlyACL(acl) else{throw AuxFreshColdGuardError.metadata}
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
    deinit{if getpid()==process{for fd in markers+roots{close(fd)}}}
}
