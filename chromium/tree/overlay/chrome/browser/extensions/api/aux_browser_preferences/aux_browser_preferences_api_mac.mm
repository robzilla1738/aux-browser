// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#import <AVFoundation/AVFoundation.h>
#import <AudioToolbox/AudioToolbox.h>
#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <Speech/Speech.h>
#import <UserNotifications/UserNotifications.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <memory>
#include <mutex>
#include <string>
#include <utility>
#include <vector>

#include "base/apple/bundle_locations.h"
#include "base/apple/bridging.h"
#include "base/apple/foundation_util.h"
#include "base/apple/scoped_cftyperef.h"
#include "base/compiler_specific.h"
#include "base/containers/span.h"
#include "base/functional/bind.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/functional/callback.h"
#include "base/location.h"
#include "base/mac/mac_util.h"
#include "base/no_destructor.h"
#include "base/strings/sys_string_conversions.h"
#include "base/task/bind_post_task.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/thread_pool.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/unguessable_token.h"
#include "base/values.h"
#import "chrome/browser/aux_sparkle_updater.h"  // nogncheck
#include "chrome/browser/browser_process.h"
#include "chrome/browser/mac/dock.h"
#include "chrome/browser/notifications/mac/notification_platform_bridge_mac.h"

extern "C" {
pid_t responsibility_get_pid_responsible_for_pid(pid_t);
}

