#pragma once
#include <mach/mach.h>
#include <array>
#include <cstddef>
#include <cstring>
#include <string_view>
#include <cstdint>
#include <span>
#include <string>
#include <utility>
#include <vector>

namespace aux::cli {
inline constexpr mach_msg_id_t kInvoke = 0x41584351; // AXCQ
inline constexpr mach_msg_id_t kCompleted = 0x41584352; // AXCR
inline constexpr mach_msg_id_t kReadOnlyQuery = 0x41584354; // AXCT
inline constexpr mach_msg_id_t kReadOnlyResult = 0x41584355; // AXCU
inline constexpr uint32_t kVersion = 1;
inline constexpr size_t kArgumentLimit = 256;
inline constexpr size_t kArgumentBytes = 8192;
inline constexpr size_t kPayloadLimit = 65536;
inline constexpr size_t kEnvironmentLimit = 64;
using Nonce = std::array<uint8_t, 32>;
// C main ABI only: the OS supplies exactly argc argv pointers and each
// argument is a NUL-terminated C string. Convert that boundary once, bounded
// by the existing argument limits, then use owned strings/ranges exclusively.
inline bool CopyNativeMainArguments(int argc, char* argv[],
                                    std::vector<std::string>* output) {
  if (!output || !argv || argc < 1 ||
      static_cast<size_t>(argc - 1) > kArgumentLimit) return false;
  std::span<char* const> native;
#pragma clang unsafe_buffer_usage begin
  native = std::span<char* const>(argv, static_cast<size_t>(argc));
#pragma clang unsafe_buffer_usage end
  std::vector<std::string> copied;
  for (const char* argument : native.subspan(1)) {
    if (!argument) return false;
    // The sole bounded libc scan is at the actual NUL-terminated main ABI.
#pragma clang unsafe_buffer_usage begin
    const size_t length = strnlen(argument, kArgumentBytes + 1);
#pragma clang unsafe_buffer_usage end
    if (length > kArgumentBytes) return false;
    std::span<const char> bytes;
#pragma clang unsafe_buffer_usage begin
    bytes = std::span<const char>(argument, length);
#pragma clang unsafe_buffer_usage end
    copied.emplace_back(bytes.begin(), bytes.end());
  }
  *output = std::move(copied);
  return true;
}

// Fileports: directory, stdin, stdout, stderr. These kernel capabilities never
// select an Aux installation/profile/owner. Native admission is separate.
struct Request {
  mach_msg_header_t header{};
  mach_msg_body_t body{};
  std::array<mach_msg_port_descriptor_t, 4> files{};
  uint32_t version = kVersion;
  uint32_t payload_bytes = 0;
  Nonce nonce{};
  std::array<uint8_t, kPayloadLimit> payload{};
};
struct Completion {
  mach_msg_header_t header{};
  uint32_t version = kVersion;
  int32_t exit_code = 78;
  Nonce nonce{};
};
// Authenticated arguments and a reply only: a metadata query or one agent turn.
// No fileports, provider tokens or process role.
struct ReadOnlyRequest {
  mach_msg_header_t header{};
  uint32_t version = kVersion;
  uint32_t payload_bytes = 0;
  Nonce nonce{};
  std::array<uint8_t, kPayloadLimit> payload{};
};
struct ReadOnlyCompletion {
  mach_msg_header_t header{};
  uint32_t version = kVersion;
  int32_t exit_code = 78;
  Nonce nonce{};
  uint32_t payload_bytes = 0;
  std::array<uint8_t, kPayloadLimit> payload{};
};
size_t ReadOnlyRequestBytes(uint32_t);
size_t ReadOnlyCompletionBytes(uint32_t);
struct Arguments {
  std::vector<std::string> argv;
  std::vector<std::pair<std::string, std::string>> environment;
};
// Fixed non-loader CLI options. None is read as native root/role authority.
bool IsCliEnvironmentName(std::string_view name);
// Subset of IsCliEnvironmentName for non-credential AI-tool identification
// variables safe to forward alongside read-only/tool-open queries.
bool IsCliToolEnvironmentName(std::string_view name);
void CollectCliToolEnvironment(
    std::vector<std::pair<std::string, std::string>>* output);
// Resolves the local AI tool controller name (1-64 UTF-8 bytes, trimmed and
// control-free) from an explicit --client value or allowlisted tool env vars.
std::string DetectCliToolController(
    std::string_view explicit_client,
    std::span<const std::pair<std::string, std::string>> environment);
std::string DetectCurrentProcessToolController(std::string_view explicit_client);
// Errors from tool-routed `aux open` where ordinary OS open should take over
// (daemon unavailable or no visible window open for the chosen profile).
bool ShouldFallbackToolOpenError(std::string_view error);
bool Encode(const Arguments&, std::vector<uint8_t>*);
bool Decode(std::span<const uint8_t>, Arguments*);
size_t RequestBytes(uint32_t payload_bytes);
// Apple libsyscall only treats these send errors as recoverable for cleanup.
inline bool RecoverableSendError(mach_msg_return_t result) {
  return result == MACH_SEND_INVALID_DEST || result == MACH_SEND_TIMED_OUT ||
      result == MACH_SEND_INTERRUPTED;
}
// A message the kernel refused to queue (RecoverableSendError) comes back
// pseudo-received: the destination as a send right this task now holds, the
// reply right in the local slot and any body rights. Release them as libsyscall
// does; a right never copied in keeps its COPY/MAKE disposition and is untouched.
inline void DestroyUnsent(mach_msg_header_t* header) {
  const auto local = MACH_MSGH_BITS_LOCAL(header->msgh_bits);
  if (local == MACH_MSG_TYPE_MOVE_SEND || local == MACH_MSG_TYPE_MOVE_SEND_ONCE) {
    mach_port_deallocate(mach_task_self(), header->msgh_local_port);
    header->msgh_local_port = MACH_PORT_NULL;
  }
  mach_msg_destroy(header);
}
}
