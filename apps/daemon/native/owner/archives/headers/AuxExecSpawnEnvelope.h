#ifndef AUX_EXEC_SPAWN_ENVELOPE_H_
#define AUX_EXEC_SPAWN_ENVELOPE_H_

#include <uv.h>
#include <limits.h>
#include <stdlib.h>
#include <unistd.h>
#include <cstdint>
#include <cstring>
#include <string>
#include <string_view>
#include <vector>
#include "AuxNativeExecReservation.h"
#include "AuxNativeExecProviderPolicy.h"

// Native-only command formatting. This class grants no authority: its roots MUST
// come from AuxNativeExecCopyDeniedRoots on the same retained spawn reservation.
// The caller owns admission, descriptor exclusion, the real uv_spawn result and
// terminal observation. Missing roots or invalid options refuse before spawn.
//
// macOS applies one profile to a process and refuses a second, so a chat command
// the daemon wrote as `sandbox-exec -p POLICY -D NAME=VALUE... PROGRAM ARGS`
// (tools/sandbox.ts), alone or behind the provider watchdog, gets one sandbox
// here: the chat's policy, then this class's denials of the roots; the program
// runs directly under it. A rule on a named operation decides before a later
// one on its wildcard, and the later of two on the same operation decides. So
// the denials name every file operation the chat's policy names and come last.
// The policy may hold only the rule forms tools/sandbox.ts writes, so nothing
// in it can redefine a rule or leave a form open over the denials. Any other
// use of sandbox-exec as the admitted program refuses: there is no nested or
// roots-only fallback. A root the roots mark `chat_decides` (Aux's Tasks root,
// where a chat works) is left to such a chat command's policy; every other
// child is denied it and refused a working folder inside it.
//
// Behind the watchdog named `aux-cli-unconfined` (AuxNativeExecProviderPolicy.h) the program
// runs as given, with no profile at all: a Full access chat command or CLI turn, or a command
// the person let run outside the chat's sandbox. macOS cannot nest a second sandbox, so only
// without one can such a program use its own (Codex, Claude Code, swift build, Nix, Bazel).
// Aux's secrets do not depend on this profile: they are in the data-protection Keychain under
// Aux's access group, or sealed under a key derived from the Keychain-held device key.
// A program that uses sandbox-exec needs its own profile. The two
// forms do not mix.
class AuxExecSpawnEnvelope final {
 public:
  AuxExecSpawnEnvelope() = default;
  AuxExecSpawnEnvelope(const AuxExecSpawnEnvelope&) = delete;
  AuxExecSpawnEnvelope& operator=(const AuxExecSpawnEnvelope&) = delete;
  AuxExecSpawnEnvelope(AuxExecSpawnEnvelope&&) = delete;
  AuxExecSpawnEnvelope& operator=(AuxExecSpawnEnvelope&&) = delete;
  bool Prepare(const uv_process_options_t& options,
               const AuxExecNativeDeniedRoots& roots) noexcept {
    ready_ = false;
    arguments_.clear(); environment_.clear(); argv_.clear(); envp_.clear();
    cwd_.clear(); file_.clear();
    if (roots.version != 1 || roots.count == 0 || roots.count > 4 ||
        !options.file || !options.file[0] || !options.args || !options.args[0] ||
        !options.env || std::strcmp(options.file, options.args[0]) != 0) return false;
    // sandbox-exec does not preserve a separately customized argv[0]. Refuse that
    // unsupported shape instead of silently changing its semantics.
    char current[PATH_MAX], canonical[PATH_MAX];
    const char* requested = options.cwd;
    if (!requested) {
      if (!getcwd(current, sizeof(current))) return false;
      requested = current;
    }
    if (!realpath(requested, canonical)) return false;
    cwd_ = canonical;
    // The admitted program is args[0], or args[4] behind the provider watchdog.
    const size_t program = options.args[1] && !std::strcmp(options.args[0], "/bin/sh") &&
        !std::strcmp(options.args[1], "-c") && options.args[2] &&
        !std::strcmp(options.args[2], kAuxProviderWatchdog) &&
        AuxExecProviderNamed(options.args[3]) && options.args[4] ? 4 : 0;
    char* const* command = options.args + program;
    const bool chat = !std::strcmp(*command, "/usr/bin/sandbox-exec");
    if (program && !std::strcmp(options.args[3], kAuxProviderUnconfinedName)) {
      if (chat) return false;
      file_ = options.file;
      return Finish(options.args, options.env, 0);
    }
    std::string policy = "(version 1)\n(allow default)\n";
    std::string operations = "file-read* file-write* file-map-executable";
    std::vector<std::string> parameters;
    if (chat && !(command = ChatCommand(command, policy, operations, parameters))) return false;
    std::vector<std::string> denied;
    for (uint32_t i = 0; i < roots.count; ++i) {
      const char* root = roots.paths[i];
      const size_t length = strnlen(root, sizeof(roots.paths[i]));
      if (length <= 1 || length == sizeof(roots.paths[i]) || root[0] != '/' ||
          std::strchr(root, '\n') || std::strchr(root, '\r') || root[length - 1] == '/' ||
          !realpath(root, canonical) || std::strcmp(root, canonical) != 0) return false;
      // A root the chat's own policy decides (the Tasks root, where the chat
      // works): its command may run there, and reads and writes what its
      // policy allows. Every other child is denied it, and may not start there.
      if (chat && (roots.chat_decides >> i & 1u)) continue;
      if (Within(cwd_, root)) return false;
      bool duplicate = false;
      for (const auto& prior : denied) if (prior == root) duplicate = true;
      if (!duplicate) denied.emplace_back(root);
    }
    for (size_t i = 0; i < denied.size(); ++i) {
      const std::string parameter = "AUX_NATIVE_DENIED_ROOT_" + std::to_string(i);
      policy += "(deny " + operations + " (literal (param \"" +
          parameter + "\")) (subpath (param \"" + parameter + "\")))\n";
      policy += "(deny file-write-unlink (path-ancestors (param \"" + parameter + "\")))\n";
    }
    arguments_ = {"/usr/bin/sandbox-exec", "-p", policy};
    for (const auto& parameter : parameters) {
      arguments_.emplace_back("-D");
      arguments_.push_back(parameter);
    }
    for (size_t i = 0; i < denied.size(); ++i) {
      arguments_.emplace_back("-D");
      arguments_.push_back("AUX_NATIVE_DENIED_ROOT_" + std::to_string(i) + "=" + denied[i]);
    }
    arguments_.emplace_back("--");
    for (size_t i = 0; i < program; ++i) arguments_.emplace_back(options.args[i]);
    file_ = "/usr/bin/sandbox-exec";
    size_t bytes = 0;
    for (const auto& argument : arguments_) bytes += argument.size() + 1;
    return Finish(command, options.env, bytes);
  }
  const char* File() const noexcept { return ready_ ? file_.c_str() : nullptr; }
  char** Args() noexcept { return ready_ ? argv_.data() : nullptr; }
  const char* Cwd() const noexcept { return ready_ ? cwd_.c_str() : nullptr; }
  char** Env() noexcept { return ready_ ? envp_.data() : nullptr; }

