// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_folder_box.h"

#include <algorithm>
#include <cmath>
#include <ranges>
#include <utility>
#include <vector>

#include "base/memory/raw_ref.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_contents_view.h"
#include "chrome/browser/ui/views/frame/aux_space_glyph.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/animation_container.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/paint_vector_icon.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/compositor/layer.h"
#include "ui/compositor/layer_delegate.h"
#include "ui/compositor/paint_recorder.h"
#include "ui/gfx/geometry/outsets.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/views/view_targeter.h"
#include "ui/views/view_hierarchy_changed_details.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

constexpr base::TimeDelta kFade = base::Milliseconds(150);
bool Motion() {
  return gfx::Animation::ShouldRenderRichAnimation() && !gfx::Animation::PrefersReducedMotion();
}

// Lucide folder and folder-open (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt), on
// its 24-unit grid at Aux's 1.75 stroke.
// clang-format off
constexpr gfx::PathElement kFolderClosedPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 20.0f, 20.0f,
    gfx::R_ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 2.0f, -2.0f,
    gfx::V_LINE_TO, 8.0f,
    gfx::R_ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, -2.0f, -2.0f,
    gfx::R_H_LINE_TO, -7.9f,
    gfx::R_ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, -1.69f, -0.9f,
    gfx::LINE_TO, 9.6f, 3.9f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 7.93f, 3.0f,
    gfx::H_LINE_TO, 4.0f,
    gfx::R_ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, -2.0f, 2.0f,
    gfx::R_V_LINE_TO, 13.0f,
    gfx::R_ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 2.0f, 2.0f,
    gfx::CLOSE,
};
constexpr gfx::PathElement kFolderOpenPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 6.0f, 14.0f,
    gfx::R_LINE_TO, 1.5f, -2.9f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 9.24f, 10.0f,
    gfx::H_LINE_TO, 20.0f,
    gfx::R_ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 1.94f, 2.5f,
    gfx::R_LINE_TO, -1.54f, 6.0f,
    gfx::R_ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, -1.95f, 1.5f,
    gfx::H_LINE_TO, 4.0f,
    gfx::R_ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, -2.0f, -2.0f,
    gfx::V_LINE_TO, 5.0f,
    gfx::R_ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 2.0f, -2.0f,
    gfx::R_H_LINE_TO, 3.9f,
    gfx::R_ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 1.69f, 0.9f,
    gfx::R_LINE_TO, 0.81f, 1.2f,
    gfx::R_ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 1.67f, 0.9f,
    gfx::H_LINE_TO, 18.0f,
    gfx::R_ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 2.0f, 2.0f,
    gfx::R_V_LINE_TO, 2.0f,
};
const gfx::VectorIconRep kFolderClosedReps[] = {{kFolderClosedPath}};
const gfx::VectorIcon kFolderClosedIcon(kFolderClosedReps, 1, "kAuxFolderClosedIcon");
const gfx::VectorIconRep kFolderOpenReps[] = {{kFolderOpenPath}};
const gfx::VectorIcon kFolderOpenIcon(kFolderOpenReps, 1, "kAuxFolderOpenIcon");
// clang-format on
}  // namespace

ui::ImageModel AuxFolderImage(std::string_view icon, bool open, SkColor color, int size) {
  if (const SpaceGlyph* glyph = SpaceGlyphOf(icon))
    return ui::ImageModel::FromImageSkia(SpaceGlyphImage(*glyph, size, color));
  if (!icon.empty()) return ui::ImageModel::FromImageSkia(SpaceEmojiImage(icon, size));
  return ui::ImageModel::FromVectorIcon(open ? kFolderOpenIcon : kFolderClosedIcon, color, size);
}

// One slice of the box, on its own layer: the rounded top, the straight
// middle (which stretches), or the rounded bottom.
class AuxFolderBox::Part final : public ui::LayerDelegate {
 public:
  enum class Kind { kTop, kMiddle, kBottom };
  Part(AuxFolderBox& owner, Kind kind)
      : owner_(owner), kind_(kind), layer_(ui::Layer::Create(ui::LAYER_TEXTURED)) {
    layer_->set_delegate(this);
    layer_->SetFillsBoundsOpaquely(false);
    layer_->SetName("AuxFolderBox");
  }
  ~Part() override { layer_->set_delegate(nullptr); }
  ui::Layer& layer() { return *layer_; }
  void Repaint() { layer_->SchedulePaint(gfx::Rect(layer_->size())); }

