// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_agent_tabs_bubble.h"

#include <algorithm>
#include <cmath>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/scoped_observation.h"
#include "base/strings/string_number_conversions.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tab_ui_helper.h"
#include "chrome/browser/ui/tabs/tab_enums.h"
#include "chrome/browser/ui/tabs/tab_group_features.h"
#include "chrome/browser/ui/tabs/tab_group_model.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "chrome/browser/ui/tabs/tab_strip_user_gesture_details.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/tabs/hovercard/hover_card_update_type.h"
#include "chrome/browser/ui/views/tabs/tab_strip.h"
#include "chrome/grit/generated_resources.h"
#include "components/favicon/content/content_favicon_driver.h"
#include "components/tab_groups/tab_group_id.h"
#include "components/tabs/public/tab_group.h"
#include "components/tabs/public/tab_interface.h"
#include "components/vector_icons/vector_icons.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider_key.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/font.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/insets_f.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/image/image.h"
#include "ui/gfx/range/range.h"
#include "ui/gfx/scoped_canvas.h"
#include "ui/gfx/text_constants.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/border.h"
#include "ui/views/bubble/bubble_border.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/button/image_button.h"
#include "ui/views/controls/button/image_button_factory.h"
#include "ui/views/controls/focus_ring.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/separator.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/layout/flex_layout.h"
#include "ui/views/layout/flex_layout_types.h"
#include "ui/views/view.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/widget.h"

