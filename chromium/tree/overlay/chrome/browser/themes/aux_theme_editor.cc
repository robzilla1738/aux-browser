// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include <map>
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/themes/aux_space_theme_scheme.h"
#include "chrome/browser/themes/aux_theme_presets.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <initializer_list>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include "base/check.h"
#include "base/check_op.h"
#include "base/functional/bind.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/sequence_checker.h"
#include "base/strings/string_util.h"
#include "base/strings/stringprintf.h"
#include "base/supports_user_data.h"
#include "base/task/single_thread_task_runner.h"
#include "base/timer/timer.h"
#include "base/types/expected.h"
#include "base/uuid.h"
#include "build/build_config.h"
#include "chrome/browser/aux/shared_browser_settings.h"  // nogncheck
#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/common/pref_names.h"
#include "chrome/browser/themes/theme_service.h"
#include "chrome/browser/themes/theme_service_factory.h"
#include "chrome/browser/ui/color/chrome_color_id.h"
#include "components/prefs/pref_change_registrar.h"
#include "components/prefs/pref_registry_simple.h"
#include "components/prefs/pref_service.h"
#include "components/prefs/scoped_user_pref_update.h"
#include "ui/color/color_id.h"
#include "ui/color/color_mixer.h"
#include "ui/color/color_provider.h"
#include "ui/color/color_recipe.h"
#include "ui/gfx/color_utils.h"
#include "ui/native_theme/native_theme.h"

#if BUILDFLAG(IS_MAC)
#include "ui/views/widget/widget_utils_mac.h"
#endif

namespace extensions {
bool ReadAuxWindowVibrancyEnabled();
bool ReadAuxWindowFrosted();
}

