// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license.
#include "chrome/browser/ui/performance/native_performance.h"

#include <cstdio>
#include <map>
#include "build/build_config.h"
#if BUILDFLAG(IS_MAC)
#include <libproc.h>
#include <sys/resource.h>
#include <unistd.h>
#endif
#include "base/check.h"
#include "base/functional/bind.h"
#include "base/json/json_writer.h"
#include "base/strings/string_number_conversions.h"
#include "base/values.h"
#include "base/metrics/histogram_functions.h"
#include "base/no_destructor.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "content/public/browser/navigation_handle.h"
#include "net/http/http_response_headers.h"
#include "services/network/public/mojom/url_response_head.mojom.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "chrome/common/pref_names.h"
#include "components/prefs/pref_service.h"
#include "components/startup_metric_utils/browser/startup_metric_utils.h"
#include "components/viz/common/frame_timing_details.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_process_host.h"
#include "content/public/browser/web_contents.h"
#include "components/input/native_web_keyboard_event.h"
#include "third_party/blink/public/common/input/web_input_event.h"
#include "ui/compositor/compositor.h"
#include "ui/events/event.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget.h"
#include "url/gurl.h"

namespace {
base::TimeTicks OriginalProcessStart() {
#if BUILDFLAG(IS_MAC)
  // Kernel birth includes launch/dyld work before Chromium's main entry point.
  // Query only the original current browser process; never adopt another PID.
  rusage_info_v0 usage{};
  if (proc_pid_rusage(getpid(), RUSAGE_INFO_V0,
                     reinterpret_cast<rusage_info_t*>(&usage)) != 0 ||
      !usage.ri_proc_start_abstime || usage.ri_proc_exit_abstime) return {};
  return base::TimeTicks::FromMachAbsoluteTime(usage.ri_proc_start_abstime);
#else
  return startup_metric_utils::GetBrowser().GetApplicationStartTicksForStartup();
#endif
}
std::map<views::Widget*, NativePerformance*>& Registry() {
  static base::NoDestructor<std::map<views::Widget*, NativePerformance*>> registry;
  return *registry;
}
}  // namespace

