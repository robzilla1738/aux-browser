// Stands where ProcessWrap does for envelope.test.mjs: gives AuxExecSpawnEnvelope (archives/headers, as it is compiled into
// the daemon) a spawn and the denied roots, then prints the command it would start, or starts it and exits as it did.
//   harness print|run ROOT... -- FILE ARG...     3: the envelope refused the spawn
// A ROOT written chat:PATH is one a chat command's own policy decides (`chat_decides`, the Tasks root).
#include "AuxExecSpawnEnvelope.h"
// Built with AUX_MEMBER_PREPARE, the harness calls the Prepare compiled into an archive member (process_wrap.o, linked
// beside it) instead of its own copy of the header's: archive-member-spawn.test.mjs, the spawn as the daemon links it.
#ifdef AUX_MEMBER_PREPARE
bool MemberPrepare(AuxExecSpawnEnvelope*,const uv_process_options_t&,const AuxExecNativeDeniedRoots&)
    __asm("__ZN20AuxExecSpawnEnvelope7PrepareERK20uv_process_options_sRK24AuxExecNativeDeniedRoots");
#define PREPARE(envelope,options,roots) MemberPrepare(&(envelope),options,roots)
#else
#define PREPARE(envelope,options,roots) (envelope).Prepare(options,roots)
#endif
#include <spawn.h>
#include <sys/wait.h>
#include <cstdio>

extern char** environ;

int main(int argc,char** argv) {
  if(argc<5)return 2;
  const bool run=!strcmp(argv[1],"run");
  AuxExecNativeDeniedRoots roots{};roots.version=1;
  int at=2;
  for(;at<argc&&strcmp(argv[at],"--");++at){
    if(roots.count==AUX_EXEC_DENIED_ROOT_CAPACITY)return 2;
    const bool chat=!strncmp(argv[at],"chat:",5);
    if(chat)roots.chat_decides|=1u<<roots.count;
    snprintf(roots.paths[roots.count++],AUX_EXEC_DENIED_PATH_CAPACITY,"%s",argv[at]+(chat?5:0));
  }
  if(++at>=argc)return 2;
  uv_process_options_t options{};
  options.file=argv[at];options.args=argv+at;options.env=environ;
  AuxExecSpawnEnvelope envelope;
  if(!PREPARE(envelope,options,roots))return 3;
  if(!run){
    for(char** argument=envelope.Args();*argument;++argument)fwrite(*argument,1,strlen(*argument)+1,stdout);
    return 0;
  }
  // The watchdog reads descriptor 3 until the daemon goes, and ends its own group.
  int daemon[2];if(pipe(daemon)||chdir(envelope.Cwd()))return 4;
  posix_spawn_file_actions_t actions;posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_adddup2(&actions,daemon[0],3);
  posix_spawn_file_actions_addclose(&actions,daemon[1]);if(daemon[0]!=3)posix_spawn_file_actions_addclose(&actions,daemon[0]);
  posix_spawnattr_t attributes;posix_spawnattr_init(&attributes);
  posix_spawnattr_setflags(&attributes,POSIX_SPAWN_SETPGROUP);
  pid_t pid=-1;int status=0;
  if(posix_spawn(&pid,envelope.File(),&actions,&attributes,envelope.Args(),envelope.Env()))return 4;
  while(waitpid(pid,&status,0)<0&&errno==EINTR){}
  return WIFEXITED(status)?WEXITSTATUS(status):128+WTERMSIG(status);
}
