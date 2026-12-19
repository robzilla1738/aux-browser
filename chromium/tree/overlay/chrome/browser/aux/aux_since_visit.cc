// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/aux/aux_since_visit.h"

#include <algorithm>
#include <memory>
#include <string_view>
#include <utility>

#include "base/functional/bind.h"
#include "base/memory/raw_ptr.h"
#include "base/scoped_observation.h"
#include "base/strings/stringprintf.h"
#include "base/supports_user_data.h"
#include "base/time/time.h"
#include "base/values.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "chrome/browser/aux/aux_experiments.h"
#include "chrome/browser/history/history_service_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_observer.h"
#include "components/history/core/browser/history_service.h"
#include "components/history/core/browser/history_service_observer.h"
#include "components/history/core/browser/history_types.h"
#include "components/keyed_service/core/keyed_service.h"
#include "components/keyed_service/core/service_access_type.h"
#include "components/prefs/pref_service.h"
#include "components/prefs/scoped_user_pref_update.h"
#include "components/sessions/content/session_tab_helper.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "extensions/browser/event_router.h"
#include "extensions/browser/extension_event_histogram_value.h"
#include "url/gurl.h"

namespace aux::since_visit {
namespace {

// Distinct strings: zero-valued const keys share one address under -fmerge-all-constants.
const char kStateKey[] = "aux.since_visit.state";
const char kHistoryWatchKey[] = "aux.since_visit.history_watch";

Profile* ProfileOf(content::WebContents& contents) {
  return Profile::FromBrowserContext(contents.GetBrowserContext());
}

// The pill's state for one tab, cleared when the tab goes to another page (a #fragment is the
// same page).
class TabState final : public base::SupportsUserData::Data, public content::WebContentsObserver {
 public:
  explicit TabState(content::WebContents& contents) : content::WebContentsObserver(&contents) {}

  static TabState& For(content::WebContents& contents) {
    if (!contents.GetUserData(kStateKey))
      contents.SetUserData(kStateKey, std::make_unique<TabState>(contents));
    return *static_cast<TabState*>(contents.GetUserData(kStateKey));
  }

  const State& state() const { return state_; }
  void Set(const State& state) {
    if (state.changes == state_.changes && state.active == state_.active &&
        state.current == state_.current)
      return;
    state_ = state;
    callbacks_.Notify();
  }
  base::CallbackListSubscription Add(base::RepeatingClosure callback) {
    return callbacks_.Add(std::move(callback));
  }

 private:
  void DidFinishNavigation(content::NavigationHandle* handle) override {
    if (!handle->IsInPrimaryMainFrame() || !handle->HasCommitted()) return;
    if (handle->IsSameDocument() &&
        handle->GetURL().GetWithoutRef() == handle->GetPreviousPrimaryMainFrameURL().GetWithoutRef())
      return;
    Set(State());
  }

