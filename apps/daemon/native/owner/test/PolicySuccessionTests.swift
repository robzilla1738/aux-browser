// Policy succession checks over the daemon policy and journal sources: the record rules, the v11
// policy generation, and the store's atomic re-record on a temporary home.
// Built and run by scripts/release/policy-succession.test.mjs.
import Foundation
import Darwin

@main
enum PolicySuccessionTests {
    static var failures=0
    static func check(_ name:String,_ condition:@autoclosure ()throws->Bool) {
        do { if try condition() {return}; print("FAIL \(name)") } catch { print("FAIL \(name): \(error)") }
        failures += 1
    }
    static func refuses(_ name:String,_ accepts:(Error)->Bool={_ in true},_ body:()throws->Void) {
        do { try body();print("FAIL \(name): accepted");failures += 1 }
        catch { if !accepts(error) {print("FAIL \(name): \(error)");failures += 1} }
    }
    static func isDowngrade(_ e:Error)->Bool{if case NativeFreshPolicySuccessionError.downgrade=e{return true};return false}
    static func isUnordered(_ e:Error)->Bool{if case NativeFreshPolicySuccessionError.unordered=e{return true};return false}
    static func hex(_ c:Character)->String{String(repeating:c,count:64)}

    static func journal(policy:String)throws->NativeFreshBootstrapJournal {
        let scope=hex("5"),transaction=UUID().uuidString,group=AuxFreshBootstrapIdentity.team+".dev.aux.local"
        let service="aux."+scope+".installation.v2"
        let bindings=zip(nativeFreshBootstrapRoles,["meta","sig","kem","dk"]).map{
            NativeFreshTargetBinding(row:$0.0,target:.init(service:service,account:service+"."+$0.1,accessGroup:group))}
        let descriptor=["scheme":"p256_v1","sig_pub":Data([1,2,3]).base64EncodedString(),"kem_pub":Data([4,5,6]).base64EncodedString()]
        let targets=Dictionary(uniqueKeysWithValues:nativeFreshBootstrapRoles.map{($0,hex("7"))})
        let candidate=try JSONSerialization.data(withJSONObject:["format":"aux.install.fresh.cohort.v1","targets":targets,"public":descriptor],options:[.sortedKeys,.withoutEscapingSlashes])
        let value=NativeFreshBootstrapJournal(format:"aux.install.native-fresh.initial-journal.v2",reservationTransactionId:transaction,
            reservationSha256:hex("1"),policySha256:policy,scope:scope,role:"daemon",accessGroup:group,targetBindings:bindings,
            stageSelector:.init(service:"aux."+scope+".install.secure-stage.v1",account:"aux."+scope+".fresh."+transaction.lowercased(),accessGroup:group),
            initialObservedAbsentRoles:["metadata","signing","kem","wrappedRoot","secureStage"],candidateSha256:nativeBootstrapHash(candidate),
            publicDescriptor:descriptor,targetHashes:targets,stagePayloadSha256:hex("9"))
        try value.validate()
        return value
    }

    static func main() throws {
        try record()
        try policy()
        try store()
        print(failures==0 ? "policy succession: all checks passed":"policy succession: \(failures) failed")
        exit(failures==0 ? 0:1)
    }

