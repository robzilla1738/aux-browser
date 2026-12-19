// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CAPTURE_CARD_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CAPTURE_CARD_H_

#include <cstdint>
#include <optional>
#include <vector>

#include "base/containers/span.h"
#include "base/functional/callback.h"
#include "base/memory/ref_counted_memory.h"
#include "base/memory/scoped_refptr.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/views/frame/aux_element_popout.h"
#include "chrome/browser/ui/views/frame/aux_smart_copy_format.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "ui/gfx/animation/animation_delegate.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/gfx/geometry/size.h"

namespace content {
class WebContents;
}

namespace views {
class DialogDelegate;
class Widget;
}  // namespace views

namespace aux {

// A finished capture (aux_capture.h): the picture as a PNG that says how many
// pixels make a point, its size in pixels, and a small copy for the card.
struct CapturedPicture {
  CapturedPicture();
  CapturedPicture(CapturedPicture&&);
  CapturedPicture& operator=(CapturedPicture&&);
  ~CapturedPicture();

  scoped_refptr<base::RefCountedBytes> png;
  gfx::Size pixels;
  // The card's copy, at `thumbnail_scale` pixels per point: the picture's
  // top across the card, with as many rows as any style's preview shows. The
  // styles' previews are drawn from it at once, while the full picture is
  // framed off the UI thread.
  SkBitmap thumbnail;
  float thumbnail_scale = 1.f;
  // Pixels per point, as the page was on screen.
  float scale = 1.f;
  // The picture itself when it came as pixels, for framing it in a screenshot
  // style (aux_capture_style.h) without decoding the PNG.
  SkBitmap bitmap;
  // The element taken, for the card's Pop out (aux_element_popout.h).
  std::optional<PopOutTarget> pop_out;
  // The HTML table containing the captured element, for Copy Table As.
  std::optional<smart_copy::Table> table;
};

// Off the UI thread (they encode, decode and scale): the finished picture
// from what the page gave, at `scale` pixels per point. An empty `png` means
// the capture failed. From a PNG, the card's copy decodes only the top rows
// it shows.
CapturedPicture PictureFromBitmap(SkBitmap bitmap, float scale);
CapturedPicture PictureFromPng(base::span<const uint8_t> png, float scale);

// Puts the picture on the clipboard as a PNG, encoded once and handed over as
// it is, so even a full page goes on at once (aux_capture_mac.mm). False when
// the clipboard didn't take it.
bool WriteCapturePngToPasteboard(base::span<const uint8_t> png);

// The capture's card, in the page's trailing bottom corner, on a solid pane
// of the Space's shade: the picture (dragged out of it into any app or
// folder), what happened to it ("Copying…", "Copied to clipboard", "Saved to
// Downloads"), its size, and Style, Copy, Save and close; for an element, Pop
// out first, which lifts the element into a pop-out. It shows at once, in the
// screenshot style Settings › General › Screenshots sets (aux_capture_style.h):
// the preview drawn small straight away, the full picture framed off the UI
// thread and put on the clipboard once it is made. Style offers the others
// for this capture alone; choosing one changes the preview at once and makes
// only the last chosen, so Copy, Save and a drag always give the style shown.
// An empty `picture.png` shows that the page couldn't be captured. One card
// per window: a new one replaces the last. In a narrow window it narrows, its
// styles wrapping and its words going above its buttons. It stays until the
// person moves on: a press elsewhere in Aux, Escape, close, another capture,
// another tab coming to the front, or the page's tab closing. It shows
// without taking focus; ⌘⌥⇧A takes the keyboard to it (GetAuxCaptureCard),
// and focus rings show for the keyboard alone. A picture dragged out is
// written to the temporary folder as the drag begins and kept there for the
// rest of the run, since a page it was dropped on reads it when it likes.
// A framed copy opens the swatches immediately and uses the Space background
// when the normal default is plain. The saved default stays untouched.
void ShowAuxCaptureCard(content::WebContents& page,
                        CapturedPicture picture,
                        bool framed = false);

// Puts away the window's card, if one is showing.
void CloseAuxCaptureCard(content::WebContents& page);

// The window's card, if one is showing: for the focus controller's way to
// inactive bubbles (browser_focus_controller_views.cc), which is the
// keyboard's (⌘⌥⇧A), so from then the card's focus shows its ring.
views::DialogDelegate* GetAuxCaptureCard(views::Widget* browser_widget);

// At startup and at quit: deletes the run's drag-out copies (at startup,
// those a run that ended without quitting left behind). The quit sweep
// finishes before the browser exits.
void SweepAuxCaptureDragFiles();

// Tracks a capture card action button's brief confirmation animation (e.g.
// Copy -> Checkmark -> Copy), respecting Reduce Motion and cleanly handling
// repeat clicks and immediate cancellation (e.g. switching style swatches).
class CaptureConfirmState final : public gfx::AnimationDelegate {
 public:
  struct Blend {
    double base_alpha = 1.0;
    float base_scale = 1.0f;
    double confirmed_alpha = 0.0;
    float confirmed_scale = 0.72f;
    double well_alpha = 0.0;
  };

  CaptureConfirmState(base::RepeatingClosure on_update,
                      base::RepeatingClosure on_confirmed_changed);
  CaptureConfirmState(const CaptureConfirmState&) = delete;
  CaptureConfirmState& operator=(const CaptureConfirmState&) = delete;
  ~CaptureConfirmState() override;

  // Enters (or re-triggers) confirmation for `hold`. When `animate` is false
  // (Reduce Motion), snaps directly to the checkmark without intermediate frames.
  void Trigger(base::TimeDelta hold, bool animate);
  // Immediately cancels any active or fading confirmation back to base state.
  void Clear();

  bool confirmed() const { return confirmed_; }
  double progress() const { return animation_.GetCurrentValue(); }
  Blend CurrentBlend() const;

 private:
  void EndHold();
  // gfx::AnimationDelegate:
  void AnimationProgressed(const gfx::Animation* animation) override;
  void AnimationEnded(const gfx::Animation* animation) override;

  base::RepeatingClosure on_update_;
  base::RepeatingClosure on_confirmed_changed_;
  bool confirmed_ = false;
  bool animate_ = true;
  gfx::SlideAnimation animation_{this};
  base::OneShotTimer hold_timer_;
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CAPTURE_CARD_H_
