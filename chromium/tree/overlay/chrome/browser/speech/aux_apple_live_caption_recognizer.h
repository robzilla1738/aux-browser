// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_SPEECH_AUX_APPLE_LIVE_CAPTION_RECOGNIZER_H_
#define CHROME_BROWSER_SPEECH_AUX_APPLE_LIVE_CAPTION_RECOGNIZER_H_

#include <memory>
#include <optional>
#include <string>

#include "base/memory/weak_ptr.h"
#include "base/time/time.h"
#include "chrome/browser/speech/aux_apple_speech_stream.h"
#include "media/mojo/mojom/audio_data.mojom.h"
#include "media/mojo/mojom/speech_recognition.mojom.h"
#include "mojo/public/cpp/bindings/remote.h"

namespace speech {

// Live Caption on macOS's own on-device speech recognition (Speech
// framework), in the browser process. Aux ships without Google's SODA, which
// only Chrome's component updater delivers; this stands where the SODA
// recognizer would, with the same mojo contract: audio in, partial and final
// transcripts out. Audio never leaves the Mac (requiresOnDeviceRecognition).
class AuxAppleLiveCaptionRecognizer
    : public media::mojom::SpeechRecognitionRecognizer {
 public:
  AuxAppleLiveCaptionRecognizer(
      mojo::PendingRemote<media::mojom::SpeechRecognitionRecognizerClient>
          client,
      media::mojom::SpeechRecognitionOptionsPtr options);
  ~AuxAppleLiveCaptionRecognizer() override;
  AuxAppleLiveCaptionRecognizer(const AuxAppleLiveCaptionRecognizer&) = delete;
  AuxAppleLiveCaptionRecognizer& operator=(
      const AuxAppleLiveCaptionRecognizer&) = delete;

  // media::mojom::SpeechRecognitionRecognizer:
  void SendAudioToSpeechRecognitionService(
      media::mojom::AudioDataS16Ptr buffer,
      std::optional<base::TimeDelta> media_start_pts) override;
  void OnLanguageChanged(const std::string& language) override;
  void OnMaskOffensiveWordsChanged(bool mask_offensive_words) override;
  void MarkDone() override;
  void UpdateRecognitionContext(
      const media::SpeechRecognitionRecognitionContext& recognition_context)
      override;

 private:
  void Report(const std::string& transcript, bool is_final);
  void OnRecognitionEventHandled(bool continue_recognition);
  void OnStreamError();
  void OnStreamStopped();

  mojo::Remote<media::mojom::SpeechRecognitionRecognizerClient> client_;
  std::unique_ptr<AuxAppleSpeechStream> stream_;

  base::WeakPtrFactory<AuxAppleLiveCaptionRecognizer> weak_factory_{this};
};

}  // namespace speech

#endif  // CHROME_BROWSER_SPEECH_AUX_APPLE_LIVE_CAPTION_RECOGNIZER_H_