namespace {

// clang-format off
// Agent window: a window with a sparkle; a tab: a globe.
constexpr gfx::PathElement kWindowSparklePath[] = {
    gfx::CANVAS_DIMENSIONS, 16.0f,
    gfx::MOVE_TO, 12.0f, 7.32999992f,
    gfx::CUBIC_TO, 12.3699999f, 7.32999992f, 12.6700001f, 7.63000011f, 12.6700001f, 8.0f,
    gfx::CUBIC_TO, 12.6700001f, 8.84000015f, 12.8500004f, 9.30000019f, 13.1099997f, 9.56000042f,
    gfx::CUBIC_TO, 13.3699999f, 9.81000042f, 13.8199997f, 10.0f, 14.6700001f, 10.0f,
    gfx::CUBIC_TO, 15.0299997f, 10.0f, 15.3299999f, 10.3000002f, 15.3299999f, 10.6700001f,
    gfx::CUBIC_TO, 15.3299999f, 11.0299997f, 15.0299997f, 11.3299999f, 14.6700001f, 11.3299999f,
    gfx::CUBIC_TO, 13.8199997f, 11.3299999f, 13.3699999f, 11.5200005f, 13.1099997f, 11.7799997f,
    gfx::CUBIC_TO, 12.8500004f, 12.0299997f, 12.6700001f, 12.4899998f, 12.6700001f, 13.3299999f,
    gfx::CUBIC_TO, 12.6700001f, 13.6999998f, 12.3699999f, 14.0f, 12.0f, 14.0f,
    gfx::CUBIC_TO, 11.6300001f, 14.0f, 11.3299999f, 13.6999998f, 11.3299999f, 13.3299999f,
    gfx::CUBIC_TO, 11.3299999f, 12.4899998f, 11.1499996f, 12.0299997f, 10.8900003f, 11.7799997f,
    gfx::CUBIC_TO, 10.6300001f, 11.5200005f, 10.1800003f, 11.3299999f, 9.32999992f, 11.3299999f,
    gfx::CUBIC_TO, 8.96000004f, 11.3299999f, 8.67000008f, 11.0299997f, 8.67000008f, 10.6700001f,
    gfx::CUBIC_TO, 8.67000008f, 10.3000002f, 8.96000004f, 10.0f, 9.32999992f, 10.0f,
    gfx::CUBIC_TO, 10.1800003f, 10.0f, 10.6300001f, 9.81000042f, 10.8900003f, 9.56000042f,
    gfx::CUBIC_TO, 11.1499996f, 9.30000019f, 11.3299999f, 8.84000015f, 11.3299999f, 8.0f,
    gfx::CUBIC_TO, 11.3299999f, 7.63000011f, 11.6300001f, 7.32999992f, 12.0f, 7.32999992f,
    gfx::CLOSE,
    gfx::MOVE_TO, 12.0f, 2.67000008f,
    gfx::CUBIC_TO, 13.4700003f, 2.67000008f, 14.6700001f, 3.8599999f, 14.6700001f, 5.32999992f,
    gfx::CUBIC_TO, 14.6700001f, 5.69999981f, 14.3699999f, 6.0f, 14.0f, 6.0f,
    gfx::CUBIC_TO, 13.6300001f, 6.0f, 13.3299999f, 5.69999981f, 13.3299999f, 5.32999992f,
    gfx::CUBIC_TO, 13.3299999f, 4.5999999f, 12.7399998f, 4.0f, 12.0f, 4.0f,
    gfx::H_LINE_TO, 4.0f,
    gfx::CUBIC_TO, 3.25999999f, 4.0f, 2.67000008f, 4.5999999f, 2.67000008f, 5.32999992f,
    gfx::V_LINE_TO, 10.6700001f,
    gfx::CUBIC_TO, 2.67000008f, 11.3999996f, 3.25999999f, 12.0f, 4.0f, 12.0f,
    gfx::H_LINE_TO, 6.67000008f,
    gfx::CUBIC_TO, 7.03000021f, 12.0f, 7.32999992f, 12.3000002f, 7.32999992f, 12.6700001f,
    gfx::CUBIC_TO, 7.32999992f, 13.0299997f, 7.03000021f, 13.3299999f, 6.67000008f, 13.3299999f,
    gfx::H_LINE_TO, 4.0f,
    gfx::CUBIC_TO, 2.52999997f, 13.3299999f, 1.33000004f, 12.1400003f, 1.33000004f, 10.6700001f,
    gfx::V_LINE_TO, 5.32999992f,
    gfx::CUBIC_TO, 1.33000004f, 3.8599999f, 2.52999997f, 2.67000008f, 4.0f, 2.67000008f,
    gfx::H_LINE_TO, 12.0f,
    gfx::CLOSE,
    gfx::MOVE_TO, 11.8299999f, 10.5f,
    gfx::CUBIC_TO, 11.7700005f, 10.5600004f, 11.71f, 10.6099997f, 11.6499996f, 10.6700001f,
    gfx::CUBIC_TO, 11.71f, 10.7200003f, 11.7700005f, 10.7700005f, 11.8299999f, 10.8299999f,
    gfx::CUBIC_TO, 11.8900003f, 10.8900003f, 11.9499998f, 10.96f, 12.0f, 11.0200005f,
    gfx::CUBIC_TO, 12.0500002f, 10.96f, 12.1099997f, 10.8900003f, 12.1700001f, 10.8299999f,
    gfx::CUBIC_TO, 12.2299995f, 10.7700005f, 12.29f, 10.7200003f, 12.3500004f, 10.6700001f,
    gfx::CUBIC_TO, 12.29f, 10.6099997f, 12.2299995f, 10.5600004f, 12.1700001f, 10.5f,
    gfx::CUBIC_TO, 12.1099997f, 10.4399996f, 12.0500002f, 10.3800001f, 12.0f, 10.3100004f,
    gfx::CUBIC_TO, 11.9499998f, 10.3800001f, 11.8900003f, 10.4399996f, 11.8299999f, 10.5f,
    gfx::CLOSE,
    gfx::MOVE_TO, 4.0f, 4.67000008f,
    gfx::CUBIC_TO, 4.36999989f, 4.67000008f, 4.67000008f, 4.96999979f, 4.67000008f, 5.32999992f,
    gfx::CUBIC_TO, 4.67000008f, 5.69999981f, 4.36999989f, 6.0f, 4.0f, 6.0f,
    gfx::CUBIC_TO, 3.63000011f, 6.0f, 3.32999992f, 5.69999981f, 3.32999992f, 5.32999992f,
    gfx::CUBIC_TO, 3.32999992f, 4.96999979f, 3.63000011f, 4.67000008f, 4.0f, 4.67000008f,
    gfx::CLOSE,
    gfx::MOVE_TO, 6.0f, 4.67000008f,
    gfx::CUBIC_TO, 6.36999989f, 4.67000008f, 6.67000008f, 4.96999979f, 6.67000008f, 5.32999992f,
    gfx::CUBIC_TO, 6.67000008f, 5.69999981f, 6.36999989f, 6.0f, 6.0f, 6.0f,
    gfx::CUBIC_TO, 5.63000011f, 6.0f, 5.32999992f, 5.69999981f, 5.32999992f, 5.32999992f,
    gfx::CUBIC_TO, 5.32999992f, 4.96999979f, 5.63000011f, 4.67000008f, 6.0f, 4.67000008f,
    gfx::CLOSE,
    gfx::MOVE_TO, 8.0f, 4.67000008f,
    gfx::CUBIC_TO, 8.36999989f, 4.67000008f, 8.67000008f, 4.96999979f, 8.67000008f, 5.32999992f,
    gfx::CUBIC_TO, 8.67000008f, 5.69999981f, 8.36999989f, 6.0f, 8.0f, 6.0f,
    gfx::CUBIC_TO, 7.63000011f, 6.0f, 7.32999992f, 5.69999981f, 7.32999992f, 5.32999992f,
    gfx::CUBIC_TO, 7.32999992f, 4.96999979f, 7.63000011f, 4.67000008f, 8.0f, 4.67000008f,
    gfx::CLOSE,
};
const gfx::VectorIconRep kWindowSparkleReps[] = {{kWindowSparklePath}};
const gfx::VectorIcon kWindowSparkleIcon(kWindowSparkleReps, 1, "kAuxWindowSparkleIcon");

constexpr gfx::PathElement kGlobePath[] = {
    gfx::CANVAS_DIMENSIONS, 16.0f,
    gfx::MOVE_TO, 8.0f, 0.5f,
    gfx::CUBIC_TO, 11.8900003f, 0.5f, 15.0900002f, 3.46000004f, 15.46f, 7.25f,
    gfx::H_LINE_TO, 15.5f,
    gfx::V_LINE_TO, 8.75f,
    gfx::H_LINE_TO, 15.46f,
    gfx::CUBIC_TO, 15.0900002f, 12.54f, 11.8900003f, 15.5f, 8.0f, 15.5f,
    gfx::CUBIC_TO, 4.11000013f, 15.5f, 0.910000026f, 12.54f, 0.540000021f, 8.75f,
    gfx::H_LINE_TO, 0.5f,
    gfx::V_LINE_TO, 7.25f,
    gfx::H_LINE_TO, 0.540000021f,
    gfx::CUBIC_TO, 0.910000026f, 3.46000004f, 4.11000013f, 0.5f, 8.0f, 0.5f,
    gfx::CLOSE,
    gfx::MOVE_TO, 6.13999987f, 8.75f,
    gfx::CUBIC_TO, 6.21000004f, 10.2399998f, 6.46999979f, 11.5500002f, 6.84000015f, 12.5f,
    gfx::CUBIC_TO, 7.05999994f, 13.0600004f, 7.30000019f, 13.46f, 7.53000021f, 13.71f,
    gfx::CUBIC_TO, 7.76000023f, 13.96f, 7.92000008f, 14.0f, 8.0f, 14.0f,
    gfx::CUBIC_TO, 8.07999992f, 14.0f, 8.23999977f, 13.96f, 8.47000027f, 13.71f,
    gfx::CUBIC_TO, 8.69999981f, 13.46f, 8.93999958f, 13.0600004f, 9.15999985f, 12.5f,
    gfx::CUBIC_TO, 9.52999973f, 11.5500002f, 9.78999996f, 10.2399998f, 9.85999966f, 8.75f,
    gfx::H_LINE_TO, 6.13999987f,
    gfx::CLOSE,
    gfx::MOVE_TO, 2.04999995f, 8.75f,
    gfx::CUBIC_TO, 2.31999993f, 10.8999996f, 3.72000003f, 12.6999998f, 5.6500001f, 13.5200005f,
    gfx::CUBIC_TO, 5.57999992f, 13.3699999f, 5.51000023f, 13.21f, 5.44000006f, 13.04f,
    gfx::CUBIC_TO, 5.0f, 11.8900003f, 4.71000004f, 10.3900003f, 4.63999987f, 8.75f,
    gfx::H_LINE_TO, 2.04999995f,
    gfx::CLOSE,
    gfx::MOVE_TO, 11.3599997f, 8.75f,
    gfx::CUBIC_TO, 11.29f, 10.3900003f, 11.0f, 11.8900003f, 10.5600004f, 13.04f,
    gfx::CUBIC_TO, 10.4899998f, 13.21f, 10.4200001f, 13.3699999f, 10.3500004f, 13.5200005f,
    gfx::CUBIC_TO, 12.2799997f, 12.6999998f, 13.6800003f, 10.8999996f, 13.9499998f, 8.75f,
    gfx::H_LINE_TO, 11.3599997f,
    gfx::CLOSE,
    gfx::MOVE_TO, 5.6500001f, 2.48000002f,
    gfx::CUBIC_TO, 3.72000003f, 3.29999995f, 2.31999993f, 5.0999999f, 2.04999995f, 7.25f,
    gfx::H_LINE_TO, 4.63999987f,
    gfx::CUBIC_TO, 4.71000004f, 5.61000013f, 5.0f, 4.11000013f, 5.44000006f, 2.96000004f,
    gfx::CUBIC_TO, 5.51000023f, 2.78999996f, 5.57999992f, 2.63000011f, 5.6500001f, 2.48000002f,
    gfx::CLOSE,
    gfx::MOVE_TO, 8.0f, 2.0f,
    gfx::CUBIC_TO, 7.92000008f, 2.0f, 7.76000023f, 2.03999996f, 7.53000021f, 2.28999996f,
    gfx::CUBIC_TO, 7.30000019f, 2.53999996f, 7.05999994f, 2.94000006f, 6.84000015f, 3.5f,
    gfx::CUBIC_TO, 6.46999979f, 4.46000004f, 6.21000004f, 5.76000023f, 6.13999987f, 7.25f,
    gfx::H_LINE_TO, 9.85999966f,
    gfx::CUBIC_TO, 9.78999996f, 5.76000023f, 9.52999973f, 4.46000004f, 9.15999985f, 3.5f,
    gfx::CUBIC_TO, 8.93999958f, 2.94000006f, 8.69999981f, 2.53999996f, 8.47000027f, 2.28999996f,
    gfx::CUBIC_TO, 8.23999977f, 2.03999996f, 8.07999992f, 2.0f, 8.0f, 2.0f,
    gfx::CLOSE,
    gfx::MOVE_TO, 10.3500004f, 2.48000002f,
    gfx::CUBIC_TO, 10.4200001f, 2.63000011f, 10.4899998f, 2.78999996f, 10.5600004f, 2.96000004f,
    gfx::CUBIC_TO, 11.0f, 4.11000013f, 11.29f, 5.61000013f, 11.3599997f, 7.25f,
    gfx::H_LINE_TO, 13.9499998f,
    gfx::CUBIC_TO, 13.6800003f, 5.0999999f, 12.2799997f, 3.29999995f, 10.3500004f, 2.48000002f,
    gfx::CLOSE,
};
const gfx::VectorIconRep kGlobeReps[] = {{kGlobePath}};
const gfx::VectorIcon kGlobeIcon(kGlobeReps, 1, "kAuxGlobeIcon");
// clang-format on

// The indicator: a fixed 126 x 28 pill with its glyph, title and count.
constexpr int kButtonWidth = 126;
constexpr int kButtonHeight = 28;
constexpr int kButtonPadding = 6;
constexpr int kButtonRadius = 10;
constexpr int kCountWidth = 14;
constexpr int kCountHeight = 18;
constexpr int kIconSize = 16;

// The bubble: 225 wide, its rows one popup inset in from every edge.
constexpr int kBubbleWidth = 225;
constexpr int kRowWidth = kBubbleWidth - 2 * aux::kPopupInset;
constexpr int kRowHeight = aux::kPopupControlHeight;
constexpr int kRowPadding = 8;
constexpr int kCloseButtonSize = 22;

constexpr int kBodySize = 14;
constexpr int kBodyLineHeight = 20;
constexpr int kSmallSize = 12;
constexpr int kSmallLineHeight = 18;

// Every colour here is the window's ink at an alpha: near-black on light,
// near-white on dark, except the indicator's resting fill, a white wash that
// only light windows get.
constexpr SkColor kLightInk = SkColorSetRGB(0x0A, 0x0A, 0x0A);
constexpr SkColor kDarkInk = SkColorSetRGB(0xFA, 0xFA, 0xFA);

enum class AgentTabsColor {
  kText,           // Titles and rows.
  kSecondaryText,  // The subtitle and the indicator's count.
  kIcon,           // Glyphs and the indicator's title.
  kOutline,        // The indicator's hairline.
  kRestingFill,    // The indicator at rest on a light window.
  kPressedFill,    // The indicator while hovered or pressed.
  kRowHighlight,   // A hovered or focused row.
  kSeparator,      // Between the bubble's groups.
};

SkColor ResolveColor(const views::View* view, AgentTabsColor color) {
  const bool dark = [&] {
    const views::Widget* widget = view->GetWidget();
    return widget &&
           widget->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
  }();
  const SkColor ink = dark ? kDarkInk : kLightInk;
  switch (color) {
    case AgentTabsColor::kText:
      return SkColorSetA(ink, 0xD9);
    case AgentTabsColor::kSecondaryText:
      return SkColorSetA(ink, 0x73);
    case AgentTabsColor::kIcon:
      return SkColorSetA(ink, 0x8C);
    case AgentTabsColor::kOutline:
      return SkColorSetA(ink, dark ? 0x33 : 0x26);
    case AgentTabsColor::kRestingFill:
      return SkColorSetA(SK_ColorWHITE, 0x4D);
    case AgentTabsColor::kPressedFill:
      return SkColorSetA(ink, 0x14);
    case AgentTabsColor::kRowHighlight:
      return SkColorSetA(ink, dark ? 0x1A : 0x14);
    case AgentTabsColor::kSeparator:
      return SkColorSetA(ink, dark ? 0x26 : 0x1A);
  }
}

bool IsDark(const views::View* view) {
  const views::Widget* widget = view->GetWidget();
  return widget &&
         widget->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
}

// Rows light up while hovered or focused.
void PaintRowHighlight(const views::Button* row,
                       bool focused,
                       gfx::Canvas* canvas) {
  if (!row->GetColorProvider() || (!focused && !row->IsMouseHovered())) {
    return;
  }
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  flags.setColor(ResolveColor(row, AgentTabsColor::kRowHighlight));
  canvas->DrawRoundRect(gfx::RectF(row->GetLocalBounds()),
                        aux::PopupRowRadius(), flags);
}

class AgentTabsLabel : public views::Label {
  METADATA_HEADER(AgentTabsLabel, views::Label)

