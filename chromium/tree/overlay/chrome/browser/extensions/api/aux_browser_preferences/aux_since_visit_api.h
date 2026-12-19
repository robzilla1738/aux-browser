// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// "Since last visit" for the agent extension: which tabs it keeps a reading of, and what the
// address field's Updated pill shows. chrome/browser/aux/aux_since_visit.h holds both.
#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_PREFERENCES_AUX_SINCE_VISIT_API_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_PREFERENCES_AUX_SINCE_VISIT_API_H_

#include "chrome/browser/extensions/api/aux_common/aux_api.h"

namespace extensions {

class AuxBrowserPreferencesGetSinceVisitTabFunction final : public AuxFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getSinceVisitTab",
                             AUXBROWSERPREFERENCES_GETSINCEVISITTAB)

 protected:
  ~AuxBrowserPreferencesGetSinceVisitTabFunction() override = default;
  ResponseAction RunAux() override;
};

class AuxBrowserPreferencesGetSinceVisitSitesFunction final : public AuxFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getSinceVisitSites",
                             AUXBROWSERPREFERENCES_GETSINCEVISITSITES)

 protected:
  ~AuxBrowserPreferencesGetSinceVisitSitesFunction() override = default;
  ResponseAction RunAux() override;
};

class AuxBrowserPreferencesSetSinceVisitStateFunction final : public AuxFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setSinceVisitState",
                             AUXBROWSERPREFERENCES_SETSINCEVISITSTATE)

 protected:
  ~AuxBrowserPreferencesSetSinceVisitStateFunction() override = default;
  ResponseAction RunAux() override;
};

}  // namespace extensions

#endif  // CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_PREFERENCES_AUX_SINCE_VISIT_API_H_