    // The record's admission rule, without a file system.
    static func record() throws {
        typealias P=NativeFreshPolicySuccession.Policy
        let a=hex("a"),b=hex("b"),c=hex("c"),d=hex("d")
        let j=try journal(policy:a),initial=hex("e")
        let legacyHome=NativeFreshPolicySuccession.created(journal:j,initialJournalSha256:initial,running:P(generation:420,sha256:b))
        check("an unversioned creator reads as generation 0",legacyHome.policies==[P(generation:0,sha256:a)])
        let ownHome=NativeFreshPolicySuccession.created(journal:j,initialJournalSha256:initial,running:P(generation:420,sha256:a))
        check("the running creator records its generation",ownHome.policies==[P(generation:420,sha256:a)])

        // Accept newer.
        let advanced=try legacyHome.admitting(P(generation:420,sha256:b))
        check("a newer generation is admitted",advanced?.policies==[P(generation:0,sha256:a),P(generation:420,sha256:b)])
        check("the same policy changes nothing",try advanced!.admitting(P(generation:420,sha256:b))==nil)
        let skipped=try advanced!.admitting(P(generation:425,sha256:c))
        check("a build may skip generations",skipped?.current==P(generation:425,sha256:c) && skipped?.lineage==[a,b,c])

        // Refuse downgrade.
        refuses("an older generation is a downgrade",isDowngrade){_=try skipped!.admitting(P(generation:420,sha256:b))}
        refuses("an older unrecorded generation is a downgrade",isDowngrade){_=try skipped!.admitting(P(generation:424,sha256:d))}
        refuses("an unversioned policy after a versioned one is a downgrade",isDowngrade){_=try skipped!.admitting(P(generation:0,sha256:a))}
        refuses("another policy at the same generation is refused",isUnordered){_=try skipped!.admitting(P(generation:425,sha256:d))}
        refuses("two unversioned policies can't be ordered",isUnordered){_=try legacyHome.admitting(P(generation:0,sha256:b))}
        refuses("the same bytes can't claim another generation"){_=try skipped!.admitting(P(generation:426,sha256:c))}
        refuses("a generation past the bound is refused"){_=try skipped!.admitting(P(generation:UInt64(UInt32.max)+1,sha256:d))}

        // Exact bytes, and the v1 reader.
        let bytes=try skipped!.encoded()
        let text=String(decoding:bytes,as:UTF8.self)
        check("v2 is canonical JSON",text=="{\"format\":\"aux.install.native-fresh.policy-succession.v2\",\"initialJournalSha256\":\"\(initial)\",\"policies\":[{\"generation\":0,\"sha256\":\"\(a)\"},{\"generation\":420,\"sha256\":\"\(b)\"},{\"generation\":425,\"sha256\":\"\(c)\"}],\"transactionId\":\"\(j.transactionId)\"}")
        check("v2 round-trips",try NativeFreshPolicySuccession.decode(bytes,journal:j,initialJournalSha256:initial)==skipped!)
        let legacy=Data("{\"format\":\"aux.install.native-fresh.policy-succession.v1\",\"initialJournalSha256\":\"\(initial)\",\"policies\":[\"\(a)\",\"\(b)\",\"\(a)\"],\"transactionId\":\"\(j.transactionId)\"}".utf8)
        let read=try NativeFreshPolicySuccession.decode(legacy,journal:j,initialJournalSha256:initial)
        check("v1 entries read as generation 0, A-B-A kept",read.policies.map(\.generation)==[0,0,0] && read.lineage==[a,b,a])
        check("a v1 home accepts a versioned policy",try read.admitting(P(generation:420,sha256:c))?.lineage==[a,b,a,c])

        // Refuse tamper: every edit to the record is refused, never reset.
        func edited(_ from:String,_ to:String)->Data{Data(text.replacingOccurrences(of:from,with:to).utf8)}
        let tampered:[(String,Data)]=[
            ("an unknown format",edited("succession.v2","succession.v3")),
            ("an extra key",edited("{\"format\"","{\"extra\":1,\"format\"")),
            ("an extra entry key",edited("{\"generation\":420,","{\"extra\":1,\"generation\":420,")),
            ("a missing entry key",edited("{\"generation\":420,\"sha256\":\"\(b)\"}","{\"sha256\":\"\(b)\"}")),
            ("a lowered generation",edited("\"generation\":425","\"generation\":400")),
            ("a repeated generation",edited("\"generation\":425","\"generation\":420")),
            ("a string generation",edited("\"generation\":425","\"generation\":\"425\"")),
            ("a fractional generation",edited("\"generation\":425","\"generation\":425.5")),
            ("a negative generation",edited("\"generation\":0","\"generation\":-1")),
            ("a generation past the bound",edited("\"generation\":425","\"generation\":4294967296")),
            ("another creator",edited("\"sha256\":\"\(a)\"","\"sha256\":\"\(d)\"")),
            ("an uppercase digest",edited(c,c.uppercased())),
            ("a short digest",edited(c,String(c.dropLast()))),
            ("another transaction",edited(j.transactionId,UUID().uuidString)),
            ("another initial journal",edited(initial,d)),
            ("non-canonical spacing",edited("\"policies\":[","\"policies\": [")),
            ("an empty lineage",Data("{\"format\":\"aux.install.native-fresh.policy-succession.v2\",\"initialJournalSha256\":\"\(initial)\",\"policies\":[],\"transactionId\":\"\(j.transactionId)\"}".utf8)),
            ("a v1 record of one",Data("{\"format\":\"aux.install.native-fresh.policy-succession.v1\",\"initialJournalSha256\":\"\(initial)\",\"policies\":[\"\(a)\"],\"transactionId\":\"\(j.transactionId)\"}".utf8)),
            ("a duplicate key",edited("{\"format\"","{\"format\":\"x\",\"format\"")),
        ]
        for (name,data) in tampered { refuses("tampered record: \(name)"){_=try NativeFreshPolicySuccession.decode(data,journal:j,initialJournalSha256:initial)} }

        // The cap keeps the creator and the newest 63, still ordered.
        var capped=legacyHome
        for g in 1...70 {capped=try capped.admitting(P(generation:UInt64(g),sha256:String(format:"%064x",g)))!}
        check("the cap keeps the creator and the newest 63",capped.policies.count==64 && capped.policies[0].sha256==a && capped.policies[1].generation==8 && capped.current.generation==70)
        check("a capped record round-trips",try NativeFreshPolicySuccession.decode(capped.encoded(),journal:j,initialJournalSha256:initial)==capped)
    }

