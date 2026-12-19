// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_chats_transport.h"

#include <iterator>
#include <set>
#include <utility>

#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/strings/escape.h"
#include "base/strings/string_number_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "base/task/thread_pool.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "chrome/browser/aux/aux_native_feed_event_router.h"
#include "chrome/browser/aux/browser_platform.h"
#include "chrome/browser/aux/daemon_supervisor.h"
#include "chrome/browser/aux/installation_auth.h"
#include "chrome/browser/aux/profile_identity.h"
#include "chrome/browser/aux/profile_state.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_agent_feed.h"
#include "chrome/browser/ui/views/frame/aux_agent_identity.h"
#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"
#include "chrome/browser/ui/views/frame/aux_dock_badge.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_window_seen.h"
#include "chrome/grit/generated_resources.h"
#include "content/public/browser/storage_partition.h"
#include "extensions/browser/extension_registry.h"
#include "net/base/url_util.h"
#include "net/http/http_response_headers.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/simple_url_loader.h"
#include "services/network/public/mojom/url_response_head.mojom.h"
#include "ui/base/base_window.h"
#include "ui/base/l10n/l10n_util.h"

namespace aux {
namespace {
constexpr auto kTraffic = net::DefineNetworkTrafficAnnotation("aux_native_chats", R"(
  semantics {
    sender: "Aux native chats"
    description: "Reads the window's chats, Library and menu bar feeds from the local Aux daemon and sends the chat actions the person takes."
    trigger: "A window with the Aux agent polls while it is open, and the person acts on a chat."
    data: "Local installation authorization, the account, the window's Space and the action's input."
    destination: LOCAL
  }
  policy {
    cookies_allowed: NO
    setting: "Follows the profile and account of the owning browser window."
    policy_exception_justification: "Authenticated loopback daemon only."
  })");
constexpr base::TimeDelta kRequestTimeout = base::Seconds(3);
// A feed read within this long is shared rather than read again.
constexpr base::TimeDelta kFeedFresh = base::Seconds(1);
constexpr base::TimeDelta kShownStale = base::Seconds(5);
constexpr size_t kChatsLimit = 256 * 1024;
constexpr size_t kLibraryLimit = 4 * 1024 * 1024;
constexpr size_t kMenuBarLimit = 1024 * 1024;
constexpr size_t kActionLimit = 64 * 1024;
constexpr size_t kAvatarLimit = 512 * 1024;
constexpr size_t kSearchLimit = 1024 * 1024;

bool AgentInstalled(Profile* profile) {
  auto* registry = profile ? extensions::ExtensionRegistry::Get(profile) : nullptr;
  return registry && registry->GetExtensionById(kAgentExtensionId,
                                                extensions::ExtensionRegistry::EVERYTHING);
}
// Actions on every chat of the account, which name no chat in their route.
bool IsAccountAction(const std::string& session, const std::string& action) {
  return session.empty() && (action == "settle" || action == "context-menu" || action == "stop-all" ||
         action == "mark-all-read" || action == "archive-all-chats");
}
GURL RequestURL(const base::DictValue& space, std::string path, int account,
                std::optional<int64_t> since) {
  // No Space yet: the window cannot establish scope, so nothing is asked.
  if (space.empty()) return GURL();
  const auto json = base::WriteJson(space);
  if (!json) return GURL();
  GURL url("http://127.0.0.1:" + base::NumberToString(kDaemonPort) + std::move(path));
  url = net::AppendQueryParameter(url, "accountId", base::NumberToString(account));
  url = net::AppendQueryParameter(url, "chatSpace", *json);
  if (since) url = net::AppendQueryParameter(url, "since", base::NumberToString(*since));
  return url;
}
std::u16string Untitled() {
  return l10n_util::GetStringUTF16(IDS_AUX_UNTITLED_TASK);
}
}  // namespace

bool AuxWindowShown(BrowserWindowInterface* browser) {
  auto* window = browser ? browser->GetWindow() : nullptr;
  return window && window->IsVisible() && !window->IsMinimized();
}

AuxChatsTransport::AuxChatsTransport(BrowserWindowInterface& browser, Updated updated)
    : browser_(browser.GetWeakPtr()), updated_(std::move(updated)) {}

AuxChatsTransport::~AuxChatsTransport() {
  Stop();
}

bool AuxChatsTransport::ScopeCurrent() const {
  if (!running_ || !browser_ || !profile_ || browser_->GetProfile() != profile_.get() ||
      profile_->GetPath() != profile_path_) {
    return false;
  }
  if (!AgentInstalled(profile_.get())) return false;
  auto* window = AuxOrganizationWindowController::FromBrowser(browser_.get());
  return window && window->ActiveSpaceId() == space_id_;
}

void AuxChatsTransport::Start() {
  if (running_ || !browser_) return;
  Profile* profile = browser_->GetProfile();
  if (!profile || !AgentInstalled(profile)) return;
  auto* window = AuxOrganizationWindowController::FromBrowser(browser_.get());
  if (!window) return;
  std::string space = window->ActiveSpaceId();
  if (space.empty()) return;
  space_id_ = std::move(space);
  profile_ = profile->GetWeakPtr();
  profile_path_ = profile->GetPath();
  running_ = true;
  window_was_shown_ = AuxWindowShown(browser_.get());
  window_seen_ = std::make_unique<AuxWindowSeen>(
      *browser_, base::BindRepeating(&AuxChatsTransport::OnWindowVisibilityChanged,
                                     base::Unretained(this)));
  binding_changed_ = ObserveProfileCookieBindingChanged(
      profile, base::BindRepeating(&AuxChatsTransport::OnProfileBindingChanged,
                                   weak_.GetWeakPtr()));
  daemon_state_sub_ = BrowserPlatform::Get().ObserveDaemonState(
      base::BindRepeating(&AuxChatsTransport::OnDaemonStateChanged, weak_.GetWeakPtr()));
  Refresh();
}

bool AuxChatsTransport::IsEventBusConnected() const {
  return running_ && ScopeCurrent() && account_id_.has_value() &&
         AuxDaemonEventBus::For(*profile_).IsConnected(*account_id_);
}

void AuxChatsTransport::EnsureEventBusSubscription(int account) {
  if (!ScopeCurrent() || subscribed_account_ == account) return;
  subscribed_account_ = account;
  event_bus_sub_ = AuxDaemonEventBus::For(*profile_).Subscribe(
      account, base::BindRepeating(&AuxChatsTransport::OnEventBusUpdate, weak_.GetWeakPtr()));
  if (auto* identity = AuxAgentIdentity::FromBrowser(browser_.get())) {
    identity->OnTransportStateChanged(*this);
  }
}

void AuxChatsTransport::OnEventBusUpdate(AuxDaemonEventBus::Update update) {
  if (!ScopeCurrent()) return;
  switch (update.kind) {
    case AuxDaemonEventBus::Update::Kind::kConnected:
      // A live bus means the daemon answers again: poll at the normal pace.
      failures_ = 0;
      if (auto* identity = AuxAgentIdentity::FromBrowser(browser_.get())) {
        identity->OnTransportStateChanged(*this);
      }
      // One catch-up read covers anything between the last read and the bus
      // attaching; after that an idle window does not poll.
      RequestFreshRefresh();
      return;
    case AuxDaemonEventBus::Update::Kind::kDisconnected:
      if (auto* identity = AuxAgentIdentity::FromBrowser(browser_.get())) {
        identity->OnTransportStateChanged(*this);
      }
      if (!poll_pending_) Schedule();
      return;
    case AuxDaemonEventBus::Update::Kind::kEvents: {
      const bool wants_chats = (update.channels & kFeedChannelChats) != 0;
      const bool wants_library =
          library_updated_ && (update.channels & kFeedChannelLibrary) != 0;
      // The menu bar lists what the chats feed and the Library's settles say.
      const bool wants_menu_bar =
          menu_bar_updated_ &&
          (update.channels & (kFeedChannelChats | kFeedChannelLibrary)) != 0;
      if (!wants_chats && !wants_library && !wants_menu_bar) return;
      // A read already in flight may predate the event: read again after it.
      if (wants_library && library_pending_) library_refresh_again_ = true;
      if (wants_menu_bar && menu_bar_pending_) menu_bar_refresh_again_ = true;
      RequestFreshRefresh();
      return;
    }
  }
}

void AuxChatsTransport::OnWindowVisibilityChanged() {
  if (!ScopeCurrent()) return;
  const bool shown = AuxWindowShown(browser_.get());
  const bool became_shown = shown && !window_was_shown_;
  window_was_shown_ = shown;
  // Shown after a long while without a poll: read now rather than at the next tick.
  if (became_shown && (last_poll_.is_null() ||
                       base::TimeTicks::Now() - last_poll_ >= kShownStale)) {
    RequestFreshRefresh();
    return;
  }
  if (!poll_pending_) Schedule();
}

void AuxChatsTransport::OnProfileBindingChanged() {
  if (!ScopeCurrent()) return;
  resolved_.reset();
  event_bus_sub_ = {};
  subscribed_account_.reset();
  RequestFreshRefresh();
}

void AuxChatsTransport::OnDaemonStateChanged() {
  if (!ScopeCurrent()) return;
  if (BrowserPlatform::Get().daemon_state() == DaemonSupervisor::State::kReady &&
      !IsEventBusConnected()) {
    failures_ = 0;
    RequestFreshRefresh();
  }
}

void AuxChatsTransport::RequestFreshRefresh() {
  if (!ScopeCurrent()) return;
  bypass_fresh_cache_ = true;
  if (poll_pending_) {
    refresh_again_ = true;
    return;
  }
  Refresh();
}

void AuxChatsTransport::ResetLibraryPoll() {
  ++library_generation_;
  library_pending_ = false;
  library_refresh_again_ = false;
  library_revision_.reset();
  library_pages_.reset();
}

void AuxChatsTransport::WatchLibrary(LibraryUpdated updated) {
  const bool started = !library_updated_ && updated;
  library_updated_ = std::move(updated);
  // A new watcher starts from the whole Library.
  ResetLibraryPoll();
  if (started) {
    RequestFreshRefresh();
  } else if (!poll_pending_) {
    Schedule();
  }
}

void AuxChatsTransport::ResetMenuBarPoll() {
  ++menu_bar_generation_;
  menu_bar_pending_ = false;
  menu_bar_refresh_again_ = false;
  menu_bar_revision_.reset();
}

void AuxChatsTransport::WatchMenuBar(MenuBarUpdated updated) {
  const bool started = !menu_bar_updated_ && updated;
  menu_bar_updated_ = std::move(updated);
  // A new watcher starts from the whole list.
  ResetMenuBarPoll();
  if (started) RequestFreshRefresh();
}

void AuxChatsTransport::Stop() {
  const bool was_running = running_;
  running_ = false;
  timer_.Stop();
  event_bus_sub_ = {};
  binding_changed_ = {};
  daemon_state_sub_ = {};
  window_seen_.reset();
  subscribed_account_.reset();
  weak_.InvalidateWeakPtrs();
  requests_.clear();
  poll_pending_ = false;
  refresh_again_ = false;
  bypass_fresh_cache_ = false;
  profile_.reset();
  account_id_.reset();
  resolved_.reset();
  ResetLibraryPoll();
  ResetMenuBarPoll();
  chats_revision_.reset();
  DockBadge::Get().Withdraw(this);
  if (was_running) {
    if (auto* identity = AuxAgentIdentity::FromBrowser(browser_.get())) {
      identity->OnTransportStateChanged(*this);
    }
  }
}

bool AuxChatsTransport::StillAccount(int account) const {
  return ScopeCurrent() && resolved_ && resolved_->account == account &&
         resolved_->epoch == GetProfileCookieBindingEpoch(profile_.get());
}

void AuxChatsTransport::ResolveAccount(AccountDone done) {
  if (!ScopeCurrent()) return;
  std::string epoch = GetProfileCookieBindingEpoch(profile_.get());
  if (resolved_ && !epoch.empty() && resolved_->epoch == epoch) {
    // Posted, as the read it stands in for is: callers never re-enter.
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(
                       [](base::WeakPtr<AuxChatsTransport> self, AccountDone done,
                          std::optional<int> account) {
                         if (self && self->ScopeCurrent()) std::move(done).Run(account);
                       },
                       weak_.GetWeakPtr(), std::move(done), resolved_->account));
    return;
  }
  std::string id = GetProfileId(profile_.get());
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock()},
      // StateHome() revalidates the daemon's signature: never on the UI thread.
      base::BindOnce(
          [](base::FilePath path, std::string id) {
            return ReadProfileSecurity(StateHome(), path, id);
          },
          profile_path_, id),
      base::BindOnce(
          [](base::WeakPtr<AuxChatsTransport> self, std::string epoch, std::string id,
             AccountDone done, ProfileSecurityState state) {
            if (!self || !self->ScopeCurrent()) return;
            Profile* profile = self->profile_.get();
            // Chats are read for a bound account whether or not onboarding
            // has finished.
            std::optional<int> account;
            if (GetProfileId(profile) == id && state.bound && state.local_only.has_value() &&
                state.binding_error.empty() && state.account_id) {
              account = state.account_id;
              RememberResolvedChatAccount(*profile, *account);
            }
            // Kept for this epoch only; a binding that changed while the read
            // ran is read again by the next poll.
            if (!epoch.empty() && epoch == GetProfileCookieBindingEpoch(profile)) {
              self->resolved_ = ResolvedAccount{std::move(epoch), account};
            } else {
              self->resolved_.reset();
            }
            std::move(done).Run(account);
          },
          weak_.GetWeakPtr(), std::move(epoch), std::move(id), std::move(done)));
}

