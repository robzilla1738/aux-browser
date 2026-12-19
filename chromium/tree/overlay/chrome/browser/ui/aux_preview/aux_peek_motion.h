// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_AUX_PREVIEW_AUX_PEEK_MOTION_H_
#define CHROME_BROWSER_UI_AUX_PREVIEW_AUX_PEEK_MOTION_H_

#include <optional>

#include "chrome/browser/ui/views/frame/aux_library_swipe.h"
#include "ui/gfx/geometry/point_f.h"
#include "ui/gfx/geometry/rect_f.h"

namespace aux::preview {

// Peek defaults to Shift-click and cross-site links that would open another tab. Opening every link in Peek is optional.
struct PeekSettings {
  bool shift_click = true;
  bool other_sites = true;
  bool every_link = false;
  // Ghost tabs on (Settings › Experiments); off, Option-Shift is a plain press.
  bool ghost = true;
};

// What a press on a link may become, by the keys held with it. Shift is the
// explicit Peek, and Option-Shift the link in a Ghost (aux_ghost.h), whatever
// Peek's settings; Option alone stays macOS's "download linked file", and
// Command, Control and the rest keep Chromium's own meaning.
enum class ClickPeek { kNone, kShiftClick, kEveryLink, kOtherSite, kGhost };
ClickPeek ClickPeekFor(bool shift, bool option, bool other_keys, const PeekSettings& settings);

// The panel Peek flies out of a link from: the sheet's shape at
// `kSeedScale` of its size, centered where the link was pressed and kept
// inside the card. A uniform scale, so the corners and shadow scale with it.
inline constexpr float kSeedScale = 0.16f;
gfx::RectF PeekSeedRect(const gfx::RectF& sheet, const gfx::PointF& press, const gfx::RectF& card);

// The panel `progress` of the way from `from` to `to`. Past 1 when a spring
// overshoots, so the panel settles rather than stops.
gfx::RectF PeekBetween(const gfx::RectF& from, const gfx::RectF& to, double progress);

// One flight of Peek's panel, stepped by real time so it lands the same at
// any frame rate.
// - kOpen: the panel springs from the link to the sheet with a hair of
//   settle while the card dims; the page fades in over it as it lands, and
//   the panel then fades away under the page.
// - kClose: the page dissolves into the panel, which returns to the link,
//   fading as it goes, while the dim lifts.
// - kExpand: Peek became a tab; the panel opens onto the card and fades,
//   showing the page in its new place, while the dim lifts.
class PeekFlight {
 public:
  enum class Kind { kOpen, kClose, kExpand };
  // `sheet` and `scrim` are where the page's and the dim's opacity stand when
  // the flight begins: a close caught mid-open starts from there.
  explicit PeekFlight(Kind kind, float sheet = 0, float scrim = 0, float panel = 1);

  void Step(double seconds);
  Kind kind() const { return kind_; }
  // 0 at the flight's first rect, 1 at its last.
  double progress() const { return spring_.value; }
  // The source card's dim, the flying panel, and the Peek page itself.
  float scrim() const;
  float panel() const;
  float sheet() const;
  // Nothing left to move: an open shows the page alone; a close or expand
  // has gone. A flight that somehow runs long lands at once.
  bool landed() const;

  // How long a flight may run before it lands regardless.
  static constexpr double kLongest = 1.2;

 private:
  const Kind kind_;
  const float sheet_from_;
  const float scrim_from_;
  const float panel_from_;
  PanelSpring spring_;
  double elapsed_ = 0;
  // When the page began to fade in, and when it was fully in (kOpen).
  std::optional<double> sheet_start_;
  std::optional<double> sheet_full_;
};

}  // namespace aux::preview

#endif  // CHROME_BROWSER_UI_AUX_PREVIEW_AUX_PEEK_MOTION_H_
