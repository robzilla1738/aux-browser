// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_PREFERENCES_AUX_WEB_APPS_API_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_PREFERENCES_AUX_WEB_APPS_API_H_

#include <cstddef>

#include "base/values.h"
#include "chrome/browser/extensions/api/aux_common/aux_api.h"

class SkBitmap;

namespace extensions {

// The pages installed as apps, for Settings' Apps list: listed with their
// icons, opened, and uninstalled through Aux's uninstall sheet. Only
// the current Settings document of Aux's own extension may call them.
class AuxWebAppsFunction : public AuxFunction {
 protected:
  AuxWebAppsFunction();
  ~AuxWebAppsFunction() override;
  ResponseAction RunAux() override;

 private:
  void ListApps();
  void DidReadIcon(size_t index, SkBitmap icon);
  void DidUninstall(bool uninstalled);

  base::ListValue apps_;
  size_t icons_pending_ = 0;
};

class AuxBrowserPreferencesListWebAppsFunction final : public AuxWebAppsFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.listWebApps", AUXBROWSERPREFERENCES_LISTWEBAPPS)
 protected:
  ~AuxBrowserPreferencesListWebAppsFunction() override = default;
};
class AuxBrowserPreferencesOpenWebAppFunction final : public AuxWebAppsFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.openWebApp", AUXBROWSERPREFERENCES_OPENWEBAPP)
 protected:
  ~AuxBrowserPreferencesOpenWebAppFunction() override = default;
};
class AuxBrowserPreferencesUninstallWebAppFunction final : public AuxWebAppsFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.uninstallWebApp", AUXBROWSERPREFERENCES_UNINSTALLWEBAPP)
 protected:
  ~AuxBrowserPreferencesUninstallWebAppFunction() override = default;
};

}  // namespace extensions

#endif  // CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_PREFERENCES_AUX_WEB_APPS_API_H_
