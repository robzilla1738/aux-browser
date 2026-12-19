// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// Silent Audio Brain: zero-bot, opt-in per-tab on-device audio capture,
// Apple Speech recognition, optional local microphone mix, optional VAD-gated
// PCM bridge, Calendar meeting enrichment, and native UI state.
#ifndef CHROME_BROWSER_AUX_AUX_AUDIO_BRAIN_H_
#define CHROME_BROWSER_AUX_AUX_AUDIO_BRAIN_H_

#include <cstdint>
#include <deque>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "base/callback_list.h"
#include "base/containers/span.h"
#include "base/functional/callback.h"
#include "base/time/time.h"
#include "base/values.h"
#include "chrome/browser/ui/views/frame/aux_app_preview_model.h"
#include "third_party/skia/include/core/SkColor.h"
#include "url/gurl.h"

class Profile;
namespace content {
class WebContents;
}

namespace aux::audio_brain {

// Profile pref: dictionary of hosts where the user chose "Don't suggest on this
// site" from the Audio Brain nudge pill context menu.
inline constexpr char kNudgeSuppressedHostsPref[] =
    "aux.audio_brain.nudge_suppressed_hosts";

enum class PageKind { kMeeting, kVideo, kPodcast, kLivestream, kAudio };
std::string_view PageKindName(PageKind kind);

enum class MeetingService {
  kGoogleMeet,
  kTeams,
  kZoom,
  kSlackHuddle,
  kWebex,
  kOther,
};
std::string_view MeetingServiceName(MeetingService service);

enum class SessionStatus { kIdle, kRecording, kPaused, kDistilling, kError };
std::string_view SessionStatusName(SessionStatus status);
SessionStatus ParseSessionStatus(std::string_view status);

enum class SttMode { kAppleOnDevice, kPcmBridge, kBoth };
SttMode ParseSttMode(std::string_view mode);
std::string_view SttModeName(SttMode mode);

struct PageClassification {
  PageKind kind = PageKind::kAudio;
  std::optional<MeetingService> meeting_service;
  bool is_meeting_url = false;
  bool operator==(const PageClassification&) const = default;
};

// Classifies a URL using exact host and path rules (never substring guesses).
PageClassification ClassifyUrl(const GURL& url);

struct CalendarMatch {
  app_preview::CalendarEvent event;
  bool url_matched = false;
};

// Finds an active or imminent meeting (within 5 minutes before start through
// end) matching |tab_url|. Exact join-URL match takes priority, including
// Zoom /j/<id> vs web client /wc/<id>/join equivalence.
std::optional<CalendarMatch> MatchCalendarMeeting(
    const std::vector<app_preview::CalendarEvent>& events,
    const GURL& tab_url,
    base::Time now);

// Looks up an active/imminent meeting from AuxAppPreviewSource / AuxMacCalendar
// for |profile| and |tab_url|.
std::optional<CalendarMatch> FindActiveMeetingForTab(
    Profile* profile,
    const GURL& tab_url,
    base::Time now = base::Time::Now());

// Perceptual loudness in [0, 1] from RMS decibels (-55 dB silence to -5 dB).
float ComputePerceptualLevel(base::span<const float> samples);

// Encodes 16kHz mono 16-bit signed PCM samples as a standard RIFF/WAVE payload.
std::vector<uint8_t> EncodeWav16kMono(base::span<const int16_t> samples);

// Resamples mono float audio to 16kHz, applies simple RMS voice activity
// detection, and emits ~6s (or utterance-pause) WAV chunks for pcm-bridge STT.
class PcmVadChunker final {
 public:
  struct Chunk {
    std::vector<uint8_t> wav_bytes;
    int duration_ms = 0;
  };

  PcmVadChunker();
  ~PcmVadChunker();
  PcmVadChunker(const PcmVadChunker&) = delete;
  PcmVadChunker& operator=(const PcmVadChunker&) = delete;

  std::optional<Chunk> Push(base::span<const float> mono_samples,
                            int sample_rate);
  std::optional<Chunk> Flush();
  void Reset();

 private:
  void ResampleInto(base::span<const float> mono_samples,
                    int sample_rate,
                    std::vector<int16_t>* out);
  void ResetResampler();
  Chunk DrainChunk();

  std::vector<int16_t> pcm_16k_;
  std::deque<int16_t> pre_roll_;
  bool has_speech_ = false;
  size_t trailing_silence_samples_ = 0;
  // Phase-continuous anti-aliased resampler state across Push() calls.
  int last_sample_rate_ = 0;
  std::vector<float> resample_carry_;
  double resample_phase_ = 0.0;
  float lowpass_state_ = 0.0f;
};

// Pure pill visibility policy for LocationBarView's AuxAudioBrainPill.
struct PillDecision {
  bool visible = false;
  bool is_nudge = false;
  SessionStatus status = SessionStatus::kIdle;
  bool operator==(const PillDecision&) const = default;
};

PillDecision EvaluatePillVisibility(SessionStatus status,
                                    bool is_audible,
                                    bool is_meeting_url,
                                    bool has_calendar_url_match,
                                    bool dismissed_for_tab,
                                    bool site_suppressed,
                                    bool since_visit_showing);

// Formats elapsed milliseconds as "04:12" (< 1 hour) or "1:04:12" (>= 1 hour).
std::u16string FormatElapsedClock(int64_t elapsed_ms);

// Unified semantic recording indicator colors mirrored from web
// `--aux-recording` / `--aux-ab-live` (light-dark(#c62828, #ff6b6b)).
inline constexpr SkColor kRecordingDotLight = SkColorSetRGB(0xC6, 0x28, 0x28);
inline constexpr SkColor kRecordingDotDark = SkColorSetRGB(0xFF, 0x6B, 0x6B);

// Composites |overlay_fill| over |surface_bg| over |backing_bg| preserving
// alpha (including translucent 56% macOS glass) and selects a solid AA-verified
// recording dot color matching the unified web/native recording token.
SkColor PickRecordingDotColor(SkColor overlay_fill,
                              SkColor surface_bg,
                              SkColor backing_bg,
                              SkColor ink);

// Platform capture interface implemented in aux_audio_brain_mac.mm and
// overrideable in unit tests.
struct CaptureCallbacks {
  CaptureCallbacks();
  CaptureCallbacks(CaptureCallbacks&&) noexcept;
  CaptureCallbacks& operator=(CaptureCallbacks&&) noexcept;
  ~CaptureCallbacks();