namespace aux_theme {
namespace {
constexpr size_t kMaxPresets = kMaxSavedPresets;
constexpr char kNativeOwner[] = "aux-native-picker";
const char kEditorDataKey[] = "aux.kEditorDataKey";
// Private negative display-property ID, outside native ThemeProperties IDs.
// Existing suppliers return false for unknown properties; only our immutable
// supplier advertises custom backdrop contrast to the sidebar.
constexpr int kAuxBackdropContrastProperty = -0x415558;
// Aux with no theme chosen: one quiet neutral per mode, and an ink accent
// rather than a color, so nothing in a default window turns blue.
constexpr SkColor kDefaultLightShade = 0xfff4f4f5, kDefaultDarkShade = 0xff19191b;
constexpr SkColor kDefaultLightAccent = 0xff2a2a2e, kDefaultDarkAccent = 0xffe8e8ec;
// Aux's dedicated private-browsing shade: deep obsidian so Incognito is
// immediately distinct from every regular Space while feeling 100% Aux.
constexpr SkColor kIncognitoShade = 0xff111114;
// Keep the system blur visible while tempering high-contrast page content
// behind small menu labels. Match the extension's --aux-pane-veil.
constexpr float kPopupVeil = 0.28f;
// Tinted or Transparent, from the window bridge's preference; only Appearance
// writes it, so reading it once and following that write is enough.
std::optional<bool> g_window_material;
std::optional<bool> g_window_frosted;
std::optional<int> g_preview_window_material;
std::optional<WindowStyle> g_window_style;
std::optional<WindowStyle> g_preview_window_style;
uint64_t g_window_style_revision = 0;
uint64_t g_window_material_revision = 0;
uint64_t g_window_style_preview_token = 0;
uint64_t g_window_material_preview_token = 0;

const char* SchemeName(ThemeService::BrowserColorScheme scheme) {
  return scheme == ThemeService::BrowserColorScheme::kDark    ? "dark"
         : scheme == ThemeService::BrowserColorScheme::kLight ? "light"
                                                              : "system";
}

std::optional<std::string> ValidatePresetName(std::string_view name) {
  std::string trimmed;
  base::TrimWhitespaceASCII(name, base::TRIM_ALL, &trimmed);
  if (trimmed.empty() || trimmed.size() > 64 ||
      std::ranges::any_of(trimmed, [](unsigned char c) { return c < 32; })) {
    return std::nullopt;
  }
  return trimmed;
}

std::optional<std::string> ValidatePresetId(std::string_view id) {
  if (!base::Uuid::ParseLowercase(id).is_valid())
    return std::nullopt;
  return std::string(id);
}

base::DictValue Failure(std::string_view error) {
  return base::DictValue().Set("success", false).Set("error", std::string(error));
}

std::optional<SkColor> ParseColor(std::string_view text) {
  if (text.size() != 7 || text[0] != '#')
    return std::nullopt;
  uint32_t rgb = 0;
  for (char c : text.substr(1)) {
    if (!base::IsHexDigit(c))
      return std::nullopt;
    rgb = (rgb << 4) | base::HexDigitToInt(c);
  }
  return SK_ColorBLACK | rgb;
}

base::expected<base::DictValue, std::string> Validate(
    const base::DictValue& input) {
  if (input.empty())
    return base::DictValue().Set("version", 1);
  if (input.FindInt("version") != 1)
    return base::unexpected("Unsupported theme version.");
  base::DictValue result;
  result.Set("version", 1);
  for (const auto [key, value] : input) {
    if (key == "version")
      continue;
    if (key == "accent" || key == "background" || key == "tint") {
      if (!value.is_string() || !ParseColor(value.GetString()))
        return base::unexpected("Colors must be #RRGGBB.");
      result.Set(key, base::ToUpperASCII(value.GetString()));
    } else if (key == "scheme") {
      if (!value.is_string() || (value.GetString() != "system" &&
          value.GetString() != "light" && value.GetString() != "dark"))
        return base::unexpected("Choose system, light or dark.");
      result.Set(key, value.Clone());
    } else if (key == "material") {
      if (!value.is_string() || (value.GetString() != "default" &&
          value.GetString() != "clear" && value.GetString() != "soft" &&
          value.GetString() != "opaque"))
        return base::unexpected("Unknown material.");
      if (value.GetString() != "default")
        result.Set(key, value.Clone());
    } else if (key == "tintStrength" || key == "grain") {
      // The Settings slider stops at 0.4. Imported themes can use the full range.
      if ((!value.is_double() && !value.is_int()) ||
          !std::isfinite(value.GetDouble()) || value.GetDouble() < 0 ||
          value.GetDouble() > 1)
        return base::unexpected("Strength and grain must be between 0 and 1.");
      result.Set(key, value.GetDouble());
    } else if (key == "colors") {
      // A gradient of two or three colors; the first is also `tint`.
      if (!value.is_list() || value.GetList().size() < 2 ||
          value.GetList().size() > 3)
        return base::unexpected("A gradient has two or three colors.");
      base::ListValue colors;
      for (const auto& color : value.GetList()) {
        if (!color.is_string() || !ParseColor(color.GetString()))
          return base::unexpected("Colors must be #RRGGBB.");
        colors.Append(base::ToUpperASCII(color.GetString()));
      }
      result.Set(key, std::move(colors));
    } else if (key == "modes") {
      // A designed theme: its own shade(s) and accent per mode, kept while
      // `for` still names the tint, like a gradient.
      const base::DictValue* modes = value.GetIfDict();
      const std::string* anchor = modes ? modes->FindString("for") : nullptr;
      if (!anchor || !ParseColor(*anchor) || modes->size() != 3)
        return base::unexpected("Unknown theme field.");
      base::DictValue clean;
      clean.Set("for", base::ToUpperASCII(*anchor));
      for (const char* mode : {"light", "dark"}) {
        const base::DictValue* entry = modes->FindDict(mode);
        const base::ListValue* colors = entry ? entry->FindList("colors") : nullptr;
        const std::string* accent = entry ? entry->FindString("accent") : nullptr;
        if (!colors || colors->empty() || colors->size() > 3 || !accent ||
            !ParseColor(*accent) || entry->size() != 2)
          return base::unexpected("Unknown theme field.");
        base::ListValue shades;
        for (const auto& color : *colors) {
          if (!color.is_string() || !ParseColor(color.GetString()))
            return base::unexpected("Colors must be #RRGGBB.");
          shades.Append(base::ToUpperASCII(color.GetString()));
        }
        clean.Set(mode, base::DictValue().Set("colors", std::move(shades))
                            .Set("accent", base::ToUpperASCII(*accent)));
      }
      result.Set(key, std::move(clean));
    } else if (key == "effect") {
      // Flat is the window's one color; Aura lights it (the default).
      if (!value.is_string() || (value.GetString() != "flat" && value.GetString() != "aura"))
        return base::unexpected("Choose flat or aura.");
      if (value.GetString() == "flat")
        result.Set(key, value.Clone());
    } else if (key == "aura") {
      // How the light rises: each field optional, absent means Aux's own.
      const base::DictValue* aura = value.GetIfDict();
      if (!aura)
        return base::unexpected("Unknown theme field.");
      base::DictValue clean;
      for (const auto [field, setting] : *aura) {
        const bool number = (setting.is_double() || setting.is_int()) &&
                            std::isfinite(setting.GetDouble());
        const double low = field == "height" ? kAuraMinHeight
                           : field == "spread" ? kAuraMinSpread : 0;
        if ((field == "height" || field == "spread" || field == "glow") && number &&
            setting.GetDouble() >= low && setting.GetDouble() <= 1) {
          clean.Set(field, setting.GetDouble());
        } else if (field == "origin" && setting.is_string() &&
                   (setting.GetString() == "leading" || setting.GetString() == "center" ||
                    setting.GetString() == "trailing")) {
          clean.Set(field, setting.Clone());
        } else if (field == "rim" && setting.is_bool()) {
          clean.Set(field, setting.GetBool());
        } else {
          return base::unexpected("Unknown aura setting.");
        }
      }
      if (!clean.empty())
        result.Set(key, std::move(clean));
    } else {
      return base::unexpected("Unknown theme field.");
    }
  }
  if (result.contains("tint") != result.contains("tintStrength"))
    return base::unexpected("Tint color and strength must be supplied together.");
  // A gradient starts at the tint. The Settings dialog edits only the tint and
  // keeps other fields, so a tint changed there replaces the gradient.
  if (result.contains("colors") &&
      (!result.FindString("tint") ||
       result.FindList("colors")->front().GetString() != *result.FindString("tint")))
    result.Remove("colors");
  if (const auto* modes = result.FindDict("modes");
      modes && (!result.FindString("tint") ||
                *modes->FindString("for") != *result.FindString("tint")))
    result.Remove("modes");
  return result;
}

const base::DictValue* ModeEntry(const base::DictValue& tokens, bool dark) {
  const auto* modes = tokens.FindDict("modes");
  return modes ? modes->FindDict(dark ? "dark" : "light") : nullptr;
}

// The window base the tint is laid over, as the mixer below computes it. A
// designed theme fades into Aux's neutral; older themes keep the base they
// were saved against, so they look as they did.
SkColor BaseColor(const base::DictValue& tokens, bool dark) {
  if (const auto* background = tokens.FindString("background"))
    return *ParseColor(*background);
  if (tokens.contains("modes"))
    return dark ? kDefaultDarkShade : kDefaultLightShade;
  return dark ? 0xff171717u : SK_ColorWHITE;
}

// `tint` laid over a page or bubble `base` at `share` of the theme strength,
// eased back until that surface's own text (near white on dark, near black on
// light) keeps 7:1 contrast, so any theme stays comfortable to read.
SkColor ReadableTint(SkColor tint, SkColor base, double share, bool dark) {
  // The text actually drawn on it: GetColorWithMaxContrast's dark (Grey 900)
  // or light (white) color.
  const SkColor text = dark ? SK_ColorWHITE : 0xff202124u;
  for (double alpha = std::clamp(share, 0.0, 1.0); alpha > 0; alpha -= 0.03) {
    const SkColor color =
        color_utils::AlphaBlend(tint, base, static_cast<SkAlpha>(alpha * 255));
    if (color_utils::GetContrastRatio(text, color) >= 7.0f)
      return color;
  }
  // A chosen background is held to the same rule: eased toward the mode's
  // own base until its text reads.
  const SkColor mode_base = dark ? 0xff171717u : SK_ColorWHITE;
  for (double alpha = 1.0; alpha > 0; alpha -= 0.05) {
    const SkColor color =
        color_utils::AlphaBlend(base, mode_base, static_cast<SkAlpha>(alpha * 255));
    if (color_utils::GetContrastRatio(text, color) >= 7.0f)
      return color;
  }
  return mode_base;
}

// The one color a themed window shows on every surface: the frame, toolbar,
// bubbles, menus and Aux's pages. Readable for the mode's own text.
SkColor ThemeColor(const base::DictValue& tokens, bool dark);

// The colors this mode lays over the base: its own, a gradient, or the tint.
std::vector<SkColor> TintStops(const base::DictValue& tokens, bool dark) {
  std::vector<SkColor> stops;
  const auto* tint = tokens.FindString("tint");
  if (!tint)
    return stops;
  const auto* entry = ModeEntry(tokens, dark);
  const auto* colors = entry ? entry->FindList("colors") : tokens.FindList("colors");
  if (!colors)
    return {*ParseColor(*tint)};
  for (const auto& value : *colors)
    stops.push_back(*ParseColor(value.GetString()));
  return stops;
}

// The flat frame color: the first stop. An Aura theme's ground covers most of
// the window and carries its text; its halo and core only light it from the
// lower corner (WindowShades).
std::optional<SkColor> TintColor(const base::DictValue& tokens, bool dark) {
  const auto stops = TintStops(tokens, dark);
  if (stops.empty())
    return std::nullopt;
  return stops.front();
}

const std::string* AccentToken(const base::DictValue& tokens, bool dark) {
  const auto* entry = ModeEntry(tokens, dark);
  return entry ? entry->FindString("accent") : tokens.FindString("accent");
}

// One shade across the window covers the frame, sidebar, gutter,
// toolbar, bubbles, menus and pages; only lines and fills step off it. Lines
// are its readable ink, faint, so they carry the hue and never vanish.
void AddWindowShadeMixers(ui::ColorMixer& mixer, SkColor shade,
                          std::optional<SkColor> accent = std::nullopt) {
  const SkColor text = color_utils::GetColorWithMaxContrast(shade);
  const SkColor selection_fg =
      color_utils::IsDark(shade) ? SK_ColorWHITE : SK_ColorBLACK;
  const SkColor selection_bg = SelectionHighlight(shade, accent);
  // With tabs across the top, the strip, the toolbar and the ground around the
  // pages are this one surface too.
  mixer[kColorToolbar] = {shade};
  mixer[kColorToolbarBackgroundSubtleEmphasis] = {shade};
  mixer[kColorToolbarBackgroundSubtleEmphasisHovered] = {shade};
  // The field is the text color at low alpha wherever it sits (location_bar_view.cc);
  // these are its opaque equivalents for chips and the IME.
  mixer[kColorLocationBarBackground] = {
      color_utils::AlphaBlend(text, shade, static_cast<SkAlpha>(0x14))};
  mixer[kColorLocationBarBackgroundHovered] = {
      color_utils::AlphaBlend(text, shade, static_cast<SkAlpha>(0x1f))};
  mixer[kColorOmniboxText] = {text};
  mixer[kColorOmniboxTextDimmed] = {SkColorSetA(text, 178)};
  for (ui::ColorId id : std::initializer_list<ui::ColorId>{
           kColorOmniboxSelectionBackground,
           ui::kColorTextSelectionBackground,
           ui::kColorTextfieldSelectionBackground,
           ui::kColorLabelSelectionBackground,
           ui::kColorSysStateTextHighlight}) {
    mixer[id] = {selection_bg};
  }
  for (ui::ColorId id : std::initializer_list<ui::ColorId>{
           kColorOmniboxSelectionForeground,
           ui::kColorTextSelectionForeground,
           ui::kColorTextfieldSelectionForeground,
           ui::kColorLabelSelectionForeground,
           ui::kColorSysStateOnTextHighlight}) {
    mixer[id] = {selection_fg};
  }
  mixer[kColorToolbarText] = {text};
  mixer[kColorToolbarTextDefault] = {text};
  mixer[kColorToolbarButtonText] = {text};
  mixer[kColorToolbarButtonIcon] = {text};
  mixer[kColorToolbarButtonIconDefault] = {text};
  mixer[kColorToolbarButtonIconHovered] = {text};
  mixer[kColorToolbarButtonIconPressed] = {text};
  mixer[kColorToolbarButtonIconDisabled] = {SkColorSetA(text, 97)};
  mixer[kColorToolbarButtonIconInactive] = {SkColorSetA(text, 150)};
  mixer[kColorToolbarButtonBorder] = {GlassHairline(shade)};
  mixer[kColorBookmarkBarBackground] = {shade};
  mixer[kColorBookmarkBarForeground] = {text};
  mixer[kColorBookmarkBarForegroundDisabled] = {SkColorSetA(text, 97)};
  mixer[kColorBookmarkBarSeparator] = {SkColorSetA(text, 0x29)};
  mixer[kColorBookmarkBarSeparatorChromeRefresh] = {SkColorSetA(text, 0x29)};
  mixer[kColorBookmarkButtonIcon] = {text};
  // Incognito and Guest toolbar indicators take Aux's quiet elevated well
  // over the window shade instead of stock Material container gray.
  const SkColor quiet_pill = color_utils::GetResultingPaintColor(
      ChromeControlFill(TintedInk(shade), ChromeControlState::kQuiet), shade);
  const SkColor hover_pill = ChromeControlFill(
      TintedInk(shade), ChromeControlState::kEmphasized);
  mixer[kColorAvatarButtonHighlightIncognito] = {quiet_pill};
  mixer[kColorAvatarButtonHighlightIncognitoForeground] = {text};
  mixer[kColorAvatarButtonIncognitoHover] = {hover_pill};
  mixer[kColorAvatarButtonHighlightGuest] = {quiet_pill};
  mixer[kColorAvatarButtonHighlightGuestForeground] = {text};
  mixer[ui::kColorFrameActive] = {shade};
  mixer[ui::kColorFrameInactive] = {shade};
  mixer[kColorFrameCaptionActive] = {text};
  mixer[kColorFrameCaptionInactive] = {text};
  mixer[kColorTabBackgroundActiveFrameActive] = {shade};
  mixer[kColorTabBackgroundActiveFrameInactive] = {shade};
  mixer[kColorTabBackgroundInactiveFrameActive] = {shade};
  mixer[kColorTabBackgroundInactiveFrameInactive] = {shade};
  mixer[kColorTabForegroundActiveFrameActive] = {text};
  mixer[kColorTabForegroundActiveFrameInactive] = {text};
  mixer[kColorTabForegroundInactiveHoverFrameActive] = {text};
  mixer[kColorTabForegroundInactiveHoverFrameInactive] = {text};
  // Tabs not in use recede: dimmer text, no fill (horizontal_tab_style_views.cc).
  mixer[kColorTabForegroundInactiveFrameActive] = {color_utils::AlphaBlend(text, shade, static_cast<SkAlpha>(0x99))};
  mixer[kColorTabForegroundInactiveFrameInactive] = {color_utils::AlphaBlend(text, shade, static_cast<SkAlpha>(0x99))};
  // Keyboard focus remains visible even with a very pale/dark custom tint.
  mixer[ui::kColorFocusableBorderFocused] = {text};
  // Chromium's own surfaces too (the URL dropdown, hover cards, the find
  // bar, page info), so none of them shows a palette derived from the accent.
  for (ui::ColorId id : std::initializer_list<ui::ColorId>{ui::kColorSysSurface,
                         ui::kColorSysSurface1, ui::kColorSysSurface2,
                         ui::kColorSysSurface3, ui::kColorSysSurface4,
                         ui::kColorSysSurface5, ui::kColorSysBase,
                         ui::kColorSysBaseContainer, ui::kColorSysBaseContainerElevated,
                         ui::kColorBubbleBackground,
                         ui::kColorBubbleFooterBackground,
                         ui::kColorDialogBackground, ui::kColorMenuBackground,
                         kColorSidePanelBackground, kColorOmniboxResultsBackground,
                         kColorFindBarBackground, kColorTabHoverCardBackground})
    mixer[id] = {shade};
  // Every popup is one surface, over any window: the system's blurred
  // material is under its window (native_widget_mac.mm) and this is the veil
  // over it, so no menu, bubble or dropdown is a solid block. The menu
  // background carries the veil's alpha; a bubble takes its alpha from here
  // too (BubbleBorder::GlassPaneFill), whatever color it fills with.
  mixer[ui::kColorMenuBackground] = {PopupFill(shade)};
  // Their rows, ink and edges are the same on all of them.
  for (ui::ColorId id : std::initializer_list<ui::ColorId>{
           ui::kColorMenuItemBackgroundHighlighted,
           ui::kColorMenuItemBackgroundSelected,
           ui::kColorMenuSelectionBackground})
    mixer[id] = {PopupRowFill(shade)};
  for (ui::ColorId id : std::initializer_list<ui::ColorId>{
           ui::kColorMenuItemForeground,
           ui::kColorMenuItemForegroundHighlighted,
           ui::kColorMenuItemForegroundSelected})
    mixer[id] = {text};
  for (ui::ColorId id : std::initializer_list<ui::ColorId>{
           ui::kColorMenuItemForegroundSecondary, ui::kColorMenuIcon})
    mixer[id] = {SkColorSetA(text, 0xb8)};
  mixer[ui::kColorMenuBorder] = {GlassHairline(shade)};
  // The buttons inside a menu row (the app menu's zoom -, + and full screen)
  // are controls on the pane: a soft fill of its ink that deepens to the row
  // fill when pressed, never Chromium's solid discs on the glass.
  mixer[ui::kColorMenuButtonBackground] = {SkColorSetA(TintedInk(shade), 0x14)};
  mixer[ui::kColorMenuButtonBackgroundSelected] = {PopupRowFill(shade)};
  // A control on a pane is a soft fill of the surface's ink, as a field is,
  // never a block of the shade with an outline: a select in a popup showed as
  // a solid navy box on the glass.
  mixer[ui::kColorComboboxBackground] = {SkColorSetA(TintedInk(shade), 0x14)};
  mixer[ui::kColorComboboxBackgroundDisabled] = {
      SkColorSetA(TintedInk(shade), 0x0a)};
  mixer[ui::kColorComboboxContainerOutline] = {SK_ColorTRANSPARENT};
  // The paired buttons of a site's ask ("Block" and "Allow", and the embedded
  // and full-screen prompts) are the same soft fill in the pane's ink. The
  // stock tonal pill is a container of the accent's palette: solid navy on
  // the glass, whatever the theme.
  mixer[ui::kColorButtonBackgroundTonal] = {SkColorSetA(TintedInk(shade), 0x1f)};
  mixer[ui::kColorButtonBackgroundTonalFocused] = {SkColorSetA(TintedInk(shade), 0x2e)};
  mixer[ui::kColorButtonBackgroundTonalDisabled] = {SkColorSetA(TintedInk(shade), 0x0f)};
  mixer[ui::kColorButtonForegroundTonal] = {text};
  // Toggled controls in bubbles and the find bar (e.g. Match Case) use the
  // same soft ink fill instead of Material's tonal accent pill.
  mixer[ui::kColorSysTonalContainer] = {
      ChromeControlFill(TintedInk(shade), ChromeControlState::kEmphasized)};
  mixer[ui::kColorSysOnTonalContainer] = {text};
  // Profile / Incognito menu bubble matches Aux's unified glass popup surface.
  mixer[kColorProfileMenuBackground] = {PopupFill(shade)};
  mixer[kColorProfileMenuIdentityInfoBackground] = {
      SkColorSetA(TintedInk(shade), 0x10)};
  mixer[kColorProfileMenuIdentityInfoTitle] = {text};
  mixer[kColorProfileMenuIdentityInfoSubtitle] = {SkColorSetA(text, 0xb8)};
  // Find bar typography and button icons follow the popup surface's ink.
  mixer[kColorFindBarForeground] = {text};
  mixer[kColorFindBarMatchCount] = {SkColorSetA(text, 0x99)};
  mixer[kColorFindBarButtonIcon] = {text};
  mixer[kColorFindBarButtonIconHovered] = {text};
  mixer[kColorFindBarButtonIconDisabled] = {SkColorSetA(text, 0x61)};
  // Status bubble (hover URL preview) follows the window shade and hairline.
  mixer[kColorStatusBubbleBackgroundFrameActive] = {shade};
  mixer[kColorStatusBubbleBackgroundFrameInactive] = {shade};
  mixer[kColorStatusBubbleForegroundFrameActive] = {SkColorSetA(text, 0xd9)};
  mixer[kColorStatusBubbleForegroundFrameInactive] = {SkColorSetA(text, 0x99)};
  mixer[kColorStatusBubbleShadow] = {GlassHairline(shade)};
  // Infobars and tooltips inherit Aux's calm surface and ink instead of stock
  // Material surfaces.
  mixer[kColorInfoBarBackground] = {shade};
  mixer[kColorInfoBarForeground] = {text};
  mixer[kColorInfoBarButtonIcon] = {text};
  mixer[kColorInfoBarButtonIconHovered] = {text};
  mixer[kColorInfoBarButtonIconDisabled] = {SkColorSetA(text, 0x61)};
  mixer[kColorInfoBarContentAreaSeparator] = {SkColorSetA(text, 0x24)};
  mixer[kColorInfoBarQueuedCountPillBackground] = {
      ChromeControlFill(TintedInk(shade), ChromeControlState::kQuiet)};
  mixer[kColorInfoBarQueuedCountPillForeground] = {text};
  mixer[ui::kColorInfoBarIcon] = {text};
  mixer[ui::kColorTooltipBackground] = {shade};
  mixer[ui::kColorTooltipForeground] = {text};
  mixer[kColorNewTabPageBackground] = {shade};
  // The one action a dialog leads with ("Enable extension", "Add extension")
  // is the pane's ink with the shade's letters, as Aux's own pages draw it,
  // not a pill of the accent's palette.
  mixer[ui::kColorButtonBackgroundProminent] = {text};
  mixer[ui::kColorButtonBackgroundProminentFocused] = {
      color_utils::AlphaBlend(text, shade, static_cast<SkAlpha>(0xe0))};
  mixer[ui::kColorButtonForegroundProminent] = {shade};
  // Notices and permission prompts can span both the sidebar and the page.
  // Keep enough of the Space shade for readable text over arbitrary web
  // content. An explicit alpha also prevents a second menu tint on glass.
  mixer[ui::kColorToastBackground] = {
      GlassPopups() ? SkColorSetA(shade, 0x99) : shade};
  mixer[ui::kColorToastBackgroundProminent] = {
      GlassPopups() ? SkColorSetA(shade, 0xea) : shade};
  for (ui::ColorId id : std::initializer_list<ui::ColorId>{
           ui::kColorToastForeground, ui::kColorToastButton})
    mixer[id] = {text};
  // URL-bar actions (including Reader) use the same quiet themed well as adjacent controls.
  for (ui::ColorId id : {kColorOmniboxIconBackground, kColorOmniboxIconBackgroundTonal})
    mixer[id] = {color_utils::AlphaBlend(text, shade, static_cast<SkAlpha>(0x18))};
  for (ui::ColorId id : {kColorOmniboxIconForeground, kColorOmniboxIconForegroundTonal})
    mixer[id] = {text};
  // The address dropdown's rows take the popup row fill too. Its list is the
  // popup pane (RoundedOmniboxResultsFrame::SetListPane), so the page's hover
  // and its icon tiles use the see-through fill; the opaque one is that fill
  // laid over the shade, for a surface that is not see-through.
  mixer[kColorOmniboxResultsBackgroundHoverOverlay] = {PopupRowFill(shade)};
  mixer[kColorOmniboxResultsBackgroundHovered] = {
      color_utils::GetResultingPaintColor(PopupRowFill(shade), shade)};
  for (ui::ColorId id : std::initializer_list<ui::ColorId>{ui::kColorSeparator, ui::kColorSysDivider,
                         ui::kColorMenuSeparator, ui::kColorSysTonalOutline,
                         ui::kColorSysNeutralOutline, kColorToolbarSeparator,
                         kColorToolbarSeparatorDefault,
                         kColorSidePanelContentAreaSeparator})
    mixer[id] = {SkColorSetA(text, 0x29)};
  // The toolbar runs straight into the page, and with tabs across the top the
  // selected tab runs straight into the toolbar: no line under the strip.
  mixer[kColorToolbarContentAreaSeparator] = {SK_ColorTRANSPARENT};
  mixer[kColorToolbarTopSeparatorFrameActive] = {SK_ColorTRANSPARENT};
  mixer[kColorToolbarTopSeparatorFrameInactive] = {SK_ColorTRANSPARENT};
  // In a split the pane you're working in is plain to see; the others keep
  // the faint line.
  mixer[kColorMultiContentsViewActiveContentOutline] = {SkColorSetA(text, 0x80)};
  mixer[kColorMultiContentsViewInactiveContentOutline] = {SkColorSetA(text, 0x1a)};
  mixer[ui::kColorBubbleBorder] = {GlassHairline(shade)};
}

// Capsule's deeper surface, which its raised controls float on. Lightness alone,
// so a theme keeps its saturation instead of going muddy under black.
SkColor StyledShade(SkColor shade) {
  if (!GlassMaterial()) return shade;
  color_utils::HSL hsl;
  color_utils::SkColorToHSL(shade, &hsl);
  hsl.l *= color_utils::IsDark(shade) ? 0.58 : 0.92;
  return color_utils::HSLToSkColor(hsl, SK_AlphaOPAQUE);
}

SkColor ThemeColor(const base::DictValue& tokens, bool dark) {
  const SkColor base = BaseColor(tokens, dark);
  const auto tint = TintColor(tokens, dark);
  return tint ? ReadableTint(*tint, base, tokens.FindDouble("tintStrength").value_or(0), dark)
              : base;
}

bool Available(Profile* profile) {
  return profile && !profile->IsOffTheRecord() && profile->IsRegularProfile() &&
      profile->GetPrefs()->FindPreference(kThemeTokensPref) &&
      profile->GetPrefs()->FindPreference(kThemePresetsPref) &&
      profile->GetPrefs()->FindPreference(kSpaceThemesPref) &&
      !profile->GetPrefs()->IsManagedPreference(kThemeTokensPref) &&
      !profile->GetPrefs()->IsManagedPreference(kThemePresetsPref) &&
      !ThemeServiceFactory::GetForProfile(profile)->UsingPolicyTheme();
}

// This immutable ref-counted supplier makes the complete effective theme part
// of Chromium's existing ColorProvider cache key. No mutable global profile
// lookup is hidden in a mixer, and old providers cannot acquire new tokens.
class ThemeSupplier final : public ui::ColorProviderKey::ThemeInitializerSupplier {
 public:
  ThemeSupplier(scoped_refptr<ThemeInitializerSupplier> underlying,
                const base::DictValue& tokens)
      : ThemeInitializerSupplier(underlying ? underlying->get_theme_type()
                                           : ThemeType::kAutogenerated),
        underlying_(std::move(underlying)), tokens_(tokens.Clone()) {}
  bool Matches(const scoped_refptr<ThemeInitializerSupplier>& underlying,
               const base::DictValue& tokens) const {
    return underlying_ == underlying && tokens_ == tokens;
  }
  bool GetColor(int id, SkColor* color) const override {
    return underlying_ && underlying_->GetColor(id, color);
  }
  bool GetTint(int id, color_utils::HSL* hsl) const override {
    return underlying_ && underlying_->GetTint(id, hsl);
  }
  bool GetDisplayProperty(int id, int* value) const override {
    if (id == kAuxBackdropContrastProperty &&
        (!underlying_ || tokens_.contains("background") || tokens_.contains("tint"))) {
      *value = 1;
      return true;
    }
    return underlying_ && underlying_->GetDisplayProperty(id, value);
  }
  bool HasCustomImage(int id) const override {
    return underlying_ && underlying_->HasCustomImage(id);
  }
  void AddColorMixers(ui::ColorProvider* provider,
                     const ui::ColorProviderKey& key) const override {
    if (underlying_)
      underlying_->AddColorMixers(provider, key);
    auto& mixer = provider->AddMixer();
    const bool dark = key.color_mode == ui::ColorProviderKey::ColorMode::kDark;
    const auto* accent = AccentToken(tokens_, dark);
    const double intensity = tokens_.contains("modes")
                                 ? 1.0
                                 : tokens_.FindDouble("tintStrength").value_or(1.0);
    std::optional<SkColor> selection_accent;
    if (accent) {
      if (auto parsed = ParseColor(*accent);
          parsed && HasStrongAccent(*parsed, intensity)) {
        selection_accent = *parsed;
      }
    } else if (auto tint = TintColor(tokens_, dark);
               tint && HasStrongAccent(*tint, intensity)) {
      selection_accent = *tint;
    }
    if (tokens_.contains("background") || tokens_.contains("tint"))
      AddWindowShadeMixers(mixer, StyledShade(ThemeColor(tokens_, dark)),
                           selection_accent);
    else if (!underlying_)
      AddWindowShadeMixers(mixer, StyledShade(DefaultShade(dark)),
                           selection_accent);
    if (accent)
      mixer[ui::kColorAccent] = {*ParseColor(*accent)};
    // The floating page's edge carries the theme where there is one.
    if (GlassMaterial()) {
      mixer[kColorMultiContentsViewInactiveContentOutline] = {
          accent ? SkColorSetA(*ParseColor(*accent), dark ? 0x59 : 0x40)
                 : SkColorSetA(dark ? SK_ColorWHITE : SK_ColorBLACK, dark ? 0x1f : 0x17)};
    }
  }
 private:
  ~ThemeSupplier() override = default;
  const scoped_refptr<ThemeInitializerSupplier> underlying_;
  const base::DictValue tokens_;
};

class Editor final : public base::SupportsUserData::Data {
 public:
  explicit Editor(Profile* profile) : profile_(profile->GetWeakPtr()) {
    UpgradeRetiredPresets();
    spaces_ = profile_->GetPrefs()->GetDict(kSpaceThemesPref).Clone();
    registrar_.Init(profile_->GetPrefs());
    for (const char* pref : {kThemeTokensPref, kThemePresetsPref,
                             kSpaceThemesPref, prefs::kBrowserColorScheme}) {
      registrar_.Add(pref, PrefChangeRegistrar::NamedChangeCallback(base::BindRepeating(
                               &Editor::ExternalChange, base::Unretained(this))));
    }
    for (const char* pref : {prefs::kUserColor, prefs::kCurrentThemeID}) {
      registrar_.Add(pref, base::BindRepeating(&Editor::ExternalAccentChange,
                                              base::Unretained(this)));
    }
  }
  ~Editor() override = default;
  // The single-color presets became the Aura themes. A profile or
  // Space still on one of them moves to its successor once, before anything
  // reads it, so it keeps looking chosen rather than custom.
  void UpgradeRetiredPresets() {
    PrefService* prefs = profile_->GetPrefs();
    if (!prefs->FindPreference(kThemeTokensPref) || !prefs->FindPreference(kSpaceThemesPref))
      return;
    if (auto tokens = prefs->GetDict(kThemeTokensPref).Clone(); UpgradeRetiredPreset(tokens))
      prefs->SetDict(kThemeTokensPref, std::move(tokens));
    // Space themes sync, so the pref is only written when one actually moves.
    auto spaces = prefs->GetDict(kSpaceThemesPref).Clone();
    bool moved = false;
    for (auto [id, theme] : spaces)
      if (theme.is_dict()) moved |= UpgradeRetiredPreset(theme.GetDict());
    if (moved)
      prefs->SetDict(kSpaceThemesPref, std::move(spaces));
  }
  base::WeakPtr<Editor> GetWeakPtr() { return weak_factory_.GetWeakPtr(); }
  // Painting asks for the backdrop on every frame; it only changes when the
  // theme does, so it's computed once per Space and mode until then.
  std::optional<Backdrop>* CachedBackdrop(std::string_view space, bool dark) {
    const auto found = backdrops_.find({std::string(space), dark});
    return found == backdrops_.end() ? nullptr : &found->second;
  }
  void CacheBackdrop(std::string_view space, bool dark, std::optional<Backdrop> backdrop) {
    backdrops_[{std::string(space), dark}] = std::move(backdrop);
  }
  void InvalidateBackdrops() { backdrops_.clear(); scopes_.clear(); }
  // Effective(space), validated once per theme change rather than on every
  // color lookup: painting asks for it several times a row.
  const base::DictValue& EffectiveRef(std::string_view space = {}) const {
    return Scope(space).tokens;
  }
  // The decorated key's theme supplier for this scope, style and underlying
  // theme, kept until the theme changes.
  struct Decoration {
    base::DictValue tokens;  // Effective, plus the window style when not Standard.
    WindowStyle style;
    std::vector<std::pair<scoped_refptr<ui::ColorProviderKey::ThemeInitializerSupplier>,
                          scoped_refptr<ThemeSupplier>>> suppliers;
  };
  Decoration& Decorated(std::string_view space) {
    auto& scope = Scope(space);
    const auto style = EffectiveWindowStyle();
    if (!scope.decoration || scope.decoration->style != style) {
      auto tokens = scope.tokens.Clone();
      // The style changes every shade, so it has to change the provider's key too.
      if (style != WindowStyle::kStandard)
        tokens.Set("style", WindowStyleName(style));
      scope.decoration = Decoration{std::move(tokens), style, {}};
    }
    return *scope.decoration;
  }
  scoped_refptr<ThemeSupplier> DecoratedSupplier(
      Decoration& decoration,
      scoped_refptr<ui::ColorProviderKey::ThemeInitializerSupplier> underlying) {
    for (const auto& [from, supplier] : decoration.suppliers)
      if (from == underlying) return supplier;
    auto supplier = Supplier(underlying, decoration.tokens);
    if (decoration.suppliers.size() >= 4) decoration.suppliers.erase(decoration.suppliers.begin());
    decoration.suppliers.emplace_back(std::move(underlying), supplier);
    return supplier;
  }
  Profile* profile() const { return profile_.get(); }
  base::DictValue Saved() const {
    auto valid = Validate(profile_->GetPrefs()->GetDict(kThemeTokensPref));
    auto result = valid.has_value() ? std::move(*valid)
                                   : base::DictValue().Set("version", 1);
    // Existing Appearance controls and installed themes remain authoritative.
    // Do not replay old Aux scheme/accent copies over later native changes.
    auto* theme = ThemeServiceFactory::GetForProfile(profile_.get());
    // No color of its own: the default theme's colors, light and grain, with
    // whatever of its look the person did set (mode, grain, effect, light).
    // Nothing is written, so a saved theme is never changed and a reset
    // returns here. An installed Chromium theme or color keeps its own.
    if (!result.contains("tint") && !result.contains("background") &&
        theme->UsingDefaultTheme() && !theme->GetUserColor()) {
      for (auto [key, value] : DefaultTokens())
        if (!result.contains(key)) result.Set(key, value.Clone());
    }
    if (result.contains("scheme"))
      result.Set("scheme", SchemeName(theme->GetBrowserColorScheme()));
    // Accent is a scoped ColorProvider overlay, never a destructive native
    // ThemeService user-color write. Removing it exposes the actual current
    // profile theme, including an installed extension theme, after restart.
    return result;
  }
  std::optional<base::DictValue> SpaceSaved(std::string_view space) const {
    if (space.empty())
      return std::nullopt;
    const auto* saved =
        profile_->GetPrefs()->GetDict(kSpaceThemesPref).FindDict(space);
    if (!saved)
      return std::nullopt;
    auto valid = Validate(*saved);
    return valid.has_value()
               ? std::make_optional(WithExplicitSpaceScheme(std::move(*valid)))
               : std::nullopt;
  }
  // A Space shows its own preview or theme; without one, the profile's.
  base::DictValue Effective(std::string_view space = {}) const {
    if (!space.empty()) {
      if (preview_ && preview_scope_ == space)
        return preview_->Clone();
      if (auto saved = SpaceSaved(space))
        return std::move(*saved);
    }
    return preview_ && preview_scope_.empty() ? preview_->Clone() : Saved();
  }
  struct CachedScope {
    base::DictValue tokens;
    std::optional<Decoration> decoration;
  };
  CachedScope& Scope(std::string_view space) const {
    auto found = scopes_.find(space);
    if (found == scopes_.end())
      found = scopes_.emplace(std::string(space), CachedScope{Effective(space), std::nullopt}).first;
    return found->second;
  }
  // Clean stored presets ({id, name, tokens}) without derived preview shades.
  base::ListValue StoredPresets() const {
    base::ListValue result;
    for (const auto& value : profile_->GetPrefs()->GetList(kThemePresetsPref)) {
      if (!value.is_dict() || result.size() >= kMaxPresets)
        continue;
      const auto& preset = value.GetDict();
      const auto* name = preset.FindString("name");
      const auto* id = preset.FindString("id");
      const auto* tokens = preset.FindDict("tokens");
      if (!name || !ValidatePresetName(*name) || !id ||
          !base::Uuid::ParseLowercase(*id).is_valid() || !tokens)
        continue;
      auto valid = Validate(*tokens);
      if (valid.has_value()) {
        result.Append(base::DictValue()
                          .Set("id", *id)
                          .Set("name", *ValidatePresetName(*name))
                          .Set("tokens", std::move(*valid)));
      }
    }
    return result;
  }
  base::ListValue Presets() const {
    base::ListValue result;
    for (const auto& value : StoredPresets()) {
      const auto& preset = value.GetDict();
      const auto& tokens = *preset.FindDict("tokens");
      result.Append(base::DictValue()
                        .Set("id", *preset.FindString("id"))
                        .Set("name", *preset.FindString("name"))
                        .Set("shades", ShadesOf(tokens))
                        .Set("tokens", tokens.Clone()));
    }
    return result;
  }
  base::DictValue State() const {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_);
    auto* theme = ThemeServiceFactory::GetForProfile(profile_.get());
    return base::DictValue().Set("success", true).Set("revision", revision_)
        .Set("tokens", Saved()).Set("effectiveTokens", Effective())
        .Set("shades", ShadesOf(Saved())).Set("effectiveShades", ShadesOf(Effective()))
        .Set("presets", Presets()).Set("previewing", preview_.has_value())
        .Set("nativeScheme", static_cast<int>(theme->GetBrowserColorScheme()))
        .Set("reducedTransparency", ui::NativeTheme::GetInstanceForNativeUi()
                                        ->prefers_reduced_transparency())
        .Set("highContrast", ui::NativeTheme::GetInstanceForNativeUi()
            ->preferred_contrast() == ui::NativeTheme::PreferredContrast::kMore);
  }
  bool Matches(std::string_view owner, std::string_view revision) const {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_);
    return !writing_ && !owner.empty() && owner.size() <= 256 && revision == revision_ &&
        (owner_.empty() || owner_ == owner);
  }
  void SetPreview(std::string_view owner, base::DictValue tokens) {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_);
    scopes_.clear();
    owner_ = owner;
    preview_scope_.clear();
    preview_ = std::move(tokens);
    timer_.Start(FROM_HERE, base::Minutes(2),
                 base::BindOnce(&Editor::Expire, base::Unretained(this)));
    if (profile_)
      NotifyProfileThemeChanged(profile_.get());
  }
  // The native picker ends its own preview when it closes, and Settings'
  // document its Space preview (Cancel), so no expiry.
  void SetNativePreview(std::string_view scope, base::DictValue tokens) {
    SetScopedPreview(kNativeOwner, scope, std::move(tokens));
  }
  void SetScopedPreview(std::string_view owner, std::string_view scope,
                        base::DictValue tokens) {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_);
    scopes_.clear();
    timer_.Stop();
    owner_ = owner;
    preview_scope_ = scope;
    preview_ = std::move(tokens);
    if (profile_)
      NotifyProfileThemeChanged(profile_.get());
  }
  bool NativePreviewing() const { return preview_ && owner_ == kNativeOwner; }
  bool Previewing(std::string_view space) const { return preview_ && preview_scope_ == space; }
  void ClearPreview() {
    scopes_.clear();
    owner_.clear();
    preview_scope_.clear();
    preview_.reset();
    timer_.Stop();
  }
  // A Space's theme is not part of State(), so writing it moves no revision.
  // Writing what is already stored changes nothing at all: Organization Sync
  // re-applies every Space it knows each minute, and that ended the open
  // picker's preview and refused all its later edits.
  void WriteSpace(std::string_view space, std::optional<base::DictValue> tokens) {
    if (tokens)
      tokens = WithExplicitSpaceScheme(std::move(*tokens));
    const base::Value* stored = profile_->GetPrefs()->GetDict(kSpaceThemesPref).Find(space);
    if (tokens ? stored && stored->is_dict() && stored->GetDict() == *tokens : !stored) {
      // A removed Space shows nothing any more, so a preview in its scope
      // ends even when it had no theme stored.
      if (!tokens && Previewing(space))
        Expire();
      return;
    }
    const auto alive = weak_factory_.GetWeakPtr();
    // Only a preview of this Space is written over; another scope's stays.
    if (Previewing(space))
      ClearPreview();
    writing_ = true;
    {
      ScopedDictPrefUpdate update(profile_->GetPrefs(), kSpaceThemesPref);
      if (tokens)
        update->Set(space, std::move(*tokens));
      else
        update->Remove(space);
    }
    if (!alive)
      return;
    writing_ = false;
    spaces_ = profile_->GetPrefs()->GetDict(kSpaceThemesPref).Clone();
    Repaint();
  }
  void Expire() {
    ClearPreview();
    if (profile_)
      NotifyProfileThemeChanged(profile_.get());
  }
  bool Owns(std::string_view owner) const { return owner_ == owner; }
  void EndPreviewOf(std::string_view owner) {
    if (preview_ && Owns(owner))
      Expire();
  }
  void WriteTokens(base::DictValue tokens, bool reset = false) {
    // As for a Space: the same theme and mode again is no write, and only a
    // preview of the profile theme is written over.
    const std::string* named = tokens.FindString("scheme");
    const std::string_view chosen = reset   ? std::string_view("system")
                                    : named ? std::string_view(*named)
                                            : std::string_view();
    const bool scheme_changes =
        !chosen.empty() && chosen != SchemeName(ThemeServiceFactory::GetForProfile(profile_.get())
                                                    ->GetBrowserColorScheme());
    if (!scheme_changes && profile_->GetPrefs()->GetDict(kThemeTokensPref) == tokens)
      return;
    const auto alive = weak_factory_.GetWeakPtr();
    if (Previewing({}))
      ClearPreview();
    writing_ = true;
    if (reset) {
      // Reset clears Aux's own theme only; an installed Chromium or extension
      // theme the person chose stays. Keep canonical shared settings in sync.
      aux::shared_browser_settings::SetBrowserColorScheme(profile_.get(), "system");
    } else {
      if (const auto* scheme = tokens.FindString("scheme")) {
        aux::shared_browser_settings::SetBrowserColorScheme(profile_.get(), *scheme);
      }
      // Keep the underlying profile theme intact. DecorateColorProviderKey
      // applies this optional accent for preview and committed tokens alike.
    }
    if (!alive || !profile_)
      return;
    if (!Available(profile_.get())) {
      writing_ = false;
      return;
    }
    profile_->GetPrefs()->SetDict(kThemeTokensPref, std::move(tokens));
    if (!alive)
      return;
    writing_ = false;
    Changed();
  }
  void WritePresets(base::ListValue presets) {
    if (profile_->GetPrefs()->GetList(kThemePresetsPref) == presets)
      return;
    const auto alive = weak_factory_.GetWeakPtr();
    writing_ = true;
    profile_->GetPrefs()->SetList(kThemePresetsPref, std::move(presets));
    if (!alive)
      return;
    writing_ = false;
    revision_ = base::Uuid::GenerateRandomV4().AsLowercaseString();
  }
  scoped_refptr<ThemeSupplier> Supplier(
      scoped_refptr<ui::ColorProviderKey::ThemeInitializerSupplier> underlying,
      const base::DictValue& tokens) {
    // This editor belongs to a profile, not one window. An installed web app
    // and a normal browser may use distinct native theme suppliers; retain
    // both immutable wrappers so alternating key lookups keep stable identity.
    // The small LRU also bounds retained preview tokens and underlying themes.
    constexpr size_t kMaxCachedSuppliers = 16;
    for (size_t i = 0; i < suppliers_.size(); ++i) {
      if (suppliers_[i]->Matches(underlying, tokens)) {
        auto supplier = suppliers_[i];
        suppliers_.erase(suppliers_.begin() + i);
        suppliers_.push_back(supplier);
        return supplier;
      }
    }
    auto supplier = base::MakeRefCounted<ThemeSupplier>(std::move(underlying), tokens);
    if (suppliers_.size() == kMaxCachedSuppliers)
      suppliers_.erase(suppliers_.begin());
    suppliers_.push_back(supplier);
    return supplier;
  }
 private:
  // The profile theme or its mode changed: State() is new, and everything
  // following the profile theme repaints.
  void Changed() {
    revision_ = base::Uuid::GenerateRandomV4().AsLowercaseString();
    Repaint();
  }
  void Repaint() {
    scopes_.clear();
    if (profile_)
      NotifyProfileThemeChanged(profile_.get());
  }
  // A write from outside the editor (preference sync, Chromium's own
  // Appearance controls) ends only a preview of the scope it changed, as the
  // editor's own writes do.
  void ExternalChange(const std::string& pref) {
    InvalidateBackdrops();
    if (writing_)
      return;
    if (pref == kSpaceThemesPref) {
      ExternalSpacesChange();
    } else if (pref == kThemePresetsPref) {
      // Presets are part of State() and nothing anything shows.
      revision_ = base::Uuid::GenerateRandomV4().AsLowercaseString();
    } else {
      ExternalProfileChange();
    }
  }
  void ExternalProfileChange() {
    if (Previewing({}))
      ClearPreview();
    Changed();
  }
  void ExternalSpacesChange() {
    const auto& spaces = profile_->GetPrefs()->GetDict(kSpaceThemesPref);
    if (spaces == spaces_)
      return;
    if (preview_ && !preview_scope_.empty()) {
      const base::Value* was = spaces_.Find(preview_scope_);
      const base::Value* now = spaces.Find(preview_scope_);
      if (was ? !now || *was != *now : !!now)
        ClearPreview();
    }
    spaces_ = spaces.Clone();
    Repaint();
  }
  void ExternalAccentChange() {
    InvalidateBackdrops();
    if (writing_)
      return;
    // A later choice through Chromium's existing Appearance/theme controls
    // takes precedence. Retire only our accent override, preserving unrelated
    // Aux background/material tokens and every native theme preference.
    auto tokens = profile_->GetPrefs()->GetDict(kThemeTokensPref).Clone();
    if (const bool accent = tokens.Remove("accent"), modes = tokens.Remove("modes");
        accent || modes) {
      const auto alive = weak_factory_.GetWeakPtr();
      writing_ = true;
      profile_->GetPrefs()->SetDict(kThemeTokensPref, std::move(tokens));
      if (!alive)
        return;
      writing_ = false;
    }
    ExternalProfileChange();
  }
  const base::WeakPtr<Profile> profile_;
  std::string revision_ = base::Uuid::GenerateRandomV4().AsLowercaseString();
  std::string owner_;
  // Empty: the profile theme. Otherwise the one Space being previewed.
  std::string preview_scope_;
  std::optional<base::DictValue> preview_;
  // The Space themes as last stored, to tell which an outside write changed.
  base::DictValue spaces_;
  base::OneShotTimer timer_;
  bool writing_ = false;
  std::vector<scoped_refptr<ThemeSupplier>> suppliers_;
  // Cleared with the backdrops, by every preview, write and pref change.
  mutable std::map<std::string, CachedScope, std::less<>> scopes_;
  PrefChangeRegistrar registrar_;
  SEQUENCE_CHECKER(sequence_);
  std::map<std::pair<std::string, bool>, std::optional<Backdrop>> backdrops_;
  base::WeakPtrFactory<Editor> weak_factory_{this};
};

