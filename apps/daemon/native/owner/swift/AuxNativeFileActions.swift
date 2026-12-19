import Foundation
import Darwin
import AppKit
import CoreServices

enum AuxNativeFileActionError:Error {
    case invalid, outside, changed, runsCode, missingApplication, failed
    var json:String {
        let code:String,message:String
        switch self {
        case .invalid:code="BAD_REQUEST";message="Invalid native file action."
        case .outside:code="FORBIDDEN";message="Path is outside the allowed folders."
        case .changed:code="CONFLICT";message="The selected file or account changed. Try again."
        case .runsCode:code="FORBIDDEN";message="This file runs code when opened. Approve opening it, choose an app with Open With, or show it in Finder."
        case .missingApplication:code="NOT_FOUND";message="App not found"
        case .failed:code="INTERNAL_SERVER_ERROR";message="The native file action could not be completed."
        }
        return String(data:try! JSONSerialization.data(withJSONObject:["error":message,"code":code]),encoding:.utf8)!
    }
}

struct AuxNativeFileActionRequest {
    let accountId:Int64,identity:Data,path:String,action:String,sessionId:String?,appPath:String?
    /// The person approved opening this file in its default app even though opening it runs code.
    let approved:Bool
    init(_ text:String)throws {
        guard let bytes=text.data(using:.utf8),let input=try JSONSerialization.jsonObject(with:bytes) as? [String:Any],
              Set(input.keys).isSubset(of:["accountId","identity","path","action","sessionId","appPath","approved"]),
              let account=input["accountId"] as? NSNumber,CFGetTypeID(account) != CFBooleanGetTypeID(),
              account.doubleValue>=0,account.doubleValue<=9_007_199_254_740_991,account.doubleValue==Double(account.int64Value),
              let identity=input["identity"] as? [String:Any],let path=input["path"] as? String,
              path.hasPrefix("/"),path.utf8.count<Int(PATH_MAX),!path.contains("\0"),
              let action=input["action"] as? String,["open","reveal","copy","open-with","list-apps"].contains(action),
              input["sessionId"]==nil || input["sessionId"] is String,
              input["appPath"]==nil || input["appPath"] is String,
              input["approved"]==nil || (input["approved"] as? NSNumber).map({CFGetTypeID($0)==CFBooleanGetTypeID()}) == true else{throw AuxNativeFileActionError.invalid}
        self.accountId=account.int64Value;self.identity=try JSONSerialization.data(withJSONObject:identity)
        self.path=path;self.action=action;sessionId=input["sessionId"] as? String;appPath=input["appPath"] as? String
        approved=(input["approved"] as? Bool) ?? false
        guard action != "open-with" || appPath != nil else{throw AuxNativeFileActionError.invalid}
    }
}

struct AuxNativeFileApplication {
    let url:URL,name:String,isDefault:Bool,icon:String?
    var json:[String:Any] {
        var row:[String:Any]=["appName":name,"appPath":url.path]
        if isDefault{row["default"]=true};if let icon{row["iconDataUrl"]=icon};return row
    }
}

protocol AuxNativeFileActionBoundary {
    func applications(for file:URL)->[AuxNativeFileApplication]
    func application(for file: URL, matching path: String?) -> URL?
    func open(_ reference:CFURL,with application:URL)throws
    func reveal(_ reference:CFURL)throws
    func copy(_ reference:CFURL)throws
}

