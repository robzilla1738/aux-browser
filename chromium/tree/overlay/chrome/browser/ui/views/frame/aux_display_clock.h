// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DISPLAY_CLOCK_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DISPLAY_CLOCK_H_

#include <initializer_list>

#include "base/memory/raw_ref.h"
#include "base/memory/scoped_refptr.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/animation_container.h"
#include "ui/views/animation/animation_delegate_views.h"

namespace aux {

// Steps `animations` once for each frame of the display `view` is on. Left to
// itself a gfx::Animation runs on a 60 Hz timer, which falls out of step with
// the screen and shows half the frames of a 120 Hz one. Declare it after the
// animations it drives. A class that can derive from
// views::AnimationDelegateViews needs none of this.
class DisplayClock final : public views::AnimationDelegateViews {
 public:
  DisplayClock(views::View& view,
               std::initializer_list<raw_ref<gfx::Animation>> animations);
  DisplayClock(const DisplayClock&) = delete;
  DisplayClock& operator=(const DisplayClock&) = delete;
  ~DisplayClock() override;

 private:
  const scoped_refptr<gfx::AnimationContainer> steps_;
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DISPLAY_CLOCK_H_
