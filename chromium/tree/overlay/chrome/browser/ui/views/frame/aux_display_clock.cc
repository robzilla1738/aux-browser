// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_display_clock.h"

namespace aux {

DisplayClock::DisplayClock(
    views::View& view,
    std::initializer_list<raw_ref<gfx::Animation>> animations)
    : views::AnimationDelegateViews(&view),
      steps_(base::MakeRefCounted<gfx::AnimationContainer>()) {
  AnimationContainerWasSet(steps_.get());
  for (const auto& animation : animations) {
    animation->SetContainer(steps_.get());
  }
}

DisplayClock::~DisplayClock() = default;

}  // namespace aux
