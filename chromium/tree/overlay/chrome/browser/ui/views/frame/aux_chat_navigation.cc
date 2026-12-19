// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"

#include <algorithm>
#include <cstdint>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/memory/ref_counted.h"
#include "base/no_destructor.h"
#include "base/strings/string_number_conversions.h"
#include "base/supports_user_data.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "chrome/browser/aux/browser_platform.h"
#include "chrome/browser/aux/daemon_supervisor.h"
#include "chrome/browser/aux/organization/space_directory.h"
#include "chrome/browser/aux/profile_identity.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/lifetime/browser_shutdown.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/navigator/browser_navigator.h"
#include "chrome/browser/ui/navigator/browser_navigator_params.h"
#include "chrome/browser/ui/simple_message_box.h"
#include "chrome/browser/ui/tabs/aux_chat_tab_association.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/tabs/tab_strip_user_gesture_details.h"
#include "chrome/browser/ui/unload_controller.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/grit/generated_resources.h"
#include "components/prefs/pref_service.h"
#include "components/prefs/scoped_user_pref_update.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_entry.h"
#include "content/public/browser/storage_partition.h"
#include "content/public/browser/web_contents.h"
#include "extensions/browser/extension_registry.h"
#include "net/http/http_response_headers.h"
#include "net/http/http_status_code.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/simple_url_loader.h"
#include "services/network/public/mojom/fetch_api.mojom-shared.h"
#include "services/network/public/mojom/url_response_head.mojom.h"
#include "ui/base/base_window.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/page_transition_types.h"
#include "ui/base/window_open_disposition.h"
#include "url/gurl.h"

namespace aux {
namespace {

constexpr char kResolvedAccountKey[] = "aux-resolved-chat-account";
constexpr char kNewChatRoute[] = "/tasks/new";
constexpr std::string_view kDaemonAuthorizationPrefix = "AuxDaemonSessionToken ";

// A failed attempt is tried again after kRetryDelay, an attempt that hangs is
// dropped after kRequestTimeout, and the route gives up after kResolveDeadline.
constexpr base::TimeDelta kRetryDelay = base::Milliseconds(600);
constexpr base::TimeDelta kRequestTimeout = base::Seconds(5);
constexpr base::TimeDelta kResolveDeadline = base::Seconds(15);
constexpr size_t kMaxReplyBytes = 64 * 1024;

constexpr net::NetworkTrafficAnnotationTag kAccountRouteAnnotation =
    net::DefineNetworkTrafficAnnotation("aux_native_account_route", R"(
        semantics {
          sender: "Aux account routes"
          description:
            "Asks the local Aux daemon on loopback which account belongs to "
            "this profile, so a new chat, the chat list or an account page "
            "opens for that account."
          trigger:
            "The person opens a new chat, the chat list or an account page "
            "before the profile's account is known."
          data:
            "The profile's id, position and path, and the account it is "
            "bound to."
          destination: LOCAL
        }
        policy {
          cookies_allowed: NO
          setting: "This request cannot be disabled in settings."
          policy_exception_justification:
            "It only reaches the local Aux daemon and carries no web data."
        })");

// One "unavailable" dialog at a time, however many routes fail together.
bool g_navigation_unavailable_dialog_open = false;

bool HasDaemonAuthorizationToken(std::string_view header) {
  return header.size() > kDaemonAuthorizationPrefix.size() &&
         header.starts_with(kDaemonAuthorizationPrefix);
}

// The account the daemon named for a profile, with the profile's identity,
// cookie binding epoch and account binding it was named under.
class ResolvedAccount final : public base::SupportsUserData::Data {
 public:
  ResolvedAccount(Profile& profile, int value)
      : id(value),
        profile_id(GetProfileId(&profile)),
        profile_epoch(GetProfileCookieBindingEpoch(&profile)),
        user(profile.GetPrefs()->GetString("aux.account_user_id")),
        bound_id(profile.GetPrefs()->GetInteger("aux.account_id")) {}

