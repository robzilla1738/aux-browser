#pragma once
#include <span>
#include <optional>
#include <string_view>
#include <string>
#include <vector>
namespace aux::cli {
enum class OpenParseStatus { accepted, help, unsupported, invalid };
struct OpenArguments { OpenParseStatus status=OpenParseStatus::invalid; std::string url, profile, space, client; };
// An authenticated terminal install request, separate from URL opens and metadata.
// The CLI resolves unpacked folders. The browser checks the absolute path or store item.
struct ExtensionInstall {
  std::string profile, source;
  bool unpacked = false;
};
std::optional<ExtensionInstall> ParseExtensionInstall(
    std::span<const std::string> args, std::string* problem = nullptr);
// Read-only metadata queries. None opens, sends or changes anything, apart from
// the two the native aux's terminal client (aux code, aux ., aux continue and aux
// sessions) is started with: terminal_session hands the person's own terminal a
// daemon session for the client, and terminal_call runs one of the client's cli.*
// calls for a terminal Aux started, which gets no session (AuxCliOpenCommand.mm),
// and `open`, which routes local AI tool tab opens through daemon cli.browserRoute
// so their tabs land in "<Tool> tabs" folders.
enum class ReadOnlyQueryKind { open, list, resolve, spaces, tabs, chats, status, mcp, terminal_session, terminal_call };
// aux chats reads the Library's list (the daemon's sessions.listPreviewItems, newest first, pinned ahead): `limit`
// rows from `offset`. The daemon answers at most kChatsLargestAnswer rows a call.
inline constexpr int kChatsDefaultLimit = 50;
inline constexpr int kChatsLargestAnswer = 200;
// terminal_call's request: one JSON object, {"call":"cli.code","input":{...}}.
struct ReadOnlyQuery { ReadOnlyQueryKind kind; OpenArguments destination; int limit=kChatsDefaultLimit, offset=0; std::string call; };
// Each parser refuses with nothing, and when `problem` is given, says there what
// was wrong with the arguments, in words the person can act on.
std::optional<ReadOnlyQuery> ParseNativeReadOnlyQuery(std::span<const std::string>, std::string* problem = nullptr);
// The one refusal a status answers through. A status reads no Profile's routing,
// so with no visible normal window to route by it still answers, naming where
// the browser is: "setup" (first run's own window, ahead of any browser window)
// or "no-window". Any other query, or any other refusal, has no answer here.
inline constexpr std::string_view kNoVisibleNormalWindow = "no-visible-normal-window";
std::optional<std::string_view> WindowlessStatusBrowserState(const ReadOnlyQuery&, std::string_view refusal, bool setup_open);
// One agent turn. ask goes to the home thread and leaves approvals to the person
// in Aux; exec gets a chat of its own and has no one to ask, so a request for
// approval passes only if an --allow names it.
enum class ProjectOperation { projects, models, launch, read, wait, stop };
// A launch without request_id/requested_at gets them from the daemon. `cursor`
// is the daemon's nextCursor for the next page of projects, models or a reply.
struct ProjectCommand {
  ProjectOperation operation;
  std::string space, project, session, request_id, requested_at, cursor;
};
std::optional<ProjectOperation> NativeProjectOperation(std::string_view name);
struct AgentCommand {
  bool exec = false, evaluate = false;
  std::string profile, client, prompt, provider, model;
  std::vector<std::string> allowed;
  std::optional<ProjectCommand> project;
};
std::optional<AgentCommand> ParseNativeAgentCommand(std::span<const std::string>, std::string* problem = nullptr);
// Validates an explicit --client value (1-64 bytes after trimming, no control characters).
std::optional<std::string> ParseCliClientName(std::string_view value, std::string* problem = nullptr);
// Data parsing only. A profile string never creates or loads a native Profile.
OpenArguments ParseNativeOpenArguments(std::span<const std::string>, std::string* problem = nullptr);
// Bounded data-only ordinary URL envelope. The receiving native OS receipt,
// actual Profile and normal routing owner provide authority, never these bytes.
std::optional<std::string> EncodeNativeOpenEnvelope(const OpenArguments&);
OpenArguments ParseNativeOpenEnvelope(std::string_view);
}