 public:
  AgentTabsLabel(const std::u16string& text, AgentTabsColor color)
      : views::Label(text), color_(color) {}

  void OnThemeChanged() override {
    views::Label::OnThemeChanged();
    SetEnabledColor(ResolveColor(this, color_));
  }

 private:
  const AgentTabsColor color_;
};

BEGIN_METADATA(AgentTabsLabel)
END_METADATA

std::unique_ptr<views::Label> MakeLabel(const std::u16string& text,
                                        int size,
                                        gfx::Font::Weight weight,
                                        int line_height,
                                        AgentTabsColor color) {
  auto label = std::make_unique<AgentTabsLabel>(text, color);
  label->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  const gfx::FontList& base = label->font_list();
  label->SetFontList(
      base.Derive(size - base.GetFontSize(), gfx::Font::NORMAL, weight));
  label->SetLineHeight(line_height);
  return label;
}

// A hairline between the bubble's groups, drawn on whole device pixels.
class AgentTabsSeparator : public views::Separator {
  METADATA_HEADER(AgentTabsSeparator, views::Separator)

 public:
  AgentTabsSeparator() {
    SetOrientation(Orientation::kHorizontal);
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, aux::kPopupInset)));
  }

  void OnPaint(gfx::Canvas* canvas) override {
    views::View::OnPaint(canvas);
    gfx::ScopedCanvas scoped(canvas);
    const gfx::Insets insets = GetInsets();
    const gfx::Rect bounds = GetContentsBounds();
    const float scale = canvas->UndoDeviceScaleFactor();
    // An inset edge rounds inward, a flush one outward.
    const int x = insets.left() == 0 ? std::floor(bounds.x() * scale)
                                     : std::ceil(bounds.x() * scale);
    const int y = insets.top() == 0 ? std::floor(bounds.y() * scale)
                                    : std::ceil(bounds.y() * scale);
    const int right = insets.right() == 0 ? std::ceil(bounds.right() * scale)
                                          : std::floor(bounds.right() * scale);
    const int bottom = insets.bottom() == 0
                           ? std::ceil(bounds.bottom() * scale)
                           : std::floor(bounds.bottom() * scale);
    canvas->FillRect(
        gfx::Rect(x, y, std::max(1, right - x), std::max(1, bottom - y)),
        ResolveColor(this, AgentTabsColor::kSeparator));
  }
};

