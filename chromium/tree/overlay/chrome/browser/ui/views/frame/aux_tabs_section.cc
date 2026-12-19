// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_tabs_section.h"

#include <algorithm>
#include <memory>
#include <string>
#include <utility>

#include "base/check.h"
#include "base/functional/bind.h"
#include "base/time/time.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "chrome/grit/generated_resources.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/color/color_provider_key.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/paint_throbber.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/animation/ink_drop.h"
#include "ui/views/animation/ink_drop_host.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/throbber.h"
#include "ui/views/layout/flex_layout.h"
#include "ui/views/style/typography.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

#include "chrome/browser/ui/views/frame/aux_tabs_header_icons.inc"

#include "chrome/browser/ui/views/frame/aux_tabs_action_icons.inc"

// An action is a 24px pill: a 16px glyph, then its caption when it has one,
// 4px from either edge and from each other.
constexpr int kActionHeight = 24;
constexpr int kActionIconSize = 16;
constexpr int kActionSpacing = 4;
constexpr int kActionFontSize = 12;
// The busy spinner is drawn 12px across inside the glyph's 16px place.
constexpr int kBusyDiameter = 12;

// The section's muted sidebar ink: the header caption's, so the actions read
// as part of it. Fills deepen the same ink under the pointer and on press.
constexpr SkColor kLightInk = SkColorSetRGB(0x0A, 0x0A, 0x0A);
constexpr SkColor kDarkInk = SkColorSetRGB(0xFA, 0xFA, 0xFA);
constexpr SkAlpha kCaptionAlpha = 0x73;
constexpr SkAlpha kHoverFillAlpha = 0x14;
constexpr SkAlpha kLightPressedFillAlpha = 0x1A;
constexpr SkAlpha kDarkPressedFillAlpha = 0x26;

bool IsDark(const views::View& view) {
  const views::Widget* widget = view.GetWidget();
  return widget &&
         widget->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
}

SkColor Ink(const views::View& view, SkAlpha light_alpha, SkAlpha dark_alpha) {
  const bool dark = IsDark(view);
  // The theme sees the intended opacity, so it can raise it where a custom
  // sidebar needs more contrast.
  return SidebarInk(view, dark ? SkColorSetA(kDarkInk, dark_alpha)
                               : SkColorSetA(kLightInk, light_alpha));
}

SkColor CaptionInk(const views::View& view) {
  return Ink(view, kCaptionAlpha, kCaptionAlpha);
}

// Spins in the caption's ink rather than the theme's accent, so work in
// progress stays as quiet as the header it sits in.
class MutedActionThrobber final : public views::Throbber {
  METADATA_HEADER(MutedActionThrobber, views::Throbber)

 public:
  MutedActionThrobber() : views::Throbber(kBusyDiameter) {
    SetPreferredSize(gfx::Size(kActionIconSize, kActionIconSize));
  }

  void Start() override {
    if (IsRunning()) {
      return;
    }
    start_time_ = base::TimeTicks::Now();
    views::Throbber::Start();
  }

  void OnPaint(gfx::Canvas* canvas) override {
    if (!IsRunning()) {
      return;
    }
    gfx::Rect bounds = GetContentsBounds();
    bounds.ClampToCenteredSize(gfx::Size(kBusyDiameter, kBusyDiameter));
    gfx::PaintThrobberSpinning(canvas, bounds, CaptionInk(*this),
                               base::TimeTicks::Now() - start_time_);
  }

 private:
  base::TimeTicks start_time_;
};

BEGIN_METADATA(MutedActionThrobber)
END_METADATA

}  // namespace

// One of the Tabs header's actions: a glyph, with a caption for Tidy.
class AuxTabsHeaderActionButton final : public views::Button {
  METADATA_HEADER(AuxTabsHeaderActionButton, views::Button)

 public:
  AuxTabsHeaderActionButton(const gfx::VectorIcon& icon,
                            std::u16string text,
                            base::RepeatingClosure action,
                            bool show_text)
      : views::Button(base::BindRepeating(&AuxTabsHeaderActionButton::Run,
                                          base::Unretained(this))),
        icon_(icon),
        action_(std::move(action)) {
    CHECK(action_);
    SetAnimateOnStateChange(false);
    SetHasInkDropActionOnClick(false);
    SetFocusBehavior(FocusBehavior::ALWAYS);
    SetTriggerableEventFlags(ui::EF_LEFT_MOUSE_BUTTON);
    SetNotifyEnterExitOnChild(true);
    SetTooltipText(text);
    GetViewAccessibility().SetName(text);

    auto* layout = SetLayoutManager(std::make_unique<views::FlexLayout>());
    layout->SetOrientation(views::LayoutOrientation::kHorizontal);
    layout->SetCrossAxisAlignment(views::LayoutAlignment::kCenter);
    layout->SetInteriorMargin(gfx::Insets::VH(0, kActionSpacing));
    layout->SetCollapseMargins(true);
    layout->SetDefault(views::kMarginsKey, gfx::Insets::VH(0, kActionSpacing));

    // The parts only draw: the button takes every event and shows its own
    // tooltip wherever the pointer is.
    image_ = AddChildView(std::make_unique<views::ImageView>());
    image_->SetCanProcessEventsWithinSubtree(false);
    image_->SetPreferredSize(gfx::Size(kActionIconSize, kActionIconSize));
    image_->SetImageSize(gfx::Size(kActionIconSize, kActionIconSize));
    throbber_ = AddChildView(std::make_unique<MutedActionThrobber>());
    throbber_->SetCanProcessEventsWithinSubtree(false);
    throbber_->SetVisible(false);
    label_ = AddChildView(
        std::make_unique<views::Label>(text, views::style::CONTEXT_LABEL));
    label_->SetCanProcessEventsWithinSubtree(false);
    label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    label_->SetElideBehavior(gfx::ELIDE_TAIL);
    label_->SetSubpixelRenderingEnabled(false);
    label_->SetAutoColorReadabilityEnabled(false);
    label_->SetBackgroundColor(SK_ColorTRANSPARENT);
    const gfx::FontList font = label_->font_list();
    label_->SetFontList(font.Derive(kActionFontSize - font.GetFontSize(),
                                    gfx::Font::NORMAL,
                                    gfx::Font::Weight::MEDIUM));
    label_->SetVisible(show_text);

    views::InkDrop::Get(this)->SetMode(views::InkDropHost::InkDropMode::OFF);
    views::InstallRoundRectHighlightPathGenerator(
        this, gfx::Insets(), frame_metrics::kControlRadius);
  }

