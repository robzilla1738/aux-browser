// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_native_task_feed.h"

#include <algorithm>
#include <array>
#include <string_view>
#include <utility>

#include "base/check.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/logging.h"
#include "base/memory/ref_counted.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "chrome/browser/aux/aux_native_feed_event_router.h"
#include "chrome/browser/aux/browser_platform.h"
#include "chrome/browser/aux/daemon_supervisor.h"
#include "chrome/browser/aux/installation_auth.h"
#include "chrome/browser/aux/profile_identity.h"
#include "chrome/browser/aux/profile_security_client.h"
#include "chrome/browser/aux/profile_state.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/profile_browser_collection.h"
#include "chrome/browser/ui/tabs/tab_enums.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_daemon_rpc_reply.h"
#include "chrome/grit/generated_resources.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/storage_partition.h"
#include "content/public/browser/web_contents.h"
#include "net/base/url_util.h"
#include "net/http/http_response_headers.h"
#include "net/http/http_status_code.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/simple_url_loader.h"
#include "services/network/public/mojom/url_response_head.mojom.h"
#include "ui/base/l10n/l10n_util.h"

namespace {

constexpr auto kTrafficAnnotation =
    net::DefineNetworkTrafficAnnotation("aux_native_task_projection", R"(
  semantics {
    sender: "Aux native task surfaces"
    description: "Retrieves account-scoped local tasks and dispatches explicit task actions."
    trigger: "A browser sidebar is visible or the user selects a task action."
    data: "Signed local installation challenge, account and task identifiers, and explicit user action."
    destination: LOCAL
  }
  policy {
    cookies_allowed: NO
    setting: "The native task sidebar is local to this browser profile."
    policy_exception_justification: "Authenticated loopback transport only."
  })");

constexpr base::TimeDelta kRequestTimeout = base::Seconds(10);
// A REPL run holds its request open for the whole run.
constexpr base::TimeDelta kReplRunTimeout =
    base::Minutes(30) + base::Seconds(5);
constexpr char kReplRunPath[] = "/trpc/cli.replRun";
constexpr size_t kMaxIdLength = 128;
// Closing tabs are checked at once and then every 100 ms, 30 checks in all;
// a page still asking for confirmation after that is reported.
constexpr base::TimeDelta kClosurePollInterval = base::Milliseconds(100);
constexpr int kClosurePolls = 30;
constexpr size_t kResponseLimit = 64 * 1024 * 1024;
constexpr size_t kRecentLimit = 200;
constexpr int kSessionLimit = 200;
// Longest accepted text, in UTF-8 bytes, and most rows in one tab list.
constexpr size_t kMaxTitleBytes = 8 * 1024;
constexpr size_t kMaxDetailBytes = 32 * 1024;
constexpr size_t kMaxUrlBytes = 64 * 1024;
constexpr size_t kMaxSessionTabs = 2000;

constexpr char kAccountQuery[] = "?accountId=";
constexpr char kChatsPath[] = "/session/for-chrome/chats";
constexpr char kResolvePopoverPath[] =
    "/session/for-chrome/resolve-popover-action";
constexpr char kNoAccount[] = "no account bound to this profile";
constexpr char kAuthorizationChanged[] =
    "Local daemon authorization changed. Reopen Aux.";

// Identifiers that go into a daemon path or body: [A-Za-z0-9_-]{1,128}.
bool IsValidId(std::string_view id) {
  return !id.empty() && id.size() <= kMaxIdLength &&
         std::ranges::all_of(id, [](char c) {
           return base::IsAsciiAlphaNumeric(c) || c == '_' || c == '-';
         });
}

GURL DaemonUrl(const std::string& path) {
  return GURL("http://127.0.0.1:" + base::NumberToString(aux::kDaemonPort) +
              path);
}

// The actions a popover kind must offer, exactly and in any order.
std::optional<std::vector<std::string>> ExpectedPopoverActions(
    const std::string& kind) {
  if (kind == "permission-approval") {
    return std::vector<std::string>{"approve", "deny"};
  }
  if (kind == "ask-user-question") {
    return std::vector<std::string>{"answer"};
  }
  if (kind == "draft-approval") {
    return std::vector<std::string>{"review"};
  }
  return std::nullopt;
}

// Reads a popover; nullopt when it is malformed.
std::optional<AuxNativeTask::PendingAction> ParsePopover(
    const base::DictValue& popover) {
  const std::string* id = popover.FindString("id");
  const std::string* kind = popover.FindString("kind");
  const std::string* title = popover.FindString("title");
  const std::string* body = popover.FindString("body");
  const base::ListValue* actions = popover.FindList("actions");
  if (!id || !IsValidId(*id) || !kind || !title ||
      title->size() > kMaxTitleBytes || !body ||
      body->size() > kMaxDetailBytes || !actions) {
    return std::nullopt;
  }
  const auto expected = ExpectedPopoverActions(*kind);
  if (!expected || actions->size() != expected->size()) {
    return std::nullopt;
  }
  std::vector<std::string> seen;
  for (const base::Value& action : *actions) {
    const base::DictValue* dict = action.GetIfDict();
    const std::string* action_id = dict ? dict->FindString("id") : nullptr;
    if (!action_id || !std::ranges::contains(*expected, *action_id) ||
        std::ranges::contains(seen, *action_id)) {
      return std::nullopt;
    }
    seen.push_back(*action_id);
  }
  return AuxNativeTask::PendingAction{*id, *kind, base::UTF8ToUTF16(*title),
                                      base::UTF8ToUTF16(*body)};
}

// Reads one task row; nullopt when it is malformed.
std::optional<AuxNativeTask> ParseTask(const base::Value& row) {
  const base::DictValue* dict = row.GetIfDict();
  if (!dict) {
    return std::nullopt;
  }
  const std::string* id = dict->FindString("id");
  const std::string* title = dict->FindString("title");
  const std::string* status = dict->FindString("status");
  if (!id || !IsValidId(*id) || !title || title->size() > kMaxTitleBytes ||
      !status) {
    return std::nullopt;
  }
  AuxNativeTask task;
  task.id = *id;
  task.title = base::UTF8ToUTF16(*title);
  task.status = *status;
  task.unread = dict->FindBool("unread").value_or(false);
  task.pinned = dict->FindBool("pinned").value_or(false);
  task.can_pin = dict->FindBool("canPin").value_or(false);
  if (const base::DictValue* popover = dict->FindDict("popover")) {
    task.pending_action = ParsePopover(*popover);
    if (!task.pending_action) {
      return std::nullopt;
    }
  }
  return task;
}

// The daemon is starting or signing in and holds no session yet, so the
// tasks are not loadable rather than failing.
bool AwaitingDaemon() {
  const auto& platform = aux::BrowserPlatform::Get();
  if (!platform.authorization().empty()) {
    return false;
  }
  switch (platform.daemon_state()) {
    case aux::DaemonSupervisor::State::kStarting:
    case aux::DaemonSupervisor::State::kAuthenticating:
      return true;
    default:
      return false;
  }
}

std::string BrowserMode(Profile* profile) {
  return profile->IsOffTheRecord() ? "incognito" : "default";
}

}  // namespace

