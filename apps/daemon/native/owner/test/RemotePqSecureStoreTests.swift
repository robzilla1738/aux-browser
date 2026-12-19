// Synthetic boundary: no OS Keychain item or owner account is read or changed.
import CryptoKit
import Foundation
import Security

final class RemotePqFixtureBoundary:AuxSecureStoreBoundary {
    private let lock=NSLock()
    private var records:[AuxSecureStoreSelector:Data]=[:]
    func read(_ selector:AuxSecureStoreSelector)->AuxSecureStoreRead {
        lock.lock();defer{lock.unlock()}
        return records[selector].map{.bytes($0)} ?? .missing
    }
    func add(_ selector:AuxSecureStoreSelector,data:Data)->OSStatus {
        lock.lock();defer{lock.unlock()}
        guard records[selector]==nil else{return errSecDuplicateItem}
        records[selector]=data;return errSecSuccess
    }
    func update(_ selector:AuxSecureStoreSelector,data:Data)->OSStatus {
        lock.lock();defer{lock.unlock()}
        guard records[selector] != nil else{return errSecItemNotFound}
        records[selector]=data;return errSecSuccess
    }
    func delete(_ selector:AuxSecureStoreSelector)->OSStatus {
        lock.lock();defer{lock.unlock()}
        return records.removeValue(forKey:selector)==nil ? errSecItemNotFound:errSecSuccess
    }
}

final class RemotePqResults: @unchecked Sendable {
    private let lock=NSLock()
    private var values:[String]=[]
    func append(_ value:String){lock.lock();defer{lock.unlock()};values.append(value)}
    func counts()->(added:Int,changed:Int){lock.lock();defer{lock.unlock()};return (values.filter{$0=="added"}.count,values.filter{$0=="changed"}.count)}
}