base::DictValue StateAfterChange(const base::WeakPtr<Editor>& editor) {
  if (!editor || !editor->profile())
    return Failure("The theme editor's profile closed before completion.");
  if (!Available(editor->profile()))
    return Failure("Theme editing is no longer available in this profile.");
  return editor->State();
}

Editor& GetEditor(Profile* profile) {
  auto* editor = static_cast<Editor*>(profile->GetUserData(&kEditorDataKey));
  if (!editor) {
    auto data = std::make_unique<Editor>(profile);
    editor = data.get();
    profile->SetUserData(&kEditorDataKey, std::move(data));
  }
  return *editor;
}

std::string Material(Profile* profile, const ui::NativeTheme* native_theme) {
  if (!Available(profile) || !native_theme)
    return "default";
  if (native_theme->preferred_contrast() == ui::NativeTheme::PreferredContrast::kMore ||
      native_theme->prefers_reduced_transparency())
    return "opaque";
  const auto& tokens = GetEditor(profile).EffectiveRef();
  const auto* material = tokens.FindString("material");
  return material ? *material : "default";
}
}  // namespace

base::DictValue GetState(Profile* profile) {
  return Available(profile) ? GetEditor(profile).State()
                            : Failure("Theme editing is unavailable in this profile.");
}

base::DictValue Preview(Profile* profile, std::string_view owner,
                        std::string_view revision, const base::DictValue& tokens) {
  if (!Available(profile))
    return Failure("Theme editing is unavailable in this profile.");
  auto& editor = GetEditor(profile);
  if (!editor.Matches(owner, revision))
    return Failure("Theme changed or another window is previewing. Reopen the editor.");
  auto valid = Validate(tokens);
  if (!valid.has_value())
    return Failure(valid.error());
  const auto alive = editor.GetWeakPtr();
  editor.SetPreview(owner, std::move(*valid));
  return StateAfterChange(alive);
}

