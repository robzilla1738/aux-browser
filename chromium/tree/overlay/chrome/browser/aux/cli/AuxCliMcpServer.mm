// Model Context Protocol over stdio: one JSON-RPC message per line. Each tool
// is the CLI command of the same name, built into the same argv, checked by the
// same parsers and sent on the same authenticated route, so this adds no
// authority. exec stays out: its --allow is a person's decision, and the caller
// here is a model.
#include "AuxCliMcpServer.h"
#import <Foundation/Foundation.h>
#include "AuxCliIngress.h"
#include "AuxCliWire.h"
#include <array>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <iostream>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>
namespace aux::cli {
namespace {
constexpr std::array<const char*, 4> kProtocolVersions{"2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"};
constexpr int kParseError = -32700, kInvalidRequest = -32600, kMethodNotFound = -32601, kInvalidParams = -32602,
              kBusy = -32000, kNotInitialized = -32002;
constexpr size_t kCallLimit = 64;
// A short read that just closed stdin still gets its answer; an agent turn doesn't hold the server open.
constexpr auto kCloseGrace = std::chrono::seconds(15);
constexpr const char* kProfileText = "Data group ID or unique name. Omit for the frontmost window's.";
constexpr const char* kSpaceText = "Space ID or unique name.";

struct Tool {
  const char* name;
  const char* description;
  const char* input;              // The required string, or null.
  const char* input_description;
  bool profile, space, read_only;
};
constexpr std::array<Tool, 13> kTools{{
    {"open", "Open an http(s) link in Aux. Returns once Aux has the link, not when the page has loaded.",
     "url", "The http(s) URL.", true, true, false},
    {"tabs", "Open tabs in Aux, as JSON.", nullptr, nullptr, true, false, true},
    {"spaces", "Spaces in Aux, as JSON.", nullptr, nullptr, true, false, true},
    {"chats", "Agent chats in Aux as its Library lists them (the first 50), as JSON.", nullptr, nullptr, true, false, true},
    {"status", "Aux, daemon and agent state, as JSON.", nullptr, nullptr, false, false, true},
    {"resolve", "Where Aux would open a link, as JSON, without opening it.",
     "url", "The http(s) URL.", true, true, true},
    {"ask", "One prompt to the Aux agent's ongoing chat; returns its reply. This can take minutes: anything "
            "that needs approval waits for the person in Aux.",
     "prompt", "The prompt, up to 8192 bytes.", true, false, false},
    {"project_list", "List the active Projects of an Aux Space, a page at a time. The Space needn't be open.",
     nullptr, nullptr, false, true, true},
    {"project_models", "List the models this Project permits, a page at a time.",
     nullptr, nullptr, false, true, true},
    {"project_launch", "Start a coding chat in the exact Project. The Space needn't be open; the chat binds to its "
                       "window when it opens. Existing Aux approvals apply.",
     "prompt", "The task prompt, up to 8192 bytes.", false, true, false},
    {"project_read", "Read the current state and latest reply of a Project task. A long reply comes a page at a time.",
     nullptr, nullptr, false, true, true},
    {"project_wait", "Wait for a Project task to settle or need input in Aux, then read it as project_read does. "
                     "Cancelling the wait leaves the task running.",
     nullptr, nullptr, false, true, true},
    {"project_stop", "Stop one task in the exact Project and Space where it was launched.",
     nullptr, nullptr, false, true, false},
}};

NSDictionary* Property(const char* description) {
  return @{@"type" : @"string", @"description" : @(description)};
}
struct ProjectField {
  NSString* key;
  const char* flag;
  const char* description;
  bool required;
};
std::vector<ProjectField> ProjectFields(const Tool& tool) {
  const auto operation = NativeProjectOperation(tool.name);
  if (!operation) return {};
  std::vector<ProjectField> fields{
      {@"space", "--space", "Exact Space ID, as returned by spaces.", true}};
  if (*operation != ProjectOperation::projects)
    fields.push_back({@"project", "--project", "Exact Project ID, as returned by project_list.", true});
  if (*operation == ProjectOperation::launch) {
    fields.push_back({@"prompt", "--prompt", tool.input_description, true});
    fields.push_back({@"requestId", "--request-id",
                      "Optional UUID for this launch; Aux fills one in when omitted. Reuse it unchanged to retry "
                      "without launching twice.", false});
    fields.push_back({@"requestedAt", "--requested-at",
                      "Optional ISO UTC timestamp; Aux fills it in when omitted. Reuse it unchanged with requestId.",
                      false});
    fields.push_back({@"model", "--model", "Optional provider/model ID from project_models.", false});
  }
  if (*operation == ProjectOperation::read || *operation == ProjectOperation::wait ||
      *operation == ProjectOperation::stop)
    fields.push_back({@"session", "--session", "Exact sessionId returned by project_launch.", true});
  if (*operation != ProjectOperation::launch && *operation != ProjectOperation::stop)
    fields.push_back({@"cursor", "--cursor", "nextCursor from the previous page. Omit for the first page.", false});
  return fields;
}
NSDictionary* Describe(const Tool& tool) {
  NSMutableDictionary* properties = [NSMutableDictionary dictionary];
  if (tool.input) properties[@(tool.input)] = Property(tool.input_description);
  if (tool.profile) properties[@"profile"] = Property(kProfileText);
  if (tool.space) properties[@"space"] = Property(kSpaceText);
  NSMutableDictionary* schema = [@{@"type" : @"object", @"properties" : properties, @"additionalProperties" : @NO} mutableCopy];
  const auto project_fields = ProjectFields(tool);
  if (!project_fields.empty()) {
    [properties removeAllObjects];
    NSMutableArray* required = [NSMutableArray array];
    for (const auto& field : project_fields) {
      properties[field.key] = Property(field.description);
      if (field.required) [required addObject:field.key];
    }
    schema[@"required"] = required;
  } else if (tool.input) schema[@"required"] = @[ @(tool.input) ];
  return @{@"name" : @(tool.name), @"description" : @(tool.description), @"inputSchema" : schema,
           @"annotations" : @{@"readOnlyHint" : @(tool.read_only)}};
}
const Tool* FindTool(NSString* name) {
  for (const auto& tool : kTools)
    if ([name isEqualToString:@(tool.name)]) return &tool;
  return nullptr;
}
bool Takes(const Tool& tool, NSString* key) {
  return (tool.input && [key isEqualToString:@(tool.input)]) || (tool.profile && [key isEqualToString:@"profile"]) ||
         (tool.space && [key isEqualToString:@"space"]);
}
std::string Bytes(NSData* data) {
  std::string bytes(data.length, '\0');
  [data getBytes:bytes.data() length:bytes.size()];
  return bytes;
}
// One argv entry. An embedded NUL would silently cut it at the C boundary.
std::optional<std::string> ArgumentText(id value) {
  if (![value isKindOfClass:NSString.class]) return std::nullopt;
  NSData* bytes = [value dataUsingEncoding:NSUTF8StringEncoding];
  if (!bytes.length || bytes.length > kArgumentBytes) return std::nullopt;
  auto text = Bytes(bytes);
  if (text.find('\0') != std::string::npos) return std::nullopt;
  return text;
}
// The argv aux <tool> would get, accepted by the parser that command uses. A
// refusal says in `problem` what was wrong.
std::optional<std::vector<std::string>> CommandLine(const Tool& tool,
                                                    NSDictionary* input,
                                                    const std::string& client_name,
                                                    std::string* problem) {
  const auto refuse = [problem](std::string why) { *problem = std::move(why); return std::nullopt; };
  const auto text_of = [](NSString* key) { return std::string(key.UTF8String) + " must be a non-empty string of at most 8192 bytes"; };
  std::vector<std::string> argv{tool.name};
  if (const auto fields = ProjectFields(tool); !fields.empty()) {
    size_t used = 0;
    for (const auto& field : fields) {
      id value = input[field.key];
      if (!value && !field.required) continue;
      if (!value) return refuse(std::string(field.key.UTF8String) + " is required");
      auto text = ArgumentText(value);
      if (!text) return refuse(text_of(field.key));
      argv.push_back(field.flag);
      argv.push_back(std::move(*text));
      ++used;
    }
    if (used != input.count) return refuse("only the fields in this tool's input schema are taken");
    if (!ParseNativeAgentCommand(argv, problem)) return std::nullopt;
    return argv;
  }
  for (NSString* key in input)
    if (!Takes(tool, key)) return refuse("unknown field " + std::string(key.UTF8String));
  for (const auto& [key, flag] : std::array<std::pair<NSString*, const char*>, 2>{{{@"profile", "--profile"}, {@"space", "--space"}}}) {
    id value = input[key];
    if (!value) continue;
    auto text = ArgumentText(value);
    if (!text) return refuse(text_of(key));
    argv.push_back(flag);
    argv.push_back(std::move(*text));
  }
  const std::string_view name = tool.name;
  if (!client_name.empty() && (name == "open" || name == "ask" || name == "eval")) {
    argv.push_back("--client");
    argv.push_back(client_name);
  }
  if (tool.input) {
    NSString* key = @(tool.input);
    if (!input[key]) return refuse(std::string(tool.input) + " is required");
    auto text = ArgumentText(input[key]);
    if (!text) return refuse(text_of(key));
    argv.push_back("--");
    argv.push_back(std::move(*text));
  }
  const bool accepted = name == "open"                     ? ParseNativeOpenArguments(argv, problem).status == OpenParseStatus::accepted
                        : (name == "ask" || name == "eval") ? ParseNativeAgentCommand(argv, problem).has_value()
                                                           : ParseNativeReadOnlyQuery(argv, problem).has_value();
  if (!accepted) return std::nullopt;
  return argv;
}
NSDictionary* ToolResult(NSString* text, bool is_error) {
  return @{@"content" : @[ @{@"type" : @"text", @"text" : text} ], @"isError" : @(is_error)};
}
// A page of a longer answer carries MCP's own nextCursor, with the reply as structured content.
NSDictionary* Paged(NSDictionary* result, const std::string& reply) {
  id json = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:reply.data() length:reply.size()] options:0 error:nil];
  if (![json isKindOfClass:NSDictionary.class] || ![json[@"nextCursor"] isKindOfClass:NSString.class]) return result;
  NSMutableDictionary* paged = [result mutableCopy];
  paged[@"nextCursor"] = json[@"nextCursor"];
  paged[@"structuredContent"] = json;
  return paged;
}
NSDictionary* Success(id identifier, id result) {
  return @{@"jsonrpc" : @"2.0", @"id" : identifier, @"result" : result};
}
NSDictionary* Failure(id identifier, int code, NSString* message) {
  return @{@"jsonrpc" : @"2.0", @"id" : identifier ?: NSNull.null, @"error" : @{@"code" : @(code), @"message" : message}};
}
bool ValidIdentifier(id identifier) {
  if ([identifier isKindOfClass:NSString.class]) return true;
  return [identifier isKindOfClass:NSNumber.class] && CFGetTypeID((__bridge CFTypeRef)identifier) != CFBooleanGetTypeID();
}
// JSON keeps 1 and "1" distinct, as the protocol does.
std::string CallKey(id identifier) {
  return Bytes([NSJSONSerialization dataWithJSONObject:identifier options:NSJSONWritingFragmentsAllowed error:nil]);
}
class Server final {
 public:
  Server(const OpenInAux& open, std::string default_client)
      : open_(open),
        default_client_(DetectCliToolController(default_client, {})),
        client_name_(default_client_) {}
  int Run() {
    std::string line;
    while (std::getline(std::cin, line)) {
      if (line.ends_with('\r')) line.pop_back();
      if (line.empty()) continue;
      @autoreleasepool {
        Handle(line);
      }
    }
    std::unique_lock lock(mutex_);
    idle_.wait_for(lock, kCloseGrace, [this] { return calls_.empty(); });
    for (auto& [key, cancelled] : calls_) cancelled->store(true);
    idle_.wait(lock, [this] { return calls_.empty(); });
    return 0;
  }