  // ui::LayerDelegate:
  void OnPaintLayer(const ui::PaintContext& context) override {
    ui::PaintRecorder recorder(context, layer_->size());
    if (!owner_->GetWidget() || layer_->size().IsEmpty()) return;
    // The whole box's shape, placed so this slice shows its own part of it.
    const float radius = Radius();
    const float width = layer_->size().width();
    const float height = layer_->size().height();
    const float shape = height + 2 * radius + 2;
    gfx::RectF rect(0, kind_ == Kind::kTop ? 0 : kind_ == Kind::kBottom ? height - shape : -radius - 1,
                    width, shape);
    // The rows' own ink and corners, and no edge: a hovered or chosen row on
    // it reads as one plate on one surface, not a box in a box.
    cc::PaintFlags fill;
    fill.setAntiAlias(true);
    fill.setColor(SkColorSetA(SidebarRowInk(*owner_), kSidebarGroupAlpha));
    recorder.canvas()->DrawRoundRect(rect, radius, fill);
  }
  void OnDeviceScaleFactorChanged(float, float) override { Repaint(); }

 private:
  const raw_ref<AuxFolderBox> owner_;
  const Kind kind_;
  const std::unique_ptr<ui::Layer> layer_;
};

AuxFolderBox::AuxFolderBox(bool claim_row_gap)
    : views::AnimationDelegateViews(this),
      claim_row_gap_(claim_row_gap),
      layer_(ui::Layer::Create(ui::LAYER_NOT_DRAWN)),
      top_(std::make_unique<Part>(*this, Part::Kind::kTop)),
      middle_(std::make_unique<Part>(*this, Part::Kind::kMiddle)),
      bottom_(std::make_unique<Part>(*this, Part::Kind::kBottom)),
      move_(this),
      fade_(this) {
  // One container for both, so the box's move and fade step on the same frames.
  auto container = base::MakeRefCounted<gfx::AnimationContainer>();
  move_.SetContainer(container.get());
  fade_.SetContainer(container.get());
  fade_.SetTweenType(gfx::Tween::EASE_OUT);
  fade_.SetSlideDuration(kFade);
  layer_->SetName("AuxFolderBoxLayers");
  layer_->SetOpacity(0.f);
  for (Part* part : {top_.get(), middle_.get(), bottom_.get()}) layer_->Add(&part->layer());
  SetEventTargeter(std::make_unique<views::ViewTargeter>(this));
}

AuxFolderBox::~AuxFolderBox() {
  if (layer_attached_) RemoveLayerFromRegions(layer_.get());
}

int AuxFolderBox::Radius() {
  return std::min(frame_metrics::RowRadius(), frame_metrics::RowHeight() / 2);
}

void AuxFolderBox::SetExpandedGroups(std::vector<gfx::Rect> groups,
                                     std::optional<gfx::Rect> hover) {
  if (expanded_ == groups) return;
  // A collapsing group hands its existing ink to the hover layer. Starting
  // another fade at zero here flashes the whole folder as the rows recede.
  if (hover && std::ranges::any_of(expanded_, [&](const gfx::Rect& rect) {
        return rect.origin() == hover->origin();
      })) {
    move_.Stop();
    use_ = Use::kGroup;
    from_ = box_ = *hover;
    Place();
    fade_.Reset(1);
    layer_->SetOpacity(1.f);
  }
  expanded_ = std::move(groups);
  // A hovered folder that just opened is now drawn as a group. Retiring
  // the old hover layer immediately avoids painting its tint twice.
  if (use_ == Use::kGroup && std::ranges::any_of(expanded_, [&](const auto& rect) {
        return rect.Intersects(box_);
      })) {
    move_.Stop();
    fade_.Reset(0);
    layer_->SetOpacity(0);
  }
  SchedulePaint();
  Refill();
}