    // The signed policy's generation (v11).
    static func policy() throws {
        func object(_ format:String,_ generation:Any?)->[String:Any] {
            var value:[String:Any]=["format":format,"role":"daemon","accessGroup":AuxFreshBootstrapIdentity.team+".dev.aux.local",
                "authoritySelection":"aux.fresh.authority.host-availability.v1","nativeHostLayout":"embedded-daemon",
                "taskLayout":"aux.native.task-control-split.v1","storageLocation":["format":"aux.current-os-user-location.v1"],
                "pdfModule":["path":AuxFreshBootstrapPdfIdentity.relativePath,"identifier":AuxFreshBootstrapPdfIdentity.identifier,
                             "sha256":AuxFreshBootstrapPdfIdentity.releaseSha256,"bytes":AuxFreshBootstrapPdfIdentity.releaseBytes],
                "macOSUtilitiesModule":["path":AuxFreshBootstrapMacUtilitiesIdentity.relativePath,"identifier":AuxFreshBootstrapMacUtilitiesIdentity.identifier,
                             "sha256":AuxFreshBootstrapMacUtilitiesIdentity.releaseSha256,"bytes":AuxFreshBootstrapMacUtilitiesIdentity.releaseBytes]]
            if let generation {value["policyGeneration"]=generation}
            return value
        }
        func decode(_ value:[String:Any])throws->AuxFreshBootstrapPolicyContents {
            try AuxFreshBootstrapPolicyContents.decode(JSONSerialization.data(withJSONObject:value,options:[.sortedKeys]))
        }
        check("v11 carries its generation",try decode(object("aux.fresh.bootstrap.policy.v11",420)).policyGeneration==420)
        check("v11 keeps the fixed built-ins",try decode(object("aux.fresh.bootstrap.policy.v11",420)).includesFixedNativeBuiltins)
        check("v10 is unversioned",try decode(object("aux.fresh.bootstrap.policy.v10",nil)).policyGeneration==0)
        let bad:[(String,[String:Any])]=[
            ("v11 without a generation",object("aux.fresh.bootstrap.policy.v11",nil)),
            ("v11 generation 0",object("aux.fresh.bootstrap.policy.v11",0)),
            ("v11 negative generation",object("aux.fresh.bootstrap.policy.v11",-1)),
            ("v11 fractional generation",object("aux.fresh.bootstrap.policy.v11",420.5)),
            ("v11 boolean generation",object("aux.fresh.bootstrap.policy.v11",true)),
            ("v11 string generation",object("aux.fresh.bootstrap.policy.v11","420")),
            ("v11 generation past the bound",object("aux.fresh.bootstrap.policy.v11",4_294_967_296)),
            ("v10 with a generation",object("aux.fresh.bootstrap.policy.v10",420)),
            ("v12",object("aux.fresh.bootstrap.policy.v12",420)),
        ]
        for (name,value) in bad { refuses("policy: \(name)"){_=try decode(value)} }
    }