void AuxChatsTransport::Refresh() {
  if (!ScopeCurrent() || poll_pending_) return;
  timer_.Stop();
  poll_pending_ = true;
  last_poll_ = base::TimeTicks::Now();
  ResolveAccount(base::BindOnce(&AuxChatsTransport::PollAccount, weak_.GetWeakPtr()));
}

void AuxChatsTransport::PollAccount(std::optional<int> account) {
  if (!ScopeCurrent()) return;
  if (!account) {
    event_bus_sub_ = {};
    subscribed_account_.reset();
    PollFinished();
    return;
  }
  if (account_id_ != account) {
    ResetLibraryPoll();
    ResetMenuBarPoll();
    chats_revision_.reset();
    DockBadge::Get().Withdraw(this);
  }
  account_id_ = account;
  EnsureEventBusSubscription(*account);
  BrowserPlatform::Get().RequestDaemonAuthorization(
      false, base::BindOnce(&AuxChatsTransport::PollAuthorized, weak_.GetWeakPtr(), *account,
                            false));
}

void AuxChatsTransport::PollAuthorized(int account, bool retried,
                                       std::optional<std::string> token) {
  if (!ScopeCurrent()) return;
  if (!token || token->empty() || account_id_ != account) {
    PollFinished();
    return;
  }
  // Event-driven and post-action reads skip the shared fresh window.
  const base::TimeDelta fresh =
      std::exchange(bypass_fresh_cache_, false) ? base::TimeDelta() : kFeedFresh;
  // PollLoaded checks the account again before anything read is applied.
  const base::DictValue space = ChatSpace(*browser_);
  AgentFeed::Request request{
      RequestURL(space, "/session/for-chrome/chats", account, chats_revision_),
      std::move(*token), fresh, kRequestTimeout, kChatsLimit, kTraffic};
  if (!request.url.is_valid()) {
    PollFinished();
    return;
  }
  AgentFeed& feed = AgentFeed::For(*profile_);
  if (library_updated_ && !library_pending_) {
    library_pending_ = true;
    AgentFeed::Request library = request;
    library.url = RequestURL(space, "/session/for-chrome/library?activity=1", account,
                             library_revision_);
    library.response_limit = kLibraryLimit;
    feed.Read(library, base::BindOnce(&AuxChatsTransport::LibraryLoaded, weak_.GetWeakPtr(),
                                      account, library_generation_, library.authorization));
  }
  if (menu_bar_updated_ && !menu_bar_pending_) {
    menu_bar_pending_ = true;
    AgentFeed::Request menu_bar = request;
    menu_bar.url = RequestURL(space, "/session/for-chrome/menu-bar", account,
                              menu_bar_revision_);
    menu_bar.response_limit = kMenuBarLimit;
    feed.Read(menu_bar, base::BindOnce(&AuxChatsTransport::MenuBarLoaded, weak_.GetWeakPtr(),
                                       account, menu_bar_generation_));
  }
  feed.Read(request, base::BindOnce(&AuxChatsTransport::PollLoaded, weak_.GetWeakPtr(),
                                    account, retried));
}

