// Copyright 2026 Aux
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_AUX_AUX_SPECULATION_SERVICE_H_
#define CHROME_BROWSER_AUX_AUX_SPECULATION_SERVICE_H_

class BrowserWindowInterface;
class GURL;
class Profile;

namespace aux {

// Browser-side entry points for Aux S2 speculation triggers.
// Implemented in //chrome/browser/ui (matching ntp_prerender_service) to avoid
// GN cycles with predictors, preloading, and browser window interfaces.
//
// All triggers strictly exclude Ghost tabs, Incognito/OTR profiles, non-HTTP(S)
// URLs, and default search-engine queries (D4), and obey Chromium's existing
// PreloadPagesState setting and site speculation signals.
class AuxSpeculationService {
 public:
  // Debounced hover preconnect for unloaded sidebar tab rows and sidebar
  // bookmarks (suppressed whenever the browser's active tab is Ghost or OTR).
  static void OnSidebarHoverEnter(BrowserWindowInterface* browser,
                                  const GURL& url);
  static void OnSidebarHoverExit(BrowserWindowInterface* browser,
                                 const GURL& url);

  // Immediate preconnect + pointer-down prerender for sidebar bookmark rows
  // without an already-open tab.
  static void OnBookmarkPointerDown(BrowserWindowInterface* browser,
                                    const GURL& url);
  static void ResetBookmarkPrerender(BrowserWindowInterface* browser);

  // Debounced top-hit direct-URL preconnect & prerender from auxOmnibox
  // (never invoked for search-type matches or empty/zero-prefix input).
  static void OnOmniboxTopHit(Profile* profile, const GURL& url);
  static void CancelOmniboxSpeculation(Profile* profile);
};

}  // namespace aux

#endif  // CHROME_BROWSER_AUX_AUX_SPECULATION_SERVICE_H_
