// Private selected-session staged writer: a browser download (or a copy of one) written to disk in pieces, so its size is
// bounded by the browser's own download read (4 GiB) and the disk, not by a buffer in memory. The original file.access hook
// admits the destination before this deny-only native boundary, exactly as for publishBrowserDownload: the destination is
// checked when the stage opens and again before the rename, and the stage is a fresh O_EXCL file beside it that is removed
// on abort, close of the session, or finalisation. No descriptor or root is exposed.
constexpr napi_type_tag kSelectedWriterTag{0x4155585752495431ULL,0x53455353494f4e32ULL};
constexpr uint64_t kSelectedWriterMaximum=4ULL*1024*1024*1024;
struct SelectedFileWriter;
struct SelectedFileWriters {
  std::mutex mutex;
  std::vector<std::weak_ptr<SelectedFileWriter>> files;
};
SelectedFileWriters& SelectedWriters(){static auto* value=new SelectedFileWriters;return *value;}
struct SelectedFileWriter {
  std::shared_ptr<SelectedBuiltinScope> scope;
  std::mutex mutex;
  int fd=-1,parent=-1;
  std::string leaf,temporary;
  uint64_t written=0;
  bool finished=false,published=false,staged=false;
  // Ends the stage: a published file is left; anything else is closed and its stage removed. Finishes the scope's
  // operation exactly once.
  bool End() {
    bool physical=true,finish=false;
    {std::lock_guard lock(mutex);
      if(finished)return true;
      if(fd>=0&&close(fd)!=0)physical=false;fd=-1;
      if(staged&&!published&&parent>=0&&(unlinkat(parent,temporary.c_str(),0)!=0||fsync(parent)!=0))physical=false;
      if(parent>=0&&close(parent)!=0)physical=false;parent=-1;
      finished=true;finish=true;
    }
    if(!physical)scope->MarkUnknown();
    if(finish)scope->Finish();
    return physical;
  }
  ~SelectedFileWriter(){End();}
};
void StopSelectedFileWriters(SelectedBuiltinScope* scope) {
  std::vector<std::shared_ptr<SelectedFileWriter>> files;
  {std::lock_guard lock(SelectedWriters().mutex);for(auto& weak:SelectedWriters().files)
    if(auto file=weak.lock();file&&file->scope.get()==scope)files.push_back(file);}
  for(auto& file:files)file->End();
}
std::shared_ptr<SelectedFileWriter> SelectedWriterInfo(napi_env env,napi_callback_info info,size_t& count,napi_value* args) {
  napi_value self;void* data=nullptr;
  if(napi_get_cb_info(env,info,&count,args,&self,&data)!=napi_ok)return {};
  bool tagged=false;
  if(napi_check_object_type_tag(env,self,&kSelectedWriterTag,&tagged)!=napi_ok||!tagged)return {};
  void* wrapped=nullptr;
  if(napi_unwrap(env,self,&wrapped)!=napi_ok||!wrapped)return {};
  return *static_cast<std::shared_ptr<SelectedFileWriter>*>(wrapped);
}
napi_value SelectedFileWrite(napi_env env,napi_callback_info info) {
  size_t count=1;napi_value args[1];auto file=SelectedWriterInfo(env,info,count,args);
  void* data=nullptr;size_t size=0;
  if(!file||count!=1||napi_get_buffer_info(env,args[0],&data,&size)!=napi_ok||!file->scope->Current(env))
    return SelectedScopeFail(env,"Selected file writer closed");
  {
    std::lock_guard lock(file->mutex);
    if(file->finished||file->published||file->fd<0)return SelectedScopeFail(env,"Selected file writer closed");
    if(size>kSelectedWriterMaximum-file->written)return SelectedScopeFail(env,"A browser file is at most 4 GiB");
    size_t offset=0;
    while(offset<size) {
      auto n=write(file->fd,static_cast<unsigned char*>(data)+offset,size-offset);
      if(n<0&&errno==EINTR)continue;
      if(n<=0)return SelectedScopeFail(env,"Selected file write was interrupted");
      offset+=static_cast<size_t>(n);
    }
    file->written+=size;
  }
  napi_value result;napi_create_double(env,static_cast<double>(file->written),&result);return result;
}
napi_value SelectedFilePublish(napi_env env,napi_callback_info info) {
  size_t count=0;auto file=SelectedWriterInfo(env,info,count,nullptr);
  if(!file||!file->scope->Current(env))return SelectedScopeFail(env,"Selected file writer closed");
  std::string published;
  {
    std::lock_guard lock(file->mutex);
    if(file->finished||file->published||file->fd<0)return SelectedScopeFail(env,"Selected file writer closed");
    struct stat stable{};std::array<char,PATH_MAX> parent_path{};
    if(fstat(file->fd,&stable)!=0||!S_ISREG(stable.st_mode)||stable.st_nlink!=1||uint64_t(stable.st_size)!=file->written||
        fsync(file->fd)!=0||fcntl(file->parent,F_GETPATH,parent_path.data())!=0||!file->scope->Current(env))
      return SelectedScopeFail(env,"Selected file stage did not settle");
    published=(std::filesystem::path(parent_path.data())/file->leaf).string();
    if(!FixedPathAllowed(published,file->scope->captured.owner->handle,false)&&!file->scope->Allows(env,published,true))
      return SelectedScopeFail(env,"Original download destination changed");
    if(close(file->fd)!=0){file->fd=-1;file->scope->MarkUnknown();return SelectedScopeFail(env,"Selected file stage close is unknown");}
    file->fd=-1;
    if(renameat(file->parent,file->temporary.c_str(),file->parent,file->leaf.c_str())!=0)
      return SelectedScopeFail(env,"Selected file publication did not settle");
    file->published=true;
    struct stat identity{};
    if(fsync(file->parent)!=0||fstatat(file->parent,file->leaf.c_str(),&identity,AT_SYMLINK_NOFOLLOW)!=0||
        !BrowserPublishedDataMatches(stable,identity)||!file->scope->Current(env)) {
      file->scope->MarkUnknown();
      return SelectedScopeFail(env,"Published browser file identity changed");
    }
  }
  if(!file->End())return SelectedScopeFail(env,"Selected file writer closure is unknown");
  napi_value result;if(napi_create_string_utf8(env,published.data(),published.size(),&result)!=napi_ok)return nullptr;
  return result;
}
napi_value SelectedFileAbort(napi_env env,napi_callback_info info) {
  size_t count=0;auto file=SelectedWriterInfo(env,info,count,nullptr);
  if(!file||!file->End())return SelectedScopeFail(env,"Selected file stage removal is unknown");
  napi_value result;napi_get_undefined(env,&result);return result;
}
void SelectedWriterFinalize(napi_env,void* data,void*) {
  delete static_cast<std::shared_ptr<SelectedFileWriter>*>(data);
}
// openWriteFile(name, destination?): without a destination the file is the task's `artifacts/<sanitised name>` (as
// publishBrowserDownload names it); with one, that exact path, admitted as publishBrowserDownload admits it.
napi_value SelectedOpenWriteFile(napi_env env,napi_callback_info info) {
  size_t count=2;napi_value args[2];auto scope=SelectedScopeInfo(env,info,count,args);std::string name,destination;
  if(!scope||count<1||!SelectedReadString(env,args[0],name,1024)||(count==2&&!SelectedReadString(env,args[1],destination,PATH_MAX))||!scope->Begin(env))
    return SelectedScopeFail(env,"Original selected file writer is unavailable");
  auto file=std::make_shared<SelectedFileWriter>();file->scope=scope;
  FixedDescriptor parent;
  std::array<unsigned char,16> random{};arc4random_buf(random.data(),random.size());
  constexpr char hex[]="0123456789abcdef";std::string nonce;
  for(auto byte:random){nonce+=hex[byte>>4];nonce+=hex[byte&15];}
  if(destination.empty()) {
    int32_t fd=-1;
    if(AuxCopySelectedSessionDirectory(scope->captured.owner->handle,scope->session,2,&fd)!=0)
      return SelectedScopeFail(env,"Original task download directory is unavailable");
    FixedDescriptor task(fd);
    if(mkdirat(task.value,"artifacts",0700)!=0&&errno!=EEXIST)return SelectedScopeFail(env,"Task artifact directory is unavailable");
    parent=FixedDescriptor(openat(task.value,"artifacts",O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC));
    struct stat artifact_identity{};
    if(parent.value<0||fstat(parent.value,&artifact_identity)!=0||!S_ISDIR(artifact_identity.st_mode)||
        artifact_identity.st_uid!=geteuid()||(artifact_identity.st_mode&07022)||!SelectedBrowserEmptyAcl(parent.value))
      return SelectedScopeFail(env,"Task artifact directory changed");
    for(auto& c:name)if(!((c>='a'&&c<='z')||(c>='A'&&c<='Z')||(c>='0'&&c<='9')||c=='.'||c=='-'||c=='_'))c='_';
    if(name.empty()||name=="."||name=="..")name="download";
    file->leaf="browser-download-"+nonce+"-"+name.substr(0,128);
  } else {
    std::error_code error;auto path=std::filesystem::weakly_canonical(std::filesystem::absolute(destination,error),error);
    if(error||(!FixedPathAllowed(path.string(),scope->captured.owner->handle,false)&&!scope->Allows(env,path.string(),true)))
      return SelectedScopeFail(env,"Download destination is outside the admitted file boundary");
    parent=FixedOpenOutputDirectory(path.parent_path());file->leaf=path.filename().string();
    if(parent.value<0&&(errno==EPERM||errno==EACCES))return SelectedScopeFail(env,FixedAccessFailure(path.parent_path(),errno,"").c_str());
  }
  if(parent.value<0||file->leaf.empty())return SelectedScopeFail(env,"Download destination directory is unavailable");
  file->temporary=".aux-browser-download-"+nonce+".part";
  file->fd=openat(parent.value,file->temporary.c_str(),O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0600);
  file->parent=parent.value;parent.value=-1;
  file->staged=file->fd>=0;
  if(file->fd<0||!scope->Current(env))return SelectedScopeFail(env,"Download stage is unavailable");
  {std::lock_guard lock(SelectedWriters().mutex);std::erase_if(SelectedWriters().files,[](auto& weak){return weak.expired();});SelectedWriters().files.push_back(file);}
  napi_value object;
  if(napi_create_object(env,&object)!=napi_ok)return nullptr;
  const napi_property_descriptor methods[]={
    {"write",nullptr,SelectedFileWrite,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"publish",nullptr,SelectedFilePublish,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"abort",nullptr,SelectedFileAbort,nullptr,nullptr,nullptr,napi_default,nullptr}};
  auto* retained=new std::shared_ptr<SelectedFileWriter>(file);
  if(napi_type_tag_object(env,object,&kSelectedWriterTag)!=napi_ok||napi_wrap(env,object,retained,SelectedWriterFinalize,nullptr,nullptr)!=napi_ok){delete retained;return nullptr;}
  if(napi_define_properties(env,object,std::size(methods),methods)!=napi_ok)return nullptr;
  return object;
}