void AuxFolderBox::OnPaintBackground(gfx::Canvas* canvas) {
  views::View::OnPaintBackground(canvas);
  if (expanded_.empty() || !GetWidget()) return;
  cc::PaintFlags fill;
  fill.setAntiAlias(true);
  const auto ink = SidebarRowInk(*this);
  fill.setColor(SkColorSetA(ink, kSidebarGroupAlpha));
  cc::PaintFlags rim;
  rim.setAntiAlias(true);
  rim.setStyle(cc::PaintFlags::kStroke_Style);
  rim.setStrokeWidth(0.5f);
  gfx::Rect clip;
  if (!canvas->GetClipBounds(&clip)) return;
  for (const auto& rect : expanded_) {
    const auto group = GetMirroredRect(rect);
    if (!clip.Intersects(group)) continue;
    gfx::RectF rect_f(group);
    canvas->DrawRoundRect(rect_f, Radius(), fill);
    // Let the rim recede over the final child. The closed header then
    // matches the hover surface exactly, including during a reversal.
    const int height = frame_metrics::RowHeight();
    const float amount = std::clamp((rect.height() - height) / float(height), 0.f, 1.f);
    if (amount > 0) {
      rim.setColor(SkColorSetA(ink, static_cast<SkAlpha>(std::lround(0x0e * amount))));
      rect_f.Inset(0.25f);
      canvas->DrawRoundRect(rect_f, Radius() - 0.25f, rim);
    }
  }
}

void AuxFolderBox::SetBox(std::optional<gfx::Rect> box, base::TimeDelta duration, Use use) {
  use_ = use;
  if (box && *box != box_) {
    if (!Motion() || !Showing() || box_.IsEmpty()) {
      // Out of sight, it is simply there when it fades in.
      move_.Stop();
      from_ = box_ = *box;
    } else if (duration.is_positive()) {
      // A box in sight moves from where it shows.
      from_ = ShownBox();
      box_ = *box;
      move_.Stop();
      move_.SetDuration(duration);
      move_.Start();
    } else if (move_.is_animating()) {
      // The move under way goes on, on its own clock, to the new place.
      box_ = *box;
    } else {
      from_ = box_ = *box;
    }
    Place();
  } else if (box && GetMirroredRect(ShownBox()) != placed_) {
    Place();
  }
  Fade(box.has_value());
}

void AuxFolderBox::PlaceBox(std::optional<gfx::Rect> box, Use use) {
  use_ = use;
  if (box && (*box != box_ || move_.is_animating() ||
              GetMirroredRect(*box) != placed_)) {
    move_.Stop();
    from_ = box_ = *box;
    Place();
  }
  Fade(box.has_value());
}

std::optional<AuxFolderBox::Surface> AuxFolderBox::SurfaceUnder(
    const views::View& row, const gfx::Vector2dF& shown_offset) const {
  CHECK_EQ(row.parent(), this);
  filled_rows_.insert(&row);
  const auto offset = gfx::Vector2dF(row.GetMirroredX(), row.y()) + shown_offset;
  const auto center = gfx::RectF(row.GetLocalBounds()).CenterPoint() + offset;
  for (const auto& group : expanded_) {
    gfx::RectF rect(GetMirroredRect(group));
    if (rect.Contains(center)) {
      rect -= offset;
      return Surface{rect, std::min<float>(Radius(), rect.height() / 2), kSidebarGroupAlpha};
    }
  }
  if (use_ != Use::kGroup) return std::nullopt;
  const auto alpha = static_cast<SkAlpha>(std::lround(kSidebarGroupAlpha * ShownOpacity()));
  if (!alpha) return std::nullopt;
  gfx::RectF rect(placed_);
  rect -= offset;
  return Surface{rect, std::min<float>(Radius(), rect.height() / 2), alpha};
}

void AuxFolderBox::Refill() {
  // Each repaint that still fills on the box asks again (SurfaceUnder).
  const std::vector<raw_ptr<const views::View>> rows(filled_rows_.begin(), filled_rows_.end());
  filled_rows_.clear();
  for (const views::View* row : rows) {
    // A const row, but one of this view's own children.
    const auto child = std::ranges::find(children(), row);
    if (child != children().end()) (*child)->SchedulePaint();
  }
}

void AuxFolderBox::AnimationProgressed(const gfx::Animation* animation) {
  if (animation == &move_) Place();
  if (animation == &fade_) layer_->SetOpacity(ShownOpacity());
  Refill();
}

void AuxFolderBox::AnimationEnded(const gfx::Animation* animation) {
  AnimationProgressed(animation);
}

void AuxFolderBox::SetRaised(views::View* child) {
  CHECK(!child || child->parent() == this);
  if (raised_ == child) return;
  raised_ = child;
  // Layers follow the z-order, so the raised row's layer moves with it and
  // stays on top through every later restack.
  ReorderLayers();
  SchedulePaint();
}

