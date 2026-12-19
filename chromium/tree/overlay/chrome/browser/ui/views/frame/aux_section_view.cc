// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/frame/aux_section_view.h"

#include <algorithm>
#include <memory>
#include <utility>

#include "base/time/time.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "chrome/browser/ui/views/frame/aux_tab_expand_chevron_view.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/color/color_provider_key.h"
#include "ui/compositor/layer.h"
#include "ui/compositor/layer_animator.h"
#include "ui/compositor/scoped_layer_animation_settings.h"
#include "ui/events/event.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/size.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/label.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

constexpr int kHeaderHeight = 28;
constexpr int kHeaderPaddingV = 2;
constexpr int kHeaderPaddingH = 8;
constexpr int kHeaderRadius = 8;
constexpr int kNormalFontSize = 13;
constexpr int kEmphasizedFontSize = 14;
constexpr SkAlpha kNormalAlpha = 0x73;
constexpr SkAlpha kEmphasizedAlpha = 0xA6;
constexpr SkAlpha kHoverFillAlpha = 0x14;
// How long a header's actions take to come and go with the pointer.
constexpr base::TimeDelta kAccessoryFadeDuration = base::Milliseconds(150);

// The sidebar's ink at `alpha`, near-black on light and near-white on dark.
SkColor HeaderInk(const views::View& view, SkAlpha alpha) {
  const bool dark = view.GetWidget()->GetColorMode() ==
                    ui::ColorProviderKey::ColorMode::kDark;
  return SidebarInk(view, dark ? SkColorSetARGB(alpha, 0xFA, 0xFA, 0xFA)
                               : SkColorSetARGB(alpha, 0x0A, 0x0A, 0x0A));
}

}  // namespace

