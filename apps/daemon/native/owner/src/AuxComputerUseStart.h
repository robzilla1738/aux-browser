// Who may start the Computer Use helper, answered by the daemon itself.
//
// macOS starts the helper only as a child of the daemon (its parent launch constraint). A command the daemon runs
// for a chat is a child of the daemon too, and with the account's command sandbox off it can exec the helper
// itself, under any sandbox profile it writes and holding the helper's stdio: nothing the helper is given at
// start (arguments, environment, descriptors, a profile) is out of such a command's reach. So the helper asks
// (apps/computer-use-helper/Sources/AuxOwnerStart/start.c): before it reads a command it sends one Mach message
// to the name its parent listens on, and works only on the answer. Both ends are named by the kernel, in each
// message's audit trailer, and by nothing a process can write:
// - the daemon answers only a process it spawned as its Computer Use helper and has not reaped (the pid stays
//   through sandbox-exec's exec and the helper's own re-exec; a pid is not given to another process before its
//   parent reaps it, and a helper stops being answered before it is reaped);
// - the helper takes the answer only from its parent's pid, so another process listening on the name is no use.
// A chat command that execs the helper is asked about under its own pid, which the daemon did not start as a
// helper, and is not answered.
#pragma once
#include <mach/mach.h>
#include <servers/bootstrap.h>
#include <sys/wait.h>
#include <unistd.h>
#include <cerrno>
#include <mutex>
#include <set>
#include <string>
#include <thread>

class AuxComputerUseStart {
 public:
  static constexpr mach_msg_id_t kAsk=0x41757801,kAnswer=0x41757802;
  static AuxComputerUseStart& Shared(){static auto* state=new AuxComputerUseStart;return *state;}
  static std::string Name(pid_t daemon){return "dev.aux.browser.daemon.computer-use.start."+std::to_string(daemon);}
  // Whether this process listens on its name (from the first call on). False: no helper can start.
  bool Listening() {
    std::lock_guard<std::mutex> lock(mutex_);
    if(port_!=MACH_PORT_NULL)return true;
    mach_port_t receive=MACH_PORT_NULL;
    if(bootstrap_check_in(bootstrap_port,Name(getpid()).c_str(),&receive)!=KERN_SUCCESS||receive==MACH_PORT_NULL)return false;
    port_=receive;std::thread([this,receive]{Serve(receive);}).detach();return true;
  }
  // A helper this process spawned, still stopped: answered from now until Forget or Reap.
  bool Admit(pid_t pid){if(pid<=1||!Listening())return false;std::lock_guard<std::mutex> lock(mutex_);started_.insert(pid);return true;}
  void Forget(pid_t pid){std::lock_guard<std::mutex> lock(mutex_);started_.erase(pid);}
  // waitpid(pid, status, WNOHANG) for an admitted helper: it is forgotten before its pid is free for another process.
  pid_t Reap(pid_t pid,int* status) {
    std::lock_guard<std::mutex> lock(mutex_);
    const auto result=waitpid(pid,status,WNOHANG);
    if(result==pid||(result<0&&errno!=EINTR))started_.erase(pid);
    return result;
  }
 private:
  std::mutex mutex_;
  std::set<pid_t> started_;
  mach_port_t port_=MACH_PORT_NULL;
  void Serve(mach_port_t port) {
    for(;;){
      // A question is a bare header. Anything larger is dropped by the kernel (no MACH_RCV_LARGE), anything else here.
      struct{mach_msg_header_t header;mach_msg_audit_trailer_t trailer;}asked{};
      const auto received=mach_msg(&asked.header,MACH_RCV_MSG|MACH_RCV_TRAILER_TYPE(MACH_MSG_TRAILER_FORMAT_0)|MACH_RCV_TRAILER_ELEMENTS(MACH_RCV_TRAILER_AUDIT),
        0,sizeof(asked),port,MACH_MSG_TIMEOUT_NONE,MACH_PORT_NULL);
      if(received==MACH_RCV_TOO_LARGE)continue;
      if(received!=KERN_SUCCESS)return;
      const bool question=asked.header.msgh_id==kAsk&&asked.header.msgh_size==sizeof(mach_msg_header_t)&&!(asked.header.msgh_bits&MACH_MSGH_BITS_COMPLEX)&&
        MACH_MSGH_BITS_REMOTE(asked.header.msgh_bits)==MACH_MSG_TYPE_MOVE_SEND_ONCE&&asked.trailer.msgh_trailer_size>=sizeof(mach_msg_audit_trailer_t);
      // audit_token_to_pid: the pid is the token's sixth value.
      const auto asker=pid_t(asked.trailer.msgh_audit.val[5]);
      std::lock_guard<std::mutex> lock(mutex_);
      if(!question||!started_.contains(asker)){mach_msg_destroy(&asked.header);continue;}
      mach_msg_header_t answer{};
      answer.msgh_bits=MACH_MSGH_BITS(MACH_MSG_TYPE_MOVE_SEND_ONCE,0);answer.msgh_size=sizeof(answer);answer.msgh_remote_port=asked.header.msgh_remote_port;answer.msgh_id=kAnswer;
      if(mach_msg(&answer,MACH_SEND_MSG|MACH_SEND_TIMEOUT,sizeof(answer),0,MACH_PORT_NULL,1000,MACH_PORT_NULL)!=KERN_SUCCESS)mach_msg_destroy(&answer);
    }
  }
};
