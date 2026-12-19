// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_sidebar_toast.h"

#include <algorithm>
#include <utility>

#include "base/functional/bind.h"
#include "base/task/single_thread_task_runner.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/ui/views/frame/aux_capsule.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/grit/generated_resources.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/compositor/layer.h"
#include "ui/compositor/scoped_layer_animation_settings.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/transform.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/border.h"
#include "ui/views/controls/button/label_button.h"
#include "ui/views/controls/label.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/view_targeter.h"

namespace aux {
namespace {
// A sidebar row's height: the toast is one quiet line, two when its note is
// longer than the sidebar is wide.
int PaneHeight() { return frame_metrics::RowHeight(); }
constexpr size_t kMaxLines = 2;
// Between the note and Undo.
constexpr int kButtonGap = 8;
// Between the pane and what sits at the sidebar's foot.
constexpr int kFloorGap = 8;
// Room around the pane for its shadow; the sides are the sidebar's gutter, so
// the pane lines up with the rows.
gfx::Insets ShadowMargin() {
  return gfx::Insets::TLBR(6, frame_metrics::Gutter(), 10, frame_metrics::Gutter());
}
// A sidebar narrower than this (the collapsed strip) has no room for a line.
constexpr int kNarrowest = 160;
constexpr base::TimeDelta kSlideIn = base::Milliseconds(180);
constexpr base::TimeDelta kSlideOut = base::Milliseconds(140);
// How long a passing note stays, as long as a sharing note.
constexpr base::TimeDelta kPassing = base::Seconds(4);
// How far below its place the pane starts and ends its slide.
constexpr int kSlide = 8;

// Undo, as a button of the pane: a row's quiet fill at rest, a step stronger
// under the pointer, one corner in from the pane's own.
class ToastButton final : public views::LabelButton {
  METADATA_HEADER(ToastButton, views::LabelButton)

 public:
  ToastButton(PressedCallback pressed, const std::u16string& text)
      : views::LabelButton(std::move(pressed), text) {
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, 10)));
    SetHorizontalAlignment(gfx::ALIGN_CENTER);
    SetLabelStyle(views::style::STYLE_BODY_4_MEDIUM);
    label()->SetSubpixelRenderingEnabled(false);
    SetMinSize(gfx::Size(0, PaneHeight() - 2 * kPopupInset));
    StyleAuxFocusRing(this, /*inside=*/false, &PopupRowRadius);
  }

 private:
  void OnThemeChanged() override {
    views::LabelButton::OnThemeChanged();
    SetEnabledTextColors(GetPopupSurface(*this).text);
  }
  void StateChanged(ButtonState old_state) override {
    views::LabelButton::StateChanged(old_state);
    SchedulePaint();
  }
  void OnPaintBackground(gfx::Canvas* canvas) override {
    const PopupSurface surface = GetPopupSurface(*this);
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(GetState() == STATE_NORMAL ? surface.row : surface.row_pressed);
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), PopupRowRadius(), flags);
  }
};
BEGIN_METADATA(ToastButton)
END_METADATA
}  // namespace

AuxSidebarToast::AuxSidebarToast() {
  auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kHorizontal,
      gfx::Insets::TLBR(0, kPopupInset + frame_metrics::RowTextInset(), 0, kPopupInset), kButtonGap));
  layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
  SetBorder(views::CreateEmptyBorder(ShadowMargin()));
  SetProperty(views::kViewIgnoredByLayoutKey, true);
  SetEventTargeter(std::make_unique<views::ViewTargeter>(this));
  // The layer slides and fades, and blurs the list under the pane.
  SetPaintToLayer();
  layer()->SetFillsBoundsOpaquely(false);
  label_ = AddChildView(std::make_unique<views::Label>(
      std::u16string(), views::style::CONTEXT_LABEL, views::style::STYLE_PRIMARY));
  label_->SetHorizontalAlignment(gfx::ALIGN_TO_HEAD);
  label_->SetMultiLine(true);
  label_->SetMaxLines(kMaxLines);
  label_->SetElideBehavior(gfx::ELIDE_TAIL);
  label_->SetAutoColorReadabilityEnabled(false);
  label_->SetSubpixelRenderingEnabled(false);
  label_->GetViewAccessibility().SetRole(ax::mojom::Role::kStatus);
  layout->SetFlexForView(label_, 1);
  undo_ = AddChildView(std::make_unique<ToastButton>(
      base::BindRepeating(
          [](AuxSidebarToast* toast) {
            // The note's owner puts it away as its change is taken back.
            auto undo = toast->on_undo_;
            if (undo) undo.Run();
          },
          base::Unretained(this)),
      l10n_util::GetStringUTF16(IDS_AUX_ORG_UNDO)));
  SetVisible(false);
}

AuxSidebarToast::~AuxSidebarToast() = default;