  // Whether the profile is still the one this was named for.
  bool Matches(Profile& profile) const {
    return profile_id == GetProfileId(&profile) &&
           user == profile.GetPrefs()->GetString("aux.account_user_id") &&
           bound_id == profile.GetPrefs()->GetInteger("aux.account_id");
  }

  const int id;
  const std::string profile_id;
  const std::string profile_epoch;
  const std::string user;
  const int bound_id;
};

const ResolvedAccount* ResolvedFor(Profile& profile) {
  return static_cast<const ResolvedAccount*>(
      profile.GetUserData(kResolvedAccountKey));
}

// The resolved account, only while the cookie binding it was named in holds.
std::optional<int> TryGetResolvedChatAccount(Profile& profile) {
  if (profile.IsOffTheRecord() || IsProfileCookieRestorePending(&profile)) {
    return std::nullopt;
  }
  const std::string epoch = GetProfileCookieBindingEpoch(&profile);
  if (epoch.empty()) {
    return std::nullopt;
  }
  const ResolvedAccount* resolved = ResolvedFor(profile);
  if (resolved && resolved->profile_epoch == epoch &&
      resolved->Matches(profile)) {
    return resolved->id;
  }
  return std::nullopt;
}

GURL AgentPageURL(std::string_view page) {
  return GURL(std::string("chrome-extension://") + kAgentExtensionId + "/" +
              std::string(page));
}

GURL AccountRouteURL(int account_id, std::string_view suffix) {
  return AgentPageURL("main.html#/u/" + std::to_string(account_id) +
                      std::string(suffix));
}

bool MatchesEntry(content::NavigationEntry* entry, const GURL& url) {
  return entry && (entry->GetURL() == url || entry->GetVirtualURL() == url);
}

// Whether `contents` shows, is loading or last committed exactly `url`.
bool MatchesTarget(content::WebContents* contents, const GURL& url) {
  if (!contents) {
    return false;
  }
  auto& controller = contents->GetController();
  return contents->GetVisibleURL() == url ||
         contents->GetLastCommittedURL() == url ||
         MatchesEntry(controller.GetVisibleEntry(), url) ||
         MatchesEntry(controller.GetPendingEntry(), url) ||
         MatchesEntry(controller.GetLastCommittedEntry(), url);
}

// Whose Settings `url` shows, at any of its sections: the account's number,
// or -1 for "#/settings…", which goes to the signed-in account; nullopt when
// it shows no Settings. A tab still at main.html is one before Settings
// moved to its own page.
std::optional<int> SettingsAccount(const GURL& url) {
  if (!IsAgentExtensionUrl(url) ||
      (url.path() != "/main.html" && url.path() != "/aux-settings.html")) {
    return std::nullopt;
  }
  std::string_view route = url.ref();
  route = route.substr(0, route.find('?'));
  int account = -1;
  if (route.starts_with("/u/")) {
    route.remove_prefix(3);
    const size_t end = route.find('/');
    if (end == std::string_view::npos ||
        !base::StringToInt(route.substr(0, end), &account) || account < 0) {
      return std::nullopt;
    }
    route.remove_prefix(end);
  }
  if (route != "/settings" && !route.starts_with("/settings/")) {
    return std::nullopt;
  }
  return account;
}

// Settings is reused from any Space (except the WebKit experiments page);
// chat, project and site rule pages only inside the window's active Space.
bool CanReuseRoute(BrowserWindowInterface& browser,
                   int index,
                   const GURL& url) {
  const std::string_view route = url.ref();
  if (SettingsAccount(url) &&
      !route.substr(0, route.find('?')).ends_with("/settings/experiments/webkit")) {
    return true;
  }
  auto* window = AuxOrganizationWindowController::FromBrowser(&browser);
  return window &&
         window->SitePreferenceSpace(
             *browser.GetTabStripModel()->GetTabAtIndex(index)) ==
             window->ActiveSpaceId();
}

void ActivateTab(TabStripModel& tabs, int index) {
  tabs.ActivateTabAt(index, TabStripUserGestureDetails(
                                TabStripUserGestureDetails::GestureType::kNone));
}

// Loads `url` in `contents`, the window's current tab, bringing the window
// forward.
void NavigateCurrentTab(BrowserWindowInterface& browser,
                        content::WebContents* contents,
                        const GURL& url) {
  NavigateParams params(&browser, url, ui::PAGE_TRANSITION_LINK);
  params.disposition = WindowOpenDisposition::kCurrentTab;
  params.source_contents = contents;
  params.window_action = NavigateParams::WindowAction::kShowWindow;
  Navigate(&params);
}

// Settings is one tab: the one already open comes forward at the section
// `url` asks for, moving there within its own page. Whether one was open.
bool ShowInOpenSettings(BrowserWindowInterface& browser, const GURL& url) {
  const std::optional<int> account = SettingsAccount(url);
  TabStripModel* tabs = browser.GetTabStripModel();
  if (!account || !tabs) {
    return false;
  }
  for (int i = 0; i < tabs->count(); ++i) {
    content::WebContents* const contents = tabs->GetWebContentsAt(i);
    const std::optional<int> shown =
        contents ? SettingsAccount(contents->GetVisibleURL()) : std::nullopt;
    if (!shown || (*shown != *account && *shown != -1 && *account != -1) ||
        !CanReuseRoute(browser, i, url)) {
      continue;
    }
    ActivateTab(*tabs, i);
    GURL::Replacements section;
    section.SetRefStr(url.ref());
    NavigateCurrentTab(browser, contents,
                       contents->GetVisibleURL().ReplaceComponents(section));
    return true;
  }
  return false;
}

void ShowAccountRoute(BrowserWindowInterface& browser,
                      int account_id,
                      const std::string& suffix) {
  const GURL url = AccountRouteURL(account_id, suffix);
  TabStripModel* tabs = browser.GetTabStripModel();
  if (!url.is_valid() || !tabs) {
    return;
  }
  const int active = tabs->active_index();
  // Already on the new chat page: nothing to do.
  if (suffix == kNewChatRoute && active != TabStripModel::kNoTab &&
      MatchesTarget(tabs->GetWebContentsAt(active), url) &&
      CanReuseRoute(browser, active, url)) {
    return;
  }
  if (suffix.starts_with(std::string(kNewChatRoute) + "?")) {
    // A new chat asked for with something set (a project picked, or one to
    // pick) goes to the new chat already open, the one in front first, so
    // asking twice never leaves two new chats.
    std::vector<int> order;
    if (active != TabStripModel::kNoTab) {
      order.push_back(active);
    }
    for (int i = 0; i < tabs->count(); ++i) {
      if (i != active) {
        order.push_back(i);
      }
    }
    for (const int i : order) {
      content::WebContents* const contents = tabs->GetWebContentsAt(i);
      if (!contents || !CanReuseRoute(browser, i, url) ||
          !IsNewChatURL(contents->GetVisibleURL(), account_id)) {
        continue;
      }
      if (i != active) {
        ActivateTab(*tabs, i);
      }
      NavigateCurrentTab(browser, contents, url);
      return;
    }
  }
  for (int i = 0; i < tabs->count(); ++i) {
    if (MatchesTarget(tabs->GetWebContentsAt(i), url) &&
        CanReuseRoute(browser, i, url)) {
      ActivateTab(*tabs, i);
      return;
    }
  }
  if (ShowInOpenSettings(browser, url)) {
    return;
  }
  NavigateParams params(&browser, url, ui::PAGE_TRANSITION_LINK);
  params.disposition = WindowOpenDisposition::kNewForegroundTab;
  params.source_contents = tabs->GetActiveWebContents();
  params.window_action = NavigateParams::WindowAction::kShowWindow;
  Navigate(&params);
  // The tab opened for a new chat is the chat list's placeholder.
  if (suffix.starts_with(kNewChatRoute) && params.navigated_or_inserted_contents) {
    MarkAuxNewChatPlaceholder(*params.navigated_or_inserted_contents);
  }
}

// Opens one of the agent's own pages, or brings forward a tab showing it.
void ShowAgentPage(BrowserWindowInterface& browser, std::string_view page) {
  if (!CanOpenNewChat(browser)) {
    return;
  }
  const GURL url = AgentPageURL(page);
  TabStripModel* tabs = browser.GetTabStripModel();
  if (!url.is_valid() || !tabs) {
    return;
  }
  for (int i = 0; i < tabs->count(); ++i) {
    if (MatchesTarget(tabs->GetWebContentsAt(i), url) &&
        CanReuseRoute(browser, i, url)) {
      ActivateTab(*tabs, i);
      return;
    }
  }
  if (ShowInOpenSettings(browser, url)) {
    return;
  }
  NavigateParams params(&browser, url, ui::PAGE_TRANSITION_LINK);
  params.disposition = WindowOpenDisposition::kNewForegroundTab;
  params.window_action = NavigateParams::WindowAction::kShowWindow;
  Navigate(&params);
}

std::optional<int> AccountFromReply(const std::string& body) {
  const std::optional<base::DictValue> reply =
      base::JSONReader::ReadDict(body, base::JSON_PARSE_RFC);
  const base::DictValue* result = reply ? reply->FindDict("result") : nullptr;
  const base::DictValue* data = result ? result->FindDict("data") : nullptr;
  const std::optional<int> id = data ? data->FindInt("id") : std::nullopt;
  return id && *id >= 0 ? id : std::nullopt;
}

// Asks the daemon which account a window's profile has, then opens the
// window's latest route for it. A window has one request at a time: a route
// asked for while it is out replaces the target.
class AccountRouteRequest final
    : public base::RefCounted<AccountRouteRequest> {
 public:
  static void StartOrUpdate(BrowserWindowInterface& browser,
                            std::string suffix) {
    // Asking twice during a daemon restart never runs two requests or shows
    // two dialogs.
    const uintptr_t key = reinterpret_cast<uintptr_t>(&browser);
    auto& active = ActiveRequests();
    if (auto it = active.find(key); it != active.end()) {
      if (it->second->Current() && it->second->browser_.get() == &browser) {
        it->second->suffix_ = std::move(suffix);
        return;
      }
      it->second->Finish();
    }
    auto request =
        base::WrapRefCounted(new AccountRouteRequest(browser, std::move(suffix)));
    active[key] = request.get();
    request->Start();
  }

  AccountRouteRequest(const AccountRouteRequest&) = delete;
  AccountRouteRequest& operator=(const AccountRouteRequest&) = delete;

 private:
  friend class base::RefCounted<AccountRouteRequest>;

  AccountRouteRequest(BrowserWindowInterface& browser, std::string suffix)
      : browser_key_(reinterpret_cast<uintptr_t>(&browser)),
        browser_(browser.GetWeakPtr()),
        profile_(browser.GetProfile()->GetWeakPtr()),
        profile_id_(GetProfileId(browser.GetProfile())),
        epoch_(GetProfileCookieBindingEpoch(browser.GetProfile())),
        space_id_(WindowSpace()),
        suffix_(std::move(suffix)) {}

  ~AccountRouteRequest() { Unregister(); }

  static std::map<uintptr_t, AccountRouteRequest*>& ActiveRequests() {
    static base::NoDestructor<std::map<uintptr_t, AccountRouteRequest*>>
        requests;
    return *requests;
  }

  void Unregister() {
    auto& active = ActiveRequests();
    if (auto it = active.find(browser_key_);
        it != active.end() && it->second == this) {
      active.erase(it);
    }
  }

  std::string WindowSpace() const {
    const auto* window =
        browser_ ? AuxOrganizationWindowController::FromBrowser(browser_.get())
                 : nullptr;
    return window ? window->ActiveSpaceId() : std::string();
  }

  void Start() {
    if (!Current()) {
      Finish();
      return;
    }
    // One deadline covers a daemon restarting under load, rather than
    // failing on the first refused connection.
    deadline_.Start(FROM_HERE, kResolveDeadline,
                    base::BindOnce(&AccountRouteRequest::Fail,
                                   base::WrapRefCounted(this)));
    BeginAuthorization(/*force=*/false);
  }

  // Whether an answer may still open anything: the window, its Space and
  // the profile are as they were, nothing is closing and cookies aren't
  // being restored.
  bool Current() const {
    const auto* unload =
        browser_ ? UnloadController::From(browser_.get()) : nullptr;
    return !finished_ && browser_ && profile_ && browser_->GetWindow() &&
           unload && (space_id_.empty() || WindowSpace() == space_id_) &&
           !unload->is_attempting_to_close_browser() &&
           !unload->is_delete_scheduled() &&
           !browser_shutdown::HasShutdownStarted() &&
           !browser_shutdown::IsTryingToQuit() &&
           browser_->GetProfile() == profile_.get() &&
           profile_->IsRegularProfile() && !profile_->IsOffTheRecord() &&
           !profile_id_.empty() && !epoch_.empty() &&
           GetProfileId(profile_.get()) == profile_id_ &&
           GetProfileCookieBindingEpoch(profile_.get()) == epoch_ &&
           !IsProfileCookieRestorePending(profile_.get());
  }

  // Asks the daemon for its authorization, a fresh one when `force`, and
  // listens for it becoming available.
  void BeginAuthorization(bool force) {
    if (!Current()) {
      Finish();
      return;
    }
    retry_.Stop();
    if (!authorization_available_) {
      // The deadline or a reply in flight keeps this alive while it listens.
      authorization_available_ =
          BrowserPlatform::Get().ObserveDaemonAuthorization(base::BindRepeating(
              &AccountRouteRequest::AuthorizationAvailable,
              base::Unretained(this)));
    }
    RequestAuthorization(force);
  }

  void AuthorizationAvailable() {
    if (loader_) {
      return;
    }
    retry_.Stop();
    if (authorization_pending_) {
      authorization_event_pending_ = true;
      return;
    }
    RequestAuthorization(/*force=*/false);
  }

  void RequestAuthorization(bool force) {
    if (!Current()) {
      Finish();
      return;
    }
    if (authorization_pending_) {
      return;
    }
    authorization_pending_ = true;
    BrowserPlatform::Get().RequestDaemonAuthorization(
        force, base::BindOnce(&AccountRouteRequest::OnAuthorization,
                              base::WrapRefCounted(this)));
  }

  void OnAuthorization(std::optional<std::string> authorization) {
    authorization_pending_ = false;
    if (!Current()) {
      Finish();
      return;
    }
    if (!authorization || !HasDaemonAuthorizationToken(*authorization)) {
      // Authorization may have arrived while this unavailable reply was
      // queued: ask again once for that event. Otherwise wait for the next
      // event or the deadline.
      if (std::exchange(authorization_event_pending_, false)) {
        RequestAuthorization(/*force=*/false);
      }
      return;
    }
    authorization_ = std::move(*authorization);
    Send();
  }

  void ScheduleRetry(bool force) {
    if (!Current()) {
      Finish();
      return;
    }
    if (!deadline_.IsRunning()) {
      Fail();
      return;
    }
    retry_.Start(FROM_HERE, kRetryDelay,
                 base::BindOnce(&AccountRouteRequest::BeginAuthorization,
                                base::WrapRefCounted(this), force));
  }

  void Send() {
    if (!Current()) {
      Finish();
      return;
    }
    // The daemon checks, reuses or makes the profile's binding; nothing about
    // the account is assumed here.
    base::DictValue context;
    context.Set("profileId", profile_id_);
    context.Set("profilePath", profile_->GetPath().value());
    if (const std::optional<int> index = GetProfileIndex(profile_.get())) {
      context.Set("profileIndex", *index);
    }
    PrefService* prefs = profile_->GetPrefs();
    if (prefs->FindPreference("aux.account_user_id")) {
      const std::string& user = prefs->GetString("aux.account_user_id");
      if (!user.empty()) {
        context.Set("boundUserId", user);
      }
    }
    if (prefs->FindPreference("aux.account_id")) {
      const int id = prefs->GetInteger("aux.account_id");
      if (id >= 0) {
        context.Set("boundAccountId", id);
      }
    }
    auto request = std::make_unique<network::ResourceRequest>();
    request->url = GURL("http://127.0.0.1:" + base::NumberToString(kDaemonPort) +
                        "/trpc/accounts.ensureProfileAccount");
    request->method = "POST";
    request->credentials_mode = network::mojom::CredentialsMode::kOmit;
    request->redirect_mode = network::mojom::RedirectMode::kError;
    request->headers.SetHeader("Authorization", authorization_);
    loader_ = network::SimpleURLLoader::Create(std::move(request),
                                               kAccountRouteAnnotation);
    loader_->AttachStringForUpload(base::WriteJson(context).value_or("{}"),
                                   "application/json");
    loader_->SetTimeoutDuration(kRequestTimeout);
    loader_->DownloadToString(
        profile_->GetDefaultStoragePartition()
            ->GetURLLoaderFactoryForBrowserProcess()
            .get(),
        base::BindOnce(&AccountRouteRequest::OnLoaded,
                       base::WrapRefCounted(this)),
        kMaxReplyBytes);
  }

  void OnLoaded(std::optional<std::string> body) {
    if (!Current()) {
      Finish();
      return;
    }
    const network::mojom::URLResponseHead* head = loader_->ResponseInfo();
    const int status =
        head && head->headers ? head->headers->response_code() : 0;
    loader_.reset();
    // A daemon restarting or rotating its token is tried again rather than
    // reported at once.
    if (status == net::HTTP_UNAUTHORIZED) {
      // A stale token: the first time, ask for a fresh one at once.
      if (std::exchange(reauthorized_, true)) {
        ScheduleRetry(/*force=*/true);
      } else {
        BeginAuthorization(/*force=*/true);
      }
      return;
    }
    if (status == 0 || status == net::HTTP_BAD_GATEWAY ||
        status == net::HTTP_SERVICE_UNAVAILABLE ||
        status == net::HTTP_GATEWAY_TIMEOUT) {
      ScheduleRetry(/*force=*/status == 0);
      return;
    }
    // The token changed while this was out: ask again with the new one.
    if (BrowserPlatform::Get().authorization() != authorization_) {
      ScheduleRetry(/*force=*/false);
      return;
    }
    const std::optional<int> account_id =
        status == net::HTTP_OK && body ? AccountFromReply(*body) : std::nullopt;
    if (!account_id) {
      Fail();
      return;
    }
    RememberResolvedChatAccount(*profile_, *account_id);
    Finish();
    ShowAccountRoute(*browser_, *account_id, suffix_);
  }

  // Stops all work; the request goes once the callbacks holding it let go.
  void Finish() {
    // A listener can be the caller while the deadline is the last owner.
    scoped_refptr<AccountRouteRequest> keep_alive(this);
    finished_ = true;
    Unregister();
    authorization_available_ = {};
    deadline_.Stop();
    retry_.Stop();
    loader_.reset();
  }

  void Fail() {
    const bool report = Current();
    const gfx::NativeWindow parent =
        report ? browser_->GetWindow()->GetNativeWindow() : gfx::NativeWindow();
    Finish();
    if (!report || g_navigation_unavailable_dialog_open) {
      return;
    }
    g_navigation_unavailable_dialog_open = true;
    chrome::ShowWarningMessageBoxAsync(
        parent, l10n_util::GetStringUTF16(IDS_AUX_NAVIGATION_UNAVAILABLE_TITLE),
        l10n_util::GetStringUTF16(IDS_AUX_NAVIGATION_UNAVAILABLE_BODY),
        base::BindOnce([](chrome::MessageBoxResult) {
          g_navigation_unavailable_dialog_open = false;
        }));
  }

  const uintptr_t browser_key_;
  base::WeakPtr<BrowserWindowInterface> browser_;
  base::WeakPtr<Profile> profile_;
  const std::string profile_id_;
  const std::string epoch_;
  const std::string space_id_;
  std::string suffix_;
  std::string authorization_;
  bool authorization_pending_ = false;
  bool authorization_event_pending_ = false;
  bool reauthorized_ = false;
  bool finished_ = false;
  base::CallbackListSubscription authorization_available_;
  base::OneShotTimer deadline_;
  base::OneShotTimer retry_;
  std::unique_ptr<network::SimpleURLLoader> loader_;
};

// The Space of the profile's most recently active main window, if any.
std::string LastMainSpace(Profile* profile) {
  std::string space_id;
  ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
      [&](BrowserWindowInterface* each) {
        const auto* main = AuxOrganizationWindowController::FromBrowser(each);
        if (each->GetProfile() != profile || !main ||
            main->ActiveSpaceId().empty()) {
          return true;
        }
        space_id = main->ActiveSpaceId();
        return false;
      });
  return space_id;
}

// The scope of `space_id`, one of `profile`'s Spaces; an empty `space_id` is
// the profile's first Space. Empty when the Space isn't the profile's.
base::DictValue SpaceScope(Profile& profile, std::string space_id) {
  const auto directory = organization::ReadSpaceDirectory();
  const auto group =
      organization::GroupOf(profile.GetOriginalProfile()->GetPath());
  const auto first =
      std::ranges::find(directory, group, &organization::DirectorySpace::group);
  if (first == directory.end()) {
    return {};
  }
  if (space_id.empty()) {
    space_id = first->id;
  }
  if (!std::ranges::any_of(directory, [&](const auto& entry) {
        return entry.group == group && entry.id == space_id;
      })) {
    return {};
  }
  PrefService* state =
      g_browser_process ? g_browser_process->local_state() : nullptr;
  const std::string profile_id = GetProfileId(&profile);
  if (!state || profile_id.empty()) {
    return {};
  }
  // Drafts and notes from before each Space had its own are kept with the
  // profile's first Space and the home Space, pinned once: reordering or
  // deleting a Space never hands its data to another.
  const std::string profile_key = "profile:" + profile_id;
  const auto& legacy = state->GetDict(kLegacyChatSpacesPref);
  if (!legacy.FindString("home") || !legacy.FindString(profile_key)) {
    const auto home = std::ranges::find(directory, organization::kDefaultGroup,
                                        &organization::DirectorySpace::group);
    ScopedDictPrefUpdate update(state, kLegacyChatSpacesPref);
    if (!update->FindString("home")) {
      update->Set("home",
                  home == directory.end() ? directory.front().id : home->id);
    }
    if (!update->FindString(profile_key)) {
      update->Set(profile_key, first->id);
    }
  }
  const auto& owners = state->GetDict(kLegacyChatSpacesPref);
  base::DictValue scope;
  scope.Set("profileId", profile_id);
  scope.Set("spaceId", std::move(space_id));
  scope.Set("firstSpaceId", *owners.FindString(profile_key));
  scope.Set("homeSpaceId", *owners.FindString("home"));
  return scope;
}

}  // namespace