BEGIN_METADATA(AgentTabsSeparator)
END_METADATA

// The window's bubbles, so a profile switch can wait until its own has gone.
struct AgentTabsBubbleOwner {
  base::WeakPtr<BrowserWindowInterface> browser;
  base::WeakPtr<views::Widget> widget;
};

std::vector<AgentTabsBubbleOwner>& AgentTabsBubbleOwners() {
  static base::NoDestructor<std::vector<AgentTabsBubbleOwner>> owners;
  std::erase_if(*owners, [](const AgentTabsBubbleOwner& owner) {
    return !owner.browser || !owner.widget;
  });
  return *owners;
}

// One agent tab: its favicon and title, and a close button while the row is
// hovered or holds focus.
class AgentTabsRow : public views::Button, public views::FocusChangeListener {
  METADATA_HEADER(AgentTabsRow, views::Button)

 public:
  AgentTabsRow(TabStripModel* model,
               base::WeakPtr<TabStrip> tab_strip,
               tabs::TabInterface* tab)
      : views::Button(base::BindRepeating(&AgentTabsRow::Activate,
                                          base::Unretained(this))),
        model_(model),
        tab_strip_(std::move(tab_strip)) {
    const int radius = aux::PopupRowRadius();
    SetFocusBehavior(FocusBehavior::ALWAYS);
    SetNotifyEnterExitOnChild(true);
    views::FocusRing::Install(this);
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(), radius);
    SetBorder(views::CreateEmptyBorder(gfx::Insets::TLBR(0, kRowPadding, 0, -1)));
    SetLayoutManager(std::make_unique<views::FlexLayout>())
        ->SetCrossAxisAlignment(views::LayoutAlignment::kCenter)
        .SetCollapseMargins(true);

