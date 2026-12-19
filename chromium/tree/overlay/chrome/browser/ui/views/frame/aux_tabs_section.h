// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TABS_SECTION_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TABS_SECTION_H_

#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "chrome/browser/ui/views/frame/aux_section_view.h"

namespace views {
class Button;
}
namespace aux {
class AuxTabsHeaderActionButton;
// The Tabs section offers Tidy and Clear without a disclosure button.
// The region owns its actions, content and busy state.
class AuxTabsSection final : public AuxSectionView {
  METADATA_HEADER(AuxTabsSection, AuxSectionView)
 public:
  struct Actions {
    base::RepeatingClosure tidy;
    base::RepeatingClosure clear;
    base::RepeatingClosure new_folder;
  };
  explicit AuxTabsSection(Actions actions);
  ~AuxTabsSection() override;
  views::Button* tidy_button() const;
  // Reflect work in progress without starting or completing it.
  void SetTidyBusy(bool busy);

 private:
  struct Accessory;
  static Accessory MakeAccessory(Actions actions);
  explicit AuxTabsSection(Accessory accessory);
  raw_ptr<AuxTabsHeaderActionButton> tidy_ = nullptr;
};
}  // namespace aux
#endif
