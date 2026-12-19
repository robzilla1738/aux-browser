// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/speech/aux_apple_speech_stream.h"

#import <AVFAudio/AVFAudio.h>
#import <AppKit/AppKit.h>
#import <Speech/Speech.h>
#include <unistd.h>

#include <algorithm>
#include <utility>

#include "base/compiler_specific.h"
#include "base/functional/bind.h"
#include "base/strings/sys_string_conversions.h"
#include "base/task/sequenced_task_runner.h"

extern "C" {
pid_t responsibility_get_pid_responsible_for_pid(pid_t);
}

namespace speech {
namespace {

// One task's transcript is one utterance segment. Speech keeps refining a
// task's whole transcript, so rotating at 20s keeps latency and memory bounded.
constexpr base::TimeDelta kMaxTaskLength = base::Seconds(20);
// Tasks that fail this many times in a row without producing text stop the
// stream instead of spinning. Benign endings never count.
constexpr int kMaxConsecutiveFailures = 3;

bool LauncherHasUsageDescription(NSString* key) {
  const pid_t self = getpid();
  const pid_t responsible = responsibility_get_pid_responsible_for_pid(self);
  if (responsible == -1 || responsible == self) {
    return true;
  }
  NSRunningApplication* app = [NSRunningApplication
      runningApplicationWithProcessIdentifier:responsible];
  NSBundle* bundle =
      app.bundleURL ? [NSBundle bundleWithURL:app.bundleURL] : nil;
  return [bundle objectForInfoDictionaryKey:key] != nil;
}

// Speech ends a task with an error when it hears no speech for a while, and
// when the task is cancelled. Those are ordinary during silence or a paused
// video; the next audio starts a new task.
bool IsBenignTaskError(NSError* error) {
  NSString* domain = error.domain;
  const NSInteger code = error.code;
  if ([domain isEqualToString:@"kAFAssistantErrorDomain"]) {
    return code == 1110 || code == 203 || code == 216 || code == 1107;
  }
  if ([domain isEqualToString:@"kLSRErrorDomain"]) {
    return code == 301;
  }
  if (@available(macOS 14, *)) {
    if ([domain isEqualToString:SFSpeechErrorDomain]) {
      return code == SFSpeechErrorCodeTimeout;
    }
  }
  return false;
}

SFSpeechRecognizer* CreateRecognizerForLanguage(const std::string& language) {
  if (!language.empty()) {
    NSLocale* locale = [NSLocale
        localeWithLocaleIdentifier:base::SysUTF8ToNSString(language)];
    SFSpeechRecognizer* recognizer =
        [[SFSpeechRecognizer alloc] initWithLocale:locale];
    if (recognizer && recognizer.supportsOnDeviceRecognition) {
      return recognizer;
    }
    return recognizer;
  }
  SFSpeechRecognizer* current = [[SFSpeechRecognizer alloc] init];
  if (current && current.supportsOnDeviceRecognition) {
    return current;
  }
  return [[SFSpeechRecognizer alloc]
      initWithLocale:[NSLocale localeWithLocaleIdentifier:@"en-US"]];
}

}  // namespace

bool LauncherCanAskForSpeech() {
  return LauncherHasUsageDescription(@"NSSpeechRecognitionUsageDescription");
}

bool LauncherCanAskForMicrophone() {
  return LauncherHasUsageDescription(@"NSMicrophoneUsageDescription");
}

AppleSpeechAuthStatus GetAppleSpeechAuthStatus() {
  switch ([SFSpeechRecognizer authorizationStatus]) {
    case SFSpeechRecognizerAuthorizationStatusNotDetermined:
      return AppleSpeechAuthStatus::kNotDetermined;
    case SFSpeechRecognizerAuthorizationStatusAuthorized:
      return AppleSpeechAuthStatus::kAuthorized;
    case SFSpeechRecognizerAuthorizationStatusRestricted:
      return AppleSpeechAuthStatus::kRestricted;
    case SFSpeechRecognizerAuthorizationStatusDenied:
      return AppleSpeechAuthStatus::kDenied;
  }
  return AppleSpeechAuthStatus::kDenied;
}

void RequestAppleSpeechAuthorization(
    base::OnceCallback<void(bool authorized)> done) {
  const auto status = GetAppleSpeechAuthStatus();
  if (status == AppleSpeechAuthStatus::kAuthorized) {
    std::move(done).Run(true);
    return;
  }
  if (status != AppleSpeechAuthStatus::kNotDetermined ||
      !LauncherCanAskForSpeech()) {
    std::move(done).Run(false);
    return;
  }
  auto runner = base::SequencedTaskRunner::GetCurrentDefault();
  __block base::OnceCallback<void(bool)> callback = std::move(done);
  [SFSpeechRecognizer
      requestAuthorization:^(SFSpeechRecognizerAuthorizationStatus result) {
        runner->PostTask(
            FROM_HERE,
            base::BindOnce(
                std::move(callback),
                result == SFSpeechRecognizerAuthorizationStatusAuthorized));
      }];
}

bool SupportsOnDeviceAppleSpeech(const std::string& language) {
  SFSpeechRecognizer* recognizer = CreateRecognizerForLanguage(language);
  return recognizer != nil && recognizer.supportsOnDeviceRecognition;
}

struct AuxAppleSpeechStream::Platform {
  SFSpeechRecognizer* __strong recognizer;
  SFSpeechAudioBufferRecognitionRequest* __strong request;
  SFSpeechRecognitionTask* __strong task;
  AVAudioFormat* __strong format;
  std::string recognizer_language;

