// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_profile_search_button.h"

#include <memory>
#include <utility>

#include "cc/paint/paint_flags.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/color/chrome_color_id.h"
#include "chrome/browser/ui/views/frame/aux_capsule.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/grit/generated_resources.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/color/color_provider.h"
#include "ui/color/color_provider_key.h"
#include "ui/events/event_constants.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

// clang-format off
// Search: a magnifying glass.
constexpr gfx::PathElement kSearchPath[] = {
    gfx::CANVAS_DIMENSIONS, 16.0f,
    gfx::STROKE, 1.318f,
    gfx::CIRCLE, 7.326f, 7.336f, 4.678f,
    gfx::MOVE_TO, 10.634f, 10.644f,
    gfx::LINE_TO, 13.318f, 13.318f,
};
const gfx::VectorIconRep kSearchReps[] = {{kSearchPath}};
const gfx::VectorIcon kSearchIcon(kSearchReps, 1, "kAuxMagnifyingGlassStrokeIcon");
// clang-format on

// A square footer button with its glyph centred in it.
constexpr int kButtonSize = 28;
constexpr int kIconSize = 16;
// The hover and press wash keeps the row's softer corner in every style.
constexpr float kWashRadius = 10.0f;

// The wash is the sidebar's ink at a low alpha: near-black on a light
// sidebar, near-white on a dark one, a little stronger while pressed.
constexpr SkColor kLightInk = SkColorSetRGB(0x0A, 0x0A, 0x0A);
constexpr SkColor kDarkInk = SkColorSetRGB(0xFA, 0xFA, 0xFA);
constexpr SkAlpha kSelectedAlpha = 0x0F;
constexpr SkAlpha kHoverAlpha = 0x14;
constexpr SkAlpha kLightPressedAlpha = 0x1A;
constexpr SkAlpha kDarkPressedAlpha = 0x26;

}  // namespace

ProfileSearchButton::ProfileSearchButton(PressedCallback callback)
    : ProfileSearchButton(std::move(callback),
                          kSearchIcon,
                          l10n_util::GetStringUTF16(IDS_AUX_SEARCH)) {}

ProfileSearchButton::ProfileSearchButton(PressedCallback callback,
                                         const gfx::VectorIcon& icon,
                                         const std::u16string& accessible_name)
    : views::Button(std::move(callback)), icon_(icon) {
  // The wash follows the state directly, and only a left click presses.
  SetAnimateOnStateChange(false);
  SetTriggerableEventFlags(ui::EF_LEFT_MOUSE_BUTTON);
  SetNotifyEnterExitOnChild(true);
  GetViewAccessibility().SetName(accessible_name);
  SetTooltipText(accessible_name);

  auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>());
  layout->set_main_axis_alignment(views::LayoutAlignment::kCenter);
  layout->set_cross_axis_alignment(views::LayoutAlignment::kCenter);
  image_ = AddChildView(std::make_unique<views::ImageView>());
  image_->SetImageSize(gfx::Size(kIconSize, kIconSize));

  InstallAuxHighlightPath(this, &frame_metrics::RowRadius);
  UpdateImage();
}

ProfileSearchButton::~ProfileSearchButton() = default;

void ProfileSearchButton::SetIcon(const gfx::VectorIcon& icon) {
  icon_ = raw_ref(icon);
  UpdateImage();
}

void ProfileSearchButton::SetSelected(bool selected) {
  GetViewAccessibility().SetRole(ax::mojom::Role::kToggleButton);
  GetViewAccessibility().SetCheckedState(
      selected ? ax::mojom::CheckedState::kTrue
               : ax::mojom::CheckedState::kFalse);
  if (selected_ == selected) {
    return;
  }
  selected_ = selected;
  SchedulePaint();
}

gfx::Size ProfileSearchButton::CalculatePreferredSize(
    const views::SizeBounds& available_size) const {
  return gfx::Size(kButtonSize, kButtonSize);
}

void ProfileSearchButton::OnThemeChanged() {
  views::Button::OnThemeChanged();
  UpdateImage();
}

void ProfileSearchButton::AddedToWidget() {
  views::Button::AddedToWidget();
  UpdateImage();
}

void ProfileSearchButton::PaintButtonContents(gfx::Canvas* canvas) {
  const ButtonState state = GetState();
  const bool active = state == STATE_HOVERED || state == STATE_PRESSED;
  if (!active && !selected_) {
    return;
  }
  const views::Widget* widget = GetWidget();
  if (!widget) {
    return;
  }
  const bool dark =
      widget->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
  SkAlpha alpha = active ? kHoverAlpha : kSelectedAlpha;
  if (state == STATE_PRESSED) {
    alpha = dark ? kDarkPressedAlpha : kLightPressedAlpha;
  }
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  flags.setColor(aux_theme::SidebarForeground(
      widget->GetCurrentColorProviderKey(), GetColorProvider(),
      SkColorSetA(dark ? kDarkInk : kLightInk, alpha)));
  canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), kWashRadius, flags);
}

void ProfileSearchButton::StateChanged(ButtonState old_state) {
  views::Button::StateChanged(old_state);
  SchedulePaint();
}

void ProfileSearchButton::OnEnabledChanged() {
  views::Button::OnEnabledChanged();
  UpdateImage();
}

void ProfileSearchButton::UpdateImage() {
  const ui::ColorProvider* provider = GetColorProvider();
  if (!provider) {
    return;
  }
  const SkColor color = provider->GetColor(
      GetEnabled() ? kColorToolbarButtonIcon : kColorToolbarButtonIconInactive);
  image_->SetImage(ui::ImageModel::FromVectorIcon(*icon_, color, kIconSize));
}

BEGIN_METADATA(ProfileSearchButton)
END_METADATA

}  // namespace aux