struct AuxNativeFileActionSystem:AuxNativeFileActionBoundary {
    func applications(for file:URL)->[AuxNativeFileApplication] {
        let workspace=NSWorkspace.shared,preferred=workspace.urlForApplication(toOpen:file)?.standardizedFileURL
        return candidates(for: file, in: workspace, preferred: preferred).map { url in
            let bundle=Bundle(url:url),name=(bundle?.object(forInfoDictionaryKey:"CFBundleDisplayName") as? String)
                ?? (bundle?.object(forInfoDictionaryKey:"CFBundleName") as? String) ?? url.deletingPathExtension().lastPathComponent
            return AuxNativeFileApplication(url:url,name:name,isDefault:url==preferred,icon:icon(workspace.icon(forFile:url.path)))
        }.sorted { a,b in a.isDefault != b.isDefault ? a.isDefault:a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending }
    }
    func application(for file: URL, matching path: String?) -> URL? {
        let workspace = NSWorkspace.shared
        let preferred = workspace.urlForApplication(toOpen: file)?.standardizedFileURL
        guard let path else { return preferred }
        // Opening a selected document needs the handler, without drawing the
        // same icons the menu already rendered.
        return candidates(for: file, in: workspace, preferred: preferred).first { $0.path == path }
    }
    private func candidates(for file: URL, in workspace: NSWorkspace, preferred: URL?) -> [URL] {
        var urls = workspace.urlsForApplications(toOpen: file)
        if let preferred { urls.append(preferred) }
        var seen = Set<String>()
        var unique: [URL] = []
        for candidate in urls {
            let url = candidate.standardizedFileURL
            guard seen.insert(url.path).inserted else { continue }
            unique.append(url)
            if unique.count == 64 { break }
        }
        return unique
    }
    private func icon(_ image:NSImage)->String? {
        guard let bitmap=NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:64,pixelsHigh:64,bitsPerSample:8,samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0) else{return nil}
        bitmap.size=NSSize(width:32,height:32)
        NSGraphicsContext.saveGraphicsState();defer{NSGraphicsContext.restoreGraphicsState()}
        NSGraphicsContext.current=NSGraphicsContext(bitmapImageRep:bitmap)
        image.draw(in:NSRect(x:0,y:0,width:32,height:32))
        guard let bytes=bitmap.representation(using:.png,properties:[:]),bytes.count<=65_536 else{return nil}
        return "data:image/png;base64,"+bytes.base64EncodedString()
    }
    func open(_ reference:CFURL,with application:URL)throws {
        // The OS receives the retained file reference and the already selected handler, never a command line.
        let app=application as CFURL,items=[reference] as CFArray
        var spec=LSLaunchURLSpec(appURL:.passUnretained(app),itemURLs:.passUnretained(items),passThruParams:nil,launchFlags:.defaults,asyncRefCon:nil)
        let status=withExtendedLifetime((app,items)){LSOpenFromURLSpec(&spec,nil)}
        guard status==noErr else{throw AuxNativeFileActionError.failed}
    }
    func reveal(_ reference:CFURL)throws {
        // Bridging a file-reference URL through Swift.URL normalizes it to a mutable path.
        // Invoke the existing ObjC method with the actual CFURL/NSURL object instead.
        let workspace=NSWorkspace.shared,selector=NSSelectorFromString("activateFileViewerSelectingURLs:")
        guard workspace.responds(to:selector),let implementation=workspace.method(for:selector) else{throw AuxNativeFileActionError.failed}
        typealias Invoke = @convention(c)(UnsafeMutableRawPointer,Selector,UnsafeMutableRawPointer)->Void
        let invoke=unsafeBitCast(implementation,to:Invoke.self),urls=[reference] as NSArray
        withExtendedLifetime(urls){invoke(Unmanaged.passUnretained(workspace).toOpaque(),selector,Unmanaged.passUnretained(urls).toOpaque())}
    }
    func copy(_ reference:CFURL)throws {
        let board=NSPasteboard.general;board.clearContents()
        guard board.writeObjects([unsafeBitCast(reference,to:NSURL.self)]) else{throw AuxNativeFileActionError.failed}
    }
}

/// One synchronous command holds original account/session roots and exact file descriptors until the OS accepts the action.
final class AuxNativeFileSelection {
    private enum Validation {
        case unchanged
        case afterOpen
    }