void AuxChatsTransport::MenuBarLoaded(int account, uint64_t generation, int status,
                                      std::optional<std::string> body) {
  if (generation != menu_bar_generation_) return;
  menu_bar_pending_ = false;
  if (!ScopeCurrent() || !menu_bar_updated_ || !StillAccount(account) ||
      account_id_ != account) {
    return;
  }
  // A failed read keeps what was shown; the chats poll decides when the
  // daemon is gone.
  const auto feed = status == 200 && body ? ParseMenuBarFeed(*body, Untitled()) : std::nullopt;
  if (feed && feed->unchanged) {
    // Another revision (a restarted daemon counts afresh) reads it whole next.
    if (feed->revision != menu_bar_revision_) {
      menu_bar_revision_.reset();
      menu_bar_refresh_again_ = true;
    }
  } else if (feed) {
    menu_bar_revision_ = feed->revision;
    auto weak = weak_.GetWeakPtr();
    menu_bar_updated_.Run(account, &*feed);
    if (!weak) return;
  }
  if (std::exchange(menu_bar_refresh_again_, false)) RequestFreshRefresh();
}

void AuxChatsTransport::LibraryLoaded(int account, uint64_t generation,
                                      std::string authorization, int status,
                                      std::optional<std::string> body) {
  if (generation != library_generation_) return;
  library_pending_ = false;
  auto previous = std::move(library_pages_);
  library_pages_.reset();
  if (!ScopeCurrent() || !library_updated_ || !StillAccount(account) ||
      account_id_ != account || status != 200 || !body) {
    return;
  }
  auto feed = ParseLibraryFeed(*body, Untitled());
  if (!feed) return;
  if (previous) {
    // A later page of the activity inventory. A page from another revision
    // means the Library moved while paging: start over from a fresh read.
    if (!feed->library || feed->revision != previous->revision) {
      RequestFreshRefresh();
      return;
    }
    auto& rows = previous->library->activity_chats;
    auto& page = feed->library->activity_chats;
    if (page.empty()) return;
    rows.insert(rows.end(), std::make_move_iterator(page.begin()),
                std::make_move_iterator(page.end()));
    previous->next_activity_offset = feed->next_activity_offset;
    feed = std::move(previous);
  }
  if (auto next = feed->next_activity_offset) {
    // The rest of the inventory is read at the same revision, from where this
    // part ends; one that cannot be continued is not shown half read.
    if (!feed->library || !feed->revision || *next < 0 ||
        static_cast<size_t>(*next) != feed->library->activity_chats.size()) {
      return;
    }
    const auto path = "/session/for-chrome/library?activity=1&activityRevision=" +
                      base::NumberToString(*feed->revision) +
                      "&activityOffset=" + base::NumberToString(*next);
    library_pages_ = std::move(feed);
    library_pending_ = true;
    Load(path, account, authorization, std::nullopt, kLibraryLimit,
         base::BindOnce(&AuxChatsTransport::LibraryLoaded, weak_.GetWeakPtr(), account,
                        generation, authorization));
    return;
  }
  if (feed->needs_you) DockBadge::Get().Report(this, account, *feed->needs_you);
  if (!feed->library) {
    // Unchanged since another revision than the one held: read it whole next.
    if (feed->revision != library_revision_) library_revision_.reset();
    if (std::exchange(library_refresh_again_, false)) RequestFreshRefresh();
    return;
  }
  library_revision_ = feed->revision;
  auto weak = weak_.GetWeakPtr();
  library_updated_.Run(*feed->library);
  if (weak && std::exchange(library_refresh_again_, false)) RequestFreshRefresh();
}

