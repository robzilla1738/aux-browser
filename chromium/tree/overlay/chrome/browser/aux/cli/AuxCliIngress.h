#pragma once
#include "AuxCliSealedImages.h"
#include "AuxCliWire.h"
#include <array>
#include <atomic>
#include <memory>
#include <string>
#include <string_view>
#include <vector>
namespace aux::cli {
// How a request to the running browser ended. Only `answered` means Aux
// replied: `code` is its exit code and `reply` its answer (JSON, or the text
// aux ask prints). Every other kind is this CLI's own, with no reply: why no
// answer came, and the exit code the CLI returns for it.
enum class Delivery {
  answered,
  not_running,    // 69: no Aux registered this CLI's locator.
  no_answer,      // 75: Aux is registered but didn't take the request.
  lost,           // 74, 75 or 78: Aux quit or restarted mid-request, or its answer was malformed.
  unverified,     // 78: what answered isn't the Aux this CLI belongs to.
  bad_arguments,  // 64: too many arguments, or too long for the request.
  local_failure,  // 78: this process couldn't set up the channel.
  interrupted,    // 130: the person or the caller stopped the wait.
};
struct Forwarded { Delivery delivery=Delivery::answered; int code=0; std::string reply; };
// What to tell the person when no answer came. Only not_running says to open
// Aux; interrupted says nothing.
std::string_view Explain(Delivery);
// Native terminal frontend. Performs a credential-free audited Hello before
// sending argv/environment or any actual stdio/directory capabilities.
// A native open's answer is its exit code alone.
Forwarded ForwardTerminalInvocation(int argc,char* argv[]);
// The reply is returned, not printed; SIGINT, SIGTERM and SIGHUP end the wait.
Forwarded ForwardTerminalReadOnlyQuery(int argc,char* argv[]);
// The same route for a caller that outlives the query, as aux mcp does:
// `arguments` is argv without the program name, signal handlers stay as they
// are, and `cancelled` ends the wait without telling the browser. Safe to
// call from several threads at once.
Forwarded QueryBrowser(const std::vector<std::string>& arguments,const std::atomic_bool& cancelled);
class Invocation final {
 public:
  ~Invocation();
  Invocation(const Invocation&)=delete;Invocation& operator=(const Invocation&)=delete;
  bool Current()const;
  bool IsReadOnlyQuery()const;
  const Arguments& arguments()const;
  int directory()const;
  int input()const;int output()const;int error()const;
  // Returns only an authenticated request signal, never child completion.
  int PollSignal(uint32_t timeout_ms);
 private:
  struct State;explicit Invocation(std::unique_ptr<State>);
  std::unique_ptr<State> state_;
  friend class Ingress;
  friend class BrowserInvocation;
  friend class ManualProfileApprovalRequest;
  friend class ApprovedCliInvocation;
  friend class NativeOpenService;
  friend class NativeOpenOperation;
  audit_token_t KernelPeerForNativeAdmission() const;
  bool CompleteAfterObservedExit(int exit_code);
  bool CompleteAfterNativeOpenResult(int exit_code);
  bool CompleteReadOnlyQuery(std::string_view json, int exit_code);
};
class Ingress final {
 public:
  static std::unique_ptr<Ingress> CreateForActualBrowser();
  ~Ingress();
  // Call on an owned native service thread. Result retains the peer, private
  // channel, cwd/stdin/out/err. It grants no installation/profile authority.
  std::unique_ptr<Invocation> ReceiveOne(uint32_t timeout_ms);
  void CloseAdmission();
  bool AdmissionClosed() const;
  static size_t UnresolvedSendRights();
 private:
  struct State;explicit Ingress(std::shared_ptr<State>);
  std::shared_ptr<State> state_;
};
}