    favicon_ = AddChildView(std::make_unique<views::ImageView>());
    favicon_->SetImageSize(gfx::Size(kIconSize, kIconSize));

    title_ = AddChildView(MakeLabel(std::u16string(), kBodySize,
                                    gfx::Font::Weight::NORMAL, kBodyLineHeight,
                                    AgentTabsColor::kText));
    title_->SetProperty(views::kMarginsKey,
                        gfx::Insets::VH(0, kRowPadding));
    title_->SetProperty(
        views::kFlexBehaviorKey,
        views::FlexSpecification(views::MinimumFlexSizeRule::kScaleToMinimum,
                                 views::MaximumFlexSizeRule::kUnbounded));

    close_ = AddChildView(views::CreateVectorImageButtonWithNativeTheme(
        base::BindRepeating(&AgentTabsRow::Close, base::Unretained(this)),
        vector_icons::kCloseIcon, kIconSize));
    close_->SetPreferredSize(gfx::Size(kCloseButtonSize, kCloseButtonSize));
    close_->SetProperty(views::kMarginsKey, gfx::Insets::VH(0, kRowPadding));
    close_->SetTooltipText(
        l10n_util::GetStringUTF16(IDS_AUX_AGENT_TABS_CLOSE_TAB));
    close_->GetViewAccessibility().SetName(
        l10n_util::GetStringUTF16(IDS_AUX_AGENT_TABS_CLOSE_TAB));
    close_->SetVisible(false);

    Update(tab);
  }

  ~AgentTabsRow() override = default;

  void Update(tabs::TabInterface* tab) {
    handle_ = tab->GetHandle();
    const favicon::ContentFaviconDriver* driver =
        favicon::ContentFaviconDriver::FromWebContents(tab->GetContents());
    const gfx::Image favicon = driver ? driver->GetFavicon() : gfx::Image();
    show_globe_ = favicon.IsEmpty();
    if (show_globe_) {
      // Until the row is in a window its colours are unknown; the theme
      // change that follows paints the globe.
      favicon_->SetImage(ui::ImageModel::FromVectorIcon(
          kGlobeIcon,
          GetColorProvider() ? ResolveColor(this, AgentTabsColor::kIcon)
                             : SK_ColorTRANSPARENT,
          kIconSize));
    } else {
      favicon_->SetImage(ui::ImageModel::FromImage(favicon));
    }
    const std::u16string title = TabUIHelper::From(tab)->GetTitle();
    title_->SetText(title);
    GetViewAccessibility().SetName(title);
  }

  // views::Button:
  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override {
    return gfx::Size(kRowWidth, kRowHeight);
  }

  void OnThemeChanged() override {
    views::Button::OnThemeChanged();
    const SkColor color = ResolveColor(this, AgentTabsColor::kIcon);
    if (show_globe_) {
      favicon_->SetImage(
          ui::ImageModel::FromVectorIcon(kGlobeIcon, color, kIconSize));
    }
    for (int state = STATE_NORMAL; state < STATE_COUNT; ++state) {
      close_->SetImageModel(
          static_cast<ButtonState>(state),
          ui::ImageModel::FromVectorIcon(vector_icons::kCloseIcon, color,
                                         kIconSize));
    }
  }

  void PaintButtonContents(gfx::Canvas* canvas) override {
    PaintRowHighlight(this, FocusWithin(), canvas);
  }

  const tabs::TabHandle& handle() const { return handle_; }

  // The pointer on a row shows the tab strip's hover card for its tab.
  void OnMouseEntered(const ui::MouseEvent& event) override {
    views::Button::OnMouseEntered(event);
    UpdateCloseButton();
    const std::optional<int> index = Index();
    if (index && tab_strip_) {
      tab_strip_->UpdateHoverCard(tab_strip_->tab_at(*index),
                                  HoverCardUpdateType::kHover);
    }
  }

  void OnMouseExited(const ui::MouseEvent& event) override {
    views::Button::OnMouseExited(event);
    UpdateCloseButton();
    if (tab_strip_) {
      tab_strip_->UpdateHoverCard(nullptr, HoverCardUpdateType::kHover);
    }
  }

  void AddedToWidget() override {
    views::Button::AddedToWidget();
    focus_observation_.Reset();
    if (views::FocusManager* focus_manager = GetFocusManager()) {
      focus_observation_.Observe(focus_manager);
    }
  }

  void RemovedFromWidget() override {
    focus_observation_.Reset();
    views::Button::RemovedFromWidget();
  }

  // views::FocusChangeListener:
  void OnDidChangeFocus(views::View* focused_before,
                        views::View* focused_now) override {
    UpdateCloseButton();
  }

 private:
  // The row or its close button has focus.
  bool FocusWithin() const {
    const views::FocusManager* focus_manager = GetFocusManager();
    return focus_manager && Contains(focus_manager->GetFocusedView());
  }

  void UpdateCloseButton() {
    close_->SetVisible(IsMouseHovered() || FocusWithin());
    SchedulePaint();
  }

  std::optional<int> Index() const {
    tabs::TabInterface* const tab = handle_.Get();
    if (!tab || !model_) {
      return std::nullopt;
    }
    const int index = model_->GetIndexOfTab(tab);
    if (index == TabStripModel::kNoTab) {
      return std::nullopt;
    }
    return index;
  }

  void Activate() {
    if (const std::optional<int> index = Index()) {
      model_->ActivateTabAt(
          *index, TabStripUserGestureDetails(
                      TabStripUserGestureDetails::GestureType::kNone));
    }
  }

  void Close() {
    if (const std::optional<int> index = Index()) {
      model_->CloseWebContentsAt(*index,
                                 TabCloseTypes::CLOSE_USER_GESTURE |
                                     TabCloseTypes::CLOSE_CREATE_HISTORICAL_TAB);
    }
  }

  const raw_ptr<TabStripModel> model_;
  const base::WeakPtr<TabStrip> tab_strip_;
  tabs::TabHandle handle_;
  bool show_globe_ = false;
  raw_ptr<views::ImageView> favicon_ = nullptr;
  raw_ptr<views::Label> title_ = nullptr;
  raw_ptr<views::ImageButton> close_ = nullptr;
  base::ScopedObservation<views::FocusManager, views::FocusChangeListener>
      focus_observation_{this};
};