  AVAudioFormat* FormatForRate(int sample_rate) {
    if (!format || format.sampleRate != sample_rate) {
      format = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:sample_rate
                                                              channels:1];
    }
    return format;
  }

  void Cancel() {
    [task cancel];
    task = nil;
    request = nil;
  }
};

AuxAppleSpeechStream::AuxAppleSpeechStream(std::string language,
                                           ResultCallback on_result,
                                           base::OnceClosure on_error,
                                           base::OnceClosure on_stopped)
    : language_(std::move(language)),
      on_result_(std::move(on_result)),
      on_error_(std::move(on_error)),
      on_stopped_(std::move(on_stopped)),
      platform_(std::make_unique<Platform>()) {}

AuxAppleSpeechStream::~AuxAppleSpeechStream() {
  platform_->Cancel();
  if (state_ != State::kStopped && state_ != State::kIdle && on_stopped_) {
    state_ = State::kStopped;
    std::move(on_stopped_).Run();
  }
}

void AuxAppleSpeechStream::Start() {
  if (state_ != State::kIdle) {
    return;
  }
  state_ = State::kAuthorizing;
  RequestAppleSpeechAuthorization(base::BindOnce(
      &AuxAppleSpeechStream::OnAuthorization, weak_factory_.GetWeakPtr()));
}

void AuxAppleSpeechStream::OnAuthorization(bool authorized) {
  if (state_ == State::kStopped) {
    return;
  }
  if (!authorized) {
    Fail();
    return;
  }
  state_ = State::kRunning;
  if (!EnsureRecognizer()) {
    Fail();
  }
}

bool AuxAppleSpeechStream::EnsureRecognizer() {
  if (!platform_->recognizer || platform_->recognizer_language != language_) {
    platform_->recognizer = CreateRecognizerForLanguage(language_);
    platform_->recognizer_language = language_;
  }
  // On-device only: page and mic audio never leave the Mac.
  return platform_->recognizer &&
         platform_->recognizer.supportsOnDeviceRecognition;
}

bool AuxAppleSpeechStream::PrepareTaskForAudio() {
  if (state_ != State::kRunning || marked_done_ || !accepting_audio_) {
    return false;
  }
  if (platform_->request &&
      base::TimeTicks::Now() - task_started_ >= kMaxTaskLength) {
    RetireTask();
  }
  if (!platform_->request) {
    StartTask();
  }
  return platform_->request != nil;
}

void AuxAppleSpeechStream::StartTask() {
  EndTask();
  if (state_ != State::kRunning || marked_done_) {
    return;
  }
  if (!EnsureRecognizer()) {
    Fail();
    return;
  }
  SFSpeechRecognizer* recognizer = platform_->recognizer;
  SFSpeechAudioBufferRecognitionRequest* request =
      [[SFSpeechAudioBufferRecognitionRequest alloc] init];
  request.requiresOnDeviceRecognition = YES;
  request.shouldReportPartialResults = YES;
  request.addsPunctuation = YES;
  const uint64_t generation = generation_;
  auto runner = base::SequencedTaskRunner::GetCurrentDefault();
  auto weak = weak_factory_.GetWeakPtr();
  platform_->request = request;
  platform_->task = [recognizer
      recognitionTaskWithRequest:request
                   resultHandler:^(SFSpeechRecognitionResult* result,
                                   NSError* error) {
                     std::string text =
                         result ? base::SysNSStringToUTF8(
                                      result.bestTranscription.formattedString)
                                : std::string();
                     TaskEnd end = TaskEnd::kNone;
                     if (!result && error) {
                       end = IsBenignTaskError(error) ? TaskEnd::kBenignError
                                                      : TaskEnd::kFailed;
                     }
                     runner->PostTask(
                         FROM_HERE,
                         base::BindOnce(&AuxAppleSpeechStream::OnResult, weak,
                                        generation, std::move(text),
                                        result && result.isFinal, end));
                   }];
  task_started_ = base::TimeTicks::Now();
}

void AuxAppleSpeechStream::EndTask() {
  platform_->Cancel();
  partial_.clear();
  ++generation_;
}