void AuxChatsTransport::PollLoaded(int account, bool retried, int status,
                                   std::optional<std::string> body) {
  if (!ScopeCurrent()) return;
  if (status == 401 && !retried) {
    BrowserPlatform::Get().RequestDaemonAuthorization(
        true, base::BindOnce(&AuxChatsTransport::PollAuthorized, weak_.GetWeakPtr(), account,
                             true));
    return;
  }
  const auto revision = status == 200 && body ? ParseFeedRevision(*body) : std::nullopt;
  if (revision && revision->unchanged) {
    // Nothing changed since the revision asked about; any other revision (a
    // restarted daemon counts afresh) reads the whole feed next time.
    failures_ = 0;
    if (revision->revision != chats_revision_) chats_revision_.reset();
    if (StillAccount(account) && account_id_ == account) {
      auto weak = weak_.GetWeakPtr();
      if (auto* identity = AuxAgentIdentity::FromBrowser(browser_.get())) {
        identity->Answered(*this, account);
        if (!weak || !ScopeCurrent()) return;
      }
    }
    PollFinished();
    return;
  }
  // A reply whose revision does not parse ("unchanged" with none) is failure.
  auto chats = revision ? ParseChatsResponse(*body, Untitled()) : std::nullopt;
  auto agent = chats ? ParseAgentIdentity(*body) : std::nullopt;
  if (!chats || !agent) {
    // Twice without an answer: the agent's service is down, not just slow.
    if (++failures_ >= 2) {
      if (auto* identity = AuxAgentIdentity::FromBrowser(browser_.get())) {
        identity->SetReachable(false);
      }
      // A daemon that went away may come back bound differently, and its next
      // answer should be the whole feed: read both again.
      resolved_.reset();
      chats_revision_.reset();
      // Its count is no longer known.
      DockBadge::Get().Withdraw(this);
      if (menu_bar_updated_) {
        ResetMenuBarPoll();
        auto weak = weak_.GetWeakPtr();
        menu_bar_updated_.Run(account, nullptr);
        if (!weak) return;
      }
    }
    PollFinished();
    return;
  }
  failures_ = 0;
  if (StillAccount(account) && account_id_ == account) {
    chats_revision_ = revision->revision;
    if (revision->needs_you) DockBadge::Get().Report(this, account, *revision->needs_you);
    auto weak = weak_.GetWeakPtr();
    if (auto* identity = AuxAgentIdentity::FromBrowser(browser_.get())) {
      identity->Update(*this, account, std::move(*agent));
      if (!weak || !ScopeCurrent()) return;
    }
    updated_.Run(*chats);
    if (!weak) return;
  }
  PollFinished();
}

