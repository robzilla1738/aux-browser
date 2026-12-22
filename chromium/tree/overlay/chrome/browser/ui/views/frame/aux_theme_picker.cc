// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_theme_picker.h"
#include "chrome/browser/ui/views/frame/aux_display_clock.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <memory>
#include <numbers>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/i18n/rtl.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/strings/stringprintf.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "base/timer/timer.h"
#include "cc/paint/paint_flags.h"
#include "cc/paint/paint_shader.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/themes/theme_service.h"
#include "chrome/browser/themes/theme_service_factory.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/tabs/vertical_tab_strip_state_controller.h"
#include "chrome/browser/ui/views/aux_site_row.h"
#include "chrome/browser/ui/views/frame/aux_capsule.h"
#include "chrome/browser/ui/views/frame/aux_compact_tabs.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/themed_background.h"
#include "chrome/grit/generated_resources.h"
#include "components/prefs/pref_service.h"
#include "components/strings/grit/components_strings.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "third_party/skia/include/core/SkPath.h"
#include "third_party/skia/include/core/SkPathBuilder.h"
#include "ui/accessibility/ax_action_data.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/menu_source_utils.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/mojom/dialog_button.mojom.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/color/color_provider_key.h"
#include "ui/display/screen.h"
#include "ui/events/event.h"
#include "ui/compositor/layer.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/animation_delegate.h"
#include "ui/gfx/animation/linear_animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/aux_continuous_corners.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/point_f.h"
#include "ui/gfx/geometry/rect_conversions.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/skia_conversions.h"
#include "ui/gfx/geometry/vector2d_f.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/gfx/image/image_skia_rep.h"
#include "ui/gfx/scoped_canvas.h"
#include "ui/gfx/text_utils.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/background.h"
#include "ui/views/border.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/views/bubble/bubble_frame_view.h"
#include "ui/views/context_menu_controller.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/button/label_button.h"
#include "ui/views/controls/button/toggle_button.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/label.h"
#include "chrome/browser/ui/views/frame/aux_action_menu.h"
#include "ui/views/controls/scroll_view.h"
#include "ui/views/controls/textfield/textfield.h"
#include "ui/views/controls/textfield/textfield_controller.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/view_utils.h"
#include "ui/views/widget/widget.h"

namespace extensions {
bool ReadAuxWindowVibrancyEnabled();
bool ReadAuxWindowFrosted();
bool WriteAuxWindowVibrancyEnabled(bool enabled, bool frosted);
int AuxWindowBlurMax();
int ReadAuxWindowBlur();
bool WriteAuxWindowBlur(int blur);
}  // namespace extensions

namespace aux {
namespace {

bool CommitWindowMaterial(int material) {
  if (!extensions::WriteAuxWindowVibrancyEnabled(material != 0, material == 2))
    return false;
  aux_theme::NoteWindowMaterial(material != 0, material == 2);
  return true;
}

// Clears only the in-memory previews still owned by this picker. Persistent
// Local State and CFPreferences are never written during preview.
bool RestoreWindowAppearanceState(
    std::optional<uint64_t> style_preview_token,
    std::optional<uint64_t> material_preview_token) {
  bool changed = false;
  if (style_preview_token) {
    changed |= aux_theme::ClearWindowStylePreview(*style_preview_token);
  }
  if (material_preview_token) {
    changed |= aux_theme::ClearWindowMaterialPreview(*material_preview_token);
  }
  return changed;
}

void RestoreWindowAppearance(base::WeakPtr<Profile> profile,
                             std::optional<uint64_t> style_preview_token,
                             std::optional<uint64_t> material_preview_token) {
  if (RestoreWindowAppearanceState(style_preview_token,
                                   material_preview_token) &&
      profile) {
    aux_theme::NotifyProfileThemeChanged(profile.get());
  }
}

// How much shows through a transparent window's sidebar, on every window.
void SetSidebarOpacity(int opacity) {
  if (opacity == aux_theme::GetFrostedSidebarOpacity())
    return;
  g_browser_process->local_state()->SetInteger(
      aux_theme::kFrostedSidebarOpacityPref, opacity);
  ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
      [](BrowserWindowInterface* browser) {
        if (auto* view = BrowserView::GetBrowserViewForBrowser(browser)) {
          view->InvalidateLayout();
          if (view->GetWidget())
            ThemedBackground::RepaintAuxWindowSurface(*view->GetWidget());
        }
        return true;
      });
}

// Every window reads these two where they are kept, so they move live there and
// go back when the picker is dismissed.
void WriteAmounts(int blur, int opacity) {
  if (blur != extensions::ReadAuxWindowBlur())
    extensions::WriteAuxWindowBlur(blur);
  SetSidebarOpacity(opacity);
}

void NotifyThemeIfProfileAlive(base::WeakPtr<Profile> profile) {
  if (profile)
    aux_theme::NotifyProfileThemeChanged(profile.get());
}

constexpr int kWidth = 320;
constexpr int kBubbleMargin = 14;
constexpr int kInnerWidth = kWidth - 2 * kBubbleMargin;  // 292px
// The arrow, shadow and gap a bubble keeps from the screen's edge.
constexpr int kScreenGap = 48;
constexpr int kMinScrollHeight = 180;
// Uniform interactive control & row height across the popover.
constexpr int kRowHeight = 30;
// The picker is a popup like any other, with the popover's corner.
int CornerRadius() { return frame_metrics::PopoverRadius(); }
// The segmented controls' track and their selected segment, 30 high.
float TrackRadius() { return aux_theme::CapsuleStyle() ? 15.f : 8.f; }
float SegmentRadius() { return aux_theme::CapsuleStyle() ? 13.f : 6.f; }
constexpr int kFieldHeight = 128;
constexpr int kFieldInset = 14;  // Rings stay inside the rounded plane.
constexpr size_t kMaxColors = 3;
constexpr double kDefaultIntensity = 0.6;
constexpr SkColor kDefaultColor = SkColorSetRGB(0x4B, 0x51, 0x60);
constexpr int kTileColumns = 3;
// The swatches fill their columns, so the grid's edges are the controls' edges
// above and below it. The chosen one is marked inside its own shape.
constexpr int kTileGap = 8;
constexpr int kTileRowGap = 6;
constexpr int kTileShadeHeight = 52;
constexpr int kTileHeight = kTileShadeHeight + 24;
constexpr float kTileRadius = 10;
constexpr int kSliderValueWidth = 36;
constexpr base::TimeDelta kPreviewInterval = base::Milliseconds(33);
// The picker fits what it shows; it moves to a new height in one motion.
constexpr base::TimeDelta kResizeDuration = base::Milliseconds(180);

SkColor Ink(const views::View& view) {
  return view.GetColorProvider()
             ? view.GetColorProvider()->GetColor(ui::kColorLabelForeground)
             : SK_ColorBLACK;
}

SkColor BubbleShade(const views::View& view) {
  return view.GetColorProvider()
             ? view.GetColorProvider()->GetColor(ui::kColorBubbleBackground)
             : SK_ColorWHITE;
}

// Styles ToggleButton in monochrome ink matching Aux Settings' Switch and
// native PaneToggle instead of stock accent blue.
void StyleMonochromeToggle(views::ToggleButton* toggle,
                           const views::View& host) {
  if (!toggle || !host.GetWidget())
    return;
  const SkColor ink = Ink(host);
  const SkColor surface = BubbleShade(host);
  toggle->SetInnerBorderEnabled(false);
  toggle->SetTrackOnColor(ink);
  toggle->SetThumbOnColor(color_utils::GetColorWithMaxContrast(ink));
  toggle->SetTrackOffColor(SkColorSetA(ink, 0x29));
  toggle->SetThumbOffColor(
      color_utils::AlphaBlend(ink, surface, static_cast<SkAlpha>(0xc8)));
}

gfx::FontList Font(int size, gfx::Font::Weight weight) {
  const gfx::FontList font;
  return font.Derive(size - font.GetFontSize(), gfx::Font::NORMAL, weight);
}

std::string Hex(SkColor color) {
  return base::StringPrintf("#%02X%02X%02X", SkColorGetR(color),
                            SkColorGetG(color), SkColorGetB(color));
}

std::optional<SkColor> Parse(const std::string* text) {
  uint32_t rgb = 0;
  if (!text || text->size() != 7 || (*text)[0] != '#' ||
      !base::HexStringToUInt(std::string_view(*text).substr(1), &rgb)) {
    return std::nullopt;
  }
  return SK_ColorBLACK | rgb;
}

double Round2(double value) { return std::round(value * 100) / 100; }

int RoleNameId(size_t index, size_t count) {
  if (count <= 1)
    return IDS_AUX_THEME_ROLE_COLOR;
  if (count == 2)
    return index == 0 ? IDS_AUX_THEME_ROLE_GROUND : IDS_AUX_THEME_ROLE_CORE;
  return index == 0   ? IDS_AUX_THEME_ROLE_GROUND
         : index == 1 ? IDS_AUX_THEME_ROLE_HALO
                      : IDS_AUX_THEME_ROLE_CORE;
}

// Canonical comparison for saved custom themes: full look (colors, intensity,
// effect, aura, grain, background, material), ignoring scheme because applying
// a saved theme preserves the current Light/Dark/Auto mode.
bool SameSavedLook(const base::DictValue& a, const base::DictValue& b) {
  auto normalize = [](const base::DictValue& tokens) {
    base::DictValue out;
    if (const auto* v = tokens.FindString("tint"))
      out.Set("tint", base::ToUpperASCII(*v));
    if (auto s = tokens.FindDouble("tintStrength"))
      out.Set("tintStrength", Round2(*s));
    if (const auto* colors = tokens.FindList("colors")) {
      base::ListValue norm;
      for (const auto& entry : *colors) {
        if (entry.is_string())
          norm.Append(base::ToUpperASCII(entry.GetString()));
      }
      out.Set("colors", std::move(norm));
    }
    if (const auto* modes = tokens.FindDict("modes"))
      out.Set("modes", modes->Clone());
    if (const auto* v = tokens.FindString("accent")) {
      const auto* tint = tokens.FindString("tint");
      if (!tint || base::ToUpperASCII(*v) != base::ToUpperASCII(*tint))
        out.Set("accent", base::ToUpperASCII(*v));
    }
    if (const auto* v = tokens.FindString("background"))
      out.Set("background", base::ToUpperASCII(*v));
    if (const auto* v = tokens.FindString("material")) {
      if (*v != "default")
        out.Set("material", *v);
    }
    if (aux_theme::IsFlat(tokens))
      out.Set("effect", "flat");
    if (double grain = Round2(tokens.FindDouble("grain").value_or(0));
        grain >= 0.01) {
      out.Set("grain", grain);
    }
    const aux_theme::Aura aura = aux_theme::AuraOf(tokens);
    out.Set("aura",
            base::DictValue()
                .Set("height", Round2(aura.height))
                .Set("spread", Round2(aura.spread))
                .Set("glow", Round2(aura.glow))
                .Set("origin", static_cast<int>(aura.origin))
                .Set("rim", aura.rim));
    return out;
  };
  return normalize(a) == normalize(b);
}

// The field: hue runs left to right, from airy pastels at the top down to
// deep, quieter colors at the bottom, so muted and dark themes are reachable.
// Exact colors (neutrals included) come from the hex field and the presets.
SkColor FieldColor(gfx::PointF point) {
  const double t = std::clamp(point.y(), 0.f, 1.f);
  return color_utils::HSLToSkColor(
      {std::clamp(point.x(), 0.f, 0.999f), 0.72 - 0.30 * t, 0.92 - 0.78 * t},
      SK_AlphaOPAQUE);
}

gfx::PointF FieldPoint(SkColor color) {
  color_utils::HSL hsl;
  color_utils::SkColorToHSL(color, &hsl);
  return gfx::PointF(
      static_cast<float>(hsl.h),
      std::clamp(static_cast<float>((0.92 - hsl.l) / 0.78), 0.f, 1.f));
}

// Picker state. The tokens it writes are the ones aux_theme validates.
struct ThemeState {
  std::string scheme = "system";
  bool scheme_set = false;
  std::vector<SkColor> colors{kDefaultColor};
  std::vector<gfx::PointF> points{FieldPoint(kDefaultColor)};
  size_t selected = 0;
  double intensity = kDefaultIntensity;
  double grain = 0;
  // An older theme's own accent; editing the colors drops it.
  std::optional<SkColor> accent;
  // False until a color is chosen: changing only the mode adds no tint.
  bool colored = false;
  // A designed theme's per-mode shades; editing its colors starts a custom one.
  std::optional<base::DictValue> modes;
  // Set in Appearance; the picker keeps them as they are.
  std::optional<std::string> background, material;
  // Flat paints the ground alone; otherwise the colors light the window as
  // `aura` shapes it (absent fields are Aux's own).
  bool flat = false;
  base::DictValue aura;

  static ThemeState From(const base::DictValue& tokens) {
    ThemeState state;
    if (const auto* scheme = tokens.FindString("scheme")) {
      state.scheme = *scheme;
      state.scheme_set = true;
    }
    if (auto tint = Parse(tokens.FindString("tint"))) {
      state.colored = true;
      state.colors = {*tint};
      if (const auto* colors = tokens.FindList("colors")) {
        state.colors.clear();
        for (const auto& value : *colors) {
          if (auto color = Parse(value.GetIfString()))
            state.colors.push_back(*color);
        }
      }
      state.intensity =
          tokens.FindDouble("tintStrength").value_or(kDefaultIntensity);
    }
    state.points.clear();
    for (SkColor color : state.colors)
      state.points.push_back(FieldPoint(color));
    state.grain = tokens.FindDouble("grain").value_or(0);
    if (auto accent = Parse(tokens.FindString("accent"));
        accent && *accent != state.colors.front()) {
      state.accent = accent;
    }
    if (const auto* modes = tokens.FindDict("modes"))
      state.modes = modes->Clone();
    if (const auto* value = tokens.FindString("background"))
      state.background = *value;
    if (const auto* value = tokens.FindString("material"))
      state.material = *value;
    state.flat = aux_theme::IsFlat(tokens);
    if (const auto* aura = tokens.FindDict("aura"))
      state.aura = aura->Clone();
    return state;
  }

  // Built-in tile chosen: its colors, keeping everything that is the person's
  // own look (mode, grain, background, material, effect and light).
  void KeepLook(const ThemeState& from) {
    scheme = from.scheme;
    scheme_set = from.scheme_set;
    grain = from.grain;
    background = from.background;
    material = from.material;
    flat = from.flat;
    aura = from.aura.Clone();
  }

  // Saved custom theme chosen: restores its full saved look (colors, intensity,
  // grain, effect, aura, background, material), keeping only the mode.
  void KeepSchemeOnly(const ThemeState& from) {
    scheme = from.scheme;
    scheme_set = from.scheme_set;
  }

  // The light lights the window: the effect is Aura and there is light to
  // show, a designed theme's or two or more colors.
  bool Lit() const { return !flat && (modes || colors.size() > 1); }

  // The colors were edited by hand.
  void Customized() {
    colored = true;
    accent.reset();
    if (modes) {
      modes.reset();
      intensity = kDefaultIntensity;
    }
  }

  base::DictValue Tokens() const {
    base::DictValue tokens;
    tokens.Set("version", 1);
    if (scheme_set)
      tokens.Set("scheme", scheme);
    if (grain >= 0.01)
      tokens.Set("grain", Round2(grain));
    if (background)
      tokens.Set("background", *background);
    if (material)
      tokens.Set("material", *material);
    if (flat)
      tokens.Set("effect", "flat");
    if (!aura.empty())
      tokens.Set("aura", aura.Clone());
    if (!colored)
      return tokens;
    tokens.Set("tint", Hex(colors.front()));
    tokens.Set("tintStrength", Round2(intensity));
    if (colors.size() > 1) {
      base::ListValue list;
      for (SkColor color : colors)
        list.Append(Hex(color));
      tokens.Set("colors", std::move(list));
    }
    if (modes) {
      tokens.Set("modes", modes->Clone());
      return tokens;
    }
    // A clearly colored theme also tints buttons and focus rings.
    if (accent) {
      tokens.Set("accent", Hex(*accent));
    } else if (aux_theme::HasStrongAccent(colors.front(), intensity)) {
      tokens.Set("accent", Hex(colors.front()));
    }
    return tokens;
  }
};

// What a material can be adjusted by, on every window: Frosted's blur, and how
// solid the sidebar is over a transparent window.
enum class MaterialAmount { kBlur, kSidebarOpacity };

class PickerModel {
 public:
  virtual ~PickerModel() = default;
  virtual ThemeState& state() = 0;
  // Every edit lands here: repaint and preview.
  virtual void Changed() = 0;
  // Built-in theme tile chosen: keeps look (effect, aura, grain, mode).
  virtual void ChooseBuiltIn(const base::DictValue& tokens) = 0;
  // Saved custom theme tile chosen: restores full saved look, keeping mode.
  virtual void ChooseSaved(const std::string& id,
                           const base::DictValue& tokens) = 0;
  virtual void ShowSavedTileMenu(const std::string& id,
                                 const gfx::Rect& anchor_bounds,
                                 ui::mojom::MenuSourceType source) = 0;
  virtual void CommitTileRename(const std::string& id,
                                const std::u16string& new_name,
                                bool restore_focus) = 0;
  virtual bool IsTileMenuOpen(const std::string& id) const = 0;
  // From 0 to 1.
  virtual double GetAmount(MaterialAmount amount) const = 0;
  virtual void SetAmount(MaterialAmount amount, double value) = 0;
};

// The mode a theme shows in now: its own, or the window's.
bool ShownDark(const views::View& view, const ThemeState& state) {
  if (state.scheme == "dark")
    return true;
  if (state.scheme == "light")
    return false;
  return view.GetWidget() &&
         view.GetWidget()->GetColorMode() ==
             ui::ColorProviderKey::ColorMode::kDark;
}

void FillDiagonal(cc::PaintFlags& flags,
                  const std::vector<SkColor>& colors,
                  const gfx::RectF& rect) {
  if (colors.size() < 2) {
    flags.setColor(colors.front());
    return;
  }
  const SkPoint points[2] = {SkPoint::Make(rect.x(), rect.y()),
                             SkPoint::Make(rect.right(), rect.bottom())};
  std::vector<SkColor4f> stops;
  for (SkColor color : colors)
    stops.push_back(SkColor4f::FromColor(color));
  flags.setShader(cc::PaintShader::MakeLinearGradient(
      points, stops.data(), nullptr, static_cast<int>(stops.size()),
      SkTileMode::kClamp));
}

std::unique_ptr<views::Label> Caption(int id) {
  auto label = std::make_unique<views::Label>(
      l10n_util::GetStringUTF16(id), views::style::CONTEXT_LABEL,
      views::style::STYLE_SECONDARY);
  label->SetFontList(Font(12, gfx::Font::Weight::MEDIUM));
  label->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  label->SetElideBehavior(gfx::ELIDE_TAIL);
  label->SetTooltipText(l10n_util::GetStringUTF16(id));
  return label;
}

// A quiet heading over a group of tiles or controls.
std::unique_ptr<views::Label> SectionHeading(int id) {
  auto label = Caption(id);
  label->SetFontList(Font(12, gfx::Font::Weight::SEMIBOLD));
  return label;
}

int MeasureTextWidth(const std::u16string& text, const gfx::FontList& font) {
  return gfx::GetStringWidth(text, font);
}

// Fixed-label-width inline control row so Mode, Effect and Origin segmented
// tracks share one aligned left edge.
class InlineRow final : public views::View {
  METADATA_HEADER(InlineRow, views::View)
 public:
  InlineRow(int label_id, int label_width, std::unique_ptr<views::View> control)
      : label_width_(label_width) {
    label_ = AddChildView(Caption(label_id));
    control_ = AddChildView(std::move(control));
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    return gfx::Size(kInnerWidth, kRowHeight);
  }
  void Layout(PassKey) override {
    constexpr int kGap = 8;
    const int lw = std::min(label_width_, width() / 2);
    const int cx = lw + kGap;
    const int cw = std::max(0, width() - cx);
    label_->SetBounds(0, 0, lw, height());
    control_->SetBounds(cx, 0, cw, height());
  }

