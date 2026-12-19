#include "chrome/browser/ui/aux_tidy_scope.h"
#include <algorithm>
#include <map>
#include <set>
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/time/time.h"
#include "base/uuid.h"
#include "chrome/grit/generated_resources.h"
#include "ui/base/l10n/l10n_util.h"
#include "chrome/browser/aux/organization/organization_model.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/profile_identity.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/aux_feature_lifecycle.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
namespace {
namespace org = aux::organization;
struct Scope {
  base::WeakPtr<BrowserWindowInterface> browser;
  base::WeakPtr<Profile> profile;
  std::string epoch, space;
  std::set<std::string> selection;
  base::TimeTicks expires;
  bool selected = false;
};
std::map<std::string, Scope>& Scopes() {
  static base::NoDestructor<std::map<std::string, Scope>> scopes;
  return *scopes;
}
org::OrganizationService* Model(BrowserWindowInterface* browser) {
  auto* profile = browser ? browser->GetProfile() : nullptr;
  if (!profile || profile->IsOffTheRecord() || !IsAuxLocalProfileAdmitted(profile)) return nullptr;
  auto* owner = org::OrganizationProfileServiceFactory::GetForProfile(profile);
  auto* model = owner ? owner->model() : nullptr;
  // A save in flight (a title, an activity time) is no reason to refuse: the
  // snapshot reads as it stands, and changes wait for it (RunWhenOrganizationSettles).
  return model && !model->blocked() ? model : nullptr;
}
// A scope is the window, profile and Space Tidy was asked for. It stays good
// while that window shows that Space: titles, loads and activity advance the
// model's revision every few seconds, and the selection it was asked for is
// kept in the scope, so neither ends it. The plan is applied to the tabs as
// they are then (AuxTabsActions).
bool Current(const Scope& scope) {
  if (!scope.browser || !scope.profile || scope.browser->GetProfile() != scope.profile.get() ||
      scope.expires <= base::TimeTicks::Now() ||
      scope.epoch != aux::GetProfileCookieBindingEpoch(scope.profile.get())) return false;
  auto* model = Model(scope.browser.get());
  auto* controller = aux::AuxOrganizationWindowController::FromBrowser(scope.browser.get());
  return model && controller && controller->ready() && controller->ActiveSpaceId() == scope.space;
}
}
bool CanCreateAuxTidyScope(BrowserWindowInterface* browser) {
  auto* controller = browser ? aux::AuxOrganizationWindowController::FromBrowser(browser) : nullptr;
  return Model(browser) && controller && controller->ready() && !controller->ActiveSpaceId().empty();
}
std::set<std::string> GetAuxTidySelection(BrowserWindowInterface* browser) {
  std::set<std::string> ids;
  auto* model = Model(browser);
  auto* controller = browser ? aux::AuxOrganizationWindowController::FromBrowser(browser) : nullptr;
  if (!model || !controller || !controller->ready()) return ids;
  // The rows the sidebar shows selected. Chromium keeps every tab of the
  // split you're on selected, so a split is one unit here, as it is one row.
  // Tidy files records and never closes a page, so a tab is left out only as
  // org::IsTidyFileable says, not by IsLogicalEntryProtected's close checks (a
  // load, a download, a debugger): those dropped the selection to the whole
  // Space, and the Space to "needs at least two tabs" (761).
  const auto& snapshot = model->snapshot();
  const auto space = controller->ActiveSpaceId();
  std::set<std::string> units;
  for (const auto& id : org::OrderedChildren(snapshot, space, "")) {
    if (ids.contains(id) || !controller->IsLogicalTabSelected(id) ||
        !org::IsTidyFileable(snapshot, id, space, controller->HasPendingSharedUpdate(id))) continue;
    std::string unit = id;
    for (auto& member : controller->SplitMembers(id)) {
      unit = std::min(unit, member);
      ids.insert(std::move(member));
    }
    ids.insert(id);
    units.insert(std::move(unit));
  }
  if (units.size() < 2) ids.clear();
  return ids;
}
std::string CreateAuxTidyScope(BrowserWindowInterface* browser, std::set<std::string> selection) {
  if (!CanCreateAuxTidyScope(browser)) return {};
  const bool selected = !selection.empty();
  auto ids = std::move(selection);
  for (auto it = Scopes().begin(); it != Scopes().end();)
    if (!Current(it->second) || it->second.browser.get() == browser) it = Scopes().erase(it);
    else ++it;
  if (Scopes().size() >= 32) return {};
  std::string token = base::Uuid::GenerateRandomV4().AsLowercaseString();
  Scope scope; scope.browser = browser->GetWeakPtr(); scope.profile = browser->GetProfile()->GetWeakPtr();
  scope.epoch = aux::GetProfileCookieBindingEpoch(browser->GetProfile());
  scope.space = aux::AuxOrganizationWindowController::FromBrowser(browser)->ActiveSpaceId();
  scope.selection = std::move(ids); scope.selected = selected;
  scope.expires = base::TimeTicks::Now() + base::Minutes(10);
  Scopes().emplace(token, std::move(scope)); return token;
}
BrowserWindowInterface* GetAuxTidyScopeBrowser(Profile* profile, const std::string& token) {
  auto found = Scopes().find(token);
  if (found == Scopes().end() || found->second.profile.get() != profile) return nullptr;
  if (!Current(found->second)) { Scopes().erase(found); return nullptr; }
  return found->second.browser.get();
}
base::DictValue ConstrainAuxTidySnapshot(Profile* profile, const std::string& token,
                                        base::DictValue snapshot) {
  if (!snapshot.FindBool("success").value_or(false)) return snapshot;
  if (!GetAuxTidyScopeBrowser(profile, token))
    return base::DictValue().Set("success", false).Set("error", l10n_util::GetStringUTF8(IDS_AUX_TIDY_SPACE_CHANGED));
  const auto& scope = Scopes().at(token);
  auto* tabs = snapshot.FindList("tabs");
  if (!tabs)
    return base::DictValue().Set("success", false).Set("error", l10n_util::GetStringUTF8(IDS_AUX_TIDY_SPACE_CHANGED));
  if (scope.selected) {
    base::ListValue selected;
    for (const auto& tab : *tabs) {
      const auto* id = tab.GetDict().FindString("id");
      if (id && scope.selection.contains(*id)) selected.Append(tab.Clone());
    }
    snapshot.Set("tabs", std::move(selected));
  }
  snapshot.Set("scopeToken", token);
  snapshot.Set("scope", scope.selected ? "selected-tabs" : "current-space");
  return snapshot;
}
