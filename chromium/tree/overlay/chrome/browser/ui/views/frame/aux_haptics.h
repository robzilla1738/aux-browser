// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_HAPTICS_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_HAPTICS_H_

namespace aux {

// A tap on the Force Touch trackpad as a drag clicks into a new place. macOS
// plays nothing on a mouse, or with haptic feedback turned off in Trackpad
// settings, so callers never check for either.
enum class Haptic {
  // The next slot among the same things, or a stop at an edge.
  kAlignment,
  // Another place altogether: another list, a folder, the page, the Library.
  kLevelChange,
};

// Callers play one only where a drop's outcome changes, never on every move.
void PerformHaptic(Haptic haptic);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_HAPTICS_H_
