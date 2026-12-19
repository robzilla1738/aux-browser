// Account-bound CSK publication and permanent deleted-owner revocation.
import Foundation
import CryptoKit
import Security
import Darwin

enum AuxCskPublication:String { case stored,same,conflict,unsupported }
enum AuxCskRevocation:String { case revoked,conflict,unsupported }
enum AuxAccountsCskError:Error { case unavailable }
final class AuxAccountsCskCoordinator {
    private let process=getpid()
    private let callbackDirectoryKey="aux.memory.registry-directory."+UUID().uuidString
    private let retainedHomeFD:Int32?
    private let home:String
    private let review:ReviewedAuxSecureStoreScope
    private let installation:AuxInstallationCommandCore
    private let boundary:AuxSecureStoreBoundary
    init(home:String,review:ReviewedAuxSecureStoreScope,installation:AuxInstallationCommandCore,boundary:AuxSecureStoreBoundary,retainedHomeDescriptor:Int32? = nil)throws {
        guard home.hasPrefix("/"),!home.utf8.contains(0),
              SHA256.hash(data:Data(home.utf8)).map({String(format:"%02x",$0)}).joined()==review.scope else{throw AuxAccountsCskError.unavailable}
        if let retainedHomeDescriptor {
            let fd=fcntl(retainedHomeDescriptor,F_DUPFD_CLOEXEC,0)
            guard fd>=0 else{throw AuxAccountsCskError.unavailable}
            do{try Self.requireRetainedHome(home,fd:fd)}catch{close(fd);throw error}
            retainedHomeFD=fd
        }else{retainedHomeFD=nil}
        self.home=home;self.review=review;self.installation=installation;self.boundary=boundary
    }
    deinit{if let retainedHomeFD{close(retainedHomeFD)}}
    private static func requireRetainedHome(_ home:String,fd:Int32)throws {
        guard let canonical=realpath(home,nil)else{throw AuxAccountsCskError.unavailable}
        defer{free(canonical)}
        var held=stat(),entry=stat()
        guard String(cString:canonical)==home,fstat(fd,&held)==0,lstat(home,&entry)==0,
              held.st_dev==entry.st_dev,held.st_ino==entry.st_ino,
              (held.st_mode&S_IFMT)==S_IFDIR,held.st_uid==geteuid(),held.st_mode&0o7777==0o700 else{throw AuxAccountsCskError.unavailable}
        errno=0
        let acl=acl_get_fd_np(fd,ACL_TYPE_EXTENDED)
        if acl==nil && errno==ENOENT{return}
        guard let acl else{throw AuxAccountsCskError.unavailable};defer{acl_free(UnsafeMutableRawPointer(acl))}
        guard auxDenyOnlyACL(acl) else{throw AuxAccountsCskError.unavailable}
    }
    // Whole synchronous callback executes under the actual OS lock AND caller's
    // owned dispatcher lease. Never release it between JSON read and write.
    func withAccountRegistryLock<T>(_ body:()throws->T)throws->T {
        try withDirectoryLock{directory in
            guard Thread.current.threadDictionary[callbackDirectoryKey]==nil else{throw AuxAccountsCskError.unavailable}
            Thread.current.threadDictionary[callbackDirectoryKey]=NSNumber(value:directory)
            defer{Thread.current.threadDictionary.removeObject(forKey:callbackDirectoryKey)}
            return try body()
        }
    }
    private func withMemoryRegistryDirectory<T>(_ body:(Int32)throws->T)throws->T {
        guard getpid()==process else{throw AuxAccountsCskError.unavailable}
        if let held=Thread.current.threadDictionary[callbackDirectoryKey] as? NSNumber {
            let directory=held.int32Value
            try Self.requireRetainedHome(home,fd:directory)
            return try body(directory) // Actual synchronous owner still holds its persistent flock.
        }
        return try withDirectoryLock(body)
    }
    private func withDirectoryLock<T>(_ body:(Int32)throws->T)throws->T {
        guard getpid()==process else{throw AuxAccountsCskError.unavailable}
        let directory:Int32
        if let retainedHomeFD {
            try Self.requireRetainedHome(home,fd:retainedHomeFD)
            directory=fcntl(retainedHomeFD,F_DUPFD_CLOEXEC,0)
        }else{directory=open(home,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC)}
        guard directory>=0 else{throw AuxAccountsCskError.unavailable};defer{close(directory)}
        var parent=stat();guard fstat(directory,&parent)==0,parent.st_uid==geteuid(),parent.st_mode & 0o077==0 else{throw AuxAccountsCskError.unavailable}
        let fd=openat(directory,".aux-accounts-csk.lock",O_CREAT|O_RDWR|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK,0o600)
        guard fd>=0 else{throw AuxAccountsCskError.unavailable};defer{close(fd)}
        var metadata=stat();guard fstat(fd,&metadata)==0,(metadata.st_mode&S_IFMT)==S_IFREG,metadata.st_uid==geteuid(),metadata.st_nlink==1,metadata.st_mode&0o077==0 else{throw AuxAccountsCskError.unavailable}
        var acquired=false
        for _ in 0..<200 {
            if flock(fd,LOCK_EX|LOCK_NB)==0{acquired=true;break}
            guard errno==EWOULDBLOCK || errno==EAGAIN else{throw AuxAccountsCskError.unavailable}
#if AUX_RETAINED_ACCOUNT_FD_FIXTURE
            AuxRetainedAccountFDTestHooks.observedContention?()
#endif
            usleep(5_000)
        }
        guard acquired else{throw AuxAccountsCskError.unavailable};defer{_ = flock(fd,LOCK_UN)}
        // The lock wait can outlive a pathname replacement. Keep operations on
        // the retained owner only while that owner still occupies its exact path.
        if let retainedHomeFD{try Self.requireRetainedHome(home,fd:retainedHomeFD)}
        var entry=stat();guard fstatat(directory,".aux-accounts-csk.lock",&entry,AT_SYMLINK_NOFOLLOW)==0,entry.st_dev==metadata.st_dev,entry.st_ino==metadata.st_ino else{throw AuxAccountsCskError.unavailable}
        return try body(directory) // The persistent lock inode is NEVER unlinked/replaced.
    }
    private func integer(_ value:Any?)->Int64? {
        guard let n=value as? NSNumber,CFGetTypeID(n) != CFBooleanGetTypeID(),n.doubleValue>=0,n.doubleValue<=9_007_199_254_740_991,n.doubleValue.rounded()==n.doubleValue else{return nil};return n.int64Value
    }
    private func registry(directory:Int32)throws->[String:Any] {
        let fd=openat(directory,"accounts.json",O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK);guard fd>=0 else{throw AuxAccountsCskError.unavailable};defer{close(fd)}
        var st=stat();guard fstat(fd,&st)==0,(st.st_mode&S_IFMT)==S_IFREG,st.st_uid==geteuid(),st.st_nlink==1,st.st_size>0,st.st_size<=4*1024*1024,st.st_mode&0o022==0 else{throw AuxAccountsCskError.unavailable}
        var bytes=Data(count:Int(st.st_size));var offset=0
        while offset<bytes.count {
            let count=bytes.withUnsafeMutableBytes{Darwin.read(fd,$0.baseAddress!.advanced(by:offset),$0.count-offset)}
            if count<0 && errno==EINTR {continue}
            guard count>0 else{throw AuxAccountsCskError.unavailable};offset += count
        }
        let registry=try strictEnvelopeObject(bytes,maximumBytes:4*1024*1024,maximumNodes:262_144)
        guard integer(registry["version"])==1,registry["accounts"] is [[String:Any]],registry["sessions"] is [String:Any] else{throw AuxAccountsCskError.unavailable}
        return registry
    }
    private func revokedOwner(directory:Int32,account:Int64)throws->String? {
        let bootstraps=try registry(directory:directory)["localBootstraps"] as? [String:Any]
        return (bootstraps?[String(account)] as? [String:Any])?["revokedSyncKeyOwner"] as? String
    }
    // The account's Aux service access token. The daemon keeps a signed-in account's session in the secure store
    // item aux.session.v1_<account> ({version:1,incarnationId,accessToken,refreshToken,expiresAt}) and leaves
    // {custody:"keychain",version:1} in accounts.json; an account it has not moved yet still has its tokens in the
    // file. An item that is not this incarnation's session is no session, as the daemon reads it.
    private func accessToken(_ session:[String:Any],account:Int64,incarnation:String?)throws->String? {
        guard session["custody"] as? String=="keychain",integer(session["version"])==1 else{return session["accessToken"] as? String}
        guard case .bytes(let bytes)=boundary.read(try review.selector("aux.session.v1_"+String(account))),
              let item=try? strictEnvelopeObject(bytes),integer(item["version"])==1,
              incarnation==nil ? item["incarnationId"] is NSNull:item["incarnationId"] as? String==incarnation,
              let token=item["accessToken"] as? String,item["refreshToken"] is String,
              let expires=item["expiresAt"] as? NSNumber,CFGetTypeID(expires) != CFBooleanGetTypeID() else{return nil}
        return token
    }
    private func binding(directory:Int32,account:Int64,owner:String,generation:Int64)throws->Bool {
        let registry=try registry(directory:directory)
        guard let accounts=registry["accounts"] as? [[String:Any]],let sessions=registry["sessions"] as? [String:Any] else{return false}
        let bootstraps=registry["localBootstraps"] as? [String:Any]
        let bootstrap=bootstraps?[String(account)] as? [String:Any]
        if bootstrap?["revokedSyncKeyOwner"] as? String==owner{return false}
        let matching=accounts.filter{integer($0["id"])==account};guard matching.count==1,matching[0]["userId"] as? String==owner,let session=sessions[String(account)] as? [String:Any],let token=try accessToken(session,account:account,incarnation:matching[0]["incarnationId"] as? String) else{return false}
        // Same supplied persisted contract: account.userId plus session JWT sg.
        // This parses stored metadata; it does not claim to authenticate a JWT.
        let parts=token.split(separator:".",omittingEmptySubsequences:false);guard parts.count==3 else{return false}
        var payload=String(parts[1]).replacingOccurrences(of:"-",with:"+").replacingOccurrences(of:"_",with:"/");payload += String(repeating:"=",count:(4-payload.count%4)%4)
        guard let decoded=Data(base64Encoded:payload) else{return false};return integer(try strictEnvelopeObject(decoded)["sg"])==generation
    }
    // Native caller already retains its actual dispatcher Entry. Account is
    // lookup data only; no current-account/path fallback or session export.
    private func registeredMemoryRegistryBytes()throws->Data {
        try withMemoryRegistryDirectory {directory in
            let fd=openat(directory,"accounts.json",O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
            guard fd>=0 else{throw AuxMemoryAccountError.unavailable};defer{close(fd)}
            var before=stat(),named=stat()
            guard fstat(fd,&before)==0,(before.st_mode&S_IFMT)==S_IFREG,before.st_uid==geteuid(),
                  before.st_nlink==1,before.st_mode&0o077==0,before.st_size>0,before.st_size<=4*1024*1024,
                  fstatat(directory,"accounts.json",&named,AT_SYMLINK_NOFOLLOW)==0,
                  named.st_dev==before.st_dev,named.st_ino==before.st_ino else{throw AuxMemoryAccountError.unavailable}
            var bytes=Data(count:Int(before.st_size)),offset=0
            while offset<bytes.count {
                let amount=bytes.withUnsafeMutableBytes{Darwin.read(fd,$0.baseAddress!.advanced(by:offset),$0.count-offset)}
                if amount<0 && errno==EINTR{continue};guard amount>0 else{throw AuxMemoryAccountError.unavailable};offset += amount
            }
            var after=stat(),entry=stat()
            guard fstat(fd,&after)==0,fstatat(directory,"accounts.json",&entry,AT_SYMLINK_NOFOLLOW)==0,
                  entry.st_dev==before.st_dev,entry.st_ino==before.st_ino,
                  after.st_size==before.st_size,after.st_mode==before.st_mode,after.st_uid==before.st_uid,
                  after.st_nlink==before.st_nlink,after.st_flags==before.st_flags,
                  after.st_mtimespec.tv_sec==before.st_mtimespec.tv_sec,after.st_mtimespec.tv_nsec==before.st_mtimespec.tv_nsec,
                  after.st_ctimespec.tv_sec==before.st_ctimespec.tv_sec,after.st_ctimespec.tv_nsec==before.st_ctimespec.tv_nsec
            else{throw AuxMemoryAccountError.changed}
            _ = try auxRegisteredAccountRegistryObject(bytes)
            return bytes
        }
    }
    // Exact nonsecret snapshot from the existing authenticated source. The
    // actual registry/OS lock and native owner remain authority; IDs are lookup.
    func registeredSelectedAccount(_ account:Int64,expected:Data)throws->AuxMemoryAccountIdentity {
        guard expected.count>0,expected.count<=16_384 else{throw AuxMemoryAccountError.unavailable}
        let registryBytes=try registeredMemoryRegistryBytes()
        let registry=try auxRegisteredAccountRegistryObject(registryBytes),snapshot=try strictEnvelopeObject(expected)
        guard Set(snapshot.keys)==["account","profileBinding"],
              let proposed=snapshot["account"] as? [String:Any],
              let proposedBinding=snapshot["profileBinding"] as? [String:Any],
              let accounts=registry["accounts"] as? [[String:Any]],
              let bindings=registry["profileAccountBindings"] as? [String:Any]
        else{throw AuxMemoryAccountError.unavailable}
        let accountKeys:Set<String>=["id","mode","provider","userId","authStatus","createdAt","incarnationId"]
        let bindingKeys:Set<String>=["profileId","accountId","profileIndex","profilePath","updatedAt"]
        guard Set(proposed.keys).isSubset(of:accountKeys),
              Set(proposedBinding.keys).isSubset(of:bindingKeys),
              integer(proposed["id"])==account,integer(proposed["createdAt"]) != nil,
              integer(proposedBinding["accountId"])==account,
              integer(proposedBinding["updatedAt"]) != nil,
              proposedBinding["profileIndex"]==nil || integer(proposedBinding["profileIndex"]) != nil,
              let rawProfile=proposedBinding["profileId"] as? String,
              let selectedProfile=UUID(uuidString:rawProfile),
              let actual=accounts.first(where:{integer($0["id"])==account}),
              let actualBinding=bindings[rawProfile] as? [String:Any]
        else{throw AuxMemoryAccountError.changed}
        let identity=try AuxMemoryAccountIdentity.decode(registryBytes,account:account,profile:selectedProfile)
        let captured=actual.filter{accountKeys.contains($0.key)}
        let ownershipKeys:Set<String>=["profileId","accountId","profilePath"]
        let bound=actualBinding.filter{ownershipKeys.contains($0.key)}
        guard NSDictionary(dictionary:captured).isEqual(to:proposed),
              NSDictionary(dictionary:bound).isEqual(to:proposedBinding.filter{ownershipKeys.contains($0.key)})
        else{throw AuxMemoryAccountError.changed}
        return identity
    }
    func registeredMemoryAccount(_ account:Int64,profile:UUID? = nil)throws->AuxMemoryAccountIdentity {
        try AuxMemoryAccountIdentity.decode(registeredMemoryRegistryBytes(),account:account,profile:profile)
    }
    func registeredNativeHostProfile(_ path:String)throws->AuxMemoryAccountIdentity {
        let bytes=try registeredMemoryRegistryBytes(),registry=try auxRegisteredAccountRegistryObject(bytes)
        guard let bindings=registry["profileAccountBindings"] as? [String:Any],bindings.count<=4096 else{throw AuxMemoryAccountError.unavailable}
        let matches=bindings.values.compactMap{$0 as? [String:Any]}.filter{$0["profilePath"] as? String==path}
        guard matches.count==1,let account=integer(matches[0]["accountId"]),
              let rawProfile=matches[0]["profileId"] as? String,let profile=UUID(uuidString:rawProfile) else{throw AuxMemoryAccountError.unavailable}
        return try AuxMemoryAccountIdentity.decode(bytes,account:account,profile:profile)
    }
    func memoryRegistryMatches(_ bytes:Data)throws->Bool {try registeredMemoryRegistryBytes()==bytes}
    private let info=Data("aux.dk.csk.v2".utf8)
    private func subkey(_ root:Data)->SymmetricKey {HKDF<SHA256>.deriveKey(inputKeyMaterial:SymmetricKey(data:root),salt:Data(),info:info,outputByteCount:32)}
    private func record(_ key:Data,root:Data,account:Int64,owner:String,generation:Int64)throws->Data {
        let box=try ChaChaPoly.seal(key,using:subkey(root),authenticating:info)
        let nonce=box.nonce.withUnsafeBytes{Data($0)}
        return try JSONSerialization.data(withJSONObject:["schemaVersion":1,"accountId":account,"boundUserId":owner,"syncGeneration":generation,"encryptedBlob":["format":"aux.dk.v2","purpose":"csk","nonce":nonce.base64EncodedString(),"ciphertext":(box.ciphertext+box.tag).base64EncodedString()]],options:[.sortedKeys,.withoutEscapingSlashes])
    }
    private func equal(_ bytes:Data,key:Data,root:Data,account:Int64,owner:String,generation:Int64)throws->Bool {
        let o=try strictEnvelopeObject(bytes)
        guard Set(o.keys)==["schemaVersion","accountId","boundUserId","syncGeneration","encryptedBlob"],integer(o["schemaVersion"])==1,integer(o["accountId"])==account,o["boundUserId"] as? String==owner,integer(o["syncGeneration"])==generation,let b=o["encryptedBlob"] as? [String:Any],Set(b.keys)==["format","purpose","nonce","ciphertext"],b["format"] as? String=="aux.dk.v2",b["purpose"] as? String=="csk",let n=b["nonce"] as? String,let nonce=Data(base64Encoded:n),nonce.count==12,nonce.base64EncodedString()==n,let c=b["ciphertext"] as? String,let encrypted=Data(base64Encoded:c),encrypted.count==48,encrypted.base64EncodedString()==c else{return false}
        let box=try ChaChaPoly.SealedBox(nonce:ChaChaPoly.Nonce(data:nonce),ciphertext:encrypted.prefix(32),tag:encrypted.suffix(16))
        var plaintext=try ChaChaPoly.open(box,using:subkey(root),authenticating:info);defer{plaintext.resetBytes(in:0..<plaintext.count)}
        guard plaintext.count==32 else{return false};var difference:UInt8=0;for i in 0..<32{difference |= plaintext[i]^key[i]};return difference==0
    }
    // Keep a key-free tombstone in the same authority row: restoring an older
    // registry backup must not let an already captured publisher resurrect CSK.
    func revokeDeletedOwner(input:String)->AuxCskRevocation {
        do {
            let request=try strictEnvelopeObject(Data(input.utf8))
            guard Set(request.keys)==["accountId","owner"],let account=integer(request["accountId"]),
                  let owner=request["owner"] as? String,!owner.isEmpty,owner.utf8.count<=512,!owner.utf8.contains(0)
            else{return .unsupported}
            return try withDirectoryLock {directory in
                let state=try registry(directory:directory)
                guard let accounts=state["accounts"] as? [[String:Any]],let sessions=state["sessions"] as? [String:Any],
                      let bootstraps=state["localBootstraps"] as? [String:Any],
                      let bootstrap=bootstraps[String(account)] as? [String:Any],
                      bootstrap["revokedSyncKeyOwner"] as? String==owner,bootstrap["boundUserId"] as? String==owner,
                      sessions[String(account)]==nil else{return .conflict}
                let matches=accounts.filter{integer($0["id"])==account}
                guard matches.count==1,matches[0]["mode"] as? String=="local",matches[0]["userId"]==nil else{return .conflict}
                let selector=try review.selector("aux.csk_"+String(account))
                let tombstone=try JSONSerialization.data(withJSONObject:["format":"aux.csk.revoked.v1","accountId":account,"boundUserId":owner],options:[.sortedKeys,.withoutEscapingSlashes])
                switch boundary.read(selector) {
                case .missing:
                    return boundary.add(selector,data:tombstone)==errSecSuccess ? .revoked:.unsupported
                case .bytes(let bytes):
                    let current=try strictEnvelopeObject(bytes)
                    guard integer(current["accountId"])==account,current["boundUserId"] as? String==owner else{return .conflict}
                    if current["format"] as? String=="aux.csk.revoked.v1" {
                        return Set(current.keys)==["format","accountId","boundUserId"] ? .revoked:.conflict
                    }
                    guard integer(current["schemaVersion"])==1,
                          Set(current.keys)==["schemaVersion","accountId","boundUserId","syncGeneration","encryptedBlob"],
                          integer(current["syncGeneration"]) != nil,
                          let blob=current["encryptedBlob"] as? [String:Any],
                          blob["format"] as? String=="aux.dk.v2",blob["purpose"] as? String=="csk"
                    else{return .conflict}
                    return boundary.update(selector,data:tombstone)==errSecSuccess ? .revoked:.unsupported
                case .failure,.invalid:return .unsupported
                }
            }
        }catch{return .unsupported}
    }
    func publish(input:String)->AuxCskPublication {
        do {
            let o=try strictEnvelopeObject(Data(input.utf8))
            guard Set(o.keys)==["accountId","owner","generation","keyB64"],let account=integer(o["accountId"]),let generation=integer(o["generation"]),let owner=o["owner"] as? String,!owner.isEmpty,owner.utf8.count<=512,!owner.utf8.contains(0),let text=o["keyB64"] as? String,var key=Data(base64Encoded:text),key.count==32,key.base64EncodedString()==text else{return .unsupported}
            defer{key.resetBytes(in:0..<key.count)}
            return try withDirectoryLock {directory in
                guard try binding(directory:directory,account:account,owner:owner,generation:generation) else{return .conflict}
                let selector=try review.selector("aux.csk_"+String(account))
                return try installation.withCskPublicationRoot {root in
                    func existing()->AuxCskPublication {
                        guard case .bytes(let bytes)=boundary.read(selector) else{return .unsupported}
                        return (try? equal(bytes,key:key,root:root,account:account,owner:owner,generation:generation))==true ? .same:.conflict
                    }
                    switch boundary.read(selector) {
                    case .missing:
                        let data=try record(key,root:root,account:account,owner:owner,generation:generation)
                        let status=boundary.add(selector,data:data)
                        if status==errSecSuccess{return .stored}
                        if status==errSecDuplicateItem{return existing()}
                        return .unsupported
                    case .bytes(let bytes):
                        // A confirmed deleted owner leaves a key-free tombstone in this row. The slot's new owner,
                        // already bound by the registry above, replaces it; the deleted owner itself stays refused.
                        if let current=try? strictEnvelopeObject(bytes),Set(current.keys)==["format","accountId","boundUserId"],
                           current["format"] as? String=="aux.csk.revoked.v1",integer(current["accountId"])==account,
                           let revoked=current["boundUserId"] as? String,revoked != owner,
                           try revokedOwner(directory:directory,account:account)==revoked {
                            let data=try record(key,root:root,account:account,owner:owner,generation:generation)
                            return boundary.update(selector,data:data)==errSecSuccess ? .stored:.unsupported
                        }
                        return existing()
                    case .failure,.invalid:return .unsupported
                    }
                }
            }
        }catch{return .unsupported}
    }
}
