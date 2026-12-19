// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TABS_ACTIONS_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TABS_ACTIONS_H_

#include <set>
#include <string>
#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "base/values.h"

class BrowserWindowInterface;
class Profile;
namespace aux::organization { struct CommitResult; }

namespace aux {
// The Tabs header's Tidy and Clear. The section owns the enabled/spinner
// state. Tidy is one click: the Agent extension names the groups, and the
// sidebar files the tabs into folders at once, with Undo in its toast.
// Retire before profile/body replacement, and recreate against the actual
// current browser identity.
class AuxTabsActions {
 public:
  AuxTabsActions(BrowserWindowInterface& browser,
                 base::RepeatingCallback<bool()> tidy_enabled,
                 base::RepeatingCallback<void(bool)> tidy_busy);
  ~AuxTabsActions();
  AuxTabsActions(const AuxTabsActions&) = delete;
  AuxTabsActions& operator=(const AuxTabsActions&) = delete;
  // Tidies the selected tabs when two or more are selected, else the Space's
  // loose tabs.
  void Tidy();
  void Clear();
  void Retire();

 private:
  bool ScopeCurrent() const;
  // `selection` is what Tidy is for: empty is the whole Space.
  void RunTidyScope(std::string token, std::string space, std::set<std::string> selection);
  void SetTidyBusy(bool busy);
  // `folders` is the extension's plan: [{title, tabIds}], in order.
  void TidyPlanned(std::string space, std::set<std::string> selection, std::u16string error,
                   base::ListValue folders);
  void TidyApplied(organization::CommitResult result);
  void TidyFinished(std::u16string message, std::string undo_token = {});
  void Announce(std::u16string message, std::string undo_token = {});
  void ClearAccepted(bool accepted);
  base::WeakPtr<BrowserWindowInterface> browser_;
  base::WeakPtr<Profile> profile_;
  base::RepeatingCallback<bool()> tidy_enabled_;
  base::RepeatingCallback<void(bool)> tidy_busy_;
  bool retired_ = false;
  base::WeakPtrFactory<AuxTabsActions> weak_{this};
};
}  // namespace aux
#endif