base::DictValue Apply(Profile* profile, std::string_view owner,
                      std::string_view revision, const base::DictValue& tokens) {
  if (!Available(profile))
    return Failure("Theme editing is unavailable in this profile.");
  auto& editor = GetEditor(profile);
  if (!editor.Matches(owner, revision))
    return Failure("Theme changed or another window is previewing. Reopen the editor.");
  auto valid = Validate(tokens);
  if (!valid.has_value())
    return Failure(valid.error());
  const auto alive = editor.GetWeakPtr();
  // The caller's own preview ends with its save, whether or not the save
  // changes anything stored.
  editor.EndPreviewOf(owner);
  if (alive)
    editor.WriteTokens(std::move(*valid));
  return StateAfterChange(alive);
}

base::DictValue Cancel(Profile* profile, std::string_view owner) {
  if (!profile)
    return Failure("Theme editing is unavailable in this profile.");
  // Revocation is not a preference write. Policy/accessibility/profile changes
  // must not leave an old preview waiting to resurrect when editing returns.
  auto* editor = static_cast<Editor*>(profile->GetUserData(&kEditorDataKey));
  if (!editor)
    return GetState(profile);
  const auto alive = editor->GetWeakPtr();
  if (!owner.empty() && editor->Owns(owner))
    editor->Expire();
  return StateAfterChange(alive);
}

