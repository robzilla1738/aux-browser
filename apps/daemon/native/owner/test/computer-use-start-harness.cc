// Stands where the daemon does for computer-use-start.test.mjs: starts the probe (the helper's own start question,
// apps/computer-use-helper/Sources/AuxOwnerStart/start.c) as its child and prints how each start ended, 0 answered
// and 77 refused.   harness PROBE daemon | harness PROBE impostor
#include "AuxComputerUseStart.h"
#include <spawn.h>
#include <csignal>
#include <cstdio>
#include <cstring>
#include <vector>

extern char** environ;
namespace {
// The profile that let a helper start before the daemon answered for it: anything can write it.
const char kOldMarkers[]="(version 1)(allow default)(allow mach-lookup (global-name \"dev.aux.browser.daemon.computer-use.owner-start\"))"
  "(deny mach-lookup (global-name \"dev.aux.browser.daemon.computer-use.other-start\"))";
enum class Start{admitted,unknown,forgotten};
int Run(const char* probe,bool sandboxed,Start start) {
  std::vector<const char*> argv;
  if(sandboxed)argv.insert(argv.end(),{"/usr/bin/sandbox-exec","-p",kOldMarkers});
  argv.insert(argv.end(),{probe,nullptr});
  posix_spawnattr_t attributes;posix_spawnattr_init(&attributes);posix_spawnattr_setflags(&attributes,POSIX_SPAWN_START_SUSPENDED);
  pid_t pid=-1;
  if(posix_spawn(&pid,argv[0],nullptr,&attributes,const_cast<char* const*>(argv.data()),environ))return -1;
  posix_spawnattr_destroy(&attributes);
  auto& starts=AuxComputerUseStart::Shared();
  if(start!=Start::unknown&&!starts.Admit(pid))return -2;
  if(start==Start::forgotten)starts.Forget(pid);
  kill(pid,SIGCONT);
  int status=0;
  for(;;){const auto reaped=start==Start::admitted?starts.Reap(pid,&status):waitpid(pid,&status,WNOHANG);if(reaped==pid)break;if(reaped<0&&errno!=EINTR)return -3;usleep(2000);}
  return WIFEXITED(status)?WEXITSTATUS(status):-4;
}
// Another process that holds the daemon's name and answers every question.
[[noreturn]] void Impostor(pid_t daemon,int ready) {
  mach_port_t port=MACH_PORT_NULL;
  const bool held=bootstrap_check_in(bootstrap_port,AuxComputerUseStart::Name(daemon).c_str(),&port)==KERN_SUCCESS;
  (void)write(ready,held?"1":"0",1);close(ready);
  for(;held;){
    struct{mach_msg_header_t header;mach_msg_audit_trailer_t trailer;}asked{};
    if(mach_msg(&asked.header,MACH_RCV_MSG,0,sizeof(asked),port,MACH_MSG_TIMEOUT_NONE,MACH_PORT_NULL)!=KERN_SUCCESS)break;
    mach_msg_header_t answer{};
    answer.msgh_bits=MACH_MSGH_BITS(MACH_MSG_TYPE_MOVE_SEND_ONCE,0);answer.msgh_size=sizeof(answer);answer.msgh_remote_port=asked.header.msgh_remote_port;answer.msgh_id=AuxComputerUseStart::kAnswer;
    mach_msg(&answer,MACH_SEND_MSG,sizeof(answer),0,MACH_PORT_NULL,MACH_MSG_TIMEOUT_NONE,MACH_PORT_NULL);
  }
  _exit(0);
}
}

int main(int argc,char** argv) {
  if(argc!=3)return 2;
  const char* probe=argv[1];
  if(!strcmp(argv[2],"daemon")){
    const int admitted=Run(probe,false,Start::admitted),throughSandboxExec=Run(probe,true,Start::admitted);
    printf("{\"admitted\":%d,\"admittedThroughSandboxExec\":%d,\"unknown\":%d,\"unknownUnderOldMarkers\":%d,\"forgotten\":%d}\n",
      admitted,throughSandboxExec,Run(probe,false,Start::unknown),Run(probe,true,Start::unknown),Run(probe,false,Start::forgotten));
    return 0;
  }
  // No daemon listening: its name is held by a sibling of the probe, which answers anyone.
  int ready[2];if(pipe(ready))return 3;
  const pid_t daemon=getpid(),impostor=fork();
  if(impostor==0){close(ready[0]);Impostor(daemon,ready[1]);}
  close(ready[1]);char held='0';(void)read(ready[0],&held,1);
  posix_spawnattr_t attributes;posix_spawnattr_init(&attributes);
  const char* args[]={probe,nullptr};pid_t pid=-1;int status=0;
  if(held!='1'||posix_spawn(&pid,probe,nullptr,&attributes,const_cast<char* const*>(args),environ))return 4;
  while(waitpid(pid,&status,0)<0&&errno==EINTR){}
  kill(impostor,SIGKILL);waitpid(impostor,nullptr,0);
  printf("{\"impostor\":%d}\n",WIFEXITED(status)?WEXITSTATUS(status):-4);
  return 0;
}