// One agent-tabs operation, run under the account verified when it began.
// It holds the feed weakly: when the feed goes, its loaders go with it and
// the operation ends without an answer.
class AuxNativeTaskFeed::AgentTabsRequest
    : public base::RefCounted<AgentTabsRequest> {
 public:
  AgentTabsRequest(base::WeakPtr<AuxNativeTaskFeed> feed,
                   int account_id,
                   AgentTabsOperation operation,
                   base::DictValue input,
                   AgentTabsCallback callback)
      : feed_(feed),
        profile_(feed->profile_->GetWeakPtr()),
        account_id_(account_id),
        operation_(operation),
        input_(std::move(input)),
        callback_(std::move(callback)),
        profile_id_(aux::GetProfileId(feed->profile_)),
        mode_(BrowserMode(feed->profile_)) {}
  AgentTabsRequest(const AgentTabsRequest&) = delete;
  AgentTabsRequest& operator=(const AgentTabsRequest&) = delete;

  void Start();

 private:
  friend class base::RefCounted<AgentTabsRequest>;
  using RpcDone = base::OnceCallback<void(std::optional<base::Value>)>;
  struct OwnedTarget {
    std::string session_tab_id;
    std::string target_id;
  };
  struct LiveTab {
    raw_ptr<BrowserWindowInterface> browser;
    raw_ptr<content::WebContents> contents;
    int index;
  };

  ~AgentTabsRequest() = default;

  std::optional<LiveTab> FindLiveTab(const std::string& target_id) const;
  void Rpc(const std::string& method, base::DictValue input, RpcDone done);
  void OnSessions(std::optional<base::Value> sessions);
  void NextSession();
  // Moves past the current session, noting it as unreadable if `unavailable`.
  void SkipSession(bool unavailable);
  void OnSession(std::optional<base::Value> session);
  void OnTabs(std::optional<base::Value> tabs);
  void OnSecurity(aux::ProfileSecurityState state);
  void ObserveClosures();
  void Finish(base::DictValue result);
  void FinishError(const std::u16string& error);

  base::WeakPtr<AuxNativeTaskFeed> feed_;
  base::WeakPtr<Profile> profile_;
  const int account_id_;
  const AgentTabsOperation operation_;
  base::DictValue input_;
  AgentTabsCallback callback_;
  const std::string profile_id_;
  const std::string mode_;
  base::ListValue sessions_;
  base::ListValue groups_;
  base::ListValue unavailable_;
  std::vector<OwnedTarget> owned_;
  std::vector<std::string> closing_;
  size_t index_ = 0;
  std::string session_id_;
  std::string session_title_;
  bool truncated_ = false;
  int skipped_active_ = 0;
  int closure_polls_ = 0;
};

void AuxNativeTaskFeed::AgentTabsRequest::Start() {
  if (operation_ == AgentTabsOperation::kPolicy) {
    FinishError(
        l10n_util::GetStringUTF16(IDS_AUX_TASK_ERROR_CLEANUP_UNSUPPORTED));
    return;
  }
  if (operation_ != AgentTabsOperation::kList) {
    const std::string* session_id = input_.FindString("sessionId");
    if (!session_id || !IsValidId(*session_id)) {
      FinishError(
          l10n_util::GetStringUTF16(IDS_AUX_TASK_ERROR_INVALID_IDENTITY));
      return;
    }
    base::DictValue row;
    row.Set("id", *session_id);
    sessions_.Append(std::move(row));
    NextSession();
    return;
  }
  base::DictValue input;
  input.Set("parent", "all");
  input.Set("ephemeral", "include");
  input.Set("routines", "include");
  input.Set("limit", kSessionLimit);
  Rpc("sessions.list", std::move(input),
      base::BindOnce(&AgentTabsRequest::OnSessions,
                     scoped_refptr<AgentTabsRequest>(this)));
}