views::View::Views AuxFolderBox::GetChildrenInZOrder() {
  Views views = View::GetChildrenInZOrder();
  if (raised_) {
    const auto raised = std::ranges::find(views, raised_.get());
    std::rotate(raised, raised + 1, views.end());
  }
  return views;
}

bool AuxFolderBox::DoesIntersectRect(const views::View* target, const gfx::Rect& rect) const {
  gfx::Rect area = target->GetLocalBounds();
  if (claim_row_gap_ && !area.IsEmpty())
    area.Outset(gfx::Outsets::TLBR(kSidebarGapAbove, 0, kSidebarGapBelow, 0));
  return area.Intersects(rect);
}

void AuxFolderBox::ViewHierarchyChanged(
    const views::ViewHierarchyChangedDetails& details) {
  views::View::ViewHierarchyChanged(details);
  if (details.is_add && details.child == this && !layer_attached_) {
    // Attach beneath the list's own layer after adoption (e.g.
    // ScrollView::SetContents requires contents to have no pre-existing layer).
    layer_attached_ = true;
    AddLayerToRegion(layer_.get(), views::LayerRegion::kBelow);
    return;
  }
  if (details.is_add || details.parent != this) return;
  if (details.child == raised_) raised_ = nullptr;
  filled_rows_.erase(details.child);
}

void AuxFolderBox::Layout(PassKey) {
  LayoutSuperclass<views::View>(this);
  if (laid_out_) laid_out_.Run();
  if (!box_.IsEmpty()) Place();
}

void AuxFolderBox::OnThemeChanged() {
  views::View::OnThemeChanged();
  for (Part* part : {top_.get(), middle_.get(), bottom_.get()}) part->Repaint();
  SchedulePaint();
}

gfx::Rect AuxFolderBox::ShownBox() const {
  if (!move_.is_animating()) return box_;
  // The top and the bottom slide on the rows' curve, and the middle stretches
  // between them; the sides stay where the box is going.
  const double value =
      gfx::Tween::CalculateValue(gfx::Tween::FAST_OUT_SLOW_IN, move_.GetCurrentValue());
  const int top = gfx::Tween::IntValueBetween(value, from_.y(), box_.y());
  const int bottom = gfx::Tween::IntValueBetween(value, from_.bottom(), box_.bottom());
  return gfx::Rect(box_.x(), top, box_.width(), std::max(bottom - top, 0));
}

float AuxFolderBox::ShownOpacity() const {
  return static_cast<float>(fade_.GetCurrentValue());
}

bool AuxFolderBox::Showing() const {
  return fade_.IsShowing() || fade_.GetCurrentValue() > 0;
}

void AuxFolderBox::Place() {
  const gfx::Rect box = GetMirroredRect(ShownBox());
  if (box == placed_) return;
  placed_ = box;
  // The rounded ends are as tall as the corners; the middle takes the rest.
  const int end = std::min(Radius(), box.height() / 2);
  const int middle = box.height() - 2 * end;
  const std::pair<Part*, gfx::Rect> parts[] = {
      {top_.get(), gfx::Rect(box.x(), box.y(), box.width(), end)},
      {middle_.get(), gfx::Rect(box.x(), box.y() + end, box.width(), std::max(middle, 0))},
      {bottom_.get(), gfx::Rect(box.x(), box.bottom() - end, box.width(), end)}};
  for (const auto& [part, bounds] : parts) {
    // A part repaints only when its size changes; a slide moves it as it is.
    const bool resized = part->layer().size() != bounds.size();
    part->layer().SetBounds(bounds);
    if (resized) part->Repaint();
  }
  middle_->layer().SetVisible(middle > 0);
  Refill();
}

void AuxFolderBox::Fade(bool in) {
  const double to = in ? 1 : 0;
  if (!GetWidget() || !Motion()) {
    // At once, from wherever a fade had reached.
    if (fade_.GetCurrentValue() == to && !fade_.is_animating()) return;
    fade_.Reset(to);
    layer_->SetOpacity(static_cast<float>(to));
    Refill();
    return;
  }
  // A fade turned around goes on from what it reached.
  if (in) fade_.Show(); else fade_.Hide();
}

BEGIN_METADATA(AuxFolderBox)
END_METADATA
}  // namespace aux
