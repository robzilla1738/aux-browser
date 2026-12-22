import Darwin

/// Whether `path` is still the exact name of the held file and reaches a file with no link in any component; `value` is
/// then what it reaches. It answers what `realpath(path) == path` and `lstat` answer, in two system calls instead of one
/// per folder, and without a gap between them. A launch asks thousands of times. False says only that the caller must
/// make the full comparison.
func auxStatExactName(_ path:String,held descriptor:Int32,_ value:inout stat)->Bool {
    var located=[CChar](repeating:0,count:Int(PATH_MAX))
    return fcntl(descriptor,F_GETPATH,&located)==0 && strcmp(located,path)==0 &&
        fstatat(AT_FDCWD,path,&value,AT_SYMLINK_NOFOLLOW_ANY)==0
}