base::DictValue Reset(Profile* profile, std::string_view owner,
                      std::string_view revision) {
  if (!Available(profile))
    return Failure("Theme editing is unavailable in this profile.");
  auto& editor = GetEditor(profile);
  if (!editor.Matches(owner, revision))
    return Failure("Theme changed or another window is previewing. Reopen the editor.");
  const auto alive = editor.GetWeakPtr();
  editor.EndPreviewOf(owner);
  if (alive)
    editor.WriteTokens(base::DictValue().Set("version", 1), true);
  return StateAfterChange(alive);
}

SavedPreset::SavedPreset() = default;
SavedPreset::SavedPreset(std::string id, std::string name, base::DictValue tokens)
    : id(std::move(id)), name(std::move(name)), tokens(std::move(tokens)) {}
SavedPreset::SavedPreset(SavedPreset&&) = default;
SavedPreset& SavedPreset::operator=(SavedPreset&&) = default;
SavedPreset::~SavedPreset() = default;

base::DictValue SavePreset(Profile* profile, std::string_view owner,
                           std::string_view revision, std::string_view name,
                           const base::DictValue& tokens,
                           std::optional<std::string_view> replace_id,
                           std::optional<size_t> insert_index) {
  if (!Available(profile))
    return Failure("Theme editing is unavailable in this profile.");
  auto& editor = GetEditor(profile);
  if (!editor.Matches(owner, revision))
    return Failure("Theme changed or another window is previewing. Reopen the editor.");
  auto trimmed = ValidatePresetName(name);
  if (!trimmed)
    return Failure("Preset name must contain 1–64 bytes with no control characters.");
  auto valid = Validate(tokens);
  if (!valid.has_value())
    return Failure(valid.error());
  auto presets = editor.StoredPresets();
  if (replace_id) {
    bool updated = false;
    for (auto& value : presets) {
      auto& dict = value.GetDict();
      const auto* id = dict.FindString("id");
      if (id && *id == *replace_id) {
        dict.Set("name", *trimmed);
        dict.Set("tokens", std::move(*valid));
        updated = true;
        break;
      }
    }
    if (!updated) {
      if (!insert_index)
        return Failure("Saved theme could not be found.");
      auto restored_id = ValidatePresetId(*replace_id);
      if (!restored_id)
        return Failure("Saved theme could not be restored.");
      if (presets.size() >= kMaxPresets)
        return Failure("Remove a saved theme before adding another (maximum 32).");
      const size_t at = std::min(*insert_index, presets.size());
      presets.Insert(
          presets.begin() + static_cast<ptrdiff_t>(at),
          base::Value(base::DictValue()
                          .Set("id", std::move(*restored_id))
                          .Set("name", *trimmed)
                          .Set("tokens", std::move(*valid))));
    }
  } else {
    if (presets.size() >= kMaxPresets)
      return Failure("Remove a saved theme before adding another (maximum 32).");
    presets.Append(base::DictValue()
        .Set("id", base::Uuid::GenerateRandomV4().AsLowercaseString())
        .Set("name", *trimmed).Set("tokens", std::move(*valid)));
  }
  const auto alive = editor.GetWeakPtr();
  editor.WritePresets(std::move(presets));
  return StateAfterChange(alive);
}

base::DictValue DeletePreset(Profile* profile, std::string_view owner,
                             std::string_view revision, std::string_view id) {
  if (!Available(profile))
    return Failure("Theme editing is unavailable in this profile.");
  auto& editor = GetEditor(profile);
  if (!editor.Matches(owner, revision))
    return Failure("Theme changed or another window is previewing. Reopen the editor.");
  auto presets = editor.StoredPresets();
  presets.EraseIf([id](const base::Value& value) {
    const auto* saved = value.GetDict().FindString("id");
    return saved && *saved == id;
  });
  const auto alive = editor.GetWeakPtr();
  editor.WritePresets(std::move(presets));
  return StateAfterChange(alive);
}

std::vector<SavedPreset> GetSavedPresets(Profile* profile) {
  std::vector<SavedPreset> result;
  if (!Available(profile))
    return result;
  for (auto& value : GetEditor(profile).StoredPresets()) {
    auto& dict = value.GetDict();
    auto* id = dict.FindString("id");
    auto* name = dict.FindString("name");
    auto* tokens = dict.FindDict("tokens");
    if (id && name && tokens) {
      result.emplace_back(*id, *name, tokens->Clone());
    }
  }
  return result;
}

std::optional<std::string> SaveNativePreset(
    Profile* profile, std::string_view name, const base::DictValue& tokens,
    std::optional<std::string_view> replace_id) {
  if (!Available(profile))
    return std::nullopt;
  auto trimmed = ValidatePresetName(name);
  if (!trimmed)
    return std::nullopt;
  auto valid = Validate(tokens);
  if (!valid.has_value())
    return std::nullopt;
  auto& editor = GetEditor(profile);
  auto presets = editor.StoredPresets();
  std::string result_id;
  if (replace_id) {
    for (auto& value : presets) {
      auto& dict = value.GetDict();
      const auto* id = dict.FindString("id");
      if (id && *id == *replace_id) {
        dict.Set("name", *trimmed);
        dict.Set("tokens", std::move(*valid));
        result_id = *id;
        break;
      }
    }
    if (result_id.empty())
      return std::nullopt;
  } else {
    if (presets.size() >= kMaxPresets)
      return std::nullopt;
    result_id = base::Uuid::GenerateRandomV4().AsLowercaseString();
    presets.Append(base::DictValue()
                       .Set("id", result_id)
                       .Set("name", *trimmed)
                       .Set("tokens", std::move(*valid)));
  }
  editor.WritePresets(std::move(presets));
  return result_id;
}