    let request:AuxNativeFileActionRequest
    private let owner:AuxSelectedAccountOwner,session:AuxSelectedSessionOwner?
    private let descriptors:[Int32],file:Int32,parent:Int32,name:String,captured:stat,reference:CFURL
    private static let bundles=Set("app appex bundle framework plugin prefpane kext qlgenerator mdimporter saver workflow action xpc systemextension osax scptd".split(separator:" ").map(String.init))
    private static let scripts=Set("command tool terminal sh bash zsh fish csh tcsh ksh py rb pl php scpt applescript jxa jar jnlp pkg mpkg dmg mobileconfig shortcut alfredworkflow alfredsnippets kmmacros kmlibrary rdp ica fileloc webloc inetloc url afploc ftploc vncloc mailloc telnetloc newsloc".split(separator:" ").map(String.init))
    private static func path(_ fd:Int32)throws->String {
        var bytes=[CChar](repeating:0,count:Int(PATH_MAX))
        guard fcntl(fd,F_GETPATH,&bytes)==0 else{throw AuxNativeFileActionError.changed};return String(cString:bytes)
    }
    private static func relative(_ path:String,to root:String)->[String]? {
        guard path.hasPrefix(root+"/") else{return nil}
        let tail=String(path.dropFirst(root.count+1)),parts=tail.split(separator:"/",omittingEmptySubsequences:false).map(String.init)
        guard parts.allSatisfy({!$0.isEmpty && $0 != "." && $0 != ".."}) else{return nil};return parts
    }
    init(request:AuxNativeFileActionRequest,owner:AuxSelectedAccountOwner)throws {
        self.request=request;self.owner=owner
        var held=[Int32](),complete=false
        defer{if !complete{for fd in held.reversed(){Darwin.close(fd)}}}
        let task=try owner.duplicateTaskAccountDirectory();held.append(task)
        let taskPath=try Self.path(task)
        var selectedSession:AuxSelectedSessionOwner?,root=task,parts:[String]
        if let relative=Self.relative(request.path,to:taskPath) {
            parts=relative
            if parts.first=="sessions" {
                guard parts.count>=2,request.sessionId==nil || request.sessionId==parts[1] else{throw AuxNativeFileActionError.outside}
                selectedSession=try AuxSelectedSessionOwner(account:owner,accountLease:0,sessionId:parts[1])
            } else if !["memory","skills","projects"].contains(parts[0]) && !(parts.count==1 && ["AGENTS.md","SOUL.md","USER.md"].contains(parts[0])) {
                throw AuxNativeFileActionError.outside
            }
        } else {
            // Control state is never a general file grant: only a verified stored chat's attachments are documents.
            let control=try owner.duplicateControlAccountDirectory();held.append(control)
            guard let relative=Self.relative(request.path,to:try Self.path(control)),relative.count>=4,relative[0]=="sessions",relative[2]=="attachments" else{throw AuxNativeFileActionError.outside}
            let id=request.sessionId ?? relative[1].split(separator:"_").last.map(String.init) ?? ""
            let selected=try AuxSelectedSessionOwner(account:owner,accountLease:0,sessionId:id)
            let stored=try selected.duplicateDirectory(role:1);held.append(stored)
            guard let remainder=Self.relative(request.path,to:try Self.path(stored)),remainder.first=="attachments" else{throw AuxNativeFileActionError.outside}
            selectedSession=selected;root=stored;parts=remainder
        }
        session=selectedSession
        var current=root
        for part in parts.dropLast() {
            let fd=openat(current,part,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
            guard fd>=0 else{throw AuxNativeFileActionError.changed};held.append(fd);current=fd
        }
        guard let leaf=parts.last else{throw AuxNativeFileActionError.outside}
        let target=openat(current,leaf,O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC)
        guard target>=0 else{throw AuxNativeFileActionError.changed};held.append(target)
        var st=stat(),entry=stat()
        guard fstat(target,&st)==0,(st.st_mode&S_IFMT)==S_IFREG || (st.st_mode&S_IFMT)==S_IFDIR,
              st.st_uid==geteuid(),st.st_mode&0o022==0,
              try Self.path(current)==URL(fileURLWithPath:request.path).deletingLastPathComponent().path,
              fstatat(current,leaf,&entry,AT_SYMLINK_NOFOLLOW)==0,entry.st_dev==st.st_dev,entry.st_ino==st.st_ino,
              let reference=CFURLCreateFileReferenceURL(kCFAllocatorDefault,URL(fileURLWithPath:request.path) as CFURL,nil)?.takeRetainedValue(),
              CFURLIsFileReferenceURL(reference) else{throw AuxNativeFileActionError.changed}
        descriptors=held;file=target;parent=current;name=leaf;captured=st;self.reference=reference;complete=true
        try validate()
    }
    deinit{for fd in descriptors.reversed(){Darwin.close(fd)}}
    private func same(_ st:stat, validation:Validation)->Bool {
        guard st.st_dev==captured.st_dev,st.st_ino==captured.st_ino,st.st_mode==captured.st_mode,st.st_uid==captured.st_uid,st.st_gid==captured.st_gid,st.st_flags==captured.st_flags else{return false}
        if (st.st_mode&S_IFMT)==S_IFDIR {return true}
        guard st.st_nlink==captured.st_nlink,st.st_size==captured.st_size,
              st.st_mtimespec.tv_sec==captured.st_mtimespec.tv_sec,
              st.st_mtimespec.tv_nsec==captured.st_mtimespec.tv_nsec else{return false}
        // Launch Services and Finder can record last-used/view metadata without modifying the document.
        return validation == .afterOpen || (st.st_ctimespec.tv_sec==captured.st_ctimespec.tv_sec && st.st_ctimespec.tv_nsec==captured.st_ctimespec.tv_nsec)
    }
    private func matchesSelectedName() throws -> Bool {
        guard (captured.st_mode & S_IFMT) == S_IFREG, captured.st_nlink > 1 else {
            return try Self.path(file) == request.path
        }
        // APFS can report another hard link's path through F_GETPATH when that
        // link is opened. Resolve the retained reference to the selected entry.
        guard let resolved = CFURLCreateFilePathURL(kCFAllocatorDefault, reference, nil)?.takeRetainedValue() else {
            return false
        }
        return (resolved as URL).path == request.path
    }
    private func validate(_ validation:Validation = .unchanged)throws {
        try session?.revalidate()
        var current=stat(),named=stat()
        guard fstat(file,&current)==0,same(current,validation:validation),
              fstatat(parent,name,&named,AT_SYMLINK_NOFOLLOW)==0,same(named,validation:validation),
              try Self.path(parent)==URL(fileURLWithPath:request.path).deletingLastPathComponent().path,
              try matchesSelectedName() else{throw AuxNativeFileActionError.changed}
        // Bind the reference itself to the retained descriptor, including a path replaced and restored during capture.
        var referenced:AnyObject?,retained:AnyObject?
        try unsafeBitCast(reference,to:NSURL.self).getResourceValue(&referenced,forKey:.fileResourceIdentifierKey)
        try NSURL(fileURLWithPath:"/dev/fd/\(file)").getResourceValue(&retained,forKey:.fileResourceIdentifierKey)
        guard let referenced=referenced as? NSObject,let retained=retained as? NSObject,referenced.isEqual(retained) else{throw AuxNativeFileActionError.changed}
    }
    private var runsCode:Bool {
        let ext=URL(fileURLWithPath:request.path).pathExtension.lowercased()
        if (captured.st_mode&S_IFMT)==S_IFREG{return Self.scripts.contains(ext) || captured.st_mode&0o111 != 0}
        var info=stat();return Self.bundles.contains(ext) || fstatat(file,"Contents/Info.plist",&info,AT_SYMLINK_NOFOLLOW)==0
    }
    func perform(validateAccount:()throws->Void,boundary:any AuxNativeFileActionBoundary=AuxNativeFileActionSystem())throws->String {
        try validateAccount();try validate()
        var reply:[String:Any]=["success":true]
        var completion = Validation.unchanged
        switch request.action {
        case "open","open-with":
            // Open With is the person's choice of app (an editor opening a script edits it). The default
            // app of a file that runs code would run it, so that needs the person's approval.
            let mayRun = request.action == "open-with" || request.approved
            guard mayRun || !runsCode else{throw AuxNativeFileActionError.runsCode}
            let selectedPath = request.action == "open-with" ? request.appPath : nil
            guard let application = boundary.application(for: URL(fileURLWithPath: request.path), matching: selectedPath) else {
                throw AuxNativeFileActionError.missingApplication
            }
            try validateAccount();try validate();guard mayRun || !runsCode else{throw AuxNativeFileActionError.runsCode}
            try boundary.open(reference,with:application)
            completion = .afterOpen
        case "reveal":
            try boundary.reveal(reference)
            completion = .afterOpen
        case "copy":try boundary.copy(reference)
        case "list-apps":reply["apps"]=boundary.applications(for:URL(fileURLWithPath:request.path)).map(\.json)
        default:throw AuxNativeFileActionError.invalid
        }
        try validateAccount();try validate(completion)
        return String(data:try JSONSerialization.data(withJSONObject:reply),encoding:.utf8)!
    }
}
