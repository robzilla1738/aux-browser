// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CROSS_SECTION_DRAG_PREVIEW_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CROSS_SECTION_DRAG_PREVIEW_H_

#include <string>
#include "chrome/browser/ui/views/frame/aux_display_clock.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_drag_math.h"
#include "ui/base/models/image_model.h"
#include "ui/gfx/animation/animation_delegate.h"
#include "ui/gfx/animation/linear_animation.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/views/view.h"

namespace views { class ImageView; class Label; }
namespace aux {

// The card a dragged sidebar row or pin rides on: the row itself (its icon and
// title) on the lifted row's raised surface, with a soft shadow. A child of the
// sidebar's region above every list, so one card carries a drag across Pins,
// Bookmarks and Tabs. Coordinates are screen coordinates unless noted.
class CrossSectionDragPreview final : public views::View,
                                     public gfx::AnimationDelegate {
  METADATA_HEADER(CrossSectionDragPreview, views::View)
 public:
  // A list row (icon and title), or a pin's tile (the icon alone).
  enum class Shape { kRow, kTile };
  CrossSectionDragPreview();
  ~CrossSectionDragPreview() override;
  // A strip tab shown where it would pin: the card slides from `source_bounds`
  // to `target_bounds`, both in the region's coordinates.
  void Update(const std::u16string& title, const ui::ImageModel& image,
              const gfx::Rect& source_bounds, const gfx::Rect& target_bounds,
              bool target_is_pinned_tile);
  // Carries the row under the pointer. The first call lifts the card off
  // `source_bounds`, where the row rests as a `source_shape`, with the pointer
  // holding it right where it is, so nothing jumps. Every later call moves it
  // with the pointer and turns it into `shape` at `size`.
  void Carry(const std::u16string& title, const ui::ImageModel& image,
             const gfx::Rect& source_bounds, Shape source_shape,
             const gfx::Point& pointer, Shape shape, const gfx::Size& size);
  // Lets go of the card: it settles into `slot` on a short spring, or flies
  // back to `origin`, then hides and runs `landed`. With no card showing, or
  // with Reduce Motion, it is put away and `landed` runs at once.
  void Settle(const gfx::Rect& slot, Shape shape, base::OnceClosure landed = {});
  void Return(const gfx::Rect& origin, Shape shape, base::OnceClosure landed = {});
  // How solid the carried card is: 1 as a rule, less over a folder that would
  // take the row, so the lit folder shows through, and 0 while the page shows
  // where the row would go. It keeps following whatever it is.
  void SetShown(float opacity);
  // Puts the card away now. A landing still under way counts as landed.
  void Hide();
  bool carrying() const { return mode_ == Mode::kCarry; }
  // On its way into a slot or back to where it came from.
  bool landing() const { return mode_ == Mode::kLand; }

 protected:
  void Layout(PassKey) override;
  void OnPaint(gfx::Canvas*) override;
  void OnThemeChanged() override;
  void AnimationProgressed(const gfx::Animation*) override;
  void AnimationEnded(const gfx::Animation*) override;
  void AnimationCanceled(const gfx::Animation*) override;

 private:
  enum class Mode { kHidden, kSlide, kCarry, kLand };
  void SetContent(const std::u16string& title, const ui::ImageModel& image);
  // Starts showing in `mode` with the card at `card` (region coordinates).
  void Begin(Mode mode, const gfx::Rect& card, double morph, bool lifted);
  void Land(const gfx::Rect& target, Shape shape, bool spring, base::OnceClosure landed);
  // Each mode's card for where its animations stand.
  void Apply();
  // Moves the view to the card, and redraws when its look changed.
  void Place();
  gfx::Rect CardRect() const;
  float Radius() const;
  raw_ptr<views::ImageView> image_ = nullptr;
  raw_ptr<views::Label> label_ = nullptr;
  Mode mode_ = Mode::kHidden;
  // The card in the region's coordinates; the view reaches past it all round
  // for the shadow.
  gfx::Rect card_;
  // 1 as a row, 0 as a tile.
  double morph_ = 1;
  gfx::Rect from_card_, to_card_;
  double from_morph_ = 1, to_morph_ = 1;
  // Carrying: the pointer, where it holds the card, and the size it turns to.
  gfx::Point pointer_;
  drag_math::Grab grab_;
  // A slide's way, or a carried card's change of shape.
  gfx::SlideAnimation shape_{this};
  // How raised the card is: its shadow and the little it grows.
  gfx::SlideAnimation lift_{this};
  // A landing's way to its slot.
  gfx::LinearAnimation flight_{this};
  aux::DisplayClock clock_{*this, {raw_ref<gfx::Animation>(shape_), raw_ref<gfx::Animation>(lift_), raw_ref<gfx::Animation>(flight_)}};
  bool spring_ = false;
  base::OnceClosure landed_;
  // Stopping an animation to retarget it reports to the delegate; nothing is
  // to be drawn from that.
  bool retargeting_ = false;
  double drawn_morph_ = -1;
  double drawn_lift_ = -1;
};
}  // namespace aux
#endif
