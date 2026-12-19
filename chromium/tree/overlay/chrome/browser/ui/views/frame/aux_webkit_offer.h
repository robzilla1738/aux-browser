// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_WEBKIT_OFFER_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_WEBKIT_OFFER_H_

#include <string>

namespace content {
class WebContents;
}

namespace aux::site_engine {
// Shows an offer to enable WebKit for this document without taking keyboard focus.
// A request from Site Controls also remembers the user's choice for this Space.
bool ShowOffer(content::WebContents* page,
               std::u16string service,
               bool explicit_choice);
}  // namespace aux::site_engine

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_WEBKIT_OFFER_H_
