// Native registry scope tests over synthetic records; no OS Keychain access.
import Foundation
import CryptoKit
import Darwin

final class AuxInstallationCommandCore {
    func withCskPublicationRoot<T>(_ work:(Data)throws->T)throws->T {fatalError("No installation key is used by registry-scope tests")}
}
final class RegistryFixtureBoundary:AuxSecureStoreBoundary {
    func read(_ selector:AuxSecureStoreSelector)->AuxSecureStoreRead {fatalError("No secure store read is expected")}
    func update(_ selector:AuxSecureStoreSelector,data:Data)->OSStatus {fatalError("No secure store write is expected")}
    func add(_ selector:AuxSecureStoreSelector,data:Data)->OSStatus {fatalError("No secure store write is expected")}
    func delete(_ selector:AuxSecureStoreSelector)->OSStatus {fatalError("No secure store deletion is expected")}
}

@main enum InstallationAccountTests {
    static func check(_ condition:Bool,_ name:String) {if !condition{fatalError(name)}}
    static func refuses(_ name:String,_ body:()throws->Void) {
        do {try body();fatalError(name)}catch{}
    }
    static func main()throws {
        let home=CommandLine.arguments[1]
        let primary="00000000-0000-4000-8000-000000000001",isolated="00000000-0000-4000-8000-000000000002"
        let incarnation="00000000-0000-4000-8000-000000000003"
        let account:[String:Any]=["id":0,"mode":"local","provider":"anonymous","authStatus":"active","createdAt":1,"incarnationId":incarnation]
        let defaultBinding:[String:Any]=["profileId":primary,"accountId":0,"profileIndex":0,"profilePath":home+"/Default","updatedAt":1]
        let isolatedBinding:[String:Any]=["profileId":isolated,"accountId":0,"profileIndex":1,"profilePath":home+"/Profile 1","updatedAt":1]
        var bindings:[String:Any]=[primary:defaultBinding,isolated:isolatedBinding]
        var registry:[String:Any]=["version":1,"installationAccountId":0,"accounts":[account],"sessions":[:],"localBootstraps":[:],"profileBindings":[:],"profileAccountBindings":bindings]
        func bytes()throws->Data {try JSONSerialization.data(withJSONObject:registry,options:[.sortedKeys,.withoutEscapingSlashes])}
        let initial=try AuxMemoryAccountIdentity.decode(bytes(),account:0)
        check(initial.profileId==UUID(uuidString:primary),"account-wide memory uses the explicit Default installation binding")
        let selected=try AuxMemoryAccountIdentity.decode(bytes(),account:0,profile:UUID(uuidString:isolated)!)
        check(selected.profileId==UUID(uuidString:isolated),"selected reads use the originating isolated profile")
        var changed=isolatedBinding;changed["updatedAt"]=2
        bindings[isolated]=changed;registry["profileAccountBindings"]=bindings
        check(try AuxMemoryAccountIdentity.decode(bytes(),account:0)==initial,"peer binding changes do not retarget account-wide memory")
        check(try AuxMemoryAccountIdentity.decode(bytes(),account:0,profile:UUID(uuidString:isolated)!)==selected,"selected binding metadata does not invalidate its captured identity")
        registry["profileAccountBindings"]=[isolated:changed]
        check(try AuxMemoryAccountIdentity.decode(bytes(),account:0)==selected,"account memory works with the remaining registered Space while Default is missing")
        check(try AuxMemoryAccountIdentity.decode(bytes(),account:0,profile:UUID(uuidString:isolated)!).profileId==UUID(uuidString:isolated),"explicit selected scope stays valid without a Default claim")
        registry.removeValue(forKey:"installationAccountId")
        check(try AuxMemoryAccountIdentity.decode(bytes(),account:0)==selected,"a sole legacy account also uses its surviving Space")
        var reordered=defaultBinding;reordered["profileIndex"]=2;reordered["updatedAt"]=2
        changed["profileIndex"]=0
        bindings[primary]=reordered;bindings[isolated]=changed
        registry["profileAccountBindings"]=bindings
        check(try AuxMemoryAccountIdentity.decode(bytes(),account:0)==initial,"legacy registry finds physical Default and ignores the display index")
        check(try AuxMemoryAccountIdentity.decode(bytes(),account:0,profile:UUID(uuidString:isolated)!)==selected,
              "a memory helper keeps its captured exact Space when Default returns")
        check(try AuxMemoryAccountIdentity.decode(bytes(),account:0,profile:UUID(uuidString:isolated)!).profileId==UUID(uuidString:isolated),"an explicit profile remains unambiguous")
        registry["installationAccountId"]=0
        refuses("unknown profile cannot inherit another binding"){_ = try AuxMemoryAccountIdentity.decode(bytes(),account:0,profile:UUID())}
        var foreign=changed;foreign["accountId"]=1
        bindings[isolated]=foreign;registry["profileAccountBindings"]=bindings
        refuses("foreign account profile is refused"){_ = try AuxMemoryAccountIdentity.decode(bytes(),account:0,profile:UUID(uuidString:isolated)!)}
        bindings[isolated]=changed
        for index in 2..<200 {
            let id=String(format:"00000000-0000-4000-8000-%012d",index+10)
            bindings[id]=["profileId":id,"accountId":0,"profileIndex":index,"profilePath":home+"/Profile \(index)","updatedAt":1]
        }
        registry["profileAccountBindings"]=bindings
        let large=try bytes()
        check(large.count>16_384,"fixture exercises a registry beyond the crypto-record limit")
        refuses("crypto JSON retains its original tight default limit"){_ = try strictEnvelopeObject(large)}
        check(try AuxMemoryAccountIdentity.decode(large,account:0)==initial,"200 Space bindings fit the bounded registry parser")
        refuses("duplicate JSON keys are still rejected with registry limits") {
            _ = try strictEnvelopeObject(Data("{\"version\":1,\"version\":1}".utf8),maximumBytes:4*1024*1024,maximumNodes:262_144)
        }
        let accountPath=home+"/accounts.json"
        try large.write(to:URL(fileURLWithPath:accountPath),options:.atomic)
        try FileManager.default.setAttributes([.posixPermissions:0o600],ofItemAtPath:accountPath)
        let scope=SHA256.hash(data:Data(home.utf8)).map{String(format:"%02x",$0)}.joined()
        let review=try ReviewedAuxSecureStoreScope(scope:scope,accessGroup:"TEST.aux.synthetic",sourceKnownFamilies:.reviewedV6())
        let coordinator=try AuxAccountsCskCoordinator(home:home,review:review,installation:AuxInstallationCommandCore(),boundary:RegistryFixtureBoundary())
        let expected=try JSONSerialization.data(withJSONObject:["account":account,"profileBinding":changed])
        let current=try coordinator.registeredSelectedAccount(0,expected:expected)
        check(current.profileId==UUID(uuidString:isolated),"actual native coordinator selects the requested profile")
        check(try coordinator.registeredMemoryAccount(0)==initial,"native memory retains its Default binding")
        check(try coordinator.registeredNativeHostProfile(home+"/Profile 1").profileId==UUID(uuidString:isolated),"native messaging keeps its exact profile path")
        var stale=changed;stale["updatedAt"]=1;stale["profileIndex"]=1
        let old=try JSONSerialization.data(withJSONObject:["account":account,"profileBinding":stale])
        check(try coordinator.registeredSelectedAccount(0,expected:old)==current,"a selected scope from before a metadata update is still valid")
        stale["profilePath"]=home+"/Different profile"
        let wrong=try JSONSerialization.data(withJSONObject:["account":account,"profileBinding":stale])
        refuses("a selected scope from another folder is refused"){_ = try coordinator.registeredSelectedAccount(0,expected:wrong)}
        print("Installation account: all native scope checks passed; no OS Keychain executed")
    }
}