std::optional<AuxNativeTaskFeed::AgentTabsRequest::LiveTab>
AuxNativeTaskFeed::AgentTabsRequest::FindLiveTab(
    const std::string& target_id) const {
  if (!profile_) {
    return std::nullopt;
  }
  auto host = content::DevToolsAgentHost::GetForId(target_id);
  content::WebContents* contents = host ? host->GetWebContents() : nullptr;
  if (!contents || contents->GetBrowserContext() != profile_.get()) {
    return std::nullopt;
  }
  BrowserWindowInterface* browser =
      ProfileBrowserCollection::GetForProfile(profile_.get())
          ->FindBrowserWithTab(contents);
  if (!browser) {
    return std::nullopt;
  }
  const int index =
      browser->GetTabStripModel()->GetIndexOfWebContents(contents);
  if (index == TabStripModel::kNoTab) {
    return std::nullopt;
  }
  return LiveTab{browser, contents, index};
}

void AuxNativeTaskFeed::AgentTabsRequest::Rpc(const std::string& method,
                                              base::DictValue input,
                                              RpcDone done) {
  if (!feed_) {
    return;
  }
  input.Set("accountId", account_id_);
  feed_->Load(
      net::AppendQueryParameter(DaemonUrl("/trpc/" + method), "input",
                                base::WriteJson(input).value_or("{}")),
      std::nullopt,
      base::BindOnce(
          [](RpcDone done, std::optional<std::string> body, int status) {
            auto reply = aux::ParseDaemonRpcReply(body, status);
            std::move(done).Run(reply.has_value()
                                    ? std::make_optional(std::move(*reply))
                                    : std::nullopt);
          },
          std::move(done)));
}

void AuxNativeTaskFeed::AgentTabsRequest::OnSessions(
    std::optional<base::Value> sessions) {
  const base::ListValue* list = sessions ? sessions->GetIfList() : nullptr;
  if (!list || list->size() > static_cast<size_t>(kSessionLimit)) {
    FinishError(
        l10n_util::GetStringUTF16(IDS_AUX_TASK_ERROR_INVENTORY_UNAVAILABLE));
    return;
  }
  truncated_ = list->size() == static_cast<size_t>(kSessionLimit);
  sessions_ = list->Clone();
  NextSession();
}

void AuxNativeTaskFeed::AgentTabsRequest::NextSession() {
  if (!feed_) {
    return;
  }
  if (index_ == sessions_.size()) {
    // Check the binding again before anything is reported or closed.
    feed_->VerifySecurity(base::BindOnce(
        &AgentTabsRequest::OnSecurity, scoped_refptr<AgentTabsRequest>(this)));
    return;
  }
  const base::DictValue* row = sessions_[index_].GetIfDict();
  const std::string* id = row ? row->FindString("id") : nullptr;
  if (!id || !IsValidId(*id)) {
    FinishError(
        l10n_util::GetStringUTF16(IDS_AUX_TASK_ERROR_INVENTORY_INVALID));
    return;
  }
  session_id_ = *id;
  base::DictValue input;
  input.Set("sessionId", session_id_);
  Rpc("sessions.get", std::move(input),
      base::BindOnce(&AgentTabsRequest::OnSession,
                     scoped_refptr<AgentTabsRequest>(this)));
}

void AuxNativeTaskFeed::AgentTabsRequest::SkipSession(bool unavailable) {
  if (unavailable) {
    unavailable_.Append(session_id_);
  }
  ++index_;
  NextSession();
}

void AuxNativeTaskFeed::AgentTabsRequest::OnSession(
    std::optional<base::Value> session) {
  const base::DictValue* dict = session ? session->GetIfDict() : nullptr;
  const std::string* id = dict ? dict->FindString("id") : nullptr;
  const base::DictValue* binding =
      dict ? dict->FindDict("browserBinding") : nullptr;
  const std::string* profile_id =
      binding ? binding->FindString("profileId") : nullptr;
  const std::string* mode =
      binding ? binding->FindString("browserMode") : nullptr;
  if (!id || *id != session_id_ || !profile_id || !mode) {
    SkipSession(true);
    return;
  }
  if (*profile_id != profile_id_ || *mode != mode_) {
    if (operation_ != AgentTabsOperation::kList) {
      FinishError(l10n_util::GetStringUTF16(IDS_AUX_TASK_ERROR_OTHER_PROFILE));
      return;
    }
    SkipSession(false);
    return;
  }
  const std::string* title = dict->FindString("title");
  if (!title || title->size() > kMaxTitleBytes) {
    SkipSession(true);
    return;
  }
  session_title_ = *title;
  base::DictValue input;
  input.Set("sessionId", session_id_);
  Rpc("sessions.tabs.list", std::move(input),
      base::BindOnce(&AgentTabsRequest::OnTabs,
                     scoped_refptr<AgentTabsRequest>(this)));
}

