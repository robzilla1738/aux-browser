// Synthetic installation and secure boundary; never calls the OS Keychain.
import Foundation
import CryptoKit
import Security
import Darwin

final class AuxInstallationCommandCore {
    func withCskPublicationRoot<T>(_ work:(Data)throws->T)throws->T {try work(Data(repeating:7,count:32))}
}
final class FixtureBoundary:AuxSecureStoreBoundary {
    var records:[AuxSecureStoreSelector:Data]=[:]
    var failUpdate=false
    func read(_ selector:AuxSecureStoreSelector)->AuxSecureStoreRead {records[selector].map{.bytes($0)} ?? .missing}
    func update(_ selector:AuxSecureStoreSelector,data:Data)->OSStatus {
        if failUpdate{return errSecInteractionNotAllowed}
        guard records[selector] != nil else{return errSecItemNotFound}
        records[selector]=data;return errSecSuccess
    }
    func add(_ selector:AuxSecureStoreSelector,data:Data)->OSStatus {
        guard records[selector]==nil else{return errSecDuplicateItem}
        records[selector]=data;return errSecSuccess
    }
    func delete(_ selector:AuxSecureStoreSelector)->OSStatus {fatalError("generic CSK clear must remain blocked")}
}

@main enum CskRevocationTests {
    static func main()throws {
        let home=CommandLine.arguments[1]
        let accountURL=URL(fileURLWithPath:home).appendingPathComponent("accounts.json")
        let scope=SHA256.hash(data:Data(home.utf8)).map{String(format:"%02x",$0)}.joined()
        let review=try ReviewedAuxSecureStoreScope(scope:scope,accessGroup:"TEST.aux.synthetic",sourceKnownFamilies:.reviewedV6())
        let boundary=FixtureBoundary()
        let core=try AuxSecureStoreCommandCore(review:review,boundary:boundary,installation:AuxInstallationCommandCore(),accountHome:home)
        let key=try review.selector("aux.csk_0"),other=try review.selector("aux.credentials_0")
        boundary.records[other]=Data("preserve provider credential".utf8)
        let session=try review.selector("aux.session.v1_0")
        let payload=Data("{\"sg\":4}".utf8).base64EncodedString().replacingOccurrences(of:"=",with:"")
        // kept: the daemon has moved the session to the secure store and left its marker in the file.
        func writeRegistry(local:Bool,owner:String="fixture-user",revoked:String?=nil,kept:Bool=false,incarnation:String?=nil)throws {
            var bootstrap:[String:Any]=["boundUserId":owner]
            if let revoked{bootstrap["revokedSyncKeyOwner"]=revoked}
            var account:[String:Any]=["id":0,"mode":local ? "local":"cloud"]
            if !local{account["userId"]=owner}
            if let incarnation{account["incarnationId"]=incarnation}
            let entry:[String:Any]=kept ? ["custody":"keychain","version":1]:["accessToken":"fixture.\(payload).signature"]
            let sessions:[String:Any]=local ? [:]:["0":entry]
            let bytes=try JSONSerialization.data(withJSONObject:["version":1,"accounts":[account],"sessions":sessions,"localBootstraps":["0":bootstrap]])
            try bytes.write(to:accountURL,options:.atomic);try FileManager.default.setAttributes([.posixPermissions:0o600],ofItemAtPath:accountURL.path)
        }
        func run(_ command:String,_ body:[String:Any])throws->[String:Any] {
            let input=String(decoding:try JSONSerialization.data(withJSONObject:body),as:UTF8.self)
            return try strictEnvelopeObject(Data(core.run(command:command,input:input).utf8))
        }
        func publish(_ owner:String="fixture-user")throws->String? {
            try run("csk-publish-absent-or-same",["accountId":0,"owner":owner,"generation":4,"keyB64":Data(repeating:9,count:32).base64EncodedString()])["status"] as? String
        }
        func revoke(_ owner:String="fixture-user")throws->String? {
            try run("csk-revoke-deleted-owner",["accountId":0,"owner":owner])["status"] as? String
        }
        func check(_ condition:Bool,_ name:String) {if !condition{fatalError(name)}}
        func keep(incarnation:Any=NSNull(),generation:Int=4,version:Int=1)throws {
            let token="fixture."+Data("{\"sg\":\(generation)}".utf8).base64EncodedString().replacingOccurrences(of:"=",with:"")+".signature"
            boundary.records[session]=try JSONSerialization.data(withJSONObject:["version":version,"incarnationId":incarnation,"accessToken":token,"refreshToken":"fixture-refresh","expiresAt":1_800_000_000_000])
        }
        // A session the daemon keeps in the secure store binds as one in the file does, and only its own account's.
        try writeRegistry(local:false,kept:true)
        check(try publish()=="conflict" && boundary.records[key]==nil,"a marker with no item binds nothing")
        try keep(generation:5)
        check(try publish()=="conflict","the kept session's generation is the one checked")
        try keep(incarnation:"another-incarnation")
        check(try publish()=="conflict","another incarnation's item is no session")
        try keep(version:2)
        check(try publish()=="conflict","an item of another version is no session")
        boundary.records[session]=Data("not json".utf8)
        check(try publish()=="conflict" && boundary.records[key]==nil,"an item that is not a session binds nothing")
        try writeRegistry(local:false,kept:true,incarnation:"fixture-incarnation")
        try keep()
        check(try publish()=="conflict","an item with no incarnation is not this incarnation's")
        try keep(incarnation:"fixture-incarnation")
        check(try publish()=="stored","a kept session publishes")
        let saved=try run("secure-save",["key":"aux.session.v1_0","data":"{}"]),read=try run("secure-read",["key":"aux.session.v1_0"])
        check(saved["success"] as? Bool==true && read["data"] as? String=="{}","the daemon saves and reads the session item")
        check(try run("secure-read",["key":"aux.session.v2_0"])["error"] != nil && (try run("secure-read",["key":"aux.session.v1_01"]))["error"] != nil,"only the session family is taken")
        boundary.records.removeValue(forKey:key);boundary.records.removeValue(forKey:session)
        try writeRegistry(local:false)
        check(try publish()=="stored","initial publication")
        let original=boundary.records[key]!
        check(try revoke()=="conflict" && boundary.records[key]==original,"active account cannot revoke")
        try writeRegistry(local:true)
        check(try revoke()=="conflict" && boundary.records[key]==original,"ordinary sign-out cannot revoke")
        try writeRegistry(local:true,revoked:"different-user")
        check(try revoke()=="conflict" && boundary.records[key]==original,"wrong marker cannot revoke")
        try writeRegistry(local:true,revoked:"fixture-user")
        check(try revoke("different-user")=="conflict","caller cannot select another owner")
        boundary.failUpdate=true
        check(try revoke()=="unsupported" && boundary.records[key]==original,"failed update preserves key for an explicit retry")
        boundary.failUpdate=false
        check(try revoke()=="revoked","deleted owner revoked")
        let tombstone=boundary.records[key]!
        let row=try strictEnvelopeObject(tombstone)
        check(Set(row.keys)==["format","accountId","boundUserId"] && row["format"] as? String=="aux.csk.revoked.v1","no ciphertext survives")
        check(try revoke()=="revoked" && boundary.records[key]==tombstone,"revocation is idempotent")
        try writeRegistry(local:false,revoked:"fixture-user")
        check(try publish()=="conflict","revocation marker prevents publication with a restored session")
        try writeRegistry(local:false)
        check(try publish()=="conflict" && boundary.records[key]==tombstone,"older registry backup cannot resurrect key")
        check(try publish("other-user")=="conflict","other owner cannot overwrite tombstone")
        try writeRegistry(local:false,owner:"new-user",revoked:"fixture-user")
        check(try publish("new-user")=="stored" && boundary.records[key] != tombstone,"the new owner of a deleted slot replaces the tombstone")
        check(try publish()=="conflict","the deleted owner still cannot publish on the adopted slot")
        try writeRegistry(local:true,revoked:"fixture-user")
        boundary.records[key]=original
        check(try revoke()=="revoked","fixture can rehearse the native transaction again")
        boundary.records.removeValue(forKey:key)
        check(try revoke()=="revoked" && boundary.records[key]==tombstone,"missing key receives a publication-blocking tombstone")
        let generic=try run("secure-clear",["key":"aux.csk_0"])
        check(generic["error"] as? String=="Atomic CSK coordinator required","generic clear stays blocked")
        check(boundary.records[other]==Data("preserve provider credential".utf8),"unrelated credentials preserved")
        print("CSK revocation: all checks passed; no OS Keychain executed")
    }
}
