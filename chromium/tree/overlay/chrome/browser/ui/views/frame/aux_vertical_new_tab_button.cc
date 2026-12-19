// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_vertical_new_tab_button.h"

#include <memory>
#include <utility>

#include "base/functional/bind.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/ui/actions/chrome_action_id.h"
#include "chrome/browser/ui/browser_actions.h"
#include "chrome/browser/ui/browser_element_identifiers.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/grit/generated_resources.h"
#include "ui/actions/actions.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/color/color_provider_key.h"
#include "ui/gfx/aux_continuous_corners.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/font.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/rounded_corners_f.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/text_constants.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/actions/action_view_controller.h"
#include "ui/views/animation/ink_drop.h"
#include "ui/views/border.h"
#include "ui/views/controls/button/label_button.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/layout/flex_layout.h"
#include "ui/views/layout/flex_layout_types.h"
#include "ui/views/style/typography.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

#include "chrome/browser/ui/views/frame/aux_vertical_new_tab_icon.inc"

// The row: one sidebar row high, with a 16 pt glyph slot holding a 12 pt plus.
constexpr int kRowVerticalInset = 6;
constexpr int kRowHorizontalInset = 8;
constexpr int kGlyphSlot = 16;
constexpr int kGlyphSize = 12;
constexpr int kIconLabelGap = 8;
constexpr int kShortcutTrailingInset = 4;
constexpr int kRowFontSizeDelta = 2;
constexpr float kCornerRadius = 8.f;

// Sidebar ink: one quiet tint of the text colour for the label, glyph,
// shortcut and the hover and pressed fill.
constexpr SkColor kLightInk = SkColorSetRGB(0x0a, 0x0a, 0x0a);
constexpr SkColor kDarkInk = SkColorSetRGB(0xfa, 0xfa, 0xfa);
constexpr SkAlpha kLabelAlpha = 0x8c;
constexpr SkAlpha kShortcutAlpha = 0x99;
constexpr SkAlpha kFillAlpha = 0x14;

bool IsDark(const views::View& view) {
  const views::Widget* widget = view.GetWidget();
  return widget &&
         widget->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
}

SkColor Ink(const views::View& view, SkAlpha alpha) {
  return SkColorSetA(IsDark(view) ? kDarkInk : kLightInk, alpha);
}

gfx::RoundedCornersF CornersForMode(AuxVerticalNewTabButton::CornerMode mode) {
  switch (mode) {
    case AuxVerticalNewTabButton::CornerMode::kAll:
      return gfx::RoundedCornersF(kCornerRadius);
    case AuxVerticalNewTabButton::CornerMode::kBottomOnly:
      return gfx::RoundedCornersF(0, 0, kCornerRadius, kCornerRadius);
    case AuxVerticalNewTabButton::CornerMode::kTopOnly:
      return gfx::RoundedCornersF(kCornerRadius, kCornerRadius, 0, 0);
  }
}

}  // namespace

// Keeps the row's own glyph when the New Tab action changes: the text, the
// tooltip and visibility follow the action, and the row stays enabled.
class AuxVerticalNewTabActionInterface final
    : public views::LabelButtonActionViewInterface {
 public:
  explicit AuxVerticalNewTabActionInterface(AuxVerticalNewTabButton* button)
      : views::LabelButtonActionViewInterface(button), button_(button) {}

  // Skips the label button's image update: the row keeps its own plus.
  void ActionItemChangedImpl(actions::ActionItem* action_item) override {
    views::ButtonActionViewInterface::ActionItemChangedImpl(action_item);
    button_->SetText(action_item->GetText());
    button_->SetEnabled(true);
    button_->UpdateColors();
  }

  void InvokeActionImpl(actions::ActionItem* action_item) override {
    base::WeakPtr<AuxVerticalNewTabButton> button =
        button_->weak_factory_.GetWeakPtr();
    button_->before_invoke_.Notify();
    if (!button) {
      return;
    }
    views::LabelButtonActionViewInterface::InvokeActionImpl(action_item);
  }

 private:
  raw_ptr<AuxVerticalNewTabButton> button_;
};

