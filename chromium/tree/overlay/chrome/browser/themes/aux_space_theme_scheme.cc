// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/themes/aux_space_theme_scheme.h"

namespace aux_theme {

base::DictValue WithExplicitSpaceScheme(base::DictValue tokens) {
  if (!tokens.FindString("scheme")) tokens.Set("scheme", "system");
  return tokens;
}

}  // namespace aux_theme