 private:
  const int label_width_;
  raw_ptr<views::Label> label_ = nullptr;
  raw_ptr<views::View> control_ = nullptr;
};
BEGIN_METADATA(InlineRow)
END_METADATA

enum class Glyph { kAdd, kRemove, kMore };

void PaintGlyph(gfx::Canvas* canvas, Glyph glyph, gfx::PointF c, SkColor color) {
  if (glyph == Glyph::kMore) {
    cc::PaintFlags dot;
    dot.setAntiAlias(true);
    dot.setColor(color);
    for (float dx : {-4.2f, 0.f, 4.2f})
      canvas->DrawCircle(c + gfx::Vector2dF(dx, 0), 1.35f, dot);
    return;
  }
  cc::PaintFlags stroke;
  stroke.setAntiAlias(true);
  stroke.setColor(color);
  stroke.setStyle(cc::PaintFlags::kStroke_Style);
  stroke.setStrokeWidth(1.6f);
  stroke.setStrokeCap(cc::PaintFlags::kRound_Cap);
  if (glyph == Glyph::kAdd) {
    canvas->DrawLine(c + gfx::Vector2dF(0, -4.5f), c + gfx::Vector2dF(0, 4.5f),
                     stroke);
    canvas->DrawLine(c + gfx::Vector2dF(-4.5f, 0), c + gfx::Vector2dF(4.5f, 0),
                     stroke);
  } else {
    canvas->DrawLine(c + gfx::Vector2dF(-3.8f, -3.8f),
                     c + gfx::Vector2dF(3.8f, 3.8f), stroke);
    canvas->DrawLine(c + gfx::Vector2dF(3.8f, -3.8f),
                     c + gfx::Vector2dF(-3.8f, 3.8f), stroke);
  }
}

// A 30px uniform icon button (add stop, remove stop, or overflow menu).
class GlyphButton final : public views::Button {
  METADATA_HEADER(GlyphButton, views::Button)
 public:
  GlyphButton(PressedCallback callback, Glyph glyph, std::u16string name)
      : Button(std::move(callback)), glyph_(glyph) {
    SetAnimateOnStateChange(false);
    SetTooltipText(name);
    GetViewAccessibility().SetName(name);
    views::InstallCircleHighlightPathGenerator(this);
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    return gfx::Size(kRowHeight, kRowHeight);
  }

 protected:
  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    SchedulePaint();
  }
  void PaintButtonContents(gfx::Canvas* canvas) override {
    const SkColor ink = Ink(*this);
    const bool hot = GetState() == STATE_HOVERED || GetState() == STATE_PRESSED;
    cc::PaintFlags fill;
    fill.setAntiAlias(true);
    fill.setColor(SkColorSetA(ink, hot && GetEnabled() ? 0x24 : 0x14));
    const gfx::PointF center = gfx::RectF(GetLocalBounds()).CenterPoint();
    canvas->DrawCircle(center, 13.f, fill);
    PaintGlyph(canvas, glyph_, center,
               SkColorSetA(ink, GetEnabled() ? 0xd9 : 0x40));
  }

 private:
  const Glyph glyph_;
};
BEGIN_METADATA(GlyphButton)
END_METADATA

// One segment inside a segmented control track: centered medium text, no border.
class Segment final : public views::LabelButton {
  METADATA_HEADER(Segment, views::LabelButton)
 public:
  Segment(PressedCallback callback, std::u16string text)
      : LabelButton(std::move(callback), std::move(text)) {
    SetHorizontalAlignment(gfx::ALIGN_CENTER);
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, 8)));
    SetAnimateOnStateChange(false);
    label()->SetAutoColorReadabilityEnabled(false);
    label()->SetElideBehavior(gfx::ELIDE_TAIL);
    label()->SetFontList(Font(12, gfx::Font::Weight::MEDIUM));
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(), 6);
  }
  void RefreshHighlightRadius() {
    views::InstallRoundRectHighlightPathGenerator(
        this, gfx::Insets(), static_cast<int>(SegmentRadius()));
  }
};
BEGIN_METADATA(Segment)
END_METADATA

// Compact Themes | Customize header switcher.
class TabSwitcher final : public views::View {
  METADATA_HEADER(TabSwitcher, views::View)
 public:
  explicit TabSwitcher(base::RepeatingCallback<void(bool)> on_switch)
      : on_switch_(std::move(on_switch)) {
    SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets(2), 2));
    themes_ = AddChildView(std::make_unique<Segment>(
        base::BindRepeating(&TabSwitcher::Select, base::Unretained(this), false),
        l10n_util::GetStringUTF16(IDS_AUX_THEME_PRESETS)));
    custom_ = AddChildView(std::make_unique<Segment>(
        base::BindRepeating(&TabSwitcher::Select, base::Unretained(this), true),
        l10n_util::GetStringUTF16(IDS_AUX_THEME_CUSTOM)));
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds& bounds) const override {
    return gfx::Size(views::View::CalculatePreferredSize(bounds).width(),
                     kRowHeight);
  }
  void OnThemeChanged() override {
    views::View::OnThemeChanged();
    Sync(custom_active_);
  }
  void Sync(bool custom) {
    custom_active_ = custom;
    if (!GetWidget())
      return;
    const SkColor ink = Ink(*this);
    SetBackground(views::CreateRoundedRectBackground(SkColorSetA(ink, 0x14),
                                                     TrackRadius()));
    auto style = [&](Segment* button, bool selected) {
      button->RefreshHighlightRadius();
      button->GetViewAccessibility().SetIsSelected(selected);
      button->SetEnabledTextColors(SkColorSetA(ink, selected ? 0xff : 0x99));
      button->SetBackground(selected ? views::CreateRoundedRectBackground(
                                           SkColorSetA(ink, 0x24),
                                           SegmentRadius())
                                     : nullptr);
    };
    style(themes_, !custom);
    style(custom_, custom);
  }

 private:
  void Select(bool custom) {
    if (custom_active_ == custom)
      return;
    on_switch_.Run(custom);
  }
  base::RepeatingCallback<void(bool)> on_switch_;
  raw_ptr<Segment> themes_ = nullptr;
  raw_ptr<Segment> custom_ = nullptr;
  bool custom_active_ = false;
};
BEGIN_METADATA(TabSwitcher)
END_METADATA

// Auto / Light / Dark as one segmented control.
class ModeControl final : public views::View {
  METADATA_HEADER(ModeControl, views::View)
 public:
  explicit ModeControl(PickerModel& model) : model_(model) {
    SetLayoutManager(std::make_unique<views::BoxLayout>(
                         views::BoxLayout::Orientation::kHorizontal,
                         gfx::Insets(2), 2))
        ->SetDefaultFlex(1);
    const struct {
      const char* scheme;
      int name;
      int tooltip;
    } modes[] = {{"system", IDS_AUX_THEME_MODE_AUTO_SHORT, IDS_AUX_THEME_MODE_AUTO},
                 {"light", IDS_AUX_THEME_MODE_LIGHT, IDS_AUX_THEME_MODE_LIGHT},
                 {"dark", IDS_AUX_THEME_MODE_DARK, IDS_AUX_THEME_MODE_DARK}};
    for (const auto& mode : modes) {
      auto* button = AddChildView(std::make_unique<Segment>(
          base::BindRepeating(&ModeControl::Set, base::Unretained(this),
                              std::string(mode.scheme)),
          l10n_util::GetStringUTF16(mode.name)));
      button->SetTooltipText(l10n_util::GetStringUTF16(mode.tooltip));
      buttons_.push_back({button, mode.scheme});
    }
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds& bounds) const override {
    return gfx::Size(views::View::CalculatePreferredSize(bounds).width(),
                     kRowHeight);
  }
  void OnThemeChanged() override {
    views::View::OnThemeChanged();
    Sync();
  }
  void Sync() {
    if (!GetWidget())
      return;
    const SkColor ink = Ink(*this);
    SetBackground(views::CreateRoundedRectBackground(SkColorSetA(ink, 0x14),
                                                     TrackRadius()));
    for (auto& [button, scheme] : buttons_) {
      button->RefreshHighlightRadius();
      const bool selected = model_->state().scheme == scheme;
      button->GetViewAccessibility().SetIsSelected(selected);
      button->SetEnabledTextColors(SkColorSetA(ink, selected ? 0xff : 0x99));
      button->SetBackground(selected ? views::CreateRoundedRectBackground(
                                           SkColorSetA(ink, 0x24),
                                           SegmentRadius())
                                     : nullptr);
    }
  }

 private:
  void Set(std::string scheme) {
    auto& state = model_->state();
    state.scheme = std::move(scheme);
    state.scheme_set = true;
    model_->Changed();
  }
  const raw_ref<PickerModel> model_;
  std::vector<std::pair<raw_ptr<Segment>, std::string>> buttons_;
};
BEGIN_METADATA(ModeControl)
END_METADATA

// Two-way Standard | Glass selector (separate from the independent Capsule toggle).
class StyleBaseControl final : public views::View {
  METADATA_HEADER(StyleBaseControl, views::View)
 public:
  explicit StyleBaseControl(base::RepeatingCallback<void(bool)> set_glass)
      : set_glass_(std::move(set_glass)) {
    SetLayoutManager(std::make_unique<views::BoxLayout>(
                         views::BoxLayout::Orientation::kHorizontal,
                         gfx::Insets(2), 2))
        ->SetDefaultFlex(1);
    constexpr std::array labels{IDS_AUX_THEME_STYLE_STANDARD,
                                IDS_AUX_THEME_STYLE_GLASS};
    for (size_t index = 0; index < labels.size(); ++index) {
      buttons_.push_back(AddChildView(std::make_unique<Segment>(
          base::BindRepeating(&StyleBaseControl::Choose, base::Unretained(this),
                              index == 1),
          l10n_util::GetStringUTF16(labels[index]))));
    }
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds& bounds) const override {
    return gfx::Size(views::View::CalculatePreferredSize(bounds).width(),
                     kRowHeight);
  }
  void OnThemeChanged() override {
    views::View::OnThemeChanged();
    Sync();
  }
  void Sync() {
    if (!GetWidget())
      return;
    const SkColor ink = Ink(*this);
    SetBackground(views::CreateRoundedRectBackground(SkColorSetA(ink, 0x14),
                                                     TrackRadius()));
    const bool glass = aux_theme::GlassMaterial();
    for (size_t i = 0; i < buttons_.size(); ++i) {
      buttons_[i]->RefreshHighlightRadius();
      const bool selected = (i == 1) == glass;
      buttons_[i]->GetViewAccessibility().SetIsSelected(selected);
      buttons_[i]->SetEnabledTextColors(
          SkColorSetA(ink, selected ? 0xff : 0x99));
      buttons_[i]->SetBackground(
          selected ? views::CreateRoundedRectBackground(SkColorSetA(ink, 0x24),
                                                        SegmentRadius())
                   : nullptr);
    }
    SchedulePaint();
  }

 private:
  void Choose(bool glass) {
    set_glass_.Run(glass);
    Sync();
  }
  base::RepeatingCallback<void(bool)> set_glass_;
  std::vector<raw_ptr<Segment>> buttons_;
};
BEGIN_METADATA(StyleBaseControl)
END_METADATA

// Independent Capsule shape switch row inside the Window disclosure drawer.
class CapsuleRow final : public views::View {
  METADATA_HEADER(CapsuleRow, views::View)
 public:
  explicit CapsuleRow(base::RepeatingCallback<void(bool)> set_capsule)
      : set_capsule_(std::move(set_capsule)) {
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets()));
    layout->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kCenter);
    auto* label = AddChildView(Caption(IDS_AUX_THEME_STYLE_CAPSULE));
    layout->SetFlexForView(label, 1);
    toggle_ = AddChildView(std::make_unique<views::ToggleButton>(
        base::BindRepeating(&CapsuleRow::Toggled, base::Unretained(this))));
    toggle_->GetViewAccessibility().SetName(
        l10n_util::GetStringUTF16(IDS_AUX_THEME_STYLE_CAPSULE));
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    return gfx::Size(kInnerWidth, kRowHeight);
  }
  void OnThemeChanged() override {
    views::View::OnThemeChanged();
    Sync();
  }
  void Sync() {
    StyleMonochromeToggle(toggle_, *this);
    toggle_->SetIsOn(aux_theme::CapsuleStyle());
  }

 private:
  void Toggled() { set_capsule_.Run(toggle_->GetIsOn()); }
  base::RepeatingCallback<void(bool)> set_capsule_;
  raw_ptr<views::ToggleButton> toggle_ = nullptr;
};
BEGIN_METADATA(CapsuleRow)
END_METADATA

class MaterialControl final : public views::View {
  METADATA_HEADER(MaterialControl, views::View)
 public:
  explicit MaterialControl(base::RepeatingCallback<void(int)> set)
      : set_(std::move(set)) {
    SetLayoutManager(std::make_unique<views::BoxLayout>(
                         views::BoxLayout::Orientation::kHorizontal,
                         gfx::Insets(2), 2))
        ->SetDefaultFlex(1);
    const struct {
      int style;
      int name;
    } styles[] = {{0, IDS_AUX_THEME_MATERIAL_TINTED},
                  {1, IDS_AUX_THEME_MATERIAL_TRANSPARENT},
                  {2, IDS_AUX_THEME_MATERIAL_FROSTED}};
    for (const auto& entry : styles) {
      buttons_.push_back(AddChildView(std::make_unique<Segment>(
          base::BindRepeating(&MaterialControl::Choose, base::Unretained(this),
                              entry.style),
          l10n_util::GetStringUTF16(entry.name))));
      styles_.push_back(entry.style);
    }
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds& bounds) const override {
    return gfx::Size(views::View::CalculatePreferredSize(bounds).width(),
                     kRowHeight);
  }
  void OnThemeChanged() override {
    views::View::OnThemeChanged();
    Sync();
  }
  void Sync() {
    if (!GetWidget())
      return;
    const SkColor ink = Ink(*this);
    SetBackground(views::CreateRoundedRectBackground(SkColorSetA(ink, 0x14),
                                                     TrackRadius()));
    for (size_t i = 0; i < buttons_.size(); ++i) {
      buttons_[i]->RefreshHighlightRadius();
      const bool selected = aux_theme::EffectiveWindowMaterial() == styles_[i];
      buttons_[i]->GetViewAccessibility().SetIsSelected(selected);
      buttons_[i]->SetEnabledTextColors(
          SkColorSetA(ink, selected ? 0xff : 0x99));
      buttons_[i]->SetBackground(
          selected ? views::CreateRoundedRectBackground(SkColorSetA(ink, 0x24),
                                                        SegmentRadius())
                   : nullptr);
    }
    SchedulePaint();
  }

 private:
  void Choose(int style) {
    set_.Run(style);
    Sync();
  }
  base::RepeatingCallback<void(int)> set_;
  std::vector<raw_ptr<Segment>> buttons_;
  std::vector<int> styles_;
};
BEGIN_METADATA(MaterialControl)
END_METADATA

// Collapsed-by-default global Window settings disclosure row at the bottom of
// Themes: shows "Window · Standard · Solid" + trailing "All windows" tag.
class WindowDisclosureRow final : public views::Button {
  METADATA_HEADER(WindowDisclosureRow, views::Button)
 public:
  explicit WindowDisclosureRow(PressedCallback callback)
      : Button(std::move(callback)) {
    SetAnimateOnStateChange(false);
    aux::InstallAuxHighlightPath(this, &frame_metrics::ControlRadius);
    UpdateSummary();
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    return gfx::Size(kInnerWidth, kRowHeight);
  }
  void SetExpanded(bool expanded) {
    if (expanded_ == expanded)
      return;
    expanded_ = expanded;
    UpdateExpandedState();
    SchedulePaint();
  }
  bool expanded() const { return expanded_; }
  void UpdateSummary() {
    const std::u16string section =
        l10n_util::GetStringUTF16(IDS_AUX_THEME_SECTION_WINDOW);
    const std::u16string style = l10n_util::GetStringUTF16(
        aux_theme::GlassMaterial() ? IDS_AUX_THEME_STYLE_GLASS
                                   : IDS_AUX_THEME_STYLE_STANDARD);
    const int mat = aux_theme::EffectiveWindowMaterial();
    const std::u16string material = l10n_util::GetStringUTF16(
        mat == 2   ? IDS_AUX_THEME_MATERIAL_FROSTED
        : mat == 1 ? IDS_AUX_THEME_MATERIAL_TRANSPARENT
                   : IDS_AUX_THEME_MATERIAL_TINTED);
    if (aux_theme::CapsuleStyle()) {
      summary_ = l10n_util::GetStringFUTF16(
          IDS_AUX_THEME_WINDOW_SUMMARY_CAPSULE, section, style,
          l10n_util::GetStringUTF16(IDS_AUX_THEME_STYLE_CAPSULE), material);
    } else {
      summary_ = l10n_util::GetStringFUTF16(IDS_AUX_THEME_WINDOW_SUMMARY,
                                            section, style, material);
    }
    scope_tag_ = l10n_util::GetStringUTF16(IDS_AUX_THEME_ALL_WINDOWS);
    SetTooltipText(summary_);
    GetViewAccessibility().SetName(summary_ + u", " + scope_tag_);
    UpdateExpandedState();
    SchedulePaint();
  }

