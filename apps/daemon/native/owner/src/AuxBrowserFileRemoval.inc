#pragma once

bool BrowserPublishedDataMatches(const struct stat& saved,const struct stat& found) {
  return S_ISREG(saved.st_mode)&&S_ISREG(found.st_mode)&&saved.st_nlink==1&&found.st_nlink==1&&
      saved.st_dev==found.st_dev&&saved.st_ino==found.st_ino&&saved.st_size==found.st_size&&
      saved.st_uid==found.st_uid&&saved.st_mode==found.st_mode&&
      saved.st_mtimespec.tv_sec==found.st_mtimespec.tv_sec&&saved.st_mtimespec.tv_nsec==found.st_mtimespec.tv_nsec;
}
bool BrowserPublishedIdentityMatches(const struct stat& saved,const struct stat& found) {
  return BrowserPublishedDataMatches(saved,found)&&saved.st_ctimespec.tv_sec==found.st_ctimespec.tv_sec&&
      saved.st_ctimespec.tv_nsec==found.st_ctimespec.tv_nsec;
}
struct BrowserFileRemovalResult {
  std::string error;
  bool uncertain=false;
};
// Quarantine the directory entry before checking its inode again. A replacement
// racing the first check is restored, never unlinked as the saved recording.
BrowserFileRemovalResult RemovePublishedBrowserFile(int parent,const std::string& leaf,
    const struct stat& saved,const std::function<bool()>& current) {
  struct stat named{};
  if(fstatat(parent,leaf.c_str(),&named,AT_SYMLINK_NOFOLLOW)!=0)
    return errno==ENOENT?BrowserFileRemovalResult{}:BrowserFileRemovalResult{"Saved browser file is unavailable"};
  if(!BrowserPublishedIdentityMatches(saved,named))return {"Saved browser file identity changed"};
  if(!current())return {"Original selected browser session changed"};
  std::array<unsigned char,16> random{};arc4random_buf(random.data(),random.size());
  constexpr char hex[]="0123456789abcdef";std::string temporary=".aux-browser-delete-";
  for(auto byte:random){temporary+=hex[byte>>4];temporary+=hex[byte&15];}
  if(renameatx_np(parent,leaf.c_str(),parent,temporary.c_str(),RENAME_EXCL)!=0)
    return {"Saved browser file could not be isolated for removal"};
  const auto restore=[&](const char* error)->BrowserFileRemovalResult {
    if(renameatx_np(parent,temporary.c_str(),parent,leaf.c_str(),RENAME_EXCL)!=0)
      return {"Saved browser file was retained for recovery as "+temporary,true};
    if(fsync(parent)!=0)return {"Saved browser file recovery did not settle",true};
    return {error};
  };
  struct stat isolated{};
  // This rename may change ctime; its inode, bytes, mode and link count must match.
  if(fstatat(parent,temporary.c_str(),&isolated,AT_SYMLINK_NOFOLLOW)!=0||!BrowserPublishedDataMatches(saved,isolated))
    return restore("Saved browser file identity changed during removal");
  if(!current())return restore("Original selected browser session changed");
  if(unlinkat(parent,temporary.c_str(),0)!=0)return restore("Saved browser file could not be removed");
  if(fsync(parent)!=0||!current())return {"Saved browser file removal did not settle",true};
  return {};
}
