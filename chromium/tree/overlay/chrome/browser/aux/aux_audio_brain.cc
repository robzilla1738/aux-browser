// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/aux/aux_audio_brain.h"

#include <algorithm>
#include <bit>
#include <cmath>
#include <map>
#include <memory>
#include <utility>

#include "base/base64.h"
#include "base/containers/span.h"
#include "base/functional/bind.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/scoped_observation.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "base/strings/stringprintf.h"
#include "base/strings/utf_string_conversions.h"
#include "base/supports_user_data.h"
#include "base/timer/timer.h"
#include "base/uuid.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_observer.h"
#include "chrome/browser/ui/aux_preview/aux_preview_controller.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/profile_browser_collection.h"
#include "chrome/browser/ui/side_panel/side_panel_entry_id.h"
#include "chrome/browser/ui/side_panel/side_panel_entry_key.h"
#include "chrome/browser/ui/side_panel/side_panel_enums.h"
#include "chrome/browser/ui/side_panel/side_panel_ui.h"
#include "chrome/browser/ui/views/frame/aux_app_preview_source.h"
#include "chrome/browser/ui/views/frame/aux_mac_calendar.h"
#include "components/prefs/pref_service.h"
#include "components/prefs/scoped_user_pref_update.h"
#include "components/sessions/content/session_tab_helper.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "extensions/browser/event_router.h"
#include "extensions/browser/extension_event_histogram_value.h"
#include "ui/gfx/color_utils.h"
#include "url/origin.h"

namespace aux::audio_brain {

CaptureCallbacks::CaptureCallbacks() = default;
CaptureCallbacks::CaptureCallbacks(CaptureCallbacks&&) noexcept = default;
CaptureCallbacks& CaptureCallbacks::operator=(CaptureCallbacks&&) noexcept =
    default;
CaptureCallbacks::~CaptureCallbacks() = default;

namespace {

// Distinct strings so -fmerge-all-constants never collides with another key.
const char kServiceKey[] = "aux.audio_brain.service";
const char kTabStateKey[] = "aux.audio_brain.tab_state";

constexpr int kTargetSampleRate = 16000;
// 6 seconds target chunk, 2 seconds min for pause flush, 0.7s trailing silence.
constexpr size_t kChunkTargetSamples = kTargetSampleRate * 6;
constexpr size_t kChunkMinPauseSamples = kTargetSampleRate * 2;
constexpr size_t kTrailingSilenceSamples = (kTargetSampleRate * 7) / 10;
constexpr size_t kMinFlushSamples = (kTargetSampleRate * 3) / 10;
// 250 ms pre-roll ring buffer preserves opening consonants/syllables at onset.
constexpr size_t kPreRollSamples = kTargetSampleRate / 4;
// Low-pass cutoff for fractional anti-aliasing before downsampling to 16 kHz.
constexpr double kResampleLowPassHz = 7000.0;
// VAD speech threshold: -45 dB RMS (~0.00562 linear amplitude).
constexpr double kVadSpeechRmsThreshold = 0.005623413;
constexpr base::TimeDelta kLevelPollInterval = base::Milliseconds(200);
constexpr base::TimeDelta kCalendarLeadWindow = base::Minutes(5);
constexpr base::TimeDelta kCalendarRefreshInterval = base::Minutes(5);

CaptureBackendFactory& TestBackendFactory() {
  static base::NoDestructor<CaptureBackendFactory> factory;
  return *factory;
}

EventObserverForTesting& TestEventObserver() {
  static base::NoDestructor<EventObserverForTesting> observer;
  return *observer;
}

SidePanelOpenerForTesting& TestSidePanelOpener() {
  static base::NoDestructor<SidePanelOpenerForTesting> opener;
  return *opener;
}

bool HostIsOrUnder(std::string_view host, std::string_view domain) {
  return host == domain ||
         (host.size() > domain.size() && host.ends_with(domain) &&
          host[host.size() - domain.size() - 1] == '.');
}

bool PathStartsWithSegment(std::string_view path, std::string_view prefix) {
  return path == prefix ||
         (path.starts_with(prefix) && path.size() > prefix.size() &&
          path[prefix.size()] == '/');
}

bool IsGoogleMeetCode(std::string_view segment) {
  if (segment.size() != 12 || segment[3] != '-' || segment[8] != '-') {
    return false;
  }
  for (size_t i = 0; i < segment.size(); ++i) {
    if (i == 3 || i == 8) {
      continue;
    }
    if (!base::IsAsciiLower(segment[i])) {
      return false;
    }
  }
  return true;
}

std::string ExtractGoogleMeetCode(const GURL& url) {
  if (url.host() != "meet.google.com") {
    return std::string();
  }
  std::string_view path = url.path();
  if (!path.empty() && path.front() == '/') {
    path.remove_prefix(1);
  }
  const std::string_view first = path.substr(0, path.find('/'));
  return IsGoogleMeetCode(first) ? std::string(first) : std::string();
}

// Extracts the numeric Zoom meeting ID or personal room name across /j/<id>,
// /wc/join/<id>, /wc/<id>/join, /s/<id>, /w/<id>, /my/<name>.
std::string ExtractZoomMeetingKey(const GURL& url) {
  if (!HostIsOrUnder(url.host(), "zoom.us") &&
      !HostIsOrUnder(url.host(), "zoomgov.com")) {
    return std::string();
  }
  const std::vector<std::string_view> parts = base::SplitStringPiece(
      url.path(), "/", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY);
  if (parts.size() >= 2) {
    if (parts[0] == "j" || parts[0] == "s" || parts[0] == "w" ||
        parts[0] == "my") {
      return base::ToLowerASCII(parts[1]);
    }
    if (parts[0] == "wc") {
      if (parts[1] == "join" && parts.size() >= 3) {
        return base::ToLowerASCII(parts[2]);
      }
      if (parts[1] != "join" && parts[1] != "leave") {
        return base::ToLowerASCII(parts[1]);
      }
    }
  }
  return std::string();
}

std::string NormalizedPath(const GURL& url) {
  std::string path(url.path());
  while (path.size() > 1 && path.back() == '/') {
    path.pop_back();
  }
  return base::ToLowerASCII(path);
}

bool JoinUrlsMatch(const GURL& join_url, const GURL& tab_url) {
  if (!join_url.is_valid() || !tab_url.is_valid()) {
    return false;
  }
  const std::string meet_a = ExtractGoogleMeetCode(join_url);
  if (!meet_a.empty() && meet_a == ExtractGoogleMeetCode(tab_url)) {
    return true;
  }
  const std::string zoom_a = ExtractZoomMeetingKey(join_url);
  if (!zoom_a.empty() && zoom_a == ExtractZoomMeetingKey(tab_url)) {
    return true;
  }
  return base::EqualsCaseInsensitiveASCII(join_url.host(), tab_url.host()) &&
         NormalizedPath(join_url) == NormalizedPath(tab_url);
}

MeetingService FromPreviewService(app_preview::MeetingService service) {
  switch (service) {
    case app_preview::MeetingService::kGoogleMeet:
      return MeetingService::kGoogleMeet;
    case app_preview::MeetingService::kZoom:
      return MeetingService::kZoom;
    case app_preview::MeetingService::kTeams:
      return MeetingService::kTeams;
    case app_preview::MeetingService::kWebex:
      return MeetingService::kWebex;
  }
  return MeetingService::kOther;
}

base::DictValue SerializeCalendarEvent(const app_preview::CalendarEvent& ev) {
  base::DictValue dict;
  dict.Set("uid", ev.uid);
  if (!ev.series_id.empty()) {
    dict.Set("seriesId", ev.series_id);
  }
  dict.Set("title", ev.title);
  dict.Set("startMs", ev.start.InMillisecondsFSinceUnixEpochIgnoringNull());
  dict.Set("endMs", ev.end.InMillisecondsFSinceUnixEpochIgnoringNull());
  base::ListValue attendees;
  for (const auto& person : ev.attendees) {
    attendees.Append(person);
  }
  dict.Set("attendees", std::move(attendees));
  if (ev.join) {
    dict.Set("joinUrl", ev.join->url.spec());
    dict.Set("meetingService",
             MeetingServiceName(FromPreviewService(ev.join->service)));
  }
  return dict;
}

void DispatchEvent(Profile* profile, base::DictValue payload) {
  if (auto& observer = TestEventObserver(); observer) {
    observer.Run(payload);
  }
  if (!profile || profile->IsOffTheRecord()) {
    return;
  }
  auto* router = extensions::EventRouter::Get(profile);
  if (!router) {
    return;
  }
  base::ListValue args;
  args.Append(std::move(payload));
  router->DispatchEventToExtension(
      kAgentExtensionId,
      std::make_unique<extensions::Event>(
          extensions::events::AUXBROWSERPREFERENCES_ONAUDIOBRAINEVENT,
          "auxBrowserPreferences.onAudioBrainEvent",
          base::MakeRefCounted<extensions::EventArgs>(std::move(args)),
          profile));
}

bool IsEligibleTab(content::WebContents* contents) {
  if (!contents || aux::ghost::IsGhost(contents)) {
    return false;
  }
  auto* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
  return profile && !profile->IsOffTheRecord();
}

int TabIdFor(content::WebContents* contents) {
  return contents ? sessions::SessionTabHelper::IdForTab(contents).id() : -1;
}

class AudioBrainService;

// Per-tab lightweight UI state (synced state, nudge dismissal, one-time nudge
// notification tracking). Automatically clears dismissal on cross-origin nav.
class TabUiData final : public base::SupportsUserData::Data,
                        public content::WebContentsObserver {
 public:
  explicit TabUiData(content::WebContents* contents)
      : content::WebContentsObserver(contents),
        origin_(url::Origin::Create(contents->GetLastCommittedURL())) {}
  ~TabUiData() override = default;

  static TabUiData* Find(content::WebContents* contents) {
    return contents
               ? static_cast<TabUiData*>(contents->GetUserData(kTabStateKey))
               : nullptr;
  }

  static TabUiData& GetOrCreate(content::WebContents* contents) {
    if (auto* existing = Find(contents)) {
      return *existing;
    }
    auto owned = std::make_unique<TabUiData>(contents);
    auto* ptr = owned.get();
    contents->SetUserData(kTabStateKey, std::move(owned));
    return *ptr;
  }

  bool nudge_dismissed() const { return nudge_dismissed_; }
  void set_nudge_dismissed(bool dismissed) { nudge_dismissed_ = dismissed; }

  const std::string& last_nudged_url() const { return last_nudged_url_; }
  void set_last_nudged_url(std::string url) {
    last_nudged_url_ = std::move(url);
  }

  const UiState& synced() const { return synced_; }
  UiState& mutable_synced() { return synced_; }

 private:
  void DidFinishNavigation(content::NavigationHandle* handle) override;

  url::Origin origin_;
  bool nudge_dismissed_ = false;
  std::string last_nudged_url_;
  UiState synced_;
};

// Active opt-in capture session bound to one WebContents.
class TabSession final : public content::WebContentsObserver {
 public:
  TabSession(AudioBrainService* service,
             content::WebContents* contents,
             const StartOptions& options,
             PageClassification classification,
             std::optional<CalendarMatch> calendar_match);
  ~TabSession() override;