 protected:
  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    SchedulePaint();
  }
  void PaintButtonContents(gfx::Canvas* canvas) override {
    const SkColor ink = Ink(*this);
    const bool hot = GetState() == STATE_HOVERED || GetState() == STATE_PRESSED;
    cc::PaintFlags fill;
    fill.setAntiAlias(true);
    fill.setColor(SkColorSetA(ink, hot ? 0x24 : 0x14));
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), TrackRadius(), fill);

    const bool rtl = base::i18n::IsRTL();
    const gfx::FontList summary_font = Font(12, gfx::Font::Weight::MEDIUM);
    const gfx::FontList tag_font = Font(11, gfx::Font::Weight::NORMAL);
    const int tag_w = std::min(96, MeasureTextWidth(scope_tag_, tag_font));
    constexpr int kPad = 10;
    constexpr int kChevronSlot = 16;
    constexpr int kGap = 6;
    const int trailing_w = tag_w + kGap + kChevronSlot;
    const int summary_w =
        std::max(0, width() - 2 * kPad - trailing_w - kGap);

    const gfx::Rect summary_rect(
        rtl ? kPad + trailing_w + kGap : kPad, 0, summary_w, height());
    const gfx::Rect tag_rect(
        rtl ? kPad + kChevronSlot + kGap : width() - kPad - kChevronSlot - kGap - tag_w,
        0, tag_w, height());

    canvas->DrawStringRectWithFlags(
        summary_, summary_font, ink, summary_rect,
        (rtl ? gfx::Canvas::TEXT_ALIGN_RIGHT : gfx::Canvas::TEXT_ALIGN_LEFT) |
            gfx::Canvas::NO_SUBPIXEL_RENDERING);
    canvas->DrawStringRectWithFlags(
        scope_tag_, tag_font, SkColorSetA(ink, 0x8c), tag_rect,
        (rtl ? gfx::Canvas::TEXT_ALIGN_LEFT : gfx::Canvas::TEXT_ALIGN_RIGHT) |
            gfx::Canvas::NO_SUBPIXEL_RENDERING);

    // Disclosure chevron on trailing edge (mirrors in RTL; points down when open).
    cc::PaintFlags line;
    line.setAntiAlias(true);
    line.setStyle(cc::PaintFlags::kStroke_Style);
    line.setStrokeWidth(1.5f);
    line.setStrokeCap(cc::PaintFlags::kRound_Cap);
    line.setStrokeJoin(cc::PaintFlags::kRound_Join);
    line.setColor(SkColorSetA(ink, 0xb3));
    const float cy = height() / 2.f;
    const float cx = rtl ? kPad + 6.f : width() - kPad - 6.f;
    SkPathBuilder chevron;
    if (expanded_) {
      chevron.moveTo(cx - 3.5f, cy - 1.5f);
      chevron.lineTo(cx, cy + 2.f);
      chevron.lineTo(cx + 3.5f, cy - 1.5f);
    } else {
      const float dir = rtl ? -1.f : 1.f;
      chevron.moveTo(cx - 1.5f * dir, cy - 3.5f);
      chevron.lineTo(cx + 2.f * dir, cy);
      chevron.lineTo(cx - 1.5f * dir, cy + 3.5f);
    }
    canvas->DrawPath(chevron.detach(), line);
  }

 private:
  void UpdateExpandedState() {
    if (expanded_)
      GetViewAccessibility().SetIsExpanded();
    else
      GetViewAccessibility().SetIsCollapsed();
  }
  std::u16string summary_;
  std::u16string scope_tag_;
  bool expanded_ = false;
};
BEGIN_METADATA(WindowDisclosureRow)
END_METADATA

// Compact live preview card shown ONLY when the window behind won't reflect
// edits (draft picker or editing Default theme from an own-theme Space).
class DraftPreviewCard final : public views::View {
  METADATA_HEADER(DraftPreviewCard, views::View)
 public:
  explicit DraftPreviewCard(PickerModel& model) : model_(model) {}
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    return gfx::Size(kInnerWidth, 56);
  }
  void OnPaint(gfx::Canvas* canvas) override {
    const gfx::RectF bounds(GetLocalBounds());
    const bool dark = ShownDark(*this, model_->state());
    const auto tokens = model_->state().Tokens();
    {
      gfx::ScopedCanvas clip(canvas);
      canvas->ClipPath(gfx::ContinuousRoundRectPath(bounds, 12), true);
      ThemedBackground::PaintAura(
          canvas, bounds, aux_theme::ShownShades(tokens, dark),
          aux_theme::AuraOf(tokens), dark, base::i18n::IsRTL(),
          ThemedBackground::AuraLayout::kTile);
    }
    cc::PaintFlags edge;
    edge.setAntiAlias(true);
    edge.setStyle(cc::PaintFlags::kStroke_Style);
    edge.setStrokeWidth(1);
    edge.setColor(SkColorSetA(Ink(*this), 0x26));
    gfx::RectF line = bounds;
    line.Inset(0.5f);
    canvas->DrawRoundRect(line, 11.5f, edge);
  }

 private:
  const raw_ref<PickerModel> model_;
};
BEGIN_METADATA(DraftPreviewCard)
END_METADATA

// The color plane: hue across, light to deep down, drawn smooth. Each theme
// color is a ring on it; drag one, or press anywhere to move the selected one.
class ColorPlane final : public views::View {
  METADATA_HEADER(ColorPlane, views::View)
 public:
  explicit ColorPlane(PickerModel& model) : model_(model) {
    SetFocusBehavior(FocusBehavior::ALWAYS);
    GetViewAccessibility().SetRole(ax::mojom::Role::kGroup);
    GetViewAccessibility().SetName(
        l10n_util::GetStringUTF16(IDS_AUX_THEME_COLOR_FIELD));
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    return gfx::Size(kInnerWidth, kFieldHeight);
  }
  void OnPaint(gfx::Canvas* canvas) override {
    const gfx::RectF bounds(GetLocalBounds());
    const float scale = canvas->image_scale();
    const gfx::Size pixels(std::ceil(bounds.width() * scale),
                           std::ceil(bounds.height() * scale));
    if (plane_.isNull() || plane_size_ != pixels) {
      plane_size_ = pixels;
      SkBitmap bitmap;
      bitmap.allocN32Pixels(pixels.width(), pixels.height());
      for (int y = 0; y < pixels.height(); ++y) {
        for (int x = 0; x < pixels.width(); ++x) {
          *bitmap.getAddr32(x, y) = FieldColor(
              {x / float(std::max(1, pixels.width() - 1)),
               y / float(std::max(1, pixels.height() - 1))});
        }
      }
      bitmap.setImmutable();
      plane_ = gfx::ImageSkia(gfx::ImageSkiaRep(bitmap, scale));
    }
    {
      gfx::ScopedCanvas clip(canvas);
      canvas->ClipPath(gfx::ContinuousRoundRectPath(bounds, 12), true);
      canvas->DrawImageInt(plane_, 0, 0);
    }
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setStyle(cc::PaintFlags::kStroke_Style);
    flags.setStrokeWidth(1);
    flags.setColor(SkColorSetA(Ink(*this), 0x26));
    gfx::RectF edge = bounds;
    edge.Inset(0.5f);
    canvas->DrawRoundRect(edge, 11.5f, flags);
    flags.setStyle(cc::PaintFlags::kFill_Style);
    const auto& state = model_->state();
    for (size_t i = 0; i < state.colors.size(); ++i) {
      const gfx::PointF center = Center(i);
      const bool selected = i == state.selected;
      const float radius = selected ? 12.5f : 9.5f;
      flags.setColor(SkColorSetA(SK_ColorBLACK, 0x40));
      canvas->DrawCircle(center + gfx::Vector2dF(0, 1), radius + 1.5f, flags);
      flags.setColor(SK_ColorWHITE);
      canvas->DrawCircle(center, radius, flags);
      flags.setColor(state.colors[i]);
      canvas->DrawCircle(center, radius - 3, flags);
    }
    if (HasFocus()) {
      cc::PaintFlags ring;
      ring.setAntiAlias(true);
      ring.setStyle(cc::PaintFlags::kStroke_Style);
      ring.setStrokeWidth(2);
      ring.setColor(
          GetColorProvider()->GetColor(ui::kColorFocusableBorderFocused));
      gfx::RectF focus = bounds;
      focus.Inset(1);
      canvas->DrawRoundRect(focus, 11, ring);
    }
  }
  bool OnMousePressed(const ui::MouseEvent& event) override {
    if (!event.IsOnlyLeftMouseButton())
      return false;
    RequestFocus();
    auto& state = model_->state();
    std::optional<size_t> nearest;
    float best = 18 * 18;
    for (size_t i = 0; i < state.points.size(); ++i) {
      const float distance = (Center(i) - event.location_f()).LengthSquared();
      if (distance < best) {
        best = distance;
        nearest = i;
      }
    }
    grab_ = gfx::Vector2dF();
    if (nearest) {
      state.selected = *nearest;
      grab_ = Center(*nearest) - event.location_f();
      model_->Changed();
      return true;
    }
    SetSelectedPoint(ToUnit(event.location_f()));
    return true;
  }
  bool OnMouseDragged(const ui::MouseEvent& event) override {
    SetSelectedPoint(ToUnit(event.location_f() + grab_));
    return true;
  }
  bool OnKeyPressed(const ui::KeyEvent& event) override {
    auto& state = model_->state();
    gfx::Vector2dF step;
    switch (event.key_code()) {
      case ui::VKEY_LEFT:
        step = {-0.02f, 0};
        break;
      case ui::VKEY_RIGHT:
        step = {0.02f, 0};
        break;
      case ui::VKEY_UP:
        step = {0, -0.04f};
        break;
      case ui::VKEY_DOWN:
        step = {0, 0.04f};
        break;
      default:
        return false;
    }
    gfx::PointF point = state.points[state.selected] + step;
    point.SetToMax({0, 0});
    point.SetToMin({1, 1});
    SetSelectedPoint(point);
    return true;
  }
  void OnFocus() override { SchedulePaint(); }
  void OnBlur() override { SchedulePaint(); }

 private:
  gfx::RectF Area() const {
    gfx::RectF area(GetLocalBounds());
    area.Inset(kFieldInset);
    return area;
  }
  gfx::PointF Center(size_t i) const {
    const gfx::RectF area = Area();
    const auto& point = model_->state().points[i];
    return gfx::PointF(area.x() + point.x() * area.width(),
                       area.y() + point.y() * area.height());
  }
  gfx::PointF ToUnit(gfx::PointF point) const {
    const gfx::RectF area = Area();
    return gfx::PointF(
        std::clamp((point.x() - area.x()) / area.width(), 0.f, 1.f),
        std::clamp((point.y() - area.y()) / area.height(), 0.f, 1.f));
  }
  void SetSelectedPoint(gfx::PointF point) {
    auto& state = model_->state();
    state.points[state.selected] = point;
    state.colors[state.selected] = FieldColor(point);
    state.Customized();
    model_->Changed();
  }
  const raw_ref<PickerModel> model_;
  gfx::ImageSkia plane_;
  gfx::Size plane_size_;
  gfx::Vector2dF grab_;
};
BEGIN_METADATA(ColorPlane)
END_METADATA

// A 30px uniform round swatch button for selecting a color stop.
class SwatchButton final : public views::Button {
  METADATA_HEADER(SwatchButton, views::Button)
 public:
  SwatchButton(PressedCallback callback,
               std::vector<SkColor> colors,
               std::u16string name)
      : Button(std::move(callback)), colors_(std::move(colors)) {
    SetAnimateOnStateChange(false);
    SetRoleName(std::move(name));
    views::InstallCircleHighlightPathGenerator(this);
  }
  void SetRoleName(std::u16string name) {
    SetTooltipText(name);
    GetViewAccessibility().SetName(name);
  }
  void SetColors(std::vector<SkColor> colors) {
    colors_ = std::move(colors);
    SchedulePaint();
  }
  void SetSelected(bool selected) {
    if (selected_ == selected)
      return;
    selected_ = selected;
    GetViewAccessibility().SetIsSelected(selected);
    SchedulePaint();
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    return gfx::Size(kRowHeight, kRowHeight);
  }

 protected:
  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    SchedulePaint();
  }
  void PaintButtonContents(gfx::Canvas* canvas) override {
    const gfx::PointF center = gfx::RectF(GetLocalBounds()).CenterPoint();
    const bool hot = GetState() == STATE_HOVERED || GetState() == STATE_PRESSED;
    const float radius = hot && !selected_ ? 10.5f : 9.5f;
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    FillDiagonal(flags, colors_,
                 gfx::RectF(center.x() - radius, center.y() - radius,
                            radius * 2, radius * 2));
    canvas->DrawCircle(center, radius, flags);
    cc::PaintFlags edge;
    edge.setAntiAlias(true);
    edge.setStyle(cc::PaintFlags::kStroke_Style);
    edge.setStrokeWidth(1);
    edge.setColor(SkColorSetA(Ink(*this), 0x4d));
    canvas->DrawCircle(center, radius - 0.5f, edge);
    if (selected_) {
      edge.setStrokeWidth(2);
      edge.setColor(Ink(*this));
      canvas->DrawCircle(center, 13.f, edge);
    }
  }

 private:
  std::vector<SkColor> colors_;
  bool selected_ = false;
};
BEGIN_METADATA(SwatchButton)
END_METADATA

// One 30px row: [●][●][●][+] + selected role label + #RRGGBB + ×.
class ColorsRow final : public views::View, public views::TextfieldController {
  METADATA_HEADER(ColorsRow, views::View)
 public:
  explicit ColorsRow(PickerModel& model) : model_(model) {
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets(), 4));
    layout->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kCenter);
    auto* stops = AddChildView(std::make_unique<views::View>());
    stops->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets(), 2));
    for (size_t i = 0; i < kMaxColors; ++i) {
      chips_.push_back(stops->AddChildView(std::make_unique<SwatchButton>(
          base::BindRepeating(&ColorsRow::Select, base::Unretained(this), i),
          std::vector<SkColor>{kDefaultColor},
          l10n_util::GetStringUTF16(RoleNameId(i, kMaxColors)))));
    }
    add_ = stops->AddChildView(std::make_unique<GlyphButton>(
        base::BindRepeating(&ColorsRow::Add, base::Unretained(this)),
        Glyph::kAdd, l10n_util::GetStringUTF16(IDS_AUX_THEME_ADD_COLOR)));

    role_ = AddChildView(std::make_unique<views::Label>(
        std::u16string(), views::style::CONTEXT_LABEL,
        views::style::STYLE_SECONDARY));
    role_->SetFontList(Font(12, gfx::Font::Weight::MEDIUM));
    role_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    role_->SetElideBehavior(gfx::ELIDE_TAIL);
    role_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 2, 0, 0));
    layout->SetFlexForView(role_, 1);

    // The selected color as #RRGGBB; stays LTR in RTL locales.
    hex_ = AddChildView(std::make_unique<views::Textfield>());
    hex_->set_controller(this);
    hex_->SetPreferredSize(gfx::Size(76, kRowHeight));
    hex_->SetFontList(Font(12, gfx::Font::Weight::NORMAL));
    hex_->GetViewAccessibility().SetName(
        l10n_util::GetStringUTF16(IDS_AUX_THEME_HEX_FIELD));
    hex_->SetPlaceholderText(u"#RRGGBB");
    hex_->ChangeTextDirectionAndLayoutAlignment(base::i18n::LEFT_TO_RIGHT);

    remove_ = AddChildView(std::make_unique<GlyphButton>(
        base::BindRepeating(&ColorsRow::Remove, base::Unretained(this)),
        Glyph::kRemove, l10n_util::GetStringUTF16(IDS_AUX_THEME_REMOVE_COLOR)));
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    return gfx::Size(kInnerWidth, kRowHeight);
  }
  bool HandleKeyEvent(views::Textfield*, const ui::KeyEvent& event) override {
    if (event.type() == ui::EventType::kKeyPressed &&
        event.key_code() == ui::VKEY_RETURN) {
      Commit();
      return true;
    }
    return false;
  }
  void OnAfterUserAction(views::Textfield*) override {
    if (Read())
      Commit();
  }
  void Sync() {
    const auto& state = model_->state();
    const size_t count = state.colors.size();
    for (size_t i = 0; i < chips_.size(); ++i) {
      const bool shown = i < count;
      chips_[i]->SetVisible(shown);
      if (shown) {
        chips_[i]->SetColors({state.colors[i]});
        chips_[i]->SetRoleName(l10n_util::GetStringUTF16(RoleNameId(i, count)));
      }
      chips_[i]->SetSelected(count > 1 && i == state.selected);
    }
    const bool show_add = count < kMaxColors;
    if (add_->GetVisible() != show_add) {
      add_->SetVisible(show_add);
      InvalidateLayout();
    }
    remove_->SetEnabled(count > 1);
    const std::u16string active_role =
        l10n_util::GetStringUTF16(RoleNameId(state.selected, count));
    role_->SetText(active_role);
    role_->SetTooltipText(active_role);
    if (!hex_->HasFocus()) {
      hex_->SetText(state.colored
                        ? base::UTF8ToUTF16(Hex(state.colors[state.selected]))
                        : u"");
    }
  }

 private:
  std::optional<SkColor> Read() const {
    std::string text = base::UTF16ToUTF8(hex_->GetText());
    base::TrimWhitespaceASCII(text, base::TRIM_ALL, &text);
    if (!text.empty() && text[0] != '#')
      text = "#" + text;
    return Parse(&text);
  }
  void Commit() {
    const auto color = Read();
    if (!color)
      return;
    auto& state = model_->state();
    if (state.colored && state.colors[state.selected] == *color)
      return;
    state.colors[state.selected] = *color;
    state.points[state.selected] = FieldPoint(*color);
    state.Customized();
    model_->Changed();
  }
  void Select(size_t i) {
    model_->state().selected = i;
    model_->Changed();
  }
  void Add() {
    auto& state = model_->state();
    if (state.colors.size() >= kMaxColors)
      return;
    gfx::PointF point = state.points[state.selected];
    point.set_x(std::fmod(point.x() + 0.33f, 1.f));
    state.points.push_back(point);
    state.colors.push_back(FieldColor(point));
    state.selected = state.colors.size() - 1;
    state.Customized();
    model_->Changed();
  }
  void Remove() {
    auto& state = model_->state();
    if (state.colors.size() < 2)
      return;
    state.colors.erase(state.colors.begin() + state.selected);
    state.points.erase(state.points.begin() + state.selected);
    state.selected = std::min(state.selected, state.colors.size() - 1);
    state.Customized();
    model_->Changed();
  }
  const raw_ref<PickerModel> model_;
  std::vector<raw_ptr<SwatchButton>> chips_;
  raw_ptr<GlyphButton> add_ = nullptr;
  raw_ptr<views::Label> role_ = nullptr;
  raw_ptr<views::Textfield> hex_ = nullptr;
  raw_ptr<GlyphButton> remove_ = nullptr;
};
BEGIN_METADATA(ColorsRow)
END_METADATA

// Circular "…" button at the top-trailing corner of a saved theme tile,
// backed by a popup-shaded chip + hairline so it reads on any color.
class TileMoreButton final : public views::Button {
  METADATA_HEADER(TileMoreButton, views::Button)
 public:
  TileMoreButton(PressedCallback callback, std::u16string name)
      : Button(std::move(callback)) {
    SetAnimateOnStateChange(false);
    SetTooltipText(name);
    GetViewAccessibility().SetName(name);
    views::InstallCircleHighlightPathGenerator(this);
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    return gfx::Size(22, 22);
  }

 protected:
  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    SchedulePaint();
  }
  void PaintButtonContents(gfx::Canvas* canvas) override {
    const SkColor shade = BubbleShade(*this);
    const SkColor ink = Ink(*this);
    const bool hot = GetState() == STATE_HOVERED || GetState() == STATE_PRESSED;
    const gfx::PointF center = gfx::RectF(GetLocalBounds()).CenterPoint();
    cc::PaintFlags fill;
    fill.setAntiAlias(true);
    // Dense popup-shaded chip so dots keep crisp contrast over bright or dark swatches.
    fill.setColor(SkColorSetA(shade, hot ? 0xf2 : 0xdc));
    canvas->DrawCircle(center, 10.5f, fill);
    cc::PaintFlags edge;
    edge.setAntiAlias(true);
    edge.setStyle(cc::PaintFlags::kStroke_Style);
    edge.setStrokeWidth(1.f);
    edge.setColor(aux_theme::GlassHairline(shade));
    canvas->DrawCircle(center, 10.f, edge);
    cc::PaintFlags dot;
    dot.setAntiAlias(true);
    dot.setColor(ink);
    for (float dx : {-4.f, 0.f, 4.f})
      canvas->DrawCircle(center + gfx::Vector2dF(dx, 0), 1.2f, dot);
  }
};
BEGIN_METADATA(TileMoreButton)
END_METADATA

