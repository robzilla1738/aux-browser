// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_AUX_APP_UNINSTALL_H_
#define CHROME_BROWSER_UI_AUX_APP_UNINSTALL_H_

#include <string>

#include "base/functional/callback.h"
#include "components/webapps/common/web_app_id.h"

class BrowserWindowInterface;
class Profile;
namespace webapps {
enum class WebappUninstallSource;
}

namespace aux {

// A menu's words for uninstalling `app_id`: "Uninstall Gmail…"; empty when
// the person can't (an app their organization installed).
std::u16string UninstallAppMenuTitle(Profile* profile,
                                     const webapps::AppId& app_id);

// Every way to uninstall an app asks here, in Aux's uninstall sheet over
// `window`: hung from its app menu button when `window` is the app's own,
// else from the top of its page. The views side (aux_app_install.h) also
// hangs it from the menu row or tile it was asked from. Uninstalling is
// Chromium's own: it closes the app's windows and takes its shim out of
// ~/Applications, and clears the site's data only when the sheet's box is
// ticked. `done` learns whether it was uninstalled.
void UninstallApp(BrowserWindowInterface& window,
                  const webapps::AppId& app_id,
                  webapps::WebappUninstallSource source,
                  base::OnceCallback<void(bool uninstalled)> done = {});

}  // namespace aux

#endif  // CHROME_BROWSER_UI_AUX_APP_UNINSTALL_H_
