import Foundation

@main enum RegistryTargetProfileTests {
    static func check(_ condition:Bool,_ message:String) {if !condition{fatalError(message)}}
    static func main()throws {
        let primary="00000000-0000-4000-8000-000000000001",isolated="00000000-0000-4000-8000-000000000002"
        let account:[String:Any]=["id":0,"mode":"cloud","provider":"email","userId":"owner","authStatus":"active","createdAt":1,"incarnationId":"00000000-0000-4000-8000-000000000003"]
        let first:[String:Any]=["profileId":primary,"accountId":0,"profileIndex":0,"profilePath":"/synthetic/Default","updatedAt":1]
        let second:[String:Any]=["profileId":isolated,"accountId":0,"profileIndex":1,"profilePath":"/synthetic/Profile 1","updatedAt":1]
        let original:[String:Any]=["version":1,"installationAccountId":0,"accounts":[account],"sessions":[:],"profileAccountBindings":[primary:first,isolated:second]]
        func bytes(_ registry:[String:Any])throws->Data {try JSONSerialization.data(withJSONObject:registry,options:[.sortedKeys,.withoutEscapingSlashes])}
        let selected=try AuxMemoryAccountIdentity.decode(bytes(original),account:0,profile:UUID(uuidString:isolated)!)
        let memory=try AuxMemoryAccountIdentity.decode(bytes(original),account:0)
        check(selected != memory,"fixture must use a non-default profile")
        let firstHost=try AuxMemoryAccountIdentity.decode(bytes(original),account:0,profile:UUID(uuidString:primary)!)
        let isolatedHost=try AuxMemoryAccountIdentity.decode(bytes(original),account:0,profile:UUID(uuidString:isolated)!)
        check(firstHost != isolatedHost,"one shared Aux account must still have two distinct native messaging owners")
        var refreshed=original
        refreshed["sessions"]=["0":["accessToken":"synthetic-new-access","refreshToken":"synthetic-new-refresh","expiresAt":100]]
        check(!auxRegistryTargetChangesOwner(try bytes(refreshed),selected),"token rotation must not close the isolated task")
        check(!auxRegistryTargetChangesOwner(try bytes(refreshed),memory),"token rotation must not close account memory")
        var peer=first;peer["updatedAt"]=2
        var changed=original;changed["profileAccountBindings"]=[primary:peer,isolated:second]
        check(!auxRegistryTargetChangesOwner(try bytes(changed),selected),"peer-profile updates cannot close the isolated task")
        check(!auxRegistryTargetChangesOwner(try bytes(changed),memory),"a metadata write cannot close account memory")
        peer["profileIndex"]=1
        var moved=second;moved["profileIndex"]=0;moved["updatedAt"]=2
        changed["profileAccountBindings"]=[primary:peer,isolated:moved]
        check(try AuxMemoryAccountIdentity.decode(bytes(changed),account:0)==memory,
              "memory is still anchored to Default after a Space is moved before it")
        check(!auxRegistryTargetChangesOwner(try bytes(changed),firstHost),
              "the Default profile's helper stays connected when its display index changes")
        check(!auxRegistryTargetChangesOwner(try bytes(changed),isolatedHost),
              "an isolated Space's helper stays connected when its display index changes")
        var rebound=second;rebound["profilePath"]="/synthetic/Rebound"
        changed["profileAccountBindings"]=[primary:first,isolated:rebound]
        check(auxRegistryTargetChangesOwner(try bytes(changed),selected),"a real selected-profile rebind must stop the task")
        check(!auxRegistryTargetChangesOwner(try bytes(changed),memory),"isolated rebind cannot retarget Default memory")
        check(auxRegistryTargetChangesOwner(try bytes(changed),isolatedHost),
              "moving the actual profile directory must stop its native host")
        check(!auxRegistryTargetChangesOwner(try bytes(changed),firstHost),
              "a different Space's rebind cannot disconnect the Default profile's native host")
        for field in ["userId","incarnationId","authStatus"] {
            var replacement=account;replacement[field]="changed"
            changed=original;changed["accounts"]=[replacement]
            check(auxRegistryTargetChangesOwner(try bytes(changed),selected),"changed account ownership must stop the selected task: \(field)")
            check(auxRegistryTargetChangesOwner(try bytes(changed),isolatedHost),
                  "changed account ownership must stop the isolated profile's native host: \(field)")
        }
        changed=original;changed["accounts"]=[]
        check(auxRegistryTargetChangesOwner(try bytes(changed),selected),"removed accounts must stop their selected tasks")
        print("Registry profile target: all native owner checks passed")
    }
}
