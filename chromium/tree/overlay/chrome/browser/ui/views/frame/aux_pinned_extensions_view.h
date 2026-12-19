// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PINNED_EXTENSIONS_VIEW_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PINNED_EXTENSIONS_VIEW_H_

#include <cstddef>
#include <memory>
#include <string>
#include <vector>

#include "base/callback_list.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "chrome/browser/ui/extensions/extensions_toolbar_view_model.h"
#include "chrome/browser/ui/toolbar/toolbar_actions_model.h"
#include "chrome/browser/ui/views/frame/aux_site_panel.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/mojom/menu_source_type.mojom-forward.h"
#include "ui/gfx/geometry/size.h"
#include "ui/views/view.h"

class BrowserWindowInterface;

namespace gfx {
class Point;
}

namespace views {
class MenuRunner;
}

namespace aux {

// Native Aux-styled strip of pinned extension action icons, synchronized with
// `ExtensionsToolbarViewModel` and `ToolbarActionsModel`.
//
// In horizontal-tabs windows it sits in `ToolbarView` right before the Agent
// button; in vertical-tabs windows with sidebar navigation it moves into
// `VerticalTabStripRegionView`'s `AuxAddressRow` directly below the address
// field. When zero non-Agent extensions are pinned it collapses to 0x0 and
// hides itself completely.
class AuxPinnedExtensionsView final
    : public views::View,
      public ExtensionsToolbarViewModel::Observer {
  METADATA_HEADER(AuxPinnedExtensionsView, views::View)

 public:
  static constexpr int kButtonSize = 28;
  static constexpr int kButtonGap = 2;

  AuxPinnedExtensionsView(BrowserWindowInterface& browser,
                          base::RepeatingClosure show_site_panel);
  AuxPinnedExtensionsView(const AuxPinnedExtensionsView&) = delete;
  AuxPinnedExtensionsView& operator=(const AuxPinnedExtensionsView&) = delete;
  ~AuxPinnedExtensionsView() override;

  void AttachToToolbarModel(ExtensionsToolbarViewModel* toolbar_model);
  void DetachFromToolbarModel();

  void SetInSidebar(bool in_sidebar);
  bool in_sidebar() const { return in_sidebar_; }

  void UpdateIcons();
  void UpdateStates();

  // Returns the visible, laid-out pinned button for `action_id`, or nullptr if
  // `action_id` is unpinned or currently overflowed into the "+N" button.
  views::View* GetAnchorViewForAction(const std::string& action_id) const;

  // views::View:
  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override;
  gfx::Size GetMinimumSize() const override;
  void Layout(PassKey) override;

  // ExtensionsToolbarViewModel::Observer:
  void OnActionsInitialized() override;
  void OnActionAdded(const ToolbarActionsModel::ActionId& action_id) override;
  void OnActionRemoved(const ToolbarActionsModel::ActionId& action_id) override;
  void OnActionUpdated(const ToolbarActionsModel::ActionId& action_id) override;
  void OnPinnedActionsChanged() override;
  void OnActiveWebContentsChanged(bool is_same_document,
                                  content::WebContents* web_contents) override;
  void OnToolbarControlStateUpdated() override;

 private:
  class PinnedActionButton;
  class OverflowButton;

  void Rebuild();
  void UpdateButton(const std::string& action_id);
  void RunAction(const std::string& action_id);
  void MoveActionBy(const std::string& action_id, int delta);
  void ShowContextMenuForAction(const std::string& action_id,
                                const gfx::Point& point,
                                ui::mojom::MenuSourceType source);
  content::WebContents* GetActiveWebContents() const;

  const raw_ref<BrowserWindowInterface> browser_;
  base::RepeatingClosure show_site_panel_;
  raw_ptr<ExtensionsToolbarViewModel> toolbar_model_ = nullptr;
  std::vector<raw_ptr<PinnedActionButton>> buttons_;
  std::vector<base::CallbackListSubscription> icon_updates_;
  raw_ptr<OverflowButton> overflow_button_ = nullptr;
  ExtensionActionContextMenuRunner context_menu_;
  bool in_sidebar_ = false;
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PINNED_EXTENSIONS_VIEW_H_
