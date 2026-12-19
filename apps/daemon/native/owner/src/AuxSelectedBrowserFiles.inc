// Private selected-session browser file helpers. The original file.access hook
// admits input/destination before this facade; native checks remain deny-only.
// Every read (an upload, a download read back or saved elsewhere, a REPL load)
// goes through the streamed reader (AuxSelectedFileReader.inc), so no file is
// read whole here: until 2026-11-27 `readUploadFile` did, at most 64 MiB.
#include "AuxBrowserFileRemoval.inc"
struct SelectedBrowserFileOperation {
  std::shared_ptr<SelectedBuiltinScope> scope;
  ~SelectedBrowserFileOperation(){scope->Finish();}
};
FixedDescriptor SelectedBrowserDirectory(const std::filesystem::path& path) {
  if(!path.is_absolute())return {};
  FixedDescriptor parent(open("/",O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC));
  if(parent.value<0)return {};
  for(const auto& part:path.relative_path()) {
    const auto name=part.string();if(name.empty()||name=="."||name=="..")return {};
    int next=openat(parent.value,name.c_str(),O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
    if(next<0)return {};
    close(parent.value);parent.value=next;
  }
  std::array<char,PATH_MAX> actual{};
  if(fcntl(parent.value,F_GETPATH,actual.data())!=0||std::filesystem::path(actual.data())!=path)return {};
  return parent;
}
bool SelectedBrowserEmptyAcl(int fd) {
  return AuxDescriptorAclDenyOnly(fd);
}
struct SelectedBrowserDownloadStage {
  std::shared_ptr<SelectedBuiltinScope> scope;
  FixedDescriptor& output;
  const FixedDescriptor& parent;
  const std::string& temporary;
  bool published=false,complete=false;
  ~SelectedBrowserDownloadStage() {
    if(complete)return;
    bool closed=true;
    if(output.value>=0){closed=close(output.value)==0;output.value=-1;}
    // A known rollback requires actual descriptor closure and durable removal.
    // Once rename has happened, failure cannot be relabeled a clean stage.
    if(!published&&closed&&unlinkat(parent.value,temporary.c_str(),0)==0&&fsync(parent.value)==0)return;
    scope->MarkUnknown();
  }
};
struct SelectedBrowserPublication {
  std::shared_ptr<SelectedBuiltinScope> scope;
  std::string path;
  struct stat identity{};
  bool removed=false;
};
napi_value SelectedPublishBrowserDownloadImpl(napi_env env,napi_callback_info info,SelectedBrowserPublication* publication) {
  size_t count=3;napi_value args[3];auto scope=SelectedScopeInfo(env,info,count,args);
  void* data=nullptr;size_t size=0;std::string name,destination;
  if(!scope||count<2||!SelectedReadString(env,args[1],name,1024)||
      napi_get_buffer_info(env,args[0],&data,&size)!=napi_ok||size>64*1024*1024||
      (count==3&&!SelectedReadString(env,args[2],destination,PATH_MAX))||!scope->Begin(env))
    return SelectedScopeFail(env,"Original browser download publication is unavailable");
  SelectedBrowserFileOperation operation{scope};
  FixedDescriptor parent;std::string leaf;
  if(destination.empty()) {
    int32_t fd=-1;
    if(AuxCopySelectedSessionDirectory(scope->captured.owner->handle,scope->session,2,&fd)!=0)
      return SelectedScopeFail(env,"Original task download directory is unavailable");
    parent=FixedDescriptor(fd);
    if(mkdirat(parent.value,"artifacts",0700)!=0&&errno!=EEXIST)
      return SelectedScopeFail(env,"Task artifact directory is unavailable");
    FixedDescriptor artifacts(openat(parent.value,"artifacts",O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC));
    struct stat artifact_identity{};
    if(artifacts.value<0||fstat(artifacts.value,&artifact_identity)!=0||!S_ISDIR(artifact_identity.st_mode)||
        artifact_identity.st_uid!=geteuid()||(artifact_identity.st_mode&07022)||!SelectedBrowserEmptyAcl(artifacts.value))
      return SelectedScopeFail(env,"Task artifact directory changed");
    parent=std::move(artifacts);
    for(auto& c:name)if(!((c>='a'&&c<='z')||(c>='A'&&c<='Z')||(c>='0'&&c<='9')||c=='.'||c=='-'||c=='_'))c='_';
    if(name.empty()||name=="."||name=="..")name="download";
    name=name.substr(0,128);
  } else {
    std::error_code error;auto path=std::filesystem::weakly_canonical(std::filesystem::absolute(destination,error),error);
    if(error||(!FixedPathAllowed(path.string(),scope->captured.owner->handle,false)&&!scope->Allows(env,path.string(),true)))
      return SelectedScopeFail(env,"Download destination is outside the admitted file boundary");
    parent=FixedOpenOutputDirectory(path.parent_path());leaf=path.filename().string();
  }
  if(parent.value<0)return SelectedScopeFail(env,"Download destination directory is unavailable");
  std::array<unsigned char,16> random{};arc4random_buf(random.data(),random.size());
  constexpr char hex[]="0123456789abcdef";std::string nonce;
  for(auto byte:random){nonce+=hex[byte>>4];nonce+=hex[byte&15];}
  if(leaf.empty())leaf="browser-download-"+nonce+"-"+name;
  const auto temporary=".aux-browser-download-"+nonce+".part";
  FixedDescriptor output(openat(parent.value,temporary.c_str(),O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0600));
  if(output.value<0)return SelectedScopeFail(env,"Download stage is unavailable");
  SelectedBrowserDownloadStage stage{scope,output,parent,temporary};
  size_t offset=0;
  while(offset<size) {
    auto n=write(output.value,static_cast<unsigned char*>(data)+offset,size-offset);
    if(n<0&&errno==EINTR)continue;
    if(n<=0)return SelectedScopeFail(env,"Download stage was interrupted");
    offset+=static_cast<size_t>(n);
  }
  struct stat stable{};std::array<char,PATH_MAX> parent_path{};
  if(fstat(output.value,&stable)!=0||!S_ISREG(stable.st_mode)||stable.st_nlink!=1||uint64_t(stable.st_size)!=size||
      fsync(output.value)!=0||fcntl(parent.value,F_GETPATH,parent_path.data())!=0||!scope->Current(env))
    return SelectedScopeFail(env,"Download stage did not settle");
  const auto published=(std::filesystem::path(parent_path.data())/leaf).string();
  if(!FixedPathAllowed(published,scope->captured.owner->handle,false)&&!scope->Allows(env,published,true))
    return SelectedScopeFail(env,"Original download destination changed");
  if(close(output.value)!=0){output.value=-1;scope->MarkUnknown();return SelectedScopeFail(env,"Download stage close is unknown");}output.value=-1;
  if(renameat(parent.value,temporary.c_str(),parent.value,leaf.c_str())!=0)
    return SelectedScopeFail(env,"Download publication did not settle");
  stage.published=true;
  if(fsync(parent.value)!=0||!scope->Current(env))
    return SelectedScopeFail(env,"Download publication did not settle");
  struct stat published_identity{};
  if(fstatat(parent.value,leaf.c_str(),&published_identity,AT_SYMLINK_NOFOLLOW)!=0||
      !BrowserPublishedDataMatches(stable,published_identity))
    return SelectedScopeFail(env,"Published browser file identity changed");
  const bool parent_closed=close(parent.value)==0;parent.value=-1;
  if(!parent_closed){scope->MarkUnknown();return SelectedScopeFail(env,"Download parent closure is unknown");}
  stage.complete=true;
  if(publication)*publication={scope,published,published_identity};
  napi_value result;if(napi_create_string_utf8(env,published.data(),published.size(),&result)!=napi_ok)return nullptr;
  return result;
}
napi_value SelectedPublishBrowserDownload(napi_env env,napi_callback_info info) {
  return SelectedPublishBrowserDownloadImpl(env,info,nullptr);
}
napi_value SelectedRemoveBrowserPublication(napi_env env,napi_callback_info info) {
  size_t count=0;void* data=nullptr;
  if(napi_get_cb_info(env,info,&count,nullptr,nullptr,&data)!=napi_ok||count||!data)
    return SelectedScopeFail(env,"The original browser publication is required");
  auto* publication=static_cast<SelectedBrowserPublication*>(data);auto scope=publication->scope;
  if(scope->env!=env||!scope->Begin(env))return SelectedScopeFail(env,"Original selected browser removal is unavailable");
  SelectedBrowserFileOperation operation{scope};
  napi_value result;napi_get_undefined(env,&result);
  if(publication->removed)return result;
  const std::filesystem::path path(publication->path);
  if(!scope->Allows(env,publication->path,true))
    return SelectedScopeFail(env,"Removal is outside the original task folder");
  auto parent=SelectedBrowserDirectory(path.parent_path());
  if(parent.value<0)return SelectedScopeFail(env,"Saved browser file directory changed");
  const auto current=[&] {
    std::array<char,PATH_MAX> actual{};
    return fcntl(parent.value,F_GETPATH,actual.data())==0&&std::filesystem::path(actual.data())==path.parent_path()&&
        scope->Allows(env,publication->path,true);
  };
  const auto removed=RemovePublishedBrowserFile(parent.value,path.filename().string(),publication->identity,current);
  const bool closed=close(parent.value)==0;parent.value=-1;
  if(removed.uncertain||!closed)scope->MarkUnknown();
  if(!removed.error.empty())return SelectedScopeFail(env,removed.error.c_str());
  if(!closed)return SelectedScopeFail(env,"Saved browser file descriptor closure is unknown");
  publication->removed=true;
  return result;
}
void FinalizeBrowserPublication(napi_env,void* data,void*) {delete static_cast<SelectedBrowserPublication*>(data);}
napi_value SelectedPublishOwnedBrowserDownload(napi_env env,napi_callback_info info) {
  SelectedBrowserPublication publication;
  auto path=SelectedPublishBrowserDownloadImpl(env,info,&publication);
  if(!path)return nullptr;
  napi_value result,remove;
  if(napi_create_object(env,&result)!=napi_ok)return nullptr;
  auto* retained=new SelectedBrowserPublication(std::move(publication));
  if(napi_create_function(env,"remove",NAPI_AUTO_LENGTH,SelectedRemoveBrowserPublication,retained,&remove)!=napi_ok){delete retained;return nullptr;}
  if(napi_add_finalizer(env,remove,retained,FinalizeBrowserPublication,nullptr,nullptr)!=napi_ok){delete retained;return nullptr;}
  if(napi_set_named_property(env,result,"path",path)!=napi_ok||napi_set_named_property(env,result,"remove",remove)!=napi_ok||
      napi_object_freeze(env,result)!=napi_ok)return nullptr;
  return result;
}
