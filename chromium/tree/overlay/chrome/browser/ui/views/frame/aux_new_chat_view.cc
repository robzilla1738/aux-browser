// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_new_chat_view.h"

#include <memory>
#include <utility>

#include "base/check.h"
#include "base/memory/raw_ptr.h"
#include "cc/paint/paint_flags.h"
#include "chrome/app/chrome_command_ids.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/aux_keyboard_shortcuts.h"
#include "chrome/browser/ui/browser.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/grit/generated_resources.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/color/color_provider_key.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/font.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/text_constants.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/border.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/button/label_button.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/layout/flex_layout.h"
#include "ui/views/layout/flex_layout_types.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

#include "chrome/browser/ui/views/frame/aux_new_chat_icon.inc"

constexpr int kRowVerticalInset = 6;
constexpr int kRowHorizontalInset = 8;
constexpr int kIconSize = 16;
constexpr int kIconLabelGap = 8;
constexpr int kRowFontSize = 14;
// The plain row is drawn like the sidebar's other rows; the open chat is a
// card with a slightly larger radius.
constexpr int kRowCornerRadius = 8;
constexpr int kCardCornerRadius = 10;
constexpr gfx::Insets kViewInsets = gfx::Insets::TLBR(1, 1, 0, 1);

constexpr SkColor kLightInk = SkColorSetRGB(0x0a, 0x0a, 0x0a);
constexpr SkColor kDarkInk = SkColorSetRGB(0xfa, 0xfa, 0xfa);
constexpr SkAlpha kRowTextAlpha = 0x8c;
constexpr SkAlpha kLightCardTextAlpha = 0xb8;
constexpr SkAlpha kDarkCardTextAlpha = 0xa6;
constexpr SkAlpha kFillAlpha = 0x14;
constexpr SkColor kLightCardFill = SK_ColorWHITE;

bool IsDark(const views::View& view) {
  const views::Widget* widget = view.GetWidget();
  return widget &&
         widget->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
}

SkColor Ink(bool dark, SkAlpha alpha) {
  return SkColorSetA(dark ? kDarkInk : kLightInk, alpha);
}

SkColor CardText(bool dark) {
  return Ink(dark, dark ? kDarkCardTextAlpha : kLightCardTextAlpha);
}

SkColor CardFill(bool dark) {
  return dark ? Ink(dark, kFillAlpha) : kLightCardFill;
}

gfx::FontList RowFont() {
  const gfx::FontList base;
  return base.Derive(kRowFontSize - base.GetFontSize(), gfx::Font::NORMAL,
                     gfx::Font::Weight::NORMAL);
}

void FillRow(gfx::Canvas* canvas, const views::View& view, int radius,
             SkColor color) {
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  flags.setColor(color);
  canvas->DrawRoundRect(gfx::RectF(view.GetLocalBounds()),
                        static_cast<float>(radius), flags);
}

// The New Chat shortcut of the window `view` sits in, if it has one.
bool NewChatShortcut(const views::View& view, ui::Accelerator* accelerator) {
  const views::Widget* widget = view.GetWidget();
  if (!widget) {
    return false;
  }
  const views::Widget* top = widget->GetTopLevelWidget();
  BrowserView* browser_view =
      top ? BrowserView::GetBrowserViewForNativeWindow(top->GetNativeWindow())
          : nullptr;
  return browser_view &&
         GetKeyboardShortcut(browser_view->browser()->GetProfile(),
                             IDC_AUX_OPEN_NEW_CHAT, accelerator);
}

// Keys show while the pointer is over the row and the window has a shortcut.
void ShowKeys(KeycapsView& keys, bool active) {
  ui::Accelerator accelerator;
  const bool show = active && NewChatShortcut(keys, &accelerator);
  if (show) {
    keys.SetKeys(accelerator);
  }
  keys.SetVisible(show);
}

bool IsActiveState(views::Button::ButtonState state) {
  return state == views::Button::STATE_HOVERED ||
         state == views::Button::STATE_PRESSED;
}

}  // namespace

