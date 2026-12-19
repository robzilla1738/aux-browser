// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_ICON_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_ICON_H_
namespace aux {
// Shows the chosen icon color in the Dock while Aux runs. The bundle is sealed,
// so the Finder and a closed app keep the default icon.
void ApplyAuxAppIcon();
// How many icons Settings offers: the bundle's own (0) and the ones after it.
int AuxAppIconCount();
}  // namespace aux
#endif
