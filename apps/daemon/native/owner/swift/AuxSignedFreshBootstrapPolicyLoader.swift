// Actual signature + sealed-resource loader SOURCE. No SecItem/SecKey call.
import Foundation
import Security
import CryptoKit
import CommonCrypto
import Darwin
import MachO

@_silgen_name("AuxCleanHostImportedSecuritySymbol")
private func developmentImportedSecuritySymbol(_ index:UInt32)->UnsafeRawPointer?
struct AuxAuthenticatedFreshBootstrapPolicy {
    let contents:AuxFreshBootstrapPolicyContents
    let policySha256:String
    let bundlePath:String
    let hostCdHash:String
    let state2LaunchAuthorized=false
    let writerCustodyVerified=false
    let authorityProvenanceVerified=false
    fileprivate init(contents:AuxFreshBootstrapPolicyContents,bytes:Data,bundle:String,cdHash:String){self.contents=contents;policySha256=freshBootstrapDigest(bytes);bundlePath=bundle;hostCdHash=cdHash}
    // Native-only fresh-home creation; no key generation/storage/activation.
    // Re-authenticate current image/resource before any new filesystem entry.
    func createFreshHome()throws->AuxFreshNativeHome {
        try revalidateCurrentIdentity()
        return try AuxFreshNativeHome.create(inCanonicalPrivateParent:contents.canonicalPrivateParent)
    }
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
    func revalidateRetainedOrdinaryIdentity()throws {
        try AuxSignedFreshBootstrapPolicyLoader.revalidateRetainedOrdinaryPolicy(self)
    }
#endif
    // Native consumer revalidation; no captured bytes/Boolean substitute can
    // authorize a policy, and this method grants no writer/provenance custody.
    func revalidateCurrentIdentity()throws {
        let current=try AuxSignedFreshBootstrapPolicyLoader.load()
        guard current.policySha256==policySha256,current.bundlePath==bundlePath,current.hostCdHash==hostCdHash,
              current.contents.canonicalPrivateParent==contents.canonicalPrivateParent,
              current.contents.canonicalTaskParent==contents.canonicalTaskParent,
              current.contents.browserStartupRoots==contents.browserStartupRoots,
              current.contents.nativeUserLocation==contents.nativeUserLocation else{throw AuxFreshBootstrapPolicyError.identity}
    }
}
private enum AuxFreshPolicyDiagnosticStage:String {
    case authenticatedBase, currentCode, dynamicValidity, staticValidity
    case signingInformation, hostSignature, hostPlist, executableIdentity
    case codePath, policyResource, policySeal, policyDecode, daemonRoute
    case images, currentUserParents, privateParent, resourceReadback
    case finalValidity, codeHash, currentCodeReadback
    case imagePreparationPolicy, imagePreparationMode, imagePreparationReadback
    case imageEnvironment, imageCount, imageName, imageLexicalPath
    case imageExpectedPath, imageCurrentCode, imageValidity, imageSignature
    case imageRoleRule, imageCensus, imageStableCount, boundarySymbols
    case securitySymbol, securitySymbolOrigin, prepareEmbeddedImages
}
private func auxFreshPolicyDiagnostic(_ stage:AuxFreshPolicyDiagnosticStage,_ error:Error,unexpectedCodeImage:String?=nil) {
    let kind:String
    var status:OSStatus?
    if let failure=error as? AuxFreshBootstrapPolicyError {
        switch failure {
        case .identity:kind="identity"
        case .policy:kind="policy"
        case .signature(let value):kind="signature";status=value
        case .resource:kind="resource"
        case .path:kind="path"
        case .image:kind="image"
        case .scope:kind="scope"
        }
    }else{kind="unclassified"}
    var line="Aux native policy diagnostic stage="+stage.rawValue+" error="+kind
    if let status{line += " osstatus="+String(status)}
    if let unexpectedCodeImage{line += " unexpected_code_image="+String(reflecting:String(unexpectedCodeImage.prefix(4096)))}
    line += "\n"
    line.withCString{_ = fputs($0,stderr)}
}
enum AuxSignedFreshBootstrapPolicyLoader {
    private static let flags=SecCSFlags(rawValue:kSecCSStrictValidate|kSecCSCheckAllArchitectures|kSecCSCheckNestedCode|kSecCSRestrictSymlinks|UInt32(1<<29))
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
    // Keep Apple's actual code objects alive so their successful validation is
    // reusable. After the first full admission, later loads reuse it while the
    // live code and the bound files are unchanged: the static seal, nested code
    // and policy readback run once per process.
    // File bindings keep that cached result tied to the original inputs.
    private final class OrdinaryFileBinding {
        let path:String
        let descriptor:Int32
        let captured:stat
        init(_ path:String)throws {
            guard try canonical(path)==path else{throw AuxFreshBootstrapPolicyError.path}
            let fd=open(path,O_RDONLY|O_NONBLOCK|O_NOFOLLOW|O_CLOEXEC)
            guard fd>=0 else{throw AuxFreshBootstrapPolicyError.path}
            do {
                let value=try metadata(fd,directory:false,maximumSize:Int64.max)
                self.path=path;descriptor=fd;captured=value
            } catch {close(fd);throw error}
        }
        private func matches(_ value:stat)->Bool {
            captured.st_dev==value.st_dev && captured.st_ino==value.st_ino &&
            captured.st_mode==value.st_mode && captured.st_nlink==value.st_nlink &&
            captured.st_uid==value.st_uid && captured.st_gid==value.st_gid &&
            captured.st_flags==value.st_flags && captured.st_size==value.st_size &&
            captured.st_mtimespec.tv_sec==value.st_mtimespec.tv_sec &&
            captured.st_mtimespec.tv_nsec==value.st_mtimespec.tv_nsec
            // Not ctime: macOS assesses newly installed code on its first launch and
            // updates extended attributes, which moves ctime without any content change.
        }
        func revalidate()throws {
            let held=try metadata(descriptor,directory:false,maximumSize:Int64.max)
            guard matches(held) else{throw AuxFreshBootstrapPolicyError.identity}
            var named=stat()
            if auxStatExactName(path,held:descriptor,&named),matches(named){return}
            guard try canonical(path)==path,lstat(path,&named)==0,
                  matches(named) else{throw AuxFreshBootstrapPolicyError.identity}
        }
        deinit{close(descriptor)}
    }
    private final class OrdinaryCurrentCode {
        struct VerifiedBase {
            let role:AuxFreshBootstrapPolicyContents.Role
            let bundle:String
            let policyBytes:Data
            let policy:AuxFreshBootstrapPolicyContents
            let cdHash:String
        }
        let process=getpid()
        let dynamic:SecCode
        let code:SecStaticCode
        let requirement:SecRequirement
        let executablePath:String
        let files:[OrdinaryFileBinding]
        var verifiedBase:VerifiedBase?
        var checkedImageHeaders:(preparing:Bool,headers:[UInt])?
        init()throws {
            var own:SecCode?
            let ownStatus=SecCodeCopySelf([],&own)
            guard ownStatus==errSecSuccess,let own else{throw AuxFreshBootstrapPolicyError.signature(ownStatus)}
            var disk:SecStaticCode?
            let diskStatus=SecCodeCopyStaticCode(own,[],&disk)
            guard diskStatus==errSecSuccess,let disk else{throw AuxFreshBootstrapPolicyError.signature(diskStatus)}
            let executable=try AuxSignedFreshBootstrapPolicyLoader.executable()
            let bundle=URL(fileURLWithPath:executable).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().path
            let names=[executable,bundle+"/Contents/Info.plist",
                bundle+"/Contents/_CodeSignature/CodeResources",
                bundle+"/Contents/Resources/"+AuxFreshBootstrapIdentity.resource,
                bundle+"/Contents/Resources/node-development/index.mjs",
                bundle+"/Contents/Resources/node-development/aux-native-entry.mjs"]
            let bindings=try names.map{try OrdinaryFileBinding($0)}
            dynamic=own;code=disk;requirement=try AuxSignedFreshBootstrapPolicyLoader.requirement()
            executablePath=executable;files=bindings
            try revalidate()
        }
        func revalidate()throws {
            guard getpid()==process else{throw AuxFreshBootstrapPolicyError.identity}
            for file in files{try file.revalidate()}
        }
    }
    private static let ordinaryCodeLock=NSLock()
    private static var ordinaryCode:OrdinaryCurrentCode?
    private static var ordinaryFixedImages:[OrdinaryFileBinding]?
    // a14: a native module's digest and code object, bound to a held descriptor.
    // load() runs about ten times a launch and each one re-read and re-hashed
    // both modules and built a fresh code object for each. Reused only while
    // the binding still revalidates (same inode, size, mtime and path); any
    // difference takes the full path again.
    private final class OrdinaryModule {
        let binding:OrdinaryFileBinding
        let digest:String
        var code:SecStaticCode?
        init(binding:OrdinaryFileBinding,digest:String){self.binding=binding;self.digest=digest}
    }
    private static var ordinaryModules:[String:OrdinaryModule]=[:]
    // a23: the census's symbol checks (no image exports a boundary entry point; Security's
    // imported symbols resolve into Security itself) depend only on which images are loaded.
    // dlsym(RTLD_DEFAULT) walks every loaded image's export trie, five times per native
    // command. The answer is reused only while dyld reports exactly the same images, by load
    // address and path, as the last census that ran the checks; any change runs them again.
    private static var symbolCheckedImages:(headers:[UInt],paths:[String])?
    private static func retainedModule(_ path:String)->OrdinaryModule? {
        guard getpid()==auxImagePreparationProcess else{return nil}
        ordinaryCodeLock.lock();let module=ordinaryModules[path];ordinaryCodeLock.unlock()
        guard let module else{return nil}
        do{try module.binding.revalidate();return module}
        catch{ordinaryCodeLock.lock();ordinaryModules[path]=nil;ordinaryCodeLock.unlock();return nil}
    }
    private static func currentOrdinaryCode()throws->OrdinaryCurrentCode {
        // Refuse inherited processes before touching a possibly inherited lock.
        guard getpid()==auxImagePreparationProcess else{throw AuxFreshBootstrapPolicyError.identity}
        ordinaryCodeLock.lock();defer{ordinaryCodeLock.unlock()}
        if let current=ordinaryCode{try current.revalidate();return current}
        let current=try OrdinaryCurrentCode();ordinaryCode=current;return current
    }
#endif
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
    static func revalidateRetainedOrdinaryPolicy(_ policy:AuxAuthenticatedFreshBootstrapPolicy)throws {
        guard getpid()==auxImagePreparationProcess else{throw AuxFreshBootstrapPolicyError.identity}
        ordinaryCodeLock.lock()
        guard let current=ordinaryCode else{ordinaryCodeLock.unlock();throw AuxFreshBootstrapPolicyError.identity}
        let fixedImages=ordinaryFixedImages
        ordinaryCodeLock.unlock()
        guard policy.contents.role == .daemon,policy.contents.embeddedDaemon,
              policy.contents.includesPdf==policy.contents.includesMacUtilities,policy.contents.ptyArtifacts == nil,
              current.executablePath==policy.bundlePath+"/Contents/MacOS/"+policy.contents.role.executable else{throw AuxFreshBootstrapPolicyError.identity}
        try current.revalidate()
        if policy.contents.includesPdf {
            guard let fixedImages,fixedImages.count==2,
                  fixedImages.map(\.path)==[policy.bundlePath+"/"+AuxFreshBootstrapPdfIdentity.relativePath,
                                           policy.bundlePath+"/"+AuxFreshBootstrapMacUtilitiesIdentity.relativePath]
            else{throw AuxFreshBootstrapPolicyError.identity}
            for image in fixedImages{try image.revalidate()}
        } else if fixedImages != nil {throw AuxFreshBootstrapPolicyError.identity}
        try policy.contents.nativeUserLocation?.requireCurrent()
    }
#endif
    private static func canonical(_ path:String)throws->String {
        guard let result=realpath(path,nil)else{throw AuxFreshBootstrapPolicyError.path};defer{free(result)};return String(cString:result)
    }
    // a22: /Applications is root:admin 0775 on every Mac, so the custody walk to the fixed
    // modules accepts exactly that: a root-owned directory whose only extra write bit is the
    // admin group's. Administrators can already replace anything as root, the held descriptors
    // and sameEntry still pin every entry across dlopen, and any other group or world writer,
    // and every file, keeps the strict rule. Before a22 an app in /Applications never started.
    private static let adminGroup:gid_t=80
    private static func custodyWritable(_ value:stat)->Bool {
        let write=value.st_mode & 0o022
        return write != 0 && !(write==0o020 && value.st_uid==0 && value.st_gid==adminGroup &&
                               value.st_mode & mode_t(S_IFMT)==mode_t(S_IFDIR))
    }
    private static func metadata(_ fd:Int32,directory:Bool,privateDirectory:Bool=false,maximumSize:Int64=16_384,ordinaryImageAncestor:Bool=false)throws->stat {
        var value=stat();guard fstat(fd,&value)==0,value.st_mode & mode_t(S_IFMT)==mode_t(directory ? S_IFDIR:S_IFREG),value.st_uid==geteuid() || (!privateDirectory && value.st_uid==0),ordinaryImageAncestor ? !custodyWritable(value):value.st_mode & 0o022==0,
              !privateDirectory || value.st_mode & 0o7777==0o700,directory || (value.st_nlink==1 && value.st_size>0 && value.st_size<=maximumSize) else{throw AuxFreshBootstrapPolicyError.path}
        errno=0;let captured=acl_get_fd_np(fd,ACL_TYPE_EXTENDED);if captured==nil && errno==ENOENT{return value}
        guard let acl=captured else{throw AuxFreshBootstrapPolicyError.path};defer{acl_free(UnsafeMutableRawPointer(acl))};var entry:acl_entry_t?;errno=0
        guard acl_valid(acl)==0 else{throw AuxFreshBootstrapPolicyError.path}
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
        if ordinaryImageAncestor {
            guard directory,!privateDirectory else{throw AuxFreshBootstrapPolicyError.path}
            var cursor=Int32(ACL_FIRST_ENTRY.rawValue)
            while true {
                entry=nil;errno=0
                let result=acl_get_entry(acl,cursor,&entry)
                if result == -1 {
                    guard errno==EINVAL,entry==nil else{throw AuxFreshBootstrapPolicyError.path}
                    return value
                }
                guard result==0,let current=entry else{throw AuxFreshBootstrapPolicyError.path}
                var tag=ACL_UNDEFINED_TAG
                guard acl_get_tag_type(current,&tag)==0,tag==ACL_EXTENDED_DENY else{throw AuxFreshBootstrapPolicyError.path}
                cursor=Int32(ACL_NEXT_ENTRY.rawValue)
            }
        }
#else
        guard !ordinaryImageAncestor else{throw AuxFreshBootstrapPolicyError.path}
#endif
        guard auxDenyOnlyACL(acl) else{throw AuxFreshBootstrapPolicyError.path};return value
    }
    // Only the fixed-image custody walk opts into ordinary ancestor DENY ACLs.
    // Files and private roots retain metadata's strict empty-ACL default.
    private static func imageCustodyMetadata(_ fd:Int32,directory:Bool,maximumSize:Int64=16_384)throws->stat {
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
        return try metadata(fd,directory:directory,maximumSize:maximumSize,ordinaryImageAncestor:directory)
#else
        return try metadata(fd,directory:directory,maximumSize:maximumSize)
#endif
    }
    private static func sameEntry(_ parent:Int32,_ name:String,_ fd:Int32)throws {
        var entry=stat(),current=stat();guard fstatat(parent,name,&entry,AT_SYMLINK_NOFOLLOW)==0,fstat(fd,&current)==0,entry.st_dev==current.st_dev,entry.st_ino==current.st_ino,entry.st_mode==current.st_mode,entry.st_uid==current.st_uid else{throw AuxFreshBootstrapPolicyError.path}
    }
    private static func signingInfo(_ code:SecStaticCode)throws->[String:Any] {
        var dictionary:CFDictionary?;let status=SecCodeCopySigningInformation(code,SecCSFlags(rawValue:kSecCSSigningInformation),&dictionary)
        guard status==errSecSuccess,let info=dictionary as? [String:Any]else{throw AuxFreshBootstrapPolicyError.signature(status)};return info
    }
    private static func signature(_ info:[String:Any])throws->AuxCapturedFreshBootstrapSignature {
        // A local signature has no team or certificate; only a development build accepts one.
        let team=info[kSecCodeInfoTeamIdentifier as String] as? String,leaf=(info[kSecCodeInfoCertificates as String] as? [SecCertificate])?.first
        guard let identifier=info[kSecCodeInfoIdentifier as String] as? String,AuxFreshBootstrapIdentity.development || (team != nil && leaf != nil),let flags=info[kSecCodeInfoFlags as String] as? NSNumber else{throw AuxFreshBootstrapPolicyError.identity}
        let entitlements=info[kSecCodeInfoEntitlementsDict as String] as? [String:Any] ?? [:]
        return .init(identifier:identifier,team:team ?? "",certificateSha256:leaf.map{freshBootstrapDigest(SecCertificateCopyData($0) as Data)} ?? "",applicationIdentifier:entitlements["com.apple.application-identifier"] as? String ?? "",accessGroups:entitlements["keychain-access-groups"] as? [String] ?? [],flags:flags.uint32Value,entitlements:entitlements)
    }
    private static func requirement()throws->SecRequirement {
        var requirement:SecRequirement?;let text=AuxFreshBootstrapIdentity.requirement(identifier:nil)
        let status=SecRequirementCreateWithString(text as CFString,[],&requirement);guard status==errSecSuccess,let result=requirement else{throw AuxFreshBootstrapPolicyError.signature(status)};return result
    }
    private static func executable()throws->String {
        var size:UInt32=4096;var name=[CChar](repeating:0,count:Int(size));guard _NSGetExecutablePath(&name,&size)==0 else{throw AuxFreshBootstrapPolicyError.path};return try canonical(String(cString:name))
    }
    private static func resource(_ bundle:String)throws->Data {
        guard try canonical(bundle)==bundle else{throw AuxFreshBootstrapPolicyError.path}
        let root=open(bundle,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);guard root>=0 else{throw AuxFreshBootstrapPolicyError.path};defer{close(root)};_ = try metadata(root,directory:true)
        let contents=openat(root,"Contents",O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);guard contents>=0 else{throw AuxFreshBootstrapPolicyError.path};defer{close(contents)};_ = try metadata(contents,directory:true);try sameEntry(root,"Contents",contents)
        let resources=openat(contents,"Resources",O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);guard resources>=0 else{throw AuxFreshBootstrapPolicyError.path};defer{close(resources)};_ = try metadata(resources,directory:true);try sameEntry(contents,"Resources",resources)
        let fd=openat(resources,AuxFreshBootstrapIdentity.resource,O_RDONLY|O_NONBLOCK|O_NOFOLLOW|O_CLOEXEC);guard fd>=0 else{throw AuxFreshBootstrapPolicyError.path};defer{close(fd)};let before=try metadata(fd,directory:false);try sameEntry(resources,AuxFreshBootstrapIdentity.resource,fd)
        var bytes=[UInt8](repeating:0,count:Int(before.st_size));var offset=0
        while offset<bytes.count {let remaining=bytes.count-offset;let amount=bytes.withUnsafeMutableBytes{Darwin.read(fd,$0.baseAddress!.advanced(by:offset),remaining)};if amount<0 && errno==EINTR{continue};guard amount>0 else{throw AuxFreshBootstrapPolicyError.resource};offset += amount}
        let after=try metadata(fd,directory:false)
        guard before.st_size==after.st_size,before.st_mtimespec.tv_sec==after.st_mtimespec.tv_sec,before.st_mtimespec.tv_nsec==after.st_mtimespec.tv_nsec,before.st_ctimespec.tv_sec==after.st_ctimespec.tv_sec,before.st_ctimespec.tv_nsec==after.st_ctimespec.tv_nsec else{throw AuxFreshBootstrapPolicyError.resource}
        try sameEntry(resources,AuxFreshBootstrapIdentity.resource,fd);try sameEntry(contents,"Resources",resources);try sameEntry(root,"Contents",contents)
        let fresh=open(bundle,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);guard fresh>=0 else{throw AuxFreshBootstrapPolicyError.path};defer{close(fresh)}
        let a=try metadata(root,directory:true),b=try metadata(fresh,directory:true);guard a.st_dev==b.st_dev,a.st_ino==b.st_ino else{throw AuxFreshBootstrapPolicyError.path};return Data(bytes)
    }
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
    private static func prepareCurrentUserParents(_ policy:AuxFreshBootstrapPolicyContents)throws {
        guard let native=policy.nativeUserLocation else{return}
        try native.requireCurrent()
        try preparePrivateControlParents(native)
        try native.requireCurrent()
    }
    // Only the validated running v9 daemon policy calls this filesystem owner.
    // It cannot select a path, clear an ACL, import data or repair a partial set.
    private static func preparePrivateControlParents(_ native:AuxNativeCurrentUserLocation)throws {
        guard native.uid==geteuid(),getuid()==native.uid else{throw AuxFreshBootstrapPolicyError.identity}
        let paths=[native.supportRoot,native.dataRoot,native.cacheRoot]
        var held=[Int32]();defer{for fd in held{close(fd)}}
        for path in paths {
            guard try canonical(path)==path else{throw AuxFreshBootstrapPolicyError.path}
            let fd=open(path,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
            guard fd>=0 else{throw AuxFreshBootstrapPolicyError.path};held.append(fd)
            _ = try metadata(fd,directory:true,privateDirectory:true)
            var named=stat(),actual=stat()
            guard lstat(path,&named)==0,fstat(fd,&actual)==0,
                  named.st_dev==actual.st_dev,named.st_ino==actual.st_ino else{throw AuxFreshBootstrapPolicyError.path}
        }
        try sameEntry(held[0],"User Data",held[1])
        let names=["Control","Tasks"]
        var existing=[Bool]()
        for name in names {
            var st=stat();let status=fstatat(held[0],name,&st,AT_SYMLINK_NOFOLLOW)
            guard status==0 || errno==ENOENT else{throw AuxFreshBootstrapPolicyError.path}
            existing.append(status==0)
        }
        guard existing[0]==existing[1] else{throw AuxFreshBootstrapPolicyError.path}
        if !existing[0] {
            // Reject all known legacy/partial data before creating either leaf.
            // A second inventory follows creation; no missing-marker adoption.
            try privateInventory(held[0],allowed:[".","..","User Data"])
            try privateInventory(held[1],allowed:[".",".."])
            try privateInventory(held[2],allowed:[".",".."])
            for name in names {
                guard mkdirat(held[0],name,0o700)==0 else{throw AuxFreshBootstrapPolicyError.path}
            }
            guard fsync(held[0])==0 else{throw AuxFreshBootstrapPolicyError.path}
        }
        for name in names {
            let fd=openat(held[0],name,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
            guard fd>=0 else{throw AuxFreshBootstrapPolicyError.path};held.append(fd)
            _ = try metadata(fd,directory:true,privateDirectory:true);try sameEntry(held[0],name,fd)
        }
        // An existing home's folder may hold what someone else left beside Aux's three (a Full access command's file):
        // nothing reads it, so it is passed over. A first launch still refuses anything but the three.
        if !existing[0] {try privateInventory(held[0],allowed:[".","..","User Data","Control","Tasks"])}
        for i in paths.indices {
            guard try canonical(paths[i])==paths[i] else{throw AuxFreshBootstrapPolicyError.path}
            var named=stat(),actual=stat()
            guard lstat(paths[i],&named)==0,fstat(held[i],&actual)==0,
                  named.st_dev==actual.st_dev,named.st_ino==actual.st_ino else{throw AuxFreshBootstrapPolicyError.path}
        }
    }
    private static func privateInventory(_ fd:Int32,allowed:Set<String>)throws {
        let copied=openat(fd,".",O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
        guard copied>=0 else{throw AuxFreshBootstrapPolicyError.path}
        guard let stream=fdopendir(copied)else{close(copied);throw AuxFreshBootstrapPolicyError.path};defer{closedir(stream)}
        errno=0
        while let entry=readdir(stream) {
            let name=withUnsafePointer(to:&entry.pointee.d_name){$0.withMemoryRebound(to:CChar.self,capacity:Int(entry.pointee.d_namlen)+1){String(cString:$0)}}
            guard allowed.contains(name) || auxIgnorableFinderEntry(name) else{throw AuxFreshBootstrapPolicyError.path};errno=0
        }
        guard errno==0 else{throw AuxFreshBootstrapPolicyError.path}
    }
#endif
    private static func privateParent(_ path:String)throws {
        guard try canonical(path)==path else{throw AuxFreshBootstrapPolicyError.path}
        let fd=open(path,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);guard fd>=0 else{throw AuxFreshBootstrapPolicyError.path};defer{close(fd)}
        let captured=try metadata(fd,directory:true,privateDirectory:true);var actual=stat();guard lstat(path,&actual)==0,actual.st_dev==captured.st_dev,actual.st_ino==captured.st_ino else{throw AuxFreshBootstrapPolicyError.path}
    }
    // Two finite native module paths only. Stream its exact reviewed byte count through
    // owned/no-link FDs, never accept arbitrary policy paths or image bytes.
    private static func nativeModuleDigest(bundle:String,expectedBytes:Int,leaf:String)throws->String {
        guard ["aux-pdf.node","aux-macos-utilities.node"].contains(leaf) else{throw AuxFreshBootstrapPolicyError.path}
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
        let modulePath=bundle+"/Contents/Resources/native/"+leaf
        if let module=retainedModule(modulePath),module.binding.captured.st_size==Int64(expectedBytes){return module.digest}
        // Bind before hashing, so a reused digest is never for a later file.
        let binding=try OrdinaryFileBinding(modulePath)
        let digest=try streamedModuleDigest(bundle:bundle,expectedBytes:expectedBytes,leaf:leaf)
        try binding.revalidate()
        if getpid()==auxImagePreparationProcess {
            ordinaryCodeLock.lock();ordinaryModules[modulePath]=OrdinaryModule(binding:binding,digest:digest);ordinaryCodeLock.unlock()
        }
        return digest
#else
        return try streamedModuleDigest(bundle:bundle,expectedBytes:expectedBytes,leaf:leaf)
#endif
    }
    // Advisory kernel page-cache read-ahead for large sealed bundle binaries while
    // SecStaticCodeCheckValidity runs its full single-threaded bundle walk.
    private static func prefetchBundleFiles(bundle:String) {
        let targets=[
            bundle+"/Contents/MacOS/aux-daemon",
            bundle+"/"+AuxFreshBootstrapPdfIdentity.relativePath,
            bundle+"/"+AuxFreshBootstrapMacUtilitiesIdentity.relativePath,
            bundle+"/Contents/Resources/memory-helper/aux-memory",
        ]
        DispatchQueue.global(qos:.userInitiated).async {
            for path in targets {
                let fd=open(path,O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
                guard fd>=0 else{continue}
                var st=stat()
                if fstat(fd,&st)==0 && (st.st_mode & mode_t(S_IFMT))==mode_t(S_IFREG) && st.st_size>0 {
                    var advise=radvisory(ra_offset:0,ra_count:Int32(min(st.st_size,Int64(Int32.max))))
                    _ = fcntl(fd,F_RDADVISE,&advise)
                }
                close(fd)
            }
        }
    }
    private static func withMappedModule<T>(
        bundle:String,expectedBytes:Int,leaf:String,
        body:(UnsafeRawPointer,Int,String)throws->T
    )throws->T {
        guard ["aux-pdf.node","aux-macos-utilities.node"].contains(leaf),
              expectedBytes>0,expectedBytes<=Int(CC_LONG.max),
              try canonical(bundle)==bundle else{throw AuxFreshBootstrapPolicyError.path}
        let root=open(bundle,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);guard root>=0 else{throw AuxFreshBootstrapPolicyError.path};defer{close(root)};_ = try metadata(root,directory:true)
        var held:[Int32]=[];defer{for fd in held.reversed(){close(fd)}};var parent=root
        var entries:[(Int32,String,Int32)]=[]
        for name in ["Contents","Resources","native"] {
            let fd=openat(parent,name,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);guard fd>=0 else{throw AuxFreshBootstrapPolicyError.path};held.append(fd)
            _ = try metadata(fd,directory:true);try sameEntry(parent,name,fd);entries.append((parent,name,fd));parent=fd
        }
        let fd=openat(parent,leaf,O_RDONLY|O_NONBLOCK|O_NOFOLLOW|O_CLOEXEC);guard fd>=0 else{throw AuxFreshBootstrapPolicyError.path};defer{close(fd)}
        let before=try metadata(fd,directory:false,maximumSize:Int64(expectedBytes));guard before.st_size==Int64(expectedBytes) else{throw AuxFreshBootstrapPolicyError.image};try sameEntry(parent,leaf,fd)
        let mapped=mmap(nil,expectedBytes,PROT_READ,MAP_PRIVATE,fd,0)
        guard mapped != MAP_FAILED,let base=mapped else{throw AuxFreshBootstrapPolicyError.image}
        defer{munmap(base,expectedBytes)}
        _ = madvise(base,expectedBytes,MADV_SEQUENTIAL)
        var digestBytes=[UInt8](repeating:0,count:Int(CC_SHA256_DIGEST_LENGTH))
        CC_SHA256(base,CC_LONG(expectedBytes),&digestBytes)
        let digest=auxHexString(digestBytes)
        let result=try body(base,expectedBytes,digest)
        let after=try metadata(fd,directory:false,maximumSize:Int64(expectedBytes))
        guard before.st_dev==after.st_dev,before.st_ino==after.st_ino,before.st_mode==after.st_mode,before.st_uid==after.st_uid,before.st_size==after.st_size,before.st_mtimespec.tv_sec==after.st_mtimespec.tv_sec,before.st_mtimespec.tv_nsec==after.st_mtimespec.tv_nsec,before.st_ctimespec.tv_sec==after.st_ctimespec.tv_sec,before.st_ctimespec.tv_nsec==after.st_ctimespec.tv_nsec else{throw AuxFreshBootstrapPolicyError.image}
        try sameEntry(parent,leaf,fd);for (directory,name,child) in entries.reversed(){_ = try metadata(child,directory:true);try sameEntry(directory,name,child)}
        let fresh=open(bundle,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);guard fresh>=0 else{throw AuxFreshBootstrapPolicyError.path};defer{close(fresh)}
        let a=try metadata(root,directory:true),b=try metadata(fresh,directory:true);guard a.st_dev==b.st_dev,a.st_ino==b.st_ino else{throw AuxFreshBootstrapPolicyError.path}
        return result
    }
    private static func streamedModuleDigest(bundle:String,expectedBytes:Int,leaf:String)throws->String {
        try withMappedModule(bundle:bundle,expectedBytes:expectedBytes,leaf:leaf) { _,_,digest in digest }
    }
    private static func pdfDigest(bundle:String,expectedBytes:Int)throws->String {
        try nativeModuleDigest(bundle:bundle,expectedBytes:expectedBytes,leaf:"aux-pdf.node")
    }
    private static func images(bundle:String,policy:AuxFreshBootstrapPolicyContents,requirement:SecRequirement,preparing:Bool=false)throws {
        var diagnosticStage:AuxFreshPolicyDiagnosticStage = .images
        var unexpectedCodeImage:String?
        do {
        diagnosticStage = .imagePreparationPolicy
        guard !preparing || policy.embeddedDaemon else{throw AuxFreshBootstrapPolicyError.policy}
        let role=policy.role
        diagnosticStage = .imageEnvironment
        for name in ProcessInfo.processInfo.environment.keys {guard !name.hasPrefix("DYLD_"),name != "NODE_OPTIONS",!name.hasPrefix("AUX_ENABLE_PROVIDED_"),name != "AUX_PROVIDED_NATIVE_LOAD_ONLY" else{throw AuxFreshBootstrapPolicyError.image}}
        let expected=freshBootstrapExpectedImageIdentifiers(bundle:bundle,policy:policy)
        diagnosticStage = .imageCount
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
        // a23: one binding check per census. authenticatedBase checks the same binding before and after
        // the census; re-checking it for each of the three Aux images added six realpaths each time.
        diagnosticStage = .imageCurrentCode
        let current=try currentOrdinaryCode()
        let fastCount=_dyld_image_count();guard fastCount>0,fastCount<=4096 else{throw AuxFreshBootstrapPolicyError.image}
        var fastHeaders=[UInt]();fastHeaders.reserveCapacity(Int(fastCount))
        for index in 0..<fastCount {
            guard let header=_dyld_get_image_header(index)else{throw AuxFreshBootstrapPolicyError.image}
            fastHeaders.append(UInt(bitPattern:header))
        }
        ordinaryCodeLock.lock();let cachedHeaders=current.checkedImageHeaders;ordinaryCodeLock.unlock()
        // The same image list with every Aux module still retained is the census already passed. Anything else (a module
        // whose retained binding was dropped) takes the full census below, which can admit it again, rather than refusing.
        if let cachedHeaders,cachedHeaders.preparing==preparing,cachedHeaders.headers==fastHeaders,fastCount==_dyld_image_count(),
           preparing || expected.allSatisfy({ $0.key == current.executablePath || retainedModule($0.key)?.code != nil }) {
            return
        }
#endif
        let count=_dyld_image_count();guard count>0,count<=4096 else{throw AuxFreshBootstrapPolicyError.image};var observed=Set<String>(),paths=[String](),headers=[UInt]()
        paths.reserveCapacity(Int(count));headers.reserveCapacity(Int(count))
        for index in 0..<count {
        diagnosticStage = .imageName
            guard let raw=_dyld_get_image_name(index),let header=_dyld_get_image_header(index)else{throw AuxFreshBootstrapPolicyError.image};let path=String(cString:raw);paths.append(path);headers.append(UInt(bitPattern:header))
            if !path.hasPrefix("/System/Library/"),!path.hasPrefix("/usr/lib/"),expected[path]==nil{unexpectedCodeImage=path}
        diagnosticStage = .imageLexicalPath
            guard freshBootstrapImagePathIsLexicallyCanonical(path) else{throw AuxFreshBootstrapPolicyError.image}
            if path.hasPrefix("/System/Library/") || path.hasPrefix("/usr/lib/"){continue}
        diagnosticStage = .imageExpectedPath
            guard let identifier=expected[path],try canonical(path)==path else{throw AuxFreshBootstrapPolicyError.image}
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
            if path==current.executablePath {
                // authenticatedBase() just validated current.code with flags & requirement.
                guard identifier==role.identifier else{throw AuxFreshBootstrapPolicyError.identity}
                observed.insert(path)
                continue
            }
            let code:SecStaticCode
            guard (policy.includesPdf && path==bundle+"/"+AuxFreshBootstrapPdfIdentity.relativePath) ||
                  (policy.includesMacUtilities && path==bundle+"/"+AuxFreshBootstrapMacUtilitiesIdentity.relativePath) else{throw AuxFreshBootstrapPolicyError.image}
            if let retained=retainedModule(path)?.code {code=retained}
            else {
                var captured:SecStaticCode?
                let created=SecStaticCodeCreateWithPath(URL(fileURLWithPath:path) as CFURL,[],&captured)
                guard created==errSecSuccess,let captured else{throw AuxFreshBootstrapPolicyError.signature(created)}
                code=captured
            }
#else
            var code:SecStaticCode?;let created=SecStaticCodeCreateWithPath(URL(fileURLWithPath:path) as CFURL,[],&code);guard created==errSecSuccess,let code=code else{throw AuxFreshBootstrapPolicyError.signature(created)}
#endif
        diagnosticStage = .imageValidity
            let status=SecStaticCodeCheckValidity(code,flags,requirement);guard status==errSecSuccess else{throw AuxFreshBootstrapPolicyError.signature(status)}
        diagnosticStage = .imageSignature
            let captured=try signature(signingInfo(code));guard captured.identifier==identifier else{throw AuxFreshBootstrapPolicyError.identity}
        diagnosticStage = .imageRoleRule
            if identifier==AuxFreshBootstrapPdfIdentity.identifier {
                try validateCapturedFreshBootstrapPdfSignature(captured)
                try validateCapturedFreshBootstrapPdfBytes(sha256:pdfDigest(bundle:bundle,expectedBytes:policy.pdfBytes),bytes:policy.pdfBytes,policy:policy)
            } else if identifier==AuxFreshBootstrapMacUtilitiesIdentity.identifier {
                try validateCapturedFreshBootstrapMacUtilitySignature(captured)
                try validateCapturedFreshBootstrapMacUtilityBytes(sha256:nativeModuleDigest(bundle:bundle,expectedBytes:AuxFreshBootstrapMacUtilitiesIdentity.installedBytes(bundle:bundle),leaf:"aux-macos-utilities.node"),bytes:AuxFreshBootstrapMacUtilitiesIdentity.installedBytes(bundle:bundle),policy:policy)
            } else if let pty=policy.ptyArtifacts,identifier==AuxFreshBootstrapPtyArtifacts.moduleIdentifier {
                try validateCapturedFreshBootstrapPtySignature(captured,artifact:pty.module)
                _ = try ptyResource(bundle:bundle,artifact:pty.module,executable:false)
            } else {try validateCapturedFreshBootstrapSignature(captured,role:role,host:path.hasSuffix("/Contents/MacOS/"+role.executable),accessGroup:policy.accessGroup)}
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
            // Keep the validated code object with its module's binding, so the
            // next load reuses Apple's cached validation of the same file.
            if path != current.executablePath {
                ordinaryCodeLock.lock();ordinaryModules[path]?.code=code;ordinaryCodeLock.unlock()
            }
#endif
            observed.insert(path)
        }
        diagnosticStage = .imageCensus
        if preparing {
            // Only the two exact native modules may be absent during native
            // preparation. The embedded host is always present and validated.
            var optional=Set([bundle+"/"+AuxFreshBootstrapPdfIdentity.relativePath,bundle+"/"+AuxFreshBootstrapMacUtilitiesIdentity.relativePath])
            if policy.ptyArtifacts != nil {optional.insert(bundle+"/"+AuxFreshBootstrapPtyArtifacts.modulePath)}
            guard observed.isSubset(of:Set(expected.keys)),Set(expected.keys).subtracting(optional).isSubset(of:observed) else{throw AuxFreshBootstrapPolicyError.image}
        }else{try validateCapturedFreshBootstrapImagePaths(paths,bundle:bundle,policy:policy);guard observed==Set(expected.keys)else{throw AuxFreshBootstrapPolicyError.image}}
        diagnosticStage = .imageStableCount
        guard count==_dyld_image_count() else{throw AuxFreshBootstrapPolicyError.image}
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
        ordinaryCodeLock.lock();let symbolsKnown=symbolCheckedImages.map{$0.headers==headers && $0.paths==paths} ?? false;ordinaryCodeLock.unlock()
#else
        let symbolsKnown=false
#endif
        if !symbolsKnown {
        let global=UnsafeMutableRawPointer(bitPattern:-2)
        diagnosticStage = .boundarySymbols
        for symbol in ["AuxNativeBoundaryValidate","AuxNativeBoundaryConfigureScope","AuxNativeBoundaryDenyAll","AuxNativeBoundaryIsDenyAll","AuxNativeBoundaryRefusedCalls"]{guard dlsym(global,symbol)==nil else{throw AuxFreshBootstrapPolicyError.image}}
        for index:UInt32 in 0..<5 {
            diagnosticStage = .securitySymbol
            guard let pointer=developmentImportedSecuritySymbol(index)else{throw AuxFreshBootstrapPolicyError.image}
            var info=Dl_info()
            diagnosticStage = .securitySymbolOrigin
            let located=dladdr(pointer,&info)
            if let path=info.dli_fname,String(cString:path) != "/System/Library/Frameworks/Security.framework/Versions/A/Security"{unexpectedCodeImage=String(cString:path)}
            guard located != 0,let path=info.dli_fname,String(cString:path)=="/System/Library/Frameworks/Security.framework/Versions/A/Security" else{throw AuxFreshBootstrapPolicyError.image}
        }
        diagnosticStage = .imageStableCount
        guard count==_dyld_image_count() else{throw AuxFreshBootstrapPolicyError.image}
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
        ordinaryCodeLock.lock();symbolCheckedImages=(headers,paths);ordinaryCodeLock.unlock()
#endif
        }
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
        ordinaryCodeLock.lock();current.checkedImageHeaders=(preparing,headers);ordinaryCodeLock.unlock()
#endif
            }catch {
            auxFreshPolicyDiagnostic(diagnosticStage,error,unexpectedCodeImage:unexpectedCodeImage)
            throw error
        }
    }
    // No policy/path/role parameter: read ONLY this authenticated running bundle's
    // fixed sealed resource. Source-only until a real native owner admits it.
    static func load()throws->AuxAuthenticatedFreshBootstrapPolicy {try authenticatedBase(preparing:false)}
    private static func authenticatedBase(preparing:Bool)throws->AuxAuthenticatedFreshBootstrapPolicy {
        var diagnosticStage:AuxFreshPolicyDiagnosticStage = .authenticatedBase
        do {
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
        diagnosticStage = .currentCode
        let current=try currentOrdinaryCode()
        let dynamic=current.dynamic,staticCode=current.code,requirement=current.requirement
        let dynamicFlags=SecCSFlags(rawValue:kSecCSStrictValidate|UInt32(1<<29))
        diagnosticStage = .dynamicValidity
        let checked=SecCodeCheckValidity(dynamic,dynamicFlags,requirement);guard checked==errSecSuccess else{throw AuxFreshBootstrapPolicyError.signature(checked)}
        ordinaryCodeLock.lock();let cached=current.verifiedBase;ordinaryCodeLock.unlock()
        if let cached {
            diagnosticStage = .images
            try images(bundle:cached.bundle,policy:cached.policy,requirement:requirement,preparing:preparing)
            diagnosticStage = .privateParent
            try privateParent(cached.policy.canonicalPrivateParent)
            diagnosticStage = .currentCodeReadback
            try current.revalidate()
            return .init(contents:cached.policy,bytes:cached.policyBytes,bundle:cached.bundle,cdHash:cached.cdHash)
        }
        let bundleForPrefetch=URL(fileURLWithPath:current.executablePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().path
        prefetchBundleFiles(bundle:bundleForPrefetch)
#else
        var dynamic:SecCode?;let own=SecCodeCopySelf([],&dynamic);guard own==errSecSuccess,let dynamic=dynamic else{throw AuxFreshBootstrapPolicyError.signature(own)}
        let requirement=try requirement(),dynamicFlags=SecCSFlags(rawValue:kSecCSStrictValidate|UInt32(1<<29))
        diagnosticStage = .dynamicValidity
        let checked=SecCodeCheckValidity(dynamic,dynamicFlags,requirement);guard checked==errSecSuccess else{throw AuxFreshBootstrapPolicyError.signature(checked)}
        var staticCode:SecStaticCode?;let copied=SecCodeCopyStaticCode(dynamic,[],&staticCode);guard copied==errSecSuccess,let staticCode=staticCode else{throw AuxFreshBootstrapPolicyError.signature(copied)}
#endif
        diagnosticStage = .staticValidity
        let valid=SecStaticCodeCheckValidity(staticCode,flags,requirement);guard valid==errSecSuccess else{throw AuxFreshBootstrapPolicyError.signature(valid)}
        diagnosticStage = .signingInformation
        let info=try signingInfo(staticCode),captured=try signature(info)
        guard let role=AuxFreshBootstrapPolicyContents.Role.all.first(where:{$0.identifier==captured.identifier})else{throw AuxFreshBootstrapPolicyError.identity}
        guard let signedAccessGroup=AuxFreshBootstrapIdentity.signedAccessGroup(captured.accessGroups) else{throw AuxFreshBootstrapPolicyError.identity}
        diagnosticStage = .hostSignature
        try validateCapturedFreshBootstrapSignature(captured,role:role,host:true,accessGroup:signedAccessGroup)
        diagnosticStage = .hostPlist
        guard let plist=info[kSecCodeInfoPList as String] as? [String:Any],plist["CFBundlePackageType"] as? String=="APPL",plist["CFBundleIdentifier"] as? String==role.identifier,plist["CFBundleExecutable"] as? String==role.executable else{throw AuxFreshBootstrapPolicyError.identity}
        diagnosticStage = .executableIdentity
        let executable=try Self.executable(),bundle=URL(fileURLWithPath:executable).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().path
        guard executable==bundle+"/Contents/MacOS/"+role.executable,bundle.hasSuffix(".app"),let declared=info[kSecCodeInfoMainExecutable as String] as? URL,declared.path==executable else{throw AuxFreshBootstrapPolicyError.path}
        diagnosticStage = .codePath
        var copiedPath:CFURL?;let located=SecCodeCopyPath(staticCode,[],&copiedPath);guard located==errSecSuccess,let copiedPath=copiedPath,(copiedPath as URL).path==bundle else{throw AuxFreshBootstrapPolicyError.signature(located)}
        diagnosticStage = .policyResource
        let bytes=try resource(bundle)
        diagnosticStage = .policySeal
        let sealed=SecCodeValidateFileResource(staticCode,AuxFreshBootstrapIdentity.resourceRelative as CFString,bytes as CFData,[]);guard sealed==errSecSuccess else{throw AuxFreshBootstrapPolicyError.signature(sealed)}
        diagnosticStage = .policyDecode
        let policy=try AuxFreshBootstrapPolicyContents.decode(bytes);guard policy.role==role,AuxFreshBootstrapIdentity.development || policy.accessGroup==signedAccessGroup else{throw AuxFreshBootstrapPolicyError.policy}
        diagnosticStage = .daemonRoute
        try validateFreshBootstrapRebuiltDaemonRoute(policy)
        diagnosticStage = .images
        try images(bundle:bundle,policy:policy,requirement:requirement,preparing:preparing)
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
        diagnosticStage = .currentUserParents
        try prepareCurrentUserParents(policy)
#endif
        diagnosticStage = .privateParent
        try privateParent(policy.canonicalPrivateParent)
        diagnosticStage = .resourceReadback
        guard try resource(bundle)==bytes else{throw AuxFreshBootstrapPolicyError.resource}
        diagnosticStage = .finalValidity
        let final=SecStaticCodeCheckValidity(staticCode,flags,requirement),live=SecCodeCheckValidity(dynamic,dynamicFlags,requirement)
        guard final==errSecSuccess,live==errSecSuccess else{throw AuxFreshBootstrapPolicyError.signature(final != 0 ? final:live)}
        diagnosticStage = .codeHash
        guard let cdHash=info[kSecCodeInfoUnique as String] as? Data else{throw AuxFreshBootstrapPolicyError.identity}
        let cdHashHex=auxHexString(cdHash)
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
        diagnosticStage = .currentCodeReadback
        try current.revalidate()
        ordinaryCodeLock.lock()
        current.verifiedBase = .init(role:role,bundle:bundle,policyBytes:bytes,policy:policy,cdHash:cdHashHex)
        ordinaryCodeLock.unlock()
#endif
        return .init(contents:policy,bytes:bytes,bundle:bundle,cdHash:cdHashHex)
            }catch {
            auxFreshPolicyDiagnostic(diagnosticStage,error)
            throw error
        }
    }
}
private extension AuxFreshBootstrapPolicyContents.Role {static let all:[Self]=[.daemon,.cli]}

// Same-logical-file continuation. Parent transport passes the actual static
// child code obtained from its kernel-audit-validated guest, not a wire pointer.
extension AuxSignedFreshBootstrapPolicyLoader {
    fileprivate static func authenticatedGuestParent(
        code: SecStaticCode, requirement: SecRequirement, expectedCdHash: Data
    ) throws -> Int32 {
        guard [20, 32].contains(expectedCdHash.count) else { throw AuxFreshBootstrapPolicyError.identity }
        let validity = SecStaticCodeCheckValidity(code, flags, requirement)
        guard validity == errSecSuccess else { throw AuxFreshBootstrapPolicyError.signature(validity) }
        let info = try signingInfo(code)
        guard let actualHash = info[kSecCodeInfoUnique as String] as? Data, actualHash == expectedCdHash else {
            throw AuxFreshBootstrapPolicyError.identity
        }
        let captured = try signature(info)
        guard let role = [AuxFreshBootstrapPolicyContents.Role.daemon, .cli].first(where: { $0.identifier == captured.identifier }),
              let plist = info[kSecCodeInfoPList as String] as? [String: Any],
              plist["CFBundlePackageType"] as? String == "APPL",
              plist["CFBundleIdentifier"] as? String == role.identifier,
              plist["CFBundleExecutable"] as? String == role.executable else { throw AuxFreshBootstrapPolicyError.identity }
        var path: CFURL?
        let located = SecCodeCopyPath(code, [], &path)
        guard located == errSecSuccess, let path else { throw AuxFreshBootstrapPolicyError.signature(located) }
        let bundle = (path as URL).path
        guard try canonical(bundle) == bundle, bundle.hasSuffix(".app"),
              let main = info[kSecCodeInfoMainExecutable as String] as? URL,
              main.path == bundle + "/Contents/MacOS/" + role.executable else { throw AuxFreshBootstrapPolicyError.path }
        let bytes = try resource(bundle)
        let sealed = SecCodeValidateFileResource(code, AuxFreshBootstrapIdentity.resourceRelative as CFString, bytes as CFData, [])
        guard sealed == errSecSuccess else { throw AuxFreshBootstrapPolicyError.signature(sealed) }
        let policy = try AuxFreshBootstrapPolicyContents.decode(bytes)
        guard policy.role == role else { throw AuxFreshBootstrapPolicyError.policy }
        try validateFreshBootstrapRebuiltDaemonRoute(policy)
        try validateCapturedFreshBootstrapSignature(captured, role: role, host: true, accessGroup: policy.accessGroup)
        // This is a guest-resource proof, not current-process image inspection.
        // The actual child producer separately revalidates its live image/guard
        // and provider-ready terminal around selected-home duplication.
        let parent = policy.canonicalPrivateParent
        guard try canonical(parent) == parent else { throw AuxFreshBootstrapPolicyError.path }
        let descriptor = open(parent, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        guard descriptor >= 0 else { throw AuxFreshBootstrapPolicyError.path }
        var returned = false
        defer { if !returned { close(descriptor) } }
        _ = try metadata(descriptor, directory: true, privateDirectory: true)
        let repeated = open(parent, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        guard repeated >= 0 else { throw AuxFreshBootstrapPolicyError.path }
        defer { close(repeated) }
        var before = stat(), after = stat()
        guard fstat(descriptor, &before) == 0, fstat(repeated, &after) == 0,
              before.st_dev == after.st_dev, before.st_ino == after.st_ino,
              try resource(bundle) == bytes else { throw AuxFreshBootstrapPolicyError.path }
        let final = SecStaticCodeCheckValidity(code, flags, requirement)
        guard final == errSecSuccess,
              (try signingInfo(code))[kSecCodeInfoUnique as String] as? Data == expectedCdHash else {
            throw AuxFreshBootstrapPolicyError.identity
        }
        returned = true
        return descriptor
    }
}

// No C++ objects/strings cross the native module boundary. Opaque references
// must be real retained Security objects owned by the calling native transport.
// This API alone cannot construct a selected home or establish writer custody.
@_cdecl("AuxCopyAuthenticatedFreshChildParentDescriptor")
func AuxCopyAuthenticatedFreshChildParentDescriptor(
    _ codePointer: UnsafeRawPointer?, _ requirementPointer: UnsafeRawPointer?,
    _ expectedHash: UnsafePointer<UInt8>?, _ expectedHashBytes: UInt32,
    _ parentDescriptor: UnsafeMutablePointer<Int32>?
) -> Int32 {
    guard let parentDescriptor else { return -1 }
    parentDescriptor.pointee = -1
    guard let codePointer, let requirementPointer, let expectedHash,
          expectedHashBytes == 20 || expectedHashBytes == 32 else { return -1 }
    let code = Unmanaged<SecStaticCode>.fromOpaque(codePointer).takeUnretainedValue()
    let requirement = Unmanaged<SecRequirement>.fromOpaque(requirementPointer).takeUnretainedValue()
    guard CFGetTypeID(code) == SecStaticCodeGetTypeID(), CFGetTypeID(requirement) == SecRequirementGetTypeID() else { return -1 }
    do {
        parentDescriptor.pointee = try AuxSignedFreshBootstrapPolicyLoader.authenticatedGuestParent(
            code: code, requirement: requirement,
            expectedCdHash: Data(bytes: expectedHash, count: Int(expectedHashBytes))
        )
        return 0
    } catch { return -1 }
}

// This entry has no path/hash/policy arguments and grants no installation
// authority. It validates the actual sealed embedded-daemon graph, loads only
// its two fixed signed modules, and permanently retains actual dlopen handles.
private let auxImagePreparationProcess=getpid()
private let auxImagePreparationLock=NSLock()
private var auxImagePreparationStarted=false
private var auxImagePreparationComplete=false
private var auxPreparedImageHandles=[UnsafeMutableRawPointer]()
extension AuxSignedFreshBootstrapPolicyLoader {
    fileprivate static func prepareEmbeddedImages()throws {
        var diagnosticStage:AuxFreshPolicyDiagnosticStage = .prepareEmbeddedImages
        do {
        diagnosticStage = .authenticatedBase
        let policy=try authenticatedBase(preparing:true)
        diagnosticStage = .imagePreparationPolicy
        guard policy.contents.embeddedDaemon,policy.contents.role == .daemon else{throw AuxFreshBootstrapPolicyError.policy}
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
        diagnosticStage = .imagePreparationMode
        guard geteuid() != 0,policy.contents.includesPdf==policy.contents.includesMacUtilities,
              policy.contents.ptyArtifacts == nil else{throw AuxFreshBootstrapPolicyError.policy}
        if !policy.contents.includesPdf {
            // v9 remains main-only. v10 explicitly opts into exactly two pinned
            // builtins; Node --no-addons remains set in both modes.
            let final=try authenticatedBase(preparing:false)
            guard final.policySha256==policy.policySha256,final.bundlePath==policy.bundlePath,
                  final.hostCdHash==policy.hostCdHash else{throw AuxFreshBootstrapPolicyError.identity}
            return
        }
#endif
        // Retain and recheck every canonical namespace entry and exact image
        // around dlopen. Ordinary mode uses the selected standard-profile
        // boundary: unrelated same-UID writers are outside its guarantee;
        // Aux child writers deny this app and fixed output facades reject it.
        // Historical nonordinary mode retains its stronger root-only custody.
        guard geteuid() != 0 else{throw AuxFreshBootstrapPolicyError.path}
        var custody=[Int32](),entries=[(Int32,String,Int32)]()
        defer{for fd in custody.reversed(){close(fd)}}
        var resources=["Contents/Resources/native/aux-pdf.node","Contents/Resources/native/aux-macos-utilities.node"]
        if let pty=policy.contents.ptyArtifacts {resources += [pty.module.relativePath,pty.helper.relativePath]}
        for relative in resources {
            let path=policy.bundlePath+"/"+relative
            guard try canonical(path)==path else{throw AuxFreshBootstrapPolicyError.path}
            var parent=open("/",O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC)
            guard parent>=0 else{throw AuxFreshBootstrapPolicyError.path}
            custody.append(parent)
            let root=try imageCustodyMetadata(parent,directory:true)
#if !AUX_BROWSER_ONLY_NATIVE_STARTUP
            guard root.st_uid==0 else{throw AuxFreshBootstrapPolicyError.path}
#endif
            guard !custodyWritable(root) else{throw AuxFreshBootstrapPolicyError.path}
            let components=path.dropFirst().split(separator:"/",omittingEmptySubsequences:false).map(String.init)
            for (index,name) in components.enumerated() {
                let directory=index != components.count-1
                let fd=openat(parent,name,O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK|(directory ? O_DIRECTORY:0))
                guard fd>=0 else{throw AuxFreshBootstrapPolicyError.path}
                custody.append(fd)
                let item=try imageCustodyMetadata(fd,directory:directory,maximumSize:32*1024*1024)
#if !AUX_BROWSER_ONLY_NATIVE_STARTUP
                guard item.st_uid==0 else{throw AuxFreshBootstrapPolicyError.path}
#endif
                guard !custodyWritable(item) else{throw AuxFreshBootstrapPolicyError.path}
                try sameEntry(parent,name,fd);entries.append((parent,name,fd));parent=fd
            }
        }
        func revalidateCustody()throws {
            guard geteuid() != 0 else{throw AuxFreshBootstrapPolicyError.path}
            for (parent,name,fd) in entries {
                var value=stat();guard fstat(fd,&value)==0,!custodyWritable(value) else{throw AuxFreshBootstrapPolicyError.path}
#if !AUX_BROWSER_ONLY_NATIVE_STARTUP
                guard value.st_uid==0 else{throw AuxFreshBootstrapPolicyError.path}
#endif
                _ = try imageCustodyMetadata(fd,directory:value.st_mode & mode_t(S_IFMT)==mode_t(S_IFDIR),maximumSize:32*1024*1024)
                try sameEntry(parent,name,fd)
            }
        }
        try revalidateCustody()
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
        let currentCode=try currentOrdinaryCode()
        let requirement=currentCode.requirement
        let ownStatic=currentCode.code
#else
        let requirement=try requirement()
        var own:SecCode?;let ownStatus=SecCodeCopySelf([],&own)
        guard ownStatus==errSecSuccess,let own else{throw AuxFreshBootstrapPolicyError.signature(ownStatus)}
        var ownStatic:SecStaticCode?;let copyStatus=SecCodeCopyStaticCode(own,[],&ownStatic)
        guard copyStatus==errSecSuccess,let ownStatic else{throw AuxFreshBootstrapPolicyError.signature(copyStatus)}
#endif
        let moduleSpecs=[(leaf:"aux-pdf.node",identifier:AuxFreshBootstrapPdfIdentity.identifier,bytes:policy.contents.pdfBytes),
                         (leaf:"aux-macos-utilities.node",identifier:AuxFreshBootstrapMacUtilitiesIdentity.identifier,bytes:AuxFreshBootstrapMacUtilitiesIdentity.installedBytes(bundle:policy.bundlePath))]
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
        // Verify both pinned native modules in parallel using read-only mmap + hardware
        // CC_SHA256, overlapping signature validation with byte hashing while keeping
        // every custody, seal, and pinned-digest check intact.
        struct VerifiedModule {
            let path:String
            let binding:OrdinaryFileBinding
            let digest:String
            let code:SecStaticCode
        }
        let sealLock=NSLock()
        let resultLock=NSLock()
        var results=[Result<VerifiedModule,Error>?](repeating:nil,count:moduleSpecs.count)
        let verifyGroup=DispatchGroup()
        let verifyQueue=DispatchQueue.global(qos:.userInitiated)
        for (index,spec) in moduleSpecs.enumerated() {
            verifyGroup.enter()
            verifyQueue.async {
                defer{verifyGroup.leave()}
                let path=policy.bundlePath+"/Contents/Resources/native/"+spec.leaf
                do {
                    let binding=try OrdinaryFileBinding(path)
                    // Run SecStaticCodeCheckValidity concurrently with mmap + CC_SHA256 + bundle seal check.
                    let sigGroup=DispatchGroup()
                    var sigResult:Result<SecStaticCode,Error>?
                    var sigJoined=false
                    sigGroup.enter()
                    verifyQueue.async {
                        defer{sigGroup.leave()}
                        do {
                            var code:SecStaticCode?
                            let created=SecStaticCodeCreateWithPath(URL(fileURLWithPath:path) as CFURL,[],&code)
                            guard created==errSecSuccess,let code else{throw AuxFreshBootstrapPolicyError.signature(created)}
                            let validity=SecStaticCodeCheckValidity(code,flags,requirement)
                            guard validity==errSecSuccess else{throw AuxFreshBootstrapPolicyError.signature(validity)}
                            let captured=try signature(signingInfo(code))
                            if spec.identifier==AuxFreshBootstrapPdfIdentity.identifier{try validateCapturedFreshBootstrapPdfSignature(captured)}
                            else{try validateCapturedFreshBootstrapMacUtilitySignature(captured)}
                            sigResult = .success(code)
                        } catch { sigResult = .failure(error) }
                    }
                    defer { if !sigJoined { sigGroup.wait() } }
                    let digest=try withMappedModule(bundle:policy.bundlePath,expectedBytes:spec.bytes,leaf:spec.leaf) { base,count,digest in
                        if spec.identifier==AuxFreshBootstrapPdfIdentity.identifier{try validateCapturedFreshBootstrapPdfBytes(sha256:digest,bytes:spec.bytes,policy:policy.contents)}
                        else{try validateCapturedFreshBootstrapMacUtilityBytes(sha256:digest,bytes:spec.bytes,policy:policy.contents)}
                        // Exact module bytes are already pinned and independently signed.
                        // The containing bundle seal must also authenticate those bytes.
                        guard let cfData=CFDataCreateWithBytesNoCopy(kCFAllocatorDefault,base.assumingMemoryBound(to:UInt8.self),count,kCFAllocatorNull) else{throw AuxFreshBootstrapPolicyError.image}
                        let sealed:OSStatus=withExtendedLifetime(cfData) {
                            sealLock.lock();defer{sealLock.unlock()}
                            return SecCodeValidateFileResource(ownStatic,("Resources/native/"+spec.leaf) as CFString,cfData,[])
                        }
                        guard sealed==errSecSuccess else{throw AuxFreshBootstrapPolicyError.signature(sealed)}
                        return digest
                    }
                    sigGroup.wait();sigJoined=true
                    let code:SecStaticCode
                    switch sigResult {
                    case .success(let verifiedCode): code=verifiedCode
                    case .failure(let error): throw error
                    case nil: throw AuxFreshBootstrapPolicyError.image
                    }
                    try binding.revalidate()
                    resultLock.lock();results[index] = .success(VerifiedModule(path:path,binding:binding,digest:digest,code:code));resultLock.unlock()
                } catch {
                    resultLock.lock();results[index] = .failure(error);resultLock.unlock()
                }
            }
        }
        verifyGroup.wait()
        var verified=[VerifiedModule]();verified.reserveCapacity(moduleSpecs.count)
        for entry in results {
            switch entry {
            case .success(let item): verified.append(item)
            case .failure(let error): throw error
            case nil: throw AuxFreshBootstrapPolicyError.image
            }
        }
        for item in verified {
            let retained=OrdinaryModule(binding:item.binding,digest:item.digest)
            retained.code=item.code
            ordinaryCodeLock.lock();ordinaryModules[item.path]=retained;ordinaryCodeLock.unlock()
            try revalidateCustody()
            guard let handle=dlopen(item.path,RTLD_NOW|RTLD_LOCAL)else{throw AuxFreshBootstrapPolicyError.image}
            // Never dlclose an image whose constructors/threads may have run.
            auxImagePreparationLock.lock();auxPreparedImageHandles.append(handle);auxImagePreparationLock.unlock()
            try item.binding.revalidate()
            try revalidateCustody()
        }
#else
        for (leaf,identifier,bytes) in moduleSpecs {
            let path=policy.bundlePath+"/Contents/Resources/native/"+leaf
            let digest=try withMappedModule(bundle:policy.bundlePath,expectedBytes:bytes,leaf:leaf) { base,count,digest in
                if identifier==AuxFreshBootstrapPdfIdentity.identifier{try validateCapturedFreshBootstrapPdfBytes(sha256:digest,bytes:bytes,policy:policy.contents)}
                else{try validateCapturedFreshBootstrapMacUtilityBytes(sha256:digest,bytes:bytes,policy:policy.contents)}
                guard let cfData=CFDataCreateWithBytesNoCopy(kCFAllocatorDefault,base.assumingMemoryBound(to:UInt8.self),count,kCFAllocatorNull) else{throw AuxFreshBootstrapPolicyError.image}
                let sealed:OSStatus=withExtendedLifetime(cfData) {
                    SecCodeValidateFileResource(ownStatic,("Resources/native/"+leaf) as CFString,cfData,[])
                }
                guard sealed==errSecSuccess else{throw AuxFreshBootstrapPolicyError.signature(sealed)}
                return digest
            }
            var code:SecStaticCode?;let created=SecStaticCodeCreateWithPath(URL(fileURLWithPath:path) as CFURL,[],&code)
            guard created==errSecSuccess,let code else{throw AuxFreshBootstrapPolicyError.signature(created)}
            let validity=SecStaticCodeCheckValidity(code,flags,requirement)
            guard validity==errSecSuccess else{throw AuxFreshBootstrapPolicyError.signature(validity)}
            let captured=try signature(signingInfo(code))
            if identifier==AuxFreshBootstrapPdfIdentity.identifier{try validateCapturedFreshBootstrapPdfSignature(captured)}
            else{try validateCapturedFreshBootstrapMacUtilitySignature(captured)}
            _ = try authenticatedBase(preparing:true)
            try revalidateCustody()
            guard let handle=dlopen(path,RTLD_NOW|RTLD_LOCAL)else{throw AuxFreshBootstrapPolicyError.image}
            // Never dlclose an image whose constructors/threads may have run.
            auxImagePreparationLock.lock();auxPreparedImageHandles.append(handle);auxImagePreparationLock.unlock()
            guard try nativeModuleDigest(bundle:policy.bundlePath,expectedBytes:bytes,leaf:leaf)==digest else{throw AuxFreshBootstrapPolicyError.image}
            _ = try authenticatedBase(preparing:true)
            try revalidateCustody()
        }
#endif
        if let pty=policy.contents.ptyArtifacts {
            // Frozen utils.loadNativeModule tries these before its prebuild.
            // Refuse their existence before Node can load any constructor.
            for relative in ["build/Release/pty.node","build/Debug/pty.node"] {
                var item=stat();errno=0
                guard lstat(policy.bundlePath+"/Contents/Resources/native/node-pty/"+relative,&item) != 0,errno==ENOENT else{throw AuxFreshBootstrapPolicyError.path}
            }
            // The helper is authenticated as a separate executable resource;
            // it is never dlopened or represented as an owned running child.
            for (artifact,helper) in [(pty.helper,true),(pty.module,false)] {
                let bytes=try ptyResource(bundle:policy.bundlePath,artifact:artifact,executable:helper)
                let path=policy.bundlePath+"/"+artifact.relativePath
                var code:SecStaticCode?;let created=SecStaticCodeCreateWithPath(URL(fileURLWithPath:path) as CFURL,[],&code)
                guard created==errSecSuccess,let code else{throw AuxFreshBootstrapPolicyError.signature(created)}
                let valid=SecStaticCodeCheckValidity(code,flags,requirement)
                guard valid==errSecSuccess else{throw AuxFreshBootstrapPolicyError.signature(valid)}
                try validateCapturedFreshBootstrapPtySignature(signature(signingInfo(code)),artifact:artifact)
                let relative=String(artifact.relativePath.dropFirst("Contents/".count))
                let sealed=SecCodeValidateFileResource(ownStatic,relative as CFString,bytes as CFData,[])
                guard sealed==errSecSuccess else{throw AuxFreshBootstrapPolicyError.signature(sealed)}
                _ = try authenticatedBase(preparing:true)
                try revalidateCustody()
                if !helper {
                    guard let handle=dlopen(path,RTLD_NOW|RTLD_LOCAL)else{throw AuxFreshBootstrapPolicyError.image}
                    auxImagePreparationLock.lock();auxPreparedImageHandles.append(handle);auxImagePreparationLock.unlock()
                    // Lookup only: real Node subsequently initializes exports
                    // for each Environment via its normal Node-API loader.
                    for name in ["napi_register_module_v1","node_api_module_get_api_version_v1"] {
                        guard let symbol=dlsym(handle,name)else{throw AuxFreshBootstrapPolicyError.image}
                        var info=Dl_info();guard dladdr(symbol,&info) != 0,let raw=info.dli_fname,String(cString:raw)==path else{throw AuxFreshBootstrapPolicyError.image}
                    }
                }
                _ = try ptyResource(bundle:policy.bundlePath,artifact:artifact,executable:helper)
            }
        }
        try revalidateCustody()
        let final=try load()
        guard final.policySha256==policy.policySha256,final.bundlePath==policy.bundlePath,final.hostCdHash==policy.hostCdHash else{throw AuxFreshBootstrapPolicyError.identity}
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
        let retained=try [AuxFreshBootstrapPdfIdentity.relativePath,AuxFreshBootstrapMacUtilitiesIdentity.relativePath].map {
            try OrdinaryFileBinding(policy.bundlePath+"/"+$0)
        }
        for image in retained{try image.revalidate()}
        ordinaryCodeLock.lock();ordinaryFixedImages=retained;ordinaryCodeLock.unlock()
#endif
            }catch {
            auxFreshPolicyDiagnostic(diagnosticStage,error)
            throw error
        }
    }
}
@_cdecl("AuxPrepareSealedNativeDaemonImages")
func AuxPrepareSealedNativeDaemonImages()->Int32 {
    guard getpid()==auxImagePreparationProcess else{return -1}
    auxImagePreparationLock.lock()
    if auxImagePreparationStarted {let status:Int32=auxImagePreparationComplete ? 0:-1;auxImagePreparationLock.unlock();return status}
    auxImagePreparationStarted=true;auxImagePreparationLock.unlock()
    do{try AuxSignedFreshBootstrapPolicyLoader.prepareEmbeddedImages();auxImagePreparationLock.lock();auxImagePreparationComplete=true;auxImagePreparationLock.unlock();return 0}catch{auxFreshPolicyDiagnostic(.prepareEmbeddedImages,error);return -1}
}

// Exact finite resource reader shared by full image validation/preparation.
// It never launches the helper, calls a Node initializer or changes file mode.
extension AuxSignedFreshBootstrapPolicyLoader {
    fileprivate static func ptyResource(bundle:String,artifact:AuxFreshBootstrapPtyArtifact,executable:Bool)throws->Data {
        guard [AuxFreshBootstrapPtyArtifacts.modulePath,AuxFreshBootstrapPtyArtifacts.helperPath].contains(artifact.relativePath),
              executable==(artifact.relativePath==AuxFreshBootstrapPtyArtifacts.helperPath),try canonical(bundle)==bundle else{throw AuxFreshBootstrapPolicyError.path}
        var held=[Int32](),entries=[(Int32,String,Int32)]();defer{for fd in held.reversed(){close(fd)}}
        var parent=open(bundle,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC)
        guard parent>=0 else{throw AuxFreshBootstrapPolicyError.path};held.append(parent);_ = try metadata(parent,directory:true)
        let parts=artifact.relativePath.split(separator:"/").map(String.init)
        for (index,name) in parts.enumerated() {
            let directory=index != parts.count-1
            let fd=openat(parent,name,O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK|(directory ? O_DIRECTORY:0))
            guard fd>=0 else{throw AuxFreshBootstrapPolicyError.path};held.append(fd)
            _ = try metadata(fd,directory:directory,maximumSize:Int64(artifact.bytes));try sameEntry(parent,name,fd)
            entries.append((parent,name,fd));parent=fd
        }
        let before=try metadata(parent,directory:false,maximumSize:Int64(artifact.bytes))
        guard before.st_size==Int64(artifact.bytes),!executable || before.st_mode & 0o111 != 0 else{throw AuxFreshBootstrapPolicyError.path}
        var bytes=[UInt8](repeating:0,count:artifact.bytes),offset=0
        while offset<bytes.count {let count=bytes.count-offset;let read=bytes.withUnsafeMutableBytes{Darwin.read(parent,$0.baseAddress!.advanced(by:offset),count)};if read<0 && errno==EINTR{continue};guard read>0 else{throw AuxFreshBootstrapPolicyError.resource};offset += read}
        let after=try metadata(parent,directory:false,maximumSize:Int64(artifact.bytes))
        guard before.st_size==after.st_size,before.st_mtimespec.tv_sec==after.st_mtimespec.tv_sec,before.st_mtimespec.tv_nsec==after.st_mtimespec.tv_nsec,before.st_ctimespec.tv_sec==after.st_ctimespec.tv_sec,before.st_ctimespec.tv_nsec==after.st_ctimespec.tv_nsec else{throw AuxFreshBootstrapPolicyError.resource}
        for (fd,name,child) in entries {try sameEntry(fd,name,child)}
        // Exact thin little-endian arm64 Mach-O and finite execution role.
        guard bytes.count>=32,Array(bytes[0..<8])==[0xcf,0xfa,0xed,0xfe,0x0c,0x00,0x00,0x01],
              Array(bytes[12..<16])==(executable ? [2,0,0,0]:[8,0,0,0]) else{throw AuxFreshBootstrapPolicyError.image}
        let data=Data(bytes);guard freshBootstrapDigest(data)==artifact.sha256 else{throw AuxFreshBootstrapPolicyError.image}
        return data
    }
}

// Native-only fixed helper capability. No policy/path/hash/role is supplied by
// Node or C++; the fully authenticated running daemon policy is its only input.
fileprivate final class AuxAuthenticatedPtyHelper {
    let policy: AuxAuthenticatedFreshBootstrapPolicy
    let path: String
    let descriptors: [Int32]
    let entries: [(Int32, String, Int32, stat)]
    init(policy: AuxAuthenticatedFreshBootstrapPolicy, path: String,
         descriptors: [Int32], entries: [(Int32, String, Int32, stat)]) {
        self.policy = policy; self.path = path
        self.descriptors = descriptors; self.entries = entries
    }
    deinit {
        // An inherited capability must not close a reused child descriptor.
        if getpid() == auxImagePreparationProcess {
            for descriptor in descriptors.reversed() { close(descriptor) }
        }
    }
}
extension AuxSignedFreshBootstrapPolicyLoader {
    fileprivate static func capturePtyHelper() throws -> AuxAuthenticatedPtyHelper {
        let policy = try load()
        guard geteuid() != 0, policy.contents.embeddedDaemon,
              policy.contents.role == .daemon,
              let artifacts = policy.contents.ptyArtifacts else { throw AuxFreshBootstrapPolicyError.policy }
        let path = policy.bundlePath + "/" + artifacts.helper.relativePath
        guard try canonical(path) == path else { throw AuxFreshBootstrapPolicyError.path }
        var descriptors = [Int32]()
        var entries: [(Int32, String, Int32, stat)] = []
        var transferred = false
        defer { if !transferred { for fd in descriptors.reversed() { close(fd) } } }
        var parent = open("/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard parent >= 0 else { throw AuxFreshBootstrapPolicyError.path }
        descriptors.append(parent)
        let root = try metadata(parent, directory: true)
        guard root.st_uid == 0 else { throw AuxFreshBootstrapPolicyError.path }
        entries.append((-1, "", parent, root))
        let components = path.dropFirst().split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        for (index, name) in components.enumerated() {
            let directory = index != components.count - 1
            let descriptor = openat(parent, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK | (directory ? O_DIRECTORY : 0))
            guard descriptor >= 0 else { throw AuxFreshBootstrapPolicyError.path }
            descriptors.append(descriptor)
            let captured = try metadata(descriptor, directory: directory, maximumSize: Int64(artifacts.helper.bytes))
            guard captured.st_uid == 0 else { throw AuxFreshBootstrapPolicyError.path }
            try sameEntry(parent, name, descriptor)
            entries.append((parent, name, descriptor, captured)); parent = descriptor
        }
        let capability = AuxAuthenticatedPtyHelper(policy: policy, path: path, descriptors: descriptors, entries: entries)
        // Ownership transfers before throwing validation so exactly one owner
        // closes the complete chain on every error path.
        transferred = true
        try revalidatePtyHelper(capability)
        return capability
    }
    fileprivate static func revalidatePtyHelper(_ helper: AuxAuthenticatedPtyHelper) throws {
        guard getpid() == auxImagePreparationProcess, geteuid() != 0 else { throw AuxFreshBootstrapPolicyError.identity }
        let current = try load()
        guard current.contents.embeddedDaemon, current.contents.role == .daemon,
              current.policySha256 == helper.policy.policySha256,
              current.hostCdHash == helper.policy.hostCdHash,
              current.bundlePath == helper.policy.bundlePath,
              let artifacts = current.contents.ptyArtifacts,
              helper.path == current.bundlePath + "/" + artifacts.helper.relativePath else { throw AuxFreshBootstrapPolicyError.identity }
        func namespace() throws {
            guard let root = helper.entries.first else { throw AuxFreshBootstrapPolicyError.path }
            let actualRoot = open("/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            guard actualRoot >= 0 else { throw AuxFreshBootstrapPolicyError.path }
            defer { close(actualRoot) }
            let actualRootMetadata = try metadata(actualRoot, directory: true)
            guard actualRootMetadata.st_dev == root.3.st_dev,
                  actualRootMetadata.st_ino == root.3.st_ino else { throw AuxFreshBootstrapPolicyError.path }
            for (parent, name, descriptor, original) in helper.entries {
                let directory = original.st_mode & mode_t(S_IFMT) == mode_t(S_IFDIR)
                let now = try metadata(descriptor, directory: directory, maximumSize: Int64(artifacts.helper.bytes))
                guard now.st_uid == 0, now.st_dev == original.st_dev, now.st_ino == original.st_ino,
                      now.st_mode == original.st_mode, now.st_gid == original.st_gid else { throw AuxFreshBootstrapPolicyError.path }
                if parent >= 0 { try sameEntry(parent, name, descriptor) }
                if !directory {
                    guard now.st_size == original.st_size, now.st_nlink == original.st_nlink,
                          now.st_mtimespec.tv_sec == original.st_mtimespec.tv_sec,
                          now.st_mtimespec.tv_nsec == original.st_mtimespec.tv_nsec,
                          now.st_ctimespec.tv_sec == original.st_ctimespec.tv_sec,
                          now.st_ctimespec.tv_nsec == original.st_ctimespec.tv_nsec else { throw AuxFreshBootstrapPolicyError.path }
                }
            }
        }
        try namespace()
        let bytes = try ptyResource(bundle: current.bundlePath, artifact: artifacts.helper, executable: true)
        var code: SecStaticCode?
        let created = SecStaticCodeCreateWithPath(URL(fileURLWithPath: helper.path) as CFURL, [], &code)
        guard created == errSecSuccess, let code else { throw AuxFreshBootstrapPolicyError.signature(created) }
        let valid = SecStaticCodeCheckValidity(code, flags, try requirement())
        guard valid == errSecSuccess else { throw AuxFreshBootstrapPolicyError.signature(valid) }
        try validateCapturedFreshBootstrapPtySignature(signature(signingInfo(code)), artifact: artifacts.helper)
        var own: SecCode?, ownStatic: SecStaticCode?
        let copied = SecCodeCopySelf([], &own)
        guard copied == errSecSuccess, let own else { throw AuxFreshBootstrapPolicyError.signature(copied) }
        let staticStatus = SecCodeCopyStaticCode(own, [], &ownStatic)
        guard staticStatus == errSecSuccess, let ownStatic else { throw AuxFreshBootstrapPolicyError.signature(staticStatus) }
        let relative = String(artifacts.helper.relativePath.dropFirst("Contents/".count))
        let sealed = SecCodeValidateFileResource(ownStatic, relative as CFString, bytes as CFData, [])
        guard sealed == errSecSuccess else { throw AuxFreshBootstrapPolicyError.signature(sealed) }
        try namespace()
        let final = try load()
        guard final.policySha256 == current.policySha256, final.hostCdHash == current.hostCdHash,
              final.bundlePath == current.bundlePath else { throw AuxFreshBootstrapPolicyError.identity }
    }
}

// Never-reused registry IDs avoid dereferencing caller-supplied pointers or
// accepting a stale allocation address as a new capability. Security and FD
// validation run outside this mutex with a locally retained strong reference.
private let auxPtyHelperLock = NSLock()
private var auxPtyHelpers = [UInt: AuxAuthenticatedPtyHelper]()
private var auxPtyHelperNext: UInt = 1
private func auxCapturedPtyHelper(_ opaque: UnsafeMutableRawPointer?) -> AuxAuthenticatedPtyHelper? {
    guard getpid() == auxImagePreparationProcess, let opaque else { return nil }
    auxPtyHelperLock.lock(); defer { auxPtyHelperLock.unlock() }
    return auxPtyHelpers[UInt(bitPattern: opaque)]
}
@_cdecl("AuxCaptureAuthenticatedPtyHelper")
func AuxCaptureAuthenticatedPtyHelper(_ output: UnsafeMutablePointer<UnsafeMutableRawPointer?>?) -> Int32 {
    guard getpid() == auxImagePreparationProcess, let output else { return -1 }
    output.pointee = nil
    auxImagePreparationLock.lock(); let prepared = auxImagePreparationComplete; auxImagePreparationLock.unlock()
    guard prepared else { return -1 }
    do {
        let helper = try AuxSignedFreshBootstrapPolicyLoader.capturePtyHelper()
        auxPtyHelperLock.lock(); defer { auxPtyHelperLock.unlock() }
        guard auxPtyHelperNext < UInt.max, let opaque = UnsafeMutableRawPointer(bitPattern: auxPtyHelperNext) else { return -1 }
        auxPtyHelpers[auxPtyHelperNext] = helper; auxPtyHelperNext += 1
        output.pointee = opaque; return 0
    } catch { return -1 }
}
@_cdecl("AuxAuthenticatedPtyHelperRevalidate")
func AuxAuthenticatedPtyHelperRevalidate(_ opaque: UnsafeMutableRawPointer?) -> Int32 {
    guard let helper = auxCapturedPtyHelper(opaque) else { return -1 }
    do { try AuxSignedFreshBootstrapPolicyLoader.revalidatePtyHelper(helper); return 0 } catch { return -1 }
}
@_cdecl("AuxAuthenticatedPtyHelperCopyPath")
func AuxAuthenticatedPtyHelperCopyPath(_ opaque: UnsafeMutableRawPointer?, _ output: UnsafeMutablePointer<CChar>?,
                                     _ capacity: UInt32, _ count: UnsafeMutablePointer<UInt32>?) -> Int32 {
    guard getpid() == auxImagePreparationProcess, let count else { return -1 }
    count.pointee = 0
    guard let output, capacity > 0, capacity <= 4096, let helper = auxCapturedPtyHelper(opaque) else { return -1 }
    output.pointee = 0
    do {
        try AuxSignedFreshBootstrapPolicyLoader.revalidatePtyHelper(helper)
        let bytes = helper.path.utf8CString
        guard bytes.count <= Int(capacity), bytes.count <= 4096 else { return -1 }
        for index in bytes.indices { output[index] = bytes[index] }
        count.pointee = UInt32(bytes.count); return 0
    } catch { return -1 }
}
@_cdecl("AuxAuthenticatedPtyHelperRelease")
func AuxAuthenticatedPtyHelperRelease(_ opaque: UnsafeMutableRawPointer?) {
    guard getpid() == auxImagePreparationProcess, let opaque else { return }
    auxPtyHelperLock.lock()
    let helper = auxPtyHelpers.removeValue(forKey: UInt(bitPattern: opaque))
    auxPtyHelperLock.unlock()
    withExtendedLifetime(helper) {}
}

// Native-only containment metadata producer. No JavaScript/environment path,
// caller policy or status receipt can select a protected directory.
extension AuxSignedFreshBootstrapPolicyLoader {
    fileprivate static func execPrivateParent() throws -> String {
        let policy = try load()
        guard policy.contents.role == .daemon, policy.contents.embeddedDaemon,
              policy.contents.includesRebuiltPtyModule else { throw AuxFreshBootstrapPolicyError.policy }
        return try authenticatedPrivateParent(policy)
    }
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
    fileprivate static func memoryControlParent() throws -> String {
        let policy = try load()
        guard policy.contents.role == .daemon, policy.contents.embeddedDaemon,
              let location = policy.contents.nativeUserLocation,
              policy.contents.canonicalPrivateParent == location.controlRoot else {
            throw AuxFreshBootstrapPolicyError.policy
        }
        return try authenticatedPrivateParent(policy)
    }
#endif
    private static func authenticatedPrivateParent(_ policy: AuxAuthenticatedFreshBootstrapPolicy) throws -> String {
        let path = policy.contents.canonicalPrivateParent
        guard try canonical(path) == path else { throw AuxFreshBootstrapPolicyError.path }
        let fd = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        guard fd >= 0 else { throw AuxFreshBootstrapPolicyError.path }
        defer { close(fd) }
        let held = try metadata(fd, directory: true, privateDirectory: true)
        func sameParent() throws {
            let now = try metadata(fd, directory: true, privateDirectory: true)
            var entry = stat()
            guard lstat(path, &entry) == 0, entry.st_dev == held.st_dev,
                  entry.st_ino == held.st_ino, now.st_dev == held.st_dev,
                  now.st_ino == held.st_ino, try canonical(path) == path else {
                throw AuxFreshBootstrapPolicyError.path
            }
        }
        try sameParent()
        try policy.revalidateCurrentIdentity()
        try sameParent()
        return path
    }
}
// Only the finite memory owner calls this metadata producer. It grants no exec,
// PTY, account or path-selection capability; the actual owner brackets its use.
@_cdecl("AuxCopyAuthenticatedMemoryControlParent")
func AuxCopyAuthenticatedMemoryControlParent(_ output: UnsafeMutablePointer<CChar>?,
                                            _ capacity: UInt32,
                                            _ count: UnsafeMutablePointer<UInt32>?) -> Int32 {
    guard getpid() == auxImagePreparationProcess, let count else { return -1 }
    count.pointee = 0
    guard let output, capacity > 1, capacity <= 4096 else { return -1 }
    output.pointee = 0
#if AUX_BROWSER_ONLY_NATIVE_STARTUP
    auxImagePreparationLock.lock(); let prepared = auxImagePreparationComplete; auxImagePreparationLock.unlock()
    guard prepared else { return -1 }
    do {
        let bytes = try AuxSignedFreshBootstrapPolicyLoader.memoryControlParent().utf8CString
        guard bytes.count > 1, bytes.count <= Int(capacity), bytes.count <= 4096 else { return -1 }
        for index in bytes.indices { output[index] = bytes[index] }
        count.pointee = UInt32(bytes.count)
        return 0
    } catch { return -1 }
#else
    return -1
#endif
}
@_cdecl("AuxCopyAuthenticatedExecPrivateParent")
func AuxCopyAuthenticatedExecPrivateParent(_ output: UnsafeMutablePointer<CChar>?,
                                         _ capacity: UInt32,
                                         _ count: UnsafeMutablePointer<UInt32>?) -> Int32 {
    guard getpid() == auxImagePreparationProcess, let count else { return -1 }
    count.pointee = 0
    guard let output, capacity > 1, capacity <= 4096 else { return -1 }
    output.pointee = 0
    auxImagePreparationLock.lock(); let prepared = auxImagePreparationComplete; auxImagePreparationLock.unlock()
    guard prepared else { return -1 }
    do {
        let bytes = try AuxSignedFreshBootstrapPolicyLoader.execPrivateParent().utf8CString
        guard bytes.count > 1, bytes.count <= Int(capacity), bytes.count <= 4096 else { return -1 }
        for index in bytes.indices { output[index] = bytes[index] }
        count.pointee = UInt32(bytes.count)
        return 0
    } catch { return -1 }
}