  void SetBusy(bool busy) {
    image_->SetVisible(!busy);
    throbber_->SetVisible(busy);
    if (busy) {
      throbber_->Start();
    } else {
      throbber_->Stop();
    }
    SetEnabled(!busy);
    GetViewAccessibility().SetName(
        busy ? l10n_util::GetStringUTF16(IDS_AUX_ORGANIZING_TABS)
             : std::u16string(label_->GetText()));
    PreferredSizeChanged();
  }

  // views::Button:
  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override {
    const gfx::Size size =
        views::Button::CalculatePreferredSize(available_size);
    return gfx::Size(std::max(size.width(), kActionHeight), kActionHeight);
  }

  void ChildPreferredSizeChanged(views::View* child) override {
    PreferredSizeChanged();
  }

  void OnThemeChanged() override {
    views::Button::OnThemeChanged();
    const SkColor ink = CaptionInk(*this);
    image_->SetImage(
        ui::ImageModel::FromVectorIcon(*icon_, ink, kActionIconSize));
    label_->SetEnabledColor(ink);
  }

  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    SchedulePaint();
  }

  void OnPaintBackground(gfx::Canvas* canvas) override {
    SkColor fill;
    switch (GetState()) {
      case STATE_HOVERED:
        fill = Ink(*this, kHoverFillAlpha, kHoverFillAlpha);
        break;
      case STATE_PRESSED:
        fill = Ink(*this, kLightPressedFillAlpha, kDarkPressedFillAlpha);
        break;
      default:
        return;
    }
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(fill);
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()),
                          frame_metrics::kControlRadius, flags);
  }

 private:
  void Run() { action_.Run(); }

  const raw_ref<const gfx::VectorIcon> icon_;
  base::RepeatingClosure action_;
  raw_ptr<views::ImageView> image_ = nullptr;
  raw_ptr<MutedActionThrobber> throbber_ = nullptr;
  raw_ptr<views::Label> label_ = nullptr;
};

BEGIN_METADATA(AuxTabsHeaderActionButton)
END_METADATA

struct AuxTabsSection::Accessory {
  std::unique_ptr<views::View> view;
  raw_ptr<AuxTabsHeaderActionButton> tidy = nullptr;
};

AuxTabsSection::AuxTabsSection(Actions actions)
    : AuxTabsSection(MakeAccessory(std::move(actions))) {}

AuxTabsSection::AuxTabsSection(Accessory accessory)
    : AuxSectionView(l10n_util::GetStringUTF16(IDS_AUX_TABS),
                     /*disclosure=*/false,
                     /*primary=*/{},
                     gfx::Insets::TLBR(4, 0, 0, 0),
                     /*secondary=*/{},
                     std::move(accessory.view),
                     /*content_top_margin=*/2),
      tidy_(accessory.tidy) {}

AuxTabsSection::~AuxTabsSection() = default;

// static
AuxTabsSection::Accessory AuxTabsSection::MakeAccessory(Actions actions) {
  CHECK(actions.tidy);
  CHECK(actions.clear);
  CHECK(actions.new_folder);
  Accessory accessory;
  accessory.view = std::make_unique<views::View>();
  auto* layout =
      accessory.view->SetLayoutManager(std::make_unique<views::FlexLayout>());
  layout->SetOrientation(views::LayoutOrientation::kHorizontal);
  layout->SetCrossAxisAlignment(views::LayoutAlignment::kCenter);
  layout->SetDefault(views::kMarginsKey,
                     gfx::Insets::TLBR(0, 0, 0, kActionSpacing));

  accessory.tidy =
      accessory.view->AddChildView(std::make_unique<AuxTabsHeaderActionButton>(
          kTidyIcon, l10n_util::GetStringUTF16(IDS_AUX_TIDY),
          std::move(actions.tidy), /*show_text=*/true));
  accessory.tidy->SetTooltipText(
      l10n_util::GetStringUTF16(IDS_AUX_TIDY_TOOLTIP));
  accessory.view->AddChildView(std::make_unique<AuxTabsHeaderActionButton>(
      kTabsNewFolderIcon, l10n_util::GetStringUTF16(IDS_AUX_NEW_FOLDER),
      std::move(actions.new_folder), /*show_text=*/false));
  auto* clear =
      accessory.view->AddChildView(std::make_unique<AuxTabsHeaderActionButton>(
          kTabsClearIcon, l10n_util::GetStringUTF16(IDS_AUX_CLEAR),
          std::move(actions.clear), /*show_text=*/false));
  clear->SetProperty(views::kMarginsKey, gfx::Insets());
  return accessory;
}

views::Button* AuxTabsSection::tidy_button() const {
  return tidy_;
}

void AuxTabsSection::SetTidyBusy(bool busy) {
  tidy_->SetBusy(busy);
  // Work in progress keeps the actions in view until it ends.
  SetHeaderAccessoryHeld(busy);
}

BEGIN_METADATA(AuxTabsSection)
END_METADATA

}  // namespace aux