// One theme tile: built-in (inherits effect/aura) or saved custom (paints and
// applies its full saved look, with a top-trailing `…` menu + inline rename).
class ThemeTile final : public views::Button,
                        public views::ContextMenuController,
                        public views::TextfieldController {
  METADATA_HEADER(ThemeTile, views::Button)
 public:
  ThemeTile(PressedCallback callback,
            PickerModel& model,
            base::DictValue tokens,
            std::u16string name,
            std::string saved_id = {})
      : Button(std::move(callback)),
        model_(model),
        tokens_(std::move(tokens)),
        name_(std::move(name)),
        saved_id_(std::move(saved_id)) {
    SetAnimateOnStateChange(false);
    SetTooltipText(name_);
    GetViewAccessibility().SetName(name_);
    views::InstallRoundRectHighlightPathGenerator(
        this,
        // The keyboard's ring stays inside the grid's edges.
        gfx::Insets::TLBR(3, 3, kTileHeight - kTileShadeHeight + 3, 3), 8);
    if (is_saved()) {
      set_context_menu_controller(this);
      more_ = AddChildView(std::make_unique<TileMoreButton>(
          base::BindRepeating(&ThemeTile::OnMorePressed, base::Unretained(this)),
          l10n_util::GetStringFUTF16(IDS_AUX_THEME_TILE_MORE, name_)));
      more_->SetVisible(false);
    }
  }
  ~ThemeTile() override { set_context_menu_controller(nullptr); }

  bool is_saved() const { return !saved_id_.empty(); }
  const std::string& saved_id() const { return saved_id_; }
  const base::DictValue& tokens() const { return tokens_; }
  const std::u16string& title() const { return name_; }

  bool Shows(const ThemeState& state) const {
    if (is_saved())
      return SameSavedLook(tokens_, state.Tokens());
    if (tokens_.FindString("tint") == nullptr)
      return !state.colored;
    const auto current = state.Tokens();
    return Equal(tokens_.FindString("tint"), current.FindString("tint")) &&
           Equal(tokens_.FindList("colors"), current.FindList("colors")) &&
           Equal(tokens_.FindDict("modes"), current.FindDict("modes"));
  }

  void SetSelected(bool selected) {
    if (selected_ == selected)
      return;
    selected_ = selected;
    GetViewAccessibility().SetIsSelected(selected);
    SchedulePaint();
  }

  void UpdateMoreVisibility() {
    if (!more_)
      return;
    const bool show =
        !renaming_ &&
        (IsMouseHovered() || HasFocus() || more_->HasFocus() ||
         model_->IsTileMenuOpen(saved_id_));
    if (more_->GetVisible() != show)
      more_->SetVisible(show);
  }

  void BeginRename() {
    if (!is_saved() || renaming_)
      return;
    renaming_ = true;
    if (more_)
      more_->SetVisible(false);
    if (!rename_field_) {
      rename_field_ = AddChildView(std::make_unique<views::Textfield>());
      rename_field_->set_controller(this);
      rename_field_->SetFontList(Font(11, gfx::Font::Weight::MEDIUM));
      rename_field_->SetHorizontalAlignment(gfx::ALIGN_CENTER);
      rename_field_->GetViewAccessibility().SetName(
          l10n_util::GetStringUTF16(IDS_AUX_THEME_RENAME_FIELD));
    }
    rename_field_->SetText(name_);
    rename_field_->SetVisible(true);
    DeprecatedLayoutImmediately();
    rename_field_->RequestFocus();
    rename_field_->SelectAll(false);
    SchedulePaint();
  }

  void Layout(PassKey) override {
    LayoutSuperclass<views::Button>(this);
    if (more_) {
      const int kSize = 22;
      const int kInset = 5;
      const int x =
          base::i18n::IsRTL() ? kInset : std::max(kInset, width() - kInset - kSize);
      more_->SetBounds(x, kInset, kSize, kSize);
    }
    if (rename_field_ && rename_field_->GetVisible()) {
      rename_field_->SetBounds(0, kTileShadeHeight + 2, width(), 22);
    }
  }

  bool OnKeyPressed(const ui::KeyEvent& event) override {
    // RootView omits Shift+F10 on macOS; handle it explicitly so keyboard users
    // can open the saved-theme context menu from a focused tile.
    if (is_saved() && !renaming_ &&
        ((event.key_code() == ui::VKEY_F10 && event.IsShiftDown()) ||
         event.key_code() == ui::VKEY_APPS)) {
      ShowContextMenu(GetKeyboardContextMenuLocation(),
                      ui::mojom::MenuSourceType::kKeyboard);
      return true;
    }
    return views::Button::OnKeyPressed(event);
  }

  // views::ContextMenuController:
  void ShowContextMenuForViewImpl(views::View*,
                                  const gfx::Point& point,
                                  ui::mojom::MenuSourceType source) override {
    if (is_saved())
      model_->ShowSavedTileMenu(saved_id_, gfx::Rect(point, gfx::Size()), source);
  }

  // views::TextfieldController:
  bool HandleKeyEvent(views::Textfield*, const ui::KeyEvent& event) override {
    if (!renaming_ || event.type() != ui::EventType::kKeyPressed)
      return false;
    if (event.key_code() == ui::VKEY_RETURN) {
      FinishRename(/*commit=*/true, /*restore_focus=*/true);
      return true;
    }
    if (event.key_code() == ui::VKEY_ESCAPE) {
      FinishRename(/*commit=*/false, /*restore_focus=*/true);
      return true;
    }
    return false;
  }
  void OnDidChangeFocus(views::View* focused_before,
                        views::View* focused_now) {
    if (renaming_ && focused_before == rename_field_ &&
        focused_now != rename_field_) {
      // Defer grid rebuild off the FocusManager stack and don't steal focus
      // back from whatever view just received it.
      FinishRename(/*commit=*/true, /*restore_focus=*/false);
    }
  }

 protected:
  void OnMouseEntered(const ui::MouseEvent& event) override {
    views::Button::OnMouseEntered(event);
    UpdateMoreVisibility();
  }
  void OnMouseExited(const ui::MouseEvent& event) override {
    views::Button::OnMouseExited(event);
    UpdateMoreVisibility();
  }
  void OnFocus() override {
    views::Button::OnFocus();
    UpdateMoreVisibility();
  }
  void OnBlur() override {
    views::Button::OnBlur();
    UpdateMoreVisibility();
  }
  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    UpdateMoreVisibility();
    SchedulePaint();
  }
  void PaintButtonContents(gfx::Canvas* canvas) override {
    const SkColor ink = Ink(*this);
    const bool dark = ShownDark(*this, model_->state());
    const bool hot = GetState() == STATE_HOVERED || GetState() == STATE_PRESSED;
    const gfx::RectF shade(0, 0, width(), kTileShadeHeight);
    {
      gfx::ScopedCanvas clip(canvas);
      canvas->ClipPath(gfx::ContinuousRoundRectPath(shade, kTileRadius), true);
      base::DictValue look = tokens_.Clone();
      if (!is_saved()) {
        // Built-in tiles reflect the current Flat/Aura choice.
        // Saved custom themes always paint their own saved look verbatim.
        if (model_->state().flat)
          look.Set("effect", "flat");
        if (!model_->state().aura.empty())
          look.Set("aura", model_->state().aura.Clone());
      }
      ThemedBackground::PaintAura(canvas, shade, aux_theme::ShownShades(look, dark),
                                  aux_theme::AuraOf(look), dark, base::i18n::IsRTL(),
                                  ThemedBackground::AuraLayout::kTile);
    }

    // Subtle hairline inside swatch edge.
    cc::PaintFlags edge;
    edge.setAntiAlias(true);
    edge.setStyle(cc::PaintFlags::kStroke_Style);
    edge.setStrokeWidth(1.f);
    edge.setColor(SkColorSetA(ink, hot ? 0x59 : 0x26));
    gfx::RectF inner = shade;
    inner.Inset(0.5f);
    canvas->DrawRoundRect(inner, kTileRadius - 0.5f, edge);

    if (selected_)
      PaintChosen(canvas, shade);

    if (!renaming_) {
      canvas->DrawStringRectWithFlags(
          name_,
          Font(11, selected_ ? gfx::Font::Weight::MEDIUM
                             : gfx::Font::Weight::NORMAL),
          SkColorSetA(ink, selected_ ? 0xff : 0xb3),
          gfx::Rect(0, kTileShadeHeight + 5, width(), 16),
          gfx::Canvas::TEXT_ALIGN_CENTER);
    }
  }

 private:
  template <typename T>
  static bool Equal(const T* a, const T* b) {
    return a && b ? *a == *b : a == b;
  }

  // A ring just inside the swatch, parted from its color by a line of the
  // picker's own shade, and a check: neither depends on the theme's colors.
  void PaintChosen(gfx::Canvas* canvas, gfx::RectF shade) {
    const SkColor ink = Ink(*this);
    cc::PaintFlags ring;
    ring.setAntiAlias(true);
    ring.setStyle(cc::PaintFlags::kStroke_Style);
    ring.setStrokeWidth(2.f);
    ring.setColor(ink);
    gfx::RectF line = shade;
    line.Inset(1.f);
    canvas->DrawRoundRect(line, kTileRadius - 1, ring);
    ring.setStrokeWidth(1.5f);
    ring.setColor(BubbleShade(*this));
    line.Inset(1.75f);
    canvas->DrawRoundRect(line, kTileRadius - 2.75f, ring);

    const gfx::PointF center(
        base::i18n::IsRTL() ? 15.f : shade.right() - 15.f,
        shade.bottom() - 15.f);
    cc::PaintFlags disc;
    disc.setAntiAlias(true);
    disc.setColor(ink);
    canvas->DrawCircle(center, 8.f, disc);
    cc::PaintFlags mark;
    mark.setAntiAlias(true);
    mark.setStyle(cc::PaintFlags::kStroke_Style);
    mark.setStrokeWidth(1.6f);
    mark.setStrokeCap(cc::PaintFlags::kRound_Cap);
    mark.setStrokeJoin(cc::PaintFlags::kRound_Join);
    mark.setColor(color_utils::GetColorWithMaxContrast(ink));
    SkPathBuilder check;
    check.moveTo(center.x() - 3.2f, center.y() + 0.2f);
    check.lineTo(center.x() - 0.9f, center.y() + 2.5f);
    check.lineTo(center.x() + 3.4f, center.y() - 2.3f);
    canvas->DrawPath(check.detach(), mark);
  }

  void OnMorePressed(const ui::Event& event) {
    if (!more_)
      return;
    model_->ShowSavedTileMenu(saved_id_, more_->GetBoundsInScreen(),
                              ui::GetMenuSourceTypeForEvent(event));
  }

  void FinishRename(bool commit, bool restore_focus) {
    if (!renaming_ || finishing_rename_)
      return;
    finishing_rename_ = true;
    std::u16string text = rename_field_ ? std::u16string(rename_field_->GetText())
                                        : std::u16string();
    renaming_ = false;
    if (rename_field_)
      rename_field_->SetVisible(false);
    finishing_rename_ = false;
    SchedulePaint();
    UpdateMoreVisibility();
    if (commit) {
      std::u16string trimmed;
      base::TrimWhitespace(text, base::TRIM_ALL, &trimmed);
      if (!trimmed.empty() && trimmed != name_) {
        // Always post off the Textfield/FocusManager stack so RebuildSavedGrid
        // never destroys `this` while its own event handler is running.
        const std::string id = saved_id_;
        base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
            FROM_HERE,
            base::BindOnce(
                [](base::WeakPtr<ThemeTile> self, std::string id,
                   std::u16string name, bool restore) {
                  if (self)
                    self->model_->CommitTileRename(id, name, restore);
                },
                weak_.GetWeakPtr(), id, std::move(trimmed), restore_focus));
        return;
      }
    }
    if (restore_focus)
      RequestFocus();
  }

  const raw_ref<PickerModel> model_;
  const base::DictValue tokens_;
  const std::u16string name_;
  const std::string saved_id_;
  raw_ptr<TileMoreButton> more_ = nullptr;
  raw_ptr<views::Textfield> rename_field_ = nullptr;
  bool selected_ = false;
  bool renaming_ = false;
  bool finishing_rename_ = false;
  base::WeakPtrFactory<ThemeTile> weak_{this};
};
BEGIN_METADATA(ThemeTile)
END_METADATA

// Helper focus-loss subclass for inline tile rename (commits on focus loss,
// reverts to previous name if empty).
class RenameCommitObserver final : public views::FocusChangeListener {
 public:
  explicit RenameCommitObserver(views::View* root) : root_(root) {}
  void Start(views::FocusManager* fm) {
    if (fm_ == fm)
      return;
    Stop();
    fm_ = fm;
    if (fm_)
      fm_->AddFocusChangeListener(this);
  }
  void Stop() {
    if (fm_) {
      fm_->RemoveFocusChangeListener(this);
      fm_ = nullptr;
    }
  }
  ~RenameCommitObserver() override { Stop(); }
  void OnWillChangeFocus(views::View*, views::View*) override {}
  void OnDidChangeFocus(views::View* focused_before,
                        views::View* focused_now) override {
    if (!focused_before || !root_)
      return;
    if (auto* tile = views::AsViewClass<ThemeTile>(focused_before->parent())) {
      tile->OnDidChangeFocus(focused_before, focused_now);
    }
    for (views::View* v : {focused_before, focused_now}) {
      for (views::View* cur = v; cur && cur != root_; cur = cur->parent()) {
        if (auto* tile = views::AsViewClass<ThemeTile>(cur)) {
          tile->UpdateMoreVisibility();
          break;
        }
      }
    }
  }

 private:
  raw_ptr<views::View> root_ = nullptr;
  raw_ptr<views::FocusManager> fm_ = nullptr;
};

// Even 3-column grid of built-in or saved theme tiles.
class ThemeGrid final : public views::View {
  METADATA_HEADER(ThemeGrid, views::View)
 public:
  explicit ThemeGrid(PickerModel& model) : model_(model) {}

  ThemeTile* Add(base::DictValue tokens,
                 std::u16string name,
                 std::string saved_id = {}) {
    auto* tile = AddChildView(std::make_unique<ThemeTile>(
        base::BindRepeating(&ThemeGrid::Choose, base::Unretained(this),
                            tiles_.size()),
        *model_, std::move(tokens), std::move(name), std::move(saved_id)));
    tiles_.push_back(tile);
    return tile;
  }

  void Clear() {
    tiles_.clear();
    RemoveAllChildViews();
  }

  bool empty() const { return tiles_.empty(); }

  ThemeTile* FindBySavedId(const std::string& id) {
    for (auto& tile : tiles_) {
      if (tile->saved_id() == id)
        return tile.get();
    }
    return nullptr;
  }

  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    if (tiles_.empty())
      return gfx::Size(kInnerWidth, 0);
    const int rows =
        (static_cast<int>(tiles_.size()) + kTileColumns - 1) / kTileColumns;
    return gfx::Size(kInnerWidth,
                     rows * kTileHeight + (rows - 1) * kTileRowGap);
  }

  void Layout(PassKey) override {
    if (tiles_.empty())
      return;
    const int cell = (width() - (kTileColumns - 1) * kTileGap) / kTileColumns;
    for (size_t i = 0; i < tiles_.size(); ++i) {
      const int column = static_cast<int>(i) % kTileColumns;
      const int row = static_cast<int>(i) / kTileColumns;
      tiles_[i]->SetBounds(column * (cell + kTileGap),
                           row * (kTileHeight + kTileRowGap), cell,
                           kTileHeight);
    }
  }

  // Highlights the first matching tile unless `already_matched` is true.
  // Returns true if a tile in this grid matched.
  bool Sync(bool already_matched = false,
            const std::string& preferred_saved_id = {}) {
    bool any = already_matched;
    ThemeTile* matched = nullptr;
    if (!any && !preferred_saved_id.empty()) {
      if (auto* pref = FindBySavedId(preferred_saved_id);
          pref && pref->Shows(model_->state())) {
        matched = pref;
        any = true;
      }
    }
    for (auto& tile : tiles_) {
      bool shown = false;
      if (matched) {
        shown = (tile.get() == matched);
      } else if (!any && tile->Shows(model_->state())) {
        shown = true;
        any = true;
      }
      tile->SetSelected(shown);
      tile->UpdateMoreVisibility();
      tile->SchedulePaint();
    }
    return any && !already_matched;
  }

 private:
  void Choose(size_t index) {
    if (index >= tiles_.size())
      return;
    auto* tile = tiles_[index].get();
    if (tile->is_saved()) {
      model_->ChooseSaved(tile->saved_id(), tile->tokens());
    } else {
      model_->ChooseBuiltIn(tile->tokens());
    }
  }

  const raw_ref<PickerModel> model_;
  std::vector<raw_ptr<ThemeTile>> tiles_;
};
BEGIN_METADATA(ThemeGrid)
END_METADATA