BEGIN_METADATA(AgentTabsRow)
END_METADATA

// The bubble's one command row: Close all.
class AgentTabsCommandRow : public views::Button {
  METADATA_HEADER(AgentTabsCommandRow, views::Button)

 public:
  explicit AgentTabsCommandRow(PressedCallback callback)
      : views::Button(std::move(callback)) {
    const int radius = aux::PopupRowRadius();
    SetFocusBehavior(FocusBehavior::ALWAYS);
    SetNotifyEnterExitOnChild(true);
    views::FocusRing::Install(this);
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(), radius);
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, kRowPadding)));
    SetLayoutManager(std::make_unique<views::FlexLayout>())
        ->SetCrossAxisAlignment(views::LayoutAlignment::kCenter);
    AddChildView(MakeLabel(
        l10n_util::GetStringUTF16(IDS_AUX_AGENT_TABS_CLOSE_ALL), kBodySize,
        gfx::Font::Weight::NORMAL, kBodyLineHeight, AgentTabsColor::kText));
    GetViewAccessibility().SetName(
        l10n_util::GetStringUTF16(IDS_AUX_AGENT_TABS_CLOSE_ALL));
  }

  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override {
    return gfx::Size(kRowWidth, kRowHeight);
  }

  void PaintButtonContents(gfx::Canvas* canvas) override {
    PaintRowHighlight(this, HasFocus(), canvas);
  }

  void OnFocus() override {
    views::Button::OnFocus();
    SchedulePaint();
  }

  void OnBlur() override {
    views::Button::OnBlur();
    SchedulePaint();
  }
};

BEGIN_METADATA(AgentTabsCommandRow)
END_METADATA

