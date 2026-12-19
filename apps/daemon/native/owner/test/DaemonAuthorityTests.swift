import Foundation
import Darwin

final class AuxOwnedCommandDispatcher {
    let handle:UInt64
    init(_ handle:UInt64){self.handle=handle}
}

final class AuxCommandDispatcherRegistry {
    static let shared=AuxCommandDispatcherRegistry()
    final class Entry {
        var active=0
        var memoryAccounts=[Int](),nativeHostLeases=[Int](),selectedAccounts=[Int](),selectedSessions=[Int](),selectedUtilities=[Int]()
        var reconcilingRead=false
        var nativeGuardFailure:Int?
        var pendingPostGuardObservation:Int?
        var retainedRead:String?
    }
    let process=getpid(),condition=NSCondition()
    var entries=[UInt64:Entry]()
    var next:UInt64=1
    var runCalls=0
    var execute:((Entry,String)->String)?
    // ACTUAL_OBSERVATION_METHODS
    func browserStartupReceipt(_ handle:UInt64)throws->Data{Data(repeating:1,count:72)}
    func exchangeNativeHostFrame(_ handle:UInt64,frame:Data)throws->Data{Data([1])}
    func exchangeUiStorageCaptureFrame(_ handle:UInt64,frame:Data)throws->Data{Data([1])}
    func closeBrowserAdmission(_ handle:UInt64)->Int32{1}
}

func AuxRetainPreparedFreshRuntimeProvider(_ id:UInt64)->Int32{0}
func AuxReleasePreparedFreshRuntimeProvider(_ id:UInt64){}
func AuxCreatePreparedFreshRuntimeOwner(_ id:UInt64,_ handle:UnsafeMutablePointer<UInt64>,_ retained:UnsafeMutablePointer<UnsafeMutableRawPointer?>)->Int32 {
    let registry=AuxCommandDispatcherRegistry.shared
    handle.pointee=registry.next;registry.next += 1
    registry.entries[handle.pointee] = .init()
    retained.pointee=Unmanaged.passRetained(AuxOwnedCommandDispatcher(handle.pointee)).toOpaque()
    return 0
}
func auxNativeContextRun(_ handle:UInt64,_ command:UnsafePointer<UInt8>,_ commandLength:Int,_ input:UnsafePointer<UInt8>,_ inputLength:Int)->UnsafeMutablePointer<CChar>? {
    let registry=AuxCommandDispatcherRegistry.shared
    guard let entry=registry.entries[handle]else{return nil}
    registry.runCalls += 1
    let name=String(decoding:UnsafeBufferPointer(start:command,count:commandLength),as:UTF8.self)
    let response=registry.execute?(entry,name) ?? "{\"signature\":\"AQID\"}"
    return strdup(response)
}
func auxNativeResultFree(_ pointer:UnsafeMutablePointer<CChar>){free(pointer)}
func auxNativeContextObserveOperationState(_ handle:UInt64)->Int32{AuxCommandDispatcherRegistry.shared.observeOperationState(handle)}
func auxNativeContextValidateCurrentAuthority(_ handle:UInt64)->Int32 {
    AuxCommandDispatcherRegistry.shared.entries[handle]?.nativeGuardFailure == nil ? 0:3
}
func auxNativeContextRetire(_ handle:UInt64)->Int32 {
    let registry=AuxCommandDispatcherRegistry.shared
    guard registry.observeOperationState(handle)==0 else{return 1}
    registry.entries.removeValue(forKey:handle);return 0
}
enum FixtureError:Error{case invalidJSON}
func strictEnvelopeObject(_ data:Data)throws->[String:Any] {
    guard let value=try JSONSerialization.jsonObject(with:data) as? [String:Any]else{throw FixtureError.invalidJSON}
    return value
}