// Single-row 30px slider: [Label (shared col)] [Track + Thumb] [36px right %].
class ThemeSlider final : public views::View {
  METADATA_HEADER(ThemeSlider, views::View)
 public:
  enum class Kind {
    kIntensity,
    kGrain,
    kHeight,
    kSpread,
    kGlow,
    kBlur,
    kSidebarOpacity,
  };
  ThemeSlider(PickerModel& model, Kind kind, int label_width)
      : model_(model), kind_(kind), label_width_(label_width) {
    SetFocusBehavior(FocusBehavior::ALWAYS);
    const auto name = l10n_util::GetStringUTF16(NameId());
    GetViewAccessibility().SetRole(ax::mojom::Role::kSlider);
    label_ = AddChildView(Caption(NameId()));
    // The row under Material says "Opacity"; the whole name is the sidebar's.
    const auto full_name =
        kind_ == Kind::kSidebarOpacity
            ? l10n_util::GetStringUTF16(IDS_AUX_THEME_SIDEBAR_OPACITY)
            : name;
    GetViewAccessibility().SetName(full_name);
    label_->SetTooltipText(full_name);
    value_ = AddChildView(std::make_unique<views::Label>(
        std::u16string(), views::style::CONTEXT_LABEL,
        views::style::STYLE_SECONDARY));
    value_->SetFontList(Font(12, gfx::Font::Weight::NORMAL));
    value_->SetHorizontalAlignment(gfx::ALIGN_RIGHT);
  }
  void Sync() {
    const auto text = base::UTF8ToUTF16(
        base::StringPrintf("%d%%", static_cast<int>(std::round(Value() * 100))));
    value_->SetText(text);
    GetViewAccessibility().SetValue(text);
    SchedulePaint();
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    return gfx::Size(kInnerWidth, kRowHeight);
  }
  void Layout(PassKey) override {
    const int lw = std::min(label_width_, width() / 2);
    label_->SetBounds(0, 0, lw, height());
    value_->SetBounds(std::max(0, width() - kSliderValueWidth), 0,
                      kSliderValueWidth, height());
  }
  void OnPaint(gfx::Canvas* canvas) override {
    const SkColor ink = Ink(*this);
    const gfx::RectF track = Track();
    if (track.width() <= 0)
      return;
    const bool rtl = base::i18n::IsRTL();
    const float fraction = static_cast<float>(Fraction());
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    const auto& state = model_->state();
    if (kind_ == Kind::kIntensity) {
      flags.setColor(SkColorSetA(ink, 0x1f));
      canvas->DrawRoundRect(track, track.height() / 2, flags);
      const SkPoint points[2] = {
          SkPoint::Make(rtl ? track.right() : track.x(), 0),
          SkPoint::Make(rtl ? track.x() : track.right(), 0)};
      const SkColor4f colors[2] = {
          SkColor4f::FromColor(SK_ColorTRANSPARENT),
          SkColor4f::FromColor(state.colors.front())};
      flags.setColor(SK_ColorWHITE);
      flags.setShader(cc::PaintShader::MakeLinearGradient(
          points, colors, nullptr, 2, SkTileMode::kClamp));
      canvas->DrawRoundRect(track, track.height() / 2, flags);
      flags.setShader(nullptr);
    } else {
      flags.setColor(SkColorSetA(ink, 0x1f));
      canvas->DrawRoundRect(track, track.height() / 2, flags);
      gfx::RectF filled = track;
      const float fill_w = std::max(track.height(), track.width() * fraction);
      filled.set_width(fill_w);
      if (rtl)
        filled.set_x(track.right() - fill_w);
      flags.setColor(SkColorSetA(ink, 0x8c));
      canvas->DrawRoundRect(filled, track.height() / 2, flags);
    }
    cc::PaintFlags edge;
    edge.setAntiAlias(true);
    edge.setStyle(cc::PaintFlags::kStroke_Style);
    edge.setStrokeWidth(1);
    edge.setColor(SkColorSetA(ink, 0x1f));
    canvas->DrawRoundRect(track, track.height() / 2, edge);

    const gfx::PointF thumb(
        rtl ? track.right() - track.width() * fraction
            : track.x() + track.width() * fraction,
        track.CenterPoint().y());
    // Drop shadow + crisp white thumb + subtle hairline so the thumb stays
    // clearly legible even where an Intensity gradient matches the popup shade.
    flags.setColor(SkColorSetA(SK_ColorBLACK, 0x40));
    canvas->DrawCircle(thumb + gfx::Vector2dF(0, 1), 8.f, flags);
    flags.setColor(SK_ColorWHITE);
    canvas->DrawCircle(thumb, 7.5f, flags);
    edge.setColor(SkColorSetA(SK_ColorBLACK, 0x38));
    canvas->DrawCircle(thumb, 7.5f, edge);

    if (HasFocus()) {
      edge.setStrokeWidth(2);
      edge.setColor(
          GetColorProvider()->GetColor(ui::kColorFocusableBorderFocused));
      canvas->DrawCircle(thumb, 10.5f, edge);
    }
  }
  bool OnMousePressed(const ui::MouseEvent& event) override {
    if (!event.IsOnlyLeftMouseButton())
      return false;
    RequestFocus();
    Set(event.location_f().x());
    return true;
  }
  bool OnMouseDragged(const ui::MouseEvent& event) override {
    Set(event.location_f().x());
    return true;
  }
  bool OnKeyPressed(const ui::KeyEvent& event) override {
    const bool rtl = base::i18n::IsRTL();
    const ui::KeyboardCode increase = rtl ? ui::VKEY_LEFT : ui::VKEY_RIGHT;
    const ui::KeyboardCode decrease = rtl ? ui::VKEY_RIGHT : ui::VKEY_LEFT;
    const int direction =
        event.key_code() == increase || event.key_code() == ui::VKEY_UP     ? 1
        : event.key_code() == decrease || event.key_code() == ui::VKEY_DOWN ? -1
                                                                            : 0;
    if (!direction)
      return false;
    SetFraction(Fraction() + direction * 0.05);
    return true;
  }
  bool HandleAccessibleAction(const ui::AXActionData& action) override {
    if (action.action == ax::mojom::Action::kIncrement ||
        action.action == ax::mojom::Action::kDecrement) {
      SetFraction(Fraction() +
                  (action.action == ax::mojom::Action::kIncrement ? 0.05
                                                                  : -0.05));
      return true;
    }
    return views::View::HandleAccessibleAction(action);
  }
  void OnFocus() override { SchedulePaint(); }
  void OnBlur() override { SchedulePaint(); }

 private:
  int NameId() const {
    return kind_ == Kind::kIntensity ? IDS_AUX_THEME_INTENSITY
           : kind_ == Kind::kGrain   ? IDS_AUX_THEME_GRAIN
           : kind_ == Kind::kHeight  ? IDS_AUX_THEME_AURA_HEIGHT
           : kind_ == Kind::kSpread  ? IDS_AUX_THEME_AURA_SPREAD
           : kind_ == Kind::kBlur    ? IDS_AUX_THEME_BLUR
           : kind_ == Kind::kSidebarOpacity ? IDS_AUX_THEME_OPACITY
                                            : IDS_AUX_THEME_AURA_GLOW;
  }
  const char* AuraField() const {
    return kind_ == Kind::kHeight   ? "height"
           : kind_ == Kind::kSpread ? "spread"
                                    : "glow";
  }
  std::optional<MaterialAmount> Amount() const {
    if (kind_ == Kind::kBlur)
      return MaterialAmount::kBlur;
    if (kind_ == Kind::kSidebarOpacity)
      return MaterialAmount::kSidebarOpacity;
    return std::nullopt;
  }
  double Minimum() const {
    return kind_ == Kind::kHeight   ? aux_theme::kAuraMinHeight
           : kind_ == Kind::kSpread ? aux_theme::kAuraMinSpread
                                    : 0;
  }
  gfx::RectF Track() const {
    const int lw = std::min(label_width_, width() / 2);
    // Align the 7.5px-radius thumb's outer leading edge at 0% with InlineRow's
    // `lw + 8` control edge so segmented pills and sliders share one axis.
    const float lead = static_cast<float>(lw + 16);
    const float trail = static_cast<float>(kSliderValueWidth + 10);
    const bool rtl = base::i18n::IsRTL();
    const float left = rtl ? trail : lead;
    const float right = static_cast<float>(width()) - (rtl ? lead : trail);
    return gfx::RectF(left, (height() - 6.f) / 2.f,
                      std::max(0.f, right - left), 6.f);
  }
  double Value() const {
    if (const auto amount = Amount())
      return model_->GetAmount(*amount);
    const auto& state = model_->state();
    if (kind_ == Kind::kIntensity)
      return state.intensity;
    if (kind_ == Kind::kGrain)
      return state.grain;
    const aux_theme::Aura aura =
        aux_theme::AuraOf(base::DictValue().Set("aura", state.aura.Clone()));
    return kind_ == Kind::kHeight   ? aura.height
           : kind_ == Kind::kSpread ? aura.spread
                                    : aura.glow;
  }
  double Fraction() const { return (Value() - Minimum()) / (1 - Minimum()); }
  void Set(float x) {
    const gfx::RectF track = Track();
    const float span = std::max(1.f, track.width());
    SetFraction(base::i18n::IsRTL() ? (track.right() - x) / span
                                    : (x - track.x()) / span);
  }
  void SetFraction(double fraction) {
    SetValue(Minimum() + std::clamp(fraction, 0.0, 1.0) * (1 - Minimum()));
  }
  void SetValue(double value) {
    value = std::clamp(value, Minimum(), 1.0);
    if (const auto amount = Amount()) {
      model_->SetAmount(*amount, value);
      Sync();
      return;
    }
    auto& state = model_->state();
    if (kind_ == Kind::kIntensity)
      state.intensity = value;
    else if (kind_ == Kind::kGrain)
      state.grain = value;
    else
      state.aura.Set(AuraField(), std::round(value * 100) / 100);
    model_->Changed();
  }
  const raw_ref<PickerModel> model_;
  const Kind kind_;
  const int label_width_;
  raw_ptr<views::Label> label_ = nullptr;
  raw_ptr<views::Label> value_ = nullptr;
};
BEGIN_METADATA(ThemeSlider)
END_METADATA

// A segmented control over one of the theme's own choices (effect, origin).
class ChoiceControl final : public views::View {
  METADATA_HEADER(ChoiceControl, views::View)
 public:
  ChoiceControl(PickerModel& model,
                std::vector<int> labels,
                base::RepeatingCallback<int(const ThemeState&)> current,
                base::RepeatingCallback<void(ThemeState&, int)> choose)
      : model_(model), current_(std::move(current)), choose_(std::move(choose)) {
    SetLayoutManager(std::make_unique<views::BoxLayout>(
                         views::BoxLayout::Orientation::kHorizontal,
                         gfx::Insets(2), 2))
        ->SetDefaultFlex(1);
    for (size_t index = 0; index < labels.size(); ++index) {
      buttons_.push_back(AddChildView(std::make_unique<Segment>(
          base::BindRepeating(&ChoiceControl::Choose, base::Unretained(this),
                              static_cast<int>(index)),
          l10n_util::GetStringUTF16(labels[index]))));
    }
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds& bounds) const override {
    return gfx::Size(views::View::CalculatePreferredSize(bounds).width(),
                     kRowHeight);
  }
  void OnThemeChanged() override {
    views::View::OnThemeChanged();
    Sync();
  }
  void Sync() {
    if (!GetWidget())
      return;
    const SkColor ink = Ink(*this);
    const int current = current_.Run(model_->state());
    SetBackground(views::CreateRoundedRectBackground(SkColorSetA(ink, 0x14),
                                                     TrackRadius()));
    for (size_t i = 0; i < buttons_.size(); ++i) {
      buttons_[i]->RefreshHighlightRadius();
      const bool selected = static_cast<int>(i) == current;
      buttons_[i]->GetViewAccessibility().SetIsSelected(selected);
      buttons_[i]->SetEnabledTextColors(
          SkColorSetA(ink, selected ? 0xff : 0x99));
      buttons_[i]->SetBackground(
          selected ? views::CreateRoundedRectBackground(SkColorSetA(ink, 0x24),
                                                        SegmentRadius())
                   : nullptr);
    }
  }

 private:
  void Choose(int index) {
    choose_.Run(model_->state(), index);
    model_->Changed();
  }
  const raw_ref<PickerModel> model_;
  base::RepeatingCallback<int(const ThemeState&)> current_;
  base::RepeatingCallback<void(ThemeState&, int)> choose_;
  std::vector<raw_ptr<Segment>> buttons_;
};
BEGIN_METADATA(ChoiceControl)
END_METADATA

// Rim light: a 30px labeled switch for the light along the window's top edge.
class RimRow final : public views::View {
  METADATA_HEADER(RimRow, views::View)
 public:
  explicit RimRow(PickerModel& model) : model_(model) {
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets()));
    layout->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kCenter);
    auto* label = AddChildView(Caption(IDS_AUX_THEME_AURA_RIM));
    layout->SetFlexForView(label, 1);
    toggle_ = AddChildView(std::make_unique<views::ToggleButton>(
        base::BindRepeating(&RimRow::Toggled, base::Unretained(this))));
    toggle_->GetViewAccessibility().SetName(
        l10n_util::GetStringUTF16(IDS_AUX_THEME_AURA_RIM));
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    return gfx::Size(kInnerWidth, kRowHeight);
  }
  void OnThemeChanged() override {
    views::View::OnThemeChanged();
    Sync();
  }
  void Sync() {
    StyleMonochromeToggle(toggle_, *this);
    toggle_->SetIsOn(
        aux_theme::AuraOf(
            base::DictValue().Set("aura", model_->state().aura.Clone()))
            .rim);
  }

 private:
  void Toggled() {
    model_->state().aura.Set("rim", toggle_->GetIsOn());
    model_->Changed();
  }
  const raw_ref<PickerModel> model_;
  raw_ptr<views::ToggleButton> toggle_ = nullptr;
};
BEGIN_METADATA(RimRow)
END_METADATA

// Quiet 30px soft-filled action button (used for Add to My Themes, Update "<name>").
class ActionButton final : public views::LabelButton {
  METADATA_HEADER(ActionButton, views::LabelButton)
 public:
  ActionButton(PressedCallback callback, std::u16string text)
      : LabelButton(std::move(callback), std::move(text)) {
    SetHorizontalAlignment(gfx::ALIGN_CENTER);
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, 12)));
    SetMinSize(gfx::Size(0, kRowHeight));
    SetAnimateOnStateChange(false);
    label()->SetAutoColorReadabilityEnabled(false);
    label()->SetElideBehavior(gfx::ELIDE_TAIL);
    label()->SetFontList(Font(12, gfx::Font::Weight::MEDIUM));
    aux::InstallAuxHighlightPath(this, &frame_metrics::ControlRadius);
  }
  void OnThemeChanged() override {
    views::LabelButton::OnThemeChanged();
    UpdateColors();
  }
  void StateChanged(ButtonState old_state) override {
    views::LabelButton::StateChanged(old_state);
    UpdateColors();
  }

 private:
  void UpdateColors() {
    if (!GetWidget())
      return;
    const SkColor ink = Ink(*this);
    const bool enabled = GetEnabled();
    const bool hot =
        enabled && (GetState() == STATE_HOVERED || GetState() == STATE_PRESSED);
    SetEnabledTextColors(SkColorSetA(ink, enabled ? 0xff : 0x66));
    SetTextColor(STATE_DISABLED, SkColorSetA(ink, 0x66));
    SetBackground(views::CreateRoundedRectBackground(
        SkColorSetA(ink, hot ? 0x24 : (enabled ? 0x14 : 0x0a)), TrackRadius()));
  }
};
BEGIN_METADATA(ActionButton)
END_METADATA

// A 30px pill for Save/Done, plain text for the secondary action.
class PickerButton final : public views::LabelButton {
  METADATA_HEADER(PickerButton, views::LabelButton)
 public:
  PickerButton(PressedCallback callback,
               std::u16string text,
               bool primary,
               bool strong_secondary = false)
      : LabelButton(std::move(callback), std::move(text)),
        primary_(primary),
        strong_secondary_(strong_secondary) {
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, 12)));
    SetMinSize(gfx::Size(0, kRowHeight));
    SetAnimateOnStateChange(false);
    label()->SetAutoColorReadabilityEnabled(false);
    label()->SetFontList(
        Font(12, (primary || strong_secondary) ? gfx::Font::Weight::MEDIUM
                                               : gfx::Font::Weight::NORMAL));
    aux::InstallAuxHighlightPath(this, &frame_metrics::ControlRadius);
  }
  void OnThemeChanged() override {
    views::LabelButton::OnThemeChanged();
    UpdateColors();
  }
  void StateChanged(ButtonState old_state) override {
    views::LabelButton::StateChanged(old_state);
    UpdateColors();
  }

 private:
  void UpdateColors() {
    if (!GetWidget())
      return;
    const SkColor ink = Ink(*this);
    const bool hot = GetState() == STATE_HOVERED || GetState() == STATE_PRESSED;
    SkColor fill = hot ? SkColorSetA(ink, 0x14) : SK_ColorTRANSPARENT;
    SkColor text = strong_secondary_ ? ink : SkColorSetA(ink, 0xa6);
    if (primary_) {
      fill = SkColorSetA(ink, hot ? 0xe0 : 0xff);
      text = color_utils::GetColorWithMaxContrast(ink);
    }
    SetEnabledTextColors(text);
    SetBackground(views::CreateRoundedRectBackground(fill, TrackRadius()));
  }
  const bool primary_;
  const bool strong_secondary_;
};
BEGIN_METADATA(PickerButton)
END_METADATA

// Non-modal inline Undo banner shown under My Themes after deleting a saved theme.
class UndoBanner final : public views::View {
  METADATA_HEADER(UndoBanner, views::View)
 public:
  explicit UndoBanner(views::Button::PressedCallback on_undo) {
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal,
        gfx::Insets::TLBR(0, 10, 0, 4), 6));
    layout->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kCenter);
    label_ = AddChildView(std::make_unique<views::Label>(
        std::u16string(), views::style::CONTEXT_LABEL,
        views::style::STYLE_SECONDARY));
    label_->SetFontList(Font(12, gfx::Font::Weight::NORMAL));
    label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    label_->SetElideBehavior(gfx::ELIDE_TAIL);
    layout->SetFlexForView(label_, 1);

    undo_ = AddChildView(std::make_unique<PickerButton>(
        std::move(on_undo), l10n_util::GetStringUTF16(IDS_AUX_THEME_UNDO),
        /*primary=*/false, /*strong_secondary=*/true));
    SetVisible(false);
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    return gfx::Size(kInnerWidth, kRowHeight);
  }
  void OnThemeChanged() override {
    views::View::OnThemeChanged();
    if (!GetWidget())
      return;
    const SkColor ink = Ink(*this);
    SetBackground(views::CreateRoundedRectBackground(SkColorSetA(ink, 0x14),
                                                     TrackRadius()));
  }
  void Show(const std::u16string& deleted_name) {
    const std::u16string msg =
        l10n_util::GetStringFUTF16(IDS_AUX_THEME_DELETED_BANNER, deleted_name);
    label_->SetText(msg);
    label_->SetTooltipText(msg);
    SetVisible(true);
  }

 private:
  raw_ptr<views::Label> label_ = nullptr;
  raw_ptr<PickerButton> undo_ = nullptr;
};
BEGIN_METADATA(UndoBanner)
END_METADATA

// Turns subpixel smoothing off for every label in `view`'s subtree.
void DrawTextPlain(views::View* view) {
  if (auto* label = views::AsViewClass<views::Label>(view)) {
    label->SetSubpixelRenderingEnabled(false);
  }
  for (views::View* child : view->children()) {
    DrawTextPlain(child);
  }
}

