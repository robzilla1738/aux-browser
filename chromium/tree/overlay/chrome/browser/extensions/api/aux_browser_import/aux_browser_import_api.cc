// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_import/aux_browser_import_api.h"

#include "base/functional/bind.h"
#include "chrome/browser/aux/component_bootstrap.h"
#include "chrome/browser/extensions/api/aux_browser_import/cloud_cookie_restore.h"
#include "chrome/browser/extensions/api/aux_browser_import/import_service.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"  // nogncheck
#include "components/tabs/public/tab_interface.h"  // nogncheck
#include "extensions/browser/extension_util.h"
namespace extensions {
namespace {
// The Space of the window the calling page is in; empty outside one (Setup).
std::string CallerSpace(content::WebContents* contents) {
  auto* tab = contents ? tabs::TabInterface::MaybeGetFromContents(contents) : nullptr;
  auto* browser = tab ? tab->GetBrowserWindowInterface() : nullptr;
  auto* window = browser ? aux::AuxOrganizationWindowController::FromBrowser(browser) : nullptr;
  return window ? window->ActiveSpaceId() : std::string();
}
}  // namespace
ExtensionFunction::ResponseAction AuxBrowserImportFunction::RunAux() {
  if (std::string_view(name()) == "auxBrowserImport.startImport" && args().size() == 1 &&
      args()[0].is_dict() && args()[0].GetDict().FindString("source") &&
      *args()[0].GetDict().FindString("source") == "aux-cloud-cookies") {
    if (!util::IsTrustedAuxAgentExtension(extension()))
      return RespondNow(Error("Cloud cookie import is unavailable"));
    aux_import::RestoreCloudCookies(profile(), args()[0].GetDict(),
        base::BindOnce([](scoped_refptr<AuxBrowserImportFunction> self,
                         std::optional<base::Value> result, std::string error) {
          if (!result) self->Respond(self->Error(error));
          else self->Respond(self->WithArguments(std::move(*result)));
        }, base::WrapRefCounted(this)));
    return did_respond() ? AlreadyResponded() : RespondLater();
  }
  aux_import::ImportService::Get(profile())->Invoke(
      std::string(std::string_view(name()).substr(17)), args().Clone(),
      extension_id(), CallerSpace(GetSenderWebContents()),
      base::BindOnce(
          [](scoped_refptr<AuxBrowserImportFunction> self,
             std::optional<base::Value> result, std::string error) {
            if (!result) {
              self->Respond(self->Error(error));
            } else if (result->is_none()) {
              self->Respond(self->NoArguments());
            } else {
              self->Respond(self->WithArguments(std::move(*result)));
            }
          },
          base::WrapRefCounted(this)));
  return did_respond() ? AlreadyResponded() : RespondLater();
}
}  // namespace extensions