// Lists one agent group's tabs under the indicator.
class AgentTabsBubble : public views::BubbleDialogDelegate,
                        public TabStripModelObserver {
 public:
  AgentTabsBubble(views::View* anchor,
                  TabStripModel* model,
                  base::WeakPtr<TabStrip> tab_strip,
                  const tab_groups::TabGroupId& group)
      : views::BubbleDialogDelegate(anchor, views::BubbleBorder::TOP_LEFT),
        model_(model),
        tab_strip_(std::move(tab_strip)),
        group_(group) {
    SetAccessibleTitle(l10n_util::GetStringUTF16(IDS_AUX_AGENT_TABS));
    SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
    set_frame_margins({.contents = gfx::Insets()});
    set_corner_radius(aux::frame_metrics::PopoverRadius());
    set_fixed_width(kBubbleWidth);

    contents_ = SetContentsView(std::make_unique<views::View>());
    contents_->SetLayoutManager(std::make_unique<views::FlexLayout>())
        ->SetOrientation(views::LayoutOrientation::kVertical);

    auto* header = contents_->AddChildView(std::make_unique<views::View>());
    header->SetBorder(views::CreateEmptyBorder(gfx::Insets::TLBR(10, 12, 8, 12)));
    header->SetLayoutManager(std::make_unique<views::FlexLayout>())
        ->SetOrientation(views::LayoutOrientation::kVertical);
    header->AddChildView(MakeLabel(
        l10n_util::GetStringUTF16(IDS_AUX_AGENT_TABS), kBodySize,
        gfx::Font::Weight::MEDIUM, kBodyLineHeight, AgentTabsColor::kText));
    header->AddChildView(
        MakeLabel(l10n_util::GetStringUTF16(IDS_AUX_AGENT_TABS_SUBTITLE),
                  kSmallSize, gfx::Font::Weight::NORMAL, kSmallLineHeight,
                  AgentTabsColor::kSecondaryText));

    AddSeparator();
    list_ = contents_->AddChildView(std::make_unique<views::View>());
    list_->SetBorder(views::CreateEmptyBorder(gfx::Insets(aux::kPopupInset)));
    list_->SetLayoutManager(std::make_unique<views::FlexLayout>())
        ->SetOrientation(views::LayoutOrientation::kVertical);

    AddSeparator();
    auto* footer = contents_->AddChildView(std::make_unique<views::View>());
    footer->SetBorder(views::CreateEmptyBorder(gfx::Insets(aux::kPopupInset)));
    footer->SetLayoutManager(std::make_unique<views::FlexLayout>())
        ->SetOrientation(views::LayoutOrientation::kVertical);
    footer->AddChildView(std::make_unique<AgentTabsCommandRow>(
        base::BindRepeating(&AgentTabsBubble::CloseAll,
                            base::Unretained(this))));

    model_->AddObserver(this);
    Refresh();
  }

  ~AgentTabsBubble() override { TabStripModelObserver::StopObservingAll(this); }

  // TabStripModelObserver:
  void OnTabStripModelChanged(TabStripModel* model,
                              const TabStripModelChange& change,
                              const TabStripSelectionChange& selection) override {
    Refresh();
  }

  void OnTabGroupChanged(const TabGroupChange& change) override {
    if (change.group != group_) {
      return;
    }
    if (change.type == TabGroupChange::kClosed) {
      Close();
      return;
    }
    Refresh();
  }

  // A listed tab's title or favicon changed: its row follows in place, so the
  // row under the pointer or holding focus stays. Loading progress alone
  // changes neither, and other groups' tabs have no row.
  void OnTabChangedAt(tabs::TabInterface* tab,
                      TabChangeType change_type) override {
    if (change_type == TabChangeType::kLoadingOnly || !tab ||
        tab->GetGroup() != group_) {
      return;
    }
    for (views::View* child : list_->children()) {
      auto* row = static_cast<AgentTabsRow*>(child);
      if (row->handle() == tab->GetHandle()) {
        row->Update(tab);
        return;
      }
    }
    Refresh();
  }

  void OnTabStripModelDestroyed(TabStripModel* model) override {
    // The rows hold the model; they go before it does.
    list_->RemoveAllChildViews();
    model_ = nullptr;
    Close();
  }

 private:
  void AddSeparator() {
    contents_->AddChildView(std::make_unique<AgentTabsSeparator>());
  }

  void Close() {
    if (views::Widget* widget = GetWidget()) {
      widget->CloseWithReason(views::Widget::ClosedReason::kUnspecified);
    }
  }

  void Refresh() {
    if (!model_ || !model_->group_model() ||
        !model_->group_model()->ContainsTabGroup(group_)) {
      Close();
      return;
    }
    const gfx::Range range =
        model_->group_model()->GetTabGroup(group_)->ListTabs();
    std::vector<tabs::TabInterface*> tabs;
    for (size_t index = range.start(); index < range.end(); ++index) {
      tabs.emplace_back(model_->GetTabAtIndex(static_cast<int>(index)));
    }
    // The same tabs in the same order: the rows stay, each brought up to date.
    if (std::ranges::equal(tabs, list_->children(), {},
                           &tabs::TabInterface::GetHandle,
                           [](const views::View* row) {
                             return static_cast<const AgentTabsRow*>(row)
                                 ->handle();
                           })) {
      for (size_t i = 0; i < tabs.size(); ++i) {
        static_cast<AgentTabsRow*>(list_->children()[i])->Update(tabs[i]);
      }
      return;
    }
    list_->RemoveAllChildViews();
    for (tabs::TabInterface* tab : tabs) {
      list_->AddChildView(
          std::make_unique<AgentTabsRow>(model_, tab_strip_, tab));
    }
    if (GetWidget()) {
      SizeToContents();
    }
  }

  void CloseAll() {
    if (model_ && model_->group_model() &&
        model_->group_model()->ContainsTabGroup(group_)) {
      model_->CloseAllTabsInGroup(group_);
    }
  }

  raw_ptr<TabStripModel> model_;
  const base::WeakPtr<TabStrip> tab_strip_;
  const tab_groups::TabGroupId group_;
  raw_ptr<views::View> contents_ = nullptr;
  raw_ptr<views::View> list_ = nullptr;
};

// The tab strip's indicator: how many tabs the agent has open in the
// background, and the bubble that lists them.
class AgentTabsButton : public views::Button, public TabStripModelObserver {
  METADATA_HEADER(AgentTabsButton, views::Button)