class ThemePickerView final : public views::View,
                              public PickerModel,
                              public gfx::AnimationDelegate,
                              public ui::SimpleMenuModel::Delegate {
  METADATA_HEADER(ThemePickerView, views::View)
 public:
  enum CommandId {
    kCmdEditSaved = 1,
    kCmdRenameSaved = 2,
    kCmdDeleteSaved = 3,
    kCmdSaveAsNew = 4,
  };

  struct DeletedSavedTheme {
    size_t index = 0;
    std::string id;
    std::string name;
    base::DictValue tokens;
  };

  // The picker is a glass pane over whatever is behind it, so no text in it can
  // sample an opaque background for subpixel smoothing (Chromium 159 checks
  // this when the text paints). Every label added anywhere under it, now or
  // later, draws plain.
  void ViewHierarchyChanged(
      const views::ViewHierarchyChangedDetails& details) override {
    views::View::ViewHierarchyChanged(details);
    if (details.is_add) {
      DrawTextPlain(details.child);
    }
  }

  ThemePickerView(
      Profile* profile,
      std::string space,
      std::string preview_scope,
      std::u16string caption,
      base::DictValue tokens,
      bool start_custom,
      base::OnceCallback<void(std::optional<base::DictValue>)> draft_done,
      bool window_keeps_own_theme = false)
      : profile_(profile->GetWeakPtr()),
        space_(std::move(space)),
        preview_scope_(std::move(preview_scope)),
        state_(ThemeState::From(tokens)),
        style_revision_(aux_theme::WindowStyleRevision()),
        material_revision_(aux_theme::WindowMaterialRevision()),
        draft_done_(std::move(draft_done)),
        window_keeps_own_theme_(window_keeps_own_theme) {
    if (!draft_done_)
      opened_ = SavedTheme();
    if (!state_.scheme_set) {
      switch (
          ThemeServiceFactory::GetForProfile(profile)->GetBrowserColorScheme()) {
        case ThemeService::BrowserColorScheme::kDark:
          state_.scheme = "dark";
          break;
        case ThemeService::BrowserColorScheme::kLight:
          state_.scheme = "light";
          break;
        case ThemeService::BrowserColorScheme::kSystem:
          break;
      }
    }

    // Compute one shared label column width in the active locale so inline
    // segmented controls (Mode, Effect, Origin, Style, Material) and sliders
    // (Height, Spread, Glow, Intensity, Grain) align on a single vertical axis.
    const gfx::FontList label_font = Font(12, gfx::Font::Weight::MEDIUM);
    const int shared_label_w = std::clamp(
        std::max({MeasureTextWidth(
                      l10n_util::GetStringUTF16(IDS_AUX_THEME_SECTION_MODE),
                      label_font),
                  MeasureTextWidth(
                      l10n_util::GetStringUTF16(IDS_AUX_THEME_SECTION_EFFECT),
                      label_font),
                  MeasureTextWidth(
                      l10n_util::GetStringUTF16(IDS_AUX_THEME_AURA_ORIGIN),
                      label_font),
                  MeasureTextWidth(
                      l10n_util::GetStringUTF16(IDS_AUX_THEME_WINDOW_STYLE_LABEL),
                      label_font),
                  MeasureTextWidth(
                      l10n_util::GetStringUTF16(
                          IDS_AUX_THEME_WINDOW_MATERIAL_LABEL),
                      label_font),
                  MeasureTextWidth(
                      l10n_util::GetStringUTF16(IDS_AUX_THEME_BLUR),
                      label_font),
                  MeasureTextWidth(
                      l10n_util::GetStringUTF16(IDS_AUX_THEME_OPACITY),
                      label_font),
                  MeasureTextWidth(
                      l10n_util::GetStringUTF16(IDS_AUX_THEME_AURA_HEIGHT),
                      label_font),
                  MeasureTextWidth(
                      l10n_util::GetStringUTF16(IDS_AUX_THEME_AURA_SPREAD),
                      label_font),
                  MeasureTextWidth(
                      l10n_util::GetStringUTF16(IDS_AUX_THEME_AURA_GLOW),
                      label_font),
                  MeasureTextWidth(
                      l10n_util::GetStringUTF16(IDS_AUX_THEME_INTENSITY),
                      label_font),
                  MeasureTextWidth(
                      l10n_util::GetStringUTF16(IDS_AUX_THEME_GRAIN),
                      label_font)}) +
            4,
        52, 96);
    const int inline_label_w = shared_label_w;
    const int slider_label_w = shared_label_w;

    SetLayoutManager(std::make_unique<views::BoxLayout>(
                         views::BoxLayout::Orientation::kVertical,
                         gfx::Insets(), 10))
        ->set_cross_axis_alignment(
            views::BoxLayout::CrossAxisAlignment::kStretch);

    // Fixed header: elided caption (with tooltip) + Themes | Customize switcher.
    header_ = AddChildView(std::make_unique<views::View>());
    header_->SetLayoutManager(std::make_unique<views::BoxLayout>(
                                  views::BoxLayout::Orientation::kVertical,
                                  gfx::Insets(), 4))
        ->set_cross_axis_alignment(
            views::BoxLayout::CrossAxisAlignment::kStretch);
    auto* top_row = header_->AddChildView(std::make_unique<views::View>());
    auto* top_layout = top_row->SetLayoutManager(
        std::make_unique<views::BoxLayout>(
            views::BoxLayout::Orientation::kHorizontal, gfx::Insets(), 8));
    top_layout->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kCenter);
    auto* caption_label =
        top_row->AddChildView(std::make_unique<views::Label>(caption));
    caption_label->SetFontList(Font(13, gfx::Font::Weight::MEDIUM));
    caption_label->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    caption_label->SetElideBehavior(gfx::ELIDE_TAIL);
    if (!caption.empty())
      caption_label->SetTooltipText(caption);
    top_layout->SetFlexForView(caption_label, 1);

    switcher_ = top_row->AddChildView(std::make_unique<TabSwitcher>(
        base::BindRepeating(&ThemePickerView::SetCustom, base::Unretained(this))));

    if (!caption.empty() && space_.empty()) {
      auto* hint = header_->AddChildView(std::make_unique<views::Label>(
          l10n_util::GetStringUTF16(window_keeps_own_theme_
                                        ? IDS_AUX_PROFILE_THEME_HINT_OWN_SPACE
                                        : IDS_AUX_PROFILE_THEME_HINT),
          views::style::CONTEXT_LABEL, views::style::STYLE_SECONDARY));
      hint->SetFontList(Font(12, gfx::Font::Weight::NORMAL));
      hint->SetHorizontalAlignment(gfx::ALIGN_LEFT);
      hint->SetMultiLine(true);
    }

    // Light, dark or the Mac's: every theme has both, so it stays above both
    // tabs.
    auto mode = std::make_unique<ModeControl>(*this);
    mode_ = mode.get();
    AddChildView(std::make_unique<InlineRow>(
        IDS_AUX_THEME_SECTION_MODE, inline_label_w, std::move(mode)));

    // The body is as tall as what it shows, up to a limit; then it scrolls.
    scroll_ = AddChildView(std::make_unique<views::ScrollView>());
    scroll_->SetBackgroundColor(std::nullopt);
    scroll_->SetDrawOverflowIndicator(false);
    scroll_->SetHorizontalScrollBarMode(
        views::ScrollView::ScrollBarMode::kDisabled);
    body_ = scroll_->SetContents(std::make_unique<views::View>());
    body_->SetLayoutManager(std::make_unique<views::BoxLayout>(
                                views::BoxLayout::Orientation::kVertical,
                                gfx::Insets(), 10))
        ->set_cross_axis_alignment(
            views::BoxLayout::CrossAxisAlignment::kStretch);

    auto make_section = [this](int spacing) {
      auto* view = body_->AddChildView(std::make_unique<views::View>());
      view->SetLayoutManager(std::make_unique<views::BoxLayout>(
                                 views::BoxLayout::Orientation::kVertical,
                                 gfx::Insets(), spacing))
          ->set_cross_axis_alignment(
              views::BoxLayout::CrossAxisAlignment::kStretch);
      return view;
    };

    // ---- Themes tab ----
    themes_ = make_section(10);
    builtin_grid_ = themes_->AddChildView(std::make_unique<ThemeGrid>(*this));
    builtin_grid_->Add(aux_theme::DefaultTokens(),
                       l10n_util::GetStringUTF16(IDS_AUX_THEME_DEFAULT));
    for (const auto& preset : AuxThemePresets()) {
      builtin_grid_->Add(AuxThemeTokensFor(preset),
                         l10n_util::GetStringUTF16(preset.name_id));
    }

    // My Themes: its name and Add on one row, then the saved themes.
    auto* my_themes = themes_->AddChildView(std::make_unique<views::View>());
    auto* my_themes_layout =
        my_themes->SetLayoutManager(std::make_unique<views::BoxLayout>(
            views::BoxLayout::Orientation::kHorizontal, gfx::Insets(), 8));
    my_themes_layout->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kCenter);
    my_themes_layout->SetFlexForView(
        my_themes->AddChildView(
            SectionHeading(IDS_AUX_THEME_SECTION_MY_THEMES)),
        1);
    add_theme_btn_ = my_themes->AddChildView(std::make_unique<GlyphButton>(
        base::BindRepeating(&ThemePickerView::AddCurrentToMyThemes,
                            base::Unretained(this)),
        Glyph::kAdd, l10n_util::GetStringUTF16(IDS_AUX_THEME_ADD_TO_MY_THEMES)));
    undo_banner_ = themes_->AddChildView(std::make_unique<UndoBanner>(
        base::BindRepeating(&ThemePickerView::UndoDeleteSaved,
                            base::Unretained(this))));
    saved_grid_ = themes_->AddChildView(std::make_unique<ThemeGrid>(*this));

    // The window's own look, for every window: one row that opens in place.
    auto* window = themes_->AddChildView(std::make_unique<views::View>());
    window->SetLayoutManager(std::make_unique<views::BoxLayout>(
                                 views::BoxLayout::Orientation::kVertical))
        ->set_cross_axis_alignment(
            views::BoxLayout::CrossAxisAlignment::kStretch);
    window_disclosure_ =
        window->AddChildView(std::make_unique<WindowDisclosureRow>(
            base::BindRepeating(&ThemePickerView::ToggleWindowDrawer,
                                base::Unretained(this))));
    window_drawer_ = window->AddChildView(std::make_unique<SiteReveal>(
        std::make_unique<views::View>(), /*shown=*/false,
        base::BindRepeating(&ThemePickerView::OnWindowDrawerMoved,
                            base::Unretained(this))));
    views::View* window_rows = window_drawer_->content();
    window_rows->SetLayoutManager(std::make_unique<views::BoxLayout>(
                                      views::BoxLayout::Orientation::kVertical,
                                      gfx::Insets::TLBR(8, 0, 0, 0), 8))
        ->set_cross_axis_alignment(
            views::BoxLayout::CrossAxisAlignment::kStretch);
    auto style_base = std::make_unique<StyleBaseControl>(base::BindRepeating(
        &ThemePickerView::PreviewGlass, base::Unretained(this)));
    style_base_ = style_base.get();
    window_rows->AddChildView(std::make_unique<InlineRow>(
        IDS_AUX_THEME_WINDOW_STYLE_LABEL, inline_label_w,
        std::move(style_base)));
    capsule_row_ = window_rows->AddChildView(std::make_unique<CapsuleRow>(
        base::BindRepeating(&ThemePickerView::PreviewCapsule,
                            base::Unretained(this))));
    auto material = std::make_unique<MaterialControl>(base::BindRepeating(
        &ThemePickerView::PreviewMaterial, base::Unretained(this)));
    material_ = material.get();
    window_rows->AddChildView(std::make_unique<InlineRow>(
        IDS_AUX_THEME_WINDOW_MATERIAL_LABEL, inline_label_w,
        std::move(material)));
    // What the chosen material can be adjusted by.
    blur_slider_ = window_rows->AddChildView(std::make_unique<ThemeSlider>(
        *this, ThemeSlider::Kind::kBlur, slider_label_w));
    opacity_slider_ = window_rows->AddChildView(std::make_unique<ThemeSlider>(
        *this, ThemeSlider::Kind::kSidebarOpacity, slider_label_w));

    // ---- Customize tab ----
    custom_ = make_section(8);
    if (draft_done_ || window_keeps_own_theme_) {
      draft_preview_ =
          custom_->AddChildView(std::make_unique<DraftPreviewCard>(*this));
    }
    plane_ = custom_->AddChildView(std::make_unique<ColorPlane>(*this));
    colors_ = custom_->AddChildView(std::make_unique<ColorsRow>(*this));
    intensity_ = custom_->AddChildView(std::make_unique<ThemeSlider>(
        *this, ThemeSlider::Kind::kIntensity, slider_label_w));
    grain_ = custom_->AddChildView(std::make_unique<ThemeSlider>(
        *this, ThemeSlider::Kind::kGrain, slider_label_w));

    auto effect = std::make_unique<ChoiceControl>(
        *this,
        std::vector<int>{IDS_AUX_THEME_EFFECT_AURA, IDS_AUX_THEME_EFFECT_FLAT},
        base::BindRepeating(
            [](const ThemeState& state) { return state.Lit() ? 0 : 1; }),
        base::BindRepeating([](ThemeState& state, int index) {
          state.flat = index == 1;
          if (state.flat || state.Lit())
            return;
          gfx::PointF point = state.points[state.selected];
          point.set_x(std::fmod(point.x() + 0.04f, 1.f));
          point.set_y(std::min(point.y(), 0.35f));
          state.points.push_back(point);
          state.colors.push_back(FieldColor(point));
          state.selected = state.colors.size() - 1;
          state.Customized();
        }));
    effect_ = effect.get();
    // The effect, and under it what shapes the light when there is one.
    auto* light = custom_->AddChildView(std::make_unique<views::View>());
    light->SetLayoutManager(std::make_unique<views::BoxLayout>(
                                views::BoxLayout::Orientation::kVertical))
        ->set_cross_axis_alignment(
            views::BoxLayout::CrossAxisAlignment::kStretch);
    light->AddChildView(std::make_unique<InlineRow>(
        IDS_AUX_THEME_SECTION_EFFECT, inline_label_w, std::move(effect)));

    aura_reveal_ = light->AddChildView(std::make_unique<SiteReveal>(
        std::make_unique<views::View>(), state_.Lit(),
        base::BindRepeating(&ThemePickerView::ApplyHeight,
                            base::Unretained(this))));
    aura_ = aura_reveal_->content();
    aura_->SetLayoutManager(std::make_unique<views::BoxLayout>(
                                views::BoxLayout::Orientation::kVertical,
                                gfx::Insets::TLBR(8, 0, 0, 0), 8))
        ->set_cross_axis_alignment(
            views::BoxLayout::CrossAxisAlignment::kStretch);
    const bool rtl = base::i18n::IsRTL();
    auto origin = std::make_unique<ChoiceControl>(
        *this,
        rtl ? std::vector<int>{IDS_AUX_THEME_AURA_RIGHT,
                               IDS_AUX_THEME_AURA_CENTER,
                               IDS_AUX_THEME_AURA_LEFT}
            : std::vector<int>{IDS_AUX_THEME_AURA_LEFT,
                               IDS_AUX_THEME_AURA_CENTER,
                               IDS_AUX_THEME_AURA_RIGHT},
        base::BindRepeating([](const ThemeState& state) {
          const auto* origin = state.aura.FindString("origin");
          const bool leading = !origin || *origin == "leading";
          return origin && *origin == "center" ? 1 : leading ? 0 : 2;
        }),
        base::BindRepeating([](ThemeState& state, int index) {
          state.aura.Set("origin", index == 1   ? "center"
                                   : index == 0 ? "leading"
                                                : "trailing");
        }));
    origin_ = origin.get();
    aura_->AddChildView(std::make_unique<InlineRow>(
        IDS_AUX_THEME_AURA_ORIGIN, inline_label_w, std::move(origin)));

    height_ = aura_->AddChildView(std::make_unique<ThemeSlider>(
        *this, ThemeSlider::Kind::kHeight, slider_label_w));
    spread_ = aura_->AddChildView(std::make_unique<ThemeSlider>(
        *this, ThemeSlider::Kind::kSpread, slider_label_w));
    glow_ = aura_->AddChildView(std::make_unique<ThemeSlider>(
        *this, ThemeSlider::Kind::kGlow, slider_label_w));
    rim_ = aura_->AddChildView(std::make_unique<RimRow>(*this));

    // Save-to-My-Themes action row (single button normally; Update "<name>" +
    // "…" Save as new overflow when editing an existing saved theme).
    auto* save_row = custom_->AddChildView(std::make_unique<views::View>());
    auto* save_row_layout =
        save_row->SetLayoutManager(std::make_unique<views::BoxLayout>(
            views::BoxLayout::Orientation::kHorizontal, gfx::Insets(), 6));
    save_row_layout->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kCenter);
    save_theme_btn_ = save_row->AddChildView(std::make_unique<ActionButton>(
        base::BindRepeating(&ThemePickerView::OnSaveCustomAction,
                            base::Unretained(this)),
        l10n_util::GetStringUTF16(IDS_AUX_THEME_ADD_TO_MY_THEMES)));
    save_row_layout->SetFlexForView(save_theme_btn_, 1);
    save_overflow_btn_ = save_row->AddChildView(std::make_unique<GlyphButton>(
        base::BindRepeating(&ThemePickerView::ShowSaveOverflowMenu,
                            base::Unretained(this)),
        Glyph::kMore, l10n_util::GetStringUTF16(IDS_AUX_THEME_SAVE_AS_NEW)));
    save_overflow_btn_->SetVisible(false);

    // Sticky footer: Use default theme / Reset + Save (or Done for drafts).
    footer_ = AddChildView(std::make_unique<views::View>());
    auto* footer_layout = footer_->SetLayoutManager(
        std::make_unique<views::BoxLayout>(
            views::BoxLayout::Orientation::kHorizontal));
    if (!draft_done_) {
      footer_->AddChildView(std::make_unique<PickerButton>(
          base::BindRepeating(&ThemePickerView::Reset, base::Unretained(this)),
          l10n_util::GetStringUTF16(space_.empty() ? IDS_AUX_THEME_RESET
                                                   : IDS_AUX_THEME_USE_PROFILE),
          false));
    }
    footer_layout->SetFlexForView(
        footer_->AddChildView(std::make_unique<views::View>()), 1);
    footer_->AddChildView(std::make_unique<PickerButton>(
        base::BindRepeating(&ThemePickerView::Done, base::Unretained(this)),
        l10n_util::GetStringUTF16(draft_done_ ? IDS_AUX_THEME_DONE : IDS_SAVE),
        true));

    error_ = AddChildView(std::make_unique<views::Label>(
        l10n_util::GetStringUTF16(IDS_AUX_THEME_CHANGED_ELSEWHERE)));
    error_->SetMultiLine(true);
    error_->SetVisible(false);
    error_->GetViewAccessibility().SetRole(ax::mojom::Role::kAlert);

    resize_animation_.SetDuration(kResizeDuration);
    focus_observer_ = std::make_unique<RenameCommitObserver>(this);
    RebuildSavedGrid();

    const bool matched_saved = saved_grid_->Sync(false, active_saved_id_);
    const bool matched_builtin = builtin_grid_->Sync(matched_saved);
    const bool on_a_tile = matched_saved || matched_builtin;
    const bool open_custom = start_custom || !on_a_tile;
    themes_->SetVisible(!open_custom);
    custom_->SetVisible(open_custom);
    Sync();
  }

  ~ThemePickerView() override {
    focus_observer_->Stop();
    tile_menu_runner_.reset();
    save_overflow_runner_.reset();
    if (!finished_) {
      const bool changed = RestoreWindowAppearanceState(
          style_preview_token_, material_preview_token_);
      // Off this stack: it repaints the windows.
      if (amounts_changed_) {
        base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
            FROM_HERE, base::BindOnce(&WriteAmounts, opened_blur_, opened_opacity_));
      }
      if (changed) {
        base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
            FROM_HERE, base::BindOnce(&NotifyThemeIfProfileAlive, profile_));
      }
      if (profile_ && aux_theme::IsPreviewing(profile_.get(), preview_scope_))
        aux_theme::EndPreviewLater(profile_.get());
    }
  }

  void AddedToWidget() override {
    views::View::AddedToWidget();
    if (GetFocusManager())
      focus_observer_->Start(GetFocusManager());
    // The sidebar's opacity is for a window with a sidebar, as in Settings.
    auto* primary = GetWidget()->GetPrimaryWindowWidget();
    auto* view = primary ? BrowserView::GetBrowserViewForNativeWindow(
                               primary->GetNativeWindow())
                         : nullptr;
    const auto* tabs =
        view ? tabs::VerticalTabStripStateController::From(view->browser())
             : nullptr;
    has_sidebar_ = !tabs || tabs->ShouldDisplayVerticalTabs();
    SyncWindowControls();
  }

  void RemovedFromWidget() override {
    focus_observer_->Stop();
    views::View::RemovedFromWidget();
  }

  ThemeState& state() override { return state_; }

  double GetAmount(MaterialAmount amount) const override {
    return amount == MaterialAmount::kBlur
               ? static_cast<double>(blur_) / extensions::AuxWindowBlurMax()
               : static_cast<double>(opacity_) /
                     aux_theme::kMaxFrostedSidebarOpacity;
  }

  void SetAmount(MaterialAmount amount, double value) override {
    if (finished_)
      return;
    if (amount == MaterialAmount::kBlur) {
      blur_ = static_cast<int>(
          std::round(value * extensions::AuxWindowBlurMax()));
    } else {
      opacity_ = static_cast<int>(
          std::round(value * aux_theme::kMaxFrostedSidebarOpacity));
    }
    amounts_changed_ = true;
    if (!amounts_timer_.IsRunning()) {
      amounts_timer_.Start(FROM_HERE, kPreviewInterval,
                           base::BindOnce(&ThemePickerView::ApplyAmounts,
                                          base::Unretained(this)));
    }
  }

  void Changed() override {
    reset_ = false;
    dirty_ = true;
    Sync();
    if (!preview_timer_.IsRunning()) {
      preview_timer_.Start(FROM_HERE, kPreviewInterval,
                           base::BindOnce(&ThemePickerView::Preview,
                                          base::Unretained(this)));
    }
  }

  void ChooseBuiltIn(const base::DictValue& tokens) override {
    reset_ = false;
    active_saved_id_.clear();
    editing_saved_id_.clear();
    ThemeState next = ThemeState::From(tokens);
    next.KeepLook(state_);
    state_ = std::move(next);
    Changed();
  }

  void ChooseSaved(const std::string& id,
                   const base::DictValue& tokens) override {
    reset_ = false;
    active_saved_id_ = id;
    editing_saved_id_.clear();
    ThemeState next = ThemeState::From(tokens);
    next.KeepSchemeOnly(state_);
    state_ = std::move(next);
    Changed();
  }

  void ShowSavedTileMenu(const std::string& id,
                         const gfx::Rect& anchor_bounds,
                         ui::mojom::MenuSourceType source) override {
    tile_menu_runner_.reset();
    menu_target_id_ = id;
    tile_menu_model_ = std::make_unique<ui::SimpleMenuModel>(this);
    tile_menu_model_->AddItemWithStringId(kCmdEditSaved,
                                          IDS_AUX_THEME_MENU_EDIT);
    tile_menu_model_->AddItemWithStringId(kCmdRenameSaved,
                                          IDS_AUX_THEME_MENU_RENAME);
    tile_menu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
    tile_menu_model_->AddItemWithStringId(kCmdDeleteSaved,
                                          IDS_AUX_THEME_MENU_DELETE);
    tile_menu_runner_ = std::make_unique<ActionMenu>(tile_menu_model_.get(),
        base::BindRepeating(&ThemePickerView::OnTileMenuClosed,
                            weak_.GetWeakPtr()));
    if (auto* tile = saved_grid_->FindBySavedId(id))
      tile->UpdateMoreVisibility();
    tile_menu_runner_->Run(GetWidget(), anchor_bounds, source);
  }

  bool IsTileMenuOpen(const std::string& id) const override {
    return tile_menu_runner_ && tile_menu_runner_->IsRunning() &&
           menu_target_id_ == id;
  }

  void CommitTileRename(const std::string& id,
                        const std::u16string& new_name,
                        bool restore_focus) override {
    if (!profile_)
      return;
    const std::string utf8 = base::UTF16ToUTF8(new_name);
    if (aux_theme::RenameNativePreset(profile_.get(), id, utf8)) {
      RebuildSavedGrid();
      Sync();
      if (restore_focus) {
        if (auto* tile = saved_grid_->FindBySavedId(id))
          tile->RequestFocus();
      }
    }
  }

  // ui::SimpleMenuModel::Delegate:
  bool IsCommandIdEnabled(int command_id) const override {
    if (command_id == kCmdSaveAsNew)
      return !IsAtPresetLimit() || FindMatchingSavedId(state_.Tokens()).has_value();
    return true;
  }

  void ExecuteCommand(int command_id, int /*event_flags*/) override {
    const std::string target = menu_target_id_;
    switch (command_id) {
      case kCmdEditSaved:
        EditSavedTheme(target);
        break;
      case kCmdRenameSaved:
        if (auto* tile = saved_grid_->FindBySavedId(target))
          tile->BeginRename();
        break;
      case kCmdDeleteSaved:
        DeleteSavedTheme(target);
        break;
      case kCmdSaveAsNew:
        AddCurrentToMyThemes();
        break;
    }
  }

  bool Keep() {
    if (finished_)
      return true;
    if ((dirty_ && !SavedUnchanged()) || !AppearanceUnchanged())
      return false;
    std::optional<base::DictValue> tokens_to_save;
    if (!draft_done_ && dirty_) {
      if (!reset_)
        tokens_to_save = state_.Tokens();
      if (!aux_theme::CanSaveTokens(profile_.get(), tokens_to_save)) {
        ShowError(IDS_AUX_THEME_SAVE_FAILED);
        return false;
      }
    }
    finished_ = true;
    preview_timer_.Stop();
    if (amounts_changed_)
      ApplyAmounts();
    const int saved_material = aux_theme::GetWindowMaterial();
    const bool commit_material =
        previewed_material_ && *previewed_material_ != saved_material;
    if (commit_material && !CommitWindowMaterial(*previewed_material_)) {
      finished_ = false;
      ShowError(IDS_AUX_THEME_SAVE_FAILED);
      return false;
    }
    if (draft_done_) {
      FinishAppearanceCommit(commit_material);
      std::move(draft_done_).Run(state_.Tokens());
      return true;
    }
    if (dirty_) {
      if (!aux_theme::SaveTokens(profile_.get(), space_,
                                 std::move(tokens_to_save))) {
        if (commit_material) {
          CommitWindowMaterial(saved_material);
          material_revision_ = aux_theme::WindowMaterialRevision();
          material_preview_token_ =
              aux_theme::PreviewWindowMaterial(*previewed_material_);
        }
        finished_ = false;
        ShowError(IDS_AUX_THEME_SAVE_FAILED);
        return false;
      }
    }
    const bool appearance_changed = FinishAppearanceCommit(commit_material);
    if (aux_theme::IsPreviewing(profile_.get(), preview_scope_)) {
      aux_theme::EndPreview(profile_.get());
    } else if (!dirty_ && appearance_changed && profile_) {
      aux_theme::NotifyProfileThemeChanged(profile_.get());
    }
    return true;
  }

  void Revert() {
    if (finished_)
      return;
    finished_ = true;
    preview_timer_.Stop();
    amounts_timer_.Stop();
    if (amounts_changed_)
      WriteAmounts(opened_blur_, opened_opacity_);
    if (draft_done_) {
      std::move(draft_done_).Run(std::nullopt);
    } else if (profile_ &&
               aux_theme::IsPreviewing(profile_.get(), preview_scope_)) {
      aux_theme::EndPreview(profile_.get());
    }
    RestoreAppearance();
  }

  base::WeakPtr<ThemePickerView> GetWeakPtr() { return weak_.GetWeakPtr(); }

  void LimitHeight(int available) {
    available_height_ = available;
    ApplyHeight();
  }

 private:
  // gfx::AnimationDelegate:
  void AnimationProgressed(const gfx::Animation* animation) override {
    if (arriving_) {
      arriving_->layer()->SetOpacity(
          static_cast<float>(gfx::Tween::CalculateValue(
              gfx::Tween::EASE_OUT, animation->GetCurrentValue())));
    }
    ApplyHeight();
  }
  void AnimationEnded(const gfx::Animation*) override {
    FinishResize();
    ApplyHeight();
    ShowPendingTile();
  }
  void AnimationCanceled(const gfx::Animation*) override { FinishResize(); }

  void ApplyAmounts() {
    amounts_timer_.Stop();
    WriteAmounts(blur_, opacity_);
  }

  bool IsAtPresetLimit() const {
    return saved_presets_.size() >= aux_theme::kMaxSavedPresets;
  }

  std::optional<std::string> FindMatchingSavedId(
      const base::DictValue& tokens) const {
    for (const auto& preset : saved_presets_) {
      if (SameSavedLook(preset.tokens, tokens))
        return preset.id;
    }
    return std::nullopt;
  }

  const aux_theme::SavedPreset* FindSavedById(const std::string& id) const {
    for (const auto& preset : saved_presets_) {
      if (preset.id == id)
        return &preset;
    }
    return nullptr;
  }

  std::string NextAutoThemeName() const {
    for (int n = 1;; ++n) {
      const std::string candidate = base::UTF16ToUTF8(
          l10n_util::GetStringFUTF16(IDS_AUX_THEME_DEFAULT_CUSTOM_NAME,
                                     base::NumberToString16(n)));
      bool taken = false;
      for (const auto& preset : saved_presets_) {
        if (preset.name == candidate) {
          taken = true;
          break;
        }
      }
      if (!taken)
        return candidate;
    }
  }

  void RebuildSavedGrid() {
    saved_presets_ =
        profile_ ? aux_theme::GetSavedPresets(profile_.get())
                 : std::vector<aux_theme::SavedPreset>();
    saved_grid_->Clear();
    for (const auto& preset : saved_presets_) {
      saved_grid_->Add(preset.tokens.Clone(), base::UTF8ToUTF16(preset.name),
                       preset.id);
    }
    const bool has_saved = !saved_presets_.empty();
    saved_grid_->SetVisible(has_saved);
    if (!editing_saved_id_.empty() && !FindSavedById(editing_saved_id_))
      editing_saved_id_.clear();
    if (!active_saved_id_.empty() && !FindSavedById(active_saved_id_))
      active_saved_id_.clear();
    if (body_)
      body_->InvalidateLayout();
  }

  void EditSavedTheme(const std::string& id) {
    const auto* preset = FindSavedById(id);
    if (!preset)
      return;
    ChooseSaved(preset->id, preset->tokens);
    editing_saved_id_ = preset->id;
    SetCustom(true);
    Sync();
  }

  void DeleteSavedTheme(const std::string& id) {
    if (!profile_)
      return;
    std::optional<DeletedSavedTheme> snapshot;
    for (size_t i = 0; i < saved_presets_.size(); ++i) {
      if (saved_presets_[i].id == id) {
        snapshot = DeletedSavedTheme{i, saved_presets_[i].id,
                                     saved_presets_[i].name,
                                     saved_presets_[i].tokens.Clone()};
        break;
      }
    }
    if (!snapshot)
      return;
    if (!aux_theme::DeleteNativePreset(profile_.get(), id))
      return;
    last_deleted_ = std::move(snapshot);
    undo_banner_->Show(base::UTF8ToUTF16(last_deleted_->name));
    RebuildSavedGrid();
    Sync();
    Resize();
  }

  void UndoDeleteSaved() {
    if (!profile_ || !last_deleted_)
      return;
    // Re-insert at the original index preserving exact ID and tokens.
    auto current = aux_theme::GetSavedPresets(profile_.get());
    base::ListValue restored;
    const size_t insert_at = std::min(last_deleted_->index, current.size());
    for (size_t i = 0; i < insert_at; ++i) {
      restored.Append(base::DictValue()
                          .Set("id", current[i].id)
                          .Set("name", current[i].name)
                          .Set("tokens", current[i].tokens.Clone()));
    }
    restored.Append(base::DictValue()
                        .Set("id", last_deleted_->id)
                        .Set("name", last_deleted_->name)
                        .Set("tokens", last_deleted_->tokens.Clone()));
    for (size_t i = insert_at; i < current.size(); ++i) {
      restored.Append(base::DictValue()
                          .Set("id", current[i].id)
                          .Set("name", current[i].name)
                          .Set("tokens", current[i].tokens.Clone()));
    }
    const std::string restored_id = last_deleted_->id;
    if (aux_theme::ReplaceSyncedPresets(profile_.get(), restored)) {
      last_deleted_.reset();
      undo_banner_->SetVisible(false);
      active_saved_id_ = restored_id;
      RebuildSavedGrid();
      Sync();
      Resize();
    }
  }

  void AddCurrentToMyThemes() {
    if (!profile_)
      return;
    const auto tokens = state_.Tokens();
    // Saving a look identical to an existing saved theme selects that theme
    // instead of creating a duplicate.
    if (auto existing_id = FindMatchingSavedId(tokens)) {
      active_saved_id_ = *existing_id;
      editing_saved_id_.clear();
      ShowSavedTile(*existing_id, /*rename=*/false);
      return;
    }
    if (IsAtPresetLimit())
      return;
    const std::string auto_name = NextAutoThemeName();
    auto saved_id = aux_theme::SaveNativePreset(profile_.get(), auto_name, tokens);
    if (!saved_id)
      return;
    last_deleted_.reset();
    undo_banner_->SetVisible(false);
    active_saved_id_ = *saved_id;
    editing_saved_id_.clear();
    RebuildSavedGrid();
    ShowSavedTile(*saved_id, /*rename=*/true);
  }

  // Themes, with this saved theme in view and, when it is new, its name ready
  // to type. The tile comes once the picker has its new height.
  void ShowSavedTile(const std::string& id, bool rename) {
    pending_tile_id_ = id;
    pending_rename_ = rename;
    const bool from_custom = custom_->GetVisible();
    if (from_custom)
      SetCustom(false);
    Sync();
    if (!from_custom)
      Resize();
  }

  void ShowPendingTile() {
    if (pending_tile_id_.empty())
      return;
    auto* tile =
        saved_grid_->FindBySavedId(std::exchange(pending_tile_id_, {}));
    if (!tile)
      return;
    scroll_->DeprecatedLayoutImmediately();
    body_->DeprecatedLayoutImmediately();
    tile->ScrollViewToVisible();
    if (std::exchange(pending_rename_, false))
      tile->BeginRename();
  }

  void OnSaveCustomAction() {
    if (!profile_)
      return;
    if (!editing_saved_id_.empty()) {
      const auto* existing = FindSavedById(editing_saved_id_);
      if (existing) {
        auto updated = aux_theme::SaveNativePreset(
            profile_.get(), existing->name, state_.Tokens(), existing->id);
        if (updated) {
          active_saved_id_ = *updated;
          editing_saved_id_.clear();
          RebuildSavedGrid();
          ShowSavedTile(*updated, /*rename=*/false);
        }
        return;
      }
    }
    AddCurrentToMyThemes();
  }

  void ShowSaveOverflowMenu(const ui::Event& event) {
    save_overflow_runner_.reset();
    save_overflow_model_ = std::make_unique<ui::SimpleMenuModel>(this);
    save_overflow_model_->AddItemWithStringId(kCmdSaveAsNew,
                                              IDS_AUX_THEME_SAVE_AS_NEW);
    save_overflow_runner_ = std::make_unique<ActionMenu>(save_overflow_model_.get());
    save_overflow_runner_->Run(GetWidget(), save_overflow_btn_->GetBoundsInScreen(), ui::GetMenuSourceTypeForEvent(event));
  }

  void OnTileMenuClosed() {
    const std::string id = std::exchange(menu_target_id_, std::string());
    if (auto* tile = saved_grid_->FindBySavedId(id))
      tile->UpdateMoreVisibility();
  }

  void ToggleWindowDrawer() {
    const bool open = !window_disclosure_->expanded();
    window_disclosure_->SetExpanded(open);
    window_drawer_->SetShown(open);
  }

  void OnWindowDrawerMoved() {
    ApplyHeight();
    // Where the picker is already as tall as it gets, the rows come into view
    // as they open.
    if (window_disclosure_->expanded() && GetWidget()) {
      scroll_->DeprecatedLayoutImmediately();
      window_drawer_->ScrollViewToVisible();
    }
  }

  // What is showing sets the height, up to Customize's with every control out:
  // a long list of saved themes scrolls there rather than filling the screen.
  int BodyHeight() const {
    const int customize = custom_->GetHeightForWidth(kInnerWidth) -
                          aura_reveal_->GetHeightForWidth(kInnerWidth) +
                          aura_->GetHeightForWidth(kInnerWidth);
    int fixed = header_->GetHeightForWidth(kInnerWidth) + 10 + kRowHeight + 10 +
                footer_->GetPreferredSize().height() + 10 + 2 * kBubbleMargin +
                kScreenGap;
    if (error_->GetVisible())
      fixed += error_->GetHeightForWidth(kInnerWidth) + 10;
    const views::View& shown = custom_->GetVisible() ? *custom_ : *themes_;
    return std::min({shown.GetHeightForWidth(kInnerWidth), customize,
                     std::max(kMinScrollHeight, available_height_ - fixed)});
  }

  void ApplyHeight() {
    int height = BodyHeight();
    if (resize_animation_.is_animating()) {
      height = gfx::Tween::IntValueBetween(
          gfx::Tween::CalculateValue(gfx::Tween::FAST_OUT_SLOW_IN,
                                     resize_animation_.GetCurrentValue()),
          from_height_, height);
    }
    scroll_->ClipHeightTo(height, height);
    body_->InvalidateLayout();
    if (!GetWidget() || !GetWidget()->IsVisible())
      return;
    if (auto* bubble =
            GetWidget()->widget_delegate()->AsBubbleDialogDelegate()) {
      bubble->SizeToContents();
    }
  }

  // Moves to the height of what now shows; `arriving` fades in meanwhile.
  void Resize(views::View* arriving = nullptr) {
    resize_animation_.Stop();
    FinishResize();
    from_height_ = scroll_->height();
    const bool smooth = GetWidget() && GetWidget()->IsVisible() &&
                        (arriving || from_height_ != BodyHeight()) &&
                        gfx::Animation::ShouldRenderRichAnimation() &&
                        !gfx::Animation::PrefersReducedMotion();
    if (!smooth) {
      ApplyHeight();
      ShowPendingTile();
      return;
    }
    if (arriving) {
      arriving_ = arriving;
      arriving->SetPaintToLayer();
      arriving->layer()->SetFillsBoundsOpaquely(false);
      arriving->layer()->SetOpacity(0);
    }
    resize_animation_.Start();
    ApplyHeight();
  }

  void FinishResize() {
    if (views::View* arrived = std::exchange(arriving_, nullptr))
      arrived->DestroyLayer();
  }

  void ShowError(int message_id) {
    error_->SetText(l10n_util::GetStringUTF16(message_id));
    error_->SetVisible(true);
    ApplyHeight();
  }

  bool SavedUnchanged() {
    if (!profile_)
      return false;
    if (draft_done_ || SavedTheme() == opened_)
      return true;
    ShowError(IDS_AUX_THEME_CHANGED_ELSEWHERE);
    return false;
  }

  std::optional<base::DictValue> SavedTheme() const {
    if (!space_.empty() && !aux_theme::HasSpaceTheme(profile_.get(), space_))
      return std::nullopt;
    return aux_theme::GetTokens(profile_.get(), space_);
  }

  bool AppearanceUnchanged() {
    const bool style_conflict =
        previewed_style_ &&
        (aux_theme::WindowStyleRevision() != style_revision_ ||
         !style_preview_token_ ||
         aux_theme::WindowStylePreviewToken() != *style_preview_token_);
    const bool material_conflict =
        previewed_material_ &&
        (aux_theme::WindowMaterialRevision() != material_revision_ ||
         !material_preview_token_ ||
         aux_theme::WindowMaterialPreviewToken() != *material_preview_token_);
    if (!style_conflict && !material_conflict)
      return true;
    ShowError(IDS_AUX_THEME_CHANGED_ELSEWHERE);
    return false;
  }

  void PreviewGlass(bool glass) {
    PreviewStyle(aux_theme::WindowStyleFor(glass, aux_theme::CapsuleStyle()));
  }

  void PreviewCapsule(bool capsule) {
    PreviewStyle(aux_theme::WindowStyleFor(aux_theme::GlassMaterial(), capsule));
  }

  void PreviewStyle(aux_theme::WindowStyle style) {
    if (!AppearanceUnchanged() || style == aux_theme::EffectiveWindowStyle())
      return;
    if (aux_theme::WindowStyleRevision() != style_revision_) {
      ShowError(IDS_AUX_THEME_CHANGED_ELSEWHERE);
      return;
    }
    previewed_style_ = style;
    style_preview_token_ = aux_theme::PreviewWindowStyle(style);
    aux_theme::NotifyProfileThemeChanged(profile_.get());
    SyncWindowControls();
  }

  void PreviewMaterial(int material) {
    if (!AppearanceUnchanged() ||
        material == aux_theme::EffectiveWindowMaterial()) {
      return;
    }
    if (aux_theme::WindowMaterialRevision() != material_revision_) {
      ShowError(IDS_AUX_THEME_CHANGED_ELSEWHERE);
      return;
    }
    previewed_material_ = material;
    material_preview_token_ = aux_theme::PreviewWindowMaterial(material);
    aux_theme::NotifyProfileThemeChanged(profile_.get());
    SyncWindowControls();
  }

  void SyncWindowControls() {
    window_disclosure_->UpdateSummary();
    style_base_->Sync();
    capsule_row_->Sync();
    material_->Sync();
    blur_slider_->Sync();
    opacity_slider_->Sync();
    const int material = aux_theme::EffectiveWindowMaterial();
    const bool blur = material == 2;
    const bool opacity = material == 1 && has_sidebar_;
    if (blur == blur_slider_->GetVisible() &&
        opacity == opacity_slider_->GetVisible()) {
      return;
    }
    blur_slider_->SetVisible(blur);
    opacity_slider_->SetVisible(opacity);
    window_drawer_->Refresh();
  }

  bool FinishAppearanceCommit(bool material_committed) {
    bool changed = material_committed;
    if (previewed_style_) {
      if (*previewed_style_ != aux_theme::GetWindowStyle()) {
        aux_theme::SetWindowStyle(*previewed_style_);
        changed = true;
      } else if (style_preview_token_) {
        aux_theme::ClearWindowStylePreview(*style_preview_token_);
      }
      style_preview_token_.reset();
    }
    if (previewed_material_) {
      if (!material_committed && material_preview_token_) {
        aux_theme::ClearWindowMaterialPreview(*material_preview_token_);
      }
      material_preview_token_.reset();
    }
    return changed;
  }

  void RestoreAppearance() {
    RestoreWindowAppearance(profile_, style_preview_token_,
                            material_preview_token_);
    style_preview_token_.reset();
    material_preview_token_.reset();
  }

  void SyncSaveAction() {
    const auto* editing =
        editing_saved_id_.empty() ? nullptr : FindSavedById(editing_saved_id_);
    if (editing) {
      const std::u16string text = l10n_util::GetStringFUTF16(
          IDS_AUX_THEME_UPDATE_SAVED, base::UTF8ToUTF16(editing->name));
      save_theme_btn_->SetText(text);
      const bool unchanged = SameSavedLook(editing->tokens, state_.Tokens());
      save_theme_btn_->SetEnabled(!unchanged);
      save_theme_btn_->SetTooltipText(text);
      const bool overflow_was_visible = save_overflow_btn_->GetVisible();
      save_overflow_btn_->SetVisible(true);
      if (!overflow_was_visible && save_overflow_btn_->parent())
        save_overflow_btn_->parent()->InvalidateLayout();
      const bool can_add_new =
          !IsAtPresetLimit() ||
          FindMatchingSavedId(state_.Tokens()).has_value();
      save_overflow_btn_->SetEnabled(can_add_new);
      save_overflow_btn_->SetTooltipText(l10n_util::GetStringUTF16(
          can_add_new ? IDS_AUX_THEME_SAVE_AS_NEW
                      : IDS_AUX_THEME_MY_THEMES_FULL));
    } else {
      const std::u16string text =
          l10n_util::GetStringUTF16(IDS_AUX_THEME_ADD_TO_MY_THEMES);
      save_theme_btn_->SetText(text);
      const bool can_add =
          !IsAtPresetLimit() ||
          FindMatchingSavedId(state_.Tokens()).has_value();
      save_theme_btn_->SetEnabled(can_add);
      save_theme_btn_->SetTooltipText(l10n_util::GetStringUTF16(
          can_add ? IDS_AUX_THEME_ADD_TO_MY_THEMES_TIP
                  : IDS_AUX_THEME_MY_THEMES_FULL));
      const bool overflow_was_visible = save_overflow_btn_->GetVisible();
      save_overflow_btn_->SetVisible(false);
      if (overflow_was_visible && save_overflow_btn_->parent())
        save_overflow_btn_->parent()->InvalidateLayout();
    }
    const bool can_add = !IsAtPresetLimit() ||
                         FindMatchingSavedId(state_.Tokens()).has_value();
    add_theme_btn_->SetEnabled(can_add);
    add_theme_btn_->SetTooltipText(l10n_util::GetStringUTF16(
        can_add ? IDS_AUX_THEME_ADD_TO_MY_THEMES
                : IDS_AUX_THEME_MY_THEMES_FULL));
  }

  void Sync() {
    switcher_->Sync(custom_->GetVisible());
    mode_->Sync();
    // Saved tiles match on full look first so a saved theme sharing colors
    // with a built-in highlights the saved tile instead of the built-in.
    const bool matched_saved = saved_grid_->Sync(false, active_saved_id_);
    builtin_grid_->Sync(matched_saved);
    SyncWindowControls();
    if (draft_preview_)
      draft_preview_->SchedulePaint();
    plane_->SchedulePaint();
    colors_->Sync();
    effect_->Sync();
    origin_->Sync();
    for (ThemeSlider* slider :
         {height_.get(), spread_.get(), glow_.get(), intensity_.get(),
          grain_.get()}) {
      slider->Sync();
    }
    rim_->Sync();
    aura_reveal_->SetShown(state_.Lit());
    SyncSaveAction();
  }

  void SetCustom(bool custom) {
    themes_->SetVisible(!custom);
    custom_->SetVisible(custom);
    switcher_->Sync(custom);
    scroll_->ScrollToOffset(gfx::PointF(0, 0));
    Resize(custom ? custom_ : themes_);
  }

  void Preview() {
    if (profile_ && !finished_)
      aux_theme::PreviewTokens(profile_.get(), preview_scope_, state_.Tokens());
  }

  void Done() {
    const auto picker = GetWeakPtr();
    if (Keep() && picker && picker->GetWidget())
      picker->GetWidget()->Close();
  }

  void Reset() {
    if (finished_)
      return;
    active_saved_id_.clear();
    editing_saved_id_.clear();
    state_ = ThemeState::From(
        space_.empty() ? aux_theme::DefaultTokens()
                       : aux_theme::GetTokens(profile_.get(), {}));
    Changed();
    reset_ = true;
  }

  const base::WeakPtr<Profile> profile_;
  const std::string space_;
  const std::string preview_scope_;
  ThemeState state_;
  std::optional<aux_theme::WindowStyle> previewed_style_;
  std::optional<int> previewed_material_;
  std::optional<uint64_t> style_preview_token_;
  std::optional<uint64_t> material_preview_token_;
  uint64_t style_revision_ = 0;
  uint64_t material_revision_ = 0;
  std::optional<base::DictValue> opened_;
  bool reset_ = false;
  std::vector<aux_theme::SavedPreset> saved_presets_;
  std::string active_saved_id_;
  std::string editing_saved_id_;
  std::string menu_target_id_;
  std::optional<DeletedSavedTheme> last_deleted_;

  raw_ptr<views::View> header_ = nullptr;
  raw_ptr<TabSwitcher> switcher_ = nullptr;
  raw_ptr<views::ScrollView> scroll_ = nullptr;
  raw_ptr<views::View> body_ = nullptr;
  int available_height_ = 0;
  // The height it moves from, and the tab that fades in, while it resizes.
  int from_height_ = 0;
  raw_ptr<views::View> arriving_ = nullptr;
  gfx::LinearAnimation resize_animation_{this};
  DisplayClock clock_{*this, {raw_ref<gfx::Animation>(resize_animation_)}};
  // A saved theme to bring into view once the picker has its height.
  std::string pending_tile_id_;
  bool pending_rename_ = false;
  raw_ptr<views::View> footer_ = nullptr;
  raw_ptr<views::Label> error_ = nullptr;
  base::OnceCallback<void(std::optional<base::DictValue>)> draft_done_;
  const bool window_keeps_own_theme_;

  raw_ptr<views::View> themes_ = nullptr;
  raw_ptr<ModeControl> mode_ = nullptr;
  raw_ptr<ThemeGrid> builtin_grid_ = nullptr;
  raw_ptr<UndoBanner> undo_banner_ = nullptr;
  raw_ptr<ThemeGrid> saved_grid_ = nullptr;
  raw_ptr<GlyphButton> add_theme_btn_ = nullptr;
  raw_ptr<WindowDisclosureRow> window_disclosure_ = nullptr;
  raw_ptr<SiteReveal> window_drawer_ = nullptr;
  raw_ptr<StyleBaseControl> style_base_ = nullptr;
  raw_ptr<CapsuleRow> capsule_row_ = nullptr;
  raw_ptr<MaterialControl> material_ = nullptr;
  raw_ptr<ThemeSlider> blur_slider_ = nullptr;
  raw_ptr<ThemeSlider> opacity_slider_ = nullptr;

  raw_ptr<views::View> custom_ = nullptr;
  raw_ptr<DraftPreviewCard> draft_preview_ = nullptr;
  raw_ptr<ColorPlane> plane_ = nullptr;
  raw_ptr<ColorsRow> colors_ = nullptr;
  raw_ptr<ChoiceControl> effect_ = nullptr;
  raw_ptr<SiteReveal> aura_reveal_ = nullptr;
  raw_ptr<views::View> aura_ = nullptr;
  raw_ptr<ChoiceControl> origin_ = nullptr;
  raw_ptr<ThemeSlider> height_ = nullptr;
  raw_ptr<ThemeSlider> spread_ = nullptr;
  raw_ptr<ThemeSlider> glow_ = nullptr;
  raw_ptr<RimRow> rim_ = nullptr;
  raw_ptr<ThemeSlider> intensity_ = nullptr;
  raw_ptr<ThemeSlider> grain_ = nullptr;
  raw_ptr<ActionButton> save_theme_btn_ = nullptr;
  raw_ptr<GlyphButton> save_overflow_btn_ = nullptr;

  std::unique_ptr<ui::SimpleMenuModel> tile_menu_model_;
  std::unique_ptr<ActionMenu> tile_menu_runner_;
  std::unique_ptr<ui::SimpleMenuModel> save_overflow_model_;
  std::unique_ptr<ActionMenu> save_overflow_runner_;
  std::unique_ptr<RenameCommitObserver> focus_observer_;
  base::OneShotTimer preview_timer_;
  // The material's amounts as they were on opening, and as they are now.
  const int opened_blur_ = extensions::ReadAuxWindowBlur();
  const int opened_opacity_ = aux_theme::GetFrostedSidebarOpacity();
  int blur_ = opened_blur_;
  int opacity_ = opened_opacity_;
  bool amounts_changed_ = false;
  base::OneShotTimer amounts_timer_;
  bool has_sidebar_ = true;
  bool dirty_ = false;
  bool finished_ = false;
  base::WeakPtrFactory<ThemePickerView> weak_{this};
};
BEGIN_METADATA(ThemePickerView)
END_METADATA