class AuxSectionHeaderButton final : public views::Button,
                                     public views::FocusChangeListener {
  METADATA_HEADER(AuxSectionHeaderButton, views::Button)

 public:
  AuxSectionHeaderButton(std::u16string title,
                         bool disclosure,
                         base::RepeatingClosure primary,
                         base::RepeatingClosure secondary,
                         std::unique_ptr<views::View> accessory)
      : views::Button(base::BindRepeating(&AuxSectionHeaderButton::RunPrimary,
                                          base::Unretained(this))),
        primary_(std::move(primary)),
        secondary_(std::move(secondary)),
        has_disclosure_(disclosure) {
    SetNotifyEnterExitOnChild(true);
    // A disabled view disables everything in it, so a header with no action
    // of its own stays enabled for its accessory's buttons.
    SetEnabled(!primary_.is_null() || accessory != nullptr);
    if (!primary_) {
      SetFocusBehavior(FocusBehavior::NEVER);
    }
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(),
                                                  kHeaderRadius);

    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal,
        gfx::Insets::VH(kHeaderPaddingV, kHeaderPaddingH), 0));
    layout->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kCenter);

    label_ = AddChildView(std::make_unique<views::Label>());
    label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    label_->SetElideBehavior(gfx::FADE_TAIL);
    label_->SetAutoColorReadabilityEnabled(false);
    label_->SetBackgroundColor(SK_ColorTRANSPARENT);
    label_->SetSubpixelRenderingEnabled(false);
    label_->SetCanProcessEventsWithinSubtree(false);
    layout->SetFlexForView(label_, 1);

    controls_ = AddChildView(std::make_unique<views::View>());
    auto* controls_layout =
        controls_->SetLayoutManager(std::make_unique<views::BoxLayout>(
            views::BoxLayout::Orientation::kHorizontal, gfx::Insets(), 0));
    controls_layout->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kCenter);

    if (accessory) {
      accessory_ = controls_->AddChildView(std::move(accessory));
      accessory_->SetPaintToLayer();
      accessory_->layer()->SetFillsBoundsOpaquely(false);
      accessory_->layer()->SetOpacity(0.0f);
    }

    if (has_disclosure_) {
      chevron_ = controls_->AddChildView(
          std::make_unique<AuxTabExpandChevronView>(
              true, AuxTabExpandChevronView::Foreground::kMuted));
      chevron_->SetVisible(false);
    }

    SetTitle(std::move(title));
    ApplyFont();
    ApplyColor();
    UpdateControls();
  }

  ~AuxSectionHeaderButton() override {
    if (focus_manager_) {
      focus_manager_->RemoveFocusChangeListener(this);
      focus_manager_ = nullptr;
    }
  }

  void SetSectionContext(AuxSectionView::Context callback) {
    section_context_ = std::move(callback);
  }

  void SetTitle(std::u16string title);

  void SetDisclosureOpen(bool open, bool animate) {
    if (!has_disclosure_) {
      return;
    }
    if (open) {
      GetViewAccessibility().SetIsExpanded();
    } else {
      GetViewAccessibility().SetIsCollapsed();
    }
    if (chevron_) {
      chevron_->SetExpanded(open, animate);
    }
  }

  void SetAlwaysShowDisclosure(bool always_show) {
    if (always_show_disclosure_ == always_show) {
      return;
    }
    always_show_disclosure_ = always_show;
    UpdateControls();
  }

  void SetHeaderAccessoryHeld(bool held) {
    if (accessory_held_ == held) {
      return;
    }
    accessory_held_ = held;
    UpdateControls();
  }

  void SetEmphasized(bool emphasized) {
    if (emphasized_ == emphasized) {
      return;
    }
    emphasized_ = emphasized;
    ApplyFont();
    ApplyColor();
  }

  // views::Button:
  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override {
    gfx::Size size = views::Button::CalculatePreferredSize(available_size);
    size.set_height(kHeaderHeight);
    return size;
  }

  bool OnMousePressed(const ui::MouseEvent& event) override {
    if (event.IsOnlyRightMouseButton()) {
      // Either action may remove this header; each runs from a copy.
      if (section_context_) {
        auto callback = section_context_;
        callback.Run(this, event);
        return true;
      }
      if (secondary_) {
        auto callback = secondary_;
        callback.Run();
        return true;
      }
    }
    return views::Button::OnMousePressed(event);
  }

  void AddedToWidget() override {
    views::Button::AddedToWidget();
    if (auto* fm = GetFocusManager(); fm && fm != focus_manager_) {
      if (focus_manager_) {
        focus_manager_->RemoveFocusChangeListener(this);
      }
      focus_manager_ = fm;
      focus_manager_->AddFocusChangeListener(this);
    }
    ApplyColor();
    UpdateControls();
  }

  void RemovedFromWidget() override {
    if (focus_manager_) {
      focus_manager_->RemoveFocusChangeListener(this);
      focus_manager_ = nullptr;
    }
    views::Button::RemovedFromWidget();
  }

  void OnThemeChanged() override {
    views::Button::OnThemeChanged();
    ApplyColor();
  }

  void OnPaintBackground(gfx::Canvas* canvas) override {
    if (!primary_ ||
        (GetState() != STATE_HOVERED && GetState() != STATE_PRESSED)) {
      return;
    }
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(HeaderInk(*this, kHoverFillAlpha));
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), kHeaderRadius, flags);
  }

  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    UpdateControls();
  }

  // views::FocusChangeListener:
  void OnWillChangeFocus(views::View* /*focused_before*/,
                         views::View* /*focused_now*/) override {}

  void OnDidChangeFocus(views::View* /*focused_before*/,
                        views::View* /*focused_now*/) override {
    UpdateControls();
  }

 private:
  void RunPrimary() {
    if (primary_) {
      primary_.Run();
    }
  }

  void ApplyFont() {
    const gfx::FontList base_font;
    const int target_size = emphasized_ ? kEmphasizedFontSize : kNormalFontSize;
    const gfx::Font::Weight weight = emphasized_
                                         ? gfx::Font::Weight::SEMIBOLD
                                         : gfx::Font::Weight::MEDIUM;
    label_->SetFontList(base_font.Derive(
        target_size - base_font.GetFontSize(), gfx::Font::NORMAL, weight));
  }

  void ApplyColor() {
    if (!GetWidget()) {
      return;
    }
    label_->SetEnabledColor(
        HeaderInk(*this, emphasized_ ? kEmphasizedAlpha : kNormalAlpha));
  }

  bool HasAccessoryFocus() const {
    if (!accessory_ || !focus_manager_) {
      return false;
    }
    const views::View* focused = focus_manager_->GetFocusedView();
    return focused && accessory_->Contains(focused);
  }

  void UpdateControls() {
    const bool hovered =
        GetState() == STATE_HOVERED || GetState() == STATE_PRESSED;
    const bool show_accessory =
        hovered || accessory_held_ || HasAccessoryFocus();
    if (accessory_ && accessory_->layer()) {
      const float target_opacity = show_accessory ? 1.0f : 0.0f;
      if (accessory_->layer()->GetTargetOpacity() != target_opacity) {
        if (GetWidget() && gfx::Animation::ShouldRenderRichAnimation() &&
            !gfx::Animation::PrefersReducedMotion()) {
          ui::ScopedLayerAnimationSettings settings(
              accessory_->layer()->GetAnimator());
          settings.SetTransitionDuration(kAccessoryFadeDuration);
          settings.SetTweenType(gfx::Tween::EASE_OUT);
          settings.SetPreemptionStrategy(
              ui::LayerAnimator::IMMEDIATELY_ANIMATE_TO_NEW_TARGET);
          accessory_->layer()->SetOpacity(target_opacity);
        } else {
          accessory_->layer()->SetOpacity(target_opacity);
        }
      }
    }
    if (chevron_) {
      chevron_->SetVisible(always_show_disclosure_ || hovered);
    }
  }

  base::RepeatingClosure primary_;
  base::RepeatingClosure secondary_;
  AuxSectionView::Context section_context_;
  const bool has_disclosure_;
  bool always_show_disclosure_ = false;
  bool accessory_held_ = false;
  bool emphasized_ = false;
  raw_ptr<views::Label> label_ = nullptr;
  raw_ptr<views::View> controls_ = nullptr;
  raw_ptr<views::View> accessory_ = nullptr;
  raw_ptr<AuxTabExpandChevronView> chevron_ = nullptr;
  raw_ptr<views::FocusManager> focus_manager_ = nullptr;
};