// Tracks only the served fixture in this original browser's active tab. A
// renderer load/paint notification alone is never recorded as presentation.
class NativePerformancePage : public content::WebContentsObserver,
                              public TabStripModelObserver,
                              public content::RenderWidgetHostObserver {
 public:
  NativePerformancePage(NativePerformance* owner, TabStripModel* tabs)
      : owner_(owner), tabs_(tabs) {
    if (tabs_) {
      tabs_->AddObserver(this);
      Observe(tabs_->GetActiveWebContents());
      AttachInputHost();
    }
  }
  ~NativePerformancePage() override {
    DetachInputHost();
    if (tabs_) tabs_->RemoveObserver(this);
  }
  content::WeakDocumentPtr InputDocument() const {
    auto* frame = web_contents() ? web_contents()->GetPrimaryMainFrame() : nullptr;
    if (!frame) return {};
    auto document = frame->GetWeakDocumentPtr();
    return Current(document) ? document : content::WeakDocumentPtr();
  }
 private:
  bool Current(content::WeakDocumentPtr document) const {
    auto* frame = document.AsRenderFrameHostIfValid();
    if (!frame || !frame->IsRenderFrameLive() || owner_->retired_ ||
        !tabs_ || !web_contents() ||
        tabs_->GetActiveWebContents() != web_contents() ||
        web_contents()->GetPrimaryMainFrame() != frame ||
        !owner_->widget_ || !owner_->widget_->IsActive()) return false;
    const auto* response = frame->GetLastResponseHead();
    if (frame->IsErrorDocument() || !response || !response->headers ||
        response->headers->response_code() != 200) return false;
    const GURL fixture(g_browser_process->local_state()->GetString(
        prefs::kNativeBenchmarkFixtureUrl));
    return fixture.is_valid() && fixture.SchemeIs("http") &&
           (fixture.host() == "127.0.0.1" || fixture.host() == "[::1]") &&
           fixture.path().starts_with("/aux-native-perf/") &&
           !fixture.has_username() && !fixture.has_password() &&
           frame->GetLastCommittedURL() == fixture;
  }
  void AttachInputHost() {
    if (input_host_ || !web_contents() || !web_contents()->GetPrimaryMainFrame()) return;
    auto* frame = web_contents()->GetPrimaryMainFrame();
    input_host_ = frame->GetRenderWidgetHost();
    input_callback_ = base::BindRepeating(
        &NativePerformancePage::OnKeyPress, base::Unretained(this),
        frame->GetWeakDocumentPtr());
    input_host_->AddObserver(this);
    input_host_->AddKeyPressEventCallback(input_callback_);
  }
  void DetachInputHost() {
    owner_->tab_input_document_ = {};
    if (!input_host_) return;
    input_host_->RemoveKeyPressEventCallback(input_callback_);
    input_host_->RemoveObserver(this);
    input_host_ = nullptr;
    input_callback_.Reset();
  }
  bool OnKeyPress(content::WeakDocumentPtr document,
                  const input::NativeWebKeyboardEvent& event) {
    auto* frame = document.AsRenderFrameHostIfValid();
    if (Current(document) && frame->GetRenderWidgetHost() == input_host_)
      owner_->ObserveTabKeyPress(event);
    return false;  // Measurement never handles or changes the original event.
  }
  void RenderWidgetHostDestroyed(content::RenderWidgetHost* host) override {
    if (host == input_host_) DetachInputHost();
  }
  void WebContentsDestroyed() override { DetachInputHost(); }
  void PrimaryPageChanged(content::Page&) override {
    DetachInputHost();
    AttachInputHost();
  }
  void Present(bool tab_switch, base::TimeTicks input) {
    if (!web_contents() || !web_contents()->GetPrimaryMainFrame() || (tab_switch && input.is_null())) return;
    auto document = web_contents()->GetPrimaryMainFrame()->GetWeakDocumentPtr();
    if (!Current(document)) return;
    web_contents()->GetPrimaryMainFrame()->GetRenderWidgetHost()->InsertVisualStateCallback(
        base::BindOnce(&NativePerformancePage::Submitted,
                       weak_factory_.GetWeakPtr(), document, input, tab_switch));
  }
  void Submitted(content::WeakDocumentPtr document, base::TimeTicks input,
                 bool tab_switch, bool success) {
    if (!success || !Current(document) || !owner_->widget_->GetCompositor()) return;
    auto* compositor = owner_->widget_->GetCompositor();
    compositor->RequestSuccessfulPresentationTimeForNextFrame(base::BindOnce(
        &NativePerformancePage::Presented, weak_factory_.GetWeakPtr(),
        document, input, tab_switch));
    compositor->ScheduleFullRedraw();
  }
  void Presented(content::WeakDocumentPtr document, base::TimeTicks input,
                 bool tab_switch, const viz::FrameTimingDetails& details) {
    const auto time = details.presentation_feedback.timestamp;
    if (!Current(document) || time.is_null()) return;
    if (tab_switch) {
      if (input.is_null() || time < input) return;
      if (input != owner_->tab_input_time_) return;
      owner_->tab_input_time_ = base::TimeTicks();
      const auto& feedback = details.presentation_feedback;
      const auto interval =
          (feedback.flags & gfx::PresentationFeedback::kVSync) &&
                  feedback.interval.is_positive()
              ? feedback.interval
              : base::TimeDelta();
      // One accepted original input produces exactly one pair. Zero preserves
      // an unavailable display interval instead of guessing a refresh rate.
      base::UmaHistogramMicrosecondsTimes("AuxPerf.TabSwitchInputToPresentedUs",
                                         time - input);
      base::UmaHistogramMicrosecondsTimes("AuxPerf.TabSwitchFrameIntervalUs",
                                         interval);
      return;
    }
    // A distinct fixture document has reached the original active compositor.
    // Preparation needs every document; cold interactivity remains one-shot.
    if (!fixture_presented_) {
      fixture_presented_ = true;
      base::UmaHistogramBoolean("AuxPerf.FixturePresented", true);
    }
    if (input.is_null() || time < input || owner_->interactive_recorded_) return;
    const auto start = OriginalProcessStart();
    if (start.is_null() || time < start) return;
    owner_->interactive_recorded_ = true;
    base::UmaHistogramLongTimes("AuxPerf.ColdLaunchToUsableContent", time - start);
    base::UmaHistogramTimes("AuxPerf.NavigationInputToPresented", time - input);
  }
  void OnTabStripModelChanged(TabStripModel* tabs,
      const TabStripModelChange&, const TabStripSelectionChange&) override {
    auto* active = tabs->GetActiveWebContents();
    if (active == web_contents()) return;
    auto* previous = web_contents() ? web_contents()->GetPrimaryMainFrame() : nullptr;
    const auto input = previous && previous->IsRenderFrameLive() &&
        owner_->tab_input_document_.AsRenderFrameHostIfValid() == previous
        ? owner_->tab_input_time_ : base::TimeTicks();
    owner_->tab_input_document_ = {};
    weak_factory_.InvalidateWeakPtrs();
    loaded_ = painted_ = fixture_presented_ = false;
    DetachInputHost();
    Observe(active);
    AttachInputHost();
    Present(true, input);
  }
  void OnTabStripModelDestroyed(TabStripModel* tabs) override {
    CHECK(tabs == tabs_);
    // ModelDestroyed already removed this observer before this notification.
    tabs_ = nullptr;
    weak_factory_.InvalidateWeakPtrs();
    DetachInputHost();
    owner_->tab_input_document_ = {};
    Observe(nullptr);
  }
  void DidStartNavigation(content::NavigationHandle* navigation) override {
    if (!navigation->IsInPrimaryMainFrame() || navigation->IsSameDocument()) return;
    owner_->tab_input_document_ = {};
    weak_factory_.InvalidateWeakPtrs();
    loaded_ = painted_ = fixture_presented_ = false;
    navigation_input_ = owner_->input_time_;
  }
  void DidFinishLoad(content::RenderFrameHost* frame, const GURL&) override {
    if (frame != web_contents()->GetPrimaryMainFrame()) return;
    loaded_ = true;
    if (painted_) Present(false, navigation_input_);
  }
  void DidFirstVisuallyNonEmptyPaint() override {
    painted_ = true;
    if (loaded_) Present(false, navigation_input_);
  }
  raw_ptr<NativePerformance> owner_;
  raw_ptr<TabStripModel> tabs_;
  raw_ptr<content::RenderWidgetHost> input_host_ = nullptr;
  content::RenderWidgetHost::KeyPressEventCallback input_callback_;
  base::TimeTicks navigation_input_;
  bool loaded_ = false;
  bool painted_ = false;
  bool fixture_presented_ = false;
  base::WeakPtrFactory<NativePerformancePage> weak_factory_{this};
};

