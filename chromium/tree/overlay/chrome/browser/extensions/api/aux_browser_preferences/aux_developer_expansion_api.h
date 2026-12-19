// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_PREFERENCES_AUX_DEVELOPER_EXPANSION_API_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_PREFERENCES_AUX_DEVELOPER_EXPANSION_API_H_
#include "chrome/browser/extensions/api/aux_common/aux_api.h"
namespace extensions {
class AuxDeveloperExpansionFunction : public AuxFunction {
 protected:
  AuxDeveloperExpansionFunction();
  ~AuxDeveloperExpansionFunction() override;
  ResponseAction RunAux() override;
 private:
  ResponseAction CapturePickedElement(const base::DictValue& request);
  ResponseValue StartCapture(const base::DictValue& request);
};
class AuxBrowserPreferencesStartPageCaptureFunction final : public AuxDeveloperExpansionFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.startPageCapture", AUXBROWSERPREFERENCES_STARTPAGECAPTURE)
 protected:
  ~AuxBrowserPreferencesStartPageCaptureFunction() override = default;
};
class AuxBrowserPreferencesGetDeveloperSettingsFunction final : public AuxDeveloperExpansionFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getDeveloperSettings", AUXBROWSERPREFERENCES_GETDEVELOPERSETTINGS)
 protected:
  ~AuxBrowserPreferencesGetDeveloperSettingsFunction() override = default;
};
class AuxBrowserPreferencesSetDeveloperModeFunction final : public AuxDeveloperExpansionFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setDeveloperMode", AUXBROWSERPREFERENCES_SETDEVELOPERMODE)
 protected:
  ~AuxBrowserPreferencesSetDeveloperModeFunction() override = default;
};
class AuxBrowserPreferencesOpenDeveloperToolsFunction final : public AuxDeveloperExpansionFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.openDeveloperTools", AUXBROWSERPREFERENCES_OPENDEVELOPERTOOLS)
 protected:
  ~AuxBrowserPreferencesOpenDeveloperToolsFunction() override = default;
};
class AuxBrowserPreferencesOpenExtensionManagerFunction final : public AuxDeveloperExpansionFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.openExtensionManager", AUXBROWSERPREFERENCES_OPENEXTENSIONMANAGER)
 protected:
  ~AuxBrowserPreferencesOpenExtensionManagerFunction() override = default;
};
}  // namespace extensions
#endif