  bool Start(std::string* error_out);
  void Pause();
  void Resume();
  void SetMicEnabled(bool enabled);
  void StopInternal(std::string_view reason, const std::string& error);

  const std::string& id() const { return session_id_; }
  int tab_id() const { return tab_id_; }
  SessionStatus status() const { return status_; }
  bool mic_enabled() const { return mic_enabled_; }
  int segment_count() const { return segment_count_; }
  const std::string& title() const { return title_; }
  const GURL& start_url() const { return start_url_; }
  int64_t ElapsedMs(base::TimeTicks now = base::TimeTicks::Now()) const;
  base::DictValue ToDict() const;

 private:
  // content::WebContentsObserver:
  void DidFinishNavigation(content::NavigationHandle* handle) override;
  void WebContentsDestroyed() override;

  void OnSegment(const std::string& source,
                 const std::string& text,
                 bool is_final);
  void OnPcmChunk(const std::string& source,
                  std::vector<uint8_t> wav_bytes,
                  int duration_ms);
  void OnPcmChunkBase64(const std::string& source,
                        std::string wav_base64,
                        int duration_ms);
  void OnMicChanged(bool mic_enabled,
                    bool mic_authorized,
                    const std::string& error);
  void OnFatalError(const std::string& error);
  void OnLevelTick();