void AuxChatsTransport::PollFinished() {
  poll_pending_ = false;
  if (ScopeCurrent() && std::exchange(refresh_again_, false)) {
    Refresh();
    return;
  }
  Schedule();
}

void AuxChatsTransport::Schedule() {
  timer_.Stop();
  if (!ScopeCurrent()) return;
  const auto delay = NextChatsPollDelay(IsEventBusConnected(), !library_updated_.is_null(),
                                        AuxWindowShown(browser_.get()), failures_);
  if (delay) timer_.Start(FROM_HERE, *delay, this, &AuxChatsTransport::Tick);
}

void AuxChatsTransport::Tick() {
  if (!ScopeCurrent()) return;
  // A live bus brings changes; only a shown Library still polls beside it.
  if (IsEventBusConnected() && (!library_updated_ || !AuxWindowShown(browser_.get()))) {
    return;
  }
  Refresh();
}

void AuxChatsTransport::PerformBulkAction(BulkAction action, ActionDone done) {
  PerformAction(std::string(),
                action == BulkAction::kMarkAllRead ? "mark-all-read"
                : action == BulkAction::kStopAll   ? "stop-all"
                                                   : "archive-all-chats",
                base::DictValue(), std::move(done));
}

void AuxChatsTransport::SettleChats(std::vector<std::string> sessions, bool settled,
                                    ActionDone done) {
  if (sessions.empty()) {
    std::move(done).Run({});
    return;
  }
  base::ListValue ids;
  for (auto& session : sessions) ids.Append(std::move(session));
  base::DictValue input;
  input.Set("sessionIds", std::move(ids));
  input.Set("settled", settled);
  PerformAction(std::string(), "settle", std::move(input), std::move(done));
}

