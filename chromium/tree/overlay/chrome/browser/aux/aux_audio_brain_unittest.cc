// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/aux/aux_audio_brain.h"

#include <array>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <memory>
#include <string>
#include <utility>
#include <vector>

#include "base/base64.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/i18n/rtl.h"
#include "base/memory/raw_ptr.h"
#include "base/strings/utf_string_conversions.h"
#include "base/test/icu_test_util.h"
#include "base/time/time.h"
#include "base/values.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/extensions/api/aux_browser_preferences/aux_audio_brain_api.h"
#include "chrome/browser/ui/color/chrome_color_id.h"
#include "chrome/browser/ui/views/aux_audio_brain_row.h"
#include "chrome/browser/ui/views/frame/aux_app_preview_model.h"
#include "chrome/browser/ui/views/frame/aux_audio_brain_pill.h"
#include "chrome/test/base/chrome_render_view_host_test_harness.h"
#include "chrome/test/base/testing_profile.h"
#include "chrome/test/views/chrome_views_test_base.h"
#include "content/public/browser/web_contents.h"
#include "content/public/test/test_renderer_host.h"
#include "content/public/test/web_contents_tester.h"
#include "extensions/browser/api_test_utils.h"
#include "extensions/common/extension.h"
#include "extensions/common/extension_builder.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "ui/accessibility/ax_node_data.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/compositor/canvas_painter.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/codec/png_codec.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/paint_info.h"
#include "ui/views/widget/widget.h"
#include "url/gurl.h"

namespace aux::audio_brain {
namespace {

base::Time Utc(int year, int month, int day, int hour, int minute = 0) {
  base::Time::Exploded exploded = {};
  exploded.year = year;
  exploded.month = month;
  exploded.day_of_month = day;
  exploded.hour = hour;
  exploded.minute = minute;
  base::Time out;
  CHECK(base::Time::FromUTCExploded(exploded, &out));
  return out;
}

std::vector<float> MakeTone(int sample_rate,
                            double seconds,
                            float amplitude = 0.25f) {
  const size_t count = static_cast<size_t>(sample_rate * seconds);
  std::vector<float> samples(count);
  for (size_t i = 0; i < count; ++i) {
    samples[i] = amplitude *
                 std::sin(2.0 * 3.14159265 * 440.0 * static_cast<double>(i) /
                          static_cast<double>(sample_rate));
  }
  return samples;
}

class FakeCaptureBackend final : public CaptureBackend {
 public:
  struct State {
    int created_count = 0;
    int start_count = 0;
    int stop_count = 0;
    bool paused = false;
    bool mic_enabled = false;
    bool last_include_mic = false;
    SttMode last_stt_mode = SttMode::kAppleOnDevice;
    std::string last_language;
    raw_ptr<FakeCaptureBackend> active = nullptr;
  };

  FakeCaptureBackend(CaptureCallbacks callbacks, State* state)
      : callbacks_(std::move(callbacks)), state_(state) {
    ++state_->created_count;
    state_->active = this;
  }

  ~FakeCaptureBackend() override {
    if (state_->active == this) {
      state_->active = nullptr;
    }
  }

  bool Start(content::WebContents* /*contents*/,
             bool include_mic,
             const std::string& language,
             SttMode stt_mode,
             std::string* /*error_out*/) override {
    ++state_->start_count;
    state_->last_include_mic = include_mic;
    state_->mic_enabled = include_mic;
    state_->last_language = language;
    state_->last_stt_mode = stt_mode;
    state_->paused = false;
    return true;
  }

  void SetPaused(bool paused) override { state_->paused = paused; }

  void SetMicEnabled(bool enabled) override {
    state_->mic_enabled = enabled;
    if (callbacks_.on_mic_changed) {
      callbacks_.on_mic_changed.Run(enabled, /*mic_authorized=*/true,
                                    std::string());
    }
  }

  void Stop() override { ++state_->stop_count; }

  float tab_level() const override { return 0.42f; }
  float mic_level() const override { return state_->mic_enabled ? 0.35f : 0.0f; }

  void EmitSegment(const std::string& source,
                   const std::string& text,
                   bool is_final) {
    if (callbacks_.on_segment) {
      callbacks_.on_segment.Run(source, text, is_final);
    }
  }

  void EmitPcmChunk(const std::string& source,
                    std::vector<uint8_t> wav,
                    int duration_ms) {
    if (callbacks_.on_pcm_chunk) {
      callbacks_.on_pcm_chunk.Run(source, std::move(wav), duration_ms);
    }
  }

