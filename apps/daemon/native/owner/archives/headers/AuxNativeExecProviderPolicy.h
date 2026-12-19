#pragma once
#include <uv.h>
#include <cstring>
#include "AuxNativeExecDescriptorPolicy.h"
// The one child a browser-only daemon may spawn: provider-cli/process.mjs's
// watchdog around one absolute program, leading its own process group, with
// three stdio slots plus the pipe whose close tells the watchdog the daemon
// is gone. Which program is the JS caller's choice: a catalog CLI, the login
// shell that reports PATH, /usr/bin/open for Terminal, or a local agent the
// person added. Anything else, including every other shape of spawn in the
// daemon, stays EPERM here.
extern "C" void* AuxNativeProviderExecBeginCurrent(void) noexcept;
inline constexpr char kAuxProviderWatchdog[] =
    "trap : TERM INT HUP; (read _ <&3; kill -KILL 0) & watch=$!; "
    "\"$@\" 3<&-; code=$?; kill \"$watch\" 2>/dev/null; exit \"$code\"";
// The watchdog's $0. `aux-cli` starts the program inside the launcher's sandbox profile
// (AuxExecSpawnEnvelope.h); `aux-cli-unconfined` starts it as given, with no profile: a chat
// command or a CLI turn in Full access, or a command the person let run outside the chat's
// sandbox. Aux's secrets are kept by the Keychain, not by the profile, so a program the person
// gave full access may run its own sandboxes (Codex, Claude Code, swift build, Nix, Bazel).
inline constexpr char kAuxProviderName[] = "aux-cli";
inline constexpr char kAuxProviderUnconfinedName[] = "aux-cli-unconfined";
inline bool AuxExecProviderNamed(const char* name) noexcept {
  return name && (!std::strcmp(name, kAuxProviderName) || !std::strcmp(name, kAuxProviderUnconfinedName));
}
inline bool AuxExecProviderOptionsAllowed(const uv_process_options_t& options) noexcept {
  if (!(options.flags & UV_PROCESS_DETACHED) ||
      (options.flags & (UV_PROCESS_SETUID | UV_PROCESS_SETGID)) ||
      options.stdio_count != 4 || !options.stdio || !options.file || !options.args ||
      std::strcmp(options.file, "/bin/sh") != 0) return false;
  for (unsigned index = 0; index != 4; ++index) {
    const auto& entry = options.stdio[index];
    if (!AuxExecStdioFlagsAllowed(entry.flags) || (index == 3 && entry.flags == UV_IGNORE)) return false;
    if (entry.flags != UV_IGNORE &&
        (!entry.data.stream || entry.data.stream->type != UV_NAMED_PIPE ||
         reinterpret_cast<const uv_pipe_t*>(entry.data.stream)->ipc)) return false;
  }
  const char* const* argv = options.args;
  return argv[0] && !std::strcmp(argv[0], "/bin/sh") && argv[1] && !std::strcmp(argv[1], "-c") &&
      argv[2] && !std::strcmp(argv[2], kAuxProviderWatchdog) && AuxExecProviderNamed(argv[3]) &&
      argv[4] && argv[4][0] == '/';
}
