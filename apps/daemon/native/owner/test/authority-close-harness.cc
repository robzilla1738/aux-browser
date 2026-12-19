// Exercises the daemon authority server's real Service() and Close()
// (src/AuxNativePeerTransport.cc, compiled into this file as the daemon builds
// it) on a real Mach port. The prepared-authority backend is stubbed: these
// checks never reach it except to close it. The browser registration exchange
// is skipped by setting the generation it would have recorded.
#include "AuxNativePeerTransport.cc"

#include <chrono>
#include <cstdio>
#include <future>
#include <thread>

namespace {
std::atomic<int> backend_calls{0};
int32_t Called() { backend_calls.fetch_add(1); return -1; }
}  // namespace

extern "C" {
uint64_t AuxCreatePreparedDaemonAuthority(uint64_t) { return 1; }
int32_t AuxClosePreparedDaemonAuthority(uint64_t) { return 0; }
void AuxReleasePreparedDaemonAuthority(uint64_t) {}
int32_t AuxBeginPreparedDaemonSignature(uint64_t, uint64_t, const uint8_t*, const uint8_t*, uint8_t*, uint32_t, uint32_t*) { return Called(); }
int32_t AuxBeginPreparedDaemonPublicKeys(uint64_t, uint64_t, const uint8_t*, uint8_t*, uint32_t, uint32_t*) { return Called(); }
int32_t AuxBeginPreparedDaemonInboxKey(uint64_t, uint64_t, const uint8_t*, uint8_t*, uint32_t, uint32_t*) { return Called(); }
int32_t AuxBeginPreparedBrowserStartup(uint64_t, uint64_t, const uint8_t*, uint8_t*, uint32_t, uint32_t*) { return Called(); }
int32_t AuxObservePreparedDaemonAuthority(uint64_t, uint64_t, const uint8_t*, uint8_t*, uint32_t, uint32_t*) { return Called(); }
int32_t AuxAckPreparedDaemonAuthority(uint64_t, uint64_t, const uint8_t*) { return Called(); }
int32_t AuxBeginPreparedNativeHost(uint64_t, uint64_t, const uint8_t*, const uint8_t*, uint32_t, uint8_t*, uint32_t, uint32_t*) { return Called(); }
int32_t AuxBeginPreparedUiCapture(uint64_t, uint64_t, const uint8_t*, const uint8_t*, uint32_t, uint8_t*, uint32_t, uint32_t*) { return Called(); }
int32_t AuxCopyAuthenticatedFreshChildParentDescriptor(const void*, const void*, const uint8_t*, uint32_t, int32_t*) { return -1; }
int32_t AuxCopyAuthenticatedFreshColdHomeDescriptor(uint64_t, int32_t*) { return -1; }
}

namespace {
using namespace aux::peer;
using Clock = std::chrono::steady_clock;
// The connection state is private to the transport; take its type from the
// server that holds it rather than widening the header for a test.
using ConnectionState = std::remove_cv_t<decltype(std::declval<AuthorityServer&>().connection)>::element_type;

struct Fixture {
  std::shared_ptr<ConnectionState> state;
  std::shared_ptr<AuthorityServer> server;
};

Fixture Open() {
  mach_port_t endpoint = MACH_PORT_NULL;
  mach_port_allocate(mach_task_self(), MACH_PORT_RIGHT_RECEIVE, &endpoint);
  mach_port_insert_right(mach_task_self(), endpoint, endpoint, MACH_MSG_TYPE_MAKE_SEND);
  SecRequirementRef requirement = nullptr;
  SecRequirementCreateWithString(CFSTR("anchor apple"), kSecCSDefaultFlags, &requirement);
  const std::array<uint8_t, 20> hash{};
  auto policy = ExactCodePolicy::CopyNativePolicy(requirement, hash);
  CFRelease(requirement);
  ParentExchange verified{ExchangeStatus::authenticated, 1, getppid(), 0};
  auto state = std::make_shared<ConnectionState>(NativeSendRight::AdoptReceivedRight(endpoint),
      policy, *ReadBirth(getppid(), 0), verified);
  auto server = std::make_shared<AuthorityServer>(state, 1, 1);
  server->generation = 1;  // What a registration with the browser records.
  return {state, server};
}

uint64_t Active(AuthorityServer& server) {
  std::lock_guard<std::mutex> lock(server.mutex);
  return server.active_receives + server.active_operations;
}

natural_t Queued(AuthorityServer& server) {
  mach_port_status_t status{};
  mach_msg_type_number_t count = MACH_PORT_RECEIVE_STATUS_COUNT;
  mach_port_get_attributes(mach_task_self(), server.receiver.get(), MACH_PORT_RECEIVE_STATUS,
                           reinterpret_cast<mach_port_info_t>(&status), &count);
  return status.mps_msgcount;
}

bool Settled(Fixture& fixture) {
  std::lock_guard<std::mutex> lock(fixture.state->mutex);
  std::lock_guard<std::mutex> server_lock(fixture.server->mutex);
  return fixture.server->active_receives == 0 && fixture.server->active_operations == 0 &&
      !fixture.server->cleanup_unresolved && fixture.state->snapshot.active_checks == 0;
}

// A receive blocked in its 2 s window returns as closed as soon as Close() runs.
bool CloseWakesBlockedReceive(long long* waited_ms) {
  auto fixture = Open();
  auto& server = *fixture.server;
  auto serviced = std::async(std::launch::async, [&] { return server.Service(2000); });
  while (Active(server) == 0) std::this_thread::yield();
  std::this_thread::sleep_for(std::chrono::milliseconds(200));  // Inside mach_msg by now.
  const auto closing = Clock::now();
  const auto first_close = server.Close();
  const auto status = serviced.get();
  *waited_ms = std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - closing).count();
  return status == -2 && (first_close == 0 || first_close == 1) && server.Close() == 0 &&
      Settled(fixture) && Queued(server) == 0 && backend_calls.load() == 0;
}

