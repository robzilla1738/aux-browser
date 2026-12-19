// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_haptics.h"

#import <AppKit/AppKit.h>

namespace aux {

void PerformHaptic(Haptic haptic) {
  [NSHapticFeedbackManager.defaultPerformer
      performFeedbackPattern:haptic == Haptic::kAlignment
                                 ? NSHapticFeedbackPatternAlignment
                                 : NSHapticFeedbackPatternLevelChange
             performanceTime:NSHapticFeedbackPerformanceTimeDefault];
}

}  // namespace aux