void AuxSidebarToast::Show(const void* owner, const std::u16string& message,
                           base::RepeatingClosure undo, const std::u16string& action) {
  owner_ = owner;
  on_undo_ = std::move(undo);
  label_->SetText(message);
  undo_->SetText(action.empty() ? l10n_util::GetStringUTF16(IDS_AUX_ORG_UNDO) : action);
  undo_->SetVisible(!on_undo_.is_null());
  // A note coming while the last one slides out comes in afresh.
  if (!shown_) SetVisible(false);
  shown_ = true;
  Place();
  InvalidateLayout();
  label_->GetViewAccessibility().AnnouncePolitely(message);
  // Over the list and the Library, whichever shows.
  if (views::View* region = parent())
    region->ReorderChildView(this, region->children().size());
}

void AuxSidebarToast::Appear() {
  SetCanProcessEventsWithinSubtree(true);
  // Up into place and in; under Reduce Motion it only fades.
  gfx::Transform below;
  if (!gfx::Animation::PrefersReducedMotion()) below.Translate(0, kSlide);
  layer()->GetAnimator()->StopAnimating();
  layer()->SetTransform(below);
  layer()->SetOpacity(0.f);
  ui::ScopedLayerAnimationSettings slide(layer()->GetAnimator());
  slide.SetTransitionDuration(kSlideIn);
  slide.SetTweenType(gfx::Tween::EASE_OUT);
  layer()->SetTransform(gfx::Transform());
  layer()->SetOpacity(1.f);
}

void AuxSidebarToast::Hide(const void* owner) {
  if (!shown_ || owner_ != owner) return;
  shown_ = false;
  owner_ = nullptr;
  on_undo_.Reset();
  if (!GetVisible()) return;
  ui::ScopedLayerAnimationSettings slide(layer()->GetAnimator());
  slide.SetTransitionDuration(kSlideOut);
  slide.SetTweenType(gfx::Tween::EASE_IN);
  slide.SetPreemptionStrategy(ui::LayerAnimator::IMMEDIATELY_ANIMATE_TO_NEW_TARGET);
  gfx::Transform below;
  if (!gfx::Animation::PrefersReducedMotion()) below.Translate(0, kSlide);
  layer()->SetTransform(below);
  layer()->SetOpacity(0.f);
  // Out of reach at once; gone from view when the slide ends.
  SetCanProcessEventsWithinSubtree(false);
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
      FROM_HERE,
      base::BindOnce(
          [](base::WeakPtr<AuxSidebarToast> toast) {
            if (toast && !toast->shown_) toast->SetVisible(false);
          },
          weak_.GetWeakPtr()),
      kSlideOut);
}

bool AuxSidebarToast::CanShow() const {
  const views::View* region = parent();
  return region && region->IsDrawn() && region->width() >= kNarrowest;
}

void AuxSidebarToast::ShowPassing(const std::u16string& message) {
  Show(&passing_, message, base::RepeatingClosure());
  passing_.Start(FROM_HERE, kPassing,
                 base::BindOnce([](AuxSidebarToast* toast) { toast->Hide(&toast->passing_); },
                                base::Unretained(this)));
}

void AuxSidebarToast::SetFloor(int floor) {
  floor_ = floor;
  if (shown_) Place();
}

void AuxSidebarToast::Place() {
  views::View* region = parent();
  if (!region) return;
  // The collapsed strip has no room for the pane; a sidebar widened again
  // brings it back in.
  if (region->width() < kNarrowest) {
    SetVisible(false);
    return;
  }
  const int width = std::max(0, region->width() - 2 * frame_metrics::Gutter());
  // A second line grows the pane upward, from the same foot.
  int text_width = width - 2 * kPopupInset - frame_metrics::RowTextInset();
  if (undo_->GetVisible()) text_width -= undo_->GetPreferredSize().width() + kButtonGap;
  const int height = PaneHeight() + std::max(0, label_->GetHeightForWidth(std::max(0, text_width)) -
                                                    label_->GetLineHeight());
  gfx::Rect pane(frame_metrics::Gutter(), floor_ - kFloorGap - height, width, height);
  pane.Inset(-ShadowMargin());
  SetBoundsRect(pane);
  BlurBehindPopupSurface(*layer(), gfx::RectF(Pane()), GetPopupSurface(*this));
  if (!GetVisible()) {
    SetVisible(true);
    Appear();
  }
}

gfx::Rect AuxSidebarToast::Pane() const {
  return GetContentsBounds();
}

void AuxSidebarToast::OnThemeChanged() {
  views::View::OnThemeChanged();
  const PopupSurface surface = GetPopupSurface(*this);
  label_->SetEnabledColor(surface.text);
  BlurBehindPopupSurface(*layer(), gfx::RectF(Pane()), surface);
  SchedulePaint();
}

void AuxSidebarToast::OnPaintBackground(gfx::Canvas* canvas) {
  const PopupSurface surface = GetPopupSurface(*this);
  const gfx::RectF pane(Pane());
  PaintPopupSurfaceShadow(canvas, pane, surface);
  PaintPopupSurface(canvas, pane, surface);
}

bool AuxSidebarToast::DoesIntersectRect(const views::View* target,
                                        const gfx::Rect& rect) const {
  // The shadow's margin reaches over the rows around it; only the pane takes
  // the pointer.
  return Pane().Intersects(rect);
}

BEGIN_METADATA(AuxSidebarToast)
END_METADATA
}  // namespace aux