  raw_ptr<AudioBrainService> service_;
  raw_ptr<Profile> profile_;
  int tab_id_ = -1;
  std::string session_id_;
  GURL start_url_;
  url::Origin start_origin_;
  PageClassification classification_;
  std::optional<CalendarMatch> calendar_match_;
  std::string title_;
  std::string language_;
  SttMode stt_mode_ = SttMode::kAppleOnDevice;
  SessionStatus status_ = SessionStatus::kIdle;
  bool mic_enabled_ = false;
  bool starting_ = false;
  bool stopped_ = false;
  std::string sync_start_error_;
  int segment_count_ = 0;
  int64_t next_seq_ = 1;
  int64_t last_notified_second_ = -1;
  double started_at_ms_ = 0.0;
  base::TimeDelta accumulated_elapsed_;
  base::TimeTicks resumed_at_;
  std::unique_ptr<CaptureBackend> backend_;
  base::RepeatingTimer level_timer_;
  base::WeakPtrFactory<TabSession> weak_factory_{this};
};

// Profile-scoped coordinator for Audio Brain sessions, fallback macOS Calendar
// cache (if Web App Previews is disabled), and native UI observer notifications.
class AudioBrainService final : public base::SupportsUserData::Data,
                                public ProfileObserver {
 public:
  explicit AudioBrainService(Profile* profile) : profile_(profile) {
    if (profile_) {
      profile_observation_.Observe(profile_);
    }
  }
  ~AudioBrainService() override { StopAll("profile-shutdown"); }

  static AudioBrainService* Find(Profile* profile) {
    if (!profile || profile->IsOffTheRecord()) {
      return nullptr;
    }
    return static_cast<AudioBrainService*>(profile->GetUserData(kServiceKey));
  }

  static AudioBrainService* GetOrCreate(Profile* profile) {
    if (!profile || profile->IsOffTheRecord()) {
      return nullptr;
    }
    if (auto* existing = Find(profile)) {
      return existing;
    }
    auto owned = std::make_unique<AudioBrainService>(profile);
    auto* ptr = owned.get();
    profile->SetUserData(kServiceKey, std::move(owned));
    return ptr;
  }

  Profile* profile() const { return profile_; }

  TabSession* FindSession(content::WebContents* contents) const {
    auto it = sessions_.find(contents);
    return it == sessions_.end() ? nullptr : it->second.get();
  }

  TabSession* FindSessionByTabId(int tab_id) const {
    for (const auto& [contents, session] : sessions_) {
      if (session->tab_id() == tab_id) {
        return session.get();
      }
    }
    return nullptr;
  }

  base::DictValue Start(content::WebContents* contents,
                        const StartOptions& options) {
    if (!IsEligibleTab(contents)) {
      return ErrorDict("Transcribe & Record requires a regular non-Ghost tab.");
    }
    if (auto* existing = FindSession(contents)) {
      if (existing->status() == SessionStatus::kPaused) {
        existing->Resume();
      }
      if (options.open_panel) {
        OpenSidePanelForTab(contents);
      }
      base::DictValue result;
      result.Set("success", true);
      result.Set("alreadyActive", true);
      result.Set("tabId", existing->tab_id());
      result.Set("session", existing->ToDict());
      result.Set("speechAuthorized", GetSpeechAuthStatusName());
      result.Set("micAuthorized", GetMicAuthStatusName());
      result.Set("onDeviceSupported",
                 IsOnDeviceSpeechSupported(options.language));
      return result;
    }

    const GURL url = contents->GetLastCommittedURL();
    const PageClassification classification = ClassifyUrl(url);
    auto calendar_match = FindActiveMeetingForTab(profile_, url);
    auto session = std::make_unique<TabSession>(
        this, contents, options, classification, std::move(calendar_match));
    TabSession* raw = session.get();
    sessions_[contents] = std::move(session);

    std::string error;
    if (!raw->Start(&error)) {
      sessions_.erase(contents);
      NotifyChanged();
      base::DictValue result = ErrorDict(
          error.empty() ? "Could not start transcription capture." : error);
      result.Set("speechAuthorized", GetSpeechAuthStatusName());
      result.Set("micAuthorized", GetMicAuthStatusName());
      result.Set("onDeviceSupported",
                 IsOnDeviceSpeechSupported(options.language));
      return result;
    }

    if (options.open_panel) {
      OpenSidePanelForTab(contents);
    }
    NotifyChanged();
    base::DictValue result;
    result.Set("success", true);
    result.Set("tabId", raw->tab_id());
    result.Set("session", raw->ToDict());
    result.Set("speechAuthorized", GetSpeechAuthStatusName());
    result.Set("micAuthorized", GetMicAuthStatusName());
    result.Set("onDeviceSupported",
               IsOnDeviceSpeechSupported(options.language));
    return result;
  }

  base::DictValue Stop(content::WebContents* contents,
                       std::string_view reason) {
    auto it = sessions_.find(contents);
    if (it == sessions_.end()) {
      return ErrorDict("No active Audio Brain session on this tab.");
    }
    std::unique_ptr<TabSession> session = std::move(it->second);
    sessions_.erase(it);
    base::DictValue snapshot = session->ToDict();
    session->StopInternal(reason, std::string());
    NotifyChanged();
    base::DictValue result;
    result.Set("success", true);
    result.Set("session", std::move(snapshot));
    return result;
  }

  void RemoveEndedSession(content::WebContents* contents) {
    auto it = sessions_.find(contents);
    if (it == sessions_.end()) {
      return;
    }
    std::unique_ptr<TabSession> dead = std::move(it->second);
    sessions_.erase(it);
    NotifyChanged();
  }

  base::DictValue StatusDict(std::optional<int> tab_id) const {
    base::ListValue list;
    for (const auto& [contents, session] : sessions_) {
      if (tab_id && session->tab_id() != *tab_id) {
        continue;
      }
      list.Append(session->ToDict());
    }
    base::DictValue dict;
    dict.Set("success", true);
    dict.Set("sessions", std::move(list));
    dict.Set("speechAuthorized", GetSpeechAuthStatusName());
    dict.Set("micAuthorized", GetMicAuthStatusName());
    dict.Set("onDeviceSupported", IsOnDeviceSpeechSupported());
    return dict;
  }

  const std::vector<app_preview::CalendarEvent>& FallbackCalendarEvents() {
    const base::Time now = base::Time::Now();
    if (AuxMacCalendar::Get().access() == AuxMacCalendar::Access::kGranted &&
        !fallback_calendar_reading_ &&
        (fallback_calendar_tried_.is_null() ||
         now - fallback_calendar_tried_ >= kCalendarRefreshInterval)) {
      fallback_calendar_reading_ = true;
      fallback_calendar_tried_ = now;
      const base::Time from = now - base::Hours(1);
      const base::Time to = now + base::Hours(4);
      AuxMacCalendar::Get().ReadEvents(
          from, to, AuxAppPreviewSource::MacCalendarsOff(*profile_->GetPrefs()),
          base::BindOnce(&AudioBrainService::OnFallbackCalendarRead,
                         weak_factory_.GetWeakPtr(), from, to));
    }
    return fallback_calendar_events_;
  }

  void NotifyChanged() { callbacks_.Notify(); }

  base::CallbackListSubscription AddCallback(base::RepeatingClosure callback) {
    return callbacks_.Add(std::move(callback));
  }

 private:
  static base::DictValue ErrorDict(std::string error) {
    return base::DictValue()
        .Set("success", false)
        .Set("error", std::move(error));
  }

  void StopAll(std::string_view reason) {
    auto pending = std::move(sessions_);
    sessions_.clear();
    for (auto& [contents, session] : pending) {
      session->StopInternal(reason, std::string());
    }
  }

  void OnFallbackCalendarRead(base::Time from,
                              base::Time to,
                              AuxMacCalendar::Events read) {
    fallback_calendar_reading_ = false;
    fallback_calendar_events_ =
        app_preview::MeetingsFromMacEvents(read.events, from, to);
    NotifyChanged();
  }

  void OnProfileWillBeDestroyed(Profile*) override {
    StopAll("profile-shutdown");
    profile_observation_.Reset();
    profile_ = nullptr;
  }

  raw_ptr<Profile> profile_;
  std::map<content::WebContents*, std::unique_ptr<TabSession>> sessions_;
  std::vector<app_preview::CalendarEvent> fallback_calendar_events_;
  base::Time fallback_calendar_tried_;
  bool fallback_calendar_reading_ = false;
  base::RepeatingClosureList callbacks_;
  base::ScopedObservation<Profile, ProfileObserver> profile_observation_{this};
  base::WeakPtrFactory<AudioBrainService> weak_factory_{this};
};

void TabUiData::DidFinishNavigation(content::NavigationHandle* handle) {
  if (!handle->IsInPrimaryMainFrame() || !handle->HasCommitted() ||
      handle->IsSameDocument()) {
    return;
  }
  const url::Origin next_origin = url::Origin::Create(handle->GetURL());
  if (next_origin != origin_) {
    origin_ = next_origin;
    nudge_dismissed_ = false;
    last_nudged_url_.clear();
    synced_ = UiState();
    if (auto* contents = web_contents()) {
      auto* profile =
          Profile::FromBrowserContext(contents->GetBrowserContext());
      if (auto* service = AudioBrainService::Find(profile)) {
        service->NotifyChanged();
      }
    }
  }
}

TabSession::TabSession(AudioBrainService* service,
                       content::WebContents* contents,
                       const StartOptions& options,
                       PageClassification classification,
                       std::optional<CalendarMatch> calendar_match)
    : content::WebContentsObserver(contents),
      service_(service),
      profile_(Profile::FromBrowserContext(contents->GetBrowserContext())),
      tab_id_(TabIdFor(contents)),
      session_id_(base::Uuid::GenerateRandomV4().AsLowercaseString()),
      start_url_(contents->GetLastCommittedURL()),
      start_origin_(url::Origin::Create(start_url_)),
      classification_(classification),
      calendar_match_(std::move(calendar_match)),
      language_(options.language),
      stt_mode_(options.stt_mode),
      mic_enabled_(options.include_mic) {
  if (calendar_match_ && !calendar_match_->event.title.empty()) {
    title_ = calendar_match_->event.title;
  } else {
    title_ = base::UTF16ToUTF8(contents->GetTitle());
  }
  if (title_.empty()) {
    title_ = std::string(start_url_.host());
  }
}

TabSession::~TabSession() {
  level_timer_.Stop();
  if (backend_) {
    backend_->Stop();
    backend_.reset();
  }
}

bool TabSession::Start(std::string* error_out) {
  CaptureCallbacks callbacks;
  callbacks.on_segment = base::BindRepeating(&TabSession::OnSegment,
                                             weak_factory_.GetWeakPtr());
  callbacks.on_pcm_chunk = base::BindRepeating(&TabSession::OnPcmChunk,
                                               weak_factory_.GetWeakPtr());
  callbacks.on_pcm_chunk_base64 = base::BindRepeating(
      &TabSession::OnPcmChunkBase64, weak_factory_.GetWeakPtr());
  callbacks.on_mic_changed = base::BindRepeating(&TabSession::OnMicChanged,
                                                 weak_factory_.GetWeakPtr());
  callbacks.on_fatal_error = base::BindRepeating(&TabSession::OnFatalError,
                                                 weak_factory_.GetWeakPtr());

  if (auto& factory = TestBackendFactory(); factory) {
    backend_ = factory.Run(std::move(callbacks));
  } else {
    backend_ = CreatePlatformCaptureBackend(std::move(callbacks));
  }
  if (!backend_) {
    if (error_out) {
      *error_out = "Audio Brain capture backend is unavailable.";
    }
    return false;
  }

  starting_ = true;
  sync_start_error_.clear();
  std::string start_error;
  const bool started = backend_->Start(web_contents(), mic_enabled_, language_,
                                       stt_mode_, &start_error);
  starting_ = false;
  if (!started || !sync_start_error_.empty()) {
    const std::string err =
        !start_error.empty() ? start_error : sync_start_error_;
    backend_->Stop();
    backend_.reset();
    if (error_out) {
      *error_out = err;
    }
    return false;
  }

  status_ = SessionStatus::kRecording;
  started_at_ms_ = base::Time::Now().InMillisecondsFSinceUnixEpochIgnoringNull();
  resumed_at_ = base::TimeTicks::Now();
  level_timer_.Start(FROM_HERE, kLevelPollInterval, this,
                     &TabSession::OnLevelTick);

  base::DictValue event = ToDict();
  event.Set("kind", "started");
  event.Set("startedAtMs", started_at_ms_);
  event.Set("includeMic", mic_enabled_);
  event.Set("speechAuthorized", GetSpeechAuthStatusName());
  event.Set("micAuthorized", GetMicAuthStatusName());
  event.Set("onDeviceSupported", IsOnDeviceSpeechSupported(language_));
  if (web_contents()) {
    base::DictValue hint_result = GetMeetingHint(web_contents());
    if (auto* hint = hint_result.FindDict("hint")) {
      event.Set("meetingHint", hint->Clone());
    }
  }
  DispatchEvent(profile_, std::move(event));
  return true;
}

void TabSession::Pause() {
  if (stopped_ || status_ != SessionStatus::kRecording) {
    return;
  }
  accumulated_elapsed_ += base::TimeTicks::Now() - resumed_at_;
  status_ = SessionStatus::kPaused;
  level_timer_.Stop();
  if (backend_) {
    backend_->SetPaused(true);
  }
  base::DictValue event;
  event.Set("kind", "paused");
  event.Set("tabId", tab_id_);
  event.Set("sessionId", session_id_);
  event.Set("elapsedMs", static_cast<double>(ElapsedMs()));
  DispatchEvent(profile_, std::move(event));
  service_->NotifyChanged();
}

void TabSession::Resume() {
  if (stopped_ || status_ != SessionStatus::kPaused) {
    return;
  }
  status_ = SessionStatus::kRecording;
  resumed_at_ = base::TimeTicks::Now();
  if (backend_) {
    backend_->SetPaused(false);
  }
  level_timer_.Start(FROM_HERE, kLevelPollInterval, this,
                     &TabSession::OnLevelTick);
  base::DictValue event;
  event.Set("kind", "resumed");
  event.Set("tabId", tab_id_);
  event.Set("sessionId", session_id_);
  event.Set("elapsedMs", static_cast<double>(ElapsedMs()));
  event.Set("micEnabled", mic_enabled_);
  DispatchEvent(profile_, std::move(event));
  service_->NotifyChanged();
}

void TabSession::SetMicEnabled(bool enabled) {
  if (stopped_) {
    return;
  }
  mic_enabled_ = enabled;
  if (backend_) {
    backend_->SetMicEnabled(enabled);
  }
  service_->NotifyChanged();
}

void TabSession::StopInternal(std::string_view reason,
                              const std::string& error) {
  if (stopped_) {
    return;
  }
  if (status_ == SessionStatus::kRecording) {
    accumulated_elapsed_ += base::TimeTicks::Now() - resumed_at_;
  }
  stopped_ = true;
  status_ = error.empty() ? SessionStatus::kIdle : SessionStatus::kError;
  level_timer_.Stop();
  if (backend_) {
    backend_->Stop();
    backend_.reset();
  }
  base::DictValue event;
  event.Set("kind", "stopped");
  event.Set("tabId", tab_id_);
  event.Set("sessionId", session_id_);
  event.Set("reason", reason);
  event.Set("elapsedMs", static_cast<double>(ElapsedMs()));
  event.Set("segmentCount", segment_count_);
  if (!error.empty()) {
    event.Set("error", error);
  }
  DispatchEvent(profile_, std::move(event));
}

int64_t TabSession::ElapsedMs(base::TimeTicks now) const {
  base::TimeDelta total = accumulated_elapsed_;
  if (status_ == SessionStatus::kRecording && !resumed_at_.is_null()) {
    total += std::max(base::TimeDelta(), now - resumed_at_);
  }
  return std::max<int64_t>(0, total.InMilliseconds());
}

base::DictValue TabSession::ToDict() const {
  base::DictValue dict;
  dict.Set("sessionId", session_id_);
  dict.Set("tabId", tab_id_);
  dict.Set("url", start_url_.spec());
  dict.Set("host", start_url_.host());
  dict.Set("title", title_);
  dict.Set("status", SessionStatusName(status_));
  dict.Set("pageKind", PageKindName(classification_.kind));
  if (classification_.meeting_service) {
    dict.Set("meetingService",
             MeetingServiceName(*classification_.meeting_service));
  }
  dict.Set("micEnabled", mic_enabled_);
  dict.Set("sttMode", SttModeName(stt_mode_));
  dict.Set("elapsedMs", static_cast<double>(ElapsedMs()));
  dict.Set("segmentCount", segment_count_);
  if (calendar_match_) {
    dict.Set("calendarEvent", SerializeCalendarEvent(calendar_match_->event));
  }
  return dict;
}

void TabSession::DidFinishNavigation(content::NavigationHandle* handle) {
  if (stopped_ || !handle->IsInPrimaryMainFrame() || !handle->HasCommitted() ||
      handle->IsSameDocument()) {
    return;
  }
  const GURL& next_url = handle->GetURL();
  const bool cross_origin = url::Origin::Create(next_url) != start_origin_;
  const bool left_meeting =
      classification_.is_meeting_url && !ClassifyUrl(next_url).is_meeting_url;
  if (!cross_origin && !left_meeting) {
    return;
  }
  content::WebContents* contents = web_contents();
  StopInternal("navigated", std::string());
  service_->RemoveEndedSession(contents);
}

void TabSession::WebContentsDestroyed() {
  content::WebContents* contents = web_contents();
  Observe(nullptr);
  if (!stopped_) {
    StopInternal("tab-closed", std::string());
    service_->RemoveEndedSession(contents);
  }
}

void TabSession::OnSegment(const std::string& source,
                           const std::string& text,
                           bool is_final) {
  if (stopped_ || text.empty()) {
    return;
  }
  if (is_final) {
    ++segment_count_;
  }
  base::DictValue event;
  event.Set("kind", "segment");
  event.Set("tabId", tab_id_);
  event.Set("sessionId", session_id_);
  event.Set("source", source);
  event.Set("text", text);
  event.Set("isFinal", is_final);
  event.Set("seq", static_cast<double>(next_seq_++));
  event.Set("elapsedMs", static_cast<double>(ElapsedMs()));
  DispatchEvent(profile_, std::move(event));
  if (is_final) {
    service_->NotifyChanged();
  }
}

void TabSession::OnPcmChunk(const std::string& source,
                            std::vector<uint8_t> wav_bytes,
                            int duration_ms) {
  if (stopped_ || wav_bytes.empty()) {
    return;
  }
  OnPcmChunkBase64(source, base::Base64Encode(wav_bytes), duration_ms);
}

void TabSession::OnPcmChunkBase64(const std::string& source,
                                  std::string wav_base64,
                                  int duration_ms) {
  if (stopped_ || wav_base64.empty()) {
    return;
  }
  base::DictValue event;
  event.Set("kind", "pcm-chunk");
  event.Set("tabId", tab_id_);
  event.Set("sessionId", session_id_);
  event.Set("source", source);
  event.Set("mimeType", "audio/wav");
  event.Set("sampleRate", kTargetSampleRate);
  event.Set("channels", 1);
  event.Set("durationMs", duration_ms);
  event.Set("elapsedMs", static_cast<double>(ElapsedMs()));
  event.Set("wavBase64", std::move(wav_base64));
  DispatchEvent(profile_, std::move(event));
}

void TabSession::OnMicChanged(bool mic_enabled,
                              bool mic_authorized,
                              const std::string& error) {
  if (stopped_) {
    return;
  }
  mic_enabled_ = mic_enabled;
  base::DictValue event;
  event.Set("kind", "mic-changed");
  event.Set("tabId", tab_id_);
  event.Set("sessionId", session_id_);
  event.Set("micEnabled", mic_enabled_);
  event.Set("micAuthorized", mic_authorized);
  if (!error.empty()) {
    event.Set("error", error);
  }
  DispatchEvent(profile_, std::move(event));
  service_->NotifyChanged();
}

void TabSession::OnFatalError(const std::string& error) {
  if (stopped_) {
    return;
  }
  if (starting_) {
    sync_start_error_ = error;
    return;
  }
  content::WebContents* contents = web_contents();
  StopInternal("error", error);
  service_->RemoveEndedSession(contents);
}

void TabSession::OnLevelTick() {
  if (stopped_ || status_ != SessionStatus::kRecording) {
    return;
  }
  const int64_t elapsed_ms = ElapsedMs();
  bool has_extension_listener = static_cast<bool>(TestEventObserver());
  if (!has_extension_listener && profile_ && !profile_->IsOffTheRecord()) {
    if (auto* router = extensions::EventRouter::Get(profile_)) {
      has_extension_listener =
          router->HasEventListener("auxBrowserPreferences.onAudioBrainEvent");
    }
  }
  if (has_extension_listener) {
    const float tab_level = backend_ ? backend_->tab_level() : 0.0f;
    const float mic_level =
        (backend_ && mic_enabled_) ? backend_->mic_level() : 0.0f;
    base::DictValue event;
    event.Set("kind", "level");
    event.Set("tabId", tab_id_);
    event.Set("sessionId", session_id_);
    event.Set("tabLevel", static_cast<double>(tab_level));
    event.Set("micLevel", static_cast<double>(mic_level));
    event.Set("elapsedMs", static_cast<double>(elapsed_ms));
    DispatchEvent(profile_, std::move(event));
  }
  // Native pill displays whole seconds ("04:12"); only trigger Views repaint
  // when the displayed second rolls over instead of 5x/sec.
  const int64_t current_second = elapsed_ms / 1000;
  if (current_second != last_notified_second_) {
    last_notified_second_ = current_second;
    service_->NotifyChanged();
  }
}

}  // namespace

std::string_view PageKindName(PageKind kind) {
  switch (kind) {
    case PageKind::kMeeting:
      return "meeting";
    case PageKind::kVideo:
      return "video";
    case PageKind::kPodcast:
      return "podcast";
    case PageKind::kLivestream:
      return "livestream";
    case PageKind::kAudio:
      return "audio";
  }
}

std::string_view MeetingServiceName(MeetingService service) {
  switch (service) {
    case MeetingService::kGoogleMeet:
      return "google-meet";
    case MeetingService::kTeams:
      return "teams";
    case MeetingService::kZoom:
      return "zoom";
    case MeetingService::kSlackHuddle:
      return "slack-huddle";
    case MeetingService::kWebex:
      return "webex";
    case MeetingService::kOther:
      return "other";
  }
}

std::string_view SessionStatusName(SessionStatus status) {
  switch (status) {
    case SessionStatus::kIdle:
      return "idle";
    case SessionStatus::kRecording:
      return "recording";
    case SessionStatus::kPaused:
      return "paused";
    case SessionStatus::kDistilling:
      return "distilling";
    case SessionStatus::kError:
      return "error";
  }
}

SessionStatus ParseSessionStatus(std::string_view status) {
  if (status == "recording" || status == "listening") {
    return SessionStatus::kRecording;
  }
  if (status == "paused") {
    return SessionStatus::kPaused;
  }
  if (status == "distilling") {
    return SessionStatus::kDistilling;
  }
  if (status == "error") {
    return SessionStatus::kError;
  }
  return SessionStatus::kIdle;
}

SttMode ParseSttMode(std::string_view mode) {
  if (mode == "pcm-bridge") {
    return SttMode::kPcmBridge;
  }
  if (mode == "both" || mode == "hybrid") {
    return SttMode::kBoth;
  }
  return SttMode::kAppleOnDevice;
}

std::string_view SttModeName(SttMode mode) {
  switch (mode) {
    case SttMode::kAppleOnDevice:
      return "apple-on-device";
    case SttMode::kPcmBridge:
      return "pcm-bridge";
    case SttMode::kBoth:
      return "both";
  }
}

PageClassification ClassifyUrl(const GURL& url) {
  if (!url.is_valid() || !url.SchemeIsHTTPOrHTTPS()) {
    return {};
  }
  const std::string host = base::ToLowerASCII(url.host());
  const std::string path = base::ToLowerASCII(url.path());

  // 1. Exact meeting services.
  if (auto preview_service = app_preview::MeetingServiceOf(url)) {
    return {PageKind::kMeeting, FromPreviewService(*preview_service), true};
  }
  // Additional active web-client meeting paths not in invite-only links:
  // Zoom web client (/wc/<id>/join), Teams web v2 (/v2/), Slack Huddles.
  if ((HostIsOrUnder(host, "zoom.us") || HostIsOrUnder(host, "zoomgov.com")) &&
      !ExtractZoomMeetingKey(url).empty()) {
    return {PageKind::kMeeting, MeetingService::kZoom, true};
  }
  if ((host == "teams.microsoft.com" || host == "teams.live.com") &&
      (PathStartsWithSegment(path, "/v2") ||
       PathStartsWithSegment(path, "/light-meetings"))) {
    return {PageKind::kMeeting, MeetingService::kTeams, true};
  }
  if ((host == "app.slack.com" || host == "slack.com") &&
      PathStartsWithSegment(path, "/huddle")) {
    return {PageKind::kMeeting, MeetingService::kSlackHuddle, true};
  }

  // 2. Livestreams.
  if ((host == "youtube.com" || host == "www.youtube.com" ||
       host == "m.youtube.com") &&
      PathStartsWithSegment(path, "/live")) {
    return {PageKind::kLivestream, std::nullopt, false};
  }
  if (host == "twitch.tv" || host == "www.twitch.tv" || host == "kick.com" ||
      host == "www.kick.com") {
    return {PageKind::kLivestream, std::nullopt, false};
  }

  // 3. Videos.
  if (host == "youtube.com" || host == "www.youtube.com" ||
      host == "m.youtube.com" || host == "youtu.be" || host == "loom.com" ||
      host == "www.loom.com" || host == "vimeo.com" ||
      host == "player.vimeo.com" || host == "coursera.org" ||
      host == "www.coursera.org" || host == "udemy.com" ||
      host == "www.udemy.com" || host == "nebula.tv" ||
      host == "www.ted.com" || host == "ted.com") {
    return {PageKind::kVideo, std::nullopt, false};
  }

  // 4. Podcasts.
  if (host == "podcasts.apple.com" || host == "pocketcasts.com" ||
      host == "play.pocketcasts.com" || host == "overcast.fm" ||
      host == "pca.st" || host == "castro.fm" ||
      (host == "open.spotify.com" &&
       (PathStartsWithSegment(path, "/episode") ||
        PathStartsWithSegment(path, "/show")))) {
    return {PageKind::kPodcast, std::nullopt, false};
  }

  return {PageKind::kAudio, std::nullopt, false};
}

std::optional<CalendarMatch> MatchCalendarMeeting(
    const std::vector<app_preview::CalendarEvent>& events,
    const GURL& tab_url,
    base::Time now) {
  const PageClassification classified = ClassifyUrl(tab_url);
  const app_preview::CalendarEvent* url_match = nullptr;
  const app_preview::CalendarEvent* service_match = nullptr;
  const app_preview::CalendarEvent* nearest_active = nullptr;

  auto better = [now](const app_preview::CalendarEvent& candidate,
                      const app_preview::CalendarEvent* current) {
    if (!current) {
      return true;
    }
    const base::TimeDelta cand_dist = (candidate.start - now).magnitude();
    const base::TimeDelta cur_dist = (current->start - now).magnitude();
    if (cand_dist != cur_dist) {
      return cand_dist < cur_dist;
    }
    return std::tie(candidate.start, candidate.title) <
           std::tie(current->start, current->title);
  };

  for (const auto& event : events) {
    // Active/imminent window: 5 minutes before start through end.
    if (event.end <= now || event.start - now > kCalendarLeadWindow) {
      continue;
    }
    if (event.join && JoinUrlsMatch(event.join->url, tab_url)) {
      if (better(event, url_match)) {
        url_match = &event;
      }
      continue;
    }
    if (classified.meeting_service && event.join &&
        FromPreviewService(event.join->service) ==
            *classified.meeting_service) {
      if (better(event, service_match)) {
        service_match = &event;
      }
    }
    if (classified.is_meeting_url && better(event, nearest_active)) {
      nearest_active = &event;
    }
  }

  if (url_match) {
    return CalendarMatch{*url_match, /*url_matched=*/true};
  }
  if (service_match) {
    return CalendarMatch{*service_match, /*url_matched=*/false};
  }
  if (nearest_active) {
    return CalendarMatch{*nearest_active, /*url_matched=*/false};
  }
  return std::nullopt;
}

std::optional<CalendarMatch> FindActiveMeetingForTab(Profile* profile,
                                                     const GURL& tab_url,
                                                     base::Time now) {
  if (!profile || profile->IsOffTheRecord() || !tab_url.is_valid()) {
    return std::nullopt;
  }
  auto& preview_source = AuxAppPreviewSource::For(*profile);
  preview_source.WantMeetings(kCalendarRefreshInterval);
  const auto& preview_events = preview_source.meetings().events;
  if (!preview_events.empty()) {
    return MatchCalendarMeeting(preview_events, tab_url, now);
  }
  if (auto* service = AudioBrainService::GetOrCreate(profile)) {
    const auto& fallback_events = service->FallbackCalendarEvents();
    if (!fallback_events.empty()) {
      return MatchCalendarMeeting(fallback_events, tab_url, now);
    }
  }
  return std::nullopt;
}

float ComputePerceptualLevel(base::span<const float> samples) {
  if (samples.empty()) {
    return 0.0f;
  }
  double sum = 0.0;
  for (const float sample : samples) {
    sum += static_cast<double>(sample) * static_cast<double>(sample);
  }
  const double rms = std::sqrt(sum / static_cast<double>(samples.size()));
  const double db = 20.0 * std::log10(std::max(rms, 1e-6));
  return static_cast<float>(std::clamp((db + 55.0) / 50.0, 0.0, 1.0));
}

std::vector<uint8_t> EncodeWav16kMono(base::span<const int16_t> samples) {
  const uint32_t data_bytes = static_cast<uint32_t>(samples.size() * 2);
  const uint32_t riff_size = 36 + data_bytes;
  const uint32_t byte_rate = kTargetSampleRate * 2;
  const uint16_t block_align = 2;
  const uint16_t bits_per_sample = 16;
  const uint16_t audio_format = 1;
  const uint16_t channels = 1;
  const uint32_t sample_rate = kTargetSampleRate;
  const uint32_t fmt_size = 16;

  std::vector<uint8_t> wav(44 + data_bytes);
  auto write_tag = [&](size_t offset, std::string_view tag) {
    for (size_t i = 0; i < 4; ++i) {
      wav[offset + i] = static_cast<uint8_t>(tag[i]);
    }
  };
  auto write_u32 = [&](size_t offset, uint32_t v) {
    wav[offset] = static_cast<uint8_t>(v & 0xff);
    wav[offset + 1] = static_cast<uint8_t>((v >> 8) & 0xff);
    wav[offset + 2] = static_cast<uint8_t>((v >> 16) & 0xff);
    wav[offset + 3] = static_cast<uint8_t>((v >> 24) & 0xff);
  };
  auto write_u16 = [&](size_t offset, uint16_t v) {
    wav[offset] = static_cast<uint8_t>(v & 0xff);
    wav[offset + 1] = static_cast<uint8_t>((v >> 8) & 0xff);
  };

  write_tag(0, "RIFF");
  write_u32(4, riff_size);
  write_tag(8, "WAVE");
  write_tag(12, "fmt ");
  write_u32(16, fmt_size);
  write_u16(20, audio_format);
  write_u16(22, channels);
  write_u32(24, sample_rate);
  write_u32(28, byte_rate);
  write_u16(32, block_align);
  write_u16(34, bits_per_sample);
  write_tag(36, "data");
  write_u32(40, data_bytes);

  if constexpr (std::endian::native == std::endian::little) {
    if (data_bytes > 0) {
      base::span(wav).subspan(44u).copy_from(base::as_byte_span(samples));
    }
  } else {
    size_t out_offset = 44;
    for (const int16_t sample : samples) {
      const uint16_t u = static_cast<uint16_t>(sample);
      wav[out_offset++] = static_cast<uint8_t>(u & 0xff);
      wav[out_offset++] = static_cast<uint8_t>((u >> 8) & 0xff);
    }
  }
  return wav;
}

PcmVadChunker::PcmVadChunker() {
  pcm_16k_.reserve(kChunkTargetSamples + 2048);
}
PcmVadChunker::~PcmVadChunker() = default;

void PcmVadChunker::ResetResampler() {
  last_sample_rate_ = 0;
  resample_carry_.clear();
  resample_phase_ = 0.0;
  lowpass_state_ = 0.0f;
}

void PcmVadChunker::Reset() {
  pcm_16k_.clear();
  pre_roll_.clear();
  has_speech_ = false;
  trailing_silence_samples_ = 0;
  ResetResampler();
}

void PcmVadChunker::ResampleInto(base::span<const float> mono_samples,
                                 int sample_rate,
                                 std::vector<int16_t>* out) {
  auto to_s16 = [](float v) -> int16_t {
    const float clamped = std::clamp(v, -1.0f, 1.0f);
    return static_cast<int16_t>(std::lround(clamped * 32767.0f));
  };
  if (sample_rate != last_sample_rate_) {
    ResetResampler();
    last_sample_rate_ = sample_rate;
  }
  if (sample_rate == kTargetSampleRate) {
    out->reserve(out->size() + mono_samples.size());
    for (const float s : mono_samples) {
      out->push_back(to_s16(s));
    }
    return;
  }
  // Exact integer decimation (e.g., 48kHz -> 16kHz): phase-continuous box
  // average carrying leftover tail samples across buffer boundaries so
  // non-multiples like 1024 frames never drop samples or drift.
  if (sample_rate > kTargetSampleRate && sample_rate % kTargetSampleRate == 0) {
    const size_t factor = static_cast<size_t>(sample_rate / kTargetSampleRate);
    std::vector<float> combined;
    combined.reserve(resample_carry_.size() + mono_samples.size());
    combined.insert(combined.end(), resample_carry_.begin(),
                    resample_carry_.end());
    combined.insert(combined.end(), mono_samples.begin(), mono_samples.end());
    const size_t out_count = combined.size() / factor;
    out->reserve(out->size() + out_count);
    for (size_t i = 0; i < out_count; ++i) {
      float sum = 0.0f;
      for (size_t k = 0; k < factor; ++k) {
        sum += combined[i * factor + k];
      }
      out->push_back(to_s16(sum / static_cast<float>(factor)));
    }
    const size_t consumed = out_count * factor;
    resample_carry_.assign(combined.begin() + consumed, combined.end());
    return;
  }
  // Fractional resampler (e.g., 44.1kHz -> 16kHz): apply single-pole low-pass
  // anti-aliasing filter when downsampling and maintain continuous fractional
  // phase + tail sample across Push() boundaries.
  std::vector<float> filtered;
  filtered.reserve(resample_carry_.size() + mono_samples.size());
  filtered.insert(filtered.end(), resample_carry_.begin(),
                  resample_carry_.end());
  if (sample_rate > kTargetSampleRate) {
    constexpr double kTwoPi = 6.28318530717958647692;
    const float alpha = static_cast<float>(
        1.0 - std::exp(-kTwoPi * kResampleLowPassHz /
                       static_cast<double>(sample_rate)));
    for (const float s : mono_samples) {
      lowpass_state_ += alpha * (s - lowpass_state_);
      filtered.push_back(lowpass_state_);
    }
  } else {
    filtered.insert(filtered.end(), mono_samples.begin(), mono_samples.end());
  }
  if (filtered.size() < 2) {
    resample_carry_ = std::move(filtered);
    return;
  }
  const double ratio =
      static_cast<double>(sample_rate) / static_cast<double>(kTargetSampleRate);
  const size_t max_index = filtered.size() - 1;
  out->reserve(out->size() +
               static_cast<size_t>(std::ceil(filtered.size() / ratio)));
  while (resample_phase_ + 1.0 <= static_cast<double>(max_index)) {
    const size_t idx = static_cast<size_t>(resample_phase_);
    const double frac = resample_phase_ - static_cast<double>(idx);
    const float a = filtered[idx];
    const float b = filtered[idx + 1];
    out->push_back(to_s16(static_cast<float>(a + (b - a) * frac)));
    resample_phase_ += ratio;
  }
  const size_t drop = std::min(static_cast<size_t>(std::floor(resample_phase_)),
                               filtered.size() - 1);
  resample_phase_ -= static_cast<double>(drop);
  resample_carry_.assign(filtered.begin() + drop, filtered.end());
}

PcmVadChunker::Chunk PcmVadChunker::DrainChunk() {
  Chunk chunk;
  chunk.duration_ms = static_cast<int>(
      (static_cast<int64_t>(pcm_16k_.size()) * 1000) / kTargetSampleRate);
  chunk.wav_bytes = EncodeWav16kMono(pcm_16k_);
  pcm_16k_.clear();
  pre_roll_.clear();
  has_speech_ = false;
  trailing_silence_samples_ = 0;
  return chunk;
}

std::optional<PcmVadChunker::Chunk> PcmVadChunker::Push(
    base::span<const float> mono_samples,
    int sample_rate) {
  if (mono_samples.empty() || sample_rate <= 0) {
    return std::nullopt;
  }
  double sum = 0.0;
  for (const float s : mono_samples) {
    sum += static_cast<double>(s) * static_cast<double>(s);
  }
  const double rms = std::sqrt(sum / static_cast<double>(mono_samples.size()));
  const bool speech_frame = rms >= kVadSpeechRmsThreshold;

  std::vector<int16_t> resampled;
  ResampleInto(mono_samples, sample_rate, &resampled);
  if (resampled.empty()) {
    return std::nullopt;
  }

  if (!has_speech_) {
    if (!speech_frame) {
      // Hold only the most recent 250 ms in the pre-roll ring buffer while
      // waiting for speech onset so opening syllables are preserved without
      // accumulating dead air.
      pre_roll_.insert(pre_roll_.end(), resampled.begin(), resampled.end());
      if (pre_roll_.size() > kPreRollSamples) {
        const size_t excess = pre_roll_.size() - kPreRollSamples;
        pre_roll_.erase(pre_roll_.begin(), pre_roll_.begin() + excess);
      }
      return std::nullopt;
    }
    has_speech_ = true;
    trailing_silence_samples_ = 0;
    if (!pre_roll_.empty()) {
      pcm_16k_.insert(pcm_16k_.end(), pre_roll_.begin(), pre_roll_.end());
      pre_roll_.clear();
    }
  }

  pcm_16k_.insert(pcm_16k_.end(), resampled.begin(), resampled.end());
  if (speech_frame) {
    trailing_silence_samples_ = 0;
  } else {
    trailing_silence_samples_ += resampled.size();
  }

  if (pcm_16k_.size() >= kChunkTargetSamples) {
    return DrainChunk();
  }
  if (pcm_16k_.size() >= kChunkMinPauseSamples &&
      trailing_silence_samples_ >= kTrailingSilenceSamples) {
    return DrainChunk();
  }
  return std::nullopt;
}

std::optional<PcmVadChunker::Chunk> PcmVadChunker::Flush() {
  if (!has_speech_ || pcm_16k_.size() < kMinFlushSamples) {
    Reset();
    return std::nullopt;
  }
  return DrainChunk();
}

PillDecision EvaluatePillVisibility(SessionStatus status,
                                    bool is_audible,
                                    bool is_meeting_url,
                                    bool has_calendar_url_match,
                                    bool dismissed_for_tab,
                                    bool site_suppressed,
                                    bool since_visit_showing) {
  if (status == SessionStatus::kRecording || status == SessionStatus::kPaused) {
    return {/*visible=*/true, /*is_nudge=*/false, status};
  }
  if (since_visit_showing || !is_audible || dismissed_for_tab ||
      site_suppressed) {
    return {/*visible=*/false, /*is_nudge=*/false, SessionStatus::kIdle};
  }
  if (is_meeting_url || has_calendar_url_match) {
    return {/*visible=*/true, /*is_nudge=*/true, SessionStatus::kIdle};
  }
  return {/*visible=*/false, /*is_nudge=*/false, SessionStatus::kIdle};
}

std::u16string FormatElapsedClock(int64_t elapsed_ms) {
  const int64_t total_seconds = std::max<int64_t>(0, elapsed_ms / 1000);
  const int64_t hours = total_seconds / 3600;
  const int64_t minutes = (total_seconds % 3600) / 60;
  const int64_t seconds = total_seconds % 60;
  if (hours > 0) {
    return base::UTF8ToUTF16(
        base::StringPrintf("%lld:%02lld:%02lld", hours, minutes, seconds));
  }
  return base::UTF8ToUTF16(base::StringPrintf("%02lld:%02lld", minutes, seconds));
}

namespace {

// Porter-Duff src-over compositing that preserves translucency when both
// foreground and background carry alpha (e.g., capsule fill over 56% glass).
SkColor SrcOver(SkColor fg, SkColor bg) {
  const float fa = SkColorGetA(fg) / 255.0f;
  const float ba = SkColorGetA(bg) / 255.0f;
  const float out_a = fa + ba * (1.0f - fa);
  if (out_a <= 0.0f) {
    return SK_ColorTRANSPARENT;
  }
  auto blend = [fa, ba, out_a](unsigned f, unsigned b) -> U8CPU {
    const float v = (f * fa + b * ba * (1.0f - fa)) / out_a;
    return static_cast<U8CPU>(std::clamp(std::lround(v), 0L, 255L));
  };
  return SkColorSetARGB(
      static_cast<U8CPU>(std::clamp(std::lround(out_a * 255.0f), 0L, 255L)),
      blend(SkColorGetR(fg), SkColorGetR(bg)),
      blend(SkColorGetG(fg), SkColorGetG(bg)),
      blend(SkColorGetB(fg), SkColorGetB(bg)));
}

}  // namespace

SkColor PickRecordingDotColor(SkColor overlay_fill,
                              SkColor surface_bg,
                              SkColor backing_bg,
                              SkColor ink) {
  // Composite surface over backing (preserving translucency if the window
  // backing itself is frosted glass), then composite the pill/row overlay.
  const SkColor base_surface = SrcOver(surface_bg, backing_bg);
  const SkColor painted = SrcOver(overlay_fill, base_surface);
  const SkColor opaque_ink = SkColorSetA(ink, SK_AlphaOPAQUE);
  const bool dark_surface = !color_utils::IsDark(opaque_ink);

  // Representative opaque background: exact painted color when opaque, or
  // composited over matching-polarity desktop + neutral midpoint when frosted
  // glass (e.g., 56% macOS glass).
  const bool translucent = SkColorGetA(painted) < 250;
  const SkColor matching_backdrop =
      dark_surface ? SkColorSetRGB(0x1E, 0x1F, 0x22)
                   : SkColorSetRGB(0xF5, 0xF5, 0xF7);
  const SkColor bg_primary =
      translucent ? SrcOver(painted, matching_backdrop) : painted;
  const SkColor bg_mid =
      translucent ? SrcOver(painted, SkColorSetRGB(0x80, 0x80, 0x80)) : painted;

  // WCAG 2.1 AA graphical object contrast >= 3.0:1 across both the primary
  // surface and, for frosted glass, a mid-gray behind-window backdrop.
  constexpr float kMinGraphicalContrast = 3.0f;
  const SkColor primary =
      dark_surface ? kRecordingDotDark : kRecordingDotLight;
  if (color_utils::GetContrastRatio(primary, bg_primary) >=
          kMinGraphicalContrast &&
      (!translucent ||
       color_utils::GetContrastRatio(primary, bg_mid) >=
           kMinGraphicalContrast)) {
    return primary;
  }

  // High-contrast same-hue semantic red for translucent glass over arbitrary
  // behind-window wallpapers (dark crimson on light glass, bright coral on
  // dark glass).
  const SkColor high_contrast = dark_surface
                                    ? SkColorSetRGB(0xFF, 0x96, 0x96)
                                    : SkColorSetRGB(0x99, 0x1B, 0x1B);
  if (color_utils::GetContrastRatio(high_contrast, bg_primary) >=
          kMinGraphicalContrast &&
      (!translucent ||
       color_utils::GetContrastRatio(high_contrast, bg_mid) >=
           kMinGraphicalContrast)) {
    return high_contrast;
  }

  const SkColor opposite =
      dark_surface ? kRecordingDotLight : kRecordingDotDark;
  if (color_utils::GetContrastRatio(opposite, bg_primary) >=
      kMinGraphicalContrast) {
    return opposite;
  }
  return opaque_ink;
}

base::DictValue StartSession(content::WebContents* contents,
                             const StartOptions& options) {
  if (!IsEligibleTab(contents)) {
    return base::DictValue()
        .Set("success", false)
        .Set("error", "Transcribe & Record requires a regular non-Ghost tab.");
  }
  auto* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
  auto* service = AudioBrainService::GetOrCreate(profile);
  return service->Start(contents, options);
}

base::DictValue StopSession(content::WebContents* contents,
                            std::string_view reason) {
  if (!IsEligibleTab(contents)) {
    return base::DictValue()
        .Set("success", false)
        .Set("error", "No eligible tab.");
  }
  auto* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
  auto* service = AudioBrainService::Find(profile);
  if (!service) {
    return base::DictValue()
        .Set("success", false)
        .Set("error", "No active Audio Brain session on this tab.");
  }
  return service->Stop(contents, reason);
}

base::DictValue PauseSession(content::WebContents* contents) {
  if (!IsEligibleTab(contents)) {
    return base::DictValue()
        .Set("success", false)
        .Set("error", "No eligible tab.");
  }
  auto* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
  auto* service = AudioBrainService::Find(profile);
  auto* session = service ? service->FindSession(contents) : nullptr;
  if (!session) {
    return base::DictValue()
        .Set("success", false)
        .Set("error", "No active Audio Brain session on this tab.");
  }
  session->Pause();
  return base::DictValue()
      .Set("success", true)
      .Set("session", session->ToDict());
}

base::DictValue ResumeSession(content::WebContents* contents) {
  if (!IsEligibleTab(contents)) {
    return base::DictValue()
        .Set("success", false)
        .Set("error", "No eligible tab.");
  }
  auto* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
  auto* service = AudioBrainService::Find(profile);
  auto* session = service ? service->FindSession(contents) : nullptr;
  if (!session) {
    return base::DictValue()
        .Set("success", false)
        .Set("error", "No active Audio Brain session on this tab.");
  }
  session->Resume();
  return base::DictValue()
      .Set("success", true)
      .Set("session", session->ToDict());
}

base::DictValue SetSessionMic(content::WebContents* contents, bool enabled) {
  if (!IsEligibleTab(contents)) {
    return base::DictValue()
        .Set("success", false)
        .Set("error", "No eligible tab.");
  }
  auto* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
  auto* service = AudioBrainService::Find(profile);
  auto* session = service ? service->FindSession(contents) : nullptr;
  if (!session) {
    return base::DictValue()
        .Set("success", false)
        .Set("error", "No active Audio Brain session on this tab.");
  }
  session->SetMicEnabled(enabled);
  return base::DictValue()
      .Set("success", true)
      .Set("enabled", session->mic_enabled())
      .Set("micEnabled", session->mic_enabled())
      .Set("micAuthorized", GetMicAuthStatusName());
}

base::DictValue GetStatus(Profile* profile, std::optional<int> tab_id) {
  if (!profile || profile->IsOffTheRecord()) {
    return base::DictValue()
        .Set("success", true)
        .Set("sessions", base::ListValue())
        .Set("speechAuthorized", GetSpeechAuthStatusName())
        .Set("micAuthorized", GetMicAuthStatusName())
        .Set("onDeviceSupported", IsOnDeviceSpeechSupported());
  }
  if (auto* service = AudioBrainService::Find(profile)) {
    return service->StatusDict(tab_id);
  }
  return base::DictValue()
      .Set("success", true)
      .Set("sessions", base::ListValue())
      .Set("speechAuthorized", GetSpeechAuthStatusName())
      .Set("micAuthorized", GetMicAuthStatusName())
      .Set("onDeviceSupported", IsOnDeviceSpeechSupported());
}

base::DictValue GetMeetingHint(content::WebContents* contents) {
  base::DictValue hint;
  if (!IsEligibleTab(contents)) {
    return base::DictValue().Set("success", true).Set("hint", std::move(hint));
  }
  auto* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
  const GURL url = contents->GetLastCommittedURL();
  const PageClassification classified = ClassifyUrl(url);
  const auto match = FindActiveMeetingForTab(profile, url);
  const auto* tab_data = TabUiData::Find(contents);
  const bool dismissed = tab_data && tab_data->nudge_dismissed();
  const bool site_suppressed = IsSiteNudgeSuppressed(profile, url);
  const bool audible = contents->IsCurrentlyAudible();
  const UiState ui = GetUiState(contents);
  const PillDecision decision = EvaluatePillVisibility(
      ui.status, audible, classified.is_meeting_url,
      match && match->url_matched, dismissed, site_suppressed,
      /*since_visit_showing=*/false);

  const std::string page_title = base::UTF16ToUTF8(contents->GetTitle());
  const std::string suggested_title =
      (match && !match->event.title.empty()) ? match->event.title : page_title;

  hint.Set("tabId", TabIdFor(contents));
  hint.Set("url", url.spec());
  hint.Set("host", url.host());
  hint.Set("pageTitle", page_title);
  if (!suggested_title.empty()) {
    hint.Set("suggestedTitle", suggested_title);
  }
  hint.Set("kind", PageKindName(classified.kind));
  hint.Set("isMeeting", classified.is_meeting_url ||
                            (match && match->url_matched));
  hint.Set("audible", audible);
  hint.Set("shouldNudge", decision.is_nudge);
  hint.Set("dismissed", dismissed);
  hint.Set("nudgeDismissed", dismissed);
  hint.Set("siteSuppressed", site_suppressed);
  if (classified.meeting_service) {
    const std::string_view svc =
        MeetingServiceName(*classified.meeting_service);
    hint.Set("service", svc);
    hint.Set("meetingService", svc);
  }
  if (match) {
    hint.Set("calendarEvent", SerializeCalendarEvent(match->event));
  }
  return base::DictValue().Set("success", true).Set("hint", std::move(hint));
}

void DismissNudge(content::WebContents* contents, bool suppress_site) {
  if (!IsEligibleTab(contents)) {
    return;
  }
  auto* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
  TabUiData::GetOrCreate(contents).set_nudge_dismissed(true);
  if (suppress_site) {
    SetSiteNudgeSuppressed(profile, contents->GetLastCommittedURL(), true);
  }
  if (auto* service = AudioBrainService::GetOrCreate(profile)) {
    service->NotifyChanged();
  }
}

bool IsSiteNudgeSuppressed(Profile* profile, const GURL& url) {
  if (!profile || profile->IsOffTheRecord() || !url.SchemeIsHTTPOrHTTPS()) {
    return false;
  }
  auto* prefs = profile->GetPrefs();
  if (!prefs || !prefs->FindPreference(kNudgeSuppressedHostsPref)) {
    return false;
  }
  return prefs->GetDict(kNudgeSuppressedHostsPref)
      .FindBool(base::ToLowerASCII(url.host()))
      .value_or(false);
}

void SetSiteNudgeSuppressed(Profile* profile,
                            const GURL& url,
                            bool suppressed) {
  if (!profile || profile->IsOffTheRecord() || !url.SchemeIsHTTPOrHTTPS()) {
    return;
  }
  auto* prefs = profile->GetPrefs();
  if (!prefs || !prefs->FindPreference(kNudgeSuppressedHostsPref)) {
    return;
  }
  const std::string host = base::ToLowerASCII(url.host());
  if (host.empty()) {
    return;
  }
  ScopedDictPrefUpdate update(prefs, kNudgeSuppressedHostsPref);
  if (suppressed) {
    update->Set(host, true);
  } else {
    update->Remove(host);
  }
  if (auto* service = AudioBrainService::Find(profile)) {
    service->NotifyChanged();
  }
}

void SyncUiState(content::WebContents* contents,
                 SessionStatus status,
                 std::optional<int64_t> elapsed_ms,
                 std::optional<bool> mic_enabled,
                 std::optional<int> segment_count,
                 std::optional<std::string> title) {
  if (!IsEligibleTab(contents)) {
    return;
  }
  auto& data = TabUiData::GetOrCreate(contents);
  auto& synced = data.mutable_synced();
  synced.status = status;
  if (elapsed_ms) {
    synced.elapsed_ms = std::max<int64_t>(0, *elapsed_ms);
  }
  if (mic_enabled) {
    synced.mic_enabled = *mic_enabled;
  }
  if (segment_count) {
    synced.segment_count = std::max(0, *segment_count);
  }
  if (title) {
    synced.title = *title;
  }
  auto* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
  if (auto* service = AudioBrainService::GetOrCreate(profile)) {
    service->NotifyChanged();
  }
}

UiState GetUiState(content::WebContents* contents) {
  UiState out;
  if (!IsEligibleTab(contents)) {
    return out;
  }
  const auto* tab_data = TabUiData::Find(contents);
  if (tab_data) {
    out = tab_data->synced();
    out.nudge_dismissed = tab_data->nudge_dismissed();
  }
  auto* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
  if (auto* service = AudioBrainService::Find(profile)) {
    if (auto* session = service->FindSession(contents)) {
      out.status = session->status();
      out.elapsed_ms = session->ElapsedMs();
      out.mic_enabled = session->mic_enabled();
      out.segment_count = std::max(out.segment_count, session->segment_count());
      out.session_id = session->id();
      if (out.title.empty()) {
        out.title = session->title();
      }
    }
  }
  return out;
}

bool OpenSidePanelForTab(content::WebContents* contents) {
  if (!IsEligibleTab(contents)) {
    return false;
  }
  if (auto& opener = TestSidePanelOpener(); opener) {
    opener.Run(contents);
    return true;
  }
  auto* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
  auto* tab = tabs::TabInterface::MaybeGetFromContents(contents);
  BrowserWindowInterface* browser =
      tab ? tab->GetBrowserWindowInterface() : nullptr;

  BrowserWindowInterface* target = nullptr;
  if (browser && browser->GetType() == BrowserWindowInterface::TYPE_NORMAL) {
    target = browser;
  } else {
    // Little Aux / Peek (TYPE_POPUP) has no side-panel host of its own; dock
    // the Agent Side Panel in its source or active normal Aux window while
    // leaving the Little Aux call window undisturbed.
    BrowserWindowInterface* source =
        browser ? aux::preview::GetSource(browser) : nullptr;
    if (source && source->GetType() == BrowserWindowInterface::TYPE_NORMAL &&
        source->GetProfile() == profile) {
      target = source;
    } else if (auto* collection = ProfileBrowserCollection::GetForProfile(profile)) {
      target = collection->FindTabbedBrowser();
    }
  }
  if (!target || target->GetType() != BrowserWindowInterface::TYPE_NORMAL) {
    return false;
  }
  auto* panel = SidePanelUI::From(target);
  if (!panel) {
    return false;
  }
  panel->Show(
      SidePanelEntryKey(SidePanelEntryId::kExtension, aux::kAgentExtensionId),
      SidePanelOpenTrigger::kExtension);
  return true;
}

void DispatchUiAction(content::WebContents* contents,
                      std::string_view action,
                      std::optional<bool> include_mic) {
  if (!IsEligibleTab(contents)) {
    return;
  }
  if (action == "start" || action == "toggle" || action == "open-panel" ||
      action == "ask-aux") {
    OpenSidePanelForTab(contents);
  }
  auto* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
  const GURL url = contents->GetLastCommittedURL();
  base::DictValue payload;
  payload.Set("kind", "ui-action");
  payload.Set("action", action);
  const int tab_id = TabIdFor(contents);
  if (tab_id >= 0) {
    payload.Set("tabId", tab_id);
  }
  if (include_mic.has_value()) {
    payload.Set("includeMic", *include_mic);
  }
  if (url.is_valid()) {
    payload.Set("url", url.spec());
    payload.Set("host", url.host());
  }
  payload.Set("title", base::UTF16ToUTF8(contents->GetTitle()));
  DispatchEvent(profile, std::move(payload));
}

void NotifyMeetingNudgeIfEligible(content::WebContents* contents) {
  if (!IsEligibleTab(contents)) {
    return;
  }
  auto* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
  const GURL url = contents->GetLastCommittedURL();
  if (!url.SchemeIsHTTPOrHTTPS() || !contents->IsCurrentlyAudible()) {
    return;
  }
  const PageClassification classified = ClassifyUrl(url);
  const auto match = FindActiveMeetingForTab(profile, url);
  auto& tab_data = TabUiData::GetOrCreate(contents);
  const UiState ui = GetUiState(contents);
  const PillDecision decision = EvaluatePillVisibility(
      ui.status, /*is_audible=*/true, classified.is_meeting_url,
      match && match->url_matched, tab_data.nudge_dismissed(),
      IsSiteNudgeSuppressed(profile, url), /*since_visit_showing=*/false);
  if (!decision.is_nudge || tab_data.last_nudged_url() == url.spec()) {
    return;
  }
  tab_data.set_last_nudged_url(url.spec());

  base::DictValue payload;
  payload.Set("kind", "meeting-nudge");
  const int tab_id = TabIdFor(contents);
  if (tab_id >= 0) {
    payload.Set("tabId", tab_id);
  }
  payload.Set("url", url.spec());
  payload.Set("host", url.host());
  payload.Set("title", base::UTF16ToUTF8(contents->GetTitle()));
  payload.Set("pageKind", PageKindName(classified.kind));
  if (classified.meeting_service) {
    const std::string_view svc =
        MeetingServiceName(*classified.meeting_service);
    payload.Set("service", svc);
    payload.Set("meetingService", svc);
  }
  if (match) {
    payload.Set("calendarEvent", SerializeCalendarEvent(match->event));
  }
  base::DictValue hint_result = GetMeetingHint(contents);
  if (auto* hint = hint_result.FindDict("hint")) {
    payload.Set("hint", hint->Clone());
  }
  DispatchEvent(profile, std::move(payload));
}

base::CallbackListSubscription AddStateCallback(
    Profile* profile,
    base::RepeatingClosure callback) {
  auto* service = AudioBrainService::GetOrCreate(profile);
  return service ? service->AddCallback(std::move(callback))
                 : base::CallbackListSubscription();
}

void SetCaptureBackendFactoryForTesting(CaptureBackendFactory factory) {
  TestBackendFactory() = std::move(factory);
}

void SetEventObserverForTesting(EventObserverForTesting observer) {
  TestEventObserver() = std::move(observer);
}

void SetSidePanelOpenerForTesting(SidePanelOpenerForTesting opener) {
  TestSidePanelOpener() = std::move(opener);
}

}  // namespace aux::audio_brain
