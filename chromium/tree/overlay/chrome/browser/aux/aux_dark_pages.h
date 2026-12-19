// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// Dark pages: Blink's own auto-darkening (force_dark_mode_enabled) for bright web pages, with a
// profile-wide choice and per-site exceptions in the AUTO_DARK_WEB_CONTENT content setting.
#ifndef CHROME_BROWSER_AUX_AUX_DARK_PAGES_H_
#define CHROME_BROWSER_AUX_AUX_DARK_PAGES_H_

#include <memory>

class ChromeContentBrowserClientParts;
class GURL;
class Profile;
namespace content {
class WebContents;
}

namespace aux::dark_pages {

// Profile pref, one per Space's profile: a Mode (registered with the other aux.* prefs in
// profile_gate_prefs.cc).
inline constexpr char kPref[] = "aux.dark_pages";
enum class Mode { kOff = 0, kWhenDark = 1, kAlways = 2 };
// A site's own choice: its AUTO_DARK_WEB_CONTENT exception, or none.
enum class SiteChoice { kDefault, kOn, kOff };

// A site's exception wins; otherwise the mode, where kWhenDark follows Aux's appearance.
// Only web pages qualify. Blink itself leaves a page alone when it already uses its own dark
// color-scheme under a dark preference.
bool Resolve(bool web_page, SiteChoice site, Mode mode, bool aux_dark);
// http and https. Aux's own pages (chrome://, extension pages, the New Tab page, DevTools) never.
bool IsWebPage(const GURL& url);

Mode GetMode(Profile* profile);
SiteChoice GetSiteChoice(Profile* profile, const GURL& url);
void SetSiteChoice(Profile* profile, const GURL& url, SiteChoice choice);

// The page this tab shows, and whether it is darkened.
GURL PageUrl(content::WebContents& contents);
bool ShouldDarken(content::WebContents& contents);
// Whether the tab's current preferences no longer match ShouldDarken.
bool NeedsUpdate(content::WebContents& contents);
// "Toggle dark page": the site gets the opposite of what it shows now.
bool CanToggle(content::WebContents* contents);
void Toggle(content::WebContents& contents);

// Applies the choice to every page's WebPreferences and keeps open tabs current.
std::unique_ptr<ChromeContentBrowserClientParts> CreateBrowserClientPart();

}  // namespace aux::dark_pages

#endif  // CHROME_BROWSER_AUX_AUX_DARK_PAGES_H_
