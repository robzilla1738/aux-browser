// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_SPEECH_AUX_APPLE_SPEECH_STREAM_H_
#define CHROME_BROWSER_SPEECH_AUX_APPLE_SPEECH_STREAM_H_

#include <cstdint>
#include <memory>
#include <string>

#include "base/containers/span.h"
#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "base/time/time.h"

namespace speech {

enum class AppleSpeechAuthStatus {
  kNotDetermined,
  kAuthorized,
  kDenied,
  kRestricted,
};

// macOS checks speech and microphone access against the app responsible for
// Aux and ends Aux at once if that app's Info.plist lacks the usage
// description. Opened from Finder or the Dock, Aux answers for itself; started
// from Terminal or another app without the key, asking would end Aux.
bool LauncherCanAskForSpeech();
bool LauncherCanAskForMicrophone();

AppleSpeechAuthStatus GetAppleSpeechAuthStatus();
void RequestAppleSpeechAuthorization(
    base::OnceCallback<void(bool authorized)> done);
bool SupportsOnDeviceAppleSpeech(const std::string& language);

// On-device Apple Speech recognition stream shared by Live Caption and Silent
// Audio Brain. Audio never leaves the Mac (requiresOnDeviceRecognition = YES).
// Must be created, used, and destroyed on a single sequenced task runner.
class AuxAppleSpeechStream final {
 public:
  using ResultCallback =
      base::RepeatingCallback<void(const std::string& transcript,
                                   bool is_final)>;

  AuxAppleSpeechStream(std::string language,
                       ResultCallback on_result,
                       base::OnceClosure on_error,
                       base::OnceClosure on_stopped);
  ~AuxAppleSpeechStream();
  AuxAppleSpeechStream(const AuxAppleSpeechStream&) = delete;
  AuxAppleSpeechStream& operator=(const AuxAppleSpeechStream&) = delete;

  // Requests or checks Speech authorization and prepares the recognizer.
  void Start();

  // Appends mono float PCM samples in [-1, 1] at |sample_rate|.
  void AppendFloatMono(base::span<const float> samples, int sample_rate);

  // Mixes interleaved int16 PCM frames to mono float at |sample_rate|.
  void AppendInt16Interleaved(base::span<const int16_t> samples,
                              int frame_count,
                              int channel_count,
                              int sample_rate);

  void SetLanguage(const std::string& language);
  void SetAcceptingAudio(bool accepting);

  // Reports the current partial as final and closes the active task without
  // stopping the stream; the next audio buffer starts a fresh task.
  void RetireTask();

  // Signals end-of-audio so Speech flushes its final transcript and stops.
  void MarkDone();

  // Immediately cancels any in-flight task and notifies on_stopped.
  void Stop();

  bool is_running() const { return state_ == State::kRunning; }
  bool is_stopped() const { return state_ == State::kStopped; }

 private:
  struct Platform;
  enum class State { kIdle, kAuthorizing, kRunning, kStopped };
  enum class TaskEnd { kNone, kBenignError, kFailed };

  void OnAuthorization(bool authorized);
  bool EnsureRecognizer();
  bool PrepareTaskForAudio();
  void StartTask();
  void EndTask();
  void OnResult(uint64_t generation,
                std::string transcript,
                bool is_final,
                TaskEnd end);
  void Fail();

  std::string language_;
  ResultCallback on_result_;
  base::OnceClosure on_error_;
  base::OnceClosure on_stopped_;
  std::unique_ptr<Platform> platform_;
  State state_ = State::kIdle;
  bool accepting_audio_ = true;
  bool marked_done_ = false;
  uint64_t generation_ = 0;
  std::string partial_;
  base::TimeTicks task_started_;
  int consecutive_failures_ = 0;

  base::WeakPtrFactory<AuxAppleSpeechStream> weak_factory_{this};
};

}  // namespace speech

#endif  // CHROME_BROWSER_SPEECH_AUX_APPLE_SPEECH_STREAM_H_
