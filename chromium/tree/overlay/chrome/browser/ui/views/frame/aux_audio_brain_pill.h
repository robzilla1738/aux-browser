// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_AUDIO_BRAIN_PILL_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_AUDIO_BRAIN_PILL_H_

#include <memory>

#include "chrome/browser/ui/views/frame/aux_display_clock.h"
#include "base/callback_list.h"
#include "base/memory/raw_ptr.h"
#include "chrome/browser/aux/aux_audio_brain.h"
#include "components/prefs/pref_change_registrar.h"
#include "content/public/browser/web_contents_observer.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/gfx/animation/animation_delegate.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/views/context_menu_controller.h"
#include "ui/views/view.h"

class Profile;

namespace views {
class BoxLayout;
class Button;
class ImageButton;
class ImageView;
class Label;
}  // namespace views

namespace aux {
class ActionMenu;

// Address-bar capsule beside AuxSinceVisitPill for Transcribe & Record:
// - Calm meeting nudge on audible meeting tabs (waveform + "Transcribe &
//   Record" + x dismiss, with right-click "Don't suggest on this site"; hidden
//   while AuxSinceVisitPill is active). Clicking starts tab-only capture.
// - Live listening status: AA-verified solid recording dot (+ mic icon when
//   local mic is active) + jitter-free h:mm:ss-reserved tabular elapsed timer.
// - Paused status: hollow semantic ring + "Paused".
class AuxAudioBrainPill final : public views::View,
                                public content::WebContentsObserver,
                                public gfx::AnimationDelegate,
                                public views::ContextMenuController,
                                public ui::SimpleMenuModel::Delegate {
  METADATA_HEADER(AuxAudioBrainPill, views::View)

 public:
  AuxAudioBrainPill();
  AuxAudioBrainPill(const AuxAudioBrainPill&) = delete;
  AuxAudioBrainPill& operator=(const AuxAudioBrainPill&) = delete;
  ~AuxAudioBrainPill() override;

  void SetWebContents(content::WebContents* contents);
  bool ShouldShow(bool since_visit_showing) const;

  // views::View:
  void OnThemeChanged() override;
  void OnPaintBackground(gfx::Canvas* canvas) override;

 private:
  class StatusGlyph;

  void Update();
  void RecomputeClockWidth();
  void OnTogglePressed();
  void OnDismissPressed();
  SkColor Ink() const;
  SkColor SemanticRecordingColor(bool* translucent_out = nullptr) const;

  // content::WebContentsObserver:
  void OnAudioStateChanged(bool audible) override;
  void DidFinishNavigation(content::NavigationHandle* handle) override;
  void WebContentsDestroyed() override;

  // gfx::AnimationDelegate:
  void AnimationProgressed(const gfx::Animation* animation) override;

  // views::ContextMenuController:
  void ShowContextMenuForViewImpl(
      views::View* source,
      const gfx::Point& point,
      ui::mojom::MenuSourceType source_type) override;

  // ui::SimpleMenuModel::Delegate:
  void ExecuteCommand(int command_id, int event_flags) override;

  raw_ptr<views::Button> toggle_ = nullptr;
  raw_ptr<views::BoxLayout> toggle_layout_ = nullptr;
  raw_ptr<views::ImageView> waveform_icon_ = nullptr;
  raw_ptr<StatusGlyph> status_glyph_ = nullptr;
  raw_ptr<views::ImageView> mic_icon_ = nullptr;
  raw_ptr<views::Label> label_ = nullptr;
  raw_ptr<views::ImageButton> dismiss_ = nullptr;

  gfx::SlideAnimation hover_{this};
  // Single subtle 1-shot cue when transitioning into live listening (no loop).
  gfx::SlideAnimation start_cue_{this};
  aux::DisplayClock clock_{*this, {raw_ref<gfx::Animation>(hover_), raw_ref<gfx::Animation>(start_cue_)}};
  audio_brain::SessionStatus last_status_ = audio_brain::SessionStatus::kIdle;
  bool is_nudge_ = false;
  bool mic_active_ = false;
  int cached_mmss_width_ = 0;
  int cached_hmmss_width_ = 0;

  raw_ptr<Profile> profile_ = nullptr;
  base::CallbackListSubscription state_sub_;
  base::CallbackListSubscription preview_sub_;
  base::CallbackListSubscription hovered_sub_;
  PrefChangeRegistrar prefs_;

  std::unique_ptr<ui::SimpleMenuModel> context_menu_model_;
  std::unique_ptr<ActionMenu> context_menu_runner_;
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_AUDIO_BRAIN_PILL_H_
