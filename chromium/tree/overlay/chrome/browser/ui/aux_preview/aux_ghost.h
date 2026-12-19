// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_AUX_PREVIEW_AUX_GHOST_H_
#define CHROME_BROWSER_UI_AUX_PREVIEW_AUX_GHOST_H_

#include <memory>

#include "url/gurl.h"

class BrowserWindowInterface;
class Profile;
namespace content {
class RenderFrameHost;
class WebContents;
}  // namespace content
namespace tabs {
class TabInterface;
}

namespace aux::preview {

// A Ghost is a tab of the current Space in a clean room of its own
//: Option-Shift-click a link, "Open Link in Ghost", the
// command bar's Ghost, or Option-Shift-Return there. It sits in the sidebar
// and the tab strip like any tab, frosted and marked with a ghost, but its
// page lives in a jar of its own: an in-memory storage partition of the
// Space's profile (content/public/browser/aux_ghost_partition.h), with none
// of the Space's cookies, cache, site storage or sign-ins. Nothing it does
// reaches history, session or tab restore, the sidebar's saved tabs, sync,
// autofill, passwords, saved permissions, download history or extensions
// that aren't allowed in Incognito. Every page it opens (a new tab, a
// sign-in or payment popup) shares its jar, so a sign-in it starts finishes
// in it. When its last page closes and its last download finishes, the jar
// vaporizes (content/browser/aux_ghost_jar.h).

// Whether `space` may open a Ghost: a regular profile whose Incognito isn't
// turned off by policy (a Ghost is as private as Incognito, so the same
// policy governs it), with Ghost tabs on in Settings › Experiments. Ghosts
// already open stay when it is switched off, and "Open normally" still works.
bool CanCreateGhost(Profile* space);

// A new, blank page of `space` in a new jar of its own, ready to load `url`.
std::unique_ptr<content::WebContents> CreateGhostContents(Profile* space,
                                                          const GURL& url);

// Opens `url` as a Ghost tab of `browser`'s current Space, in front, where a
// new tab from the active tab would go. `initiator` is the frame the link was
// pressed in, or null (the command bar). Null when it couldn't open.
tabs::TabInterface* OpenGhostTab(BrowserWindowInterface* browser,
                                 const GURL& url,
                                 content::RenderFrameHost* initiator);

// Whether "Open normally" can open `ghost` now: a Ghost of an ordinary window
// that isn't switching Space or closing, showing an http(s) address without
// credentials in it.
bool CanOpenGhostNormally(const tabs::TabInterface& ghost);

// "Open normally": a Ghost's address as an ordinary tab of its Space just
// after it, signed in as the Space is, in front; then the Ghost closes. If the
// Ghost was paired in a Split View, the ordinary tab replaces it in-place
// inside that split. Its cookies, history and page never carry over.
bool OpenGhostNormally(tabs::TabInterface* ghost);

// Whether `anchor` (or `browser`'s active tab when `anchor` is null) can be
// paired in a Split View with a fresh Ghost session loading `url` (or the
// anchor's own http(s) URL when `url` is empty).
bool CanSplitWithGhost(BrowserWindowInterface* browser,
                       tabs::TabInterface* anchor = nullptr,
                       const GURL& url = GURL());

// Opens a fresh Ghost session backed by `aux_ghost_jar` on the right pane of
// ONE native Chromium Split View beside `anchor` (Left = normal tab, Right =
// Ghost pane). Loads `url` when valid, else `anchor`'s current address, with
// no referrer or cookie leakage. Returns the new Ghost tab or null on refusal.
tabs::TabInterface* OpenSplitWithGhost(BrowserWindowInterface* browser,
                                       tabs::TabInterface* anchor,
                                       const GURL& url,
                                       content::RenderFrameHost* initiator);

}  // namespace aux::preview

#endif  // CHROME_BROWSER_UI_AUX_PREVIEW_AUX_GHOST_H_
