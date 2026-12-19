// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_THEMES_AUX_SPACE_THEME_SCHEME_H_
#define CHROME_BROWSER_THEMES_AUX_SPACE_THEME_SCHEME_H_

#include "base/values.h"

namespace aux_theme {

// A Space theme always names its scheme. Edit Space Theme with Auto left
// selected saved none through build 481, and a missing scheme then fell back to
// the profile's (dark by default); the daemon already reads it as "system".
// Normalizes `tokens` to carry "system" when they name no scheme.
base::DictValue WithExplicitSpaceScheme(base::DictValue tokens);

}  // namespace aux_theme

#endif  // CHROME_BROWSER_THEMES_AUX_SPACE_THEME_SCHEME_H_
