import Foundation
import Security

// Which signatures and Keychain placement each build accepts. Compiled once as
// the release and once with AUX_DEVELOPMENT_BUILD.
@main
enum DevelopmentSigningTests {
    static let team=AuxFreshBootstrapIdentity.team
    static let group=team+".dev.aux.local"
    static func host(team:String,leaf:String,flags:UInt32,applicationIdentifier:String,groups:[String],entitlements:[String:Any])->AuxCapturedFreshBootstrapSignature {
        .init(identifier:"dev.aux.browser.daemon",team:team,certificateSha256:leaf,applicationIdentifier:applicationIdentifier,accessGroups:groups,flags:flags,entitlements:entitlements)
    }
    static func accepted(_ captured:AuxCapturedFreshBootstrapSignature,accessGroup:String)->Bool {
        (try? validateCapturedFreshBootstrapSignature(captured,role:.daemon,host:true,accessGroup:accessGroup)) != nil
    }
    static func main() {
        let runtime:UInt32=0x10000,adhoc:UInt32=0x2
        let released=host(team:team,leaf:AuxFreshBootstrapIdentity.releaseLeafCertificateSha256,flags:runtime,
                          applicationIdentifier:team+".dev.aux.browser.daemon",groups:[group],
                          entitlements:["com.apple.application-identifier":team+".dev.aux.browser.daemon","keychain-access-groups":[group]])
        let local=host(team:"",leaf:"",flags:runtime|adhoc,applicationIdentifier:"",groups:[],
                       entitlements:["com.apple.security.cs.allow-jit":true])
        // Signed with a certificate of no team: a leaf of its own, not ad hoc.
        let teamless=host(team:"",leaf:String(repeating:"ab",count:32),flags:runtime,applicationIdentifier:"",groups:[],
                          entitlements:["com.apple.security.cs.allow-jit":true,"com.apple.security.cs.disable-library-validation":true])
        let restricted=host(team:"",leaf:"",flags:runtime|adhoc,applicationIdentifier:"",groups:[],
                            entitlements:["keychain-access-groups":[group]])
        // Ad hoc code has no team, so a development daemon loads its native modules with library validation off.
        let unteamed="com.apple.security.cs.disable-library-validation"
        let loading=host(team:"",leaf:"",flags:runtime|adhoc,applicationIdentifier:"",groups:[],
                         entitlements:["com.apple.security.cs.allow-jit":true,unteamed:true])
        let debuggable=host(team:"",leaf:"",flags:runtime|adhoc,applicationIdentifier:"",groups:[],
                            entitlements:["com.apple.security.cs.allow-jit":true,"com.apple.security.get-task-allow":true])
        let releasedLoading=host(team:team,leaf:AuxFreshBootstrapIdentity.releaseLeafCertificateSha256,flags:runtime,
                                 applicationIdentifier:team+".dev.aux.browser.daemon",groups:[group],
                                 entitlements:["com.apple.application-identifier":team+".dev.aux.browser.daemon","keychain-access-groups":[group],unteamed:true])
        let placed=AuxKeychainPlacement.place([kSecAttrAccessible as String:kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly],accessGroup:group)
#if AUX_DEVELOPMENT_BUILD
        precondition(AuxFreshBootstrapIdentity.development)
        precondition(accepted(local,accessGroup:""),"a local signature starts a development build")
        precondition(accepted(teamless,accessGroup:""),"a development build starts under a certificate of no team")
        precondition(!accepted(released,accessGroup:group),"a development build holds no access group")
        precondition(!accepted(restricted,accessGroup:""),"no restricted entitlement on a local signature")
        precondition(accepted(loading,accessGroup:""),"a development daemon loads modules without a team")
        precondition(!accepted(debuggable,accessGroup:""),"no other runtime exception on a local signature")
        precondition(AuxFreshBootstrapIdentity.signedAccessGroup([]) == "" && AuxFreshBootstrapIdentity.signedAccessGroup([group]) == nil)
        let browser="dev.aux.browser"
        precondition(AuxFreshBootstrapIdentity.requirement(identifier:browser)=="identifier \""+browser+"\"")
        precondition(AuxFreshBootstrapIdentity.browserRequirement==AuxFreshBootstrapIdentity.requirement(identifier:"dev.aux.browser"))
        print("browser requirement:",AuxFreshBootstrapIdentity.browserRequirement)
        precondition(placed[kSecUseDataProtectionKeychain as String] as? Bool == false && placed[kSecAttrAccessGroup as String] == nil &&
                     placed[kSecAttrAccessible as String] == nil,"development items live in the login keychain")
        // The account's login keychain, whatever HOME says: a development build runs with HOME set to its own home.
        let home=String(cString:getpwuid(getuid())!.pointee.pw_dir)
        var path=[CChar](repeating:0,count:Int(PATH_MAX));var length=UInt32(path.count)
        let login=placed[kSecUseKeychain as String] as! SecKeychain
        precondition(SecKeychainGetPath(login,&length,&path)==errSecSuccess &&
                     String(cString:path)==home+"/Library/Keychains/login.keychain-db","items are added to the account's login keychain")
        precondition((placed[kSecMatchSearchList as String] as? [SecKeychain])?.count==1,"items are looked up in the login keychain only")
        print("development signing checks passed")
#else
        precondition(!AuxFreshBootstrapIdentity.development)
        precondition(accepted(released,accessGroup:group),"the release signature starts the release")
        precondition(!accepted(local,accessGroup:group),"the release refuses a local signature")
        precondition(!accepted(teamless,accessGroup:group) && !accepted(teamless,accessGroup:""),"the release refuses a certificate of no team")
        precondition(!accepted(releasedLoading,accessGroup:group),"the release daemon keeps library validation")
        precondition(AuxFreshBootstrapIdentity.signedAccessGroup([group]) == group && AuxFreshBootstrapIdentity.signedAccessGroup([]) == nil)
        precondition(AuxFreshBootstrapIdentity.requirement(identifier:"dev.aux.browser") ==
                     "anchor apple generic and identifier \"dev.aux.browser\" and certificate leaf[subject.OU] = \""+team+"\"")
        precondition(AuxFreshBootstrapIdentity.browserRequirement==AuxFreshBootstrapIdentity.requirement(identifier:"dev.aux.browser"))
        print("browser requirement:",AuxFreshBootstrapIdentity.browserRequirement)
        precondition(placed[kSecUseDataProtectionKeychain as String] as? Bool == true && placed[kSecAttrAccessGroup as String] as? String == group &&
                     placed[kSecAttrAccessible as String] != nil,"release items stay in the data protection keychain")
        precondition(placed[kSecUseKeychain as String] == nil && placed[kSecMatchSearchList as String] == nil,"the release names no file keychain")
        print("release signing checks passed")
#endif
    }
}