void AuxChatsTransport::PerformAction(std::string session, std::string action,
                                      base::DictValue input, ActionDone done) {
  // Without a chat only the account-wide actions have a route.
  const bool account_action = IsAccountAction(session, action);
  if (!ScopeCurrent() || (!account_action && session.empty()) || action.empty()) {
    std::move(done).Run({});
    return;
  }
  ResolveAccount(base::BindOnce(
      [](base::WeakPtr<AuxChatsTransport> self, std::string session, std::string action,
         base::DictValue input, ActionDone done, std::optional<int> account) {
        if (!self || !self->ScopeCurrent()) return;
        if (!account) {
          std::move(done).Run({});
          return;
        }
        BrowserPlatform::Get().RequestDaemonAuthorization(
            false, base::BindOnce(&AuxChatsTransport::ActionAuthorized, self, *account,
                                  std::move(session), std::move(action), std::move(input),
                                  std::move(done)));
      },
      weak_.GetWeakPtr(), std::move(session), std::move(action), std::move(input),
      std::move(done)));
}

void AuxChatsTransport::ActionAuthorized(int account, std::string session, std::string action,
                                         base::DictValue input, ActionDone done,
                                         std::optional<std::string> token) {
  if (!ScopeCurrent()) return;
  if (!token || token->empty() || !StillAccount(account)) {
    std::move(done).Run({});
    return;
  }
  std::string path = "/session/for-chrome/" + base::EscapeAllExceptUnreserved(session) + "/" +
                     base::EscapeAllExceptUnreserved(action);
  if (IsAccountAction(session, action)) path = "/session/for-chrome/" + action;
  if (action == "resolve-popover-action") {
    // The popover's answer has a route of its own and names its chat in the body.
    path = "/session/for-chrome/resolve-popover-action";
    input.Set("sessionId", session);
  }
  auto json = base::WriteJson(input);
  if (!json) {
    std::move(done).Run({});
    return;
  }
  Load(std::move(path), account, std::move(*token), std::move(json), kActionLimit,
       base::BindOnce(
           [](base::WeakPtr<AuxChatsTransport> self, int account, ActionDone done, int status,
              std::optional<std::string> body) {
             if (!self || !self->ScopeCurrent()) return;
             // An answer for an account the window has left reports nothing.
             ActionResult result =
                 self->StillAccount(account)
                     ? ActionResult{status, body ? base::JSONReader::Read(
                                                       *body, base::JSON_PARSE_RFC)
                                                 : std::nullopt}
                     : ActionResult();
             std::move(done).Run(std::move(result));
             if (self) self->RequestFreshRefresh();
           },
           weak_.GetWeakPtr(), account, std::move(done)));
}