base::DictValue ChatSpace(BrowserWindowInterface& browser,
                          content::WebContents* tab_contents) {
  const auto* window = AuxOrganizationWindowController::FromBrowser(&browser);
  Profile* profile = browser.GetProfile();
  if (!window || !profile) {
    return {};
  }
  std::string space_id = window->ActiveSpaceId();
  if (tab_contents) {
    TabStripModel* tabs = browser.GetTabStripModel();
    const int index = tabs->GetIndexOfWebContents(tab_contents);
    if (index == TabStripModel::kNoTab) {
      return {};
    }
    space_id = window->SitePreferenceSpace(*tabs->GetTabAtIndex(index));
  }
  if (space_id.empty()) {
    return {};
  }
  return SpaceScope(*profile, std::move(space_id));
}

base::DictValue ProfileChatSpace(Profile& profile) {
  if (profile.IsOffTheRecord()) {
    return {};
  }
  return SpaceScope(profile, LastMainSpace(&profile));
}

void RememberResolvedChatAccount(Profile& profile, int account_id) {
  if (profile.IsOffTheRecord() || account_id < 0) {
    return;
  }
  profile.SetUserData(kResolvedAccountKey,
                      std::make_unique<ResolvedAccount>(profile, account_id));
}

int ChatAccountForProfile(Profile& profile) {
  if (const ResolvedAccount* resolved = ResolvedFor(profile);
      resolved && resolved->Matches(profile)) {
    return resolved->id;
  }
  if (profile.IsOffTheRecord()) {
    return 0;
  }
  if (PrefService* prefs = profile.GetPrefs();
      prefs && prefs->FindPreference("aux.account_id")) {
    if (const int id = prefs->GetInteger("aux.account_id"); id >= 0) {
      return id;
    }
  }
  return GetProfileIndex(&profile).value_or(0);
}