 private:
  void Send(NSDictionary* message) {
    NSData* json = [NSJSONSerialization dataWithJSONObject:message options:NSJSONWritingWithoutEscapingSlashes error:nil];
    std::lock_guard lock(output_);
    std::cout << Bytes(json) << '\n' << std::flush;
  }
  void Handle(const std::string& line) {
    NSData* bytes = [NSData dataWithBytes:line.data() length:line.size()];
    id message = [NSJSONSerialization JSONObjectWithData:bytes options:0 error:nil];
    if (!message) {
      Send(Failure(nil, kParseError, @"Parse error"));
      return;
    }
    if (![message isKindOfClass:NSDictionary.class]) {
      Send(Failure(nil, kInvalidRequest, @"Expected one JSON-RPC object"));
      return;
    }
    id identifier = message[@"id"];
    id method = message[@"method"];
    if (identifier && !ValidIdentifier(identifier)) {
      Send(Failure(nil, kInvalidRequest, @"id must be a string or number"));
      return;
    }
    const bool is_response = !method && identifier && (message[@"result"] || message[@"error"]);
    if (is_response) return;
    id params = message[@"params"];
    if (![message[@"jsonrpc"] isEqual:@"2.0"] || ![method isKindOfClass:NSString.class]) {
      Send(Failure(identifier, kInvalidRequest, @"Not a JSON-RPC 2.0 request"));
      return;
    }
    if (params && ![params isKindOfClass:NSDictionary.class]) {
      if (identifier) Send(Failure(identifier, kInvalidParams, @"params must be an object"));
      return;
    }
    if (!identifier) {
      if ([method isEqualToString:@"notifications/cancelled"]) Cancel(params[@"requestId"]);
      return;
    }
    Dispatch(identifier, method, params);
  }
  void Dispatch(id identifier, NSString* method, NSDictionary* params) {
    if ([method isEqualToString:@"ping"]) {
      Send(Success(identifier, @{}));
    } else if ([method isEqualToString:@"initialize"]) {
      Initialize(identifier, params);
    } else if (!initialized_) {
      Send(Failure(identifier, kNotInitialized, @"Send initialize first"));
    } else if ([method isEqualToString:@"tools/list"]) {
      NSMutableArray* tools = [NSMutableArray array];
      for (const auto& tool : kTools) [tools addObject:Describe(tool)];
      Send(Success(identifier, @{@"tools" : tools}));
    } else if ([method isEqualToString:@"tools/call"]) {
      Call(identifier, params);
    } else {
      Send(Failure(identifier, kMethodNotFound, @"Method not found"));
    }
  }
  void Initialize(id identifier, NSDictionary* params) {
    NSString* requested = params[@"protocolVersion"];
    if (![requested isKindOfClass:NSString.class]) {
      Send(Failure(identifier, kInvalidParams, @"protocolVersion must be a string"));
      return;
    }
    NSString* version = @(kProtocolVersions.front());
    for (const char* supported : kProtocolVersions)
      if ([requested isEqualToString:@(supported)]) version = requested;
    std::string detected;
    if (id client_info = params[@"clientInfo"];
        [client_info isKindOfClass:NSDictionary.class]) {
      if (auto name = ArgumentText(client_info[@"name"])) {
        detected = DetectCliToolController(*name, {});
      }
    }
    client_name_ = !default_client_.empty() ? default_client_ : std::move(detected);
    initialized_ = true;
    NSString* aux_version = [NSBundle.mainBundle objectForInfoDictionaryKey:@"CFBundleShortVersionString"] ?: @"0";
    Send(Success(identifier, @{
      @"protocolVersion" : version,
      @"capabilities" : @{@"tools" : @{}},
      @"serverInfo" : @{@"name" : @"aux", @"version" : aux_version},
      @"instructions" : @"Tools for the running Aux browser. Aux must be open.",
    }));
  }
  void Cancel(id identifier) {
    if (!ValidIdentifier(identifier)) return;
    std::lock_guard lock(mutex_);
    if (const auto call = calls_.find(CallKey(identifier)); call != calls_.end()) call->second->store(true);
  }
  void Call(id identifier, NSDictionary* params) {
    NSString* name = params[@"name"];
    const Tool* tool = [name isKindOfClass:NSString.class] ? FindTool(name) : nullptr;
    NSDictionary* input = params[@"arguments"] ?: @{};
    if (!tool || ![input isKindOfClass:NSDictionary.class]) {
      Send(Failure(identifier, kInvalidParams, tool ? @"arguments must be an object" : @"Unknown tool"));
      return;
    }
    std::string problem;
    auto argv = CommandLine(*tool, input, client_name_, &problem);
    if (!argv) {
      const auto text = "Invalid arguments: " + (problem.empty() ? std::string("see this tool's input schema") : problem) + ".";
      Send(Success(identifier, ToolResult(@(text.c_str()), true)));
      return;
    }
    const auto key = CallKey(identifier);
    auto cancelled = std::make_shared<std::atomic_bool>(false);
    {
      std::lock_guard lock(mutex_);
      if (calls_.contains(key)) {
        Send(Failure(identifier, kInvalidRequest, @"id is already in use"));
        return;
      }
      if (calls_.size() >= kCallLimit) {
        Send(Failure(identifier, kBusy, @"Too many calls in flight"));
        return;
      }
      calls_.emplace(key, cancelled);
    }
    // A worker per call: ask can run for minutes, and ping and cancellation must still answer.
    std::thread([this, identifier, tool, argv = std::move(*argv), cancelled, key] {
      @autoreleasepool {
        NSDictionary* result = Execute(*tool, argv, *cancelled);
        if (!cancelled->load()) Send(Success(identifier, result));
      }
      std::lock_guard lock(mutex_);
      calls_.erase(key);
      idle_.notify_all();
    }).detach();
  }
  NSDictionary* Execute(const Tool& tool, const std::vector<std::string>& argv, const std::atomic_bool& cancelled) {
    if (std::string_view(tool.name) == "open") {
      const auto parsed = ParseNativeOpenArguments(argv);
      if (parsed.space.empty() &&
          !DetectCurrentProcessToolController(parsed.client).empty()) {
        const auto result = QueryBrowser(argv, cancelled);
        if (result.delivery == Delivery::answered) {
          bool fallback = false;
          if (result.code != 0) {
            id json = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:result.reply.data() length:result.reply.size()] options:0 error:nil];
            NSString* err = [json isKindOfClass:NSDictionary.class] && [json[@"error"] isKindOfClass:NSString.class] ? json[@"error"] : nil;
            fallback = err && ShouldFallbackToolOpenError(err.UTF8String);
          }
          if (!fallback) {
            NSString* text = [[NSString alloc] initWithBytes:result.reply.data() length:result.reply.size() encoding:NSUTF8StringEncoding];
            return ToolResult(text ?: @"Aux sent a reply that isn't UTF-8.", result.code != 0);
          }
        } else if (result.delivery != Delivery::not_running) {
          return ToolResult(NoAnswer(tool, result), true);
        }
      }
      const auto outcome = open_(parsed);
      return ToolResult(@(outcome.message.c_str()), outcome.code != 0);
    }
    const auto result = QueryBrowser(argv, cancelled);
    if (result.delivery != Delivery::answered) return ToolResult(NoAnswer(tool, result), true);
    NSString* text = [[NSString alloc] initWithBytes:result.reply.data() length:result.reply.size() encoding:NSUTF8StringEncoding];
    return Paged(ToolResult(text ?: @"Aux sent a reply that isn't UTF-8.", result.code != 0), result.reply);
  }
  // Why no answer came. Only a CLI that found no running Aux says to open it.
  static NSString* NoAnswer(const Tool& tool, const Forwarded& result) {
    const auto text = Explain(result.delivery);
    if (text.empty()) return [NSString stringWithFormat:@"aux %s was cancelled.", tool.name];
    return [NSString stringWithFormat:@"aux %s: %.*s", tool.name, static_cast<int>(text.size()), text.data()];
  }
  const OpenInAux open_;
  const std::string default_client_;
  std::string client_name_;   // Written during initialize, read on calls.
  bool initialized_ = false;  // Stdin thread only.
  std::mutex output_, mutex_;
  std::condition_variable idle_;
  std::map<std::string, std::shared_ptr<std::atomic_bool>> calls_;
};
}  // namespace
int RunMcpServer(const OpenInAux& open, std::string default_client) {
  Server server(open, std::move(default_client));
  return server.Run();
}
}