// With nothing blocked, Close() queues nothing and a later receive never starts.
bool CloseWithNothingBlocked() {
  auto fixture = Open();
  auto& server = *fixture.server;
  const auto closed = server.Close();
  const auto queued = Queued(server);
  const auto started = Clock::now();
  const auto status = server.Service(2000);
  return closed == 0 && queued == 0 && status == -2 &&
      Clock::now() - started < std::chrono::milliseconds(100) && Settled(fixture);
}

// The wake's exact message sent while the server is open is no wake: it is
// refused as a malformed request (closing the server, as any malformed request
// does) and never reaches the backend.
bool WakeShapedMessageWhileOpenIsRefused() {
  auto fixture = Open();
  auto& server = *fixture.server;
  server.WakeReceive();
  const auto status = server.Service(2000);
  bool closed;
  {
    std::lock_guard<std::mutex> lock(server.mutex);
    closed = server.closed;
  }
  return status == -1 && closed && Settled(fixture) && backend_calls.load() == 0;
}

mach_port_urefs_t SendRefs(mach_port_t name) {
  mach_port_urefs_t refs = 0;
  mach_port_get_refs(mach_task_self(), name, MACH_PORT_RIGHT_SEND, &refs);
  return refs;
}

// Holds `port` at a queue of one, full, so the next send is refused at once.
void Fill(mach_port_t port) {
  mach_port_limits_t limits{1};
  mach_port_set_attributes(mach_task_self(), port, MACH_PORT_LIMITS_INFO,
                           reinterpret_cast<mach_port_info_t>(&limits), MACH_PORT_LIMITS_INFO_COUNT);
  mach_msg_header_t message{};
  message.msgh_bits = MACH_MSGH_BITS(MACH_MSG_TYPE_COPY_SEND, 0);
  message.msgh_size = sizeof(message);
  message.msgh_remote_port = port;
  mach_msg(&message, MACH_SEND_MSG | MACH_SEND_TIMEOUT, sizeof(message), 0, MACH_PORT_NULL, 0, MACH_PORT_NULL);
}

// A send the kernel refuses comes back pseudo-received; releasing it leaves
// every send right with the references it had: the browser endpoint and the
// server's own port (Register's descriptor, and the wake's destination).
bool RefusedSendsKeepTheirRights() {
  auto fixture = Open();
  auto& server = *fixture.server;
  const mach_port_t endpoint = fixture.state->endpoint.BorrowNativeName(), own = server.receiver.get();
  Fill(endpoint);
  Fill(own);
  const auto endpoint_refs = SendRefs(endpoint), own_refs = SendRefs(own);
  const auto registered = server.Register(1);
  server.WakeReceive();
  return registered == 1 && SendRefs(endpoint) == endpoint_refs && SendRefs(own) == own_refs &&
      Settled(fixture);
}
}  // namespace

int main() {
  long long waited_ms = -1;
  const bool woken = CloseWakesBlockedReceive(&waited_ms);
  const bool idle = CloseWithNothingBlocked();
  const bool refused = WakeShapedMessageWhileOpenIsRefused();
  const bool rights = RefusedSendsKeepTheirRights();
  printf("{\"woken\":%s,\"wokenWithinMs\":%lld,\"idle\":%s,\"refused\":%s,\"rights\":%s}\n",
         woken ? "true" : "false", waited_ms, idle ? "true" : "false", refused ? "true" : "false",
         rights ? "true" : "false");
  return 0;
}