 private:
  CaptureCallbacks callbacks_;
  raw_ptr<State> state_;
};

TEST(AuxAudioBrainModelTest, ClassifiesMeetingsAndMediaUrls) {
  // Google Meet rooms vs landing page.
  auto meet = ClassifyUrl(GURL("https://meet.google.com/abc-defg-hij?authuser=0"));
  EXPECT_EQ(meet.kind, PageKind::kMeeting);
  EXPECT_EQ(meet.meeting_service, MeetingService::kGoogleMeet);
  EXPECT_TRUE(meet.is_meeting_url);

  auto meet_home = ClassifyUrl(GURL("https://meet.google.com/"));
  EXPECT_FALSE(meet_home.is_meeting_url);

  // Microsoft Teams.
  auto teams = ClassifyUrl(
      GURL("https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0"));
  EXPECT_EQ(teams.kind, PageKind::kMeeting);
  EXPECT_EQ(teams.meeting_service, MeetingService::kTeams);
  EXPECT_TRUE(teams.is_meeting_url);

  auto teams_v2 = ClassifyUrl(GURL("https://teams.microsoft.com/v2/"));
  EXPECT_EQ(teams_v2.meeting_service, MeetingService::kTeams);
  EXPECT_TRUE(teams_v2.is_meeting_url);

  // Zoom web client & invite URLs vs marketing pages.
  auto zoom_wc = ClassifyUrl(GURL("https://app.zoom.us/wc/9876543210/join"));
  EXPECT_EQ(zoom_wc.kind, PageKind::kMeeting);
  EXPECT_EQ(zoom_wc.meeting_service, MeetingService::kZoom);
  EXPECT_TRUE(zoom_wc.is_meeting_url);

  auto zoom_pricing = ClassifyUrl(GURL("https://zoom.us/pricing"));
  EXPECT_FALSE(zoom_pricing.is_meeting_url);

  // Slack Huddles vs regular channel view.
  auto huddle = ClassifyUrl(GURL("https://app.slack.com/huddle/T123/C456"));
  EXPECT_EQ(huddle.kind, PageKind::kMeeting);
  EXPECT_EQ(huddle.meeting_service, MeetingService::kSlackHuddle);
  EXPECT_TRUE(huddle.is_meeting_url);

  auto slack_chat = ClassifyUrl(GURL("https://app.slack.com/client/T123/C456"));
  EXPECT_FALSE(slack_chat.is_meeting_url);

  // Webex.
  auto webex = ClassifyUrl(GURL("https://acme.webex.com/meet/tester"));
  EXPECT_EQ(webex.kind, PageKind::kMeeting);
  EXPECT_EQ(webex.meeting_service, MeetingService::kWebex);
  EXPECT_TRUE(webex.is_meeting_url);

  // Videos, livestreams, podcasts, generic audio.
  EXPECT_EQ(ClassifyUrl(GURL("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).kind,
            PageKind::kVideo);
  EXPECT_EQ(ClassifyUrl(GURL("https://www.loom.com/share/abc123")).kind,
            PageKind::kVideo);
  EXPECT_EQ(ClassifyUrl(GURL("https://www.youtube.com/live/xyz")).kind,
            PageKind::kLivestream);
  EXPECT_EQ(ClassifyUrl(GURL("https://www.twitch.tv/coding")).kind,
            PageKind::kLivestream);
  EXPECT_EQ(ClassifyUrl(GURL("https://podcasts.apple.com/us/podcast/id123")).kind,
            PageKind::kPodcast);
  EXPECT_EQ(ClassifyUrl(GURL("https://open.spotify.com/episode/abc")).kind,
            PageKind::kPodcast);
  EXPECT_EQ(ClassifyUrl(GURL("https://open.spotify.com/track/xyz")).kind,
            PageKind::kAudio);
}

TEST(AuxAudioBrainModelTest, MatchesCalendarEventsWithinLeadWindowAndZoomWeb) {
  const base::Time now = Utc(2026, 12, 9, 15, 0);

  app_preview::CalendarEvent meet_event;
  meet_event.uid = "uid-meet";
  meet_event.series_id = "series-standup";
  meet_event.title = "Q3 Planning";
  meet_event.start = now + base::Minutes(4);
  meet_event.end = now + base::Minutes(34);
  meet_event.join = app_preview::MeetingLink{
      app_preview::MeetingService::kGoogleMeet,
      GURL("https://meet.google.com/abc-defg-hij")};
  meet_event.attendees = {"Alice <alice@example.com>", "Bob <bob@example.com>"};

  app_preview::CalendarEvent zoom_event;
  zoom_event.uid = "uid-zoom";
  zoom_event.title = "Design Review";
  zoom_event.start = now - base::Minutes(10);
  zoom_event.end = now + base::Minutes(20);
  zoom_event.join = app_preview::MeetingLink{
      app_preview::MeetingService::kZoom,
      GURL("https://company.zoom.us/j/9876543210?pwd=secret")};

  app_preview::CalendarEvent too_early;
  too_early.uid = "uid-later";
  too_early.title = "Later Sync";
  too_early.start = now + base::Minutes(6);
  too_early.end = now + base::Minutes(36);
  too_early.join = app_preview::MeetingLink{
      app_preview::MeetingService::kGoogleMeet,
      GURL("https://meet.google.com/zzz-yyyy-xxx")};

  app_preview::CalendarEvent ended;
  ended.uid = "uid-over";
  ended.title = "Ended Call";
  ended.start = now - base::Minutes(60);
  ended.end = now;
  ended.join = app_preview::MeetingLink{
      app_preview::MeetingService::kGoogleMeet,
      GURL("https://meet.google.com/old-call-end")};

  const std::vector<app_preview::CalendarEvent> events = {
      meet_event, zoom_event, too_early, ended};

  // Exact Meet code match ignoring query string.
  auto m1 = MatchCalendarMeeting(
      events, GURL("https://meet.google.com/abc-defg-hij?authuser=2"), now);
  ASSERT_TRUE(m1.has_value());
  EXPECT_TRUE(m1->url_matched);
  EXPECT_EQ(m1->event.title, "Q3 Planning");
  EXPECT_EQ(m1->event.series_id, "series-standup");
  EXPECT_EQ(m1->event.attendees.size(), 2u);

  // Zoom invite /j/<id> matches Zoom Web Client /wc/<id>/join.
  auto m2 = MatchCalendarMeeting(
      events, GURL("https://app.zoom.us/wc/9876543210/join"), now);
  ASSERT_TRUE(m2.has_value());
  EXPECT_TRUE(m2->url_matched);
  EXPECT_EQ(m2->event.uid, "uid-zoom");

  // More than 5 minutes away or already ended does not match.
  EXPECT_FALSE(MatchCalendarMeeting(
      {too_early, ended}, GURL("https://meet.google.com/zzz-yyyy-xxx"), now));
  EXPECT_FALSE(MatchCalendarMeeting(
      {ended}, GURL("https://meet.google.com/old-call-end"), now));
}

TEST(AuxAudioBrainModelTest, EncodesValidWavAndVadGatesSilence) {
  // Pure silence over 6+ seconds is dropped cleanly.
  PcmVadChunker chunker;
  const std::vector<float> silence(16000, 0.0f);
  for (int i = 0; i < 7; ++i) {
    EXPECT_FALSE(chunker.Push(silence, 16000).has_value());
  }
  EXPECT_FALSE(chunker.Flush().has_value());

  // 48kHz speech tone downsamples cleanly to 16kHz and emits a valid WAV at 6s.
  const std::vector<float> tone_48k = MakeTone(48000, 1.0, 0.3f);
  std::optional<PcmVadChunker::Chunk> emitted;
  for (int i = 0; i < 6; ++i) {
    emitted = chunker.Push(tone_48k, 48000);
  }
  ASSERT_TRUE(emitted.has_value());
  EXPECT_EQ(emitted->duration_ms, 6000);
  ASSERT_GT(emitted->wav_bytes.size(), 44u);
  auto tag_at = [&](size_t offset) {
    std::string out(4, '\0');
    for (size_t i = 0; i < 4; ++i) {
      out[i] = static_cast<char>(emitted->wav_bytes[offset + i]);
    }
    return out;
  };
  EXPECT_EQ(tag_at(0), "RIFF");
  EXPECT_EQ(tag_at(8), "WAVE");
  EXPECT_EQ(tag_at(12), "fmt ");
  EXPECT_EQ(tag_at(36), "data");
  // 6s * 16000 Hz * 2 bytes/sample = 192000 PCM bytes + 44 header bytes.
  EXPECT_EQ(emitted->wav_bytes.size(), 44u + 192000u);

  // Utterance followed by trailing silence flushes naturally before 6s.
  chunker.Reset();
  const std::vector<float> speech_16k = MakeTone(16000, 2.0, 0.25f);
  EXPECT_FALSE(chunker.Push(speech_16k, 16000).has_value());
  auto natural_flush = chunker.Push(silence, 16000);
  ASSERT_TRUE(natural_flush.has_value());
  EXPECT_EQ(natural_flush->duration_ms, 3000);
}

TEST(AuxAudioBrainModelTest, PcmVadChunkerPreRollAndPhaseContinuousResampler) {
  // Leading silence is bounded to the 250 ms pre-roll ring buffer, then
  // prepended when speech begins so onset syllables aren't clipped.
  PcmVadChunker chunker;
  const std::vector<float> silence_1s(16000, 0.0f);
  for (int i = 0; i < 4; ++i) {
    EXPECT_FALSE(chunker.Push(silence_1s, 16000).has_value());
  }
  const std::vector<float> speech_1s = MakeTone(16000, 1.0, 0.25f);
  EXPECT_FALSE(chunker.Push(speech_1s, 16000).has_value());
  auto flushed = chunker.Flush();
  ASSERT_TRUE(flushed.has_value());
  // 250 ms pre-roll + 1000 ms speech = 1250 ms.
  EXPECT_EQ(flushed->duration_ms, 1250);

  // 48 kHz in 1024-sample CoreAudio buffers (1024 % 3 == 1): carry-over keeps
  // every single sample so 3 * 1024 = 3072 input frames yields exact 1024
  // output samples (16 kHz) with zero dropped samples.
  chunker.Reset();
  const std::vector<float> chunk_1024 = MakeTone(48000, 1024.0 / 48000.0, 0.3f);
  ASSERT_EQ(chunk_1024.size(), 1024u);
  for (int i = 0; i < 30; ++i) {
    EXPECT_FALSE(chunker.Push(chunk_1024, 48000).has_value());
  }
  auto exact_48k = chunker.Flush();
  ASSERT_TRUE(exact_48k.has_value());
  // 30 * 1024 / 3 = 10240 samples -> 640 ms exact (20480 PCM bytes + 44 header).
  EXPECT_EQ(exact_48k->wav_bytes.size(), 44u + 10240u * 2u);
  EXPECT_EQ(exact_48k->duration_ms, 640);

  // Fractional 44.1 kHz -> 16 kHz across 1024-frame buffers stays continuous.
  chunker.Reset();
  const std::vector<float> tone_44k = MakeTone(44100, 1024.0 / 44100.0, 0.3f);
  for (int i = 0; i < 43; ++i) {
    EXPECT_FALSE(chunker.Push(tone_44k, 44100).has_value());
  }
  auto frac_44k = chunker.Flush();
  ASSERT_TRUE(frac_44k.has_value());
  // 43 * 1024 / 44100 ≈ 0.998 s -> expect within 5 ms of 998 ms.
  EXPECT_GE(frac_44k->duration_ms, 990);
  EXPECT_LE(frac_44k->duration_ms, 1005);
}

TEST(AuxAudioBrainModelTest, EvaluatesPillVisibilityAndTimerFormatting) {
  // Silent meeting tab: no nudge.
  EXPECT_FALSE(
      EvaluatePillVisibility(SessionStatus::kIdle, /*is_audible=*/false,
                             /*is_meeting_url=*/true,
                             /*has_calendar_url_match=*/true, false, false, false)
          .visible);

  // Audible meeting tab: calm nudge shown.
  auto nudge = EvaluatePillVisibility(SessionStatus::kIdle, /*is_audible=*/true,
                                      /*is_meeting_url=*/true, false, false,
                                      false, /*since_visit_showing=*/false);
  EXPECT_TRUE(nudge.visible);
  EXPECT_TRUE(nudge.is_nudge);

  // Hide nudge while AuxSinceVisitPill is active.
  EXPECT_FALSE(EvaluatePillVisibility(SessionStatus::kIdle, /*is_audible=*/true,
                                      /*is_meeting_url=*/true, false, false,
                                      false, /*since_visit_showing=*/true)
                   .visible);

  // Dismissed per-tab or suppressed for site: hidden.
  EXPECT_FALSE(EvaluatePillVisibility(SessionStatus::kIdle, true, true, true,
                                      /*dismissed_for_tab=*/true, false, false)
                   .visible);
  EXPECT_FALSE(EvaluatePillVisibility(SessionStatus::kIdle, true, true, true,
                                      false, /*site_suppressed=*/true, false)
                   .visible);

  // Active recording/paused pill stays visible even when Since Visit shows or
  // tab is momentarily silent.
  auto live = EvaluatePillVisibility(SessionStatus::kRecording, false, false,
                                     false, true, true,
                                     /*since_visit_showing=*/true);
  EXPECT_TRUE(live.visible);
  EXPECT_FALSE(live.is_nudge);

  auto paused = EvaluatePillVisibility(SessionStatus::kPaused, false, false,
                                       false, true, true, true);
  EXPECT_TRUE(paused.visible);
  EXPECT_FALSE(paused.is_nudge);

  EXPECT_EQ(FormatElapsedClock(0), u"00:00");
  EXPECT_EQ(FormatElapsedClock(252000), u"04:12");
  EXPECT_EQ(FormatElapsedClock(3852000), u"1:04:12");
}

class AuxAudioBrainSessionTest : public ChromeRenderViewHostTestHarness {
 protected:
  void SetUp() override {
    ChromeRenderViewHostTestHarness::SetUp();
    SetCaptureBackendFactoryForTesting(base::BindRepeating(
        [](FakeCaptureBackend::State* state, CaptureCallbacks callbacks)
            -> std::unique_ptr<CaptureBackend> {
          return std::make_unique<FakeCaptureBackend>(std::move(callbacks),
                                                      state);
        },
        base::Unretained(&backend_state_)));
    SetEventObserverForTesting(base::BindRepeating(
        [](std::vector<base::DictValue>* events, const base::DictValue& ev) {
          events->push_back(ev.Clone());
        },
        base::Unretained(&events_)));
    SetSidePanelOpenerForTesting(base::BindRepeating(
        [](std::vector<raw_ptr<content::WebContents>>* opened,
           content::WebContents* contents) { opened->push_back(contents); },
        base::Unretained(&side_panel_opens_)));
  }

  void TearDown() override {
    SetCaptureBackendFactoryForTesting(CaptureBackendFactory());
    SetEventObserverForTesting(EventObserverForTesting());
    SetSidePanelOpenerForTesting(SidePanelOpenerForTesting());
    side_panel_opens_.clear();
    ChromeRenderViewHostTestHarness::TearDown();
  }

  const base::DictValue* FindLastEvent(std::string_view kind) const {
    for (auto it = events_.rbegin(); it != events_.rend(); ++it) {
      const auto* k = it->FindString("kind");
      if (k && *k == kind) {
        return &(*it);
      }
    }
    return nullptr;
  }

  FakeCaptureBackend::State backend_state_;
  std::vector<base::DictValue> events_;
  std::vector<raw_ptr<content::WebContents>> side_panel_opens_;
};

TEST_F(AuxAudioBrainSessionTest, ZeroSilentCaptureWithoutExplicitOptIn) {
  NavigateAndCommit(GURL("https://meet.google.com/abc-defg-hij"));

  auto hint = GetMeetingHint(web_contents());
  EXPECT_TRUE(hint.FindBool("success").value_or(false));
  const auto* hint_dict = hint.FindDict("hint");
  ASSERT_TRUE(hint_dict);
  EXPECT_TRUE(hint_dict->FindBool("isMeeting").value_or(false));
  EXPECT_EQ(*hint_dict->FindString("service"), "google-meet");
  EXPECT_EQ(*hint_dict->FindString("meetingService"), "google-meet");

  auto status = GetStatus(profile());
  EXPECT_TRUE(status.FindBool("success").value_or(false));
  EXPECT_TRUE(status.FindList("sessions")->empty());
  EXPECT_TRUE(status.FindString("speechAuthorized") != nullptr);
  EXPECT_TRUE(status.FindString("micAuthorized") != nullptr);

  auto ui = GetUiState(web_contents());
  EXPECT_EQ(ui.status, SessionStatus::kIdle);

  // Critical invariant: no capture backend was ever created or started.
  EXPECT_EQ(backend_state_.created_count, 0);
  EXPECT_EQ(backend_state_.start_count, 0);
}

TEST_F(AuxAudioBrainSessionTest, FullSessionLifecycleAndStateMachine) {
  NavigateAndCommit(GURL("https://meet.google.com/abc-defg-hij"));

  // Start tab-only by default.
  StartOptions opts;
  opts.include_mic = false;
  opts.language = "en-US";
  opts.stt_mode = SttMode::kBoth;
  auto start_res = StartSession(web_contents(), opts);
  ASSERT_TRUE(start_res.FindBool("success").value_or(false));
  EXPECT_EQ(backend_state_.start_count, 1);
  EXPECT_FALSE(backend_state_.last_include_mic);
  EXPECT_EQ(backend_state_.last_stt_mode, SttMode::kBoth);
  ASSERT_TRUE(FindLastEvent("started"));

  // Emit partial + final segments and a PCM chunk.
  ASSERT_TRUE(backend_state_.active);
  backend_state_.active->EmitSegment("tab", "Let's finalize", false);
  backend_state_.active->EmitSegment("tab", "Let's finalize the Q3 cutoff.", true);
  EXPECT_EQ(GetUiState(web_contents()).segment_count, 1);
  const auto* seg = FindLastEvent("segment");
  ASSERT_TRUE(seg);
  EXPECT_EQ(*seg->FindString("source"), "tab");
  EXPECT_TRUE(seg->FindBool("isFinal").value_or(false));

  backend_state_.active->EmitPcmChunk("tab", {1, 2, 3, 4}, 6000);
  const auto* pcm = FindLastEvent("pcm-chunk");
  ASSERT_TRUE(pcm);
  EXPECT_EQ(*pcm->FindString("mimeType"), "audio/wav");
  EXPECT_EQ(*pcm->FindInt("sampleRate"), 16000);
  EXPECT_EQ(*pcm->FindString("wavBase64"), base::Base64Encode({1, 2, 3, 4}));

  // Toggle mic on and off.
  auto mic_on = SetSessionMic(web_contents(), true);
  EXPECT_TRUE(mic_on.FindBool("success").value_or(false));
  EXPECT_TRUE(mic_on.FindBool("enabled").value_or(false));
  EXPECT_TRUE(mic_on.FindBool("micEnabled").value_or(false));
  EXPECT_TRUE(backend_state_.mic_enabled);
  EXPECT_TRUE(GetUiState(web_contents()).mic_enabled);
  ASSERT_TRUE(FindLastEvent("mic-changed"));

  // Pause and resume.
  auto paused = PauseSession(web_contents());
  EXPECT_TRUE(paused.FindBool("success").value_or(false));
  EXPECT_TRUE(backend_state_.paused);
  EXPECT_EQ(GetUiState(web_contents()).status, SessionStatus::kPaused);
  ASSERT_TRUE(FindLastEvent("paused"));

  auto resumed = ResumeSession(web_contents());
  EXPECT_TRUE(resumed.FindBool("success").value_or(false));
  EXPECT_FALSE(backend_state_.paused);
  EXPECT_EQ(GetUiState(web_contents()).status, SessionStatus::kRecording);
  ASSERT_TRUE(FindLastEvent("resumed"));

  // Explicit stop.
  auto stopped = StopSession(web_contents());
  EXPECT_TRUE(stopped.FindBool("success").value_or(false));
  EXPECT_EQ(backend_state_.stop_count, 1);
  EXPECT_TRUE(GetStatus(profile()).FindList("sessions")->empty());
  const auto* stop_ev = FindLastEvent("stopped");
  ASSERT_TRUE(stop_ev);
  EXPECT_EQ(*stop_ev->FindString("reason"), "user");
}

TEST_F(AuxAudioBrainSessionTest, OpensDockedSidePanelOnStartAndUiActions) {
  NavigateAndCommit(GURL("https://meet.google.com/abc-defg-hij"));

  // Native pill / Site Panel / shortcut UI actions dock the Side Chat panel
  // beside the active meeting tab without requiring an extension gesture.
  DispatchUiAction(web_contents(), "start");
  DispatchUiAction(web_contents(), "open-panel");
  DispatchUiAction(web_contents(), "toggle");
  DispatchUiAction(web_contents(), "ask-aux");
  EXPECT_EQ(side_panel_opens_.size(), 4u);

  // Marking a moment or stopping does not re-open the sidebar.
  DispatchUiAction(web_contents(), "mark-moment");
  DispatchUiAction(web_contents(), "stop");
  EXPECT_EQ(side_panel_opens_.size(), 4u);

  // StartSession with open_panel=false skips opening; default open_panel=true opens.
  StartOptions silent;
  silent.open_panel = false;
  ASSERT_TRUE(StartSession(web_contents(), silent).FindBool("success").value_or(false));
  EXPECT_EQ(side_panel_opens_.size(), 4u);
  StopSession(web_contents());

  StartOptions with_panel;
  with_panel.open_panel = true;
  ASSERT_TRUE(StartSession(web_contents(), with_panel).FindBool("success").value_or(false));
  EXPECT_EQ(side_panel_opens_.size(), 5u);
  EXPECT_EQ(side_panel_opens_.back(), web_contents());
}

TEST_F(AuxAudioBrainSessionTest, AutoStopsOnMeetingEndAndCrossOriginNavigation) {
  NavigateAndCommit(GURL("https://meet.google.com/abc-defg-hij"));
  ASSERT_TRUE(StartSession(web_contents(), StartOptions())
                  .FindBool("success")
                  .value_or(false));

  // Navigating from meeting room to Meet landing page ends capture cleanly.
  NavigateAndCommit(GURL("https://meet.google.com/"));
  EXPECT_TRUE(GetStatus(profile()).FindList("sessions")->empty());
  const auto* ended = FindLastEvent("stopped");
  ASSERT_TRUE(ended);
  EXPECT_EQ(*ended->FindString("reason"), "navigated");

  // Start on YouTube video, navigate cross-origin -> ends with "navigated".
  NavigateAndCommit(GURL("https://www.youtube.com/watch?v=test123"));
  ASSERT_TRUE(StartSession(web_contents(), StartOptions())
                  .FindBool("success")
                  .value_or(false));
  NavigateAndCommit(GURL("https://example.org/other"));
  EXPECT_TRUE(GetStatus(profile()).FindList("sessions")->empty());
  const auto* nav_stop = FindLastEvent("stopped");
  ASSERT_TRUE(nav_stop);
  EXPECT_EQ(*nav_stop->FindString("reason"), "navigated");
}

TEST_F(AuxAudioBrainSessionTest, DismissNudgeAndSiteSuppression) {
  const GURL meet_url("https://meet.google.com/abc-defg-hij");
  NavigateAndCommit(meet_url);

  EXPECT_FALSE(GetUiState(web_contents()).nudge_dismissed);
  EXPECT_FALSE(IsSiteNudgeSuppressed(profile(), meet_url));

  // Per-tab dismiss does not suppress the site permanently.
  DismissNudge(web_contents(), /*suppress_site=*/false);
  EXPECT_TRUE(GetUiState(web_contents()).nudge_dismissed);
  EXPECT_FALSE(IsSiteNudgeSuppressed(profile(), meet_url));

  // Suppressing the site persists in profile prefs.
  DismissNudge(web_contents(), /*suppress_site=*/true);
  EXPECT_TRUE(IsSiteNudgeSuppressed(profile(), meet_url));

  // Cross-origin navigation resets per-tab dismissal.
  NavigateAndCommit(GURL("https://app.zoom.us/wc/123456/join"));
  EXPECT_FALSE(GetUiState(web_contents()).nudge_dismissed);
  EXPECT_FALSE(IsSiteNudgeSuppressed(
      profile(), GURL("https://app.zoom.us/wc/123456/join")));
}

TEST_F(AuxAudioBrainSessionTest, RejectsUntrustedExtensionApiCallers) {
  auto untrusted = extensions::ExtensionBuilder("Untrusted")
                       .SetID("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
                       .Build();
  auto fn = base::MakeRefCounted<
      extensions::AuxBrowserPreferencesStartAudioBrainFunction>();
  fn->SetName(extensions::AuxBrowserPreferencesStartAudioBrainFunction::
                  static_function_name());
  fn->set_extension(untrusted.get());
  const std::string error =
      extensions::api_test_utils::RunFunctionAndReturnError(fn, "[{}]",
                                                            profile());
  EXPECT_FALSE(error.empty());
  EXPECT_EQ(backend_state_.created_count, 0);
}

TEST(AuxAudioBrainModelTest, PicksUnifiedRecordingColorWithGlassCompositing) {
  const SkColor light_ink = SkColorSetRGB(0x18, 0x18, 0x1B);
  const SkColor dark_ink = SkColorSetRGB(0xFA, 0xFA, 0xFA);

  // Light, Dark, Fern, and Amber opaque themes resolve to the exact unified
  // web/native recording token (#C62828 light / #FF6B6B dark).
  EXPECT_EQ(PickRecordingDotColor(SkColorSetA(light_ink, 0x1e),
                                  SkColorSetRGB(0xF2, 0xF3, 0xF5),
                                  SkColorSetRGB(0xFF, 0xFF, 0xFF), light_ink),
            kRecordingDotLight);
  EXPECT_EQ(PickRecordingDotColor(SkColorSetA(dark_ink, 0x1e),
                                  SkColorSetRGB(0x20, 0x21, 0x24),
                                  SkColorSetRGB(0x18, 0x19, 0x1C), dark_ink),
            kRecordingDotDark);
  EXPECT_EQ(PickRecordingDotColor(SkColorSetA(light_ink, 0x1e),
                                  SkColorSetRGB(0xD8, 0xE6, 0xD2),
                                  SkColorSetRGB(0xC8, 0xDB, 0xC1), light_ink),
            kRecordingDotLight);
  EXPECT_EQ(PickRecordingDotColor(SkColorSetA(dark_ink, 0x1e),
                                  SkColorSetRGB(0x1E, 0x2F, 0x23),
                                  SkColorSetRGB(0x17, 0x25, 0x1B), dark_ink),
            kRecordingDotDark);
  EXPECT_EQ(PickRecordingDotColor(SkColorSetA(light_ink, 0x1e),
                                  SkColorSetRGB(0xF5, 0xE1, 0xC0),
                                  SkColorSetRGB(0xEF, 0xD6, 0xAE), light_ink),
            kRecordingDotLight);
  EXPECT_EQ(PickRecordingDotColor(SkColorSetA(dark_ink, 0x1e),
                                  SkColorSetRGB(0x36, 0x26, 0x17),
                                  SkColorSetRGB(0x2A, 0x1D, 0x11), dark_ink),
            kRecordingDotDark);

  // Translucent 56% light glass preserves alpha and upgrades to high-contrast
  // crimson (#991B1B) so it remains >= 3.0:1 over mid-gray wallpapers.
  const SkColor light_glass_dot = PickRecordingDotColor(
      SkColorSetA(light_ink, 0x1e), SkColorSetARGB(0x8F, 0xF4, 0xF4, 0xF6),
      SK_ColorTRANSPARENT, light_ink);
  EXPECT_EQ(SkColorGetA(light_glass_dot), SK_AlphaOPAQUE);
  EXPECT_EQ(light_glass_dot, SkColorSetRGB(0x99, 0x1B, 0x1B));

  // Translucent 56% dark glass preserves alpha and upgrades to high-contrast
  // coral (#FF9696) so it stays >= 3.0:1 even over mid-gray wallpapers.
  const SkColor dark_glass_dot = PickRecordingDotColor(
      SkColorSetA(dark_ink, 0x1e), SkColorSetARGB(0x8F, 0x1E, 0x1F, 0x22),
      SK_ColorTRANSPARENT, dark_ink);
  EXPECT_EQ(SkColorGetA(dark_glass_dot), SK_AlphaOPAQUE);
  EXPECT_EQ(dark_glass_dot, SkColorSetRGB(0xFF, 0x96, 0x96));

  // Saturated crimson Space background falls back cleanly instead of clashing.
  const SkColor red_space_dot = PickRecordingDotColor(
      SkColorSetA(dark_ink, 0x1e), SkColorSetRGB(0xB8, 0x22, 0x22),
      SkColorSetRGB(0xB8, 0x22, 0x22), dark_ink);
  EXPECT_NE(red_space_dot, kRecordingDotLight);
  EXPECT_EQ(SkColorGetA(red_space_dot), SK_AlphaOPAQUE);
}

namespace {

struct ThemeSpec {
  const char* name;
  SkColor toolbar_bg;
  SkColor omnibox_bg;
  SkColor ink;
  SkColor popup_fill;
  SkColor popup_row;
  SkColor popup_row_pressed;
  SkColor popup_border;
  bool glass = false;
  bool dark = false;
};

class ThemedTestWidget final : public views::Widget {
 public:
  void ApplyTheme(const ThemeSpec& spec) {
    provider_ = std::make_unique<ui::ColorProvider>();
    // SidebarForeground reads ui::kColorFrameActive as the Space's opaque
    // window shade to compute high-contrast foreground ink.
    provider_->SetColorForTesting(
        ui::kColorFrameActive, SkColorSetA(spec.toolbar_bg, SK_AlphaOPAQUE));
    provider_->SetColorForTesting(ui::kColorDialogBackground, spec.popup_fill);
    provider_->SetColorForTesting(ui::kColorWindowBackground, spec.toolbar_bg);
    provider_->SetColorForTesting(kColorToolbar, spec.toolbar_bg);
    provider_->SetColorForTesting(kColorLocationBarBackground, spec.omnibox_bg);
    provider_->SetColorForTesting(kColorOmniboxText, spec.ink);
    provider_->SetColorForTesting(kColorToolbarInkDrop, spec.ink);
    provider_->SetColorForTesting(ui::kColorLabelForeground, spec.ink);
    provider_->SetColorForTesting(ui::kColorMenuBackground, spec.popup_fill);
    provider_->SetColorForTesting(ui::kColorBubbleBorder, spec.popup_border);
    provider_->SetColorForTesting(ui::kColorMenuSeparator,
                                  SkColorSetA(spec.ink, 0x24));
    provider_->SetColorForTesting(ui::kColorMenuItemBackgroundHighlighted,
                                  spec.popup_row);
    provider_->SetColorForTesting(ui::kColorMenuItemForeground, spec.ink);
    provider_->SetColorForTesting(ui::kColorMenuItemForegroundSecondary,
                                  SkColorSetA(spec.ink, 0xb8));
    ThemeChanged();
  }

  const ui::ColorProvider* GetColorProvider() const override {
    return provider_ ? provider_.get() : views::Widget::GetColorProvider();
  }

 private:
  std::unique_ptr<ui::ColorProvider> provider_;
};

SkBitmap RenderView2x(views::View* view) {
  SkBitmap bitmap;
  ui::CanvasPainter painter(&bitmap, view->size(), /*raster_scale=*/2.0f,
                            SK_ColorTRANSPARENT, /*is_pixel_canvas=*/true);
  view->Paint(views::PaintInfo::CreateRootPaintInfo(painter.context(),
                                                    view->size()));
  return bitmap;
}

void FillGlassWallpaper(gfx::Canvas& canvas, const gfx::Rect& rect, bool dark) {
  // Subtle light/dark stripes simulating macOS wallpaper behind 56% frosted
  // glass so transparency compositing is visually verifiable.
  cc::PaintFlags stripe;
  const SkColor a = dark ? SkColorSetRGB(0x14, 0x24, 0x38)
                         : SkColorSetRGB(0xD8, 0xE4, 0xF2);
  const SkColor b = dark ? SkColorSetRGB(0x3B, 0x26, 0x38)
                         : SkColorSetRGB(0xF2, 0xDF, 0xCE);
  const int step = 28;
  for (int x = rect.x(); x < rect.right(); x += step) {
    stripe.setColor(((x / step) % 2 == 0) ? a : b);
    canvas.DrawRect(
        gfx::Rect(x, rect.y(), std::min(step, rect.right() - x), rect.height()),
        stripe);
  }
}

}  // namespace

class AuxAudioBrainViewsTest : public ChromeViewsTestBase {
 protected:
  void SetUp() override {
    ChromeViewsTestBase::SetUp();
    rvh_enabler_ = std::make_unique<content::RenderViewHostTestEnabler>();
    profile_ = std::make_unique<TestingProfile>();
    contents_ = content::WebContentsTester::CreateTestWebContents(
        profile_.get(), nullptr);
    content::WebContentsTester::For(contents_.get())
        ->NavigateAndCommit(GURL("https://meet.google.com/abc-defg-hij"));
  }

  void TearDown() override {
    contents_.reset();
    profile_.reset();
    rvh_enabler_.reset();
    ChromeViewsTestBase::TearDown();
  }

  std::unique_ptr<content::RenderViewHostTestEnabler> rvh_enabler_;
  std::unique_ptr<TestingProfile> profile_;
  std::unique_ptr<content::WebContents> contents_;
};

TEST_F(AuxAudioBrainViewsTest,
       PillAndRowTimerStabilityPrivacyAndVisualProof) {
  const std::vector<ThemeSpec> themes = {
      {"Light", SkColorSetRGB(0xEE, 0xF0, 0xF3),
       SkColorSetRGB(0xF2, 0xF3, 0xF5), SkColorSetRGB(0x18, 0x18, 0x1B),
       SkColorSetRGB(0xFA, 0xFA, 0xFC), SkColorSetRGB(0x18, 0x18, 0x1B),
       SkColorSetARGB(0x24, 0x18, 0x18, 0x1B),
       SkColorSetARGB(0x24, 0x00, 0x00, 0x00), false, false},
      {"Dark", SkColorSetRGB(0x18, 0x19, 0x1C),
       SkColorSetRGB(0x20, 0x21, 0x24), SkColorSetRGB(0xFA, 0xFA, 0xFA),
       SkColorSetRGB(0x23, 0x24, 0x28), SkColorSetRGB(0xFA, 0xFA, 0xFA),
       SkColorSetARGB(0x24, 0xFF, 0xFF, 0xFF),
       SkColorSetARGB(0x28, 0xFF, 0xFF, 0xFF), false, true},
      {"Fern", SkColorSetRGB(0x17, 0x25, 0x1B),
       SkColorSetRGB(0x1E, 0x2F, 0x23), SkColorSetRGB(0xF2, 0xF7, 0xF3),
       SkColorSetRGB(0x1C, 0x2B, 0x20), SkColorSetRGB(0xF2, 0xF7, 0xF3),
       SkColorSetARGB(0x24, 0xFF, 0xFF, 0xFF),
       SkColorSetARGB(0x28, 0xFF, 0xFF, 0xFF), false, true},
      {"Amber", SkColorSetRGB(0xEF, 0xD6, 0xAE),
       SkColorSetRGB(0xF5, 0xE1, 0xC0), SkColorSetRGB(0x24, 0x1A, 0x0E),
       SkColorSetRGB(0xF8, 0xEA, 0xD2), SkColorSetRGB(0x24, 0x1A, 0x0E),
       SkColorSetARGB(0x24, 0x24, 0x1A, 0x0E),
       SkColorSetARGB(0x24, 0x24, 0x1A, 0x0E), false, false},
      {"56% Glass (Light)", SkColorSetARGB(0x8F, 0xF4, 0xF4, 0xF6),
       SkColorSetARGB(0x8F, 0xF4, 0xF4, 0xF6), SkColorSetRGB(0x18, 0x18, 0x1B),
       SkColorSetARGB(0x8F, 0xF4, 0xF4, 0xF6), SkColorSetRGB(0x18, 0x18, 0x1B),
       SkColorSetARGB(0x24, 0x18, 0x18, 0x1B),
       SkColorSetARGB(0x30, 0x00, 0x00, 0x00), true, false},
      {"56% Glass (Dark)", SkColorSetARGB(0x8F, 0x1E, 0x1F, 0x22),
       SkColorSetARGB(0x8F, 0x1E, 0x1F, 0x22), SkColorSetRGB(0xFA, 0xFA, 0xFA),
       SkColorSetARGB(0x8F, 0x1E, 0x1F, 0x22), SkColorSetRGB(0xFA, 0xFA, 0xFA),
       SkColorSetARGB(0x24, 0xFF, 0xFF, 0xFF),
       SkColorSetARGB(0x30, 0xFF, 0xFF, 0xFF), true, true},
  };

  auto widget = std::make_unique<ThemedTestWidget>();
  views::Widget::InitParams params =
      CreateParams(views::Widget::InitParams::CLIENT_OWNS_WIDGET,
                   views::Widget::InitParams::TYPE_WINDOW_FRAMELESS);
  params.bounds = gfx::Rect(0, 0, 420, 120);
  widget->Init(std::move(params));
  widget->ApplyTheme(themes[0]);

  auto* root = widget->SetContentsView(std::make_unique<views::View>());
  auto* pill = root->AddChildView(std::make_unique<AuxAudioBrainPill>());
  pill->SetWebContents(contents_.get());
  pill->SetVisible(true);

  // Pill reserves tight widest-digit width for the current format: zero
  // tick-to-tick jitter inside mm:ss (<1h) or h:mm:ss (>=1h), with a single
  // clean growth step when the hour digit appears at 59:59 -> 1:00:00.
  SyncUiState(contents_.get(), SessionStatus::kRecording, 0, false, 0,
              std::nullopt);
  const int w_0000 = pill->GetPreferredSize().width();
  SyncUiState(contents_.get(), SessionStatus::kRecording, 252000, false, 3,
              std::nullopt);
  const int w_0412 = pill->GetPreferredSize().width();
  SyncUiState(contents_.get(), SessionStatus::kRecording, 3599000, false, 12,
              std::nullopt);
  const int w_5959 = pill->GetPreferredSize().width();
  SyncUiState(contents_.get(), SessionStatus::kRecording, 3600000, false, 13,
              std::nullopt);
  const int w_10000 = pill->GetPreferredSize().width();
  SyncUiState(contents_.get(), SessionStatus::kRecording, 3852000, false, 15,
              std::nullopt);
  const int w_10412 = pill->GetPreferredSize().width();
  EXPECT_EQ(w_0000, w_0412);
  EXPECT_EQ(w_0412, w_5959);
  EXPECT_GT(w_10000, w_5959);
  EXPECT_EQ(w_10000, w_10412);

  // Site Panel row privacy: shows mic indicator and names microphone in a11y
  // when local mic is active, and keeps stable preferred width across ticks.
  auto* row = root->AddChildView(
      CreateAuxAudioBrainRow(*contents_, base::DoNothing()));
  ASSERT_TRUE(row);
  SyncUiState(contents_.get(), SessionStatus::kRecording, 252000, false, 3,
              std::nullopt);
  ui::AXNodeData tab_only_a11y;
  row->GetViewAccessibility().GetAccessibleNodeData(&tab_only_a11y);
  const std::string tab_only_name =
      tab_only_a11y.GetStringAttribute(ax::mojom::StringAttribute::kName);
  EXPECT_NE(tab_only_name.find("this tab"), std::string::npos);
  EXPECT_EQ(tab_only_name.find("microphone"), std::string::npos);

  SyncUiState(contents_.get(), SessionStatus::kRecording, 252000, true, 3,
              std::nullopt);
  ui::AXNodeData mic_a11y;
  row->GetViewAccessibility().GetAccessibleNodeData(&mic_a11y);
  const std::string mic_name =
      mic_a11y.GetStringAttribute(ax::mojom::StringAttribute::kName);
  EXPECT_NE(mic_name.find("microphone"), std::string::npos);

  // Optional 2x Retina visual proof PNG export for design review.
  const char* render_dir = std::getenv("AUX_AUDIO_BRAIN_RENDER_DIR");
  if (render_dir && *render_dir) {
    const base::FilePath out_dir(render_dir);
    const gfx::FontList label_font = gfx::FontList().DeriveWithSizeDelta(-1);

    // 1. Pill proof sheet: 6 themes x 6 states (Nudge, Live, Live+Mic, Paused,
    //    RTL Nudge, RTL Live+Mic).
    {
      constexpr int kLabelW = 140;
      constexpr int kCellW = 188;
      constexpr int kCellH = 44;
      constexpr int kHeaderH = 32;
      constexpr std::array<std::string_view, 6> cols = {
          "Nudge",  "Live (04:12)", "Live + Mic (1:04:12)",
          "Paused", "RTL Nudge",    "RTL Live + Mic"};
      constexpr int kCols = static_cast<int>(cols.size());
      const int total_w = kLabelW + kCols * kCellW + 16;
      const int total_h =
          kHeaderH + static_cast<int>(themes.size()) * kCellH + 16;

      gfx::Canvas sheet(gfx::Size(total_w, total_h), /*image_scale=*/2.0f,
                        /*is_opaque=*/true);
      sheet.DrawColor(SkColorSetRGB(0x14, 0x15, 0x18));

      for (int c = 0; c < kCols; ++c) {
        sheet.DrawStringRectWithFlags(
            base::UTF8ToUTF16(cols[c]), label_font,
            SkColorSetRGB(0xD0, 0xD3, 0xDC),
            gfx::Rect(kLabelW + c * kCellW + 8, 8, kCellW - 16, 20),
            gfx::Canvas::TEXT_ALIGN_LEFT);
      }

      for (size_t r = 0; r < themes.size(); ++r) {
        const auto& theme = themes[r];
        widget->ApplyTheme(theme);
        const int y = kHeaderH + static_cast<int>(r) * kCellH;
        sheet.DrawStringRectWithFlags(
            base::UTF8ToUTF16(theme.name), label_font,
            SkColorSetRGB(0xE8, 0xEA, 0xF0),
            gfx::Rect(12, y + 12, kLabelW - 16, 20),
            gfx::Canvas::TEXT_ALIGN_LEFT);

        for (int c = 0; c < kCols; ++c) {
          const bool rtl = (c >= 4);
          base::test::ScopedRestoreICUDefaultLocale scoped_locale(
              rtl ? "ar" : "en");
          auto cell_pill = std::make_unique<AuxAudioBrainPill>();
          auto* p = root->AddChildView(std::move(cell_pill));
          p->SetWebContents(contents_.get());
          p->SetVisible(true);
          if (c == 0 || c == 4) {
            SyncUiState(contents_.get(), SessionStatus::kIdle, 0, false, 0,
                        std::nullopt);
          } else if (c == 1) {
            SyncUiState(contents_.get(), SessionStatus::kRecording, 252000,
                        false, 4, std::nullopt);
          } else if (c == 2 || c == 5) {
            SyncUiState(contents_.get(), SessionStatus::kRecording, 3852000,
                        true, 18, std::nullopt);
          } else {
            SyncUiState(contents_.get(), SessionStatus::kPaused, 252000, false,
                        4, std::nullopt);
          }
          const gfx::Size pref = p->GetPreferredSize();
          const int pill_w = pref.width();
          const int pill_h = std::max(pref.height(), 24);
          // Match root bounds to child size so RTL GetMirroredPosition() stays
          // at (0, 0) rather than shifting outside the offscreen tile canvas.
          root->SetBounds(0, 0, pill_w, pill_h);
          p->SetBounds(0, 0, pill_w, pill_h);
          p->DeprecatedLayoutImmediately();
          SkBitmap tile = RenderView2x(p);
          root->RemoveChildViewT(p);

          const gfx::Rect cell(kLabelW + c * kCellW + 4, y + 4, kCellW - 8,
                               kCellH - 8);
          if (theme.glass) {
            FillGlassWallpaper(sheet, cell, theme.dark);
          }
          cc::PaintFlags bg;
          bg.setAntiAlias(true);
          bg.setColor(theme.omnibox_bg);
          sheet.DrawRoundRect(gfx::RectF(cell), 8.0f, bg);
          const int dx = cell.x() + (cell.width() - pill_w) / 2;
          const int dy = cell.y() + (cell.height() - pill_h) / 2;
          sheet.DrawImageInt(gfx::ImageSkia::CreateFromBitmap(tile, 2.0f), dx,
                             dy);
        }
      }

      if (auto png =
              gfx::PNGCodec::EncodeBGRASkBitmap(sheet.GetBitmap(), false)) {
        base::WriteFile(out_dir.AppendASCII("native-audio-brain-pill.png"),
                        *png);
      }
    }

    // 2. Site Panel Row proof sheet: 6 themes x 5 states (Idle, Live, Live+Mic,
    //    Paused, RTL Live+Mic) rendered at the real 234px Site Panel width.
    {
      constexpr int kSitePanelContentWidth = 234;
      constexpr int kLabelW = 140;
      constexpr int kCellW = kSitePanelContentWidth + 24;
      constexpr int kCellH = 54;
      constexpr int kHeaderH = 32;
      constexpr std::array<std::string_view, 5> cols = {
          "Idle (Off)", "Live (Tab only)", "Live + Mic", "Paused",
          "RTL Live + Mic"};
      constexpr int kCols = static_cast<int>(cols.size());
      const int total_w = kLabelW + kCols * kCellW + 16;
      const int total_h =
          kHeaderH + static_cast<int>(themes.size()) * kCellH + 16;

      gfx::Canvas sheet(gfx::Size(total_w, total_h), /*image_scale=*/2.0f,
                        /*is_opaque=*/true);
      sheet.DrawColor(SkColorSetRGB(0x14, 0x15, 0x18));

      for (int c = 0; c < kCols; ++c) {
        sheet.DrawStringRectWithFlags(
            base::UTF8ToUTF16(cols[c]), label_font,
            SkColorSetRGB(0xD0, 0xD3, 0xDC),
            gfx::Rect(kLabelW + c * kCellW + 8, 8, kCellW - 16, 20),
            gfx::Canvas::TEXT_ALIGN_LEFT);
      }

      for (size_t r = 0; r < themes.size(); ++r) {
        const auto& theme = themes[r];
        widget->ApplyTheme(theme);
        const int y = kHeaderH + static_cast<int>(r) * kCellH;
        sheet.DrawStringRectWithFlags(
            base::UTF8ToUTF16(theme.name), label_font,
            SkColorSetRGB(0xE8, 0xEA, 0xF0),
            gfx::Rect(12, y + 17, kLabelW - 16, 20),
            gfx::Canvas::TEXT_ALIGN_LEFT);

        for (int c = 0; c < kCols; ++c) {
          const bool rtl = (c == 4);
          base::test::ScopedRestoreICUDefaultLocale scoped_locale(
              rtl ? "ar" : "en");
          if (c == 0) {
            SyncUiState(contents_.get(), SessionStatus::kIdle, 0, false, 0,
                        std::nullopt);
          } else if (c == 1) {
            SyncUiState(contents_.get(), SessionStatus::kRecording, 252000,
                        false, 4, std::nullopt);
          } else if (c == 2 || c == 4) {
            SyncUiState(contents_.get(), SessionStatus::kRecording, 252000,
                        true, 4, std::nullopt);
          } else {
            SyncUiState(contents_.get(), SessionStatus::kPaused, 252000, false,
                        4, std::nullopt);
          }
          auto cell_row = CreateAuxAudioBrainRow(*contents_, base::DoNothing());
          auto* rv = root->AddChildView(std::move(cell_row));
          root->SetBounds(0, 0, kSitePanelContentWidth, 34);
          rv->SetBounds(0, 0, kSitePanelContentWidth, 34);
          rv->DeprecatedLayoutImmediately();
          SkBitmap tile = RenderView2x(rv);
          root->RemoveChildViewT(rv);

          const gfx::Rect cell(kLabelW + c * kCellW + 4, y + 4, kCellW - 8,
                               kCellH - 8);
          if (theme.glass) {
            FillGlassWallpaper(sheet, cell, theme.dark);
          }
          cc::PaintFlags bg;
          bg.setAntiAlias(true);
          bg.setColor(theme.popup_fill);
          sheet.DrawRoundRect(gfx::RectF(cell), 10.0f, bg);
          sheet.DrawImageInt(gfx::ImageSkia::CreateFromBitmap(tile, 2.0f),
                             cell.x() + 8, cell.y() + 6);
        }
      }

      if (auto png =
              gfx::PNGCodec::EncodeBGRASkBitmap(sheet.GetBitmap(), false)) {
        base::WriteFile(out_dir.AppendASCII("native-audio-brain-row.png"),
                        *png);
      }
    }
  }

  widget->CloseNow();
}

}  // namespace
}  // namespace aux::audio_brain
