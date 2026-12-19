// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_sheet_button.h"

#include <algorithm>
#include <utility>

#include "chrome/browser/ui/color/chrome_color_id.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/color/color_provider.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/font.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/views/background.h"
#include "ui/views/border.h"
#include "ui/views/controls/highlight_path_generator.h"

namespace aux {
namespace {
// Secondary text, and the fills of a hovered Cancel and a disabled pill.
constexpr SkAlpha kText = 0xa6;
constexpr SkAlpha kFill = 0x14;
constexpr SkAlpha kHotPill = 0xe0;
constexpr SkAlpha kDisabledText = 0x59;
constexpr int kCancelHeight = 32;

int Radius() {
  return std::min(frame_metrics::ControlRadius(), SheetButton::kHeight / 2);
}
// The address field's ink; every fill is it at some alpha.
SkColor Ink(const views::View& view) {
  if (const auto* provider = view.GetColorProvider())
    return SkColorSetA(provider->GetColor(kColorOmniboxText), SK_AlphaOPAQUE);
  return GetPopupSurface(view).text;
}
}  // namespace

SheetButton::SheetButton(PressedCallback pressed, std::u16string text, bool primary)
    : LabelButton(std::move(pressed), std::move(text)), primary_(primary) {
  SetHorizontalAlignment(gfx::ALIGN_CENTER);
  SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, 16)));
  SetMinSize(gfx::Size(0, primary ? kHeight : kCancelHeight));
  SetAnimateOnStateChange(false);
  label()->SetAutoColorReadabilityEnabled(false);
  label()->SetSubpixelRenderingEnabled(false);
  const gfx::FontList font;
  label()->SetFontList(font.Derive(13 - font.GetFontSize(), gfx::Font::NORMAL,
                                   primary ? gfx::Font::Weight::MEDIUM
                                           : gfx::Font::Weight::NORMAL));
  views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(), Radius());
}

SheetButton::~SheetButton() = default;

void SheetButton::OnThemeChanged() {
  views::LabelButton::OnThemeChanged();
  UpdateColors();
}

void SheetButton::StateChanged(ButtonState old_state) {
  views::LabelButton::StateChanged(old_state);
  UpdateColors();
}

void SheetButton::UpdateColors() {
  if (!GetWidget()) return;
  const SkColor ink = Ink(*this);
  const bool hot = GetState() == STATE_HOVERED || GetState() == STATE_PRESSED;
  SkColor fill = SK_ColorTRANSPARENT;
  SkColor text = SkColorSetA(ink, kText);
  if (!GetEnabled()) {
    if (primary_) fill = SkColorSetA(ink, kFill);
    text = SkColorSetA(ink, kDisabledText);
  } else if (primary_) {
    fill = SkColorSetA(ink, hot ? kHotPill : SK_AlphaOPAQUE);
    text = color_utils::GetColorWithMaxContrast(ink);
  } else if (hot) {
    fill = SkColorSetA(ink, kFill);
  }
  SetEnabledTextColors(text);
  SetTextColor(STATE_DISABLED, text);
  SetBackground(views::CreateRoundedRectBackground(fill, static_cast<float>(Radius())));
}

BEGIN_METADATA(SheetButton)
END_METADATA

}  // namespace aux
