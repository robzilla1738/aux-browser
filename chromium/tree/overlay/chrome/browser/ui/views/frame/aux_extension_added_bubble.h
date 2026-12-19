// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_EXTENSION_ADDED_BUBBLE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_EXTENSION_ADDED_BUBBLE_H_

#include <memory>

class ExtensionPostInstallDialogModel;

namespace content {
class WebContents;
}
namespace views {
class DialogDelegate;
class Widget;
}  // namespace views

namespace aux {
// What an Aux window says once an extension is installed, in place of
// Chromium's post-install dialog: the extension's icon, "<name> has been added
// to Aux", its shortcut when it has one, and Manage, which opens its page in
// Extensions. It is the popup surface (aux_popup_surface.h) and hangs from
// chrome the window really shows, so it never lies over the page: above the
// sidebar's foot, where the profile menu's Extensions is, or with tabs across
// the top under the address field's site button, which lists the extensions.
// A window showing neither (the sidebar hidden, full screen) gets it in the
// page's top trailing corner.
//
// It never takes focus as it shows, so the page it shows over (an extension's
// welcome page, usually) stays in use. It goes after a few seconds, waiting
// out a pointer or keyboard focus on it, and at once on Escape, a press
// anywhere else, or when what it hangs from goes away.
void ShowExtensionAddedBubble(
    content::WebContents* web_contents,
    std::unique_ptr<ExtensionPostInstallDialogModel> model);

// The confirmation `browser_widget` shows, or null: the keyboard's way in
// (BrowserFocusController's "focus the inactive popup"), since showing it
// leaves focus where it was.
views::DialogDelegate* GetExtensionAddedBubble(views::Widget* browser_widget);
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_EXTENSION_ADDED_BUBBLE_H_