  base::RepeatingCallback<void(const std::string& source,
                               const std::string& text,
                               bool is_final)>
      on_segment;
  base::RepeatingCallback<void(const std::string& source,
                               std::vector<uint8_t> wav_bytes,
                               int duration_ms)>
      on_pcm_chunk;
  // Pre-encoded off-UI-thread variant so Base64Encode never runs on UI thread.
  base::RepeatingCallback<void(const std::string& source,
                               std::string wav_base64,
                               int duration_ms)>
      on_pcm_chunk_base64;
  base::RepeatingCallback<void(bool mic_enabled,
                               bool mic_authorized,
                               const std::string& error)>
      on_mic_changed;
  base::RepeatingCallback<void(const std::string& error)> on_fatal_error;
};

class CaptureBackend {
 public:
  virtual ~CaptureBackend() = default;
  virtual bool Start(content::WebContents* contents,
                     bool include_mic,
                     const std::string& language,
                     SttMode stt_mode,
                     std::string* error_out) = 0;
  virtual void SetPaused(bool paused) = 0;
  virtual void SetMicEnabled(bool enabled) = 0;
  virtual void Stop() = 0;
  virtual float tab_level() const = 0;
  virtual float mic_level() const = 0;
};

// Implemented in aux_audio_brain_mac.mm.
std::unique_ptr<CaptureBackend> CreatePlatformCaptureBackend(
    CaptureCallbacks callbacks);
bool IsSpeechAuthorized();
bool IsMicAuthorized();
std::string_view GetSpeechAuthStatusName();
std::string_view GetMicAuthStatusName();
bool IsOnDeviceSpeechSupported(const std::string& language = std::string());

struct StartOptions {
  bool include_mic = false;
  std::string language;
  SttMode stt_mode = SttMode::kAppleOnDevice;
  bool open_panel = true;
};

struct UiState {
  SessionStatus status = SessionStatus::kIdle;
  int64_t elapsed_ms = 0;
  bool mic_enabled = false;
  int segment_count = 0;
  std::string title;
  std::string session_id;
  bool nudge_dismissed = false;
};

// Explicit opt-in session control. Capture NEVER starts without StartSession.
base::DictValue StartSession(content::WebContents* contents,
                             const StartOptions& options);
base::DictValue StopSession(content::WebContents* contents,
                            std::string_view reason = "user");
base::DictValue PauseSession(content::WebContents* contents);
base::DictValue ResumeSession(content::WebContents* contents);
base::DictValue SetSessionMic(content::WebContents* contents, bool enabled);
base::DictValue GetStatus(Profile* profile,
                          std::optional<int> tab_id = std::nullopt);
base::DictValue GetMeetingHint(content::WebContents* contents);

// Nudge dismissal & per-site suppression.
void DismissNudge(content::WebContents* contents, bool suppress_site = false);
bool IsSiteNudgeSuppressed(Profile* profile, const GURL& url);
void SetSiteNudgeSuppressed(Profile* profile,
                            const GURL& url,
                            bool suppressed);

// Extension UI state sync & native UI state read.
void SyncUiState(content::WebContents* contents,
                 SessionStatus status,
                 std::optional<int64_t> elapsed_ms,
                 std::optional<bool> mic_enabled,
                 std::optional<int> segment_count,
                 std::optional<std::string> title);
UiState GetUiState(content::WebContents* contents);

// Opens Aux's docked Agent Side Panel beside |contents| (in the tab's normal
// browser window for Vertical/Horizontal tabs and Split View, or the main Aux
// window for Little Aux popups). Never toggles an already-open panel closed.
bool OpenSidePanelForTab(content::WebContents* contents);

// Dispatches a native pill / row / keyboard shortcut action to the extension.
void DispatchUiAction(content::WebContents* contents,
                      std::string_view action,
                      std::optional<bool> include_mic = std::nullopt);

// Dispatches a one-time 'meeting-nudge' event for the current page if eligible.
void NotifyMeetingNudgeIfEligible(content::WebContents* contents);

// Notifies native UI views whenever Audio Brain state changes in |profile|.
base::CallbackListSubscription AddStateCallback(
    Profile* profile,
    base::RepeatingClosure callback);

// Test hooks for unit tests.
using CaptureBackendFactory =
    base::RepeatingCallback<std::unique_ptr<CaptureBackend>(CaptureCallbacks)>;
void SetCaptureBackendFactoryForTesting(CaptureBackendFactory factory);

using EventObserverForTesting =
    base::RepeatingCallback<void(const base::DictValue&)>;
void SetEventObserverForTesting(EventObserverForTesting observer);

using SidePanelOpenerForTesting =
    base::RepeatingCallback<void(content::WebContents*)>;
void SetSidePanelOpenerForTesting(SidePanelOpenerForTesting opener);

}  // namespace aux::audio_brain

#endif  // CHROME_BROWSER_AUX_AUX_AUDIO_BRAIN_H_