void AuxNativeTaskFeed::AgentTabsRequest::OnTabs(
    std::optional<base::Value> tabs) {
  const base::ListValue* list = tabs ? tabs->GetIfList() : nullptr;
  if (!list || list->size() > kMaxSessionTabs) {
    SkipSession(true);
    return;
  }
  base::ListValue rows;
  for (const base::Value& tab : *list) {
    const base::DictValue* dict = tab.GetIfDict();
    if (!dict) {
      SkipSession(true);
      return;
    }
    // The list includes child sessions' tabs; each child is verified on its
    // own binding.
    const std::string* owner = dict->FindString("sessionId");
    const std::string* ownership = dict->FindString("ownership");
    if (!owner || *owner != session_id_ || !ownership ||
        *ownership != "owned") {
      continue;
    }
    const std::string* id = dict->FindString("id");
    const std::string* target_id = dict->FindString("targetId");
    const std::string* url = dict->FindString("url");
    const base::DictValue* data = dict->FindDict("data");
    const std::string* title = data ? data->FindString("title") : nullptr;
    if (!id || !IsValidId(*id) || !target_id || !IsValidId(*target_id) ||
        !url || url->size() > kMaxUrlBytes || !title ||
        title->size() > kMaxTitleBytes) {
      SkipSession(true);
      return;
    }
    if (!FindLiveTab(*target_id)) {
      continue;
    }
    if (owned_.size() >= kMaxSessionTabs) {
      truncated_ = true;
      continue;
    }
    base::DictValue row;
    row.Set("id", *id);
    row.Set("targetId", *target_id);
    row.Set("title", *title);
    row.Set("url", *url);
    row.Set("createdByAgent", true);
    rows.Append(std::move(row));
    owned_.push_back({*id, *target_id});
  }
  if (!rows.empty()) {
    base::DictValue group;
    group.Set("sessionId", session_id_);
    group.Set("title", session_title_);
    group.Set("tabs", std::move(rows));
    groups_.Append(std::move(group));
  }
  ++index_;
  NextSession();
}

void AuxNativeTaskFeed::AgentTabsRequest::OnSecurity(
    aux::ProfileSecurityState state) {
  if (!feed_ || !profile_) {
    return;
  }
  if (!state.allows_agent() || state.account_id != account_id_ ||
      feed_->account_id_ != account_id_) {
    FinishError(l10n_util::GetStringUTF16(IDS_AUX_TASK_ERROR_PROFILE_LOCKED));
    return;
  }
  if (operation_ == AgentTabsOperation::kList) {
    const bool available = unavailable_.empty() || !groups_.empty();
    base::DictValue result;
    result.Set("groups", std::move(groups_));
    result.Set("available", available);
    result.Set("unavailableSessionIds", std::move(unavailable_));
    result.Set("truncated", truncated_);
    Finish(std::move(result));
    return;
  }
  // Close and cleanup act only when every owned tab was read.
  if (!unavailable_.empty() || truncated_) {
    FinishError(
        l10n_util::GetStringUTF16(IDS_AUX_TASK_ERROR_OWNERSHIP_UNVERIFIED));
    return;
  }
  if (operation_ == AgentTabsOperation::kClose) {
    const std::string* session_tab_id = input_.FindString("sessionTabId");
    const std::string* target_id = input_.FindString("targetId");
    const auto it = std::ranges::find_if(owned_, [&](const OwnedTarget& t) {
      return session_tab_id && target_id &&
             t.session_tab_id == *session_tab_id && t.target_id == *target_id;
    });
    if (it == owned_.end()) {
      FinishError(
          l10n_util::GetStringUTF16(IDS_AUX_TASK_ERROR_TARGET_NOT_OWNED));
      return;
    }
    const OwnedTarget selected = *it;
    owned_ = {selected};
  }
  // Only tabs still open in this profile are closed; cleanup leaves the tab
  // the user is looking at.
  for (const OwnedTarget& target : owned_) {
    const auto live = FindLiveTab(target.target_id);
    if (!live) {
      continue;
    }
    TabStripModel* model = live->browser->GetTabStripModel();
    if (operation_ == AgentTabsOperation::kCleanup &&
        model->active_index() == live->index) {
      ++skipped_active_;
      continue;
    }
    closing_.push_back(target.target_id);
    // Closed as the user would close it: recorded for reopening, and
    // subject to the page's unload handlers.
    model->CloseWebContents(live->contents,
                            TabCloseTypes::CLOSE_CREATE_HISTORICAL_TAB |
                                TabCloseTypes::CLOSE_USER_GESTURE);
  }
  ObserveClosures();
}

// A page with an unload handler closes only once it agrees to.
void AuxNativeTaskFeed::AgentTabsRequest::ObserveClosures() {
  if (!feed_ || !profile_) {
    return;
  }
  const bool remaining = std::ranges::any_of(
      closing_, [this](const std::string& target_id) {
        return FindLiveTab(target_id).has_value();
      });
  if (!remaining) {
    base::DictValue result;
    result.Set("closed", static_cast<int>(closing_.size()));
    result.Set("skippedActive", skipped_active_);
    Finish(std::move(result));
    return;
  }
  if (++closure_polls_ >= kClosurePolls) {
    FinishError(l10n_util::GetStringUTF16(IDS_AUX_TASK_ERROR_TABS_REMAIN));
    return;
  }
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
      FROM_HERE,
      base::BindOnce(&AgentTabsRequest::ObserveClosures,
                     scoped_refptr<AgentTabsRequest>(this)),
      kClosurePollInterval);
}

void AuxNativeTaskFeed::AgentTabsRequest::Finish(base::DictValue result) {
  if (callback_) {
    std::move(callback_).Run(base::WriteJson(result), std::nullopt);
  }
}

void AuxNativeTaskFeed::AgentTabsRequest::FinishError(
    const std::u16string& error) {
  if (callback_) {
    std::move(callback_).Run(std::nullopt, error);
  }
}

