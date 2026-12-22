// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PAGE_TINT_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PAGE_TINT_H_
class BrowserView;
class BrowserWindowInterface;
namespace content { class WebContents; }
namespace aux {
// Aux's own pages (New Tab, the side panel, the command bar, popups) are
// Agent extension documents with their own palette. This gives each the
// background of its window's Space theme, in the page's own light or dark
// mode, as it loads and whenever that theme changes. Call it when a window's
// theme changes; it also starts watching the profile's new Agent pages.
void RefreshAuxPageTints(BrowserWindowInterface& window);
// Every tab, so Chromium's own pages (History, Bookmarks, Extensions and so on)
// take the same shade as they load.
// Updates selection when a tab reaches or leaves a native window. A null
// window clears the override until the contents have another owner.
void RefreshAuxPageSelectionTint(content::WebContents& contents,
                                 BrowserWindowInterface* window);

void AttachPageTint(content::WebContents& contents);
// New Tab shows both kinds of window backdrop. Other full-window Agent
// pages leave their ground clear only for Aura.
enum class WindowBackdrop { kNone, kGrain, kAura };
WindowBackdrop GetWindowBackdrop(BrowserView& view);
// A pop-up window around one of Aux's own pages (Site Studio) wears the page's
// background in its title bar, so the two read as one surface.
void MatchPopupTitleBar(BrowserView& view);
// RefreshAuxPageTints for one page outside any browser window (the setup
// window).
void RefreshAuxPageTints(content::WebContents& contents);
}  // namespace aux
#endif