    // The store on a temporary home: atomic re-record, refusal leaves bytes alone.
    static func store() throws {
        typealias P=NativeFreshPolicySuccession.Policy
        var template=Array((NSTemporaryDirectory()+"aux-policy-succession.XXXXXX").utf8CString)
        guard let made=mkdtemp(&template),let resolved=realpath(made,nil) else{throw NativeFreshBootstrapStoreError.unsafePath}
        let root=String(cString:resolved);free(resolved)
        defer{_=try? FileManager.default.removeItem(atPath:root)}
        let a=hex("a"),b=hex("b"),c=hex("c")
        let j=try journal(policy:a)
        let store=try PrivateNativeFreshBootstrapJournalStore(canonicalDisposableRoot:root,journal:j)
        let stored=try store.publish()
        let folder=root+"/.aux-native-fresh-initial-journal-v2-"+j.transactionId.lowercased()
        let recordPath=folder+"/"+NativeFreshPolicySuccession.file,stagedPath=recordPath+".next",journalPath=folder+"/initial-journal.json"
        let journalBytes=try Data(contentsOf:URL(fileURLWithPath:journalPath))
        func recordBytes()->Data?{try? Data(contentsOf:URL(fileURLWithPath:recordPath))}
        func inode(_ path:String)->ino_t{var s=stat();return stat(path,&s)==0 ? s.st_ino:0}
        func write(_ path:String,_ data:Data)throws {
            let fd=open(path,O_WRONLY|O_CREAT|O_TRUNC|O_NOFOLLOW,0o600);guard fd>=0 else{throw NativeFreshBootstrapStoreError.io(errno)}
            defer{close(fd)};_=data.withUnsafeBytes{Darwin.write(fd,$0.baseAddress,data.count)};fchmod(fd,0o600)
        }

        check("the creator's admission writes a v2 record",try store.admitPolicy(P(generation:419,sha256:a),initialJournalSha256:stored.sha256)==[a])
        let first=recordBytes()
        check("the record names the creator's generation",first.map{String(decoding:$0,as:UTF8.self).contains("{\"generation\":419,\"sha256\":\"\(a)\"}")} ?? false)
        var mode=stat();_=stat(recordPath,&mode)
        check("the record is private",mode.st_mode & 0o7777==0o600 && mode.st_nlink==1)
        let before=inode(recordPath)
        check("the same policy writes nothing",try store.admitPolicy(P(generation:419,sha256:a),initialJournalSha256:stored.sha256)==[a] && inode(recordPath)==before && recordBytes()==first)

        check("a newer policy is re-recorded",try store.admitPolicy(P(generation:420,sha256:b),initialJournalSha256:stored.sha256)==[a,b])
        check("the re-record replaced the file by rename",inode(recordPath) != before && access(stagedPath,F_OK) != 0)
        check("the initial journal is unchanged",try Data(contentsOf:URL(fileURLWithPath:journalPath))==journalBytes)
        let second=recordBytes()!

        refuses("the store refuses a downgrade",isDowngrade){_=try store.admitPolicy(P(generation:419,sha256:a),initialJournalSha256:stored.sha256)}
        check("a refused downgrade leaves the record",recordBytes()==second)
        refuses("the store refuses another initial journal"){_=try store.admitPolicy(P(generation:421,sha256:c),initialJournalSha256:hex("f"))}
        check("a misbound call leaves the record",recordBytes()==second)

        // A crash after the staged write and before the rename leaves the prior
        // record in force; the next admission replaces the stale staged file.
        try write(stagedPath,Data("{\"partial\"".utf8))
        check("a stale staged file doesn't change the current record",
              try NativeFreshPolicySuccession.decode(recordBytes()!,journal:j,initialJournalSha256:stored.sha256).current==P(generation:420,sha256:b))
        check("admission after a crash completes",try store.admitPolicy(P(generation:421,sha256:c),initialJournalSha256:stored.sha256)==[a,b,c])
        check("the stale staged file is gone",access(stagedPath,F_OK) != 0)

        // A tampered record is refused and left as found.
        let third=recordBytes()!
        let forged=Data(String(decoding:third,as:UTF8.self).replacingOccurrences(of:"\"sha256\":\"\(a)\"",with:"\"sha256\":\"\(c)\"").utf8)
        try write(recordPath,forged)
        refuses("the store refuses a tampered record"){_=try store.admitPolicy(P(generation:422,sha256:hex("d")),initialJournalSha256:stored.sha256)}
        check("a tampered record is never reset",recordBytes()==forged)
        try write(recordPath,third)

        // A v1 record from an older daemon is rewritten as v2 even when nothing else changes.
        let legacy=Data("{\"format\":\"aux.install.native-fresh.policy-succession.v1\",\"initialJournalSha256\":\"\(stored.sha256)\",\"policies\":[\"\(a)\",\"\(b)\"],\"transactionId\":\"\(j.transactionId)\"}".utf8)
        try write(recordPath,legacy)
        check("a v1 record upgrades in place",try store.admitPolicy(P(generation:0,sha256:b),initialJournalSha256:stored.sha256)==[a,b] &&
              recordBytes().map{String(decoding:$0,as:UTF8.self).hasPrefix("{\"format\":\"aux.install.native-fresh.policy-succession.v2\"")} ?? false)
        check("then admits a versioned policy",try store.admitPolicy(P(generation:420,sha256:c),initialJournalSha256:stored.sha256)==[a,b,c])
    }
}