bool NativePerformance::Enabled() {
  return g_browser_process && g_browser_process->local_state() &&
         g_browser_process->local_state()->GetBoolean(prefs::kNativeBenchmarkEnabled);
}
std::unique_ptr<NativePerformance> NativePerformance::Install(
    views::Widget* widget, content::WebContents* shell, TabStripModel* tabs) {
  if (!Enabled()) return nullptr;
  return std::make_unique<NativePerformance>(widget, shell, tabs);
}
NativePerformance* NativePerformance::ForWidget(views::Widget* widget) {
  const auto found = Registry().find(widget);
  return found == Registry().end() ? nullptr : found->second;
}
NativePerformance::NativePerformance(views::Widget* widget,
                                     content::WebContents* shell, TabStripModel* tabs)
    : content::WebContentsObserver(shell),
      widget_(widget),
      profile_(tabs ? tabs->profile() : nullptr) {
  CHECK(widget_);
  CHECK(!Registry().contains(widget_));
  Registry().emplace(widget_, this);
  widget_->AddObserver(this);
  widget_->GetRootView()->AddPreTargetHandler(this);
  AttachInputHost();
  page_ = std::make_unique<NativePerformancePage>(this, tabs);
}
NativePerformance::~NativePerformance() {
  RetireShellRole();
  page_.reset();
  DetachInputHost();
  if (widget_) {
    widget_->GetRootView()->RemovePreTargetHandler(this);
    widget_->RemoveObserver(this);
    Registry().erase(widget_);
  }
}
void NativePerformance::OnWidgetDestroying(views::Widget* widget) {
  CHECK(widget == widget_);
  RetireShellRole();
  weak_factory_.InvalidateWeakPtrs();
  page_.reset();
  DetachInputHost();
  widget_->GetRootView()->RemovePreTargetHandler(this);
  widget_->RemoveObserver(this);
  Registry().erase(widget_);
  widget_ = nullptr;
}
void NativePerformance::Input(base::TimeTicks timestamp) {
  if (retired_ || !widget_ || !widget_->IsVisible() || timestamp.is_null() ||
      timestamp == input_time_) return;
  input_time_ = timestamp;
  ++input_serial_;
}
void NativePerformance::TabInput(base::TimeTicks timestamp) {
  if (retired_ || !widget_ || !widget_->IsVisible() || !widget_->IsActive() ||
      !page_ || timestamp.is_null() || timestamp == tab_input_time_) return;
  auto document = page_->InputDocument();
  if (!document.AsRenderFrameHostIfValid()) return;
  tab_input_document_ = document;
  tab_input_time_ = timestamp;
}
void NativePerformance::ObserveTabKeyPress(const input::NativeWebKeyboardEvent& event) {
  if (event.GetType() == blink::WebInputEvent::Type::kRawKeyDown &&
      event.windows_key_code == ui::VKEY_TAB &&
      (event.GetModifiers() & blink::WebInputEvent::kControlKey) &&
      !(event.GetModifiers() & (blink::WebInputEvent::kAltKey | blink::WebInputEvent::kMetaKey)) &&
      !event.skip_if_unhandled)
    TabInput(event.TimeStamp());
}
void NativePerformance::ObserveTabShortcut(
    content::WeakDocumentPtr document,
    const input::NativeWebKeyboardEvent& event) {
  auto* frame = document.AsRenderFrameHostIfValid();
  if (frame && frame->IsRenderFrameLive() && web_contents() &&
      web_contents()->GetPrimaryMainFrame() == frame &&
      frame->GetRenderWidgetHost() == input_host_)
    ObserveTabKeyPress(event);
}
bool NativePerformance::OnShellKeyPress(content::WeakDocumentPtr document,
                                       const input::NativeWebKeyboardEvent& event) {
  ObserveTabShortcut(document, event);
  return false;  // Run before accelerator handling without consuming the key.
}
void NativePerformance::OnKeyEvent(ui::KeyEvent* event) {
  if (event->type() == ui::EventType::kKeyPressed &&
      event->key_code() == ui::VKEY_TAB && event->IsControlDown() &&
      !(event->flags() & (ui::EF_COMMAND_DOWN | ui::EF_ALT_DOWN)))
    TabInput(event->time_stamp());
  if (event->type() == ui::EventType::kKeyPressed &&
      !(event->flags() & (ui::EF_COMMAND_DOWN | ui::EF_CONTROL_DOWN | ui::EF_ALT_DOWN))) {
    Input(event->time_stamp());
  }
}
void NativePerformance::OnInputEvent(
    const content::RenderWidgetHost& host,
    const blink::WebInputEvent& event,
    content::RenderWidgetHost::InputEventObserver::InputEventSource) {
  if (&host == input_host_ && event.GetType() == blink::WebInputEvent::Type::kChar)
    Input(event.TimeStamp());
}
void NativePerformance::AttachInputHost() {
  if (retired_ || !web_contents() || !web_contents()->GetPrimaryMainFrame()) return;
  input_host_ = web_contents()->GetPrimaryMainFrame()->GetRenderWidgetHost();
  input_key_callback_ = base::BindRepeating(
      &NativePerformance::OnShellKeyPress, base::Unretained(this),
      web_contents()->GetPrimaryMainFrame()->GetWeakDocumentPtr());
  input_host_->AddInputEventObserver(this);
  input_host_->AddObserver(this);
  input_host_->AddKeyPressEventCallback(input_key_callback_);
}
void NativePerformance::DetachInputHost() {
  if (!input_host_) return;
  input_host_->RemoveKeyPressEventCallback(input_key_callback_);
  input_host_->RemoveInputEventObserver(this);
  input_host_->RemoveObserver(this);
  input_host_ = nullptr;
  input_key_callback_.Reset();
}
void NativePerformance::RenderWidgetHostDestroyed(content::RenderWidgetHost* host) {
  if (host == input_host_) {
    RetireShellRole();
    DetachInputHost();
  }
}
void NativePerformance::PrimaryPageChanged(content::Page&) {
  // The initial shell navigation is expected. A replacement after its first
  // presentation retires the original measurement owner rather than adopting it.
  if (first_frame_recorded_ || controls_ready_requested_) {
    RetireShellRole();
    retired_ = true;
    page_.reset();
  }
  weak_factory_.InvalidateWeakPtrs();
  DetachInputHost();
  input_time_ = base::TimeTicks();
  committed_query_id_ = 0;
  controls_document_ = {};
  controls_presentation_pending_ = false;
  AttachInputHost();
}
void NativePerformance::CommitQuery(int query_id) {
  if (!widget_ || !web_contents() || !input_host_ || input_time_.is_null() ||
      query_id <= committed_query_id_ || recorded_serial_ == input_serial_) return;
  committed_query_id_ = query_id;
  auto document = web_contents()->GetPrimaryMainFrame()->GetWeakDocumentPtr();
  input_host_->InsertVisualStateCallback(base::BindOnce(
      &NativePerformance::QuerySubmitted, weak_factory_.GetWeakPtr(),
      document, input_time_, input_serial_, query_id));
}
void NativePerformance::QuerySubmitted(content::WeakDocumentPtr document,
                                      base::TimeTicks input,
                                      uint64_t serial,
                                      int query_id,
                                      bool success) {
  if (!success || !document.AsRenderFrameHostIfValid() || !widget_ ||
      !widget_->IsVisible() || serial != input_serial_ ||
      query_id != committed_query_id_ || !widget_->GetCompositor()) return;
  auto* compositor = widget_->GetCompositor();
  compositor->RequestSuccessfulPresentationTimeForNextFrame(base::BindOnce(
      &NativePerformance::QueryPresented, weak_factory_.GetWeakPtr(),
      document, input, serial, query_id));
  // The visual-state roundtrip already submitted the committed result frame.
  // Request a real draw so a previously drawn frame cannot leave feedback pending.
  compositor->ScheduleFullRedraw();
}
void NativePerformance::QueryPresented(content::WeakDocumentPtr document,
                                      base::TimeTicks input,
                                      uint64_t serial,
                                      int query_id,
                                      const viz::FrameTimingDetails& details) {
  const auto presentation = details.presentation_feedback.timestamp;
  if (!document.AsRenderFrameHostIfValid() || !widget_ || !widget_->IsVisible() ||
      serial != input_serial_ || query_id != committed_query_id_ ||
      recorded_serial_ == serial || presentation.is_null() || presentation < input) return;
  recorded_serial_ = serial;
  base::UmaHistogramTimes("AuxPerf.CommandBarInputToPresented", presentation - input);
}
void NativePerformance::CommitStockQuery(ui::Compositor* compositor) {
  if (!widget_ || !widget_->IsVisible() || !compositor || input_time_.is_null() ||
      recorded_serial_ == input_serial_) return;
  compositor->RequestSuccessfulPresentationTimeForNextFrame(base::BindOnce(
      [](base::WeakPtr<NativePerformance> self, base::TimeTicks input,
         uint64_t serial, const viz::FrameTimingDetails& details) {
        const auto presentation = details.presentation_feedback.timestamp;
        if (!self || !self->widget_ || !self->widget_->IsVisible() ||
            self->input_serial_ != serial || self->recorded_serial_ == serial ||
            presentation.is_null() || presentation < input) return;
        self->recorded_serial_ = serial;
        base::UmaHistogramTimes("AuxPerf.CommandBarInputToPresented", presentation - input);
      }, weak_factory_.GetWeakPtr(), input_time_, input_serial_));
}
void NativePerformance::OnWidgetVisibilityChanged(views::Widget* widget,
                                                  bool visible) {
  if (widget != widget_ || !visible) return;
  PresentWindowControls();
  if (window_shown_recorded_) return;
  const auto start = OriginalProcessStart();
  if (start.is_null()) return;
  window_shown_recorded_ = true;
  base::UmaHistogramLongTimes("AuxPerf.WindowShown", base::TimeTicks::Now() - start);
}
void NativePerformance::SetWindowCreationStart(base::TimeTicks start) {
  if (retired_ || !widget_ || !profile_ || first_frame_recorded_ ||
      !window_creation_start_.is_null() || start.is_null()) return;
  for (const auto& [widget, observer] : Registry()) {
    if (widget != widget_ && widget->IsVisible() && !observer->retired_ &&
        observer->profile_ == profile_ && observer->first_frame_recorded_) {
      window_creation_start_ = start;
      PresentWindowControls();
      return;
    }
  }
}
void NativePerformance::CommitWindowReady() {
  if (retired_ || !web_contents() || !input_host_ || controls_ready_requested_) return;
  auto* frame = web_contents()->GetPrimaryMainFrame();
  if (!frame || frame->GetRenderWidgetHost() != input_host_) return;
  controls_ready_requested_ = true;
  controls_document_ = frame->GetWeakDocumentPtr();
  PresentWindowControls();
}
bool NativePerformance::CurrentControlsDocument() const {
  auto* frame = controls_document_.AsRenderFrameHostIfValid();
  return !retired_ && frame && frame->IsRenderFrameLive() && web_contents() &&
         input_host_ &&
         web_contents()->GetPrimaryMainFrame() == frame &&
         frame->GetRenderWidgetHost() == input_host_;
}
void NativePerformance::PresentWindowControls() {
  if (window_creation_start_.is_null() || !CurrentControlsDocument() ||
      !widget_ || !widget_->IsVisible() || !widget_->IsActive() ||
      controls_presentation_pending_ ||
      controls_ready_recorded_) return;
  controls_presentation_pending_ = true;
  input_host_->InsertVisualStateCallback(base::BindOnce(
      &NativePerformance::WindowControlsSubmitted, weak_factory_.GetWeakPtr()));
}
void NativePerformance::WindowControlsSubmitted(bool success) {
  if (!success || !CurrentControlsDocument() || !widget_ ||
      !widget_->IsVisible() || !widget_->IsActive() || !widget_->GetCompositor()) {
    controls_presentation_pending_ = false;
    return;
  }
  auto* compositor = widget_->GetCompositor();
  compositor->RequestSuccessfulPresentationTimeForNextFrame(base::BindOnce(
      &NativePerformance::WindowControlsPresented, weak_factory_.GetWeakPtr()));
  compositor->ScheduleFullRedraw();
}
void NativePerformance::WindowControlsPresented(
    const viz::FrameTimingDetails& details) {
  controls_presentation_pending_ = false;
  if (CurrentControlsDocument() && widget_ && widget_->IsActive())
    RecordWindowControlsReady(details.presentation_feedback.timestamp);
}
void NativePerformance::RecordWindowControlsReady(base::TimeTicks presentation) {
  if (retired_ || controls_ready_recorded_ || !widget_ || !widget_->IsVisible() ||
      window_creation_start_.is_null() || presentation.is_null() ||
      presentation < window_creation_start_) return;
  controls_ready_recorded_ = true;
  base::UmaHistogramMicrosecondsTimes("AuxPerf.WarmWindowControlsReadyUs",
                                     presentation - window_creation_start_);
}
void NativePerformance::OnWidgetActivationChanged(views::Widget* widget,
                                                 bool active) {
  if (widget == widget_ && active) PresentWindowControls();
}
void NativePerformance::RecordFirstFrame(base::TimeTicks presentation) {
  const auto start = OriginalProcessStart();
  if (retired_ || first_frame_recorded_ || !widget_ || presentation.is_null() ||
      start.is_null() || presentation < start) return;
  first_frame_recorded_ = true;
  RecordShellRole();
  base::UmaHistogramLongTimes("AuxPerf.FirstFrame", presentation - start);
  if (!window_creation_start_.is_null() && presentation >= window_creation_start_) {
    base::UmaHistogramMicrosecondsTimes("AuxPerf.WarmWindowFirstFrameUs",
                                       presentation - window_creation_start_);
    // Stock BrowserView's native controls exist before its first presentation.
    // Aux instead waits for its actual address editor and shortcut listeners.
    if (!web_contents()) RecordWindowControlsReady(presentation);
  }
}
void NativePerformance::RecordShellRole() {
#if BUILDFLAG(IS_MAC)
  if (!Enabled() || retired_ || !web_contents() || shell_role_recorded_)
    return;
  auto* frame = web_contents()->GetPrimaryMainFrame();
  if (!frame || !frame->IsRenderFrameLive() ||
      !frame->GetLastCommittedURL().SchemeIs("chrome") ||
      frame->GetLastCommittedURL().host() != "aux")
    return;
  const auto pid = frame->GetProcess()->GetProcess().Pid();
  rusage_info_v0 usage{};
  if (pid <= 0 ||
      proc_pid_rusage(pid, RUSAGE_INFO_V0,
                      reinterpret_cast<rusage_info_t*>(&usage)) != 0 ||
      !usage.ri_proc_start_abstime || usage.ri_proc_exit_abstime)
    return;
  auto json = base::WriteJson(
      base::DictValue()
          .Set("event", "AUX_PERF_SHELL_ROLE")
          .Set("browserPid", getpid())
          .Set("pid", pid)
          .Set("startMachTicks",
               base::NumberToString(usage.ri_proc_start_abstime)));
  if (!json)
    return;
  shell_role_recorded_ = true;
  fprintf(stderr, "%s\n", json->c_str());
#endif
}