bool RenameNativePreset(Profile* profile, std::string_view id,
                        std::string_view name) {
  if (!Available(profile))
    return false;
  auto trimmed = ValidatePresetName(name);
  if (!trimmed)
    return false;
  auto& editor = GetEditor(profile);
  auto presets = editor.StoredPresets();
  bool updated = false;
  for (auto& value : presets) {
    auto& dict = value.GetDict();
    const auto* saved = dict.FindString("id");
    if (saved && *saved == id) {
      dict.Set("name", *trimmed);
      updated = true;
      break;
    }
  }
  if (!updated)
    return false;
  editor.WritePresets(std::move(presets));
  return true;
}

bool DeleteNativePreset(Profile* profile, std::string_view id) {
  if (!Available(profile))
    return false;
  auto& editor = GetEditor(profile);
  auto presets = editor.StoredPresets();
  const size_t before = presets.size();
  presets.EraseIf([id](const base::Value& value) {
    const auto* saved = value.GetDict().FindString("id");
    return saved && *saved == id;
  });
  if (presets.size() == before)
    return false;
  editor.WritePresets(std::move(presets));
  return true;
}

bool ReplaceSyncedPresets(Profile* profile, const base::ListValue& presets) {
  if (!Available(profile) || presets.size() > kMaxPresets)
    return false;
  base::ListValue clean;
  std::set<std::string> seen;
  for (const auto& entry : presets) {
    const auto* dict = entry.GetIfDict();
    const auto* id = dict ? dict->FindString("id") : nullptr;
    const auto* name = dict ? dict->FindString("name") : nullptr;
    const auto* tokens = dict ? dict->FindDict("tokens") : nullptr;
    if (!id || !base::Uuid::ParseLowercase(*id).is_valid() || !name || !tokens)
      return false;
    auto trimmed = ValidatePresetName(*name);
    if (!trimmed)
      return false;
    auto valid = Validate(*tokens);
    if (!valid.has_value())
      return false;
    if (!seen.insert(*id).second)
      return false;
    clean.Append(base::DictValue()
                     .Set("id", *id)
                     .Set("name", *trimmed)
                     .Set("tokens", std::move(*valid)));
  }
  GetEditor(profile).WritePresets(std::move(clean));
  return true;
}

base::DictValue ExportPreset(Profile* profile, const base::DictValue& tokens) {
  if (!Available(profile))
    return Failure("Theme editing is unavailable in this profile.");
  auto valid = Validate(tokens);
  if (!valid.has_value())
    return Failure(valid.error());
  return base::DictValue().Set("success", true).Set("preset",
      base::DictValue().Set("format", "aux-theme").Set("version", 1)
          .Set("tokens", std::move(*valid)));
}

bool IsAvailable(Profile* profile) {
  return Available(profile);
}

base::DictValue GetTokens(Profile* profile, std::string_view space_id) {
  if (!Available(profile))
    return base::DictValue().Set("version", 1);
  auto& editor = GetEditor(profile);
  if (auto saved = editor.SpaceSaved(space_id))
    return std::move(*saved);
  return editor.Saved();
}

bool HasSpaceTheme(Profile* profile, std::string_view space_id) {
  // Saved only: Organization Sync exports a Space's theme when it has one,
  // and a preview counted here sent the profile theme as a theme nobody saved.
  return Available(profile) && GetEditor(profile).SpaceSaved(space_id);
}

bool PreviewTokens(Profile* profile, std::string_view space_id,
                   const base::DictValue& tokens) {
  if (!Available(profile))
    return false;
  auto valid = Validate(tokens);
  if (!valid.has_value())
    return false;
  GetEditor(profile).SetNativePreview(space_id, std::move(*valid));
  return true;
}

bool PreviewSpaceTokens(Profile* profile, std::string_view owner,
                        std::string_view space_id, const base::DictValue& tokens) {
  if (!Available(profile) || owner.empty() || owner.size() > 256 ||
      owner == kNativeOwner || space_id.empty())
    return false;
  auto valid = Validate(tokens);
  if (!valid.has_value())
    return false;
  GetEditor(profile).SetScopedPreview(owner, space_id, std::move(*valid));
  return true;
}

void EndPreview(Profile* profile) {
  auto* editor = profile ? static_cast<Editor*>(profile->GetUserData(&kEditorDataKey))
                         : nullptr;
  if (editor && editor->NativePreviewing())
    editor->Expire();
}

void EndPreview(Profile* profile, std::string_view scope) {
  if (IsPreviewing(profile, scope))
    EndPreview(profile);
}

void EndPreviewLater(Profile* profile) {
  auto* editor = static_cast<Editor*>(profile->GetUserData(&kEditorDataKey));
  if (!editor || !editor->NativePreviewing())
    return;
  editor->ClearPreview();
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(
                     [](base::WeakPtr<Editor> editor) {
                       if (editor && editor->profile())
                         NotifyProfileThemeChanged(editor->profile());
                     },
                     editor->GetWeakPtr()));
}

bool IsPreviewing(Profile* profile, std::string_view scope) {
  auto* editor = profile ? static_cast<Editor*>(profile->GetUserData(&kEditorDataKey))
                         : nullptr;
  return editor && editor->Previewing(scope);
}

bool CanSaveTokens(Profile* profile,
                   const std::optional<base::DictValue>& tokens) {
  if (!Available(profile))
    return false;
  return !tokens || Validate(*tokens).has_value();
}

bool SaveTokens(Profile* profile, std::string_view space_id,
                std::optional<base::DictValue> tokens) {
  if (!Available(profile))
    return false;
  if (tokens) {
    auto valid = Validate(*tokens);
    if (!valid.has_value())
      return false;
    tokens = std::move(*valid);
  }
  auto& editor = GetEditor(profile);
  if (!space_id.empty())
    editor.WriteSpace(space_id, std::move(tokens));
  else if (tokens)
    editor.WriteTokens(std::move(*tokens));
  else
    editor.WriteTokens(base::DictValue().Set("version", 1), /*reset=*/true);
  return true;
}

std::optional<SkColor> SpaceColor(Profile* profile, std::string_view space_id) {
  if (!Available(profile))
    return std::nullopt;
  const auto& tokens = GetEditor(profile).EffectiveRef(space_id);
  const auto* tint = tokens.FindString("tint");
  if (!tint || tokens.FindDouble("tintStrength").value_or(0) <= 0)
    return std::nullopt;
  return ParseColor(*tint);
}

void RegisterLocalStatePrefs(PrefRegistrySimple* registry) {
  registry->RegisterIntegerPref(kAppIconPref, 0);
  registry->RegisterStringPref(kWindowStylePref, "standard");
  registry->RegisterIntegerPref(kFrostedSidebarOpacityPref,
                                kDefaultFrostedSidebarOpacity);
}

int GetFrostedSidebarOpacity() {
  const auto* prefs = g_browser_process->local_state();
  return std::clamp(prefs->GetInteger(kFrostedSidebarOpacityPref), 0,
                    kMaxFrostedSidebarOpacity);
}

std::optional<WindowStyle> ParseWindowStyle(std::string_view name) {
  for (auto style : {WindowStyle::kStandard, WindowStyle::kGlass,
                     WindowStyle::kStandardCapsule, WindowStyle::kGlassCapsule}) {
    if (name == WindowStyleName(style)) {
      return style;
    }
  }
  // Older versions derived Capsule's depth from the saved transparency choice.
  if (name == "capsule") {
    return WindowStyleFor(extensions::ReadAuxWindowVibrancyEnabled(), true);
  }
  return std::nullopt;
}

WindowStyle GetWindowStyle() {
  if (!g_window_style) {
    auto* prefs = g_browser_process->local_state();
    const std::string& saved = prefs->GetString(kWindowStylePref);
    g_window_style = ParseWindowStyle(saved).value_or(WindowStyle::kStandard);
    if (saved == "capsule") {
      prefs->SetString(kWindowStylePref, WindowStyleName(*g_window_style));
    }
  }
  return *g_window_style;
}

WindowStyle EffectiveWindowStyle() {
  return g_preview_window_style.value_or(GetWindowStyle());
}

uint64_t PreviewWindowStyle(WindowStyle style) {
  g_preview_window_style = style;
  return ++g_window_style_preview_token;
}

bool ClearWindowStylePreview(uint64_t token) {
  if (!g_preview_window_style || g_window_style_preview_token != token) {
    return false;
  }
  g_preview_window_style.reset();
  ++g_window_style_preview_token;
  return true;
}

uint64_t WindowStylePreviewToken() {
  return g_preview_window_style ? g_window_style_preview_token : 0;
}

void SetWindowStyle(WindowStyle style) {
  const bool changed = GetWindowStyle() != style;
  g_window_style = style;
  if (g_preview_window_style.has_value()) {
    g_preview_window_style.reset();
    ++g_window_style_preview_token;
  }
  if (changed) {
    ++g_window_style_revision;
  }
  g_browser_process->local_state()->SetString(kWindowStylePref,
                                              WindowStyleName(style));
}

uint64_t WindowStyleRevision() { return g_window_style_revision; }
uint64_t WindowMaterialRevision() { return g_window_material_revision; }

int GetWindowMaterial() {
  if (!g_window_material) g_window_material = extensions::ReadAuxWindowVibrancyEnabled();
  if (!g_window_frosted) g_window_frosted = extensions::ReadAuxWindowFrosted();
  return !*g_window_material ? 0 : *g_window_frosted ? 2 : 1;
}

int EffectiveWindowMaterial() {
  return g_preview_window_material.value_or(GetWindowMaterial());
}

uint64_t PreviewWindowMaterial(int material) {
  material = std::clamp(material, 0, 2);
  g_preview_window_material = material;
#if BUILDFLAG(IS_MAC)
  views::SetWindowMaterialPreview(material != 0, material == 2);
#endif
  return ++g_window_material_preview_token;
}

bool ClearWindowMaterialPreview(uint64_t token) {
  if (!g_preview_window_material || g_window_material_preview_token != token) {
    return false;
  }
  g_preview_window_material.reset();
  ++g_window_material_preview_token;
#if BUILDFLAG(IS_MAC)
  views::SetWindowMaterialPreview(std::nullopt, std::nullopt);
#endif
  return true;
}

uint64_t WindowMaterialPreviewToken() {
  return g_preview_window_material ? g_window_material_preview_token : 0;
}

const char* WindowStyleName(WindowStyle style) {
  switch (style) {
    case WindowStyle::kStandard: return "standard";
    case WindowStyle::kGlass: return "glass";
    case WindowStyle::kStandardCapsule: return "standard-capsule";
    case WindowStyle::kGlassCapsule: return "glass-capsule";
  }
}

WindowStyle WindowStyleFor(bool glass, bool capsule) {
  if (glass) {
    return capsule ? WindowStyle::kGlassCapsule : WindowStyle::kGlass;
  }
  return capsule ? WindowStyle::kStandardCapsule : WindowStyle::kStandard;
}

bool CapsuleStyle() {
  const auto style = EffectiveWindowStyle();
  return style == WindowStyle::kStandardCapsule ||
         style == WindowStyle::kGlassCapsule;
}

int FieldCorner(bool compact) {
  if (CapsuleStyle())
    return compact ? 22 : 26;
  return compact ? 14 : 16;
}

bool GlassMaterial() {
  const auto style = EffectiveWindowStyle();
  return style == WindowStyle::kGlass || style == WindowStyle::kGlassCapsule;
}

bool ChosenDark(Profile* profile) {
  switch (ThemeServiceFactory::GetForProfile(profile)->GetBrowserColorScheme()) {
    case ThemeService::BrowserColorScheme::kLight: return false;
    case ThemeService::BrowserColorScheme::kDark: return true;
    case ThemeService::BrowserColorScheme::kSystem: break;
  }
  return ui::NativeTheme::GetInstanceForNativeUi()->GetColorProviderKey(nullptr).color_mode ==
         ui::ColorProviderKey::ColorMode::kDark;
}

