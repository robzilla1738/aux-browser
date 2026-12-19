#include "AuxCliOpenArguments.h"
#include <utility>
#include <vector>
namespace aux::cli {
namespace {
constexpr std::string_view kProfileRule = "--profile takes 1-256 characters, without slashes or control characters";
constexpr std::string_view kSpaceRule = "--space takes 1-256 characters, without control characters";
constexpr std::string_view kClientRule = "--client takes 1-64 characters, without control characters";
constexpr std::string_view kModelRule = "--model takes provider/model, such as grok-cli/grok-4.7-build-fast";
std::string_view TrimClient(std::string_view text) {
  while (!text.empty() && (text.front() == ' ' || text.front() == '\t')) text.remove_prefix(1);
  while (!text.empty() && (text.back() == ' ' || text.back() == '\t')) text.remove_suffix(1);
  return text;
}
bool ClientText(std::string_view text) {
  if (text.size() > 64) return false;
  for (const unsigned char c : text) if (c < 0x20 || c == 0x7f) return false;
  return true;
}
std::string Unexpected(std::string_view item) {
  return item.starts_with('-') ? "unknown option " + std::string(item)
                               : "unexpected argument \"" + std::string(item) + "\"";
}
}  // namespace
std::optional<std::string> ParseCliClientName(std::string_view value, std::string* problem) {
  const auto trimmed = TrimClient(value);
  if (trimmed.empty() || !ClientText(trimmed)) {
    if (problem) *problem = kClientRule;
    return std::nullopt;
  }
  return std::string(trimmed);
}
OpenArguments ParseNativeOpenArguments(std::span<const std::string> args, std::string* problem) {
  if (args.empty() || args.front() != "open") return {OpenParseStatus::unsupported,{},{},{},{}};
  if (args.size()==2 && args[1]=="--help") return {OpenParseStatus::help,{},{},{},{}};
  const auto refuse = [problem](std::string_view why) { if (problem) *problem = why; return OpenArguments{}; };
  OpenArguments parsed; bool literal=false, profile_seen=false, space_seen=false, client_seen=false;
  for (size_t i=1;i<args.size();++i) {
    const auto& item=args[i];
    if (item.empty() || item.find('\0')!=std::string::npos) return refuse("an argument is empty");
    if (!literal && item=="--") { literal=true; continue; }
    if (!literal && (item=="--profile" || item.starts_with("--profile="))) {
      if (profile_seen) return refuse("--profile is given twice");
      profile_seen=true;
      if (item=="--profile") { if (++i==args.size()) return refuse("--profile needs a value"); parsed.profile=args[i]; }
      else parsed.profile=item.substr(10);
      if (parsed.profile.empty() || parsed.profile.size()>256 ||
          parsed.profile.find_first_of("/\\\0",0,3)!=std::string::npos) return refuse(kProfileRule);
      continue;
    }
    if (!literal && (item=="--space" || item.starts_with("--space="))) {
      if (space_seen) return refuse("--space is given twice");
      space_seen=true;
      if (item=="--space") { if (++i==args.size()) return refuse("--space needs a value"); parsed.space=args[i]; }
      else parsed.space=item.substr(8);
      if (parsed.space.empty() || parsed.space.size()>256) return refuse(kSpaceRule);
      for (const unsigned char c : parsed.space) if (c < 0x20 || c == 0x7f) return refuse(kSpaceRule);
      continue;
    }
    if (!literal && (item=="--client" || item.starts_with("--client="))) {
      if (client_seen) return refuse("--client is given twice");
      client_seen=true;
      std::string raw;
      if (item=="--client") { if (++i==args.size()) return refuse("--client needs a value"); raw=args[i]; }
      else raw=item.substr(9);
      auto valid = ParseCliClientName(raw, problem);
      if (!valid) return OpenArguments{};
      parsed.client = std::move(*valid);
      continue;
    }
    if (!literal && item.front()=='-') return refuse(Unexpected(item));
    if (!parsed.url.empty()) return refuse("only one URL can be given");
    if (item.size()>8192) return refuse("the URL is over 8192 bytes");
    parsed.url=item;
  }
  if (parsed.url.empty()) return refuse("a URL is needed");
  parsed.status=OpenParseStatus::accepted; return parsed;
}

namespace {
bool ProfileText(std::string_view text) {
  if (text.size() > 256) return false;
  for (const unsigned char c : text)
    if (c < 0x20 || c == 0x7f || c == '/' || c == '\\') return false;
  return true;
}
bool SpaceText(std::string_view text) {
  if (text.size() > 256) return false;
  for (const unsigned char c : text) if (c < 0x20 || c == 0x7f) return false;
  return true;
}
// The daemon's opaque paging cursor: printable ASCII, at most 512 bytes.
bool CursorText(std::string_view text) {
  if (text.size() > 512) return false;
  for (const unsigned char c : text) if (c < 0x20 || c > 0x7e) return false;
  return true;
}
bool HttpText(std::string_view text) {
  if (text.empty() || text.size() > 8192) return false;
  const auto colon = text.find("://");
  if (colon == std::string_view::npos) return false;
  std::string scheme(text.substr(0, colon));
  for (char& c : scheme) if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
  if (scheme != "http" && scheme != "https") return false;
  const auto rest = text.substr(colon + 3);
  const auto authority = rest.substr(0, rest.find_first_of("/?#"));
  if (authority.empty() || authority.find('@') != std::string_view::npos) return false;
  for (const unsigned char c : text) if (c <= 0x20 || c == 0x7f) return false;
  return true;
}
std::string EncodeField(std::string_view input) {
  constexpr std::string_view hex = "0123456789ABCDEF";
  std::string output;
  for (const unsigned char c : input) {
    if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
        (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == '~') {
      output.push_back(static_cast<char>(c));
    } else {
      output.push_back('%'); output.push_back(hex.at(c >> 4));
      output.push_back(hex.at(c & 15));
    }
  }
  return output;
}
int Hex(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  return -1;
}
std::optional<std::string> DecodeField(std::string_view input, size_t limit) {
  std::string output;
  while (!input.empty()) {
    char c = input.front(); input.remove_prefix(1);
    if (c == '+') return std::nullopt;  // Literal plus must be percent-encoded.
    if (c == '%') {
      if (input.size() < 2) return std::nullopt;
      const int high = Hex(input.front()); input.remove_prefix(1);
      const int low = Hex(input.front()); input.remove_prefix(1);
      if (high < 0 || low < 0) return std::nullopt;
      c = static_cast<char>(high * 16 + low);
    }
    if (!c || output.size() == limit) return std::nullopt;
    output.push_back(c);
  }
  return output;
}
}  // namespace

std::optional<ExtensionInstall> ParseExtensionInstall(
    std::span<const std::string> args, std::string* problem) {
  const auto refuse = [problem](std::string_view why) {
    if (problem) *problem = why;
    return std::nullopt;
  };
  if (args.size() < 2 || (args[0] != "extensions" && args[0] != "extension") ||
      args[1] != "install") {
    return refuse("use aux extensions install to add an extension");
  }
  ExtensionInstall install;
  bool literal = false;
  for (size_t i = 2; i < args.size(); ++i) {
    const auto& item = args[i];
    if (!literal && item == "--") {
      literal = true;
    } else if (!literal && item == "--unpacked") {
      if (install.unpacked) return refuse("--unpacked is given twice");
      install.unpacked = true;
    } else if (!literal && (item == "--profile" || item.starts_with("--profile="))) {
      if (!install.profile.empty()) return refuse("--profile is given twice");
      if (item == "--profile") {
        if (++i == args.size() || args[i].starts_with("--"))
          return refuse("--profile needs a value");
        install.profile = args[i];
      } else {
        install.profile = item.substr(10);
      }
      if (install.profile.empty()) return refuse("--profile needs a value");
      if (!ProfileText(install.profile)) return refuse(kProfileRule);
    } else {
      if (!literal && item.starts_with('-')) return refuse(Unexpected(item));
      if (!install.source.empty()) return refuse("give only one extension to install");
      if (item.empty() || item.find('\0') != std::string::npos)
        return refuse("give a folder, extension ID or Chrome Web Store detail URL");
      install.source = item;
    }
  }
  if (install.source.empty())
    return refuse("give a folder, extension ID or Chrome Web Store detail URL");

  // Classify without consulting a working directory that differs between the
  // CLI and browser. Only the browser decides whether a store URL or ID is valid.
  const bool id = install.source.size() == 32 &&
      install.source.find_first_not_of("abcdefghijklmnopABCDEFGHIJKLMNOP") == std::string::npos;
  if (!id && install.source.find("://") == std::string::npos) install.unpacked = true;
  return install;
}

std::optional<ReadOnlyQuery> ParseNativeReadOnlyQuery(std::span<const std::string> args, std::string* problem) {
  const auto refuse = [problem](std::string_view why) { if (problem) *problem = why; return std::nullopt; };
  if (args.empty()) return refuse("a command is needed");
  if (args.front() == "open" || args.front() == "resolve") {
    const bool is_open = args.front() == "open";
    std::vector<std::string> open(args.begin(), args.end());
    open.front() = "open";
    auto destination = ParseNativeOpenArguments(open, problem);
    if (destination.status != OpenParseStatus::accepted) return std::nullopt;
    if (!HttpText(destination.url)) return refuse("the URL must start with http:// or https:// and name a host, with no user name or spaces");
    if (!ProfileText(destination.profile)) return refuse(kProfileRule);
    if (!SpaceText(destination.space)) return refuse(kSpaceRule);
    if (!ClientText(destination.client)) return refuse(kClientRule);
    return ReadOnlyQuery{is_open ? ReadOnlyQueryKind::open : ReadOnlyQueryKind::resolve, std::move(destination)};
  }
  // aux mcp alone is the MCP server; aux mcp list is this query.
  const bool mcp = args.size() >= 2 && args[0] == "mcp" && args[1] == "list";
  if (mcp) args = args.subspan(1);
  ReadOnlyQueryKind kind;
  if (mcp) kind = ReadOnlyQueryKind::mcp;
  else if (args.front() == "list") kind = ReadOnlyQueryKind::list;
  else if (args.front() == "spaces") kind = ReadOnlyQueryKind::spaces;
  else if (args.front() == "tabs") kind = ReadOnlyQueryKind::tabs;
  else if (args.front() == "chats") kind = ReadOnlyQueryKind::chats;
  else if (args.front() == "status") kind = ReadOnlyQueryKind::status;
  else if (args.front() == "terminal-session") kind = ReadOnlyQueryKind::terminal_session;
  else if (args.front() == "terminal-call") kind = ReadOnlyQueryKind::terminal_call;
  else return refuse("unknown command \"" + args.front() + "\"");
  if (kind == ReadOnlyQueryKind::terminal_call) {
    // terminal-call [--profile <ID or name>] <JSON object>: the native aux passes its client's request on unchanged;
    // the browser reads it and names the procedure itself.
    ReadOnlyQuery query{kind, {}};
    size_t next = 1;
    if (next < args.size() && args[next] == "--profile") {
      if (next + 1 >= args.size() || args[next + 1].empty()) return refuse("--profile needs a value");
      query.destination.profile = args[next + 1];
      next += 2;
    }
    if (next + 1 != args.size() || !args[next].starts_with('{')) return refuse("terminal-call takes one JSON object");
    if (!ProfileText(query.destination.profile)) return refuse(kProfileRule);
    query.call = args[next];
    query.destination.status = OpenParseStatus::accepted;
    return query;
  }
  OpenArguments destination;
  if (kind == ReadOnlyQueryKind::chats) {
    // aux chats [--profile <ID or name>] [--limit <1-200>] [--offset <rows>], each at most once, as two words or with =.
    ReadOnlyQuery query{kind, {}};
    bool profile = false, limit = false, offset = false;
    const auto count = [](const std::string& text, int least, int most) -> std::optional<int> {
      if (text.empty() || text.size() > 7 || text.find_first_not_of("0123456789") != std::string::npos) return std::nullopt;
      const int value = std::stoi(text);
      return value >= least && value <= most ? std::make_optional(value) : std::nullopt;
    };
    for (size_t next = 1; next < args.size(); ++next) {
      std::string name = args[next], value;
      const auto equal = name.find('=');
      if (equal != std::string::npos) { value = name.substr(equal + 1); name.resize(equal); }
      if (name != "--profile" && name != "--limit" && name != "--offset") return refuse(Unexpected(name));
      bool& seen = name == "--profile" ? profile : name == "--limit" ? limit : offset;
      if (seen) return refuse(name + " is given twice");
      seen = true;
      if (equal == std::string::npos) {
        if (++next == args.size()) return refuse(name + " needs a value");
        value = args[next];
      }
      if (name == "--profile") {
        if (value.empty()) return refuse("--profile needs a value");
        query.destination.profile = value;
      } else if (name == "--limit") {
        const auto n = count(value, 1, kChatsLargestAnswer);
        if (!n) return refuse("--limit takes a whole number from 1 to " + std::to_string(kChatsLargestAnswer));
        query.limit = *n;
      } else {
        const auto n = count(value, 0, 1000000);
        if (!n) return refuse("--offset takes a whole number from 0 to 1000000");
        query.offset = *n;
      }
    }
    if (!ProfileText(query.destination.profile)) return refuse(kProfileRule);
    query.destination.status = OpenParseStatus::accepted;
    return query;
  }
  if (kind == ReadOnlyQueryKind::status) {
    if (args.size() != 1) return refuse("status takes no arguments");
  } else if (args.size() == 3 && args[1] == "--profile") destination.profile = args[2];
  else if (args.size() == 2 && args[1].starts_with("--profile=")) destination.profile = args[1].substr(10);
  else if (args.size() == 2 && args[1] == "--profile") return refuse("--profile needs a value");
  else if (args.size() != 1) return refuse((mcp ? "mcp list" : args.front()) + " takes only --profile <ID or unique name>");
  if (args.size() != 1 && destination.profile.empty()) return refuse("--profile needs a value");
  if (!ProfileText(destination.profile)) return refuse(kProfileRule);
  destination.status = OpenParseStatus::accepted;
  return ReadOnlyQuery{kind, std::move(destination)};
}
std::optional<std::string_view> WindowlessStatusBrowserState(const ReadOnlyQuery& query, std::string_view refusal, bool setup_open) {
  if (query.kind != ReadOnlyQueryKind::status || refusal != kNoVisibleNormalWindow) return std::nullopt;
  return setup_open ? std::string_view("setup") : std::string_view("no-window");
}
std::optional<ProjectOperation> NativeProjectOperation(std::string_view name) {
  if (name == "project_list") return ProjectOperation::projects;
  if (name == "project_models") return ProjectOperation::models;
  if (name == "project_launch") return ProjectOperation::launch;
  if (name == "project_read") return ProjectOperation::read;
  if (name == "project_wait") return ProjectOperation::wait;
  if (name == "project_stop") return ProjectOperation::stop;
  return std::nullopt;
}
static std::optional<AgentCommand> ParseProjectTask(
    ProjectOperation operation, std::span<const std::string> fields, std::string* problem) {
  const auto refuse = [problem](std::string_view why) { if (problem) *problem = why; return std::nullopt; };
  AgentCommand command;
  ProjectCommand project{.operation = operation, .space = {}, .project = {}, .session = {},
                         .request_id = {}, .requested_at = {}, .cursor = {}};
  const bool launch = operation == ProjectOperation::launch;
  const bool list = operation == ProjectOperation::projects;
  const bool task = operation == ProjectOperation::read ||
                    operation == ProjectOperation::wait ||
                    operation == ProjectOperation::stop;
  const bool paged = operation != ProjectOperation::launch && operation != ProjectOperation::stop;
  if (fields.size() % 2 != 0) return refuse("every field needs a value");
  for (size_t index = 0; index < fields.size(); index += 2) {
    const auto& flag = fields[index];
    const auto& value = fields[index + 1];
    if (value.empty()) return refuse(flag + " is empty");
    if (flag == "--space" && project.space.empty()) project.space = value;
    else if (flag == "--project" && !list && project.project.empty()) project.project = value;
    else if (flag == "--session" && task && project.session.empty()) project.session = value;
    else if (flag == "--request-id" && launch && project.request_id.empty()) project.request_id = value;
    else if (flag == "--requested-at" && launch && project.requested_at.empty()) project.requested_at = value;
    else if (flag == "--cursor" && paged && project.cursor.empty()) project.cursor = value;
    else if (flag == "--prompt" && launch && command.prompt.empty()) command.prompt = value;
    else if (flag == "--model" && launch && command.model.empty()) {
      const auto slash = value.find('/');
      if (slash == std::string::npos || slash == 0 || slash + 1 == value.size()) return refuse(kModelRule);
      command.provider = value.substr(0, slash);
      command.model = value.substr(slash + 1);
    } else return refuse(flag + " is unknown here or given twice");
  }
  if (project.space.empty() || !SpaceText(project.space) ||
      (!list && (project.project.empty() || !SpaceText(project.project))) ||
      (task && (project.session.empty() || !SpaceText(project.session))) || !CursorText(project.cursor) ||
      (launch && (project.request_id.size() > 64 || project.requested_at.size() > 64 ||
                  command.prompt.empty() || command.prompt.size() > 8192 ||
                  command.provider.size() > 256 || command.model.size() > 512)))
    return refuse("a required field is missing, too long or has control characters");
  command.project = std::move(project);
  return command;
}
std::optional<AgentCommand> ParseNativeAgentCommand(std::span<const std::string> args, std::string* problem) {
  const auto refuse = [problem](std::string_view why) { if (problem) *problem = why; return std::nullopt; };
  if (!args.empty()) {
    if (const auto operation = NativeProjectOperation(args.front()))
      return ParseProjectTask(*operation, args.subspan(1), problem);
  }
  if (args.empty()) return refuse("a command is needed");
  if (args.front() != "ask" && args.front() != "exec" && args.front() != "eval") return refuse("unknown command \"" + args.front() + "\"");
  AgentCommand command;
  command.exec = args.front() == "exec";
  command.evaluate = args.front() == "eval";
  size_t next = 1;
  // A short flag is never prompt text: an unknown one refuses instead of joining the prompt.
  for (; next < args.size() && (args[next].starts_with("--") || args[next] == "-m" || args[next] == "-p"); ++next) {
    const std::string& raw = args[next];
    if (raw == "--") { ++next; break; }
    std::string flag = raw, inline_value;
    bool has_inline = false;
    if (raw.starts_with("--client=")) { flag = "--client"; inline_value = raw.substr(9); has_inline = true; }
    else if (raw.starts_with("--profile=")) { flag = "--profile"; inline_value = raw.substr(10); has_inline = true; }
    const bool model = flag == "--model" || flag == "-m";
    if (flag != "--profile" && flag != "--client" && flag != "--allow" && !model) return refuse(Unexpected(raw));
    if (flag != "--profile" && flag != "--client" && !command.exec) return refuse(flag + " is only for aux exec");
    if ((flag == "--profile" && !command.profile.empty()) ||
        (flag == "--client" && !command.client.empty()) ||
        (model && !command.model.empty())) return refuse(flag + " is given twice");
    std::string value;
    if (has_inline) {
      if (inline_value.empty()) return refuse(flag + " needs a value");
      value = std::move(inline_value);
    } else {
      if (next + 1 == args.size() || args[next + 1].empty()) return refuse(flag + " needs a value");
      value = args[++next];
    }
    if (flag == "--profile") command.profile = std::move(value);
    else if (flag == "--client") {
      auto valid = ParseCliClientName(value, problem);
      if (!valid) return std::nullopt;
      command.client = std::move(*valid);
    } else if (flag == "--allow") command.allowed.push_back(std::move(value));
    else {
      const size_t slash = value.find('/');
      if (slash == std::string::npos || slash == 0 || slash + 1 == value.size()) return refuse(kModelRule);
      command.provider = value.substr(0, slash);
      command.model = value.substr(slash + 1);
    }
  }
  for (; next < args.size(); ++next) command.prompt += (command.prompt.empty() ? "" : " ") + args[next];
  if (command.prompt.empty()) return refuse(command.evaluate ? "the JavaScript to run is missing" : "the prompt is missing");
  if (!ProfileText(command.profile)) return refuse(kProfileRule);
  if (!ClientText(command.client)) return refuse(kClientRule);
  return command;
}
std::optional<std::string> EncodeNativeOpenEnvelope(const OpenArguments& args) {
  if (args.status != OpenParseStatus::accepted || !HttpText(args.url) ||
      !ProfileText(args.profile) || !SpaceText(args.space) ||
      (!args.client.empty() && !ParseCliClientName(args.client))) return std::nullopt;
  std::string result = "aux://open?url=" + EncodeField(args.url);
  if (!args.profile.empty()) result += "&profile=" + EncodeField(args.profile);
  if (!args.space.empty()) result += "&space=" + EncodeField(args.space);
  if (!args.client.empty()) result += "&client=" + EncodeField(args.client);
  return result.size() <= 32768 ? std::make_optional(std::move(result)) : std::nullopt;
}
OpenArguments ParseNativeOpenEnvelope(std::string_view envelope) {
  if (envelope.empty() || envelope.size() > 32768 ||
      envelope.find('#') != std::string_view::npos) return {};
  if (envelope.starts_with("aux://open?")) envelope.remove_prefix(11);
  else if (envelope.starts_with("aux://open/?")) envelope.remove_prefix(12);
  else return {};
  OpenArguments result;
  bool url_seen = false, profile_seen = false, space_seen = false, client_seen = false;
  for (;;) {
    const auto separator = envelope.find('&');
    const auto field = envelope.substr(0, separator);
    const auto equal = field.find('=');
    if (equal == std::string_view::npos) return {};
    const auto key = field.substr(0, equal);
    if (key == "url" && !url_seen) {
      auto value = DecodeField(field.substr(equal + 1), 8192);
      if (!value || !HttpText(*value)) return {};
      result.url = std::move(*value); url_seen = true;
    } else if (key == "profile" && !profile_seen) {
      auto value = DecodeField(field.substr(equal + 1), 256);
      if (!value || value->empty() || !ProfileText(*value)) return {};
      result.profile = std::move(*value); profile_seen = true;
    } else if (key == "space" && !space_seen) {
      auto value = DecodeField(field.substr(equal + 1), 256);
      if (!value || value->empty() || !SpaceText(*value)) return {};
      result.space = std::move(*value); space_seen = true;
    } else if (key == "client" && !client_seen) {
      auto value = DecodeField(field.substr(equal + 1), 64);
      auto valid = value ? ParseCliClientName(*value) : std::nullopt;
      if (!valid) return {};
      result.client = std::move(*valid); client_seen = true;
    } else return {};
    if (separator == std::string_view::npos) break;
    envelope.remove_prefix(separator + 1);
    if (envelope.empty()) return {};
  }
  if (!url_seen) return {};
  result.status = OpenParseStatus::accepted;
  return result;
}
}