 public:
  AgentTabsButton(BrowserWindowInterface* browser, TabStrip* tab_strip)
      : views::Button(base::BindRepeating(&AgentTabsButton::Toggle,
                                          base::Unretained(this))),
        browser_(browser->GetWeakPtr()),
        model_(browser->GetTabStripModel()) {
    if (tab_strip) {
      tab_strip_ = tab_strip->AsWeakPtr();
    }
    SetFocusBehavior(FocusBehavior::ALWAYS);
    SetNotifyEnterExitOnChild(true);
    views::FocusRing::Install(this);
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(),
                                                  kButtonRadius);
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, kButtonPadding)));
    SetLayoutManager(std::make_unique<views::FlexLayout>())
        ->SetCrossAxisAlignment(views::LayoutAlignment::kCenter)
        .SetCollapseMargins(true);

    icon_ = AddChildView(std::make_unique<views::ImageView>());
    icon_->SetImageSize(gfx::Size(kIconSize, kIconSize));
    icon_->SetImage(ui::ImageModel::FromVectorIcon(kWindowSparkleIcon,
                                                   ui::kColorIcon, kIconSize));

    auto* title = AddChildView(MakeLabel(
        l10n_util::GetStringUTF16(IDS_AUX_AGENT_TABS), kBodySize,
        gfx::Font::Weight::MEDIUM, kBodyLineHeight, AgentTabsColor::kIcon));
    title->SetProperty(views::kMarginsKey, gfx::Insets::VH(0, kButtonPadding));

    count_ = AddChildView(MakeLabel(std::u16string(), kSmallSize,
                                    gfx::Font::Weight::MEDIUM, kSmallLineHeight,
                                    AgentTabsColor::kSecondaryText));
    count_->SetHorizontalAlignment(gfx::ALIGN_CENTER);
    count_->SetPreferredSize(gfx::Size(kCountWidth, kCountHeight));

    SetTooltipText(l10n_util::GetStringUTF16(IDS_AUX_AGENT_TABS_TOOLTIP));
    GetViewAccessibility().SetName(
        l10n_util::GetStringUTF16(IDS_AUX_AGENT_TABS));

    model_->AddObserver(this);
    Refresh();
  }

  ~AgentTabsButton() override {
    TabStripModelObserver::StopObservingAll(this);
    CloseBubble();
  }

  // views::Button:
  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override {
    return gfx::Size(kButtonWidth, kButtonHeight);
  }

  void OnThemeChanged() override {
    views::Button::OnThemeChanged();
    icon_->SetImage(ui::ImageModel::FromVectorIcon(
        kWindowSparkleIcon, ResolveColor(this, AgentTabsColor::kIcon),
        kIconSize));
  }

  void PaintButtonContents(gfx::Canvas* canvas) override {
    // Its colours come from the window it sits in.
    if (!GetWidget()) {
      return;
    }
    const gfx::RectF bounds(GetLocalBounds());
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    if (IsMouseHovered() || GetState() == STATE_PRESSED) {
      flags.setColor(ResolveColor(this, AgentTabsColor::kPressedFill));
      canvas->DrawRoundRect(bounds, kButtonRadius, flags);
    } else if (!IsDark(this)) {
      flags.setColor(ResolveColor(this, AgentTabsColor::kRestingFill));
      canvas->DrawRoundRect(bounds, kButtonRadius, flags);
    }
    gfx::RectF outline = bounds;
    outline.Inset(gfx::InsetsF(0.5f));
    flags.setStyle(cc::PaintFlags::kStroke_Style);
    flags.setStrokeWidth(1.0f);
    flags.setColor(ResolveColor(this, AgentTabsColor::kOutline));
    canvas->DrawRoundRect(outline, kButtonRadius, flags);
  }

  // TabStripModelObserver:
  void OnTabStripModelChanged(TabStripModel* model,
                              const TabStripModelChange& change,
                              const TabStripSelectionChange& selection) override {
    Refresh();
  }

  void OnTabGroupChanged(const TabGroupChange& change) override { Refresh(); }

  void OnTabStripModelDestroyed(TabStripModel* model) override {
    model_ = nullptr;
    group_.reset();
    SetVisible(false);
    CloseBubble();
  }

 private:
  void Refresh() {
    group_.reset();
    int count = 0;
    if (model_ && model_->group_model()) {
      TabGroupModel* const groups = model_->group_model();
      for (const tab_groups::TabGroupId& id : groups->ListTabGroups()) {
        const TabGroup* group = groups->GetTabGroup(id);
        const TabGroupFeatures* features = group->GetTabGroupFeatures();
        if (features && features->is_agent_group()) {
          group_ = id;
          count = static_cast<int>(group->ListTabs().length());
          break;
        }
      }
    }
    count_->SetText(base::NumberToString16(count));
    SetVisible(count > 0);
    if (count == 0) {
      CloseBubble();
    }
  }

  void Toggle() {
    if (bubble_) {
      CloseBubble();
      return;
    }
    if (!browser_ || !model_ || !group_) {
      return;
    }
    views::Widget* const widget = aux::CreateAuxBubble(
        std::make_unique<AgentTabsBubble>(this, model_, tab_strip_, *group_));
    bubble_ = widget->GetWeakPtr();
    AgentTabsBubbleOwners().push_back({browser_, bubble_});
    widget->Show();
  }

  void CloseBubble() {
    if (bubble_) {
      bubble_->CloseWithReason(views::Widget::ClosedReason::kUnspecified);
    }
  }

  const base::WeakPtr<BrowserWindowInterface> browser_;
  raw_ptr<TabStripModel> model_;
  base::WeakPtr<TabStrip> tab_strip_;
  std::optional<tab_groups::TabGroupId> group_;
  raw_ptr<views::ImageView> icon_ = nullptr;
  raw_ptr<views::Label> count_ = nullptr;
  base::WeakPtr<views::Widget> bubble_;
};

BEGIN_METADATA(AgentTabsButton)
END_METADATA

}  // namespace

bool CanSwitchAuxAgentTabsProfile(BrowserWindowInterface* browser) {
  if (!browser) {
    return false;
  }
  // Closing is asynchronous: wait until the old bubble has really gone.
  return std::ranges::none_of(AgentTabsBubbleOwners(),
                              [browser](const AgentTabsBubbleOwner& owner) {
                                return owner.browser.get() == browser;
                              });
}

std::unique_ptr<views::Button> CreateAuxAgentTabsButton(
    BrowserWindowInterface* browser,
    TabStrip* tab_strip) {
  return std::make_unique<AgentTabsButton>(browser, tab_strip);
}
