// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/themes/aux_theme_presets.h"

#include <string>

#include "base/no_destructor.h"
#include "base/strings/stringprintf.h"
#include "chrome/grit/generated_resources.h"

namespace aux_theme {
namespace {

std::string Hex(SkColor color) {
  return base::StringPrintf("#%02X%02X%02X", SkColorGetR(color), SkColorGetG(color),
                            SkColorGetB(color));
}

constexpr SkColor Rgb(uint32_t value) {
  return SK_ColorBLACK | value;
}

Preset::Rendering Mode(uint32_t ground, uint32_t halo, uint32_t core, uint32_t accent) {
  return {{Rgb(ground), Rgb(halo), Rgb(core)}, Rgb(accent)};
}

base::DictValue Modes(SkColor swatch, const Preset::Rendering& light,
                      const Preset::Rendering& dark) {
  const auto rendering = [](const Preset::Rendering& mode) {
    base::ListValue shades;
    for (SkColor color : mode.shades) shades.Append(Hex(color));
    return base::DictValue().Set("colors", std::move(shades)).Set("accent", Hex(mode.accent));
  };
  return base::DictValue().Set("for", Hex(swatch)).Set("light", rendering(light))
      .Set("dark", rendering(dark));
}

// The original single-color presets, each with the Aura
// theme that replaces it: swatch, light shade and accent, dark shade and accent.
struct Retired {
  uint32_t swatch, light, light_accent, dark, dark_accent;
  size_t successor;
};
constexpr Retired kRetired[] = {
    {0x5B6270, 0xE8E9EC, 0x4B5160, 0x22252B, 0xAEB6C4, 0},  // Graphite: Graphite
    {0x1F7AE0, 0xCFE4F7, 0x125FA8, 0x10263F, 0x6DABDD, 2},  // Ocean: Tide
    {0x2BB89A, 0xCFEFE1, 0x00695A, 0x0C2B26, 0x6EF2B8, 7},  // Aurora: Glacier
    {0x5E8F5A, 0xE2ECD8, 0x366E2A, 0x1A2719, 0x9DC2A0, 3},  // Moss: Fern
    {0xC9A27E, 0xF2E9D4, 0x8C530D, 0x272117, 0xE8A860, 6},  // Dune: Amber
    {0xFF7A59, 0xFBDDCF, 0x9C4220, 0x351A18, 0xF0955C, 4},  // Sunset: Ember
    {0xE07A9E, 0xF8E1E8, 0xA1335B, 0x2C1822, 0xF27FA5, 1},  // Rose: Orchid
    {0x6E56CF, 0xE6E0F6, 0x6A4BB0, 0x1F1933, 0xC9A1F0, 5},  // Iris: Iris
};

}  // namespace

const std::vector<Preset>& Presets() {
  // Cool to warm after the quiet default. Grounds keep the window's text at
  // 7:1 and the accent at 4.5:1; the halo and core are the theme's light,
  // eased where they need to be so text over them still reads
  // (aux_theme_editor.cc, WindowShades).
  static const base::NoDestructor<std::vector<Preset>> presets(std::vector<Preset>{
      {IDS_AUX_THEME_PRESET_GRAPHITE, {Rgb(0x5B6270)},
       Mode(0xECEDF0, 0xC5C9D1, 0x9AA1AD, 0x4B5160),
       Mode(0x16181C, 0x3E434C, 0x7C8492, 0xAEB6C4)},
      {IDS_AUX_THEME_PRESET_ORCHID, {Rgb(0xFF2D8A)},
       Mode(0xF4E1F0, 0xEC9ACB, 0xF2509F, 0xA8215F),
       Mode(0x1C0A17, 0x8E2A6C, 0xE0287C, 0xFF7DB8)},
      {IDS_AUX_THEME_PRESET_TIDE, {Rgb(0x1F62FF)},
       Mode(0xE1EDFB, 0x8CCBF5, 0x4C86FF, 0x1F55D6),
       Mode(0x070E24, 0x1C7DC0, 0x2A5EF0, 0x6FB2FF)},
      {IDS_AUX_THEME_PRESET_FERN, {Rgb(0x16C23C)},
       Mode(0xE3F3DA, 0xA7E089, 0x4FCB62, 0x1F7A33),
       Mode(0x06170B, 0x3F8F30, 0x169E35, 0x7FE08F)},
      {IDS_AUX_THEME_PRESET_EMBER, {Rgb(0xFF4A1C)},
       Mode(0xFCE6DC, 0xF6A0B8, 0xFF7A4A, 0xB4401A),
       Mode(0x1D0A06, 0xA83A62, 0xE04018, 0xFF9A6E)},
      {IDS_AUX_THEME_PRESET_IRIS, {Rgb(0x5B2DFF)},
       Mode(0xE9E2FC, 0xC29BFA, 0x8A66FF, 0x5B3BC4),
       Mode(0x0E0826, 0x6E40C8, 0x5B2DFF, 0xB9A2FF)},
      {IDS_AUX_THEME_PRESET_AMBER, {Rgb(0xFF9200)},
       Mode(0xFBF0D6, 0xF7CF6E, 0xFFAA2E, 0x8F5A00),
       Mode(0x1A1004, 0xA8781E, 0xD97A00, 0xFFC260)},
      {IDS_AUX_THEME_PRESET_GLACIER, {Rgb(0x6CC4FF)},
       Mode(0xE5F2F9, 0xBFE3F5, 0x8CCDF4, 0x1B6E9E),
       Mode(0x081621, 0x3E7FA6, 0x4BA6DE, 0x9AD8FF)},
  });
  return *presets;
}

base::DictValue PresetTokens(const Preset& preset) {
  const SkColor swatch = preset.colors.front();
  return base::DictValue().Set("version", 1).Set("tint", Hex(swatch)).Set("tintStrength", 1.0)
      .Set("modes", Modes(swatch, preset.light, preset.dark));
}

bool UpgradeRetiredPreset(base::DictValue& tokens) {
  const auto* tint = tokens.FindString("tint");
  const auto* modes = tokens.FindDict("modes");
  if (!tint || !modes)
    return false;
  for (const auto& retired : kRetired) {
    const SkColor swatch = Rgb(retired.swatch);
    const auto old_modes = Modes(swatch, {{Rgb(retired.light)}, Rgb(retired.light_accent)},
                                 {{Rgb(retired.dark)}, Rgb(retired.dark_accent)});
    if (*tint != Hex(swatch) || *modes != old_modes)
      continue;
    auto next = PresetTokens(Presets()[retired.successor]);
    for (const char* kept : {"scheme", "grain", "background", "material"})
      if (const auto* value = tokens.Find(kept)) next.Set(kept, value->Clone());
    tokens = std::move(next);
    return true;
  }
  return false;
}

}  // namespace aux_theme
