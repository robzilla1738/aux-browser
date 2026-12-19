// Exact AuxNativeFileActions.swift with synthetic roots and a boundary that never calls macOS UI.
import Foundation
import CoreFoundation
import Darwin

final class AuxSelectedAccountOwner {
    let task:String,control:String
    init(_ root:String){task=root+"/task/u/0";control=root+"/control/u/0"}
    func duplicateTaskAccountDirectory()throws->Int32{try opened(task)}
    func duplicateControlAccountDirectory()throws->Int32{try opened(control)}
    private func opened(_ path:String)throws->Int32{let fd=open(path,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);guard fd>=0 else{throw AuxNativeFileActionError.changed};return fd}
}
final class AuxSelectedSessionOwner {
    let owner:AuxSelectedAccountOwner,id:String
    init(account:AuxSelectedAccountOwner,accountLease:UInt64,sessionId:String)throws {
        guard sessionId=="stored" else{throw AuxNativeFileActionError.changed};owner=account;id=sessionId;try revalidate()
    }
    func revalidate()throws {guard FileManager.default.fileExists(atPath:owner.task+"/sessions/"+id) else{throw AuxNativeFileActionError.changed}}
    func duplicateDirectory(role:UInt32)throws->Int32 {
        try revalidate();let path=role==1 ? owner.control+"/sessions/2026-11-16_"+id:owner.task+"/sessions/"+id
        let fd=open(path,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);guard fd>=0 else{throw AuxNativeFileActionError.changed};return fd
    }
}
final class FixtureBoundary:AuxNativeFileActionBoundary {
    var effects=[String](),beforeLookup:(()->Void)?,onOpen:((CFURL)throws->Void)?,onReveal:((CFURL)throws->Void)?
    var listed = 0, lookups: [String?] = []
    let app=URL(fileURLWithPath:"/System/Applications/TextEdit.app")
    func applications(for file:URL)->[AuxNativeFileApplication] {
        listed += 1
        return [.init(url:app,name:"TextEdit",isDefault:true,icon:nil)]
    }
    func application(for file: URL, matching path: String?) -> URL? {
        lookups.append(path)
        beforeLookup?()
        return path == nil || path == app.path ? app : nil
    }
    func open(_ reference:CFURL,with application:URL)throws {try check(reference);effects.append("open");try onOpen?(reference)}
    func reveal(_ reference:CFURL)throws {try check(reference);effects.append("reveal");try onReveal?(reference)}
    func copy(_ reference:CFURL)throws {try check(reference);effects.append("copy")}
    private func check(_ reference:CFURL)throws {guard CFURLIsFileReferenceURL(reference) else{throw AuxNativeFileActionError.failed}}
}
@main struct FileActionFixture {
    static func main()throws {
        alarm(15);defer{alarm(0)}
        guard CommandLine.arguments.count==2 else{fatalError("fixture directory required")}
        let root=CommandLine.arguments[1],fm=FileManager.default,owner=AuxSelectedAccountOwner(root)
        guard !fm.fileExists(atPath:root) else{fatalError("fixture root must be new")}
        func folder(_ path:String)throws{try fm.createDirectory(atPath:path,withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])}
        for path in [owner.task+"/memory",owner.task+"/skills/user/review",owner.task+"/projects/fixture",owner.task+"/sessions/stored/artifacts",owner.control+"/sessions/2026-11-16_stored/attachments",root+"/task/u/1/memory"]{try folder(path)}
        var checks=0
        func file(_ path:String,_ text:String="fixture")throws{try Data(text.utf8).write(to:URL(fileURLWithPath:path));guard chmod(path,0o600)==0 else{throw AuxNativeFileActionError.failed}}
        func request(_ path:String,_ action:String="open",session:String?=nil,app:String?=nil,approved:Bool?=nil)throws->AuxNativeFileActionRequest {
            var input:[String:Any]=["accountId":0,"identity":["account":["id":0],"profileBinding":[:]],"path":path,"action":action]
            if let session{input["sessionId"]=session};if let app{input["appPath"]=app};if let approved{input["approved"]=approved}
            return try AuxNativeFileActionRequest(String(data:JSONSerialization.data(withJSONObject:input),encoding:.utf8)!)
        }
        func refused(_ body:()throws->Void)throws {
            do{try body();fatalError("expected refusal")}catch is AuxNativeFileActionError{checks+=1}
        }
        let report=owner.task+"/sessions/stored/artifacts/report.txt";try file(report,"original fixture")
        let boundary=FixtureBoundary()
        for action in ["open","reveal","copy","open-with","list-apps"] {
            let selection=try AuxNativeFileSelection(request:request(report,action,session:"stored",app:boundary.app.path),owner:owner)
            let result=try selection.perform(validateAccount:{},boundary:boundary)
            guard result.contains("\"success\":true") else{fatalError("missing success")};checks+=1
        }
        guard boundary.effects==["open","reveal","copy","open"] else{fatalError("incorrect effects")}
        guard boundary.listed == 1, boundary.lookups == [nil, boundary.app.path] else {
            fatalError("opening a document asked for the full app menu")
        }
        let lastUsed=owner.task+"/sessions/stored/artifacts/last-used.txt";try file(lastUsed)
        let opening=FixtureBoundary()
        func recordLastUsed() {
            var value:UInt64=1
            guard setxattr(lastUsed,"com.apple.lastuseddate#PS",&value,MemoryLayout<UInt64>.size,0,0)==0 else {
                fatalError("fixture last-used metadata failed")
            }
        }
        opening.beforeLookup={recordLastUsed()}
        try refused{_ = try AuxNativeFileSelection(request:request(lastUsed),owner:owner).perform(validateAccount:{},boundary:opening)}
        guard opening.effects.isEmpty else{fatalError("open accepted a change before handoff")}
        opening.beforeLookup=nil
        opening.onOpen={_ in
            guard removexattr(lastUsed,"com.apple.lastuseddate#PS",0)==0 else{fatalError("fixture metadata removal failed")}
            recordLastUsed()
        }
        _ = try AuxNativeFileSelection(request:request(lastUsed),owner:owner).perform(validateAccount:{},boundary:opening);checks+=1
        opening.onOpen={_ in try file(lastUsed,"changed content")}
        try refused{_ = try AuxNativeFileSelection(request:request(lastUsed),owner:owner).perform(validateAccount:{},boundary:opening)}
        opening.onOpen={_ in try fm.moveItem(atPath:lastUsed,toPath:lastUsed+".old");try file(lastUsed)}
        try refused{_ = try AuxNativeFileSelection(request:request(lastUsed),owner:owner).perform(validateAccount:{},boundary:opening)}
        let revealed=owner.task+"/sessions/stored/artifacts/revealed.png";try file(revealed,"png-fixture")
        let revealing=FixtureBoundary()
        revealing.onReveal={_ in
            var value:UInt64=2
            guard setxattr(revealed,"com.apple.lastuseddate#PS",&value,MemoryLayout<UInt64>.size,0,0)==0 else{fatalError("fixture reveal metadata failed")}
        }
        _ = try AuxNativeFileSelection(request:request(revealed,"reveal",session:"stored"),owner:owner).perform(validateAccount:{},boundary:revealing);checks+=1
        revealing.onReveal={_ in try file(revealed,"changed reveal content")}
        try refused{_ = try AuxNativeFileSelection(request:request(revealed,"reveal",session:"stored"),owner:owner).perform(validateAccount:{},boundary:revealing)}
        for path in [owner.task+"/memory/MEMORY.md",owner.task+"/skills/user/review/SKILL.md",owner.task+"/projects/fixture/AGENTS.md",owner.control+"/sessions/2026-11-16_stored/attachments/report.txt"] {
            try file(path);_ = try AuxNativeFileSelection(request:request(path),owner:owner).perform(validateAccount:{},boundary:boundary);checks+=1
        }
        for path in [owner.control+"/credentials.json",root+"/task/u/1/memory/MEMORY.md",owner.task+"/settings.json"] {
            try file(path);try refused{_ = try AuxNativeFileSelection(request:request(path),owner:owner)}
        }
        try refused{_ = try AuxNativeFileSelection(request:request(report,session:"other"),owner:owner)}
        let unknown=owner.task+"/sessions/unknown/artifacts";try folder(unknown);try file(unknown+"/report.txt")
        try refused{_ = try AuxNativeFileSelection(request:request(unknown+"/report.txt"),owner:owner)}
        let alias=owner.task+"/memory/alias.txt";guard symlink(report,alias)==0 else{fatalError("fixture link failed")}
        try refused{_ = try AuxNativeFileSelection(request:request(alias),owner:owner)}
        let linkedFolder=owner.task+"/memory/linked";guard symlink(owner.task+"/sessions/stored/artifacts",linkedFolder)==0 else{fatalError("fixture ancestor link failed")}
        try refused{_ = try AuxNativeFileSelection(request:request(linkedFolder+"/report.txt"),owner:owner)}
        // A hard link is another name for this user's own file inside the root: it opens like any file.
        let hard=owner.task+"/memory/hard.txt";guard link(report,hard)==0 else{fatalError("fixture hard link failed")}
        _ = try AuxNativeFileSelection(request:request(hard,"reveal"),owner:owner).perform(validateAccount:{},boundary:boundary);checks+=1
        let links = FixtureBoundary()
        for (selected, other) in [(hard, report), (report, hard)] {
            links.beforeLookup = {
                let fd = open(other, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
                guard fd >= 0 else { fatalError("other hard link unavailable") }
                close(fd)
            }
            links.onOpen = { reference in
                guard let resolved = CFURLCreateFilePathURL(kCFAllocatorDefault, reference, nil)?.takeRetainedValue(),
                      (resolved as URL).path == selected else { fatalError("handed off the wrong hard link") }
            }
            let selection = try AuxNativeFileSelection(request: request(selected), owner: owner)
            _ = try selection.perform(validateAccount: {}, boundary: links)
            checks += 1
        }
        guard links.effects == ["open", "open"] else { fatalError("missing hard link handoff") }
        for wrongName in [owner.task+"/memory/HARD.txt", owner.task+"/MEMORY/hard.txt"] {
            try refused { _ = try AuxNativeFileSelection(request: request(wrongName), owner: owner) }
        }
        let otherAccount = root+"/task/u/1/memory/hard.txt"
        guard link(report, otherAccount) == 0 else { fatalError("fixture account link failed") }
        try refused { _ = try AuxNativeFileSelection(request: request(otherAccount), owner: owner) }
        try fm.removeItem(atPath: otherAccount)
        let replaced = FixtureBoundary()
        let subfolder = owner.task+"/memory/subfolder"
        try folder(subfolder)
        guard link(report, subfolder+"/hard.txt") == 0 else { fatalError("fixture parent link failed") }
        let original = try AuxNativeFileSelection(request: request(subfolder+"/hard.txt"), owner: owner)
        try fm.moveItem(atPath: subfolder, toPath: subfolder+".old")
        try fm.createSymbolicLink(atPath: subfolder, withDestinationPath: subfolder+".old")
        try refused { _ = try original.perform(validateAccount: {}, boundary: replaced) }
        try fm.removeItem(atPath: subfolder+".old/hard.txt")
        replaced.beforeLookup = {
            try! fm.moveItem(atPath: hard, toPath: hard+".old")
            try! fm.createSymbolicLink(atPath: hard, withDestinationPath: report)
        }
        let selected = try AuxNativeFileSelection(request: request(hard), owner: owner)
        try refused { _ = try selected.perform(validateAccount: {}, boundary: replaced) }
        guard replaced.effects.isEmpty else { fatalError("hard link substitution reached handoff") }
        try fm.removeItem(atPath: hard+".old")
        try fm.removeItem(atPath:hard)
        let fifo=owner.task+"/memory/input.fifo";guard mkfifo(fifo,0o600)==0 else{fatalError("fixture FIFO failed")}
        try refused{_ = try AuxNativeFileSelection(request:request(fifo),owner:owner)}
        let changed=try AuxNativeFileSelection(request:request(report),owner:owner)
        try fm.moveItem(atPath:report,toPath:report+".old");try file(report,"replacement fixture")
        try refused{_ = try changed.perform(validateAccount:{},boundary:boundary)}
        let raced=try AuxNativeFileSelection(request:request(report),owner:owner),racing=FixtureBoundary()
        racing.beforeLookup={try! fm.removeItem(atPath:report);try! fm.createSymbolicLink(atPath:report,withDestinationPath:report+".old")}
        try refused{_ = try raced.perform(validateAccount:{},boundary:racing)}
        guard racing.effects.isEmpty else{fatalError("effect after replacement")};try fm.removeItem(atPath:report);try file(report)
        let stale=try AuxNativeFileSelection(request:request(report),owner:owner)
        try refused{_ = try stale.perform(validateAccount:{throw AuxNativeFileActionError.changed},boundary:boundary)}
        for name in ["run.command","marked"] {
            let path=owner.task+"/memory/"+name;try file(path)
            if name=="marked"{guard chmod(path,0o700)==0 else{fatalError("fixture chmod failed")}}
            try refused{_ = try AuxNativeFileSelection(request:request(path),owner:owner).perform(validateAccount:{},boundary:boundary)}
            _ = try AuxNativeFileSelection(request:request(path,"reveal"),owner:owner).perform(validateAccount:{},boundary:boundary);checks+=1
            // Open With an editor, or the default app once the person approved it.
            _ = try AuxNativeFileSelection(request:request(path,"open-with",app:boundary.app.path),owner:owner).perform(validateAccount:{},boundary:boundary);checks+=1
            _ = try AuxNativeFileSelection(request:request(path,approved:true),owner:owner).perform(validateAccount:{},boundary:boundary);checks+=1
        }
        // Only a real Boolean approves.
        try refused{_ = try AuxNativeFileActionRequest(#"{"accountId":0,"identity":{},"path":"/x","action":"open","approved":"yes"}"#)}
        try refused{_ = try AuxNativeFileActionRequest(#"{"accountId":0,"identity":{},"path":"/x","action":"open","approved":1}"#)}
        let app=owner.task+"/memory/Helper.app";try folder(app+"/Contents");try file(app+"/Contents/Info.plist")
        try refused{_ = try AuxNativeFileSelection(request:request(app),owner:owner).perform(validateAccount:{},boundary:boundary)}
        try refused{_ = try AuxNativeFileSelection(request:request(report,"open-with",app:"/Applications/Unlisted.app"),owner:owner).perform(validateAccount:{},boundary:boundary)}
        print("{\"checks\":\(checks),\"osEffects\":0,\"ownerState\":false,\"result\":\"pass\"}")
    }
}