views::Widget& Show(views::View* anchor,
                    views::BubbleBorder::Arrow arrow,
                    std::unique_ptr<ThemePickerView> contents,
                    bool toggle = false) {
  auto bubble = std::make_unique<views::BubbleDialogDelegate>(anchor, arrow);
  bubble->SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
  bubble->SetShowCloseButton(false);
  bubble->set_margins(gfx::Insets(kBubbleMargin));
  bubble->set_fixed_width(kWidth);
  bubble->set_corner_radius(CornerRadius());
  const auto picker = contents->GetWeakPtr();
  contents->LimitHeight(
      display::Screen::Get()
          ->GetDisplayNearestView(anchor->GetWidget()->GetNativeView())
          .work_area()
          .height());
  bubble->SetCancelCallback(base::BindOnce(
      [](base::WeakPtr<ThemePickerView> picker) {
        if (picker)
          picker->Revert();
      },
      picker));
  bubble->SetCloseCallback(base::BindOnce(
      [](base::WeakPtr<ThemePickerView> picker) {
        if (picker)
          picker->Revert();
      },
      picker));
  bubble->SetContentsView(std::move(contents));
  auto* widget = CreateAuxBubble(std::move(bubble));
  auto* delegate = widget->widget_delegate()->AsBubbleDialogDelegate();
  delegate->GetBubbleFrameView()->set_use_anchor_window_bounds(false);
  delegate->SizeToContents();
  if (toggle)
    SetPopupToggle(*anchor, *widget);
  else
    AnimateAsPopover(*widget);
  widget->Show();
  return *widget;
}

}  // namespace