AuxNativeTaskFeed::AuxNativeTaskFeed(Profile* profile,
                                     UpdatedCallback updated,
                                     std::optional<base::DictValue> chat_space)
    : profile_(profile),
      updated_(std::move(updated)),
      chat_space_(std::move(chat_space)) {}

AuxNativeTaskFeed::~AuxNativeTaskFeed() = default;

void AuxNativeTaskFeed::Start() {
  if (started_) {
    return;
  }
  started_ = true;
  if (profile_ && !profile_->IsOffTheRecord()) {
    binding_changed_ = aux::ObserveProfileCookieBindingChanged(
        profile_,
        base::BindRepeating(&AuxNativeTaskFeed::OnProfileBindingChanged,
                            weak_factory_.GetWeakPtr()));
  }
  Refresh();
}

void AuxNativeTaskFeed::Stop() {
  started_ = false;
  refresh_again_ = false;
  fallback_failures_ = 0;
  timer_.Stop();
  event_bus_sub_ = {};
  binding_changed_ = {};
  subscribed_account_.reset();
  daemon_state_ = {};
  // Verifications, approvals, RPCs and agent-tab requests still in flight
  // end here without answering.
  weak_factory_.InvalidateWeakPtrs();
  loaders_.clear();
  refresh_pending_ = false;
}

bool AuxNativeTaskFeed::IsEventBusConnected() const {
  return started_ && profile_ && !profile_->IsOffTheRecord() &&
         account_id_.has_value() &&
         aux::AuxDaemonEventBus::For(*profile_).IsConnected(*account_id_);
}

void AuxNativeTaskFeed::EnsureEventBusSubscription(int account_id) {
  if (!started_ || !profile_ || profile_->IsOffTheRecord() ||
      subscribed_account_ == account_id) {
    return;
  }
  subscribed_account_ = account_id;
  event_bus_sub_ = aux::AuxDaemonEventBus::For(*profile_).Subscribe(
      account_id, base::BindRepeating(&AuxNativeTaskFeed::OnEventBusUpdate,
                                      weak_factory_.GetWeakPtr()));
}

void AuxNativeTaskFeed::OnEventBusUpdate(
    aux::AuxDaemonEventBus::Update update) {
  if (!started_) {
    return;
  }
  switch (update.kind) {
    case aux::AuxDaemonEventBus::Update::Kind::kConnected:
      fallback_failures_ = 0;
      timer_.Stop();
      break;
    case aux::AuxDaemonEventBus::Update::Kind::kDisconnected:
      // Polling takes over from now.
      if (!refresh_pending_) {
        ScheduleFallback();
      }
      return;
    case aux::AuxDaemonEventBus::Update::Kind::kEvents:
      if ((update.channels & aux::kFeedChannelChats) == 0) {
        return;
      }
      break;
  }
  if (refresh_pending_) {
    refresh_again_ = true;
  } else {
    Refresh();
  }
}

void AuxNativeTaskFeed::OnProfileBindingChanged() {
  if (!started_) {
    return;
  }
  event_bus_sub_ = {};
  subscribed_account_.reset();
  if (refresh_pending_) {
    refresh_again_ = true;
  } else {
    Refresh();
  }
}

void AuxNativeTaskFeed::ScheduleFallback() {
  timer_.Stop();
  if (!started_) {
    return;
  }
  const auto delay = aux::NextNativeTaskFeedPollDelay(IsEventBusConnected(),
                                                      fallback_failures_);
  if (delay) {
    timer_.Start(FROM_HERE, *delay, this, &AuxNativeTaskFeed::Refresh);
  }
}

void AuxNativeTaskFeed::FinishRefresh() {
  if (!started_ || refresh_pending_) {
    return;
  }
  if (std::exchange(refresh_again_, false)) {
    Refresh();
    return;
  }
  ScheduleFallback();
}

void AuxNativeTaskFeed::Refresh() {
  if (refresh_pending_) {
    return;
  }
  timer_.Stop();
  if (profile_->IsOffTheRecord()) {
    snapshot_ = Snapshot{.state = State::kPrivate};
    updated_.Run(snapshot_);
    return;
  }
  if (AwaitingDaemon()) {
    // Shown once; the feed loads when the daemon is up or has failed.
    if (!daemon_state_) {
      daemon_state_ = aux::BrowserPlatform::Get().ObserveDaemonState(
          base::BindRepeating(&AuxNativeTaskFeed::Refresh,
                              weak_factory_.GetWeakPtr()));
      snapshot_ = Snapshot{.state = State::kConnecting};
      updated_.Run(snapshot_);
    }
    return;
  }
  daemon_state_ = {};
  refresh_pending_ = true;
  VerifySecurity(base::BindOnce(&AuxNativeTaskFeed::OnAccountResolved,
                                weak_factory_.GetWeakPtr()));
}

void AuxNativeTaskFeed::OnAccountResolved(aux::ProfileSecurityState security) {
  const std::optional<int> account_id = security.account_id;
  if (!security.allows_agent()) {
    account_id_.reset();
    authorization_.clear();
    event_bus_sub_ = {};
    subscribed_account_.reset();
    refresh_pending_ = false;
    if (started_) {
      ++fallback_failures_;
    }
    snapshot_ = Snapshot{.state = State::kUnbound,
                         .error = base::UTF8ToUTF16(security.agent_refusal())};
    auto weak = weak_factory_.GetWeakPtr();
    updated_.Run(snapshot_);
    if (weak) {
      FinishRefresh();
    }
    return;
  }
  // Another account's tasks are never shown under this one, even while the
  // new account's list loads or fails.
  if (account_id_ != account_id) {
    snapshot_.tasks.clear();
  }
  account_id_ = account_id;
  if (account_id_) {
    EnsureEventBusSubscription(*account_id_);
  }
  EnsureAuthorization(base::BindOnce(&AuxNativeTaskFeed::FetchTasks,
                                     weak_factory_.GetWeakPtr()));
}

