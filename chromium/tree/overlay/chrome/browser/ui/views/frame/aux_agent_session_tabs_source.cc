// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_agent_session_tabs_source.h"
#include <algorithm>
#include <map>
#include <utility>
#include "base/check.h"
#include "base/functional/bind.h"
#include "base/json/json_writer.h"
#include "base/task/single_thread_task_runner.h"
#include "base/strings/string_number_conversions.h"
#include "chrome/browser/aux/aux_native_feed_event_router.h"
#include "chrome/browser/aux/browser_platform.h"
#include "chrome/browser/aux/profile_identity.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser.h"
#include "chrome/browser/ui/browser_init_state.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/tab_group_features.h"
#include "chrome/browser/ui/tabs/tab_group_model.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_bookmark_tab_exclusion.h"
#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"
#include "chrome/browser/ui/views/frame/aux_chats_transport.h"
#include "chrome/browser/ui/views/frame/aux_window_seen.h"
#include "components/tabs/public/tab_group.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/storage_partition.h"
#include "net/base/url_util.h"
#include "net/http/http_response_headers.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/simple_url_loader.h"
#include "services/network/public/mojom/url_response_head.mojom.h"

namespace aux {
namespace {
// Short debounce for tab-strip inserts/replaces so burst tab restores resolve
// in a single lineage request.
constexpr auto kTabChangeDebounce = base::Milliseconds(75);
constexpr auto kTraffic = net::DefineNetworkTrafficAnnotation(
    "aux_native_session_tabs", R"(
  semantics {
    sender: "Aux native session tabs"
    description: "Resolves the window's agent-group tabs to the chats they belong to and those chats' parents."
    trigger: "The genuine session-tabs owner polls its real tab model."
    data: "Local installation authorization, account and actual DevTools target IDs."
    destination: LOCAL
  }
  policy {
    cookies_allowed: NO
    setting: "Follows the actual profile and account of its owning browser window."
    policy_exception_justification: "Supplied authenticated loopback daemon only."
  })");
constexpr auto kRequestTimeout = base::Seconds(5);
constexpr size_t kResponseLimit = 0x400000;
GURL LineageUrl(const base::DictValue& input) {
  const auto json = base::WriteJson(input);
  if (!json) return GURL();
  return net::AppendQueryParameter(
      GURL("http://127.0.0.1:" + base::NumberToString(kDaemonPort) + "/trpc/sessions.tabs.lineage"),
      "input", *json);
}
std::string TargetId(const tabs::TabInterface& tab) {
  auto* contents = tab.GetContents();
  return contents ? content::DevToolsAgentHost::GetOrCreateFor(contents)->GetId()
                  : std::string();
}
}  // namespace
AgentSessionTabsSource::AgentSessionTabsSource(
    BrowserWindowInterface& browser, TabStripModel& tabs,
    base::RepeatingClosure changed)
    : browser_(browser.GetWeakPtr()), tabs_(&tabs), changed_(std::move(changed)) {
  CHECK(changed_);
  CHECK(browser.GetTabStripModel() == &tabs);
  tabs_->AddObserver(this);
}
AgentSessionTabsSource::~AgentSessionTabsSource() {
  Retire();
  if (tabs_) tabs_->RemoveObserver(this);
}
void AgentSessionTabsSource::Start() {
  if (running_ || !browser_ || !tabs_) return;
  running_ = true;
  window_was_shown_ = AuxWindowShown(browser_.get());
  window_seen_ = std::make_unique<AuxWindowSeen>(
      *browser_, base::BindRepeating(
                     &AgentSessionTabsSource::OnWindowVisibilityChanged,
                     base::Unretained(this)));
  daemon_state_sub_ = BrowserPlatform::Get().ObserveDaemonState(
      base::BindRepeating(&AgentSessionTabsSource::OnDaemonStateChanged,
                          weak_.GetWeakPtr()));
  EnsureEventBusSubscription();
  timer_.Start(FROM_HERE, base::Milliseconds(250), this,
               &AgentSessionTabsSource::Poll);
}
void AgentSessionTabsSource::Retire() {
  running_ = false;
  polling_ = false;
  poll_again_ = false;
  dirty_while_hidden_ = false;
  fallback_failures_ = 0;
  timer_.Stop();
  debounce_timer_.Stop();
  event_bus_sub_ = {};
  binding_changed_ = {};
  daemon_state_sub_ = {};
  window_seen_.reset();
  subscribed_account_.reset();
  subscribed_profile_.reset();
  weak_.InvalidateWeakPtrs();
  loader_.reset();
  authorization_.clear();
}
bool AgentSessionTabsSource::IsEventBusConnected() const {
  return running_ && subscribed_profile_ && subscribed_account_.has_value() &&
         AuxDaemonEventBus::For(*subscribed_profile_)
             .IsConnected(*subscribed_account_);
}
void AgentSessionTabsSource::EnsureEventBusSubscription() {
  if (!running_ || !browser_) return;
  auto* profile = browser_->GetProfile();
  if (!profile || profile->IsOffTheRecord()) {
    event_bus_sub_ = {};
    binding_changed_ = {};
    subscribed_account_.reset();
    subscribed_profile_.reset();
    return;
  }
  const int account = ChatAccountForProfile(*profile);
  if (subscribed_profile_.get() == profile &&
      subscribed_account_.has_value() && *subscribed_account_ == account) {
    return;
  }
  subscribed_profile_ = profile->GetWeakPtr();
  binding_changed_ = ObserveProfileCookieBindingChanged(
      profile, base::BindRepeating(
                   &AgentSessionTabsSource::OnProfileBindingChanged,
                   weak_.GetWeakPtr()));
  if (account < 0) {
    event_bus_sub_ = {};
    subscribed_account_.reset();
    return;
  }
  subscribed_account_ = account;
  event_bus_sub_ = AuxDaemonEventBus::For(*profile).Subscribe(
      account, base::BindRepeating(&AgentSessionTabsSource::OnEventBusUpdate,
                                   weak_.GetWeakPtr()));
}
void AgentSessionTabsSource::OnEventBusUpdate(AuxDaemonEventBus::Update update) {
  if (!running_) return;
  switch (update.kind) {
    case AuxDaemonEventBus::Update::Kind::kConnected:
      fallback_failures_ = 0;
      timer_.Stop();
      if (!AuxWindowShown(browser_.get())) {
        dirty_while_hidden_ = true;
        return;
      }
      RequestDebouncedPoll();
      break;
    case AuxDaemonEventBus::Update::Kind::kDisconnected:
      if (!polling_) ScheduleFallback();
      break;
    case AuxDaemonEventBus::Update::Kind::kEvents:
      if ((update.channels & kFeedChannelSessionTabs) == 0) return;
      if (!AuxWindowShown(browser_.get())) {
        dirty_while_hidden_ = true;
        return;
      }
      RequestDebouncedPoll();
      break;
  }
}
void AgentSessionTabsSource::OnWindowVisibilityChanged() {
  if (!running_) return;
  const bool shown = AuxWindowShown(browser_.get());
  const bool became_shown = shown && !window_was_shown_;
  window_was_shown_ = shown;
  if (became_shown && (std::exchange(dirty_while_hidden_, false) ||
                       last_poll_.is_null())) {
    RequestDebouncedPoll();
    return;
  }
  if (!polling_) ScheduleFallback();
}
void AgentSessionTabsSource::OnProfileBindingChanged() {
  if (!running_) return;
  EnsureEventBusSubscription();
  if (!AuxWindowShown(browser_.get())) {
    dirty_while_hidden_ = true;
    return;
  }
  RequestDebouncedPoll();
}
void AgentSessionTabsSource::OnDaemonStateChanged() {
  if (!running_) return;
  if (BrowserPlatform::Get().daemon_state() == DaemonSupervisor::State::kReady &&
      !IsEventBusConnected()) {
    fallback_failures_ = 0;
    if (!AuxWindowShown(browser_.get())) {
      dirty_while_hidden_ = true;
      return;
    }
    RequestDebouncedPoll();
  }
}
void AgentSessionTabsSource::RequestDebouncedPoll() {
  if (!running_) return;
  if (polling_) {
    poll_again_ = true;
    return;
  }
  debounce_timer_.Start(FROM_HERE, kTabChangeDebounce, this,
                        &AgentSessionTabsSource::Poll);
}
void AgentSessionTabsSource::ScheduleFallback() {
  timer_.Stop();
  if (!running_ || !tabs_) return;
  const auto delay = NextSessionTabsPollDelay(
      IsEventBusConnected(), AuxWindowShown(browser_.get()),
      fallback_failures_);
  if (delay) {
    timer_.Start(FROM_HERE, *delay, this, &AgentSessionTabsSource::Poll);
  }
}
bool AgentSessionTabsSource::ScopeCurrent() const {
  return running_ && browser_ && tabs_ && profile_ &&
      browser_->GetTabStripModel() == tabs_ && browser_->GetProfile() == profile_.get() &&
      profile_->GetOriginalProfile()->GetPath() == original_profile_path_ &&
      ChatAccountForProfile(*profile_) == account_;
}
bool AgentSessionTabsSource::PollAllowed() const {
  if (!running_ || !browser_ || !tabs_) return false;
  // This owner is constructed by the actual desktop Chromium BrowserView.
  const auto* browser = static_cast<const Browser*>(browser_.get());
  const auto* state = BrowserInitState::From(browser_.get());
  return state && !state->is_aux_profile_switch_cache() &&
      !browser->IsAuxProfileSwitchInProgress() &&
      !browser->IsAuxProfileSwitchEmptySuppressed();
}
bool AgentSessionTabsSource::RepresentsTab(const tabs::TabInterface& tab) const {
  return ControllerFor(tab).has_value();
}
bool AgentSessionTabsSource::HasAnyAgentGroupTab() const {
  if (!running_ || !browser_ || !tabs_ ||
      browser_->GetTabStripModel() != tabs_) {
    return false;
  }
  for (int i = 0; i < tabs_->count(); ++i) {
    if (IsAgentGroupTab(tabs_->GetTabAtIndex(i), tabs_)) {
      return true;
    }
  }
  return false;
}
std::optional<std::string> AgentSessionTabsSource::ControllerFor(
    const tabs::TabInterface& tab) const {
  if (!running_ || !browser_ || !tabs_ ||
      browser_->GetTabStripModel() != tabs_ || !HasCurrentOrRetainedGroup(tab) ||
      !IsBookmarkTabExcluded(const_cast<tabs::TabInterface*>(&tab), tabs_) ||
      tabs_->GetIndexOfTab(&tab) == TabStripModel::kNoTab)
    return std::nullopt;
  if (ScopeCurrent() && !graph_.empty()) {
    if (auto controller = graph_.ControllerForTarget(TargetId(tab))) {
      return controller;
    }
  }
  // When a real native agent group exists before the daemon's lineage poll
  // answers (or graph_ has no row yet), fall back to stripping trailing
  // " tabs" / " Tabs" from the agent group's title.
  if (const auto group_id = tab.GetGroup()) {
    const auto* groups = tabs_->group_model();
    const auto* group = groups ? groups->GetTabGroup(*group_id) : nullptr;
    const auto* features = group ? group->GetTabGroupFeatures() : nullptr;
    if (features && features->is_agent_group()) {
      return AgentSessionTabsModel::ControllerFromGroupTitle(
          group->visual_data() ? std::u16string_view(group->visual_data()->title())
                               : std::u16string_view());
    }
  }
  return std::nullopt;
}
void AgentSessionTabsSource::Poll() {
  if (!running_ || polling_) return;
  timer_.Stop();
  debounce_timer_.Stop();
  if (!AuxWindowShown(browser_.get())) {
    dirty_while_hidden_ = true;
    ScheduleFallback();
    return;
  }
  dirty_while_hidden_ = false;
  last_poll_ = base::TimeTicks::Now();
  polling_ = true;
  if (!PollAllowed()) { Finished(/*succeeded=*/false); return; }
  auto* profile = browser_->GetProfile();
  const auto path = profile->GetOriginalProfile()->GetPath();
  const int account = ChatAccountForProfile(*profile);
  if (profile_.get() != profile || path != original_profile_path_ || account != account_) {
    profile_ = profile->GetWeakPtr();
    original_profile_path_ = path;
    account_ = account;
    graph_.Clear();
    auto alive = weak_.GetWeakPtr();
    Reconcile();
    if (!alive) return;
  }
  EnsureEventBusSubscription();
  targets_.clear();
  for (int i = 0; i < tabs_->count(); ++i) {
    auto* tab = tabs_->GetTabAtIndex(i);
    if (!IsBookmarkTabExcluded(tab, tabs_)) continue;
    auto id = TargetId(*tab);
    if (!id.empty()) targets_.push_back(std::move(id));
  }
  if (targets_.empty()) {
    graph_.Clear();
    auto alive = weak_.GetWeakPtr();
    Reconcile();
    if (alive) Finished(/*succeeded=*/true);
    return;
  }
  BrowserPlatform::Get().RequestDaemonAuthorization(
      std::exchange(force_authorization_, false),
      base::BindOnce(&AgentSessionTabsSource::Authorized, weak_.GetWeakPtr()));
}
void AgentSessionTabsSource::Authorized(std::optional<std::string> authorization) {
  if (!ScopeCurrent() || !PollAllowed() || !authorization || authorization->empty()) {
    Finished(/*succeeded=*/false); return;
  }
  authorization_ = std::move(*authorization);
  pending_ = {};
  cursor_ = 0;
  ResolveNext();
}
void AgentSessionTabsSource::ResolveNext() {
  if (!ScopeCurrent() || !PollAllowed()) { Finished(/*succeeded=*/false); return; }
  if (cursor_ == targets_.size()) {
    graph_.Replace(std::move(pending_.sessions), std::move(pending_.targets));
    auto alive = weak_.GetWeakPtr();
    Reconcile();
    if (alive) Finished(/*succeeded=*/true);
    return;
  }
  const size_t count = std::min(AgentSessionTabsModel::kLineageTargets, targets_.size() - cursor_);
  const auto url = LineageUrl(AgentSessionTabsModel::LineageInput(
      account_, std::span<const std::string>(targets_).subspan(cursor_, count)));
  if (!url.is_valid()) { Finished(/*succeeded=*/false); return; }
  cursor_ += count;
  auto request = std::make_unique<network::ResourceRequest>();
  request->url = url;
  request->credentials_mode = network::mojom::CredentialsMode::kOmit;
  request->redirect_mode = network::mojom::RedirectMode::kError;
  request->headers.SetHeader("Authorization", authorization_);
  loader_ = network::SimpleURLLoader::Create(std::move(request), kTraffic);
  loader_->SetTimeoutDuration(kRequestTimeout);
  loader_->SetAllowHttpErrorResults(true);
  loader_->DownloadToString(profile_->GetDefaultStoragePartition()
      ->GetURLLoaderFactoryForBrowserProcess().get(),
      base::BindOnce(&AgentSessionTabsSource::Resolved, weak_.GetWeakPtr()), kResponseLimit);
}
void AgentSessionTabsSource::Resolved(std::optional<std::string> body) {
  const auto* response = loader_->ResponseInfo();
  const int status = response && response->headers ? response->headers->response_code() : 0;
  loader_.reset();
  if (!ScopeCurrent() || !PollAllowed()) { Finished(/*succeeded=*/false); return; }
  if (status == 401) force_authorization_ = true;
  auto lineage = status == 200 && body
      ? AgentSessionTabsModel::ParseLineage(*body) : std::nullopt;
  if (!lineage) { Finished(/*succeeded=*/false); return; }
  pending_.sessions.merge(lineage->sessions);
  pending_.targets.merge(lineage->targets);
  ResolveNext();
}
void AgentSessionTabsSource::Finished(bool succeeded) {
  authorization_.clear();
  pending_ = {};
  targets_.clear();
  polling_ = false;
  if (succeeded) {
    fallback_failures_ = 0;
  } else {
    ++fallback_failures_;
  }
  if (!running_ || !tabs_) return;
  if (std::exchange(poll_again_, false)) {
    if (AuxWindowShown(browser_.get())) {
      RequestDebouncedPoll();
    } else {
      dirty_while_hidden_ = true;
      ScheduleFallback();
    }
    return;
  }
  ScheduleFallback();
}
void AgentSessionTabsSource::ScheduleReconcile(bool force) {
  if (graph_.empty() && order_.empty() && !HasAnyAgentGroupTab()) {
    return;
  }
  reconcile_force_ |= force;
  if (reconcile_queued_) {
    return;
  }
  if (!base::SingleThreadTaskRunner::HasCurrentDefault()) {
    Reconcile(std::exchange(reconcile_force_, false));
    return;
  }
  reconcile_queued_ = true;
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(
                     [](base::WeakPtr<AgentSessionTabsSource> self) {
                       if (!self) return;
                       self->reconcile_queued_ = false;
                       self->Reconcile(
                           std::exchange(self->reconcile_force_, false));
                     },
                     weak_.GetWeakPtr()));
}
void AgentSessionTabsSource::Reconcile(bool force) {
  reconcile_queued_ = false;
  reconcile_force_ = false;
  const bool has_agent_group = HasAnyAgentGroupTab();
  if (graph_.empty() && order_.empty() && !has_agent_group) {
    return;
  }
  std::vector<tabs::TabHandle> current;
  std::map<tabs::TabHandle, std::string> remaining;
  if ((ScopeCurrent() && !graph_.empty()) || has_agent_group) {
    for (int i = 0; i < tabs_->count(); ++i) {
      const auto* tab = tabs_->GetTabAtIndex(i);
      if (auto controller = ControllerFor(*tab)) {
        current.push_back(tab->GetHandle());
        remaining.emplace(tab->GetHandle(), std::move(*controller));
      }
    }
  }
  // Tabs already listed keep their place; new ones follow in strip order.
  std::vector<Entry> order;
  const auto take = [&](tabs::TabHandle handle) {
    if (auto found = remaining.extract(handle))
      order.push_back({handle, std::move(found.mapped())});
  };
  for (const auto& entry : order_) take(entry.handle);
  for (auto handle : current) take(handle);
  // Polls and loading ticks mostly find the same tabs, and structural tab
  // changes with no agent tabs before or after change nothing either.
  if ((!force && order == order_) || (order.empty() && order_.empty())) return;
  order_ = std::move(order);
  changed_.Run();
}
void AgentSessionTabsSource::OnTabStripModelChanged(
    TabStripModel*, const TabStripModelChange& change, const TabStripSelectionChange&) {
  // Selection changes no tab and no target: the projection is the strip's
  // order and each tab's controller, so a pure selection change can never
  // alter it.
  if (change.type() == TabStripModelChange::kSelectionOnly) return;
  auto alive = weak_.GetWeakPtr();
  if (!graph_.empty() || !order_.empty() || HasAnyAgentGroupTab()) {
    if (tabs_ && tabs_->count() > 16) {
      ScheduleReconcile(/*force=*/true);
    } else {
      Reconcile(/*force=*/true);
    }
  }
  if (!alive || !running_) return;
  if (change.type() == TabStripModelChange::kInserted ||
      change.type() == TabStripModelChange::kReplaced) {
    if (AuxWindowShown(browser_.get())) {
      RequestDebouncedPoll();
    } else {
      dirty_while_hidden_ = true;
    }
  }
}
void AgentSessionTabsSource::OnTabChangedAt(tabs::TabInterface*, TabChangeType type) {
  if (type != TabChangeType::kLoadingOnly) Reconcile();
}
void AgentSessionTabsSource::TabGroupedStateChanged(
    TabStripModel*, std::optional<tab_groups::TabGroupId>,
    std::optional<tab_groups::TabGroupId>, tabs::TabInterface*, int) {
  Reconcile(/*force=*/true);
}
void AgentSessionTabsSource::OnTabGroupChanged(const TabGroupChange&) {
  Reconcile(/*force=*/true);
}
void AgentSessionTabsSource::OnTabStripModelDestroyed(TabStripModel*) {
  tabs_ = nullptr;
  Retire();
}
}  // namespace aux