class AuxNewChatNormalButton final : public views::LabelButton {
  METADATA_HEADER(AuxNewChatNormalButton, views::LabelButton)
 public:
  AuxNewChatNormalButton(base::RepeatingClosure callback,
                         const std::u16string& shortcut_help)
      : views::LabelButton(PressedCallback(std::move(callback))) {
    SetText(l10n_util::GetStringUTF16(IDS_AUX_NEW_CHAT));
    SetHorizontalAlignment(gfx::ALIGN_LEFT);
    SetImageLabelSpacing(kIconLabelGap);
    SetMinSize(gfx::Size(0, frame_metrics::RowHeight()));
    SetBorder(views::CreateEmptyBorder(
        gfx::Insets::VH(kRowVerticalInset, kRowHorizontalInset)));
    SetFocusBehavior(FocusBehavior::ALWAYS);
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(),
                                                  kRowCornerRadius);

    SetLayoutManager(std::make_unique<views::FlexLayout>())
        ->SetOrientation(views::LayoutOrientation::kHorizontal)
        .SetIgnoreDefaultMainAxisMargins(true)
        .SetDefault(views::kCrossAxisAlignmentKey,
                    views::LayoutAlignment::kCenter);

    // The icon keeps its place before the window's theme gives it a colour.
    static_cast<views::ImageView*>(image_container_view())
        ->SetImageSize(gfx::Size(kIconSize, kIconSize));
    image_container_view()->SetProperty(
        views::kMarginsKey, gfx::Insets::TLBR(0, 0, 0, kIconLabelGap));
    label()->SetFontList(RowFont());
    label()->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    label()->SetElideBehavior(gfx::FADE_TAIL);
    label()->SetAutoColorReadabilityEnabled(false);
    label()->SetSubpixelRenderingEnabled(false);
    label()->SetProperty(
        views::kFlexBehaviorKey,
        views::FlexSpecification(views::MinimumFlexSizeRule::kScaleToZero,
                                 views::MaximumFlexSizeRule::kUnbounded));

    keys_ = AddChildView(std::make_unique<KeycapsView>());
    keys_->SetProperty(views::kMarginsKey,
                       gfx::Insets::TLBR(0, kIconLabelGap, 0, 0));
    keys_->SetCanProcessEventsWithinSubtree(false);
    keys_->SetVisible(false);

    GetViewAccessibility().SetName(l10n_util::GetStringUTF16(IDS_AUX_NEW_CHAT));
    if (!shortcut_help.empty()) {
      GetViewAccessibility().SetDescription(
          shortcut_help, ax::mojom::DescriptionFrom::kAriaDescription);
    }
  }
  ~AuxNewChatNormalButton() override = default;

  void OnThemeChanged() override {
    views::LabelButton::OnThemeChanged();
    const SkColor ink = Ink(IsDark(*this), kRowTextAlpha);
    SetEnabledTextColors(ink);
    SetTextColor(STATE_DISABLED, ink);
    SetImageModel(STATE_NORMAL,
                  ui::ImageModel::FromVectorIcon(kNewChatIcon, ink, kIconSize));
    keys_->SetInk(ink);
  }

  void StateChanged(ButtonState old_state) override {
    views::LabelButton::StateChanged(old_state);
    ShowKeys(*keys_, IsActiveState(GetState()));
  }

  void OnPaintBackground(gfx::Canvas* canvas) override {
    if (IsActiveState(GetState())) {
      FillRow(canvas, *this, kRowCornerRadius, Ink(IsDark(*this), kFillAlpha));
    }
  }

 private:
  raw_ptr<KeycapsView> keys_ = nullptr;
};

BEGIN_METADATA(AuxNewChatNormalButton)
END_METADATA

