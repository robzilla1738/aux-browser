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
// Whether `view`'s surface shows its theme's Aura light, which New Tab lets
// run on under it, leaving its own ground clear (newtab/first-frame.css).
bool WindowShowsAura(BrowserView& view);
// The same for one page outside any browser window (the setup window).
void RefreshAuxPageTints(content::WebContents& contents);
}  // namespace aux
#endif
