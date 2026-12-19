// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/ui/views/profiles/profile_monogram_avatar_view.h"

#include <algorithm>
#include <cmath>
#include <string>
#include <string_view>
#include <utility>

#include "base/check.h"
#include "base/i18n/break_iterator.h"
#include "base/strings/string_util.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "third_party/skia/include/core/SkPath.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/color/color_provider_key.h"
#include "ui/color/color_provider_source.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/font.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/size.h"
#include "ui/views/widget/widget.h"

namespace {

// Ink the monogram is drawn in: near-black on a light surface, near-white on
// a dark one.
constexpr SkColor kInkOnLight = SkColorSetRGB(0x0a, 0x0a, 0x0a);
constexpr SkColor kInkOnDark = SkColorSetRGB(0xfa, 0xfa, 0xfa);

// Opacity of each layer of the themed avatar, by color mode.
constexpr SkAlpha kDiscAlphaLight = 0x17;
constexpr SkAlpha kDiscAlphaDark = 0x24;
constexpr SkAlpha kDotAlphaLight = 0x47;
constexpr SkAlpha kDotAlphaDark = 0x5c;
constexpr SkAlpha kPersonAlpha = 0xbf;
constexpr SkAlpha kLetterAlpha = 0xd9;

// The halftone ring around the disc's rim: dots on a triangular grid of
// fixed pitch whose radius grows from the inner edge of the ring to the
// largest dot, and which stay clear of the disc's edge.
constexpr float kDotPitch = 2.0f;
constexpr float kDotRowStep = 1.732f;
constexpr float kDotMaxRadius = 0.6f;
constexpr float kDotMinRadius = 0.15f;
constexpr float kRingInner = 0.45f;
constexpr float kRingFull = 0.9f;
constexpr float kDotEdgeInset = 0.5f;

// The person silhouette, as fractions of the disc's radius.
constexpr float kHeadOffset = 0.2f;
constexpr float kHeadRadius = 0.28f;
constexpr float kBodyOffset = 0.92f;
constexpr float kBodyRadius = 0.58f;

bool IsDark(const views::View& view) {
  const views::Widget* widget = view.GetWidget();
  return widget &&
         widget->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
}

// The ink for `view`, or the contrasting ink when it sits on a color of its
// own rather than the view's surface.
SkColor DefaultColor(const views::View& view, bool on_fill) {
  return IsDark(view) != on_fill ? kInkOnDark : kInkOnLight;
}

// The first user-perceived character of `name`.
std::u16string FirstGrapheme(std::u16string_view name) {
  base::i18n::BreakIterator iter(name,
                                 base::i18n::BreakIterator::BREAK_CHARACTER);
  // A name the iterator cannot read has no initial.
  if (!iter.Init() || !iter.Advance()) {
    return std::u16string();
  }
  std::u16string grapheme(iter.GetString());
  // Only a single ASCII letter is capitalized; anything else stays as typed.
  if (grapheme.size() == 1 && base::IsAsciiAlpha(grapheme.front())) {
    grapheme.front() = base::ToUpperASCII(grapheme.front());
  }
  return grapheme;
}

}  // namespace

ProfileMonogramAvatarView::ProfileMonogramAvatarView(std::u16string_view name) {
  SetName(name);
}

ProfileMonogramAvatarView::~ProfileMonogramAvatarView() = default;

void ProfileMonogramAvatarView::SetName(std::u16string_view name) {
  std::u16string monogram = FirstGrapheme(name);
  if (monogram == monogram_) {
    return;
  }
  monogram_ = std::move(monogram);
  SchedulePaint();
}

void ProfileMonogramAvatarView::SetDiameter(int diameter) {
  if (diameter_ == diameter) {
    return;
  }
  diameter_ = diameter;
  PreferredSizeChanged();
  SchedulePaint();
}

void ProfileMonogramAvatarView::SetFontSize(int font_size) {
  if (font_size_ == font_size) {
    return;
  }
  font_size_ = font_size;
  SchedulePaint();
}

void ProfileMonogramAvatarView::SetForegroundColor(ui::ColorVariant color) {
  foreground_ = color;
  SchedulePaint();
}

void ProfileMonogramAvatarView::SetBackgroundColor(ui::ColorVariant color) {
  background_ = color;
  SchedulePaint();
}

gfx::Size ProfileMonogramAvatarView::CalculatePreferredSize(
    const views::SizeBounds& available_size) const {
  const int diameter = std::max(diameter_, 0);
  return gfx::Size(diameter, diameter);
}