void NativePerformance::RetireShellRole() {
#if BUILDFLAG(IS_MAC)
  if (!shell_role_recorded_)
    return;
  shell_role_recorded_ = false;
  if (!Enabled())
    return;
  auto json = base::WriteJson(base::DictValue()
                                  .Set("event", "AUX_PERF_SHELL_RETIRED")
                                  .Set("browserPid", getpid()));
  if (json)
    fprintf(stderr, "%s\n", json->c_str());
#endif
}

void NativePerformance::DidFirstVisuallyNonEmptyPaint() {
  if (!widget_ || !input_host_ || !web_contents() || first_frame_recorded_) return;
  const auto document = web_contents()->GetPrimaryMainFrame()->GetWeakDocumentPtr();
  input_host_->InsertVisualStateCallback(base::BindOnce(
      [](base::WeakPtr<NativePerformance> self, content::WeakDocumentPtr document,
         bool success) {
        if (!self || !success || !document.AsRenderFrameHostIfValid() ||
            !self->widget_ || !self->widget_->GetCompositor()) return;
        auto* compositor = self->widget_->GetCompositor();
        compositor->RequestSuccessfulPresentationTimeForNextFrame(base::BindOnce(
            [](base::WeakPtr<NativePerformance> self,
               content::WeakDocumentPtr document,
               const viz::FrameTimingDetails& details) {
              if (self && document.AsRenderFrameHostIfValid())
                self->RecordFirstFrame(details.presentation_feedback.timestamp);
            }, self, document));
        compositor->ScheduleFullRedraw();
      }, weak_factory_.GetWeakPtr(), document));
}
