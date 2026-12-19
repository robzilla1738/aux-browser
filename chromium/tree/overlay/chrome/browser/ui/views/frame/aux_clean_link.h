// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CLEAN_LINK_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CLEAN_LINK_H_

#include "url/gurl.h"

namespace aux {

// Super Copy: `url` without the query parameters that only track who shared,
// clicked or advertised it, so a copied link is the page itself. Every copy of
// a page's address in Aux goes through this: Copy URL, Smart Copy (⇧⌘C), the
// address field (its copy button, and ⌘C, ⌘X or a drag with the whole address
// selected), the sidebar's and tab strip's Copy Link, Little Aux, and the link
// under a copied quote.
//
// The rules live in aux_clean_link.cc in three tiers. Each names exact
// parameters (a trailing `*` names a family, like utm_*), matched without
// regard to ASCII case or escaping:
//  - everywhere: click and campaign identifiers no site uses for anything
//    else (utm_*, gclid, gbraid, fbclid, msclkid, hsa_*, _hsenc, mc_eid ...);
//  - on an ad click: the ad platform's template values (adgroup_id,
//    campaignid, matchtype=b, device=m, network=g ...), removed only from a
//    link that carries an ad click identifier or a paid utm_medium too,
//    because sites use the same names for real things elsewhere (Google Ads'
//    own pages take adGroupId). Common words (device, network, placement ...)
//    go only when their value has the ad platform's shape, and a name the
//    landing page may need, such as a shop's `keyword` search, always stays;
//  - per site: what a site adds to its own share links (`si` on YouTube and
//    Spotify, `t` and `s` on X, `tag` in Amazon's store).
// A parameter a page needs is never on a list: `ref` (a GitHub branch), `t` on
// YouTube (a start time), `tag` anywhere but Amazon, Google's /url redirect
// signature. Everything else about the address, the kept parameters' order and
// spelling and the fragment included, stays as it was; an address with nothing
// to remove comes back unchanged. Addresses other than http and https are never
// changed.
GURL CleanLink(const GURL& url);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CLEAN_LINK_H_
