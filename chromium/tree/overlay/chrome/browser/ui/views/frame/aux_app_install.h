// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_INSTALL_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_INSTALL_H_

#include <optional>
#include <string>

#include "base/functional/callback.h"
#include "chrome/browser/ui/aux_app_uninstall.h"
#include "components/webapps/browser/installable/installable_metrics.h"
#include "components/webapps/common/web_app_id.h"
#include "ui/views/bubble/bubble_border.h"

class BrowserWindowInterface;
class GURL;
namespace content {
class WebContents;
}
namespace views {
class View;
}

namespace aux {

// The active tab's page as an app of its own: already installed and opening
// in its own window, installable, or neither (a browser page, an error).
enum class PageApp { kNone, kInstall, kOpen };
// For `url`, in `contents` when the tab is loaded (a sidebar tab may not be).
PageApp GetPageApp(BrowserWindowInterface& browser, const GURL& url,
                   content::WebContents* contents);
PageApp GetPageApp(BrowserWindowInterface& browser);
// The app that `url` (or the page in `contents`) opens in, when GetPageApp
// says kOpen.
std::optional<webapps::AppId> GetPageAppId(BrowserWindowInterface& browser,
                                           const GURL& url,
                                           content::WebContents* contents);

// A menu's words for it, without a mnemonic: "Install as app…" or "Open in
// Gmail"; empty when the page can be neither.
std::u16string PageAppMenuTitle(BrowserWindowInterface& browser, const GURL& url,
                                content::WebContents* contents);
// For the active tab, as the File menu shows it: never empty, so a page that
// can't be an app still names the command, greyed out.
std::u16string PageAppMenuTitle(BrowserWindowInterface& browser);

// Moves the page in `contents` into its app's window when it has one;
// otherwise shows the install sheet, hung from `anchor` with `arrow` when
// given, else from the address field's site button, else from the top of the
// page. A tab that has only just opened is waited for. The installed app keeps
// this Space's sign-ins, gets its own window, Dock icon and entry in
// ~/Applications, and the tab moves into it.
void InstallOrOpenPageAsApp(BrowserWindowInterface& browser,
                            content::WebContents& contents,
                            views::View* anchor,
                            views::BubbleBorder::Arrow arrow);
// The same for the active tab.
void InstallOrOpenPageAsApp(
    BrowserWindowInterface& browser,
    views::View* anchor = nullptr,
    views::BubbleBorder::Arrow arrow = views::BubbleBorder::TOP_LEFT);

// aux_app_uninstall.h's sheet, hung from `anchor` (the menu row or tile it
// was asked from) with `arrow`.
void UninstallApp(BrowserWindowInterface& window,
                  const webapps::AppId& app_id,
                  webapps::WebappUninstallSource source,
                  views::View* anchor,
                  views::BubbleBorder::Arrow arrow,
                  base::OnceCallback<void(bool uninstalled)> done = {});

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_INSTALL_H_