void AuxAppleSpeechStream::RetireTask() {
  if (!partial_.empty() && on_result_) {
    std::string final_text = std::move(partial_);
    partial_.clear();
    on_result_.Run(final_text, /*is_final=*/true);
  }
  EndTask();
}

void AuxAppleSpeechStream::AppendFloatMono(base::span<const float> samples,
                                           int sample_rate) {
  if (samples.empty() || sample_rate <= 0 || !PrepareTaskForAudio()) {
    return;
  }
  AVAudioPCMBuffer* pcm = [[AVAudioPCMBuffer alloc]
      initWithPCMFormat:platform_->FormatForRate(sample_rate)
          frameCapacity:static_cast<AVAudioFrameCount>(samples.size())];
  if (!pcm) {
    return;
  }
  pcm.frameLength = static_cast<AVAudioFrameCount>(samples.size());
  // SAFETY: AVAudioPCMBuffer allocated samples.size() frames for channel 0.
  const base::span<float> out =
      UNSAFE_BUFFERS(base::span(pcm.floatChannelData[0], samples.size()));
  std::ranges::copy(samples, out.begin());
  [platform_->request appendAudioPCMBuffer:pcm];
}

void AuxAppleSpeechStream::AppendInt16Interleaved(
    base::span<const int16_t> samples,
    int frame_count,
    int channel_count,
    int sample_rate) {
  if (frame_count <= 0 || channel_count <= 0 || sample_rate <= 0 ||
      samples.size() !=
          static_cast<size_t>(frame_count) * static_cast<size_t>(channel_count) ||
      !PrepareTaskForAudio()) {
    return;
  }
  AVAudioPCMBuffer* pcm = [[AVAudioPCMBuffer alloc]
      initWithPCMFormat:platform_->FormatForRate(sample_rate)
          frameCapacity:static_cast<AVAudioFrameCount>(frame_count)];
  if (!pcm) {
    return;
  }
  pcm.frameLength = static_cast<AVAudioFrameCount>(frame_count);
  // SAFETY: AVAudioPCMBuffer allocated frame_count frames for channel 0.
  const base::span<float> out = UNSAFE_BUFFERS(
      base::span(pcm.floatChannelData[0], static_cast<size_t>(frame_count)));
  for (int frame = 0; frame < frame_count; ++frame) {
    int sum = 0;
    for (int channel = 0; channel < channel_count; ++channel) {
      sum += samples[static_cast<size_t>(frame * channel_count + channel)];
    }
    out[static_cast<size_t>(frame)] =
        static_cast<float>(sum) / (channel_count * 32768.0f);
  }
  [platform_->request appendAudioPCMBuffer:pcm];
}

void AuxAppleSpeechStream::OnResult(uint64_t generation,
                                    std::string transcript,
                                    bool is_final,
                                    TaskEnd end) {
  if (state_ != State::kRunning || generation != generation_) {
    return;
  }
  if (end != TaskEnd::kNone && marked_done_) {
    Stop();
    return;
  }
  if (end == TaskEnd::kBenignError) {
    RetireTask();
    return;
  }
  if (end == TaskEnd::kFailed) {
    if (!partial_.empty()) {
      consecutive_failures_ = 0;
    } else if (++consecutive_failures_ >= kMaxConsecutiveFailures) {
      Fail();
      return;
    }
    RetireTask();
    return;
  }
  consecutive_failures_ = 0;
  if (is_final) {
    if (!transcript.empty() && on_result_) {
      on_result_.Run(transcript, /*is_final=*/true);
    }
    if (marked_done_) {
      Stop();
      return;
    }
    EndTask();
    return;
  }
  if (transcript.empty() || transcript == partial_) {
    return;
  }
  partial_ = transcript;
  if (on_result_) {
    on_result_.Run(transcript, /*is_final=*/false);
  }
}

void AuxAppleSpeechStream::SetLanguage(const std::string& language) {
  if (language == language_) {
    return;
  }
  language_ = language;
  if (state_ == State::kRunning) {
    consecutive_failures_ = 0;
    RetireTask();
  }
}

void AuxAppleSpeechStream::SetAcceptingAudio(bool accepting) {
  accepting_audio_ = accepting;
}

void AuxAppleSpeechStream::MarkDone() {
  marked_done_ = true;
  if (state_ != State::kRunning || !platform_->request) {
    Stop();
    return;
  }
  [platform_->request endAudio];
}

void AuxAppleSpeechStream::Fail() {
  if (state_ == State::kStopped) {
    return;
  }
  auto on_error = std::move(on_error_);
  if (on_error) {
    std::move(on_error).Run();
  }
  Stop();
}

void AuxAppleSpeechStream::Stop() {
  if (state_ == State::kStopped) {
    return;
  }
  state_ = State::kStopped;
  platform_->Cancel();
  auto on_stopped = std::move(on_stopped_);
  if (on_stopped) {
    std::move(on_stopped).Run();
  }
}

}  // namespace speech