  State state_;
  base::RepeatingClosureList callbacks_;
};

// The agent extension alone hears it; it holds the readings and draws on the page.
void Dispatch(Profile* profile, base::DictValue request) {
  auto* router = profile ? extensions::EventRouter::Get(profile) : nullptr;
  if (!router) return;
  base::ListValue args;
  args.Append(std::move(request));
  router->DispatchEventToExtension(
      kAgentExtensionId,
      std::make_unique<extensions::Event>(
          extensions::events::AUXBROWSERPREFERENCES_ONSINCEVISITREQUESTED,
          "auxBrowserPreferences.onSinceVisitRequested",
          base::MakeRefCounted<extensions::EventArgs>(std::move(args)), profile));
}

// Sends each user deletion of history over a time range to the extension, which forgets the
// readings taken in it (of only the deleted pages when the deletion names them).
// Stored on the profile once HistoryService is lazily created, avoiding eager HistoryService
// instantiation during profile startup.
class HistoryWatch final : public base::SupportsUserData::Data,
                           public history::HistoryServiceObserver,
                           public ProfileObserver {
 public:
  explicit HistoryWatch(Profile* profile) : profile_(profile) {
    if (profile_) profile_observation_.Observe(profile_);
  }
  ~HistoryWatch() override = default;

  static void Attach(Profile* profile, history::HistoryService* history) {
    if (!profile || !profile->IsRegularProfile() || !history) return;
    auto* watch = static_cast<HistoryWatch*>(profile->GetUserData(kHistoryWatchKey));
    if (!watch) {
      auto owned = std::make_unique<HistoryWatch>(profile);
      watch = owned.get();
      profile->SetUserData(kHistoryWatchKey, std::move(owned));
    }
    watch->Observe(history);
  }

  void Observe(history::HistoryService* history) {
    observation_.Reset();
    if (history) observation_.Observe(history);
  }

 private:
  void OnHistoryDeletions(history::HistoryService*, const history::DeletionInfo& info) override {
    // Old history expiring is not the user deleting it, and a deletion by page alone reaches the
    // extension as history.onVisitRemoved.
    if (!profile_ || info.is_from_expiration() || !info.time_range().IsValid()) return;
    auto request = base::DictValue().Set("kind", "history-deleted");
    // A side left out is open: from the first visit, or up to now.
    const base::Time begin = info.time_range().begin();
    const base::Time end = info.time_range().end();
    if (!begin.is_null() && !begin.is_min())
      request.Set("begin", begin.InMillisecondsFSinceUnixEpochIgnoringNull());
    if (!end.is_null() && !end.is_max())
      request.Set("end", end.InMillisecondsFSinceUnixEpochIgnoringNull());
    if (const auto& urls = info.restrict_urls(); urls && !urls->empty()) {
      base::ListValue list;
      for (const GURL& url : *urls) list.Append(url.spec());
      request.Set("urls", std::move(list));
    }
    Dispatch(profile_, std::move(request));
  }

  void HistoryServiceBeingDeleted(history::HistoryService*) override { observation_.Reset(); }

  void OnProfileWillBeDestroyed(Profile*) override {
    observation_.Reset();
    profile_observation_.Reset();
    profile_ = nullptr;
  }

  raw_ptr<Profile> profile_;
  base::ScopedObservation<history::HistoryService, history::HistoryServiceObserver> observation_{
      this};
  base::ScopedObservation<Profile, ProfileObserver> profile_observation_{this};
};

}  // namespace

bool IsSiteOn(Profile* profile, const GURL& url) {
  if (!profile || !url.SchemeIsHTTPOrHTTPS()) return false;
  return profile->GetPrefs()->GetDict(kSitesPref).FindBool(url.host()).value_or(false);
}

void SetSiteOn(Profile* profile, const GURL& url, bool on) {
  if (!profile || profile->IsOffTheRecord() || !url.SchemeIsHTTPOrHTTPS() ||
      IsSiteOn(profile, url) == on)
    return;
  {
    ScopedDictPrefUpdate sites(profile->GetPrefs(), kSitesPref);
    if (on)
      sites->Set(url.host(), true);
    else
      sites->Remove(url.host());
  }
  if (on) {
    if (auto* history = HistoryServiceFactory::GetForProfileWithoutCreating(profile))
      HistoryWatch::Attach(profile, history);
  }
  Dispatch(profile, base::DictValue().Set("kind", on ? "site-on" : "site-off").Set("host", url.host()));
}

std::vector<std::string> SitesOn(Profile* profile) {
  std::vector<std::string> hosts;
  if (!profile || profile->IsOffTheRecord()) return hosts;
  for (const auto [host, on] : profile->GetPrefs()->GetDict(kSitesPref))
    if (on.GetIfBool().value_or(false)) hosts.push_back(host);
  return hosts;
}

bool IsTracked(content::WebContents* contents) {
  if (!contents || aux::ghost::IsGhost(contents)) return false;
  auto* profile = ProfileOf(*contents);
  return profile && !profile->IsOffTheRecord() &&
         IsSiteOn(profile, contents->GetLastCommittedURL());
}

State GetState(content::WebContents* contents) {
  if (!contents) return State();
  const auto* data = static_cast<TabState*>(contents->GetUserData(kStateKey));
  return data ? data->state() : State();
}

void SetState(content::WebContents* contents, const State& state, const GURL& url) {
  if (!contents || url.GetWithoutRef() != contents->GetLastCommittedURL().GetWithoutRef()) return;
  // A tab that stopped being tracked keeps no pill, whatever a late reading says.
  if (state.changes > 0 && !IsTracked(contents)) return;
  State bounded = state;
  bounded.changes = std::max(0, state.changes);
  bounded.current = bounded.changes > 0 ? std::clamp(state.current, 0, bounded.changes - 1) : 0;
  bounded.active = bounded.changes > 0 && state.active;
  TabState::For(*contents).Set(bounded);
}

base::CallbackListSubscription AddStateCallback(content::WebContents* contents,
                                                base::RepeatingClosure callback) {
  if (!contents) return {};
  return TabState::For(*contents).Add(std::move(callback));
}

void Send(content::WebContents* contents, Command command, SkColor accent) {
  if (!contents || aux::ghost::IsGhost(contents) ||
      !experiments::IsOn(ProfileOf(*contents), experiments::Experiment::kSinceLastVisit))
    return;
  const int tab_id = sessions::SessionTabHelper::IdForTab(contents).id();
  if (tab_id < 0) return;
  std::string_view kind = command == Command::kToggle ? "toggle"
                          : command == Command::kNext ? "next"
                                                      : "previous";
  Dispatch(ProfileOf(*contents),
           base::DictValue()
               .Set("tabId", tab_id)
               .Set("kind", kind)
               .Set("accent", base::StringPrintf("#%02x%02x%02x", SkColorGetR(accent),
                                                 SkColorGetG(accent), SkColorGetB(accent))));
}

HistoryWatchFactory* HistoryWatchFactory::GetInstance() {
  static base::NoDestructor<HistoryWatchFactory> instance;
  return instance.get();
}

HistoryWatchFactory::HistoryWatchFactory()
    : ProfileKeyedServiceFactory(
          "AuxSinceVisitHistory",
          ProfileSelections::Builder().WithRegular(ProfileSelection::kOriginalOnly).Build()) {
  DependsOn(HistoryServiceFactory::GetInstance());
  history_created_ = HistoryServiceFactory::GetInstance()->RegisterServiceCreatedCallback(
      base::BindRepeating(&HistoryWatch::Attach));
}

HistoryWatchFactory::~HistoryWatchFactory() = default;

std::unique_ptr<KeyedService> HistoryWatchFactory::BuildServiceInstanceForBrowserContext(
    content::BrowserContext* context) const {
  auto* profile = Profile::FromBrowserContext(context);
  HistoryWatch::Attach(
      profile, HistoryServiceFactory::GetForProfile(profile, ServiceAccessType::IMPLICIT_ACCESS));
  return nullptr;
}

bool HistoryWatchFactory::ServiceIsCreatedWithBrowserContext() const {
  return false;
}

}  // namespace aux::since_visit
