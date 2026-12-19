// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_POPUP_SURFACE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_POPUP_SURFACE_H_

#include <memory>
#include <string>

#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/shadow_value.h"
#include "ui/views/controls/button/label_button.h"

namespace gfx {
class Canvas;
class RectF;
}  // namespace gfx
namespace ui {
class Layer;
}
namespace views {
class BubbleDialogDelegate;
class View;
class Widget;
}

namespace aux {
// Use one background treatment across menus, dropdowns, bubbles and hover cards.
struct PopupSurface {
  // The veil: the window shade, see-through while popups are glass, the solid
  // shade when the system asks for no transparency.
  SkColor fill;
  // The pane's edge, and the line between its groups.
  SkColor hairline;
  SkColor separator;
  // A hovered or focused row, and a pressed or selected one.
  SkColor row;
  SkColor row_pressed;
  // Labels; then icons, shortcuts and second lines.
  SkColor text;
  SkColor secondary;
  // False when popups are solid.
  bool glass;
};
PopupSurface GetPopupSurface(const views::View& view);
// Align a menu's first row with the control that opens it.
gfx::Rect PopupHeaderAnchor(gfx::Rect control);

// From the pane's edge to its rows, all round: the same at the top and bottom
// as at the sides, so the first and last rows meet the pane's corners as the
// others meet its sides.
inline constexpr int kPopupInset = 4;
// Subtract the inset from the outer radius to keep adjacent corners concentric.
int PopupRadiusAt(int inset);
// A row's corner, kPopupInset in: 8 in a 12 pane, 18 in Capsule's 22.
int PopupRowRadius();

// Translucent text-field and select wells on glass popovers (bookmark bubble,
// Site Panel): soft at rest, brighter when focused.
inline constexpr SkAlpha kPopupFieldFill = 0x14;
inline constexpr SkAlpha kPopupFieldFocused = 0x29;
void PaintPopupField(gfx::Canvas* canvas,
                     const views::View& view,
                     float radius,
                     bool focused);

// Standard 32 DIP control height and corner radius shared by popover buttons
// and fields (clamped to a pill in Capsule).
inline constexpr int kPopupControlHeight = 32;
int PopupControlRadius();

// Action button on a glass popover (bookmark bubble, content-setting bubbles):
// solid ink primary pill, or a soft ink well beside it.
class PaneButton final : public views::LabelButton {
  METADATA_HEADER(PaneButton, views::LabelButton)

 public:
  PaneButton(PressedCallback pressed, const std::u16string& text, bool primary);
  PaneButton(const PaneButton&) = delete;
  PaneButton& operator=(const PaneButton&) = delete;
  ~PaneButton() override;

 private:
  void OnThemeChanged() override;
  void StateChanged(ButtonState old_state) override;
  void OnPaintBackground(gfx::Canvas* canvas) override;
  double Heat() const;

  const bool primary_;
};

// For a pane drawn inside the browser window. Paints the veil, the step of
// lightness the system's material would give it, and the hairline in `bounds`;
// the pane's layer blurs what is under it, within `bounds` and the popover
// corner, and its shadow is drawn outside it only, so it never shows through
// the veil.
void PaintPopupSurface(gfx::Canvas* canvas,
                       const gfx::RectF& bounds,
                       const PopupSurface& surface);
void BlurBehindPopupSurface(ui::Layer& layer,
                            const gfx::RectF& bounds,
                            const PopupSurface& surface);
void PaintPopupSurfaceShadow(gfx::Canvas* canvas,
                             const gfx::RectF& bounds,
                             const PopupSurface& surface);
// How far that shadow reaches past the pane.
gfx::ShadowValues PopupSurfaceShadow(const PopupSurface& surface);

// Opens and closes `widget`, a bubble not yet shown, as a macOS popover: a
// short fade while it travels a few points away from its anchor into place.
void AnimateAsPopover(views::Widget& widget);

// Reveal an anchored control's menu without ever moving its hit targets.
void RevealFromAnchor(views::View& anchor, views::Widget& popup,
                      gfx::Rect control = {});

// Covering a trigger with another window synthesizes an exit and an enter.
// Only a real pointer departure should arm its hover again.
void SuppressPopupHover(views::View& trigger);
bool PopupHoverSuppressed(const views::View& trigger);
void SuppressPopupTrigger(views::Widget& widget, const gfx::Rect& control);

// Makes the bubble for `delegate`, not yet shown. Every Aux bubble whose
// delegate is not a view is made here, owned as Chromium owns a bubble now
// (CLIENT_OWNS_WIDGET, views::BubbleDialogDelegate::CreateBubble): the widget
// and its delegate are held together, closing works as any bubble's does (its
// cancel callbacks, close on deactivation, the popover's fade), and when its
// window is gone both go at once, the widget first, as a widget-owned
// bubble's did. So its views and delegate die with its window, before
// anything that window belonged to, and every observation they hold ends.
views::Widget* CreateAuxBubble(std::unique_ptr<views::BubbleDialogDelegate> delegate);

// Makes `anchor`, the button that just opened `popup`, its toggle: pressed
// while `popup` is open, the press only closes it and never reaches `anchor`,
// neither the press nor its release, so it can't open another (as upstream's
// IconLabelBubbleView keeps the release of a press that found its bubble
// showing from reopening it). That press deactivates the popup, or its
// outside-press watch closes it, before the press arrives here, so what counts
// is the popup's window, which is still there (closing is asynchronous: the
// popover's fade), never when it closed.
void SetPopupToggle(views::View& anchor, views::Widget& popup);
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_POPUP_SURFACE_H_
