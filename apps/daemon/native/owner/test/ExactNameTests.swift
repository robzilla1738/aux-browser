import Darwin
import Foundation

@main struct ExactNameTests {
    static func main()throws {
        let files=FileManager.default,root=CommandLine.arguments[1]
        func write(_ path:String)throws{try Data("held".utf8).write(to:URL(fileURLWithPath:path))}
        func check(_ name:String,_ path:String,held:Int32) {
            var found=stat(),own=stat()
            let accepted=auxStatExactName(path,held:held,&found) && fstat(held,&own)==0 && own.st_dev==found.st_dev && own.st_ino==found.st_ino
            // What the full comparison says of the same name.
            var named=stat(),full=false
            if let real=realpath(path,nil){full=String(cString:real)==path && lstat(path,&named)==0 && named.st_ino==own.st_ino;free(real)}
            print(name,accepted ? "accepted":"refused",accepted && !full ? "MORE LENIENT":"")
        }
        let folder=root+"/Folder",file=folder+"/file"
        try files.createDirectory(atPath:folder,withIntermediateDirectories:true)
        try write(file)
        let held=open(file,O_RDONLY)
        check("same",file,held:held)
        try files.createSymbolicLink(atPath:root+"/linked",withDestinationPath:folder)
        check("linked-folder",root+"/linked/file",held:held)
        check("other-case",root+"/folder/file",held:held)
        check("dots",root+"/Folder/../Folder/file",held:held)
        rename(folder,root+"/Moved")
        check("moved",file,held:held)
        try files.createSymbolicLink(atPath:folder,withDestinationPath:root+"/Moved")
        check("moved-and-linked",file,held:held)
        unlink(folder);rename(root+"/Moved",folder)
        check("moved-back",file,held:held)
        rename(file,folder+"/old");try write(file)
        check("replaced",file,held:held)
        unlink(file);try files.createSymbolicLink(atPath:file,withDestinationPath:"old")
        check("file-linked",file,held:held)
        unlink(file)
        check("gone",file,held:held)
    }
}