base::DictValue AuxProfileThemeChoice(Profile* profile) {
  if (!aux_theme::IsAvailable(profile))
    return base::DictValue().Set("success", false);
  const auto tokens = aux_theme::GetTokens(profile, {});
  const auto* scheme = tokens.FindString("scheme");
  const auto* tint = tokens.FindString("tint");
  const auto* modes = tokens.FindDict("modes");
  int selected = tint && !aux_theme::IsDefaultColors(tokens) ? -2 : -1;
  base::ListValue presets;
  const auto& all = AuxThemePresets();
  for (size_t index = 0; index < all.size(); ++index) {
    const auto preset = AuxThemeTokensFor(all[index]);
    if (tint && modes && *tint == *preset.FindString("tint") &&
        *modes == *preset.FindDict("modes")) {
      selected = static_cast<int>(index);
    }
    presets.Append(
        base::DictValue()
            .Set("name", l10n_util::GetStringUTF8(all[index].name_id))
            .Set("color", Hex(all[index].colors.front()))
            .Set("shades", aux_theme::ShadesOf(preset))
            .Set("tokens", preset.Clone()));
  }
  return base::DictValue()
      .Set("success", true)
      .Set("scheme", scheme ? *scheme : "system")
      .Set("selected", selected)
      .Set("presets", std::move(presets))
      .Set("defaultName", l10n_util::GetStringUTF8(IDS_AUX_THEME_DEFAULT))
      .Set("defaultColor", *aux_theme::DefaultTokens().FindString("tint"))
      .Set("defaultShades", aux_theme::ShadesOf(aux_theme::DefaultTokens()));
}

bool ChooseAuxProfileTheme(Profile* profile,
                           std::optional<int> preset,
                           const std::string* scheme) {
  const auto& all = AuxThemePresets();
  if (!aux_theme::IsAvailable(profile) ||
      (preset && (*preset < -1 || *preset >= static_cast<int>(all.size()))) ||
      (scheme && *scheme != "system" && *scheme != "light" &&
       *scheme != "dark")) {
    return false;
  }
  ThemeState state = ThemeState::From(aux_theme::GetTokens(profile, {}));
  if (preset) {
    ThemeState next = ThemeState::From(
        *preset < 0 ? aux_theme::DefaultTokens()
                    : AuxThemeTokensFor(all[*preset]));
    next.KeepLook(state);
    state = std::move(next);
  }
  if (scheme) {
    state.scheme = *scheme;
    state.scheme_set = true;
  }
  return aux_theme::SaveTokens(profile, {}, state.Tokens());
}

static std::string PreviewScope(views::View* anchor, const std::string& space) {
  auto* primary = anchor->GetWidget()->GetPrimaryWindowWidget();
  auto* view = primary ? BrowserView::GetBrowserViewForNativeWindow(
                             primary->GetNativeWindow())
                       : nullptr;
  auto* window = view ? AuxOrganizationWindowController::FromBrowser(
                            view->browser())
                      : nullptr;
  return window ? window->ThemePreviewScope() : space;
}

static bool WindowKeepsOwnTheme(views::View* anchor, Profile* profile) {
  auto* primary = anchor->GetWidget()->GetPrimaryWindowWidget();
  auto* view = primary ? BrowserView::GetBrowserViewForNativeWindow(
                             primary->GetNativeWindow())
                       : nullptr;
  auto* window = view ? AuxOrganizationWindowController::FromBrowser(
                            view->browser())
                      : nullptr;
  return window && aux_theme::HasSpaceTheme(profile, window->ActiveSpaceId());
}

static void OpenThemePicker(views::View* anchor,
                            views::BubbleBorder::Arrow arrow,
                            Profile* profile,
                            std::string space_id,
                            std::u16string caption) {
  if (!anchor || !anchor->GetWidget() || !aux_theme::IsAvailable(profile))
    return;
  auto tokens = aux_theme::GetTokens(profile, space_id);
  const bool keeps_own =
      space_id.empty() && WindowKeepsOwnTheme(anchor, profile);
  auto scope = keeps_own ? std::string() : PreviewScope(anchor, space_id);
  Show(anchor, arrow,
       std::make_unique<ThemePickerView>(
           profile, std::move(space_id), std::move(scope), std::move(caption),
           std::move(tokens), false, base::NullCallback(), keeps_own));
}

void ShowAuxThemePicker(views::View* anchor,
                        Profile* profile,
                        std::string space_id,
                        std::u16string caption) {
  // Beside the sidebar's controls, or hanging from the toolbar's where the tabs
  // run across the top.
  auto* primary = anchor && anchor->GetWidget()
                      ? anchor->GetWidget()->GetPrimaryWindowWidget()
                      : nullptr;
  auto* view = primary ? BrowserView::GetBrowserViewForNativeWindow(
                             primary->GetNativeWindow())
                       : nullptr;
  const bool from_toolbar =
      UsesCompactTabs(view) && view->top_container()->Contains(anchor);
  OpenThemePicker(anchor,
                  from_toolbar ? views::BubbleBorder::TOP_RIGHT
                               : views::BubbleBorder::LEFT_BOTTOM,
                  profile,
                  std::move(space_id), std::move(caption));
}

void ShowAuxThemePickerUnder(views::View* anchor,
                             Profile* profile,
                             std::u16string caption) {
  OpenThemePicker(anchor, views::BubbleBorder::TOP_LEFT, profile, std::string(),
                  std::move(caption));
}

void ShowAuxThemeDraftPicker(
    views::View* anchor,
    Profile* profile,
    std::string preview_space,
    base::DictValue tokens,
    base::OnceCallback<void(std::optional<base::DictValue>)> done) {
  if (!anchor || !anchor->GetWidget() || !aux_theme::IsAvailable(profile)) {
    std::move(done).Run(std::nullopt);
    return;
  }
  auto scope = PreviewScope(anchor, preview_space);
  Show(anchor, views::BubbleBorder::LEFT_BOTTOM,
       std::make_unique<ThemePickerView>(
           profile, std::move(preview_space), std::move(scope),
           std::u16string(), std::move(tokens), true, std::move(done)),
       /*toggle=*/true);
}

std::unique_ptr<views::View> CreateAuxThemePickerViewForTesting(
    Profile* profile,
    std::string space_id,
    std::u16string caption,
    base::DictValue tokens,
    bool start_custom,
    bool window_keeps_own_theme,
    int available_height) {
  auto picker = std::make_unique<ThemePickerView>(
      profile, std::move(space_id), std::string(), std::move(caption),
      std::move(tokens), start_custom, base::NullCallback(),
      window_keeps_own_theme);
  picker->LimitHeight(available_height);
  return picker;
}

}  // namespace aux
