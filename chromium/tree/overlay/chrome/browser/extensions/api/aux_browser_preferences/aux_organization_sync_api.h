// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_PREFERENCES_AUX_ORGANIZATION_SYNC_API_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_PREFERENCES_AUX_ORGANIZATION_SYNC_API_H_
#include "chrome/browser/extensions/api/aux_common/aux_api.h"
namespace extensions {
class AuxBrowserPreferencesGetOrganizationSyncStateFunction final : public AuxFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getOrganizationSyncState", AUXBROWSERPREFERENCES_GETORGANIZATIONSYNCSTATE)
 protected:
  ~AuxBrowserPreferencesGetOrganizationSyncStateFunction() override = default;
  ResponseAction RunAux() override;
 private:
  void RespondWithExport(std::string epoch);
};
class AuxBrowserPreferencesApplyRemoteOrganizationFunction final : public AuxFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.applyRemoteOrganization", AUXBROWSERPREFERENCES_APPLYREMOTEORGANIZATION)
 protected:
  ~AuxBrowserPreferencesApplyRemoteOrganizationFunction() override = default;
  ResponseAction RunAux() override;
 private:
  void ApplyWhenReady(std::string epoch);
  void Applied(base::DictValue result, std::string error);
};
}
#endif
