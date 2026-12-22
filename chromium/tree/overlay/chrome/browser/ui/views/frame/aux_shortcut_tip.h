// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SHORTCUT_TIP_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SHORTCUT_TIP_H_

#include <optional>
#include <string>
#include <vector>

#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/views/frame/aux_display_clock.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/events/event_handler.h"
#include "ui/gfx/animation/animation_delegate.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/views/view.h"
#include "ui/views/view_observer.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_observer.h"

namespace gfx {
class Canvas;
class Point;
class Size;
}  // namespace gfx

namespace aux {

// Keycaps: small rounded keys, one glyph each, as Aux shows a shortcut
// wherever it names one (the tips below, Little Aux's Open, the web kit's
// .kit-keycap).

// The keys of `keys` as macOS writes them, one per keycap: ⌃ ⌥ ⇧ ⌘ in the
// system's order, then the key itself (a letter upper case, the arrows,
// Return, Delete and Tab as their symbols).
std::vector<std::u16string> KeycapGlyphs(const ui::Accelerator& keys);
// The row `glyphs` take, and the row itself painted from `origin` in the ink
// of the text beside it: each key a quiet fill of that ink with a faint edge,
// its glyph in the ink.
gfx::Size KeycapsSize(const std::vector<std::u16string>& glyphs);
void PaintKeycaps(gfx::Canvas& canvas,
                  const gfx::Point& origin,
                  const std::vector<std::u16string>& glyphs,
                  SkColor ink);

// The same row as a view, for a control that shows its keys inline. It is
// left out of the accessibility tree: the control it sits in names its keys.
class KeycapsView final : public views::View {
  METADATA_HEADER(KeycapsView, views::View)

 public:
  KeycapsView();
  ~KeycapsView() override;
  void SetKeys(const ui::Accelerator& keys);
  // The ink of the text beside the keys.
  void SetInk(SkColor ink);

  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override;
  void OnPaint(gfx::Canvas* canvas) override;

 private:
  std::vector<std::u16string> glyphs_;
  SkColor ink_ = SK_ColorBLACK;
};

// Aux's own tooltip for a control (the views tooltip on the Mac is the
// system's plain one): a small pane of the popup surface just below the
// control, its words and the keycaps of its shortcut. It shows once the
// pointer rests on the control as long as a hover card waits
// (frame_metrics::kHoverIntentMs), or at once when the pointer comes from a
// control whose tip was showing, as macOS's do; and the same on keyboard
// focus. A press, a scroll, a key, the pointer leaving, the window going
// inactive or the control hiding puts it away. It never takes focus or the
// pointer, and fades in and out unless the system asks for less motion.
class ShortcutTip final : public views::ViewObserver,
                          public views::WidgetObserver,
                          public ui::EventHandler,
                          public gfx::AnimationDelegate {
 public:
  // Suppresses ShortcutTips anywhere within `scope` (a single view, a
  // container such as the sidebar footer, or a widget's root view) for its
  // lifetime. Immediately dismisses any visible or pending tip in `scope` and
  // blocks hover and keyboard tips until destroyed. Safe if `scope` is deleted
  // before this object.
  class ScopedSuppression final : public views::ViewObserver {
   public:
    explicit ScopedSuppression(views::View& scope);
    ScopedSuppression(const ScopedSuppression&) = delete;
    ScopedSuppression& operator=(const ScopedSuppression&) = delete;
    ~ScopedSuppression() override;

   private:
    void Release();
    void OnViewIsDeleting(views::View* observed_view) override;

    raw_ptr<views::View> scope_ = nullptr;
    base::ScopedObservation<views::View, views::ViewObserver> observation_{this};
  };

  // Gives `anchor` its tip, in place of its tooltip, which it removes: `label`
  // over the keys Settings › Shortcuts gives `command` at the moment it shows,
  // in the profile of the browser window the anchor is in then (so a change
  // there, or the window switching profile, shows at once), and none once
  // cleared. The label is also the anchor's accessible description. The tip
  // lives as long as the anchor; installing again changes it.
  static ShortcutTip& Install(views::View& anchor,
                              std::u16string label,
                              std::optional<int> command = std::nullopt);
  static ShortcutTip* Get(const views::View& anchor);
  // Immediately dismisses (without fade) any visible or scheduled ShortcutTip
  // whose anchor is within `scope` (or all live tips when `scope` is null).
  static void DismissInSubtree(const views::View* scope = nullptr);

  ShortcutTip(const ShortcutTip&) = delete;
  ShortcutTip& operator=(const ShortcutTip&) = delete;

  void SetLabel(std::u16string label);
  // Keys of the control's own, such as an extension's, shown when no command
  // gives any.
  void SetKeys(std::optional<ui::Accelerator> keys);
  // Puts the tip away until the pointer leaves the anchor, as a press does:
  // for a control whose hover opens something larger in its place.
  void Dismiss();
  // The tip shows on keyboard focus only: for a control whose hover always
  // opens something larger in its place, which the tip would only flash
  // before.
  void ShowOnFocusOnly();
  // True when an open menu, hover card, popup, or ScopedSuppression on this
  // view or an ancestor blocks the tip from showing.
  bool IsSuppressed() const;

  bool IsShowingForTesting() const { return shown_ && widget_ != nullptr; }
  bool IsPendingForTesting() const { return show_timer_.IsRunning(); }

 private:
  explicit ShortcutTip(views::View& anchor);
  ~ShortcutTip() override;

  std::optional<ui::Accelerator> Keys() const;
  void UpdateDescription();
  void Schedule();
  void Show(bool at_once);
  void Hide(bool fade);
  void CloseNow();

  // ui::EventHandler, ahead of the anchor:
  void OnMouseEvent(ui::MouseEvent* event) override;
  void OnScrollEvent(ui::ScrollEvent* event) override;
  void OnKeyEvent(ui::KeyEvent* event) override;
  void OnGestureEvent(ui::GestureEvent* event) override;
  // views::ViewObserver:
  void OnViewVisibilityChanged(views::View* observed_view,
                               views::View* starting_view,
                               bool visible) override;
  void OnViewAddedToWidget(views::View* observed_view) override;
  void OnViewRemovedFromWidget(views::View* observed_view) override;
  void OnViewFocused(views::View* observed_view) override;
  void OnViewBlurred(views::View* observed_view) override;
  void OnViewIsDeleting(views::View* observed_view) override;
  // views::WidgetObserver, the anchor's window:
  void OnWidgetActivationChanged(views::Widget* widget, bool active) override;
  void OnWidgetDestroying(views::Widget* widget) override;
  // gfx::AnimationDelegate:
  void AnimationProgressed(const gfx::Animation* animation) override;
  void AnimationEnded(const gfx::Animation* animation) override;

  const raw_ref<views::View> anchor_;
  std::u16string label_;
  std::optional<int> command_;
  std::optional<ui::Accelerator> keys_;
  // The pointer is on the anchor; and has pressed it since it came.
  bool hovered_ = false;
  bool dismissed_ = false;
  bool focus_only_ = false;
  // On screen, not fading out; and the label is the anchor's description.
  bool shown_ = false;
  bool described_ = false;
  base::OneShotTimer show_timer_;
  base::WeakPtr<views::Widget> widget_;
  gfx::SlideAnimation fade_{this};
  std::optional<DisplayClock> clock_;
  base::ScopedObservation<views::View, views::ViewObserver> view_observation_{
      this};
  base::ScopedObservation<views::Widget, views::WidgetObserver>
      window_observation_{this};
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SHORTCUT_TIP_H_
