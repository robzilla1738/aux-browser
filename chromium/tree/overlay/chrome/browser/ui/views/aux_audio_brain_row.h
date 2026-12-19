// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_AUX_AUDIO_BRAIN_ROW_H_
#define CHROME_BROWSER_UI_VIEWS_AUX_AUDIO_BRAIN_ROW_H_

#include <memory>

#include "base/functional/callback.h"

namespace content {
class WebContents;
}
namespace views {
class View;
}

namespace aux {

// 34px Site Panel row for Transcribe & Record: shows waveform icon +
// "Transcribe & Record" and current status ("Listening · 04:12" / "Paused" /
// "Off") plus mic privacy indicator when local mic is active, with zero helper
// text. Returns null on non-HTTP(S), Ghost, or Incognito tabs.
std::unique_ptr<views::View> CreateAuxAudioBrainRow(
    content::WebContents& contents,
    base::RepeatingClosure on_close);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_AUX_AUDIO_BRAIN_ROW_H_
