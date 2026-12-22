// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TOOLBAR_DOWNLOADS_BUTTON_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TOOLBAR_DOWNLOADS_BUTTON_H_

#include <memory>

#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/toolbar/pinned_toolbar/pinned_toolbar_actions_model.h"
#include "chrome/browser/ui/views/frame/aux_download_ring.h"
#include "chrome/browser/ui/views/frame/aux_profile_search_button.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/views/context_menu_controller.h"

class BrowserView;

namespace content {
class WebContents;
}
namespace ui {
class MenuModel;
}
namespace views {
class MenuRunner;
}

namespace aux {

// Downloads with tabs across the top: one button beside More at the toolbar's
// right end, there while a download runs or has just finished (as
// DownloadDisplayController decides), or always once pinned. It wears the
// same ring, check and bounce as the sidebar footer's button, a new download
// flies into it, and the downloads bubble hangs from it.
class ToolbarDownloadsButton final : public ProfileSearchButton,
                                     public views::ContextMenuController,
                                     public PinnedToolbarActionsModel::Observer {
  METADATA_HEADER(ToolbarDownloadsButton, ProfileSearchButton)

 public:
  ToolbarDownloadsButton(BrowserView& view, int size);
  ~ToolbarDownloadsButton() override;

  // Whether there are downloads to show the button for.
  void SetWanted(bool wanted);
  bool wanted() const { return wanted_; }
  // Whether the toolbar is across the top. In the sidebar the footer's button
  // takes over.
  void SetInToolbar(bool in_toolbar);
  bool in_toolbar() const { return in_toolbar_; }

  void SetProgress(int count, int percentage, bool certain, bool unseen);
  bool progress_shown() const { return ring_.shown(); }
  // A download began: its chip flies here from `contents`, when it can.
  void Started(content::WebContents* contents);
  // One finished: a check for a moment.
  void Finished();
  // The window switched to another profile in place: back to nothing shown,
  // with that profile's pins.
  void RebindProfile();

  // views::View:
  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override;

 protected:
  // views::Button:
  void PaintButtonContents(gfx::Canvas* canvas) override;

 private:
  void Pressed();
  void Landed();
  void Update();

  // views::AnimationDelegateViews, by way of views::Button, whose own hover
  // animation comes here too:
  void AnimationProgressed(const gfx::Animation* animation) override;
  void AnimationEnded(const gfx::Animation* animation) override;

  // views::ContextMenuController:
  void ShowContextMenuForViewImpl(
      views::View* source,
      const gfx::Point& point,
      ui::mojom::MenuSourceType source_type) override;

  // PinnedToolbarActionsModel::Observer:
  void OnActionsChanged() override;

  const raw_ref<BrowserView> view_;
  const int size_;
  bool wanted_ = false;
  bool in_toolbar_ = true;
  bool pinned_ = false;
  gfx::SlideAnimation reveal_{this};
  base::OneShotTimer done_;
  DownloadRing ring_{this};
  std::unique_ptr<ui::MenuModel> menu_model_;
  std::unique_ptr<views::MenuRunner> menu_;
  base::ScopedObservation<PinnedToolbarActionsModel,
                          PinnedToolbarActionsModel::Observer>
      pins_{this};
  base::WeakPtrFactory<ToolbarDownloadsButton> weak_factory_{this};
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TOOLBAR_DOWNLOADS_BUTTON_H_