void AuxNativeTaskFeed::VerifySecurity(
    base::OnceCallback<void(aux::ProfileSecurityState)> callback) {
  auto& platform = aux::BrowserPlatform::Get();
  aux::FetchProfileSecurity(
      aux::StateHome(), profile_->GetOriginalProfile()->GetPath(),
      aux::GetProfileId(profile_),
      profile_->GetDefaultStoragePartition()
          ->GetURLLoaderFactoryForBrowserProcess(),
      aux::kDaemonPort, platform.authorization(),
      base::BindOnce(
          [](base::WeakPtr<AuxNativeTaskFeed> feed, uint64_t epoch,
             base::OnceCallback<void(aux::ProfileSecurityState)> callback,
             aux::ProfileSecurityState state) {
            if (!feed) {
              return;
            }
            // Another daemon answers now. The same one renewing its token
            // changes nothing about the binding read.
            if (aux::BrowserPlatform::Get().daemon_epoch() != epoch) {
              state.configured = false;
              state.locked = true;
              state.error = kAuthorizationChanged;
              state.binding_error = state.error;
            }
            std::move(callback).Run(std::move(state));
          },
          weak_factory_.GetWeakPtr(), platform.daemon_epoch(),
          std::move(callback)));
}

void AuxNativeTaskFeed::EnsureAuthorization(AuthCallback callback) {
  authorization_ = aux::BrowserPlatform::Get().authorization();
  std::move(callback).Run(!authorization_.empty());
}

GURL AuxNativeTaskFeed::AccountUrl(const std::string& path) const {
  CHECK(account_id_);
  return DaemonUrl(path + kAccountQuery + base::NumberToString(*account_id_));
}

void AuxNativeTaskFeed::FetchTasks(bool authorized) {
  if (!authorized) {
    Fail(l10n_util::GetStringUTF16(IDS_AUX_TASK_ERROR_INSTALLATION));
    return;
  }
  Load(AccountUrl(kChatsPath), std::nullopt,
       base::BindOnce(&AuxNativeTaskFeed::OnTasks, weak_factory_.GetWeakPtr()));
}

void AuxNativeTaskFeed::OnTasks(std::optional<std::string> body, int status) {
  auto feed = body && status == 200
                  ? base::JSONReader::ReadDict(*body, base::JSON_PARSE_RFC)
                  : std::nullopt;
  const base::ListValue* pinned = feed ? feed->FindList("pinned") : nullptr;
  const base::ListValue* recents = feed ? feed->FindList("recents") : nullptr;
  if (!pinned || !recents || recents->size() > kRecentLimit) {
    Fail(l10n_util::GetStringUTF16(IDS_AUX_TASK_ERROR_LOAD));
    return;
  }
  std::vector<AuxNativeTask> tasks;
  for (const base::ListValue* list : {pinned, recents}) {
    for (const base::Value& row : *list) {
      auto task = ParseTask(row);
      if (!task || std::ranges::any_of(tasks, [&](const AuxNativeTask& t) {
            return t.id == task->id;
          })) {
        Fail(l10n_util::GetStringUTF16(IDS_AUX_TASK_ERROR_INVALID_PROJECTION));
        return;
      }
      tasks.push_back(std::move(*task));
    }
  }
  // The account may have changed while the feed was loading; check again
  // before anything from it is shown.
  VerifySecurity(base::BindOnce(
      [](base::WeakPtr<AuxNativeTaskFeed> feed, std::optional<int> account,
         std::vector<AuxNativeTask> tasks, aux::ProfileSecurityState state) {
        if (!feed) {
          return;
        }
        bool ready = false;
        if (!state.allows_agent() || state.account_id != account ||
            feed->account_id_ != account) {
          feed->account_id_.reset();
          feed->event_bus_sub_ = {};
          feed->subscribed_account_.reset();
          feed->snapshot_ = Snapshot{
              .state = State::kUnbound,
              .error =
                  l10n_util::GetStringUTF16(IDS_AUX_TASK_ERROR_UNLOCK_TO_LOAD)};
        } else {
          ready = true;
          feed->snapshot_ =
              Snapshot{.state = State::kReady, .tasks = std::move(tasks)};
        }
        feed->refresh_pending_ = false;
        if (feed->started_) {
          if (ready) {
            feed->fallback_failures_ = 0;
          } else {
            ++feed->fallback_failures_;
          }
        }
        feed->updated_.Run(feed->snapshot_);
        if (feed) {
          feed->FinishRefresh();
        }
      },
      weak_factory_.GetWeakPtr(), account_id_, std::move(tasks)));
}

void AuxNativeTaskFeed::Fail(std::u16string error) {
  refresh_pending_ = false;
  if (started_) {
    ++fallback_failures_;
  }
  snapshot_.state = State::kError;
  snapshot_.error = std::move(error);
  auto weak = weak_factory_.GetWeakPtr();
  updated_.Run(snapshot_);
  if (weak) {
    FinishRefresh();
  }
}