namespace extensions {
namespace {
CFStringRef AuxVibrancyDomain() {
  return CFSTR("dev.aux.browser");
}

// Dictation: one session at a time, owned on the UI sequence. Apple's callbacks
// arrive on their own queues and only post back here, tagged with the session's
// generation so a late callback from a replaced session is ignored. Audio tap
// buffers are copied and appended to SFSpeechAudioBufferRecognitionRequest off
// the real-time CoreAudio thread via |audio_runner|.
using StartDone = base::OnceCallback<void(std::string error)>;
using StopDone = base::OnceCallback<void(std::string text, std::string error)>;
constexpr base::TimeDelta kDictationLimit = base::Minutes(2);
constexpr base::TimeDelta kFinalResultWait = base::Seconds(5);
// Apple SFSpeechRecognizer stops accepting audio near ~60 s per task; rotate at
// 50 s so long dictation sessions continue seamlessly up to kDictationLimit.
constexpr base::TimeDelta kTaskRotateInterval = base::Seconds(50);
constexpr base::TimeDelta kConfigChangeDebounce = base::Milliseconds(150);
constexpr base::TimeDelta kConfigRecoveryRetry = base::Milliseconds(350);
constexpr int kMaxTaskRecoveryFailures = 3;
constexpr int kMaxEngineRecoveryRetries = 2;

struct DictationAudioSink {
  std::atomic<bool> active{true};
  std::mutex mutex;
  SFSpeechAudioBufferRecognitionRequest* __strong request = nil;
};

struct Dictation {
  int generation = 0;
  int task_generation = 0;
  int consecutive_task_failures = 0;
  int engine_recovery_retries = 0;
  bool active = false;
  bool finished = false;
  bool stopping = false;
  std::string committed_text;
  std::string current_segment;
  std::string text;
  std::string error;
  std::vector<std::string> vocabulary;
  StartDone start_done;
  StopDone stop_done;
  base::OneShotTimer timer;
  base::OneShotTimer rotate_timer;
  base::OneShotTimer config_change_timer;
  scoped_refptr<base::SequencedTaskRunner> audio_runner;
  std::shared_ptr<DictationAudioSink> audio_sink;
  SFSpeechRecognizer* __strong recognizer = nil;
  AVAudioEngine* __strong engine = nil;
  id __strong config_observer = nil;
  SFSpeechAudioBufferRecognitionRequest* __strong request = nil;
  SFSpeechRecognitionTask* __strong task = nil;
};
Dictation& CurrentDictation() {
  static base::NoDestructor<Dictation> dictation;
  return *dictation;
}
// The microphone level the audio tap last measured, 0 to 1. The tap runs on the audio
// thread, so it is the one value shared without posting.
std::atomic<float> g_dictation_level{0};

std::string CombineDictationText(const std::string& committed,
                                 const std::string& segment) {
  if (committed.empty()) return segment;
  if (segment.empty()) return committed;
  return committed + " " + segment;
}

void UpdateDictationText(Dictation& d) {
  d.text = CombineDictationText(d.committed_text, d.current_segment);
}

// A buffer's loudness on a perceptual scale across ALL channels (so multi-input
// USB audio interfaces using channel 2+ still register): RMS in decibels,
// -55 dB silence to -5 dB loud.
float BufferLevel(AVAudioPCMBuffer* buffer) {
  if (!buffer || !buffer.floatChannelData || buffer.frameLength == 0 ||
      buffer.format.channelCount == 0) {
    return 0;
  }
  const size_t frames = buffer.frameLength;
  const size_t channels = buffer.format.channelCount;
  double sum = 0;
  if (channels == 1) {
    // SAFETY: AVAudioPCMBuffer guarantees frameLength samples in channel 0.
    UNSAFE_BUFFERS(const base::span<const float> samples(
        buffer.floatChannelData[0], frames));
    for (const float sample : samples) {
      sum += static_cast<double>(sample) * static_cast<double>(sample);
    }
  } else {
    const double inv_channels = 1.0 / static_cast<double>(channels);
    for (size_t f = 0; f < frames; ++f) {
      double mixed = 0.0;
      for (size_t c = 0; c < channels; ++c) {
        // SAFETY: floatChannelData has channelCount arrays of frameLength floats.
        UNSAFE_BUFFERS(mixed += buffer.floatChannelData[c][f]);
      }
      mixed *= inv_channels;
      sum += mixed * mixed;
    }
  }
  const double rms = std::sqrt(sum / static_cast<double>(frames));
  const double db = 20 * std::log10(std::max(rms, 1e-6));
  return static_cast<float>(std::clamp((db + 55) / 50, 0.0, 1.0));
}

AVAudioPCMBuffer* CopyPcmBuffer(AVAudioPCMBuffer* buffer) {
  if (!buffer || !buffer.floatChannelData || buffer.frameLength == 0) {
    return nil;
  }
  const AVAudioFrameCount frames = buffer.frameLength;
  AVAudioPCMBuffer* copy =
      [[AVAudioPCMBuffer alloc] initWithPCMFormat:buffer.format
                                    frameCapacity:frames];
  if (!copy || !copy.floatChannelData) {
    return nil;
  }
  copy.frameLength = frames;
  const size_t channels = buffer.format.channelCount;
  for (size_t c = 0; c < channels; ++c) {
    // SAFETY: Both source and copy hold frameLength floats per channel.
    UNSAFE_BUFFERS(const base::span<const float> src(
        buffer.floatChannelData[c], frames));
    UNSAFE_BUFFERS(const base::span<float> dst(
        copy.floatChannelData[c], frames));
    std::ranges::copy(src, dst.begin());
  }
  return copy;
}

void StopAudioEngineOnly(Dictation& d) {
  d.config_change_timer.Stop();
  g_dictation_level.store(0, std::memory_order_relaxed);
  if (d.config_observer) {
    [[NSNotificationCenter defaultCenter] removeObserver:d.config_observer];
    d.config_observer = nil;
  }
  if (d.engine) {
    [d.engine.inputNode removeTapOnBus:0];
    [d.engine stop];
    d.engine = nil;
  }
}

void StopAudio(Dictation& d) {
  if (d.audio_sink) {
    d.audio_sink->active.store(false, std::memory_order_release);
    std::lock_guard<std::mutex> lock(d.audio_sink->mutex);
    d.audio_sink->request = nil;
  }
  StopAudioEngineOnly(d);
  d.rotate_timer.Stop();
  [d.request endAudio];
}
// Ends the session; a pending start or stop learns the outcome.
void FinishDictation(std::string error) {
  auto& d = CurrentDictation();
  StopAudio(d);
  [d.task cancel];
  d.task = nil;
  d.request = nil;
  d.recognizer = nil;
  d.audio_sink.reset();
  d.vocabulary.clear();
  d.timer.Stop();
  d.rotate_timer.Stop();
  d.config_change_timer.Stop();
  UpdateDictationText(d);
  if (d.error.empty()) d.error = std::move(error);
  d.finished = true;
  d.stopping = false;
  if (d.start_done) {
    d.active = false;
    std::move(d.start_done).Run(d.error.empty() ? "Dictation stopped." : d.error);
  }
  if (d.stop_done) {
    d.active = false;
    std::move(d.stop_done).Run(std::exchange(d.text, {}), std::exchange(d.error, {}));
  }
}
// Stops the microphone and waits briefly for the recognizer's final result.
void EndDictationAudio() {
  auto& d = CurrentDictation();
  d.stopping = true;
  StopAudio(d);
  d.timer.Start(FROM_HERE, kFinalResultWait, base::BindOnce(&FinishDictation, std::string()));
}

void StartRecognitionTask(int generation);
void RecoverDictationEngine(int generation);

void RotateDictationTask(int generation) {
  auto& d = CurrentDictation();
  if (generation != d.generation || d.finished || d.stopping) return;
  if (!d.current_segment.empty()) {
    d.committed_text = CombineDictationText(d.committed_text, d.current_segment);
    d.current_segment.clear();
    UpdateDictationText(d);
  }
  SFSpeechAudioBufferRecognitionRequest* old_request = d.request;
  SFSpeechRecognitionTask* old_task = d.task;
  d.request = nil;
  d.task = nil;
  StartRecognitionTask(generation);
  [old_request endAudio];
  [old_task cancel];
}

void OnDictationResult(int generation,
                       int task_generation,
                       std::string text,
                       bool is_final,
                       bool failed) {
  auto& d = CurrentDictation();
  if (generation != d.generation || task_generation != d.task_generation ||
      d.finished) {
    return;
  }
  if (!text.empty()) {
    d.current_segment = std::move(text);
    d.consecutive_task_failures = 0;
    UpdateDictationText(d);
  }
  if (is_final || failed) {
    if (d.stopping || d.stop_done) {
      FinishDictation(std::string());
      return;
    }
    // Seamless mid-session task rotation (e.g. Apple's 60s task boundary or
    // silence timeout) while the user is still dictating.
    if (failed && d.current_segment.empty()) {
      if (++d.consecutive_task_failures >= kMaxTaskRecoveryFailures) {
        FinishDictation(d.text.empty()
                            ? "Dictation stopped unexpectedly. Try again."
                            : std::string());
        return;
      }
    }
    RotateDictationTask(generation);
  }
}

void StartRecognitionTask(int generation) {
  auto& d = CurrentDictation();
  if (generation != d.generation || d.finished || d.stopping) return;
  if (!d.recognizer || !d.recognizer.isAvailable) {
    return FinishDictation(
        "Dictation isn't available for your language right now.");
  }
  d.task_generation++;
  const int task_gen = d.task_generation;
  SFSpeechAudioBufferRecognitionRequest* request =
      [[SFSpeechAudioBufferRecognitionRequest alloc] init];
  request.shouldReportPartialResults = YES;
  request.addsPunctuation = YES;
  if (!d.vocabulary.empty()) {
    NSMutableArray<NSString*>* terms =
        [NSMutableArray arrayWithCapacity:d.vocabulary.size()];
    for (const std::string& word : d.vocabulary) {
      [terms addObject:base::SysUTF8ToNSString(word)];
    }
    request.contextualStrings = terms;
  }
  // Audio stays on this Mac wherever the language supports it.
  if (d.recognizer.supportsOnDeviceRecognition) {
    request.requiresOnDeviceRecognition = YES;
  }
  d.request = request;
  if (d.audio_sink) {
    std::lock_guard<std::mutex> lock(d.audio_sink->mutex);
    d.audio_sink->request = request;
  }
  auto runner = base::SequencedTaskRunner::GetCurrentDefault();
  d.task = [d.recognizer
      recognitionTaskWithRequest:request
                   resultHandler:^(SFSpeechRecognitionResult* result,
                                   NSError* failure) {
                     runner->PostTask(
                         FROM_HERE,
                         base::BindOnce(
                             &OnDictationResult, generation, task_gen,
                             base::SysNSStringToUTF8(
                                 result.bestTranscription.formattedString ?: @""),
                             result.isFinal, failure != nil));
                   }];
  d.rotate_timer.Start(FROM_HERE, kTaskRotateInterval,
                       base::BindOnce(&RotateDictationTask, generation));
}

bool StartDictationEngine(int generation, std::string* error_out) {
  auto& d = CurrentDictation();
  StopAudioEngineOnly(d);
  AVAudioEngine* engine = [[AVAudioEngine alloc] init];
  AVAudioInputNode* input = engine.inputNode;
  AVAudioFormat* format = [input outputFormatForBus:0];
  if (!format || format.sampleRate <= 0 || format.channelCount == 0) {
    if (error_out) *error_out = "No microphone is available.";
    return false;
  }
  auto audio_runner = d.audio_runner;
  std::shared_ptr<DictationAudioSink> sink = d.audio_sink;
  [input installTapOnBus:0
              bufferSize:1024
                  format:format
                   block:^(AVAudioPCMBuffer* buffer, AVAudioTime* when) {
                     g_dictation_level.store(BufferLevel(buffer),
                                             std::memory_order_relaxed);
                     if (!sink || !sink->active.load(std::memory_order_acquire)) {
                       return;
                     }
                     AVAudioPCMBuffer* copy = CopyPcmBuffer(buffer);
                     if (!copy) return;
                     audio_runner->PostTask(
                         FROM_HERE,
                         base::BindOnce(
                             [](std::shared_ptr<DictationAudioSink> s,
                                AVAudioPCMBuffer* buf) {
                               if (!s->active.load(std::memory_order_acquire)) {
                                 return;
                               }
                               SFSpeechAudioBufferRecognitionRequest* req = nil;
                               {
                                 std::lock_guard<std::mutex> lock(s->mutex);
                                 req = s->request;
                               }
                               if (req) {
                                 [req appendAudioPCMBuffer:buf];
                               }
                             },
                             sink, copy));
                   }];
  [engine prepare];
  NSError* error = nil;
  if (![engine startAndReturnError:&error]) {
    [input removeTapOnBus:0];
    if (error_out) *error_out = "The microphone couldn't start.";
    return false;
  }
  d.engine = engine;
  d.engine_recovery_retries = 0;
  auto ui_runner = base::SequencedTaskRunner::GetCurrentDefault();
  d.config_observer = [[NSNotificationCenter defaultCenter]
      addObserverForName:AVAudioEngineConfigurationChangeNotification
                  object:engine
                   queue:nil
              usingBlock:^(NSNotification* /*note*/) {
                ui_runner->PostTask(
                    FROM_HERE,
                    base::BindOnce(
                        [](int gen) {
                          auto& cur = CurrentDictation();
                          if (gen != cur.generation || cur.finished ||
                              cur.stopping) {
                            return;
                          }
                          cur.config_change_timer.Start(
                              FROM_HERE, kConfigChangeDebounce,
                              base::BindOnce(&RecoverDictationEngine, gen));
                        },
                        generation));
              }];
  return true;
}

void RecoverDictationEngine(int generation) {
  auto& d = CurrentDictation();
  if (generation != d.generation || d.finished || d.stopping) return;
  std::string err;
  if (StartDictationEngine(generation, &err)) {
    return;
  }
  if (++d.engine_recovery_retries <= kMaxEngineRecoveryRetries) {
    d.config_change_timer.Start(
        FROM_HERE, kConfigRecoveryRetry,
        base::BindOnce(&RecoverDictationEngine, generation));
    return;
  }
  FinishDictation(d.text.empty() ? std::move(err) : std::string());
}

void BeginRecognition(int generation) {
  auto& d = CurrentDictation();
  if (generation != d.generation || d.finished) return;
  // The recognizer follows the Mac's language and region.
  d.recognizer = [[SFSpeechRecognizer alloc] init];
  if (!d.recognizer || !d.recognizer.isAvailable) {
    d.recognizer = [[SFSpeechRecognizer alloc]
        initWithLocale:[NSLocale localeWithLocaleIdentifier:@"en-US"]];
  }
  if (!d.recognizer || !d.recognizer.isAvailable)
    return FinishDictation("Dictation isn't available for your language right now.");
  if (!d.audio_runner) {
    d.audio_runner = base::ThreadPool::CreateSequencedTaskRunner(
        {base::TaskPriority::USER_VISIBLE,
         base::TaskShutdownBehavior::SKIP_ON_SHUTDOWN});
  }
  d.audio_sink = std::make_shared<DictationAudioSink>();
  StartRecognitionTask(generation);
  if (d.finished) return;
  std::string engine_error;
  if (!StartDictationEngine(generation, &engine_error)) {
    return FinishDictation(std::move(engine_error));
  }
  d.timer.Start(FROM_HERE, kDictationLimit, base::BindOnce(&EndDictationAudio));
  std::move(d.start_done).Run(std::string());
}
void OnMicrophoneAccess(int generation, bool granted) {
  if (generation != CurrentDictation().generation || CurrentDictation().finished) return;
  if (!granted)
    return FinishDictation("Turn on the microphone for Aux in System Settings > Privacy & Security > Microphone.");
  BeginRecognition(generation);
}
void OnSpeechAccess(int generation, SFSpeechRecognizerAuthorizationStatus status) {
  if (generation != CurrentDictation().generation || CurrentDictation().finished) return;
  if (status != SFSpeechRecognizerAuthorizationStatusAuthorized)
    return FinishDictation("Turn on Speech Recognition for Aux in System Settings > Privacy & Security > Speech Recognition.");
  if ([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio] == AVAuthorizationStatusAuthorized)
    return BeginRecognition(generation);
  auto runner = base::SequencedTaskRunner::GetCurrentDefault();
  [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio
                           completionHandler:^(BOOL granted) {
                             runner->PostTask(FROM_HERE, base::BindOnce(&OnMicrophoneAccess, generation, granted));
                           }];
}
// macOS checks speech and microphone access against the app responsible for
// Aux, and ends Aux at once if that app's Info.plist lacks the usage
// descriptions. Opened from Finder or the Dock, Aux answers for itself; started
// from Terminal or another app, it is that app that must carry them. The same
// check Chromium makes before Bluetooth.
std::string DictationLauncherProblem() {
  const pid_t self = getpid();
  const pid_t responsible = responsibility_get_pid_responsible_for_pid(self);
  if (responsible == -1 || responsible == self) return {};
  NSRunningApplication* app =
      [NSRunningApplication runningApplicationWithProcessIdentifier:responsible];
  NSBundle* bundle = app.bundleURL ? [NSBundle bundleWithURL:app.bundleURL] : nil;
  if ([bundle objectForInfoDictionaryKey:@"NSSpeechRecognitionUsageDescription"] &&
      [bundle objectForInfoDictionaryKey:@"NSMicrophoneUsageDescription"])
    return {};
  NSString* name = app.localizedName.length ? app.localizedName : @"the app that opened it";
  return base::SysNSStringToUTF8([NSString stringWithFormat:
      @"Dictation works when Aux is opened from Finder or the Dock. Aux was started by %@, "
      @"which macOS doesn't let use speech recognition.", name]);
}

// The agent's short sounds (a finished chat, a question). System Sound Services
// plays them in the system's sound server, which opens the output device; Aux
// starts no audio IO of its own. A sound played as web audio starts IO from Aux,
// and since macOS 14 that alone asks for the microphone whenever the output
// device also has inputs (a headset, a display with a microphone, a virtual
// Mac's one sound device), though nothing is recorded.
struct AlertSound {
  SystemSoundID id = 0;
  base::FilePath file;
};
AlertSound& CurrentAlertSound() {
  static base::NoDestructor<AlertSound> sound;
  return *sound;
}
void DeleteAlertSoundFile(const base::FilePath& file) {
  base::ThreadPool::PostTask(FROM_HERE, {base::MayBlock(), base::TaskPriority::BEST_EFFORT},
                             base::GetDeleteFileCallback(file));
}
// Ends the sound `id` if it is still the current one: disposing stops it.
void EndAlertSound(SystemSoundID id) {
  auto& current = CurrentAlertSound();
  if (!current.id || current.id != id) return;
  AudioServicesDisposeSystemSoundID(current.id);
  DeleteAlertSoundFile(current.file);
  current = AlertSound();
}
// The sound as a file the sound server can read, or an empty path: the bytes
// must be audio that Audio File Services knows.
base::FilePath WriteAlertSoundFile(std::vector<uint8_t> bytes, std::string extension) {
  base::FilePath folder;
  if (!base::GetTempDir(&folder)) return base::FilePath();
  const base::FilePath file = folder.Append(
      "dev.aux.browser.sound-" + base::UnguessableToken::Create().ToString() + "." + extension);
  if (!base::WriteFile(file, bytes)) return base::FilePath();
  AudioFileID audio = nullptr;
  NSURL* url = base::apple::FilePathToNSURL(file);
  if (AudioFileOpenURL(base::apple::NSToCFPtrCast(url), kAudioFileReadPermission, 0, &audio) != noErr) {
    base::DeleteFile(file);
    return base::FilePath();
  }
  AudioFileClose(audio);
  return file;
}
void OnAlertSoundFile(base::OnceCallback<void(std::string error)> done, base::FilePath file) {
  if (file.empty()) return std::move(done).Run("The system can't play this sound.");
  // One sound at a time: a new one stops the last.
  EndAlertSound(CurrentAlertSound().id);
  SystemSoundID id = 0;
  NSURL* url = base::apple::FilePathToNSURL(file);
  if (AudioServicesCreateSystemSoundID(base::apple::NSToCFPtrCast(url), &id) != noErr || !id) {
    DeleteAlertSoundFile(file);
    return std::move(done).Run("The system can't play this sound.");
  }
  // Aux's own setting decides whether the sound plays, not the system's switch
  // for interface sound effects.
  const UInt32 is_ui_sound = 0;
  AudioServicesSetProperty(kAudioServicesPropertyIsUISound, sizeof(id), &id,
                           sizeof(is_ui_sound), &is_ui_sound);
  auto& current = CurrentAlertSound();
  current.id = id;
  current.file = file;
  auto runner = base::SequencedTaskRunner::GetCurrentDefault();
  AudioServicesPlaySystemSoundWithCompletion(id, ^{
    runner->PostTask(FROM_HERE, base::BindOnce(&EndAlertSound, id));
  });
  std::move(done).Run(std::string());
}
}  // namespace
void PlayAuxAlertSound(std::vector<uint8_t> bytes, std::string extension,
                       base::OnceCallback<void(std::string error)> done) {
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
      base::BindOnce(&WriteAlertSoundFile, std::move(bytes), std::move(extension)),
      base::BindOnce(&OnAlertSoundFile, std::move(done)));
}
void StartAuxDictation(std::vector<std::string> vocabulary, StartDone done) {
  auto& d = CurrentDictation();
  if (d.active) {
    // A new start replaces a session the page lost track of (a reload, say).
    FinishDictation("Dictation was restarted.");
  }
  d.generation++;
  d.task_generation = 0;
  d.consecutive_task_failures = 0;
  d.engine_recovery_retries = 0;
  d.active = true;
  d.finished = false;
  d.stopping = false;
  d.committed_text.clear();
  d.current_segment.clear();
  d.text.clear();
  d.error.clear();
  d.vocabulary = std::move(vocabulary);
  d.start_done = std::move(done);
  if (std::string problem = DictationLauncherProblem(); !problem.empty())
    return FinishDictation(std::move(problem));
  const int generation = d.generation;
  auto runner = base::SequencedTaskRunner::GetCurrentDefault();
  [SFSpeechRecognizer requestAuthorization:^(SFSpeechRecognizerAuthorizationStatus status) {
    runner->PostTask(FROM_HERE, base::BindOnce(&OnSpeechAccess, generation, status));
  }];
}
base::DictValue GetAuxDictationProgress() {
  const auto& d = CurrentDictation();
  const bool listening = d.active && !d.finished && d.engine != nil;
  return base::DictValue()
      .Set("listening", listening)
      .Set("level", listening ? g_dictation_level.load(std::memory_order_relaxed) : 0.0)
      .Set("text", d.text)
      .Set("acceptsVocabulary", true);
}
void StopAuxDictation(StopDone done) {
  auto& d = CurrentDictation();
  if (!d.active) return std::move(done).Run(std::string(), "Dictation isn't running.");
  if (d.stop_done) return std::move(done).Run(std::string(), "Dictation is already stopping.");
  d.stop_done = std::move(done);
  if (d.finished || d.start_done || !d.request) return FinishDictation(std::string());
  EndDictationAudio();
}
bool ReadAuxWindowVibrancyEnabled() {
  const auto domain = AuxVibrancyDomain();
  CFPreferencesAppSynchronize(domain);
  base::apple::ScopedCFTypeRef<CFPropertyListRef> disabled(
      CFPreferencesCopyAppValue(CFSTR("windowBackgroundVibrancyDisabled"), domain));
  // Matches the window bridge: Liquid Glass unless Tinted was chosen.
  if (disabled && CFGetTypeID(disabled.get()) == CFBooleanGetTypeID()) {
    return !CFBooleanGetValue(static_cast<CFBooleanRef>(disabled.get()));
  }
  if (@available(macOS 26, *)) {
    return true;
  }
  return false;
}
bool ReadAuxWindowFrosted() {
  const auto domain = AuxVibrancyDomain();
  CFPreferencesAppSynchronize(domain);
  base::apple::ScopedCFTypeRef<CFPropertyListRef> frosted(
      CFPreferencesCopyAppValue(CFSTR("windowBackgroundFrosted"), domain));
  return frosted && CFGetTypeID(frosted.get()) == CFBooleanGetTypeID() &&
         CFBooleanGetValue(static_cast<CFBooleanRef>(frosted.get()));
}
bool WriteAuxWindowVibrancyEnabled(bool enabled, bool frosted) {
  const auto domain = AuxVibrancyDomain();
  CFPreferencesSetAppValue(CFSTR("windowBackgroundVibrancyDisabled"),
                           enabled ? kCFBooleanFalse : kCFBooleanTrue, domain);
  // Frosted is a kind of transparency: Tinted clears it.
  CFPreferencesSetAppValue(CFSTR("windowBackgroundFrosted"),
                           enabled && frosted ? kCFBooleanTrue : kCFBooleanFalse, domain);
  if (!CFPreferencesAppSynchronize(domain)) {
    return false;
  }
  CFNotificationCenterPostNotification(CFNotificationCenterGetDarwinNotifyCenter(),
                                       domain, nullptr, nullptr, true);
  return true;
}
// Frosted's blur, in points. The window bridge reads the same preference and
// holds it to the same range (kMaxFrostedBlurRadius, kDefaultFrostedBlurRadius
// in native_widget_ns_window_bridge.h).
int AuxWindowBlurMax() {
  return 80;
}
int ReadAuxWindowBlur() {
  const auto domain = AuxVibrancyDomain();
  CFPreferencesAppSynchronize(domain);
  base::apple::ScopedCFTypeRef<CFPropertyListRef> value(
      CFPreferencesCopyAppValue(CFSTR("windowBackgroundBlur"), domain));
  int blur = 20;
  if (value && CFGetTypeID(value.get()) == CFNumberGetTypeID())
    CFNumberGetValue(static_cast<CFNumberRef>(value.get()), kCFNumberIntType, &blur);
  return std::clamp(blur, 0, AuxWindowBlurMax());
}
bool WriteAuxWindowBlur(int blur) {
  const auto domain = AuxVibrancyDomain();
  base::apple::ScopedCFTypeRef<CFNumberRef> value(
      CFNumberCreate(kCFAllocatorDefault, kCFNumberIntType, &blur));
  CFPreferencesSetAppValue(CFSTR("windowBackgroundBlur"), value.get(), domain);
  if (!CFPreferencesAppSynchronize(domain)) {
    return false;
  }
  // Every window follows at once, as it does a change of Transparency.
  CFNotificationCenterPostNotification(CFNotificationCenterGetDarwinNotifyCenter(),
                                       domain, nullptr, nullptr, true);
  return true;
}
base::DictValue ReadAuxDockState() {
  auto state = dock::ChromeIsInTheDock();
  base::DictValue value;
  // Allow Add only when Chromium confirms the app is absent.
  // Keep isAdded true on a failed read for existing clients, and
  // use known to distinguish a failed read from a confirmed result.
  value.Set("supported", true);
  value.Set("isAdded", state != dock::ChromeInDockStatus::kNotPresent);
  value.Set("canAdd", state == dock::ChromeInDockStatus::kNotPresent);
  value.Set("inDock", state == dock::ChromeInDockStatus::kPresent);
  value.Set("known", state != dock::ChromeInDockStatus::kFailure);
  return value;
}
namespace {
std::string AuxNotificationStatusName(UNAuthorizationStatus status) {
  switch (status) {
    case UNAuthorizationStatusAuthorized:
    case UNAuthorizationStatusProvisional:
      return "granted";
    case UNAuthorizationStatusDenied:
      return "denied";
    default:
      return "notDetermined";
  }
}
}  // namespace
// Banners and the Dock badge use Aux's permission; persistent alerts use its
// helper's. Report a grant only when both senders can notify, and ask in the
// blocked sender's process.
void AuxSystemNotifications(bool request, base::OnceCallback<void(std::string status)> done) {
  UNUserNotificationCenter* center = UNUserNotificationCenter.currentNotificationCenter;
  __block auto reply = base::BindPostTaskToCurrentDefault(base::BindOnce(
      [](bool request, base::OnceCallback<void(std::string)> done,
         std::string status) {
        if (status != "granted") {
          std::move(done).Run(std::move(status));
          return;
        }
        auto* bridge = static_cast<NotificationPlatformBridgeMac*>(
            g_browser_process->notification_platform_bridge());
        if (request) {
          bridge->RequestAlertPermission(base::BindOnce(
              [](base::OnceCallback<void(std::string)> done,
                 mac_notifications::mojom::RequestPermissionResult result) {
                using Result =
                    mac_notifications::mojom::RequestPermissionResult;
                const bool granted =
                    result == Result::kPermissionGranted ||
                    result == Result::kPermissionPreviouslyGranted;
                std::move(done).Run(granted ? "granted" : "denied");
              },
              std::move(done)));
          return;
        }
        bridge->GetAlertPermissionStatus(base::BindOnce(
            [](base::OnceCallback<void(std::string)> done,
               mac_notifications::mojom::PermissionStatus status) {
              using Status = mac_notifications::mojom::PermissionStatus;
              if (status == Status::kGranted) {
                std::move(done).Run("granted");
                return;
              }
              std::move(done).Run(status == Status::kDenied ? "denied"
                                                            : "notDetermined");
            },
            std::move(done)));
      },
      request, std::move(done)));
  __block auto open_settings = base::BindPostTaskToCurrentDefault(base::BindOnce([] {
    base::mac::OpenSystemSettingsPane(base::mac::SystemSettingsPane::kNotifications,
                                      base::apple::MainBundleIdentifier());
  }));
  [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings* settings) {
    const UNAuthorizationStatus status = settings.authorizationStatus;
    if (!request || status != UNAuthorizationStatusNotDetermined) {
      if (request && status == UNAuthorizationStatusDenied) std::move(open_settings).Run();
      std::move(reply).Run(AuxNotificationStatusName(status));
      return;
    }
    [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionSound |
                                            UNAuthorizationOptionBadge
                          completionHandler:^(BOOL granted, NSError* error) {
                            std::move(reply).Run(granted ? "granted" : "denied");
                          }];
  }];
}
base::DictValue AddAuxToDock() {
  auto result = dock::AddIcon(base::apple::OuterBundle().bundlePath, nil);
  auto state = ReadAuxDockState();
  state.Set("success", result != dock::AddIconStatus::kFailure);
  return state;
}
// "1.0.0 (77)": the release version and build number assembly stamps into Info.plist.
std::string ReadAuxProductVersion() {
  NSDictionary* info = base::apple::OuterBundle().infoDictionary;
  NSString* version = info[@"CFBundleShortVersionString"];
  NSString* build = info[@"CFBundleVersion"];
  if (![version isKindOfClass:NSString.class] || !version.length) return {};
  if (![build isKindOfClass:NSString.class] || !build.length || [build isEqualToString:version])
    return version.UTF8String;
  return std::string(version.UTF8String) + " (" + build.UTF8String + ")";
}
// "Aux 1.0 Beta (build 420)": the release name Info.plist carries and the build
// number assembly stamps. Without a name, the version stands in for it.
std::string ReadAuxReleaseLabel() {
  NSDictionary* info = base::apple::OuterBundle().infoDictionary;
  NSString* name = info[@"AuxReleaseName"];
  NSString* version = info[@"CFBundleShortVersionString"];
  NSString* build = info[@"CFBundleVersion"];
  if (![version isKindOfClass:NSString.class]) version = nil;
  if (![name isKindOfClass:NSString.class] || !name.length) {
    if (!version.length) return {};
    name = [@"Aux " stringByAppendingString:version];
  }
  if (![build isKindOfClass:NSString.class] || !build.length || [build isEqualToString:version])
    return base::SysNSStringToUTF8(name);
  return base::SysNSStringToUTF8([NSString stringWithFormat:@"%@ (build %@)", name, build]);
}
// The app's Sparkle updater answers. It is looked up by name because only builds
// with Sparkle have it, and those report updates as off without it.
void CheckAuxForUpdates(bool user_initiated,
                        base::OnceCallback<void(std::string status, std::string detail)> done) {
  Class updater_class = NSClassFromString(@"AuxSparkleUpdater");
  AuxSparkleUpdater* updater = [updater_class sharedUpdater];
  if (!updater) {
    std::move(done).Run("disabled", std::string());
    return;
  }
  __block auto reply = std::move(done);
  [updater checkForUpdatesFromSettings:user_initiated
                                 reply:^(NSString* status, NSString* detail) {
    std::move(reply).Run(base::SysNSStringToUTF8(status),
                         detail ? base::SysNSStringToUTF8(detail) : std::string());
  }];
}
// Sparkle's automatic installs. A build without Sparkle has none to switch.
base::DictValue ReadAuxAutomaticUpdates() {
  Class updater_class = NSClassFromString(@"AuxSparkleUpdater");
  AuxSparkleUpdater* updater = [updater_class sharedUpdater];
  const bool available = updater.available;
  return base::DictValue()
      .Set("available", available)
      .Set("enabled", available && updater.automaticallyDownloadsUpdates);
}
bool WriteAuxAutomaticUpdates(bool enabled) {
  Class updater_class = NSClassFromString(@"AuxSparkleUpdater");
  AuxSparkleUpdater* updater = [updater_class sharedUpdater];
  if (!updater.available) {
    return false;
  }
  [updater setAutomaticallyDownloadsUpdates:enabled];
  return true;
}
}  // namespace extensions