class AuxNewChatButton final : public views::Button {
  METADATA_HEADER(AuxNewChatButton, views::Button)
 public:
  AuxNewChatButton(base::RepeatingClosure callback,
                   const std::u16string& shortcut_help)
      : views::Button(PressedCallback(std::move(callback))) {
    SetFocusBehavior(FocusBehavior::ALWAYS);
    SetNotifyEnterExitOnChild(true);
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(),
                                                  kCardCornerRadius);

    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal,
        gfx::Insets::VH(kRowVerticalInset, kRowHorizontalInset)));
    layout->set_cross_axis_alignment(views::LayoutAlignment::kCenter);

    icon_ = AddChildView(std::make_unique<views::ImageView>());
    icon_->SetImageSize(gfx::Size(kIconSize, kIconSize));
    icon_->SetPreferredSize(gfx::Size(kIconSize, kIconSize));
    icon_->SetCanProcessEventsWithinSubtree(false);
    icon_->SetProperty(views::kMarginsKey,
                       gfx::Insets::TLBR(0, 0, 0, kIconLabelGap));

    label_ = AddChildView(
        std::make_unique<views::Label>(l10n_util::GetStringUTF16(IDS_AUX_NEW_CHAT)));
    label_->SetFontList(RowFont());
    label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    label_->SetElideBehavior(gfx::FADE_TAIL);
    label_->SetAutoColorReadabilityEnabled(false);
    label_->SetSubpixelRenderingEnabled(false);
    label_->SetCanProcessEventsWithinSubtree(false);
    layout->SetFlexForView(label_, 1);

    keys_ = AddChildView(std::make_unique<KeycapsView>());
    keys_->SetProperty(views::kMarginsKey,
                       gfx::Insets::TLBR(0, kIconLabelGap, 0, 0));
    keys_->SetCanProcessEventsWithinSubtree(false);
    keys_->SetVisible(false);

    GetViewAccessibility().SetName(l10n_util::GetStringUTF16(IDS_AUX_NEW_CHAT));
    if (!shortcut_help.empty()) {
      GetViewAccessibility().SetDescription(
          shortcut_help, ax::mojom::DescriptionFrom::kAriaDescription);
    }
  }
  ~AuxNewChatButton() override = default;

  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override {
    return gfx::Size(0, frame_metrics::RowHeight());
  }

  void OnThemeChanged() override {
    views::Button::OnThemeChanged();
    const SkColor ink = CardText(IsDark(*this));
    icon_->SetImage(ui::ImageModel::FromVectorIcon(kNewChatIcon, ink, kIconSize));
    label_->SetEnabledColor(ink);
    keys_->SetInk(ink);
  }

  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    ShowKeys(*keys_, IsActiveState(GetState()));
  }

  void OnPaintBackground(gfx::Canvas* canvas) override {
    FillRow(canvas, *this, kCardCornerRadius, CardFill(IsDark(*this)));
  }

 private:
  raw_ptr<views::ImageView> icon_ = nullptr;
  raw_ptr<views::Label> label_ = nullptr;
  raw_ptr<KeycapsView> keys_ = nullptr;
};

BEGIN_METADATA(AuxNewChatButton)
END_METADATA

AuxNewChatView::AuxNewChatView(base::RepeatingClosure new_chat,
                               std::u16string shortcut_help) {
  CHECK(new_chat);
  SetLayoutManager(std::make_unique<views::BoxLayout>(
                       views::BoxLayout::Orientation::kVertical, kViewInsets))
      ->set_cross_axis_alignment(views::LayoutAlignment::kStretch);
  normal_ = AddChildView(
      std::make_unique<AuxNewChatNormalButton>(new_chat, shortcut_help));
  selected_ = AddChildView(
      std::make_unique<AuxNewChatButton>(std::move(new_chat), shortcut_help));
  selected_->SetVisible(false);
}

AuxNewChatView::~AuxNewChatView() = default;

void AuxNewChatView::SetRepresentedTab(std::optional<tabs::TabHandle> tab,
                                       bool active) {
  tab_ = tab;
  const bool show_selected = tab_.has_value() && active;
  selected_->SetVisible(show_selected);
  normal_->SetVisible(!show_selected);
}

BEGIN_METADATA(AuxNewChatView)
END_METADATA

}  // namespace aux