AuxVerticalNewTabButton::AuxVerticalNewTabButton(
    BrowserWindowInterface& browser)
    : views::LabelButton(PressedCallback(),
                         l10n_util::GetStringUTF16(IDS_AUX_NEW_TAB)) {
  SetProperty(views::kElementIdentifierKey, kNewTabButtonElementId);
  SetHorizontalAlignment(gfx::ALIGN_LEFT);
  SetImageCentered(false);
  SetImageLabelSpacing(kIconLabelGap);
  SetMinSize(gfx::Size(0, frame_metrics::RowHeight()));
  SetBorder(views::CreateEmptyBorder(
      gfx::Insets::VH(kRowVerticalInset, kRowHorizontalInset)));
  SetAnimateOnStateChange(false);
  views::InkDrop::Get(this)->SetMode(views::InkDropHost::InkDropMode::OFF);

  layout_ = SetLayoutManager(std::make_unique<views::FlexLayout>());
  layout_->SetOrientation(views::LayoutOrientation::kHorizontal)
      .SetMainAxisAlignment(views::LayoutAlignment::kStart)
      .SetIgnoreDefaultMainAxisMargins(true)
      .SetDefault(views::kCrossAxisAlignmentKey,
                  views::LayoutAlignment::kCenter);

  image_container_view()->SetPreferredSize(gfx::Size(kGlyphSlot, kGlyphSlot));
  image_container_view()->SetProperty(
      views::kMarginsKey, gfx::Insets::TLBR(0, 0, 0, kIconLabelGap));
  if (auto* image = views::AsViewClass<views::ImageView>(image_container_view())) {
    image->SetImageSize(gfx::Size(kGlyphSize, kGlyphSize));
  }

  const gfx::FontList& base_font = label()->font_list();
  label()->SetFontList(base_font.Derive(kRowFontSizeDelta,
                                        base_font.GetFontStyle(),
                                        gfx::Font::Weight::NORMAL));
  label()->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  label()->SetElideBehavior(gfx::FADE_TAIL);
  label()->SetAutoColorReadabilityEnabled(false);
  label()->SetSubpixelRenderingEnabled(false);
  label()->SetBackgroundColor(SK_ColorTRANSPARENT);
  label()->SetProperty(
      views::kFlexBehaviorKey,
      views::FlexSpecification(views::MinimumFlexSizeRule::kScaleToZero,
                               views::MaximumFlexSizeRule::kUnbounded));

  UpdateHighlightPath();
  UpdateColors();
  RebindBrowser(browser);
}

AuxVerticalNewTabButton::~AuxVerticalNewTabButton() = default;

void AuxVerticalNewTabButton::RebindBrowser(BrowserWindowInterface& browser) {
  weak_factory_.InvalidateWeakPtrs();
  action_controller_ = std::make_unique<views::ActionViewController>();
  actions::ActionItem* root = BrowserActions::From(&browser)->root_action_item();
  if (actions::ActionItem* item =
          actions::ActionManager::Get().FindAction(kActionNewTab, root)) {
    action_controller_->CreateActionViewRelationship(this,
                                                     item->GetAsWeakPtr());
  }
}

void AuxVerticalNewTabButton::SetCompact(bool compact) {
  if (compact_ == compact) {
    return;
  }
  compact_ = compact;
  label()->SetVisible(!compact_);
  SetHorizontalAlignment(compact_ ? gfx::ALIGN_CENTER : gfx::ALIGN_LEFT);
  SetImageCentered(compact_);
  SetImageLabelSpacing(compact_ ? 0 : kIconLabelGap);
  image_container_view()->SetProperty(
      views::kMarginsKey,
      gfx::Insets::TLBR(0, 0, 0, compact_ ? 0 : kIconLabelGap));
  layout_->SetMainAxisAlignment(compact_ ? views::LayoutAlignment::kCenter
                                         : views::LayoutAlignment::kStart);
  UpdateShortcutVisibility();
  PreferredSizeChanged();
}