void ProfileMonogramAvatarView::OnPaint(gfx::Canvas* canvas) {
  const gfx::Rect bounds = GetLocalBounds();
  const gfx::PointF center(bounds.width() / 2.0f, bounds.height() / 2.0f);
  const float radius = std::min(bounds.width(), bounds.height()) / 2.0f;
  const ui::ColorProvider* provider = GetColorProvider();

  if (background_) {
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(background_->ResolveToSkColor(provider));
    canvas->DrawCircle(center, radius, flags);
  } else {
    PaintThemedDisc(canvas, center, radius);
  }

  if (monogram_.empty()) {
    if (!background_) {
      PaintPersonGlyph(canvas, center, radius);
    }
    return;
  }

  SkColor ink;
  if (foreground_) {
    ink = foreground_->ResolveToSkColor(provider);
  } else if (background_) {
    ink = SkColorSetA(DefaultColor(*this, /*on_fill=*/true), kLetterAlpha);
  } else {
    ink = ThemedInk(kLetterAlpha);
  }
  const gfx::FontList base_font;
  const gfx::FontList font = base_font.Derive(
      font_size_ - base_font.GetFontSize(), gfx::Font::NORMAL,
      gfx::Font::Weight::SEMIBOLD);
  canvas->DrawStringRectWithFlags(
      monogram_, font, ink, bounds,
      gfx::Canvas::TEXT_ALIGN_CENTER | gfx::Canvas::NO_SUBPIXEL_RENDERING);
}

void ProfileMonogramAvatarView::OnThemeChanged() {
  views::View::OnThemeChanged();
  SchedulePaint();
}

SkColor ProfileMonogramAvatarView::ThemedInk(SkAlpha alpha) const {
  const SkColor ink = SkColorSetA(DefaultColor(*this, /*on_fill=*/false), alpha);
  const ui::ColorProvider* provider = GetColorProvider();
  const ui::ColorProviderSource* source = GetWidget();
  if (!provider || !source) {
    return ink;
  }
  return aux_theme::SidebarForeground(source->GetCurrentColorProviderKey(), provider,
                                      ink);
}

void ProfileMonogramAvatarView::PaintThemedDisc(gfx::Canvas* canvas,
                                                const gfx::PointF& center,
                                                float radius) {
  const bool dark = IsDark(*this);
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  flags.setColor(ThemedInk(dark ? kDiscAlphaDark : kDiscAlphaLight));
  canvas->DrawCircle(center, radius, flags);

  flags.setColor(ThemedInk(dark ? kDotAlphaDark : kDotAlphaLight));
  if (radius <= 0) {
    return;
  }
  const int rows = static_cast<int>(std::ceil(radius / kDotRowStep));
  const int columns = static_cast<int>(std::ceil(radius / kDotPitch)) + 1;
  for (int row = -rows; row <= rows; ++row) {
    const float dy = row * kDotRowStep;
    const float shift = row % 2 ? kDotPitch / 2 : 0.0f;
    for (int column = -columns; column <= columns; ++column) {
      const float dx = column * kDotPitch + shift;
      const float distance = std::hypotf(dx, dy);
      const float ring = (distance / radius - kRingInner) /
                         (kRingFull - kRingInner);
      const float dot = std::min(kDotMaxRadius, kDotMaxRadius * ring);
      if (dot < kDotMinRadius || distance + dot > radius - kDotEdgeInset) {
        continue;
      }
      canvas->DrawCircle(gfx::PointF(center.x() + dx, center.y() + dy), dot,
                         flags);
    }
  }
}

void ProfileMonogramAvatarView::PaintPersonGlyph(gfx::Canvas* canvas,
                                                 const gfx::PointF& center,
                                                 float radius) {
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  flags.setColor(ThemedInk(kPersonAlpha));
  canvas->DrawCircle(
      gfx::PointF(center.x(), center.y() - radius * kHeadOffset),
      radius * kHeadRadius, flags);
  canvas->Save();
  canvas->ClipPath(SkPath::Circle(center.x(), center.y(), radius), true);
  canvas->DrawCircle(
      gfx::PointF(center.x(), center.y() + radius * kBodyOffset),
      radius * kBodyRadius, flags);
  canvas->Restore();
}

BEGIN_METADATA(ProfileMonogramAvatarView)
END_METADATA