bool IsNewChatURL(const GURL& url, int account_id) {
  if (!IsAuxChatPage(url)) {
    return false;
  }
  std::string_view route = url.ref();
  route = route.substr(0, route.find('?'));
  const std::string new_chat =
      "/u/" + std::to_string(account_id) + kNewChatRoute;
  return route == new_chat || route == new_chat + "/";
}

bool IsNewChatDocument(content::WebContents& contents, Profile& profile) {
  const int account_id = ChatAccountForProfile(profile);
  const GURL url = AccountRouteURL(account_id, kNewChatRoute);
  return IsNewChatURL(contents.GetVisibleURL(), account_id) ||
         (url.is_valid() && MatchesTarget(&contents, url));
}

bool CanOpenNewChat(BrowserWindowInterface& browser) {
  const auto* registry = extensions::ExtensionRegistry::Get(browser.GetProfile());
  return browser.GetType() == BrowserWindowInterface::TYPE_NORMAL && registry &&
         registry->GetExtensionById(kAgentExtensionId,
                                    extensions::ExtensionRegistry::EVERYTHING);
}

void OpenAccountRoute(BrowserWindowInterface& browser, std::string suffix) {
  if (!CanOpenNewChat(browser)) {
    return;
  }
  if (const auto cached = TryGetResolvedChatAccount(*browser.GetProfile())) {
    ShowAccountRoute(browser, *cached, suffix);
    return;
  }
  AccountRouteRequest::StartOrUpdate(browser, std::move(suffix));
}

void OpenAgentRoute(BrowserWindowInterface& browser, const std::string& route) {
  ShowAgentPage(browser, "main.html#" + route);
}

void OpenFeedbackForm(BrowserWindowInterface& browser) {
  ShowAgentPage(browser, "aux-feedback.html");
}

void OpenNewChat(BrowserWindowInterface& browser) {
  OpenAccountRoute(browser, kNewChatRoute);
}

void OpenContinueInAux(BrowserWindowInterface& browser) {
  OpenAccountRoute(browser, "/tasks/?continue=1");
}

void OpenDroppedSessions(BrowserWindowInterface& browser,
                         const std::string& token) {
  OpenAccountRoute(browser, "/tasks/?drop=" + token);
}

void ShowAllChats(BrowserWindowInterface& browser) {
  OpenAccountRoute(browser, "/tasks?view=list&filter=all&order=desc");
}

}  // namespace aux
