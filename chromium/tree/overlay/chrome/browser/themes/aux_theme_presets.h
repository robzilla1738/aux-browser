// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#ifndef CHROME_BROWSER_THEMES_AUX_THEME_PRESETS_H_
#define CHROME_BROWSER_THEMES_AUX_THEME_PRESETS_H_

#include <vector>

#include "base/values.h"
#include "third_party/skia/include/core/SkColor.h"

namespace aux_theme {

// A ready-made Aura theme: one color family lit from
// within. `colors` is its swatch, the first naming it (the Space's dot, Create
// a Space). Each mode lights the window from three shades, a ground, a halo
// and a core: the ground is the window's one readable color, and the halo
// and core rise from the window's lower leading corner
// (ThemedBackground::PaintAura).
struct Preset {
  int name_id;
  std::vector<SkColor> colors;
  struct Rendering {
    std::vector<SkColor> shades;
    SkColor accent = SK_ColorBLACK;
  };
  Rendering light;
  Rendering dark;
};
const std::vector<Preset>& Presets();
// A whole theme for a preset, at full strength: the tokens the picker writes.
base::DictValue PresetTokens(const Preset& preset);

// A saved theme that is one of the retired single-color presets (Graphite to
// Dune) becomes its Aura successor, keeping the person's
// mode, grain, background and material. False when `tokens` is not one.
bool UpgradeRetiredPreset(base::DictValue& tokens);

}  // namespace aux_theme

#endif  // CHROME_BROWSER_THEMES_AUX_THEME_PRESETS_H_
