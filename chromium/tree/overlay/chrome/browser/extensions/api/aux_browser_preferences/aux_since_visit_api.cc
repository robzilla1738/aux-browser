// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_preferences/aux_since_visit_api.h"

#include <utility>

#include "base/values.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "chrome/browser/aux/aux_since_visit.h"
#include "chrome/browser/extensions/extension_tab_util.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/aux_feature_lifecycle.h"
#include "content/public/browser/web_contents.h"
#include "extensions/browser/extension_util.h"
#include "extensions/common/extension.h"
#include "extensions/common/extension_id.h"
#include "url/gurl.h"

namespace extensions {
namespace {

// Only the bundled component agent extension, in a profile Aux has let in, and only for a tab of this profile.
content::WebContents* Tab(const Extension* extension, const base::ListValue& args,
                          Profile* profile) {
  if (!util::IsTrustedAuxAgentExtension(extension) || !IsAuxLocalProfileAdmitted(profile) ||
      args.empty() || !args[0].is_int())
    return nullptr;
  content::WebContents* contents = nullptr;
  return ExtensionTabUtil::GetTabById(args[0].GetInt(), profile, false, &contents) ? contents
                                                                                   : nullptr;
}

}  // namespace

ExtensionFunction::ResponseAction AuxBrowserPreferencesGetSinceVisitTabFunction::RunAux() {
  // An unknown or closed tab is simply not tracked.
  return RespondNow(WithArguments(base::DictValue().Set(
      "tracked", aux::since_visit::IsTracked(Tab(extension(), args(), profile())))));
}

ExtensionFunction::ResponseAction AuxBrowserPreferencesGetSinceVisitSitesFunction::RunAux() {
  if (!util::IsTrustedAuxAgentExtension(extension()) || !IsAuxLocalProfileAdmitted(profile()))
    return RespondNow(Error("The agent extension in an admitted profile is required"));
  base::ListValue hosts;
  for (auto& host : aux::since_visit::SitesOn(profile())) hosts.Append(std::move(host));
  return RespondNow(WithArguments(std::move(hosts)));
}

ExtensionFunction::ResponseAction AuxBrowserPreferencesSetSinceVisitStateFunction::RunAux() {
  auto* contents = Tab(extension(), args(), profile());
  const auto* state = args().size() == 2 && args()[1].is_dict() ? &args()[1].GetDict() : nullptr;
  if (!contents || !state) return RespondNow(Error("A tab of this profile and its state are required"));
  const auto* url = state->FindString("url");
  aux::since_visit::SetState(contents,
                             {.changes = state->FindInt("changes").value_or(0),
                              .active = state->FindBool("active").value_or(false),
                              .current = state->FindInt("current").value_or(0)},
                             url ? GURL(*url) : GURL());
  return RespondNow(NoArguments());
}

}  // namespace extensions