bool SpaceDark(Profile* profile, std::string_view space_id) {
  if (profile && Available(profile)) {
    const auto& tokens = GetEditor(profile).EffectiveRef(space_id);
    if (const auto* scheme = tokens.FindString("scheme")) {
      if (*scheme != "system") return *scheme == "dark";
      return ui::NativeTheme::GetInstanceForNativeUi()->GetColorProviderKey(nullptr).color_mode ==
             ui::ColorProviderKey::ColorMode::kDark;
    }
  }
  return profile && ChosenDark(profile);
}

SkColor TintedInk(SkColor surface) {
  color_utils::HSL hsl;
  color_utils::SkColorToHSL(surface, &hsl);
  const bool dark = color_utils::IsDark(surface);
  hsl.l = dark ? 0.88 : 0.14;
  hsl.s = std::min(1.0, hsl.s * 1.4);
  return color_utils::HSLToSkColor(hsl, SK_AlphaOPAQUE);
}

bool HasStrongAccent(SkColor color, double intensity) {
  color_utils::HSL hsl;
  color_utils::SkColorToHSL(color, &hsl);
  return hsl.s >= 0.25 && intensity >= 0.1;
}

SkColor SelectionHighlight(SkColor shade, std::optional<SkColor> accent) {
  const bool dark = color_utils::IsDark(shade);
  const SkColor field_text = color_utils::GetColorWithMaxContrast(shade);
  const SkColor sel_text = dark ? SK_ColorWHITE : SK_ColorBLACK;
  const SkColor ink = TintedInk(shade);
  const SkColor loc_bg =
      color_utils::AlphaBlend(field_text, shade, static_cast<SkAlpha>(0x14));
  const SkColor loc_hover =
      color_utils::AlphaBlend(field_text, shade, static_cast<SkAlpha>(0x1f));
  const SkColor active_field = color_utils::GetResultingPaintColor(
      ChromeControlFill(ink, ChromeControlState::kActive), shade);
  const std::array<SkColor, 4> fields = {shade, loc_bg, loc_hover, active_field};

  // Prefer the Space accent only when it carries enough saturation and moves
  // in the mode-fixed highlight direction (lighter in dark mode, darker in
  // light mode); neutral or wrong-direction colors fall back to TintedInk.
  const float active_lum = color_utils::GetRelativeLuminance(active_field);
  SkColor source = ink;
  if (accent && HasStrongAccent(*accent)) {
    const float accent_lum = color_utils::GetRelativeLuminance(*accent);
    if ((dark && accent_lum > active_lum) || (!dark && accent_lum < active_lum)) {
      source = *accent;
    }
  }

  auto search_direction = [&](SkColor target, bool want_lighter)
      -> std::optional<std::pair<SkColor, float>> {
    std::optional<std::pair<SkColor, float>> best;
    for (int alpha = 0x20; alpha <= 0xFA; alpha += 2) {
      const SkColor candidate =
          color_utils::AlphaBlend(target, shade, static_cast<SkAlpha>(alpha));
      if (color_utils::GetContrastRatio(sel_text, candidate) < 7.0f) {
        continue;
      }
      const float cand_lum = color_utils::GetRelativeLuminance(candidate);
      bool direction_ok = true;
      float min_sep = 21.0f;
      for (SkColor field : fields) {
        const float field_lum = color_utils::GetRelativeLuminance(field);
        if (want_lighter ? (cand_lum <= field_lum) : (cand_lum >= field_lum)) {
          direction_ok = false;
          break;
        }
        min_sep = std::min(min_sep, color_utils::GetContrastRatio(candidate, field));
      }
      if (!direction_ok) {
        continue;
      }
      if (min_sep >= 1.45f) {
        return std::make_pair(candidate, min_sep);
      }
      if (!best || min_sep > best->second) {
        best = std::make_pair(candidate, min_sep);
      }
    }
    return best;
  };

  if (auto best = search_direction(source, dark); best && best->second >= 1.45f) {
    return best->first;
  }
  if (source != ink) {
    if (auto fallback = search_direction(ink, dark);
        fallback && fallback->second >= 1.45f) {
      return fallback->first;
    }
  }
  // Custom colors pushed close to ReadableTint's 7:1 luminance wall (e.g.
  // dark #FFFFFF/#FF0000 or light #000000/#FF0000) have too little headroom
  // left in the mode direction to clear both >= 7:1 text and >= 1.45 field
  // separation; step in the higher-contrast opposite direction instead.
  if (auto opposite =
          search_direction(dark ? SK_ColorBLACK : SK_ColorWHITE, !dark);
      opposite && opposite->second >= 1.45f) {
    return opposite->first;
  }
  if (auto best = search_direction(ink, dark)) {
    return best->first;
  }
  return shade;
}

SkColor ChromeControlFill(SkColor ink, ChromeControlState state) {
  switch (state) {
    case ChromeControlState::kQuiet:
      return SkColorSetA(ink, 0x12);
    case ChromeControlState::kEmphasized:
      return SkColorSetA(ink, 0x1d);
    case ChromeControlState::kActive:
      return SkColorSetA(ink, 0x2b);
  }
}

SkColor FrameShade(Profile* profile, std::string_view space_id, bool dark) {
  const auto themed = profile ? GetThemeColor(profile, space_id, dark) : std::nullopt;
  return StyledShade(themed.value_or(DefaultShade(dark)));
}

SkColor PagePanelShade(Profile* profile, std::string_view space_id, bool dark) {
  if (!GlassMaterial()) {
    const auto themed = profile ? GetThemeColor(profile, space_id, dark) : std::nullopt;
    return themed.value_or(DefaultShade(dark));
  }
  // The frame's own shade: page and frame are one surface, not a step apart.
  return FrameShade(profile, space_id, dark);
}

SkColor GlassHairline(SkColor surface) {
  return SkColorSetA(TintedInk(surface), color_utils::IsDark(surface) ? 0x24 : 0x1c);
}

SkColor DefaultShade(bool dark) {
  return dark ? kDefaultDarkShade : kDefaultLightShade;
}

SkColor IncognitoShade() {
  return kIncognitoShade;
}

base::DictValue IncognitoTokens() {
  // Deep obsidian ground with a subtle cool graphite-slate Aura glow rising
  // from the bottom center and fine grain: unmistakably Aux and unmistakably
  // private, without inheriting the regular profile's Space theme.
  const auto rendering = [](const char* ground, SkColor accent) {
    return base::DictValue()
        .Set("colors", base::ListValue().Append(ground).Append("#5B5E78"))
        .Set("accent", base::StringPrintf("#%02X%02X%02X", SkColorGetR(accent),
                                          SkColorGetG(accent), SkColorGetB(accent)));
  };
  return base::DictValue()
      .Set("version", 1)
      .Set("tint", "#111114")
      .Set("tintStrength", 1.0)
      .Set("colors", base::ListValue().Append("#111114").Append("#5B5E78"))
      .Set("modes", base::DictValue()
                        .Set("for", "#111114")
                        .Set("light", rendering("#111114", kDefaultDarkAccent))
                        .Set("dark", rendering("#111114", kDefaultDarkAccent)))
      .Set("grain", 0.06)
      .Set("aura", base::DictValue()
                       .Set("origin", "center")
                       .Set("height", 0.48)
                       .Set("spread", 0.95)
                       .Set("glow", 0.28)
                       .Set("rim", true));
}

base::DictValue DefaultTokens() {
  // A designed theme: the owner's near-black ground in the dark, a near-white
  // one in the light, and the same blue light rising in both. Each mode keeps
  // Aux's neutral ink accent, so nothing in a default window turns blue.
  const auto rendering = [](const char* ground, SkColor accent) {
    return base::DictValue()
        .Set("colors", base::ListValue().Append(ground).Append("#8BA8DE"))
        .Set("accent", base::StringPrintf("#%02X%02X%02X", SkColorGetR(accent),
                                          SkColorGetG(accent), SkColorGetB(accent)));
  };
  return base::DictValue()
      .Set("version", 1)
      .Set("tint", "#0C0C0C")
      .Set("tintStrength", 1.0)
      .Set("colors", base::ListValue().Append("#0C0C0C").Append("#8BA8DE"))
      .Set("modes", base::DictValue()
                        .Set("for", "#0C0C0C")
                        .Set("light", rendering("#F7F7F8", kDefaultLightAccent))
                        .Set("dark", rendering("#0C0C0C", kDefaultDarkAccent)))
      .Set("grain", 0.08)
      .Set("aura", base::DictValue()
                       .Set("origin", "center")
                       .Set("height", 0.53)
                       .Set("spread", 1.0)
                       .Set("glow", 0.36)
                       .Set("rim", true));
}

bool IsDefaultColors(const base::DictValue& tokens) {
  const auto defaults = DefaultTokens();
  const auto* tint = tokens.FindString("tint");
  const auto* colors = tokens.FindList("colors");
  const auto* modes = tokens.FindDict("modes");
  return tint && *tint == *defaults.FindString("tint") && colors &&
         *colors == *defaults.FindList("colors") && modes &&
         *modes == *defaults.FindDict("modes") && !tokens.contains("background");
}

// The light an Aura theme rises from its ground, as bright as it can be while
// the sidebar's own text over it keeps 4.5:1 (WCAG AA): the ground keeps 7:1,
// so the glow can be the theme's real color instead of a washed one.
SkColor GlowTint(SkColor glow, SkColor ground, bool dark) {
  const SkColor text = dark ? SK_ColorWHITE : 0xff202124u;
  for (double alpha = 1.0; alpha > 0; alpha -= 0.03) {
    const SkColor color =
        color_utils::AlphaBlend(glow, ground, static_cast<SkAlpha>(alpha * 255));
    if (color_utils::GetContrastRatio(text, color) >= 4.5f)
      return color;
  }
  return ground;
}

std::vector<SkColor> WindowShades(const base::DictValue& tokens, bool dark) {
  const double strength = tokens.FindDouble("tintStrength").value_or(0);
  std::vector<SkColor> shades;
  for (SkColor stop : TintStops(tokens, dark)) {
    shades.push_back(shades.empty()
        ? ReadableTint(stop, BaseColor(tokens, dark), strength, dark)
        : GlowTint(color_utils::AlphaBlend(stop, shades.front(),
                                           static_cast<SkAlpha>(strength * 255)),
                   shades.front(), dark));
  }
  if (shades.empty())
    shades.push_back(tokens.contains("background") ? ThemeColor(tokens, dark)
                                                   : DefaultShade(dark));
  return shades;
}

SkColor AccentColor(const base::DictValue& tokens, bool dark) {
  if (const auto* accent = AccentToken(tokens, dark))
    return *ParseColor(*accent);
  return dark ? kDefaultDarkAccent : kDefaultLightAccent;
}

base::DictValue ShadesOf(const base::DictValue& tokens) {
  base::DictValue shades;
  for (const bool dark : {false, true}) {
    base::ListValue list;
    for (SkColor color : ShownShades(tokens, dark))
      list.Append(base::StringPrintf("#%02X%02X%02X", SkColorGetR(color), SkColorGetG(color),
                                     SkColorGetB(color)));
    shades.Set(dark ? "dark" : "light", std::move(list));
  }
  return shades;
}

bool IsFlat(const base::DictValue& tokens) {
  const auto* effect = tokens.FindString("effect");
  return effect && *effect == "flat";
}

std::vector<SkColor> ShownShades(const base::DictValue& tokens, bool dark) {
  auto shades = WindowShades(tokens, dark);
  if (IsFlat(tokens))
    shades.resize(1);
  return shades;
}

Aura AuraOf(const base::DictValue& tokens) {
  Aura result;
  const auto* aura = tokens.FindDict("aura");
  if (!aura)
    return result;
  result.height = aura->FindDouble("height").value_or(result.height);
  result.spread = aura->FindDouble("spread").value_or(result.spread);
  result.glow = aura->FindDouble("glow").value_or(result.glow);
  result.rim = aura->FindBool("rim").value_or(result.rim);
  if (const auto* origin = aura->FindString("origin"))
    result.origin = *origin == "center"     ? Aura::Origin::kCenter
                    : *origin == "trailing" ? Aura::Origin::kTrailing
                                            : Aura::Origin::kLeading;
  return result;
}

std::optional<Backdrop> ComputeBackdrop(const base::DictValue& tokens, bool dark);

const std::optional<Backdrop>& IncognitoBackdrop() {
  static const base::NoDestructor<std::optional<Backdrop>> backdrop(
      ComputeBackdrop(IncognitoTokens(), /*dark=*/true));
  return *backdrop;
}