@main struct DaemonAuthorityTests {
    enum Request {case sign,observe,publicKeys,inbox}
    static let nonce=[UInt8](repeating:7,count:16)
    static let message=Array("Aux Daemon Auth v1\0".utf8)+[UInt8](repeating:9,count:32)
    static func request(_ id:UInt64,_ kind:Request,sequence:UInt64=1)->(Int32,Data) {
        var output=[UInt8](repeating:0,count:8192),written:UInt32=0
        let status=nonce.withUnsafeBufferPointer{token in
            message.withUnsafeBufferPointer{body in
                output.withUnsafeMutableBufferPointer{out in
                    switch kind {
                    case .sign:return AuxBeginPreparedDaemonSignature(id,sequence,token.baseAddress,body.baseAddress,out.baseAddress,8192,&written)
                    case .observe:return AuxObservePreparedDaemonAuthority(id,sequence,token.baseAddress,out.baseAddress,8192,&written)
                    case .publicKeys:return AuxBeginPreparedDaemonPublicKeys(id,sequence,token.baseAddress,out.baseAddress,8192,&written)
                    case .inbox:return AuxBeginPreparedDaemonInboxKey(id,sequence,token.baseAddress,out.baseAddress,8192,&written)
                    }
                }
            }
        }
        return (status,Data(output.prefix(Int(written))))
    }
    static func check(_ condition:Bool,_ message:String) {
        guard condition else{fputs("FAIL: \(message)\n",stderr);exit(1)}
    }
    static func fixture(_ body:(UInt64,AuxCommandDispatcherRegistry.Entry)->Void) {
        let registry=AuxCommandDispatcherRegistry.shared
        registry.runCalls=0;registry.execute=nil
        let id=AuxCreatePreparedDaemonAuthority(1),handle=registry.next-1
        check(id>0,"synthetic authority created")
        let entry=registry.entries[handle]!
        body(id,entry)
        entry.memoryAccounts=[];entry.nativeHostLeases=[];entry.selectedAccounts=[];entry.selectedSessions=[];entry.selectedUtilities=[]
        entry.active=0;entry.reconcilingRead=false;entry.nativeGuardFailure=nil;entry.pendingPostGuardObservation=nil;entry.retainedRead=nil
        AuxReleasePreparedDaemonAuthority(id)
    }
    static func main() {
        let registry=AuxCommandDispatcherRegistry.shared
        let lifetimes:[ReferenceWritableKeyPath<AuxCommandDispatcherRegistry.Entry,[Int]>]=[
            \.memoryAccounts,\.nativeHostLeases,\.selectedAccounts,\.selectedSessions,\.selectedUtilities]
        for lifetime in lifetimes {
            fixture{id,entry in
                entry[keyPath:lifetime]=[1]
                check(registry.observeOperationState(registry.next-1)==1,"retained lifetime must still block retirement")
                let (status,payload)=request(id,.sign)
                check(status==0 && payload==Data([1,2,3]),"a completed signature is not a retained child's pending operation")
                check(registry.observeOperationState(registry.next-1)==1,"a signature must not release retained children")
                check(request(id,.observe).1==payload && registry.runCalls==1,"cached observation never signs twice")
                check(nonce.withUnsafeBufferPointer{AuxAckPreparedDaemonAuthority(id,1,$0.baseAddress)}==0,"holder can acknowledge the exact reply")
            }
        }
        fixture{id,entry in
            entry.nativeHostLeases=[1]
            registry.execute={entry,_ in
                if registry.runCalls==1 {
                    entry.pendingPostGuardObservation=1;entry.retainedRead="original signature"
                    return "{\"error\":\"completed read awaits validation\"}"
                }
                check(entry.retainedRead != nil,"only the original retained read is reconciled")
                entry.pendingPostGuardObservation=nil;entry.retainedRead=nil
                return "{\"signature\":\"AQID\"}"
            }
            check(request(id,.sign).0==1,"unknown read stays pending")
            check(request(id,.observe).1==Data([1,2,3]) && registry.runCalls==2,"a retained child cannot block exact read reconciliation")
        }
        fixture{id,entry in
            entry.selectedAccounts=[1]
            registry.execute={entry,_ in entry.nativeGuardFailure=1;return "{\"signature\":\"AQID\"}"}
            let (status,payload)=request(id,.sign)
            check(status==3 && payload.isEmpty,"binding loss closes authority even while a child remains retained")
        }
        fixture{id,entry in
            registry.execute={entry,_ in entry.active=1;return "{\"error\":\"native call active\"}"}
            check(request(id,.sign).0==1,"an actual active command remains pending")
            entry.active=0
            check(request(id,.observe).0==4 && registry.runCalls==1,"no retained read means no command replay")
        }
        for kind in [Request.publicKeys,.inbox] {
            fixture{id,entry in
                entry.memoryAccounts=[1]
                registry.execute={_,command in command=="inbox-key-v2"
                    ? "{\"key\":\"\(Data(repeating:1,count:32).base64EncodedString())\"}"
                    : "{\"scheme\":\"p256_v1\",\"sig\":\"AQID\",\"kem\":\"BAUG\"}"}
                check(request(id,kind).0==0,"public-key and inbox reads also distinguish retained lifetimes")
            }
        }
        print("all daemon authority checks passed")
    }
}
