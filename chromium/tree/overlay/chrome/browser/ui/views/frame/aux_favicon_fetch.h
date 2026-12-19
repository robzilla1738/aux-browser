// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_FAVICON_FETCH_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_FAVICON_FETCH_H_
#include "base/functional/callback.h"

class GURL;
class Profile;

namespace aux {
// A bookmark, pin or tab that came by Sync or an import was never visited on
// this Mac, so the profile's favicon database has no icon for its page and its
// row shows a placeholder. This asks the page's own site for its icon
// (/favicon.ico, once per site in a session) and stores it as an on-demand
// favicon, which a real visit later replaces. Bookmarks hear of it through the
// bookmark model; `stored` runs once the database has an icon for the page, and
// not when the site has none.
void FetchMissingFavicon(Profile& profile, const GURL& page_url,
                         base::OnceClosure stored = base::OnceClosure());
}  // namespace aux
#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_FAVICON_FETCH_H_
