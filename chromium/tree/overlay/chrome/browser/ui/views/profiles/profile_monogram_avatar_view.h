// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_PROFILES_PROFILE_MONOGRAM_AVATAR_VIEW_H_
#define CHROME_BROWSER_UI_VIEWS_PROFILES_PROFILE_MONOGRAM_AVATAR_VIEW_H_

#include <optional>
#include <string>
#include <string_view>

#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/color/color_variant.h"
#include "ui/gfx/geometry/point_f.h"
#include "ui/views/view.h"

// Displays the profile monogram. The view draws the grapheme within
// its own bounds and tracks the color provider of its host widget.
// The foreground and background are semantic roles that follow
// the active theme.
class ProfileMonogramAvatarView : public views::View {
  METADATA_HEADER(ProfileMonogramAvatarView, views::View)
 public:
  explicit ProfileMonogramAvatarView(std::u16string_view name);
  ~ProfileMonogramAvatarView() override;

  void SetName(std::u16string_view name);
  void SetDiameter(int diameter);
  void SetFontSize(int font_size);
  void SetForegroundColor(ui::ColorVariant color);
  void SetBackgroundColor(ui::ColorVariant color);

  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override;
  void OnPaint(gfx::Canvas* canvas) override;
  void OnThemeChanged() override;

 private:
  SkColor ThemedInk(SkAlpha alpha) const;
  void PaintThemedDisc(gfx::Canvas* canvas, const gfx::PointF& center,
                       float radius);
  void PaintPersonGlyph(gfx::Canvas* canvas, const gfx::PointF& center,
                        float radius);

  std::u16string monogram_;
  int diameter_ = 20;
  int font_size_ = 12;
  std::optional<ui::ColorVariant> foreground_;
  std::optional<ui::ColorVariant> background_;
};
#endif  // CHROME_BROWSER_UI_VIEWS_PROFILES_PROFILE_MONOGRAM_AVATAR_VIEW_H_