void AuxNativeTaskFeed::ResolveApproval(const std::string& task_id,
                                        const std::string& popover_id,
                                        bool approve,
                                        ApprovalCallback callback) {
  if (!account_id_ || !IsValidId(popover_id)) {
    std::move(callback).Run(
        l10n_util::GetStringUTF16(IDS_AUX_TASK_ERROR_ACTION_UNAVAILABLE),
        false);
    return;
  }
  const base::DictValue body = base::DictValue()
                                   .Set("sessionId", task_id)
                                   .Set("popoverId", popover_id)
                                   .Set("actionId", approve ? "approve" : "deny");
  authorization_ = aux::BrowserPlatform::Get().authorization();
  Load(AccountUrl(kResolvePopoverPath), base::WriteJson(body),
       base::BindOnce(
           [](bool approve, ApprovalCallback callback,
              std::optional<std::string> reply, int status) {
             if (!reply || status != 200) {
               std::move(callback).Run(
                   l10n_util::GetStringUTF16(IDS_AUX_TASK_ERROR_SAVE_FAILED),
                   false);
               return;
             }
             const auto parsed =
                 base::JSONReader::ReadDict(*reply, base::JSON_PARSE_RFC);
             // A denial never reports a grant, whatever the reply says.
             std::move(callback).Run(
                 std::nullopt, approve && parsed &&
                                   parsed->FindBool("granted").value_or(false));
           },
           approve, std::move(callback)));
}

void AuxNativeTaskFeed::PerformAction(const std::string& task_id,
                                      const std::string& action,
                                      base::DictValue body,
                                      ActionCallback callback) {
  static constexpr std::array<std::string_view, 8> kActions = {
      "pin",    "unpin",  "mark-read",       "archive",
      "delete", "rename", "resolve-popover", "move-to-project"};
  if (!account_id_ || profile_->IsOffTheRecord() || !IsValidId(task_id) ||
      !std::ranges::contains(kActions, action)) {
    std::move(callback).Run(
        l10n_util::GetStringUTF16(IDS_AUX_TASK_ERROR_ACTION_UNAVAILABLE));
    return;
  }
  VerifySecurity(base::BindOnce(
      [](base::WeakPtr<AuxNativeTaskFeed> feed, std::string task_id,
         std::string action, base::DictValue body, ActionCallback callback,
         aux::ProfileSecurityState state) {
        if (!feed) {
          return;
        }
        if (!state.allows_agent() || state.account_id != feed->account_id_) {
          std::move(callback).Run(
              l10n_util::GetStringUTF16(IDS_AUX_TASK_ERROR_BINDING_CHANGED));
          feed->Refresh();
          return;
        }
        feed->DispatchAction(task_id, action, std::move(body),
                             std::move(callback));
      },
      weak_factory_.GetWeakPtr(), task_id, action, std::move(body),
      std::move(callback)));
}

void AuxNativeTaskFeed::Rpc(const std::string& method,
                            bool mutation,
                            base::DictValue input,
                            RpcCallback callback) {
  if (!account_id_ || profile_->IsOffTheRecord()) {
    std::move(callback).Run(base::unexpected(kNoAccount));
    return;
  }
  VerifySecurity(base::BindOnce(
      [](base::WeakPtr<AuxNativeTaskFeed> feed, std::string method,
         bool mutation, base::DictValue input, RpcCallback callback,
         aux::ProfileSecurityState state) {
        if (!feed) {
          return;
        }
        if (!state.allows_agent() || state.account_id != feed->account_id_) {
          std::move(callback).Run(base::unexpected(
              state.allows_agent() ? "profile account changed"
                                   : state.agent_refusal()));
          return;
        }
        const int account_id = *feed->account_id_;
        feed->EnsureAuthorization(base::BindOnce(
            [](base::WeakPtr<AuxNativeTaskFeed> feed, std::string method,
               bool mutation, base::DictValue input, int account_id,
               RpcCallback callback, bool authorized) {
              if (!feed) {
                return;
              }
              if (!authorized || feed->account_id_ != account_id) {
                std::move(callback).Run(base::unexpected(
                    authorized ? "profile account changed"
                               : "daemon authorization failed"));
                return;
              }
              input.Set("accountId", account_id);
              const std::string json = base::WriteJson(input).value_or("{}");
              const GURL url = DaemonUrl("/trpc/" + method);
              feed->Load(
                  mutation ? url
                           : net::AppendQueryParameter(url, "input", json),
                  mutation ? std::make_optional(json) : std::nullopt,
                  base::BindOnce(
                      [](std::string method, RpcCallback callback,
                         std::optional<std::string> body, int status) {
                        auto reply = aux::ParseDaemonRpcReply(body, status);
                        LOG_IF(WARNING, !reply.has_value())
                            << "Aux agent request " << method
                            << " failed: status " << status << ", "
                            << (body ? body->size() : 0u) << " bytes";
                        std::move(callback).Run(std::move(reply));
                      },
                      std::move(method), std::move(callback)));
            },
            feed, std::move(method), mutation, std::move(input), account_id,
            std::move(callback)));
      },
      weak_factory_.GetWeakPtr(), method, mutation, std::move(input),
      std::move(callback)));
}

