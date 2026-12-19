#include "AuxCliWire.h"
#include <algorithm>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <set>
namespace aux::cli {
namespace {
constexpr std::string_view kEnvironment[] = {
    "PATH","HOME","TMPDIR","TZ","LANG","LC_CTYPE","LC_MESSAGES","TERM",
    "TERM_PROGRAM","AUX_API_TOKEN","DAEMON_AUTH_JWT","DAEMON_BASE_URL",
    "AUX_RELEASE_BASE_URL","AUX_CLI_INSTALL_URL","AUX_CLI_LATEST_URL",
    "AUX_CLI_UPDATE_CHECK","AUX_MCP_DEBUG","CLAUDE_CONFIG_DIR","CODEX_HOME",
    "XDG_CONFIG_HOME","NO_COLOR","FORCE_COLOR","CLICOLOR_FORCE",
    "AUX_CLI_AUTH_PATH","AUX_CLI_INSTALL_DIR"};
// Exact allowlist matching apps/daemon/src/browser/tool-folder.ts.
constexpr const char* kToolEnvironment[] = {
    "AUX_CLIENT_NAME","AUX_TOOL_NAME",
    "GROK_BUILD","GROK_CLI",
    "CLAUDECODE","CLAUDE_CODE_ENTRYPOINT",
    "CODEX_THREAD_ID","CODEX_CI","CODEX_SANDBOX",
    "CURSOR_AGENT","CURSOR_TRACE_ID",
    "ANTIGRAVITY_AGENT","AGY_SESSION_ID",
    "OPENCODE","OPENCODE_CLIENT",
    "GEMINI_CLI",
    "DROID_CLI","FACTORY_DROID",
    "MUSE_CODE",
    "PI_CODING_AGENT",
    "WINDSURF_SESSION",
    "AIDER_SESSION"};
constexpr std::pair<std::string_view, std::string_view> kEnvToolMarkers[] = {
    {"GROK_BUILD", "Grok Build"},
    {"GROK_CLI", "Grok Build"},
    {"CLAUDECODE", "Claude Code"},
    {"CLAUDE_CODE_ENTRYPOINT", "Claude Code"},
    {"CODEX_THREAD_ID", "Codex"},
    {"CODEX_CI", "Codex"},
    {"CODEX_SANDBOX", "Codex"},
    {"CURSOR_AGENT", "Cursor"},
    {"CURSOR_TRACE_ID", "Cursor"},
    {"ANTIGRAVITY_AGENT", "Antigravity"},
    {"AGY_SESSION_ID", "Antigravity"},
    {"OPENCODE", "OpenCode"},
    {"OPENCODE_CLIENT", "OpenCode"},
    {"GEMINI_CLI", "Gemini CLI"},
    {"DROID_CLI", "Droid"},
    {"FACTORY_DROID", "Droid"},
    {"MUSE_CODE", "Muse Code"},
    {"PI_CODING_AGENT", "Pi"},
    {"WINDSURF_SESSION", "Windsurf"},
    {"AIDER_SESSION", "Aider"},
};
constexpr size_t kControllerLimit = 64;
std::string_view TrimAscii(std::string_view text) {
  while (!text.empty() &&
         (text.front() == ' ' || text.front() == '\t' ||
          text.front() == '\r' || text.front() == '\n')) {
    text.remove_prefix(1);
  }
  while (!text.empty() &&
         (text.back() == ' ' || text.back() == '\t' ||
          text.back() == '\r' || text.back() == '\n')) {
    text.remove_suffix(1);
  }
  return text;
}
std::string SanitizeController(std::string_view raw) {
  std::string cleaned;
  cleaned.reserve(std::min(raw.size(), kControllerLimit));
  for (const unsigned char c : TrimAscii(raw)) {
    if (c < 0x20 || c == 0x7f) continue;
    cleaned.push_back(static_cast<char>(c));
  }
  cleaned = std::string(TrimAscii(cleaned));
  if (cleaned.size() > kControllerLimit) {
    size_t cut = kControllerLimit;
    // Step back across UTF-8 continuation bytes so we never split a codepoint.
    while (cut > 0 && (static_cast<unsigned char>(cleaned[cut]) & 0xc0) == 0x80) {
      --cut;
    }
    cleaned.resize(cut);
    cleaned = std::string(TrimAscii(cleaned));
  }
  return cleaned;
}
bool IsTruthyEnvMarker(std::string_view raw) {
  const auto trimmed = TrimAscii(raw);
  if (trimmed.empty() || trimmed == "0") return false;
  if (trimmed.size() == 5) {
    std::string lower(trimmed);
    for (char& c : lower) {
      if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
    }
    if (lower == "false") return false;
  }
  return true;
}
std::string_view LookupEnv(
    std::span<const std::pair<std::string, std::string>> environment,
    std::string_view key) {
  for (const auto& [name, value] : environment) {
    if (name == key) return value;
  }
  return {};
}
void U32(std::vector<uint8_t>& out, uint32_t n) {
  for (int shift : {24,16,8,0}) out.push_back(static_cast<uint8_t>(n >> shift));
}
bool Text(std::vector<uint8_t>& out, std::string_view text) {
  if (text.size() > kArgumentBytes || text.find('\0') != std::string_view::npos ||
      out.size() + text.size() + 4 > kPayloadLimit) return false;
  U32(out, static_cast<uint32_t>(text.size()));
  out.insert(out.end(), text.begin(), text.end()); return true;
}
class Reader {
 public:
  explicit Reader(std::span<const uint8_t> bytes) : bytes_(bytes) {}
  bool U32(uint32_t& n) {
    if (bytes_.size() - offset_ < 4) return false;
    n=0; for (size_t i=0;i<4;++i) n=(n<<8)|bytes_[offset_++]; return true;
  }
  bool Text(std::string& text) {
    uint32_t size=0; if(!U32(size)||size>kArgumentBytes||bytes_.size()-offset_<size) return false;
    const auto value=bytes_.subspan(offset_,size);
    text.assign(value.begin(),value.end());offset_+=size;
    return text.find('\0')==std::string::npos;
  }
  bool Done() const { return offset_==bytes_.size(); }
 private: std::span<const uint8_t> bytes_; size_t offset_=0;
};
}
bool IsCliToolEnvironmentName(std::string_view name) {
  return std::any_of(std::begin(kToolEnvironment), std::end(kToolEnvironment),
                     [name](const char* entry) { return name == entry; });
}
bool IsCliEnvironmentName(std::string_view name) {
  return IsCliToolEnvironmentName(name) ||
         std::find(std::begin(kEnvironment), std::end(kEnvironment), name) !=
             std::end(kEnvironment);
}
void CollectCliToolEnvironment(
    std::vector<std::pair<std::string, std::string>>* output) {
  if (!output) return;
  for (const char* name : kToolEnvironment) {
    const char* raw = std::getenv(name);
    if (!raw) continue;
    const std::string_view value(raw);
    if (value.empty() || value.size() > kArgumentBytes) continue;
    if (output->size() >= kEnvironmentLimit) break;
    output->emplace_back(name, std::string(value));
  }
}
std::string DetectCliToolController(
    std::string_view explicit_client,
    std::span<const std::pair<std::string, std::string>> environment) {
  if (auto named = SanitizeController(explicit_client); !named.empty()) {
    return named;
  }
  for (const std::string_view key : {"AUX_CLIENT_NAME", "AUX_TOOL_NAME"}) {
    if (auto named = SanitizeController(LookupEnv(environment, key)); !named.empty()) {
      return named;
    }
  }
  for (const auto& [key, label] : kEnvToolMarkers) {
    if (IsTruthyEnvMarker(LookupEnv(environment, key))) {
      return std::string(label);
    }
  }
  return {};
}
std::string DetectCurrentProcessToolController(std::string_view explicit_client) {
  if (auto named = SanitizeController(explicit_client); !named.empty()) {
    return named;
  }
  std::vector<std::pair<std::string, std::string>> env;
  CollectCliToolEnvironment(&env);
  return DetectCliToolController({}, env);
}
bool ShouldFallbackToolOpenError(std::string_view error) {
  return error == "agent-locked-or-unbound" || error == "no-visible-window";
}
bool Encode(const Arguments& args, std::vector<uint8_t>* result) {
  if(!result||args.argv.size()>kArgumentLimit||args.environment.size()>kEnvironmentLimit)return false;
  std::vector<uint8_t> bytes;U32(bytes,static_cast<uint32_t>(args.argv.size()));
  for(const auto& arg:args.argv)if(!Text(bytes,arg))return false;
  U32(bytes,static_cast<uint32_t>(args.environment.size()));std::set<std::string> seen;
  for(const auto& [name,value]:args.environment)
    if(!IsCliEnvironmentName(name)||!seen.insert(name).second||!Text(bytes,name)||!Text(bytes,value))return false;
  if(bytes.size()>kPayloadLimit)return false;*result=std::move(bytes);return true;
}
bool Decode(std::span<const uint8_t> bytes, Arguments* result) {
  if(!result||bytes.size()>kPayloadLimit)return false;Reader reader(bytes);uint32_t argc=0,envc=0;
  if(!reader.U32(argc)||argc>kArgumentLimit)return false;Arguments args;args.argv.resize(argc);
  for(auto& arg:args.argv)if(!reader.Text(arg))return false;
  if(!reader.U32(envc)||envc>kEnvironmentLimit)return false;std::set<std::string> seen;
  for(uint32_t i=0;i<envc;++i){std::string name,value;if(!reader.Text(name)||!reader.Text(value)||!IsCliEnvironmentName(name)||!seen.insert(name).second)return false;args.environment.emplace_back(std::move(name),std::move(value));}
  if(!reader.Done())return false;*result=std::move(args);return true;
}
size_t ReadOnlyRequestBytes(uint32_t size) {
  return size <= kPayloadLimit ? (offsetof(ReadOnlyRequest, payload) + size + 3) & ~size_t{3} : 0;
}
size_t ReadOnlyCompletionBytes(uint32_t size) {
  return size <= kPayloadLimit ? (offsetof(ReadOnlyCompletion, payload) + size + 3) & ~size_t{3} : 0;
}
size_t RequestBytes(uint32_t payload_bytes) {
  return payload_bytes<=kPayloadLimit?(offsetof(Request,payload)+payload_bytes+3)&~size_t{3}:0;
}
}
