// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// "Since last visit": for pages of the sites the person switched on in the Site panel (and no
// others), the agent extension keeps a reading of the page and, on the next visit, says what
// changed. This side holds which sites are on, the address field's Updated pill state, and the pill's clicks, which go to
// the extension as auxBrowserPreferences.onSinceVisitRequested.
#ifndef CHROME_BROWSER_AUX_AUX_SINCE_VISIT_H_
#define CHROME_BROWSER_AUX_AUX_SINCE_VISIT_H_

#include <memory>
#include <string>
#include <vector>

#include "base/callback_list.h"
#include "base/functional/callback_forward.h"
#include "base/no_destructor.h"
#include "chrome/browser/profiles/profile_keyed_service_factory.h"
#include "third_party/skia/include/core/SkColor.h"

class GURL;
class Profile;
namespace content {
class WebContents;
}

namespace aux::since_visit {

// Profile pref: a dictionary of the sites switched on, by host (registered with the other aux.*
// prefs in profile_gate_prefs.cc).
inline constexpr char kSitesPref[] = "aux.since_visit.sites";

// The Site panel's switch for `url`'s site. Turning it off forgets the site's readings.
bool IsSiteOn(Profile* profile, const GURL& url);
void SetSiteOn(Profile* profile, const GURL& url, bool on);

// The hosts switched on, for the extension to forget the readings of every other site.
std::vector<std::string> SitesOn(Profile* profile);

// Whether the tab's page is kept a reading of: a web page on a site switched on, never off the
// record. Pinning a tab does not track it.
bool IsTracked(content::WebContents* contents);

// What the pill shows: how many changes (stops), whether they are shown on the page, and which.
struct State {
  int changes = 0;
  bool active = false;
  int current = 0;
};
State GetState(content::WebContents* contents);
// From the extension. Dropped unless `url` is still the page the tab shows; cleared whenever the
// tab goes to another page.
void SetState(content::WebContents* contents, const State& state, const GURL& url);
// Runs `callback` whenever the tab's state changes.
base::CallbackListSubscription AddStateCallback(content::WebContents* contents,
                                                base::RepeatingClosure callback);

// The pill's clicks: show or hide the changes, or step through them. `accent` is the Space's.
// Nothing is sent with Since last visit switched off in Settings › Experiments.
enum class Command { kToggle, kNext, kPrevious };
void Send(content::WebContents* contents, Command command, SkColor accent);

// Tells the extension when the user deletes history over a time range (Delete browsing data, a
// day's entry on the History page), so the readings taken then go too: history.onVisitRemoved
// names only pages with no visit left, and a page also visited before the range kept its reading.
// Attached lazily when a regular profile creates its HistoryService so startup stays deferred.
class HistoryWatchFactory final : public ProfileKeyedServiceFactory {
 public:
  static HistoryWatchFactory* GetInstance();

 private:
  friend base::NoDestructor<HistoryWatchFactory>;
  HistoryWatchFactory();
  ~HistoryWatchFactory() override;
  std::unique_ptr<KeyedService> BuildServiceInstanceForBrowserContext(
      content::BrowserContext* context) const override;
  bool ServiceIsCreatedWithBrowserContext() const override;

  base::CallbackListSubscription history_created_;
};

}  // namespace aux::since_visit

#endif  // CHROME_BROWSER_AUX_AUX_SINCE_VISIT_H_
