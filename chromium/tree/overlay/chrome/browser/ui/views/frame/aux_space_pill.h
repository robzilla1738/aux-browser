// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SPACE_PILL_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SPACE_PILL_H_

#include <memory>
#include <optional>
#include <vector>

#include "base/callback_list.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "chrome/browser/aux/organization/space_directory.h"
#include "components/prefs/pref_change_registrar.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/views/animation/animation_delegate_views.h"
#include "ui/views/context_menu_controller.h"
#include "ui/views/view.h"

class BrowserWindowInterface;
class PrefService;
class Profile;

namespace aux {

class AuxSpaceMark;
class AuxSpaceMenu;

// Settings › Appearance › Spaces at the bottom (shared by every Space).
inline constexpr char kSpacesAtBottomPref[] = "aux.vertical_tabs.spaces_at_bottom";

// A fixed row of clickable Space marks. ProfilePreviewInput routes horizontal
// movement from the lower sidebar here, even after the pointer leaves it.
class AuxSpacePill final : public views::View,
                           public views::AnimationDelegateViews,
                           public views::ContextMenuController {
  METADATA_HEADER(AuxSpacePill, views::View)

 public:
  explicit AuxSpacePill(BrowserWindowInterface& browser);
  AuxSpacePill(const AuxSpacePill&) = delete;
  AuxSpacePill& operator=(const AuxSpacePill&) = delete;
  ~AuxSpacePill() override;

  // Whether `prefs` put the Spaces here, not in the top row's button.
  static bool Enabled(const PrefService& prefs);

  // Whether the Spaces show here, so not in the top row's button.
  bool shows_spaces() const { return enabled_; }

  // A narrow sidebar has no room for it, as for the media card.
  void SetNarrow(bool narrow);

  // views::View:
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override;
  void Layout(PassKey) override;
  void OnThemeChanged() override;
  void AddedToWidget() override;
  bool CanSwipe() const;
  void BeginSwipe();
  void MoveSwipe(double travel);
  void EndSwipe(double travel, double speed);
  void CancelSwipe();
  void StepBy(int direction);
  void PaintPreview(gfx::Canvas* canvas) const;

  // views::AnimationDelegateViews:
  void AnimationProgressed(const gfx::Animation* animation) override;
  void AnimationEnded(const gfx::Animation* animation) override;

 private:
  // views::ContextMenuController: a mark of this window's own Spaces offers
  // the Space's options, as the top row's button does.
  void ShowContextMenuForViewImpl(views::View* source,
                                  const gfx::Point& point,
                                  ui::mojom::MenuSourceType source_type) override;

  void Bind();
  void QueueRefresh();
  void Refresh();
  void UpdateMarks();
  void UpdateVisibility();
  // Opens the Space at `index`, gliding the well there first.
  void Open(size_t index);
  void GlideTo(double position);
  void SetWell(double position);
  void SchedulePreviewPaint();
  void DispatchSelection();

  gfx::Rect Card() const;
  int MarksY() const;
  int Cell() const;
  int Gap() const;
  int MarksX() const;

  base::WeakPtr<BrowserWindowInterface> browser_;
  base::WeakPtr<Profile> bound_profile_;
  std::vector<organization::DirectorySpace> spaces_;
  // The window's Space among `spaces_`.
  std::optional<size_t> active_;
  std::vector<raw_ptr<AuxSpaceMark>> marks_;
  bool narrow_ = false;
  bool enabled_ = false;

  // Where the well is, in marks: fractional as it glides or follows fingers.
  double well_ = 0;
  double glide_from_ = 0;
  double glide_to_ = 0;
  gfx::SlideAnimation glide_{this};
  bool previewing_ = false;
  bool tracking_ = false;
  double swipe_origin_ = 0;
  int start_ = 0;
  int detent_ = 0;
  // Only dispatch one profile switch at a time. A second gesture can set a
  // new destination while the first profile is still loading.
  std::optional<organization::DirectorySpace> destination_;
  bool opening_ = false;

  PrefChangeRegistrar prefs_;
  base::CallbackListSubscription ready_, changes_, window_changes_, directory_;
  bool refresh_queued_ = false;
  std::unique_ptr<AuxSpaceMenu> menu_;
  base::WeakPtrFactory<AuxSpacePill> weak_{this};
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SPACE_PILL_H_