void AuxSectionHeaderButton::SetTitle(std::u16string title) {
  GetViewAccessibility().SetName(title);
  label_->SetText(std::move(title));
}

BEGIN_METADATA(AuxSectionHeaderButton)
END_METADATA

// Stacks a section's rows, which owners add after construction, full width
// and top to bottom. A row that changes size, or shows or hides, changes the
// section's size too.
class AuxSectionContents final : public views::View {
  METADATA_HEADER(AuxSectionContents, views::View)

 public:
  AuxSectionContents() {
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical));
    layout->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kStretch);
    layout->SetCollapseMarginsSpacing(true);
  }

  // views::View:
  void ChildPreferredSizeChanged(views::View* child) override {
    PreferredSizeChanged();
  }
  void ChildVisibilityChanged(views::View* child) override {
    PreferredSizeChanged();
  }
};

BEGIN_METADATA(AuxSectionContents)
END_METADATA

AuxSectionView::AuxSectionView(std::u16string title,
                               bool disclosure,
                               base::RepeatingClosure primary,
                               gfx::Insets section_insets,
                               base::RepeatingClosure secondary,
                               std::unique_ptr<views::View> accessory,
                               int content_top_margin) {
  auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kVertical, section_insets, 0));
  layout->set_cross_axis_alignment(
      views::BoxLayout::CrossAxisAlignment::kStretch);
  layout->SetCollapseMarginsSpacing(true);

  header_ = AddChildView(std::make_unique<AuxSectionHeaderButton>(
      std::move(title), disclosure, std::move(primary), std::move(secondary),
      std::move(accessory)));
  header_->SetProperty(views::kMarginsKey,
                       gfx::Insets::VH(0, frame_metrics::Gutter()));

  contents_ = AddChildView(std::make_unique<AuxSectionContents>());
  if (content_top_margin > 0) {
    contents_->SetProperty(views::kMarginsKey,
                           gfx::Insets::TLBR(content_top_margin, 0, 0, 0));
  }
}

AuxSectionView::~AuxSectionView() = default;

void AuxSectionView::SetSectionContext(Context callback) {
  header_->SetSectionContext(std::move(callback));
}

views::Button* AuxSectionView::header_button() const {
  return header_;
}

void AuxSectionView::SetDisclosureOpen(bool open, bool animate) {
  header_->SetDisclosureOpen(open, animate);
}

void AuxSectionView::SetAlwaysShowDisclosure(bool always_show) {
  header_->SetAlwaysShowDisclosure(always_show);
}

void AuxSectionView::SetHeaderAccessoryHeld(bool held) {
  header_->SetHeaderAccessoryHeld(held);
}

void AuxSectionView::SetTitle(std::u16string title) {
  header_->SetTitle(std::move(title));
}

void AuxSectionView::SetEmphasized(bool emphasized) {
  header_->SetEmphasized(emphasized);
}

BEGIN_METADATA(AuxSectionView)
END_METADATA

}  // namespace aux
