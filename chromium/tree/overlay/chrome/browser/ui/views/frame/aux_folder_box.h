// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_FOLDER_BOX_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_FOLDER_BOX_H_

#include <memory>
#include <optional>
#include <string_view>
#include <vector>

#include "base/containers/flat_set.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/time/time.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/models/image_model.h"
#include "ui/gfx/animation/linear_animation.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/vector2d_f.h"
#include "ui/views/animation/animation_delegate_views.h"
#include "ui/views/view.h"
#include "ui/views/view_targeter_delegate.h"

namespace ui {
class Layer;
}

namespace aux {

// A sidebar list that draws a folder's box behind its rows: a soft rounded
// surface for every open folder, shared by Bookmarks and Tabs. Closed folders
// get a transient hover surface. Drag slots use the same moving layer.
// The box is the rows' own ink, with their corners and no edge of its own, so
// a hovered or chosen row on it reads as one plate on one surface
// (PaintSidebarRowFill fills only what the box beneath doesn't).
//
// The box rides layers beneath the list: its rounded top and bottom, and the
// straight middle between them. Every move and fade is stepped here, frame by
// frame, and each frame places the layers where the box is then, so what shows
// is exactly ShownBox() and ShownOpacity(): the rows' fills read the same
// values (SurfaceUnder), and a list that moves its rows on the same frames
// (SetBox with no duration) carries the box with them exactly.
class AuxFolderBox final : public views::View,
                           public views::ViewTargeterDelegate,
                           public views::AnimationDelegateViews {
  METADATA_HEADER(AuxFolderBox, views::View)

 public:
  // What the box marks: a folder's group, or the slot a dragged row lands in.
  enum class Use { kGroup, kSlot };

  // The group as it shows under a row this frame: where, in the row's own
  // coordinates, with its corners, and how strong its ink is now.
  struct Surface {
    gfx::RectF rect;
    float radius = 0;
    SkAlpha alpha = 0;
  };

  // `claim_row_gap`: the list answers for half the row gap above and below
  // it, as each row does (ClaimSidebarRowGap).
  explicit AuxFolderBox(bool claim_row_gap = false);
  ~AuxFolderBox() override;

  // Expanded groups share the row clock, without adding a layer per folder.
  static constexpr auto kFoldDuration = base::Milliseconds(240);
  static constexpr auto kFoldCurve = gfx::Tween::FAST_OUT_SLOW_IN;
  void SetExpandedGroups(std::vector<gfx::Rect> groups,
                         std::optional<gfx::Rect> hover);
  void OnPaintBackground(gfx::Canvas* canvas) override;

  // The box in this view's coordinates, or none to fade it out. A box already
  // showing moves to its new place over `duration`, on the rows' curve. With
  // no duration it is there this frame, or, while a move is under way, that
  // move goes on to the new place: the Tabs list calls this every frame of
  // its motion with where its rows show, so a hover change mid-motion still
  // glides there.
  void SetBox(std::optional<gfx::Rect> box,
              base::TimeDelta duration = base::Milliseconds(150),
              Use use = Use::kGroup);

  // The box is at `box` this frame, and a move under way ends there: for a
  // list whose rows move on a clock of their own (the Bookmarks list's bounds
  // animator), so the box keeps exactly to them every frame.
  void PlaceBox(std::optional<gfx::Rect> box, Use use = Use::kGroup);

  // The folder group under `row`, one of the rows, showing `shown_offset`
  // from its place (a glide or drag its layer carries), as the box shows this
  // frame. None while no group shows. A row that asks is repainted each frame
  // the box moves or fades, and on Refill, so a fill that leaves only the
  // group's share to it (PaintSidebarRowFill) keeps step with the box.
  std::optional<Surface> SurfaceUnder(const views::View& row,
                                      const gfx::Vector2dF& shown_offset) const;

  // Repaints the rows whose last paint filled on the box: a list calls it each
  // frame its rows move across the box.
  void Refill();

  // Runs each time the rows are laid out, so a list can set the box from
  // where they now rest (a new width, rows placed while it was hidden).
  void SetLaidOutCallback(base::RepeatingClosure laid_out) { laid_out_ = std::move(laid_out); }

  // Draws `child`, one of the rows, over the others, as a row lifted by a
  // drag rides over its neighbours. None returns the rows to their order.
  void SetRaised(views::View* child);

  // views::View:
  void Layout(PassKey) override;
  void OnThemeChanged() override;
  Views GetChildrenInZOrder() override;
  void ViewHierarchyChanged(
      const views::ViewHierarchyChangedDetails& details) override;

  // views::ViewTargeterDelegate:
  bool DoesIntersectRect(const views::View* target, const gfx::Rect& rect) const override;

  // views::AnimationDelegateViews:
  void AnimationProgressed(const gfx::Animation* animation) override;
  void AnimationEnded(const gfx::Animation* animation) override;

 private:
  class Part;
  // The corner the box shares with the rows it holds.
  static int Radius();
  // Where the box shows this frame, partway along a move from `from_` to
  // `box_`: the top and bottom on the rows' curve.
  gfx::Rect ShownBox() const;
  // How much of the box shows this frame, partway along a fade.
  float ShownOpacity() const;
  // Whether any of the box is in sight, fading included.
  bool Showing() const;
  // The parts where the box shows this frame.
  void Place();
  void Fade(bool in);

  const bool claim_row_gap_;
  std::unique_ptr<ui::Layer> layer_;
  bool layer_attached_ = false;
  std::unique_ptr<Part> top_, middle_, bottom_;
  // A move goes from `from_` to `box_`; at rest both are the box.
  gfx::Rect from_;
  gfx::Rect box_;
  // Where the parts were last placed.
  gfx::Rect placed_;
  std::vector<gfx::Rect> expanded_;
  Use use_ = Use::kGroup;
  gfx::LinearAnimation move_;
  gfx::SlideAnimation fade_;
  // The rows whose last paint filled on the box: the ones its motion changes.
  mutable base::flat_set<raw_ptr<const views::View>> filled_rows_;
  raw_ptr<views::View> raised_ = nullptr;
  base::RepeatingClosure laid_out_;
};

// A folder's icon: its chosen emoji or glyph, or a folder drawn open while
// its contents show and closed otherwise, `size` DIPs square in `color`.
ui::ImageModel AuxFolderImage(std::string_view icon, bool open, SkColor color, int size = 16);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_FOLDER_BOX_H_