void AuxNativeTaskFeed::DispatchAction(const std::string& task_id,
                                       const std::string& action,
                                       base::DictValue body,
                                       ActionCallback callback) {
  const int account_id = *account_id_;
  EnsureAuthorization(base::BindOnce(
      [](base::WeakPtr<AuxNativeTaskFeed> feed, std::string task_id,
         std::string action, base::DictValue body, int account_id,
         ActionCallback callback, bool authorized) {
        if (!feed) {
          return;
        }
        if (!authorized || feed->account_id_ != account_id) {
          std::move(callback).Run(
              l10n_util::GetStringUTF16(IDS_AUX_TASK_ERROR_RECONNECT));
          return;
        }
        std::string path = "/session/for-chrome/" + task_id + "/" + action;
        if (action == "resolve-popover") {
          // The chosen action travels as actionId, and the task is always
          // this one.
          const std::string* decision = body.FindString("action");
          const std::string* popover_id = body.FindString("popoverId");
          if (!decision || (*decision != "approve" && *decision != "deny") ||
              !popover_id || !IsValidId(*popover_id)) {
            std::move(callback).Run(
                l10n_util::GetStringUTF16(IDS_AUX_TASK_ERROR_INVALID_APPROVAL));
            return;
          }
          body.Set("actionId", *decision);
          body.Set("sessionId", task_id);
          body.Remove("action");
          path = kResolvePopoverPath;
        }
        feed->Load(
            feed->AccountUrl(path), base::WriteJson(body),
            base::BindOnce(
                [](base::WeakPtr<AuxNativeTaskFeed> feed,
                   ActionCallback callback, std::optional<std::string> reply,
                   int status) {
                  if (!reply || status != 200) {
                    std::move(callback).Run(l10n_util::GetStringUTF16(
                        IDS_AUX_TASK_ERROR_SAVE_FAILED));
                    return;
                  }
                  std::move(callback).Run(std::nullopt);
                  if (feed) {
                    feed->Refresh();
                  }
                },
                feed, std::move(callback)));
      },
      weak_factory_.GetWeakPtr(), task_id, action, std::move(body), account_id,
      std::move(callback)));
}

void AuxNativeTaskFeed::Load(const GURL& url,
                             std::optional<std::string> post_body,
                             LoadCallback callback) {
  GURL target = url;
  if (chat_space_) {
    const auto space =
        chat_space_->empty() ? std::nullopt : base::WriteJson(*chat_space_);
    if (!space) {
      std::move(callback).Run(std::nullopt, 0);
      return;
    }
    target = net::AppendQueryParameter(target, "chatSpace", *space);
  }
  auto request = std::make_unique<network::ResourceRequest>();
  request->url = target;
  request->method = post_body ? "POST" : "GET";
  request->credentials_mode = network::mojom::CredentialsMode::kOmit;
  request->redirect_mode = network::mojom::RedirectMode::kError;
  request->headers.SetHeader("Cache-Control", "no-store");
  if (!authorization_.empty()) {
    request->headers.SetHeader("Authorization", authorization_);
  }
  const uint64_t id = ++next_request_id_;
  auto loader = network::SimpleURLLoader::Create(std::move(request),
                                                 kTrafficAnnotation, FROM_HERE);
  if (post_body) {
    loader->AttachStringForUpload(*post_body, "application/json");
  }
  // A REPL run holds its request open for the whole run; ordinary feed
  // requests stay short.
  loader->SetTimeoutDuration(url.path() == kReplRunPath ? kReplRunTimeout
                                                        : kRequestTimeout);
  loader->SetAllowHttpErrorResults(true);
  network::SimpleURLLoader* raw = loader.get();
  loaders_[id] = std::move(loader);
  raw->DownloadToString(
      profile_->GetDefaultStoragePartition()
          ->GetURLLoaderFactoryForBrowserProcess()
          .get(),
      base::BindOnce(
          [](base::WeakPtr<AuxNativeTaskFeed> feed, uint64_t id,
             LoadCallback callback, std::optional<std::string> body) {
            if (!feed) {
              return;
            }
            const auto it = feed->loaders_.find(id);
            if (it == feed->loaders_.end()) {
              return;
            }
            const auto* info = it->second->ResponseInfo();
            const int status =
                info && info->headers ? info->headers->response_code() : 0;
            feed->loaders_.erase(it);
            // The daemon refused this authorization; the next request takes
            // the platform's current one.
            if (status == net::HTTP_UNAUTHORIZED) {
              feed->authorization_.clear();
            }
            std::move(callback).Run(std::move(body), status);
          },
          weak_factory_.GetWeakPtr(), id, std::move(callback)),
      kResponseLimit);
}

void AuxNativeTaskFeed::RequestAgentTabs(AgentTabsOperation operation,
                                         base::DictValue input,
                                         AgentTabsCallback callback) {
  VerifySecurity(base::BindOnce(
      [](base::WeakPtr<AuxNativeTaskFeed> feed, AgentTabsOperation operation,
         base::DictValue input, AgentTabsCallback callback,
         aux::ProfileSecurityState security) {
        if (!feed) {
          return;
        }
        if (!security.allows_agent() || !security.account_id) {
          std::move(callback).Run(
              std::nullopt,
              l10n_util::GetStringUTF16(IDS_AUX_TASK_ERROR_UNLOCK_TO_OPEN_TABS));
          return;
        }
        feed->account_id_ = security.account_id;
        feed->authorization_ = aux::BrowserPlatform::Get().authorization();
        base::MakeRefCounted<AgentTabsRequest>(feed, *security.account_id,
                                               operation, std::move(input),
                                               std::move(callback))
            ->Start();
      },
      weak_factory_.GetWeakPtr(), operation, std::move(input),
      std::move(callback)));
}
