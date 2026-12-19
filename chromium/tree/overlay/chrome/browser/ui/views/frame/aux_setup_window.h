// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SETUP_WINDOW_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SETUP_WINDOW_H_
#include "base/functional/callback.h"
class Profile;
namespace base { class CommandLine; }
namespace content { class WebContents; }
namespace gfx { class RectF; }
namespace views { class View; }
namespace aux {
// First run happens in a window of its own, ahead of any browser window: the
// Agent extension's /onboarding steps on the window surface, before the daemon
// is ready. Finishing it, closing it, or a page that can't load all end the same
// way, in the browser, so setup can never hold the person out of Aux. Quitting
// leaves it to come back next launch.
//
// Whether this launch will need the setup window once the Agent extension is
// ready (ignoring extension readiness itself, without marking it shown).
bool SetupWindowPending(const Profile& profile, const base::CommandLine& command_line);
// Whether this launch starts there. Once per run of the app, and only after the
// Agent extension is ready: the steps are its pages.
bool SetupWindowDue(Profile& profile, const base::CommandLine& command_line);
// `open_browser` runs when setup is over, unless a browser is already open.
// Run setup again passes none. A window already open comes forward instead.
void ShowSetupWindow(Profile& profile, base::OnceClosure open_browser = {});
// Brings the window forward; false if there is none. The Dock calls this.
bool ActivateSetupWindow();
// Whether setup's window is open now. `aux status` reports it.
bool SetupWindowOpen();
// Ends setup for a page in the window; false for any other page.
bool FinishSetupWindow(content::WebContents& sender);
// Whether `contents` is the window's page. It belongs to no browser window, so
// its page tint follows the window's own shade and mode, not another window's.
bool IsSetupWindowContents(const content::WebContents& contents);
// What a bubble opened from `control` on the window's page hangs from: a view
// laid over it, `control` being its box in the page's CSS pixels. Null for any
// other page.
views::View* SetupWindowAnchor(content::WebContents& sender, const gfx::RectF& control);
// The window's page while it is open for `profile`, for a sheet the import
// asks with to hang from; null otherwise.
views::View* SetupWindowPage(Profile& profile);
// Quitting: the window goes and the browser doesn't open.
void AbandonSetupWindow();
}  // namespace aux
#endif