scoped_refptr<ThemeSupplier> IncognitoSupplier(WindowStyle style) {
  static base::NoDestructor<std::array<scoped_refptr<ThemeSupplier>, 4>> cache;
  const size_t index = static_cast<size_t>(style);
  CHECK_LT(index, cache->size());
  if (!(*cache)[index]) {
    auto tokens = IncognitoTokens();
    if (style != WindowStyle::kStandard)
      tokens.Set("style", WindowStyleName(style));
    (*cache)[index] = base::MakeRefCounted<ThemeSupplier>(nullptr, tokens);
  }
  return (*cache)[index];
}

std::optional<Backdrop> GetBackdrop(Profile* profile, std::string_view space_id,
                                    bool dark) {
  if (profile && profile->IsIncognitoProfile())
    return IncognitoBackdrop();
  if (!Available(profile))
    return std::nullopt;
  auto& editor = GetEditor(profile);
  if (auto* cached = editor.CachedBackdrop(space_id, dark)) return *cached;
  auto backdrop = ComputeBackdrop(editor.EffectiveRef(space_id), dark);
  editor.CacheBackdrop(space_id, dark, backdrop);
  return backdrop;
}

std::optional<Backdrop> ComputeBackdrop(const base::DictValue& tokens, bool dark) {
  Backdrop backdrop;
  backdrop.grain = static_cast<float>(tokens.FindDouble("grain").value_or(0));
  // The ground and the Aura light rising from it, each held to its text. A
  // flat theme is its ground alone.
  if (const auto shades = ShownShades(tokens, dark); shades.size() > 1)
    backdrop.colors = shades;
  backdrop.aura = AuraOf(tokens);
  if (backdrop.colors.empty() && backdrop.grain <= 0)
    return std::nullopt;
  return backdrop;
}

std::optional<SkColor> GetThemeColor(Profile* profile, std::string_view space_id,
                                     bool dark) {
  if (profile && profile->IsIncognitoProfile())
    return kIncognitoShade;
  if (!Available(profile))
    return std::nullopt;
  const auto& tokens = GetEditor(profile).EffectiveRef(space_id);
  if (!tokens.contains("tint") && !tokens.contains("background"))
    return std::nullopt;
  return ThemeColor(tokens, dark);
}

std::optional<SkColor> GetPageAccent(Profile* profile, std::string_view space_id,
                                     bool dark) {
  if (!Available(profile))
    return std::nullopt;
  const auto& tokens = GetEditor(profile).EffectiveRef(space_id);
  // A saved color theme keeps Aux's pages as they were; a designed theme and
  // the default bring their own accent.
  if (tokens.contains("tint") && !tokens.contains("modes"))
    return std::nullopt;
  return AccentColor(tokens, dark);
}

void AddDefaultColorMixers(ui::ColorProvider* provider, const ui::ColorProviderKey& key) {
  if (key.contrast_mode != ui::ColorProviderKey::ContrastMode::kNormal ||
      key.forced_colors != ui::ColorProviderKey::ForcedColors::kNone)
    return;
  const bool dark = key.color_mode == ui::ColorProviderKey::ColorMode::kDark;
  auto& mixer = provider->AddMixer();
  AddWindowShadeMixers(mixer, StyledShade(DefaultShade(dark)));
  // With no theme chosen, native controls (prominent buttons, focus rings,
  // checkboxes) take Aux's ink accent, not the system's color.
  if (!key.user_color) {
    const SkColor ink = dark ? kDefaultDarkAccent : kDefaultLightAccent;
    mixer[ui::kColorAccent] = {ink};
    mixer[ui::kColorSysPrimary] = {ink};
    mixer[ui::kColorSysOnPrimary] = {color_utils::GetColorWithMaxContrast(ink)};
  }
}

ui::ColorProviderKey DecorateColorProviderKey(
    const Profile* profile, ui::ColorProviderKey key,
    std::string_view space_id) {
  auto* mutable_profile = const_cast<Profile*>(profile);
  if (key.contrast_mode != ui::ColorProviderKey::ContrastMode::kNormal ||
      key.forced_colors != ui::ColorProviderKey::ForcedColors::kNone)
    return key;
  if (mutable_profile && mutable_profile->IsIncognitoProfile()) {
    key.color_mode = ui::ColorProviderKey::ColorMode::kDark;
    key.user_color = kDefaultDarkAccent;
    key.user_color_source = ui::ColorProviderKey::UserColorSource::kGrayscale;
    key.custom_theme = IncognitoSupplier(EffectiveWindowStyle());
    return key;
  }
  if (!Available(mutable_profile))
    return key;
  auto& editor = GetEditor(mutable_profile);
  auto& decoration = editor.Decorated(space_id);
  const auto& tokens = decoration.tokens;
  if (const auto* scheme = tokens.FindString("scheme")) {
    key.color_mode = *scheme == "system"
        ? ui::NativeTheme::GetInstanceForNativeUi()->GetColorProviderKey(nullptr).color_mode
        : *scheme == "dark" ? ui::ColorProviderKey::ColorMode::kDark
                             : ui::ColorProviderKey::ColorMode::kLight;
  }
  const bool dark = key.color_mode == ui::ColorProviderKey::ColorMode::kDark;
  if (const auto* accent = AccentToken(tokens, dark)) {
    key.user_color = ParseColor(*accent);
    key.user_color_source = ui::ColorProviderKey::UserColorSource::kAccent;
  } else if (!key.custom_theme &&
             key.user_color_source == ui::ColorProviderKey::UserColorSource::kBaseline) {
    key.user_color = AccentColor(tokens, dark);
    key.user_color_source = ui::ColorProviderKey::UserColorSource::kAccent;
  }
  if (tokens.contains("accent") || tokens.contains("background") || tokens.contains("tint") ||
      tokens.contains("style"))
    key.custom_theme = editor.DecoratedSupplier(decoration, key.custom_theme);
  return key;
}

float MaterialOpacity(Profile* profile, const ui::NativeTheme* native_theme,
                      float original) {
  // Never turn an opaque native surface into glass or change invisible cutouts.
  if (original <= 0 || original >= 1)
    return original;
  const std::string material = Material(profile, native_theme);
  if (material == "opaque") return 1;
  if (material == "clear") return std::clamp(original * 0.75f, 0.1f, 1.0f);
  if (material == "soft") return std::clamp(original * 1.2f, 0.1f, 1.0f);
  return original;
}

float MaterialBlurRadius(Profile* profile, const ui::NativeTheme* native_theme,
                         float original) {
  const std::string material = Material(profile, native_theme);
  if (material == "opaque") return 0;
  if (material == "clear") return original * 0.6f;
  if (material == "soft") return original * 1.4f;
  return original;
}

bool HasBackgroundOverride(Profile* profile, std::string_view space_id) {
  if (profile && profile->IsIncognitoProfile()) return true;
  if (!Available(profile)) return false;
  const auto& tokens = GetEditor(profile).EffectiveRef(space_id);
  return tokens.contains("background") || tokens.contains("tint");
}

float GlassVeilOpacity() {
  // Frosted is Liquid Glass alone: its blur and its own faint neutral tint are
  // the whole surface, one material from edge to edge, so Aux lays no shade of
  // its own over any part of the window. This keeps the tint
  // uniform across the window.
  if (FrostedWindow()) return 0.0f;
  return GlassMaterial() ? 0.92f : 0.74f;
}

float GlassSurfaceOpacity() {
  // Standard is one even surface over the glass, sidebar, edge and Aux's pages
  // alike, dense enough that a light window behind doesn't wash it out.
  return FrostedWindow() ? 0.0f : GlassMaterial() ? 0.92f : GlassVeilOpacity();
}

float GlassSidebarSurfaceOpacity() {
  return FrostedWindow() ? 0.0f
                         : static_cast<float>(GetFrostedSidebarOpacity()) /
                               kMaxFrostedSidebarOpacity;
}

float GlassPanelOpacity() {
  // A window of its own that is read at length (the setup window) keeps a
  // readable shade even when browser windows are bare glass.
  return FrostedWindow() ? 0.74f : GlassVeilOpacity();
}

float GlassPopupOpacity() {
  // The popped-out sidebar is a soft pane of the window's material. In a
  // frosted window that is a light shade over the glass and the blur its
  // window gets. In transparent mode, the pane is
  // a little thinner than the
  // window's veil, as the pages' own panes are (styles/colors.css), so it is
  // not the darkest thing in the window.
  return FrostedWindow() ? 0.5f : std::min(GlassVeilOpacity(), 0.64f);
}

bool GlassPopups() {
#if BUILDFLAG(IS_MAC)
  // The same answer the window bridge gives when it puts the material under a
  // popup, so a fill is never see-through with nothing blurred behind it.
  return views::PopupGlassAvailable();
#else
  return false;
#endif
}

float PopupVeilOpacity() {
  return GlassPopups() ? kPopupVeil : 1.0f;
}

SkColor PopupFill(SkColor shade) {
  return SkColorSetA(shade, static_cast<SkAlpha>(PopupVeilOpacity() * 255));
}

SkColor PopupRowFill(SkColor shade, bool pressed) {
  return SkColorSetA(TintedInk(shade), pressed ? 0x29 : 0x1f);
}

bool GlassWindow() {
  const int material = EffectiveWindowMaterial();
  const auto* theme = ui::NativeTheme::GetInstanceForNativeUi();
  return material != 0 && !theme->prefers_reduced_transparency() &&
         theme->preferred_contrast() != ui::NativeTheme::PreferredContrast::kMore;
}

bool FrostedWindow() {
  return EffectiveWindowMaterial() == 2 && GlassWindow();
}

bool GlassWindow(const views::Widget* window) {
#if BUILDFLAG(IS_MAC)
  if (window && views::InFullscreenSpace(*window)) {
    return false;
  }
#endif
  return GlassWindow();
}

bool FrostedWindow(const views::Widget* window) {
  return FrostedWindow() && GlassWindow(window);
}

void NoteWindowMaterial(bool transparent, bool frosted) {
  const bool next_frosted = transparent && frosted;
  if (g_window_material != transparent || g_window_frosted != next_frosted) {
    ++g_window_material_revision;
  }
  g_window_material = transparent;
  g_window_frosted = next_frosted;
  if (g_preview_window_material.has_value()) {
    g_preview_window_material.reset();
    ++g_window_material_preview_token;
  }
#if BUILDFLAG(IS_MAC)
  views::SetWindowMaterialPreview(std::nullopt, std::nullopt);
#endif
}

SkColor SidebarForeground(const ui::ColorProviderKey& key,
                          const ui::ColorProvider* provider, SkColor original) {
  int enabled = 0;
  if (!provider ||
      key.contrast_mode != ui::ColorProviderKey::ContrastMode::kNormal ||
      key.forced_colors != ui::ColorProviderKey::ForcedColors::kNone ||
      (key.custom_theme &&
       (!key.custom_theme->GetDisplayProperty(kAuxBackdropContrastProperty, &enabled) ||
        enabled != 1)))
    return original;
  const SkColor shade = provider->GetColor(ui::kColorFrameActive);
  const SkColor foreground = color_utils::GetColorWithMaxContrast(shade);
  // Over glass, hold contrast against the worst window that can sit behind it.
  const SkColor background =
      GlassWindow() ? color_utils::AlphaBlend(shade,
                                              color_utils::IsDark(shade) ? SK_ColorWHITE : SK_ColorBLACK,
                                              static_cast<SkAlpha>(GlassVeilOpacity() * 255))
                    : shade;
  int alpha = SkColorGetA(original);
  // The hover fills and dividers keep their low opacity. Text and
  // glyph opacity increases only as needed for readable custom colors.
  if (alpha >= 0x70) {
    while (alpha < 255 && color_utils::GetContrastRatio(
        color_utils::AlphaBlend(foreground, background, static_cast<SkAlpha>(alpha)),
        background) < 4.5f)
      alpha = std::min(255, alpha + 8);
  }
  return SkColorSetA(foreground, alpha);
}

void NotifyProfileThemeChanged(Profile* profile) {
  GetEditor(profile).InvalidateBackdrops();
  ThemeServiceFactory::GetForProfile(profile)->NotifyThemeChanged();
}
}  // namespace aux_theme