void AuxChatsTransport::FetchAgentAvatar(int account, AvatarDone done) {
  if (!ScopeCurrent()) {
    std::move(done).Run(std::nullopt);
    return;
  }
  BrowserPlatform::Get().RequestDaemonAuthorization(
      false, base::BindOnce(
                 [](base::WeakPtr<AuxChatsTransport> self, int account, AvatarDone done,
                    std::optional<std::string> token) {
                   if (!self || !self->ScopeCurrent() || !token || token->empty() ||
                       self->account_id_ != account) {
                     std::move(done).Run(std::nullopt);
                     return;
                   }
                   self->Load("/agent/for-chrome/avatar", account, std::move(*token),
                              std::nullopt, kAvatarLimit,
                              base::BindOnce(
                                  [](AvatarDone done, int status,
                                     std::optional<std::string> body) {
                                    std::move(done).Run(status == 200 ? std::move(body)
                                                                      : std::nullopt);
                                  },
                                  std::move(done)));
                 },
                 weak_.GetWeakPtr(), account, std::move(done)));
}

void AuxChatsTransport::SearchChats(std::string query, int limit, SearchDone done) {
  if (!ScopeCurrent() || query.empty()) {
    std::move(done).Run(std::nullopt);
    return;
  }
  ResolveAccount(base::BindOnce(
      [](base::WeakPtr<AuxChatsTransport> self, std::string query, int limit, SearchDone done,
         std::optional<int> account) {
        if (!self || !self->ScopeCurrent()) return;
        if (!account) {
          std::move(done).Run(std::nullopt);
          return;
        }
        BrowserPlatform::Get().RequestDaemonAuthorization(
            false,
            base::BindOnce(
                [](base::WeakPtr<AuxChatsTransport> self, int account, std::string query,
                   int limit, SearchDone done, std::optional<std::string> token) {
                  if (!self || !self->ScopeCurrent()) return;
                  if (!token || token->empty() || !self->StillAccount(account)) {
                    std::move(done).Run(std::nullopt);
                    return;
                  }
                  self->Load(
                      "/session/for-chrome/search-chats?q=" +
                          base::EscapeQueryParamValue(query, /*use_plus=*/true) +
                          "&limit=" + base::NumberToString(limit),
                      account, std::move(*token), std::nullopt, kSearchLimit,
                      base::BindOnce(
                          [](base::WeakPtr<AuxChatsTransport> self, int account,
                             SearchDone done, int status, std::optional<std::string> body) {
                            if (!self) return;
                            // An account that changed meanwhile has no hits here; the
                            // asker is still told, so its search does not stay pending.
                            std::move(done).Run(body && status == 200 &&
                                                        self->StillAccount(account)
                                                    ? ParseSearchResponse(*body, Untitled())
                                                    : std::nullopt);
                          },
                          self, account, std::move(done)));
                },
                self, *account, std::move(query), limit, std::move(done)));
      },
      weak_.GetWeakPtr(), std::move(query), limit, std::move(done)));
}