 private:
  // The program's arguments after those already in arguments_ (`bytes` of them), and the
  // environment, within the system's argument limit.
  bool Finish(char* const* command, char* const* env, size_t bytes) noexcept {
    const long system_limit = sysconf(_SC_ARG_MAX);
    const size_t limit = system_limit > 0 && system_limit < 1048576
        ? static_cast<size_t>(system_limit) : 1048576;
    if (bytes >= limit) return false;
    if (!Copy(command, arguments_, bytes, limit) ||
        !Copy(env, environment_, bytes, limit)) return false;
    argv_.reserve(arguments_.size() + 1);
    envp_.reserve(environment_.size() + 1);
    for (auto& argument : arguments_) argv_.push_back(argument.data());
    for (auto& variable : environment_) envp_.push_back(variable.data());
    argv_.push_back(nullptr); envp_.push_back(nullptr);
    ready_ = true;
    return true;
  }
  static bool Within(const std::string& child, const std::string& root) noexcept {
    return child == root || (child.size() > root.size() &&
        child.compare(0, root.size(), root) == 0 && child[root.size()] == '/');
  }
  // The chat's policy and parameters out of the daemon's sandbox-exec command,
  // its file operations added to the denials', and where its program starts;
  // null for any other shape.
  static char* const* ChatCommand(char* const* args, std::string& policy, std::string& operations,
                                  std::vector<std::string>& parameters) noexcept {
    if (!args[1] || std::strcmp(args[1], "-p") != 0 || !args[2]) return nullptr;
    const size_t length = strnlen(args[2], kChatPolicyLimit + 1);
    if (length > kChatPolicyLimit) return nullptr;
    policy.assign(args[2], length);
    if (!ChatPolicyAllowed(policy, operations)) return nullptr;
    policy += '\n';
    size_t i = 3;
    for (; args[i] && !std::strcmp(args[i], "-D"); i += 2) {
      // NAME=VALUE; the AUX_NATIVE_ names are this class's own.
      const char* parameter = args[i + 1];
      if (!parameter || parameters.size() == kChatParameterLimit ||
          !std::strncmp(parameter, "AUX_NATIVE_", 11)) return nullptr;
      size_t name = 0;
      while ((parameter[name] >= 'A' && parameter[name] <= 'Z') || parameter[name] == '_' ||
             (parameter[name] >= '0' && parameter[name] <= '9')) ++name;
      if (name == 0 || parameter[name] != '=') return nullptr;
      parameters.emplace_back(parameter);
    }
    return args[i] && args[i][0] == '/' ? args + i : nullptr;
  }
  static bool Word(char c) noexcept {
    return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '*' || c == '-';
  }
  // `(version 1)` once and first, then `(allow ...)` and `(deny ...)` whose
  // members are operation names and these filters over strings, regex strings,
  // names and each other. No comment, quote, escape, definition or other call.
  static bool ChatPolicyAllowed(const std::string& text, std::string& operations) noexcept {
    static constexpr std::string_view kFilters[] = {
        "subpath", "literal", "regex", "param", "target", "global-name"};
    size_t depth = 0, rules = 0;
    bool head = false, version = false;
    for (size_t i = 0; i < text.size();) {
      const char c = text[i];
      if (c == ' ' || c == '\n') { ++i; continue; }
      if (c == '(') {
        if (head || depth == 3 || (depth == 1 && rules == 0)) return false;
        ++depth; head = true; ++i; continue;
      }
      if (c == ')') {
        if (head || depth == 0 || (depth == 1 && rules == 0 && !version)) return false;
        if (--depth == 0) ++rules;
        ++i; continue;
      }
      if (c == '"' || (c == '#' && i + 1 < text.size() && text[i + 1] == '"')) {
        if (head || depth < 2) return false;
        for (i += c == '#' ? 2 : 1; i < text.size() && text[i] != '"'; ++i)
          if (text[i] < ' ' || text[i] > '~' || text[i] == '\\') return false;
        if (i == text.size()) return false;
        ++i; continue;
      }
      size_t end = i;
      while (end < text.size() && Word(text[end])) ++end;
      if (end == i || depth == 0 ||
          (end < text.size() && !std::strchr(" \n()", text[end]))) return false;
      const std::string_view word(text.data() + i, end - i);
      if (head) {
        bool known = depth == 1 && (rules == 0 ? word == "version" : word == "allow" || word == "deny");
        if (depth > 1) for (const auto filter : kFilters) known = known || word == filter;
        if (!known) return false;
        head = false;
      } else if (rules == 0) {
        if (version || word != "1") return false;
        version = true;
      } else if (depth == 1 && word.starts_with("file-") &&
                 (' ' + operations + ' ').find(' ' + std::string(word) + ' ') == std::string::npos) {
        operations += ' ';
        operations += word;
      }
      i = end;
    }
    return depth == 0 && rules > 0;
  }
  static constexpr size_t kChatPolicyLimit = 65536, kChatParameterLimit = 1024;
  static bool Copy(char* const* source, std::vector<std::string>& destination,
                   size_t& bytes, size_t limit) noexcept {
    for (size_t i = 0; source[i]; ++i) {
      if (i >= 16384 || bytes >= limit) return false;
      const size_t length = strnlen(source[i], limit - bytes);
      if (length >= limit - bytes) return false;
      bytes += length + 1;
      destination.emplace_back(source[i], length);
    }
    return true;
  }
  // Allocation failure follows the host's normal fatal allocation behavior.
  // No recoverable-allocation or descendant-custody claim is made here.
  bool ready_ = false;
  std::string cwd_, file_;
  std::vector<std::string> arguments_, environment_;
  std::vector<char*> argv_, envp_;
};
#endif