@main enum RemotePqSecureStoreTests {
    static func main()throws {
        let scope=String(repeating:"a",count:64),group="TEST.aux.synthetic"
        let withoutPq=try ReviewedAuxSecureStoreScope(scope:scope,accessGroup:group,allowedLogicalKeys:["aux.remote.v1.identity","aux.remote.v1.devices_42"])
        let new=try ReviewedAuxSecureStoreScope(scope:scope,accessGroup:group,sourceKnownFamilies:.reviewedV6())
        let boundary=RemotePqFixtureBoundary()
        let first=AuxSecureStoreCommandCore(review:new,boundary:boundary)
        let second=AuxSecureStoreCommandCore(review:new,boundary:boundary)
        let identity="aux.remote.pq.v1.identity"
        let host="22222222-2222-4222-8222-222222222222"
        let digest=String(repeating:"b",count:64)
        let pending="aux.remote.pq.v1.binding.pending.42.\(digest).\(host).7"
        let committed="aux.remote.pq.v1.binding.committed.42.\(digest).\(host).7"
        func run(_ core:AuxSecureStoreCommandCore,_ command:String,_ key:String,_ value:String?=nil)throws->[String:Any] {
            var input:[String:Any]=["key":key]
            if let value{input["data"]=value}
            let json=try JSONSerialization.data(withJSONObject:input)
            return try strictEnvelopeObject(Data(core.run(command:command,input:String(decoding:json,as:UTF8.self)).utf8))
        }
        func check(_ condition:Bool,_ message:String){if !condition{fatalError(message)}}
        check((try run(first,"secure-add-absent-or-same",identity,"seed-a"))["status"] as? String=="added","initial identity add")
        check((try run(second,"secure-add-absent-or-same",identity,"seed-a"))["status"] as? String=="same","identity retry")
        check((try run(second,"secure-add-absent-or-same",identity,"seed-b"))["status"] as? String=="changed","identity cannot rotate")
        check((try run(first,"secure-read",identity))["data"] as? String=="seed-a","first seed remains")
        check((try run(first,"secure-save",identity,"seed-b"))["error"] != nil,"generic save cannot overwrite")
        check((try run(first,"secure-clear",identity))["error"] != nil,"generic clear cannot remove")
        check((try run(second,"secure-read",identity))["data"] as? String=="seed-a","generic commands left the seed in place")
        check((try run(first,"secure-add-absent-or-same","aux.remote.v1.identity","wrong"))["error"] != nil,"add command only accepts PQ family")
        check((try run(AuxSecureStoreCommandCore(review:withoutPq,boundary:boundary),"secure-read",identity))["error"] != nil,"a review without the PQ family cannot open PQ items")
        check((try run(first,"secure-add-absent-or-same",pending,"approval-1"))["status"] as? String=="added","pending created")
        check((try run(first,"secure-add-absent-or-same",committed,"approval-1"))["status"] as? String=="added","commit created")
        check((try run(second,"secure-add-absent-or-same",committed,"approval-2"))["status"] as? String=="changed","commit cannot change")
        let results=RemotePqResults()
        let concurrent="aux.remote.pq.v1.binding.pending.42.\(digest).44444444-4444-4444-8444-444444444444.7"
        DispatchQueue.concurrentPerform(iterations:16){index in
            let reply=try! run(index.isMultiple(of:2) ? first:second,"secure-add-absent-or-same",concurrent,"approval-\(index)")
            results.append(reply["status"] as! String)
        }
        let counts=results.counts()
        check(counts.added==1 && counts.changed==15,"cross-instance add is atomic")
        check((try run(first,"secure-read",concurrent))["data"] is String,"winner remains readable")
        for invalid in ["aux.remote.pq.v1.binding.pending.","aux.remote.pq.v1.binding.pending.42.\(digest).22222222-2222-4222-8222-22222222222A.7","aux.remote.pq.v1.binding.other.42.\(digest).\(host).7", "aux.remote.pq.v1.binding.pending.42.\(digest).\(host)", "aux.remote.pq.v1.binding.pending.42.\(digest).\(host).0", "aux.remote.pq.v1.binding.pending.42.\(digest).\(host).07"] {
            check((try run(first,"secure-read",invalid))["error"] != nil,"unknown family rejected")
        }
        // The v6 families add exactly the PQ items: every near miss stays outside both the read and the add-only command.
        let upper=String(repeating:"B",count:64)
        for unrelated in ["aux.remote.pq.v1.identity.extra","aux.remote.pq.v2.identity","aux.remote.pq.v1.identit","aux.remote.pq.v1",
                          "aux.remote.pq.v1.binding.pending.042.\(digest).\(host).7","aux.remote.pq.v1.binding.pending.42.\(upper).\(host).7",
                          "aux.remote.pq.v1.binding.pending.42.\(digest).AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA.7","aux.remote.pq.v1.binding.pending.42.\(digest).\(host).7.0",
                          "aux.remote.pq.v1.binding.pending.9007199254740992.\(digest).\(host).7","aux.remote.pq.v1.binding.pending.42.\(digest).\(host).9007199254740992",
                          "aux.remote.v1.identity.pq","aux.unrelated","aux.remote.v1.devices_x"] {
            check((try run(first,"secure-read",unrelated))["error"] != nil,"unrelated key read refused: \(unrelated)")
            check((try run(first,"secure-add-absent-or-same",unrelated,"x"))["error"] != nil,"unrelated key add refused: \(unrelated)")
        }
        // The other remote families keep their ordinary commands.
        check((try run(first,"secure-save","aux.remote.v1.identity","mac"))["success"] as? Bool==true,"the remote identity still saves")
        check((try run(first,"secure-save","aux.remote.v1.devices_42","[]"))["success"] as? Bool==true,"remote devices still save")
        check((try run(first,"secure-read","aux.remote.v1.devices_42"))["data"] as? String=="[]","remote devices still read")
        print("Remote PQ native custody: all synthetic checks passed")
    }
}