void AuxChatsTransport::Load(std::string path, int account, std::string authorization,
                             std::optional<std::string> input, size_t response_limit,
                             Loaded loaded) {
  const GURL url = RequestURL(ChatSpace(*browser_), std::move(path), account, std::nullopt);
  if (!url.is_valid()) {
    std::move(loaded).Run(0, std::nullopt);
    return;
  }
  auto request = std::make_unique<network::ResourceRequest>();
  request->url = url;
  request->method = input ? "POST" : "GET";
  request->credentials_mode = network::mojom::CredentialsMode::kOmit;
  request->redirect_mode = network::mojom::RedirectMode::kError;
  request->headers.SetHeader("Authorization", authorization);
  auto loader = network::SimpleURLLoader::Create(std::move(request), kTraffic, FROM_HERE);
  loader->SetTimeoutDuration(kRequestTimeout);
  loader->SetAllowHttpErrorResults(true);
  if (input) loader->AttachStringForUpload(*input, "application/json");
  const uint64_t id = ++next_request_;
  auto* raw = loader.get();
  requests_.emplace(id, std::move(loader));
  raw->DownloadToString(
      profile_->GetDefaultStoragePartition()->GetURLLoaderFactoryForBrowserProcess().get(),
      base::BindOnce(
          [](base::WeakPtr<AuxChatsTransport> self, uint64_t id, Loaded loaded,
             std::optional<std::string> body) {
            if (!self || !self->ScopeCurrent()) return;
            auto it = self->requests_.find(id);
            if (it == self->requests_.end()) return;
            const auto* info = it->second->ResponseInfo();
            const int status =
                info && info->headers ? info->headers->response_code() : 0;
            self->requests_.erase(it);
            std::move(loaded).Run(status, std::move(body));
          },
          weak_.GetWeakPtr(), id, std::move(loaded)),
      response_limit);
}

}  // namespace aux
