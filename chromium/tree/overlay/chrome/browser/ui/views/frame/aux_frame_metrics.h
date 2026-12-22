// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_FRAME_METRICS_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_FRAME_METRICS_H_

#include <algorithm>
#include <string_view>

#include "build/build_config.h"
#if BUILDFLAG(IS_MAC)
#include "base/time/time.h"
namespace gfx { class Rect; }
namespace views { class Widget; }
#endif

namespace aux_theme { bool CapsuleStyle(); }

// One geometry for the window: the space from the window edge to the sidebar
// rows, from the rows to the page card, and around the card is the same, so
// every gap reads even, single page or split.
namespace aux::frame_metrics {
// A dev build reads `--aux-ui-tweaks=gutter=8,row-height=30` to try a layout
// value without a rebuild; an official build always returns `value`.
#if defined(OFFICIAL_BUILD)
inline constexpr int Tweak(std::string_view, int value) {
  return value;
}
#else
int Tweak(std::string_view key, int value);
#endif
// The gutter around the page card and the sidebar's outer edge. Read it
// through Gutter().
inline constexpr int kGutter = 6;
// Between split panes.
inline constexpr int kPaneGap = 6;

// How far down the row that tabs share with the toolbar sits. The window's edge
// covers its first point, so the space above the tabs looks as tall as the
// space below them.
inline constexpr int kCompactRowDrop = 1;
// The narrowest a collapsed sidebar's card is while held open for the profile
// preview.
inline constexpr int kRetainedSidebarMinWidth = 280;
// Corners: controls (fields, rows' inner pills), the page card, popovers.
inline constexpr int kControlRadius = 8;
inline constexpr int kPopoverRadius = 12;
// How far a sidebar press moves before it counts as a drag.
inline constexpr int kDragThreshold = 6;
// How long the pointer rests on a tab or sidebar row before its card shows:
// long enough that passing over one, or resting a moment, raises nothing
// before showing a preview. Hover cards and web app
// previews both wait this long.
inline constexpr int kHoverIntentMs = 500;
// Whether the window `widget` is in is the one in front. Hover cards and web
// app previews open only then: never over a window behind a dialog, sheet,
// bubble of its own, or another app.
bool WindowInFront(const views::Widget* widget);
#if BUILDFLAG(IS_MAC)
// The corner a browser window has: AppKit's own, read as the first window opens
// (10 through macOS 15, 16 from macOS 26), or Capsule's.
int WindowCornerRadius();
// Capsule's window, past AppKit's own, so the page card can round more and stay
// concentric: its corner is this less the gutter.
inline constexpr int kCapsuleWindowRadius = 26;
// Gives a window the current style's corner, as it opens and when the style changes.
void ApplyWindowCorner(views::Widget& widget);
// The traffic lights' extent, from the window's top-left, shown or not.
gfx::Rect WindowControlsBounds(views::Widget& widget);
// Hides or shows them; a nonzero fade matches the sidebar that carries them.
void SetWindowControlsHidden(views::Widget& widget, bool hidden, base::TimeDelta fade);
// Places them again after the titlebar height they center on changes.
void RelayoutWindowControls(views::Widget& widget);
#else
inline int WindowCornerRadius() {
  return 16;
}
#endif
// Capsule's visible page hairline sits past two gutters in the rounded
// window; its curve needs that full inset to follow the outer corner.
inline int Gutter() { return Tweak("gutter", kGutter); }
inline int CardRadius() {
  const int inset = aux_theme::CapsuleStyle() ? 2 * Gutter() : Gutter();
  return Tweak("card-radius", std::max(Gutter(), WindowCornerRadius() - inset));
}
// The rest of the shape system. Standard is the constants above; Capsule makes
// controls full pills (a radius past half their height clamps to one) and every
// surface around them rounder, so nothing square sits next to a pill.
inline int ControlRadius() {
  return Tweak("control-radius", aux_theme::CapsuleStyle() ? 100 : kControlRadius);
}
inline int PopoverRadius() {
  return Tweak("popover-radius", aux_theme::CapsuleStyle() ? 22 : kPopoverRadius);
}
inline int TileRadius() { return Tweak("tile-radius", aux_theme::CapsuleStyle() ? 100 : 10); }
inline int RowRadius() { return Tweak("row-radius", aux_theme::CapsuleStyle() ? 100 : 10); }
inline int RowTextInset() { return Tweak("row-text-inset", aux_theme::CapsuleStyle() ? 13 : 8); }
// One sidebar row: tabs, bookmarks, New Tab, New Chat, recent files.
inline int RowHeight() { return Tweak("row-height", 34); }
}  // namespace aux::frame_metrics

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_FRAME_METRICS_H_