void AuxVerticalNewTabButton::SetCornerMode(CornerMode mode) {
  if (corner_mode_ == mode) {
    return;
  }
  corner_mode_ = mode;
  UpdateHighlightPath();
  SchedulePaint();
}

void AuxVerticalNewTabButton::SetShortcutText(const std::u16string& text) {
  if (text.empty()) {
    if (shortcut_) {
      RemoveChildViewT(shortcut_.ExtractAsDangling());
    }
    return;
  }
  if (!shortcut_) {
    shortcut_ = AddChildView(
        std::make_unique<views::Label>(text, views::style::CONTEXT_LABEL));
    shortcut_->SetFontList(label()->font_list());
    shortcut_->SetHorizontalAlignment(gfx::ALIGN_CENTER);
    shortcut_->SetElideBehavior(gfx::ELIDE_TAIL);
    shortcut_->SetAutoColorReadabilityEnabled(false);
    shortcut_->SetSubpixelRenderingEnabled(false);
    shortcut_->SetCanProcessEventsWithinSubtree(false);
    shortcut_->SetProperty(
        views::kMarginsKey,
        gfx::Insets::TLBR(0, kIconLabelGap, 0, kShortcutTrailingInset));
    UpdateColors();
  } else {
    shortcut_->SetText(text);
  }
  UpdateShortcutVisibility();
}

base::CallbackListSubscription
AuxVerticalNewTabButton::AddBeforeInvokeCallback(
    base::RepeatingClosure callback) {
  return before_invoke_.Add(std::move(callback));
}

std::unique_ptr<views::ActionViewInterface>
AuxVerticalNewTabButton::GetActionViewInterface() {
  return std::make_unique<AuxVerticalNewTabActionInterface>(this);
}

void AuxVerticalNewTabButton::OnThemeChanged() {
  views::LabelButton::OnThemeChanged();
  UpdateColors();
}

void AuxVerticalNewTabButton::StateChanged(ButtonState old_state) {
  views::LabelButton::StateChanged(old_state);
  UpdateShortcutVisibility();
  SchedulePaint();
}

void AuxVerticalNewTabButton::PaintButtonContents(gfx::Canvas* canvas) {
  if (GetState() == STATE_HOVERED || GetState() == STATE_PRESSED) {
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(Ink(*this, kFillAlpha));
    canvas->DrawPath(gfx::ContinuousRoundRectPath(gfx::RectF(GetLocalBounds()),
                                                  CornersForMode(corner_mode_)),
                     flags);
  }
  views::LabelButton::PaintButtonContents(canvas);
}

gfx::Size AuxVerticalNewTabButton::CalculatePreferredSize(
    const views::SizeBounds& available_size) const {
  gfx::Size size = views::LabelButton::CalculatePreferredSize(available_size);
  size.set_height(frame_metrics::RowHeight());
  return size;
}

void AuxVerticalNewTabButton::UpdateColors() {
  // The ink follows the window's colour mode, so it waits for a widget;
  // OnThemeChanged applies it once the row is in one.
  if (!GetWidget()) {
    return;
  }
  const SkColor ink = Ink(*this, kLabelAlpha);
  SetEnabledTextColors(ink);
  SetTextColor(STATE_DISABLED, ink);
  SetImageModel(STATE_NORMAL,
                ui::ImageModel::FromVectorIcon(kNewTabPlusIcon, ink, kGlyphSize));
  if (shortcut_) {
    shortcut_->SetEnabledColor(Ink(*this, kShortcutAlpha));
  }
}

void AuxVerticalNewTabButton::UpdateShortcutVisibility() {
  if (!shortcut_) {
    return;
  }
  shortcut_->SetVisible(!compact_ && (GetState() == STATE_HOVERED ||
                                      GetState() == STATE_PRESSED));
}

void AuxVerticalNewTabButton::UpdateHighlightPath() {
  views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(),
                                                CornersForMode(corner_mode_));
}

BEGIN_METADATA(AuxVerticalNewTabButton)
END_METADATA

}  // namespace aux
