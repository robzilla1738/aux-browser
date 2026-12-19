// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// Independently authored native popup and global shortcut: apis-core A4.
#include "chrome/browser/extensions/api/aux_mini_popup/aux_mini_popup_api.h"

#include <algorithm>

#include "chrome/browser/extensions/api/aux_mini_popup/aux_screen_selection.h"
#include "chrome/browser/extensions/api/aux_mini_popup/aux_selection_geometry.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"

#include "chrome/grit/generated_resources.h"
#include "ui/base/l10n/l10n_util.h"
#include "chrome/browser/ui/aux_keyboard_shortcut_parser.h"

#include "base/auto_reset.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/logging.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/scoped_observation.h"
#include "base/strings/string_number_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "base/task/thread_pool.h"
#include "chrome/browser/aux/aux_drag_region.h"
#include "chrome/browser/aux/component_bootstrap.h"
#include "chrome/browser/aux/installation_auth.h"
#include "chrome/browser/aux/profile_state.h"
#include "chrome/browser/aux/profile_identity.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/extensions/api/aux_account/aux_account_api.h"
#include "chrome/browser/file_select_helper.h"
#include "chrome/browser/lifetime/termination_notification.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_attributes_entry.h"
#include "chrome/browser/profiles/profile_attributes_storage.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/profiles/profile_observer.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/global_browser_collection.h"
#include "chrome/browser/ui/select_file_policy/chrome_select_file_policy.h"
#include "chrome/browser/ui/views/frame/aux_tab_search_bubble.h"
#include "components/keep_alive_registry/keep_alive_types.h"
#include "components/keep_alive_registry/scoped_keep_alive.h"
#include "components/prefs/pref_change_registrar.h"
#include "components/prefs/pref_registry_simple.h"
#include "components/prefs/pref_service.h"
#include "components/input/native_web_keyboard_event.h"
#include "content/public/browser/file_select_listener.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_delegate.h"
#include "extensions/browser/event_router.h"
#include "extensions/browser/extension_event_histogram_value.h"
#include "net/base/url_util.h"
#include "third_party/blink/public/mojom/frame/sudden_termination_disabler_type.mojom.h"
#include "third_party/skia/include/core/SkColor.h"
#include "third_party/skia/include/core/SkRegion.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/hit_test.h"
#include "ui/base/accelerators/accelerator_manager.h"
#include "ui/base/accelerators/command.h"
#include "ui/base/accelerators/global_accelerator_listener/global_accelerator_listener.h"
#include "ui/base/window_open_disposition.h"
#include "ui/display/display.h"
#include "ui/display/screen.h"
#include "ui/gfx/animation/linear_animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/geometry/rounded_corners_f.h"
#include "ui/shell_dialogs/selected_file_info.h"
#include "ui/views/controls/webview/unhandled_keyboard_event_handler.h"
#include "ui/views/controls/webview/web_contents_set_background_color.h"
#include "ui/views/controls/webview/webview.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_delegate.h"
#include "ui/views/widget/widget_observer.h"
#include "ui/views/view_utils.h"
namespace extensions {
AuxMiniPopupFunction::AuxMiniPopupFunction() = default;
AuxMiniPopupFunction::~AuxMiniPopupFunction() {
  if (dialog_) {
    dialog_->ListenerDestroyed();
  }
}
void CaptureAuxPopupActivation();
void ClearAuxPopupActivation();
void RestoreAuxPopupActivation();
namespace {
constexpr char kEnabled[] = "aux.popup.enabled",
               kShortcut[] = "aux.popup.shortcut",
               kScreenShortcut[] = "aux.popup.screen_shortcut",
               kSlipstreamEnabled[] = "aux.slipstream.enabled",
               kSlipstreamShortcut[] = "aux.slipstream.shortcut";

using ScreenReply = base::OnceCallback<void(base::DictValue, std::string)>;

class PopupFileSelectListener final : public content::FileSelectListener {
 public:
  PopupFileSelectListener(scoped_refptr<content::FileSelectListener> listener,
                          base::OnceClosure on_finished)
      : listener_(std::move(listener)), on_finished_(std::move(on_finished)) {}

  void FileSelected(
      std::vector<blink::mojom::FileChooserFileInfoPtr> files,
      const base::FilePath& base_dir,
      blink::mojom::FileChooserParams::Mode mode) override {
    listener_->FileSelected(std::move(files), base_dir, mode);
  }

  void FileSelectionCanceled() override { listener_->FileSelectionCanceled(); }

 private:
  ~PopupFileSelectListener() override = default;

  const scoped_refptr<content::FileSelectListener> listener_;
  base::ScopedClosureRunner on_finished_;
};

void ApplyTransparentPopupBackground(content::WebContents* contents) {
  using Background = views::WebContentsSetBackgroundColor;
  // The background color is set at creation. A view with an opaque
  // background needs a new color observer before attachment.
  if (const auto* existing = Background::FromWebContents(contents);
      existing && existing->color() != SK_ColorTRANSPARENT) {
    contents->RemoveUserData(Background::UserDataKey());
  }
  Background::CreateForWebContentsWithColor(contents, SK_ColorTRANSPARENT);
  contents->SetPageBaseBackgroundColor(SK_ColorTRANSPARENT);
  if (auto* view = contents->GetRenderWidgetHostView()) {
    view->SetBackgroundColor(SK_ColorTRANSPARENT);
    view->SetBackgroundColorOverride(SK_ColorTRANSPARENT);
  }
}
constexpr gfx::Size kLauncherFieldSize(504, 58);
// Preserve room for one scrollable result beneath a manually positioned field.
constexpr int kLauncherMinimumRoom = kLauncherFieldSize.height() + 8 + 44;

gfx::Rect InitialPopupBounds(const gfx::Size& size) {
  auto* screen = display::Screen::Get();
  const auto area =
      screen->GetDisplayNearestPoint(screen->GetCursorScreenPoint())
          .work_area();
  gfx::Rect bounds(area.x() + (area.width() - size.width()) / 2,
                   area.y() + area.height() / 3, size.width(), size.height());
  bounds.AdjustToFit(area);
  return bounds;
}

bool IsPopupMostlyVisible(const gfx::Rect& bounds) {
  SkRegion visible;
  for (const auto& display : display::Screen::Get()->GetAllDisplays()) {
    const auto intersection = gfx::IntersectRects(bounds, display.work_area());
    visible.op(SkIRect::MakeLTRB(intersection.x(), intersection.y(),
                                 intersection.right(), intersection.bottom()),
               SkRegion::kUnion_Op);
  }
  int64_t visible_area = 0;
  for (SkRegion::Iterator rectangle(visible); !rectangle.done();
       rectangle.next()) {
    visible_area += static_cast<int64_t>(rectangle.rect().width()) *
                    rectangle.rect().height();
  }
  return visible_area >
         static_cast<int64_t>(bounds.width()) * bounds.height() / 2;
}

class PopupBoundsAnimation : public gfx::LinearAnimation {
 public:
  PopupBoundsAnimation(views::Widget* widget, const gfx::Rect& target)
      : gfx::LinearAnimation(base::Milliseconds(165), 60, nullptr),
        widget_(widget),
        start_(widget->GetWindowBoundsInScreen()),
        target_(target) {}

  void Retarget(const gfx::Rect& target) {
    if (target_ == target && is_animating()) return;
    start_ = widget_->GetWindowBoundsInScreen();
    target_ = target;
    // Keep the same frame clock. A result arriving mid-flight changes the
    // destination from the presented bounds, and ease-out moves on the next tick.
    SetCurrentValue(0);
    Start();
  }

 private:
  void AnimateToState(double state) override {
    if (!widget_->IsClosed()) {
      widget_->SetBounds(gfx::Tween::RectValueBetween(
          gfx::Tween::CalculateValue(gfx::Tween::EASE_OUT, state),
          start_, target_));
    }
  }

  const raw_ptr<views::Widget> widget_;
  gfx::Rect start_;
  gfx::Rect target_;
};

void SetPopupBounds(views::Widget* widget,
                    const gfx::Rect& target,
                    std::unique_ptr<PopupBoundsAnimation>& animation) {
  if (!widget->IsVisible() || gfx::Animation::PrefersReducedMotion() ||
      widget->GetWindowBoundsInScreen() == target) {
    animation.reset();
    if (widget->GetWindowBoundsInScreen() != target)
      widget->SetBounds(target);
    return;
  }
  if (!animation)
    animation = std::make_unique<PopupBoundsAnimation>(widget, target);
  animation->Retarget(target);
}

// The popup's window. It has no title bar, so the page's own header, which
// its `app-region: drag` CSS marks, moves it as a title bar would.
class PopupWidget final : public views::Widget {
 public:
  int GetNonClientComponent(const gfx::Point& point) override {
    auto* page = views::AsViewClass<views::WebView>(GetContentsView());
    if (page && page->web_contents() && GetRootView()) {
      gfx::Point in_page(point);
      views::View::ConvertPointToTarget(GetRootView(), page, &in_page);
      if (page->GetLocalBounds().Contains(in_page) &&
          aux::InDragRegion(*page->web_contents(), in_page.x(), in_page.y())) {
        return HTCAPTION;
      }
    }
    return views::Widget::GetNonClientComponent(point);
  }
};

class PopupManager : public ui::GlobalAcceleratorListener::Observer,
                     public ui::AcceleratorTarget,
                     public views::WidgetObserver,
                     public ProfileObserver,
                     public content::WebContentsDelegate {
 public:
  static PopupManager& Get() {
    static base::NoDestructor<PopupManager> manager;
    return *manager;
  }
  void Initialize(Profile* profile) {
    ObservePreferences();
    auto* prefs = g_browser_process->local_state();
    if (!profile || profile->IsOffTheRecord() || !prefs || terminating_) return;
    RefreshSlipstreamShortcut();
    if (!prefs->GetBoolean(kEnabled)) {
      return;
    }
    if (registered_) {
      if (profile_.get() != profile) RefreshScreenShortcut();
      return;
    }
    if (auto error = Configure(profile, true, prefs->GetString(kShortcut))) {
      LOG(WARNING) << "Aux mini popup global shortcut unavailable: " << *error;
      return;
    }
    // Load the popup in the background once the window has settled, so the
    // first shortcut press shows it ready instead of blank while it loads.
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
        FROM_HERE,
        base::BindOnce(
            [](base::WeakPtr<Profile> profile) {
              if (profile) Get().Prepare(profile.get());
            },
            profile->GetWeakPtr()),
        base::Seconds(3));
  }
  // The window and its page, made and loaded without showing.
  void Prepare(Profile* profile) {
    if (widget_ && !widget_->IsClosed() && profile_.get() == profile) return;
    if (HasPendingWork()) return;
    BindProfile(profile);
    EnsureWindow();
  }
  void SetEnabledPreference(PrefService* prefs, bool enabled) {
    base::AutoReset<bool> writing(&writing_preference_, true);
    prefs->SetBoolean(kEnabled, enabled);
  }
  void SetShortcutPreference(PrefService* prefs, const std::string& shortcut) {
    base::AutoReset<bool> writing(&writing_preference_, true);
    prefs->SetString(kShortcut, shortcut);
  }
  // Runs when Quit closes the last window: the shortcut's keep-alive would
  // otherwise hold the app open until its profile happens to be destroyed.
  void Shutdown() {
    terminating_ = true;
    pref_registrar_.Reset();
    UnregisterSlipstreamShortcut();
    UnregisterScreenShortcut();
    if (registered_) {
      if (auto* listener = ui::GlobalAcceleratorListener::GetInstance()) {
        listener->UnregisterAccelerator(accelerator_, this);
      }
    }
    registered_ = false;
    accelerator_ = ui::Accelerator();
    Hide();
    DestroyWindows();
    profile_observer_.Reset();
    profile_.reset();
    keep_alive_.reset();
  }
  std::optional<std::string> Configure(Profile* profile,
                                       bool enabled,
                                       std::string shortcut) {
    // Configuration may replace/destroy the old profile's renderer. Validate
    // its original pending owners before changing registration or preferences.
    if ((!enabled || profile_.get() != profile) && HasPendingWork()) {
      return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_FINISH_PENDING);
    }
    auto* listener = ui::GlobalAcceleratorListener::GetInstance();
    const auto accelerator = aux::ParseKeyboardShortcut(shortcut).value_or(
        ui::Command::StringToAccelerator(shortcut));
    if (enabled) {
      if (terminating_) {
        return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_QUITTING);
      }
      if (accelerator.key_code() == ui::VKEY_UNKNOWN) {
        return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_SHORTCUT_INVALID);
      }
      if (!listener || listener->IsShortcutHandlingSuspended()) {
        return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_SHORTCUT_UNAVAILABLE);
      }
      if (slipstream_accelerator_ == accelerator)
        return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_SHORTCUT_TAKEN);
      if (!registered_ || accelerator_ != accelerator) {
        // Mini has priority if its new chord was assigned to screen capture.
        // Both registrations use this observer, so transfer it in place.
        if (screen_accelerator_ == accelerator) {
          screen_accelerator_.reset();
        } else if (!listener->RegisterAccelerator(accelerator, this)) {
          return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_SHORTCUT_TAKEN);
        }
        if (registered_) {
          listener->UnregisterAccelerator(accelerator_, this);
        }
      }
      registered_ = true;
      accelerator_ = accelerator;
      RefreshScreenShortcut();
      LOG(INFO) << "Aux mini popup global shortcut registered";
      if (!keep_alive_) {
        keep_alive_ = std::make_unique<ScopedKeepAlive>(
            KeepAliveOrigin::AUX_MINI_POPUP, KeepAliveRestartOption::ENABLED);
      }
      BindProfile(profile);
    } else {
      if (registered_ && listener) {
        listener->UnregisterAccelerator(accelerator_, this);
      }
      UnregisterScreenShortcut();
      registered_ = false;
      accelerator_ = ui::Accelerator();
      Hide();
      DestroyWindows();
      size_ = kLauncherFieldSize;
      launcher_ = true;
      keep_alive_.reset();
    }
    return std::nullopt;
  }
  void UnregisterScreenShortcut() {
    if (!screen_accelerator_) {
      return;
    }
    if (auto* listener = ui::GlobalAcceleratorListener::GetInstance()) {
      listener->UnregisterAccelerator(*screen_accelerator_, this);
    }
    screen_accelerator_.reset();
  }

  void RefreshScreenShortcut() {
    if (!registered_) return;
    if (auto error = RegisterScreenShortcut(
            g_browser_process->local_state()->GetString(kScreenShortcut))) {
      UnregisterScreenShortcut();
      LOG(WARNING) << "Aux screen shortcut unavailable: " << *error;
    }
  }

  std::string EffectiveScreenShortcut(PrefService* prefs) const {
    if (registered_ && !screen_accelerator_) return {};
    return prefs->GetString(kScreenShortcut);
  }

  std::optional<std::string> RegisterScreenShortcut(
      const std::string& shortcut) {
    if (shortcut.empty()) {
      UnregisterScreenShortcut();
      return std::nullopt;
    }
    const auto key = aux::ParseKeyboardShortcut(shortcut);
    if (!key) {
      return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_SHORTCUT_INVALID);
    }
    if (key == accelerator_ || key == slipstream_accelerator_ ||
        aux::IsAuxScreenShortcutReserved(*key)) {
      return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_SHORTCUT_TAKEN);
    }
    if (key == screen_accelerator_) return std::nullopt;
    if (!registered_) {
      return std::nullopt;
    }
    auto* listener = ui::GlobalAcceleratorListener::GetInstance();
    if (!listener || terminating_) {
      return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_SHORTCUT_UNAVAILABLE);
    }
    const bool suspended = listener->IsShortcutHandlingSuspended();
    if (suspended) {
      listener->SetShortcutHandlingSuspended(false);
    }
    const bool installed = listener->RegisterAccelerator(*key, this);
    if (installed) {
      UnregisterScreenShortcut();
      screen_accelerator_ = key;
    }
    if (suspended) {
      listener->SetShortcutHandlingSuspended(true);
    }
    if (!installed) {
      return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_SHORTCUT_TAKEN);
    }
    return std::nullopt;
  }

  // Slipstream is a separate global command. It shares the private Mini page
  // for profile and conversation state but never needs to show the launcher.
  void UnregisterSlipstreamShortcut() {
    pending_slipstream_ = false;
    if (slipstream_accelerator_) {
      if (auto* listener = ui::GlobalAcceleratorListener::GetInstance())
        listener->UnregisterAccelerator(*slipstream_accelerator_, this);
      slipstream_accelerator_.reset();
    }
    slipstream_keep_alive_.reset();
  }

  std::optional<std::string> ConfigureSlipstream(bool enabled,
                                                 const std::string& chord) {
    if (!enabled || chord.empty()) {
      UnregisterSlipstreamShortcut();
      return std::nullopt;
    }
    auto key = aux::ParseKeyboardShortcut(chord);
    if (!key || (!key->IsCtrlDown() && !key->IsAltDown() && !key->IsCmdDown()))
      return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_SHORTCUT_INVALID);
    auto* prefs = g_browser_process->local_state();
    if ((registered_ && key == accelerator_) || key == screen_accelerator_ ||
        key == aux::ParseKeyboardShortcut(prefs->GetString(kShortcut)) ||
        key == aux::ParseKeyboardShortcut(prefs->GetString(kScreenShortcut)) ||
        aux::IsAuxScreenShortcutReserved(*key))
      return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_SHORTCUT_TAKEN);
    if (key == slipstream_accelerator_) return std::nullopt;
    auto* listener = ui::GlobalAcceleratorListener::GetInstance();
    if (!listener || terminating_)
      return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_SHORTCUT_UNAVAILABLE);
    const bool suspended = listener->IsShortcutHandlingSuspended();
    if (suspended) listener->SetShortcutHandlingSuspended(false);
    const bool installed = listener->RegisterAccelerator(*key, this);
    if (installed) {
      if (slipstream_accelerator_)
        listener->UnregisterAccelerator(*slipstream_accelerator_, this);
      slipstream_accelerator_ = key;
      if (!slipstream_keep_alive_) {
        slipstream_keep_alive_ = std::make_unique<ScopedKeepAlive>(
            KeepAliveOrigin::AUX_MINI_POPUP, KeepAliveRestartOption::ENABLED);
      }
    }
    if (suspended) listener->SetShortcutHandlingSuspended(true);
    if (!installed)
      return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_SHORTCUT_TAKEN);
    return std::nullopt;
  }

  void RefreshSlipstreamShortcut() {
    auto* prefs = g_browser_process->local_state();
    if (!prefs || terminating_) return;
    if (auto error = ConfigureSlipstream(prefs->GetBoolean(kSlipstreamEnabled),
                                         prefs->GetString(kSlipstreamShortcut))) {
      UnregisterSlipstreamShortcut();
      LOG(WARNING) << "Slipstream shortcut unavailable: " << *error;
    }
  }

  void NotifySlipstreamChanged() {
    for (auto* profile : g_browser_process->profile_manager()->GetLoadedProfiles()) {
      if (!profile->IsRegularProfile()) continue;
      if (auto* router = EventRouter::Get(profile)) {
        router->DispatchEventToExtension(
            aux::kAgentExtensionId,
            std::make_unique<Event>(
                events::AUXMINIPOPUP_ONSLIPSTREAMCHANGED,
                "auxMiniPopup.onSlipstreamChanged",
                base::MakeRefCounted<EventArgs>(base::ListValue()), profile));
      }
    }
  }

  // The event wakes a loaded page. A cold page consumes the same pending
  // request during startup. No other extension view can claim it.
  void RequestSlipstream(Profile* profile) {
    if (terminating_ || !slipstream_accelerator_ ||
        (profile_.get() != profile && HasPendingWork())) return;
    BindProfile(profile);
    EnsureWindow();
    BindCommandContext();
    pending_slipstream_ = true;
    if (auto* router = EventRouter::Get(profile)) {
      router->DispatchEventToExtension(
          aux::kAgentExtensionId,
          std::make_unique<Event>(
              events::AUXMINIPOPUP_ONSLIPSTREAMREQUESTED,
              "auxMiniPopup.onSlipstreamRequested",
              base::MakeRefCounted<EventArgs>(base::ListValue()), profile));
    }
  }

  bool TakeSlipstreamRequest(content::WebContents* source) {
    if (!pending_slipstream_ || !OwnsMainContents(source)) return false;
    pending_slipstream_ = false;
    return g_browser_process->local_state()->GetBoolean(kSlipstreamEnabled);
  }

  void BindProfile(Profile* profile) {
    if (profile_.get() == profile) {
      return;
    }
    Hide();
    profile_observer_.Reset();
    DestroyWindows();
    size_ = kLauncherFieldSize;
    launcher_ = true;
    profile_ = profile->GetWeakPtr();
    profile_observer_.Observe(profile);
  }
  std::optional<std::string> ShowFor(Profile* profile) {
    if (!profile) {
      return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_PROFILE_UNAVAILABLE);
    }
    if (profile_.get() != profile && HasPendingWork()) {
      return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_FINISH_PENDING);
    }
    BindProfile(profile);
    ++generation_;
    // The popup resolves its own account. A discarded Vault status
    // request must not delay a local tool that no longer has a built-in vault.
    Show();
    return std::nullopt;
  }

  void EnsureWindow() {
    const GURL url("chrome-extension://" + std::string(aux::kAgentExtensionId) +
                   "/minipopup.html#/");
    if (!widget_ || widget_->IsClosed()) {
      DestroyWindows();
      delegate_ = std::make_unique<views::WidgetDelegate>();
      auto webview = std::make_unique<views::WebView>(profile_.get());
      webview_ = webview.get();
      ApplyTransparentPopupBackground(webview_->GetWebContents(url));
      webview_->GetWebContents()->SetSupportsDraggableRegions(true);
      delegate_->SetContentsView(std::move(webview));
      widget_ = std::make_unique<PopupWidget>();
      views::Widget::InitParams params(
          views::Widget::InitParams::CLIENT_OWNS_WIDGET,
          views::Widget::InitParams::TYPE_POPUP);
      params.delegate = delegate_.get();
      params.name = "DesktopMediaPickerVisualEffect";
      // A new chat's window is its composer's card: the compact field's
      // corner (apps/agent-extension/src/tokens/tokens.css,
      // --aux-field-corner-compact).
      params.rounded_corners = gfx::RoundedCornersF(aux_theme::FieldCorner(/*compact=*/true));
      params.opacity = views::Widget::InitParams::WindowOpacity::kTranslucent;
      widget_->Init(std::move(params));
      widget_->AddObserver(this);
      widget_->GetFocusManager()->RegisterAccelerator(
          ui::Accelerator(ui::VKEY_ESCAPE, ui::EF_NONE),
          ui::AcceleratorManager::kNormalPriority, this);
      widget_->SetBoundsConstrained(InitialPopupBounds(size_));
    }
    if (loaded_entry_url_ != url ||
        webview_->GetWebContents()->GetBrowserContext() != profile_.get()) {
      webview_->LoadInitialURL(url);
      loaded_entry_url_ = url;
    }
    webview_->GetWebContents()->SetDelegate(this);
  }

  void Show() {
    EnsureWindow();
    if (!IsPopupMostlyVisible(widget_->GetWindowBoundsInScreen())) {
      widget_->SetBoundsConstrained(InitialPopupBounds(size_));
    }
    FitMainWindow(/*place_anchor=*/true);
    BindCommandContext();
    delegate_->SetCanActivate(true);
    CaptureAuxPopupActivation();
    widget_->Show();
    webview_->RequestFocus();
  }
  void BindCommandContext() {
    BrowserWindowInterface* origin = nullptr;
    GlobalBrowserCollection::GetInstance()->ForEach([&](BrowserWindowInterface* browser) {
      if (browser->GetType() != BrowserWindowInterface::TYPE_NORMAL ||
          browser->GetProfile() != profile_.get()) return true;
      origin = browser;
      return false;
    }, BrowserCollection::Order::kActivation);
    BindAuxMiniCommandContext(webview_->GetWebContents(), origin);
  }
  void BeginSelection(Profile* profile, bool mini, ScreenReply reply) {
    if (HasScreenSelection()) {
      FinishSelection();
    }
    if (mini) {
      if (profile_.get() != profile && HasPendingWork()) {
        if (reply) {
          std::move(reply).Run(
              {}, l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_FINISH_PENDING));
        }
        return;
      }
      BindProfile(profile);
      EnsureWindow();
      CaptureAuxPopupActivation();
      reopen_after_cancel_ = widget_->IsVisible();
      if (options_) {
        CloseOptions();
      }
      bounds_animation_.reset();
      widget_->Hide();
    }
    compact_selection_ = mini && !reply;
    screen_reply_ = std::move(reply);
    screen_popup_ = mini;
    auto* browser =
        GlobalBrowserCollection::GetInstance()->GetLastActiveBrowser();
    const std::string space =
        browser && browser->GetProfile() == profile
            ? aux::AuxOrganizationWindowController::ThemeSpaceIdFor(browser)
            : std::string();
    StartScreenSelection(
        profile, space,
        aux_theme::GetPageAccent(profile, space,
                                 aux_theme::SpaceDark(profile, space)),
        mini ? widget_->GetNativeWindow() : gfx::NativeWindow(),
        base::BindRepeating(&PopupManager::SelectionResult,
                            weak_factory_.GetWeakPtr()));
  }

  void FinishPopupSelection() {
    if (screen_popup_) {
      FinishSelection();
    }
    selection_.clear();
    selection_error_.clear();
  }

  void FinishSelection() {
    StopScreenSelection();
    screen_popup_ = false;
    pending_delivery_ = false;
    selection_anchor_.reset();
    selection_.clear();
    selection_error_.clear();
    if (screen_reply_) {
      std::move(screen_reply_).Run({}, {});
    }
  }

  void SelectionResult(base::DictValue value,
                       gfx::Rect anchor,
                       std::string error) {
    // Position Mini immediately, then update the attachment in place once
    // the crop and local recognition are ready. A direct request waits for
    // the image and keeps that composer's existing layout.
    const auto* regions = value.FindList("regions");
    const bool pending = regions && regions->empty();
    if (pending && screen_reply_) {
      return;
    }
    auto reply = std::move(screen_reply_);
    const bool popup = screen_popup_;
    const bool cancelled = value.empty() && error.empty();
    const bool update = popup && !pending && pending_delivery_ && widget_ &&
                        widget_->IsVisible();
    pending_delivery_ = pending;
    if (!popup || value.empty()) {
      FinishSelection();
    } else {
      if (!update) {
        selection_anchor_ = anchor;
        if (compact_selection_) {
          size_ = gfx::Size(360, 54);
          launcher_ = false;
        }
      }
      reopen_after_cancel_ = false;
    }
    if (popup && (!cancelled || reopen_after_cancel_)) {
      if (!reply) {
        selection_ = std::move(value);
        selection_error_ = std::move(error);
      }
      if (!update) {
        Show();
        if (!widget_->IsActive()) {
          widget_->Activate();
        }
      }
      if (!reply && !cancelled && profile_) {
        if (auto* router = EventRouter::Get(profile_.get())) {
          router->DispatchEventToExtension(
              aux::kAgentExtensionId,
              std::make_unique<Event>(
                  events::AUXMINIPOPUP_ONSCREENSELECTIONCHANGED,
                  "auxMiniPopup.onScreenSelectionChanged",
                  base::MakeRefCounted<EventArgs>(base::ListValue()),
                  profile_.get()));
        }
      }
    } else if (popup) {
      RequestHide();
    }
    if (reply) {
      std::move(reply).Run(std::move(value), std::move(error));
    }
  }

  void TakeSelection(ScreenReply reply) {
    std::move(reply).Run(std::exchange(selection_, {}),
                         std::exchange(selection_error_, {}));
  }

  void RequestHide(bool restore_focus = true) {
    if (!restore_focus && screen_popup_) {
      return;
    }
    if (file_picker_pending_) {
      return;
    }
    if (restore_focus) RestoreAuxPopupActivation();
    Hide();
  }
  void Hide() {
    FinishPopupSelection();
    if (webview_) ClearAuxMiniCommandContext(webview_->web_contents());
    ClearAuxPopupActivation();
    ++generation_;
    bounds_animation_.reset();
    options_bounds_animation_.reset();
    if (options_) {
      options_->Hide();
    }
    if (widget_) {
      widget_->Hide();
    }
  }
  void DestroyWindows() {
    pending_slipstream_ = false;
    FinishSelection();
    weak_factory_.InvalidateWeakPtrs();
    options_focus_state_ = OptionsFocusState::kIdle;
    ClearAuxPopupActivation();
    picker_pending_ = false;
    file_picker_pending_ = false;
    dragging_ = false;
    loaded_entry_url_ = GURL();
    bounds_animation_.reset();
    options_bounds_animation_.reset();
    options_webview_ = nullptr;
    if (options_) {
      options_->RemoveObserver(this);
      options_.reset();
    }
    options_delegate_.reset();
    if (widget_) {
      widget_->RemoveObserver(this);
      if (widget_->GetFocusManager()) {
        widget_->GetFocusManager()->UnregisterAccelerators(this);
      }
      widget_.reset();
    }
    webview_ = nullptr;
    delegate_.reset();
  }
  void Resize(gfx::Size size, bool launcher = false) {
    size_ = size;
    launcher_ = launcher;
    if (!widget_ || widget_->IsClosed() || dragging_) return;
    FitMainWindow(/*place_anchor=*/false);
  }

  void FitMainWindow(bool place_anchor) {
    if (selection_anchor_) {
      const auto area = display::Screen::Get()
          ->GetDisplayNearestPoint(selection_anchor_->CenterPoint())
          .work_area();
      auto bounds = screen_selection::AnchoredPopup(*selection_anchor_, size_, area);
      if (place_anchor) {
        bounds_animation_.reset();
        widget_->SetBounds(bounds);
      } else {
        SetPopupBounds(widget_.get(), bounds, bounds_animation_);
      }
      return;
    }
    const gfx::Rect current = widget_->GetWindowBoundsInScreen();
    const gfx::Point anchor(current.CenterPoint().x(), current.y());
    const gfx::Rect area =
        display::Screen::Get()->GetDisplayNearestPoint(anchor).work_area();
    if (area.IsEmpty()) return;
    const int width = std::min(size_.width(), area.width());
    const int x = std::clamp(anchor.x() - width / 2, area.x(),
                             area.right() - width);
    int height = std::min(size_.height(), area.height());
    // An invocation or a completed drag may place the field. While typing,
    // always keep that top edge and give the list only the space beneath it.
    int room = height;
    if (launcher_) {
      room = place_anchor ? kLauncherMinimumRoom : kLauncherFieldSize.height();
    }
    const int y = std::clamp(anchor.y(), area.y(),
                             area.bottom() - std::min(room, area.height()));
    height = std::min(height, area.bottom() - y);
    SetPopupBounds(widget_.get(), gfx::Rect(x, y, width, height), bounds_animation_);
  }

  void OnWidgetUserDragStarted(views::Widget* widget) override {
    if (widget != widget_.get()) return;
    bounds_animation_.reset();
    selection_anchor_.reset();
    dragging_ = true;
  }
  void OnWidgetUserDragEnded(views::Widget* widget) override {
    if (widget != widget_.get()) return;
    dragging_ = false;
    FitMainWindow(/*place_anchor=*/true);
  }
  bool OwnsMainContents(content::WebContents* source) const {
    return source && widget_ && !widget_->IsClosed() && webview_ &&
           source == webview_->web_contents();
  }
  bool IsMainContents(content::WebContents* source) const {
    return OwnsMainContents(source) && widget_->IsVisible();
  }
  bool IsOptionContents(content::WebContents* source) const {
    return options_ && !options_->IsClosed() && options_webview_ &&
           source == options_webview_->web_contents();
  }
  void RunFileChooser(
      content::RenderFrameHost* frame,
      scoped_refptr<content::FileSelectListener> listener,
      const blink::mojom::FileChooserParams& params) override {
    using Mode = blink::mojom::FileChooserParams::Mode;
    auto* source = frame ? content::WebContents::FromRenderFrameHost(frame)
                         : nullptr;
    if (!source || frame != source->GetPrimaryMainFrame() ||
        (params.mode != Mode::kOpen && params.mode != Mode::kOpenMultiple) ||
        picker_pending_ || file_picker_pending_) {
      listener->FileSelectionCanceled();
      return;
    }
    const GURL& url = frame->GetLastCommittedURL();
    const bool from_main =
        IsMainContents(source) && url.EqualsIgnoringRef(loaded_entry_url_);
    const bool from_options = IsOptionContents(source) &&
                              url.SchemeIs("chrome-extension") &&
                              url.host() == aux::kAgentExtensionId &&
                              url.path() == "/minipopup-options.html";
    if (!from_main && !from_options) {
      listener->FileSelectionCanceled();
      return;
    }

    // The options widget can close while the main document's chooser is open.
    // Keep its lifetime separate from the options widget's directory picker.
    file_picker_pending_ = true;
    FileSelectHelper::RunFileChooser(
        frame,
        base::MakeRefCounted<PopupFileSelectListener>(
            std::move(listener),
            base::BindOnce(&PopupManager::FinishFilePicker,
                           weak_factory_.GetWeakPtr())),
        params, base::BindRepeating(
                    [](base::WeakPtr<PopupManager> popup)
                        -> content::WebContents* {
                      auto* owner = popup && popup->webview_
                                        ? popup->webview_->web_contents()
                                        : nullptr;
                      return popup && popup->IsMainContents(owner) ? owner
                                                                   : nullptr;
                    },
                    weak_factory_.GetWeakPtr()));
  }
  content::WebContents* AddNewContents(
      content::WebContents* source,
      std::unique_ptr<content::WebContents> new_contents,
      const GURL& target_url,
      WindowOpenDisposition disposition,
      const blink::mojom::WindowFeatures&,
      bool,
      bool* was_blocked) override {
    int left, top, width, height;
    std::string value;
    const auto read = [&](const char* key, int& result) {
      return net::GetValueForKeyInQuery(target_url, key, &value) &&
             base::StringToInt(value, &result);
    };
    if (!IsMainContents(source) ||
        disposition != WindowOpenDisposition::kNewPopup ||
        !target_url.SchemeIs("chrome-extension") ||
        target_url.host() != aux::kAgentExtensionId || !read("left", left) ||
        !read("top", top) || !read("width", width) || !read("height", height) ||
        width <= 0 || height <= 0) {
      if (was_blocked) {
        *was_blocked = true;
      }
      return nullptr;
    }
    ++options_generation_;
    options_bounds_animation_.reset();
    options_webview_ = nullptr;
    if (options_) {
      options_->RemoveObserver(this);
      options_.reset();
    }
    options_focus_state_ = OptionsFocusState::kIdle;
    options_delegate_ = std::make_unique<views::WidgetDelegate>();
    auto contents = std::make_unique<views::WebView>(profile_.get());
    options_webview_ = contents.get();
    ApplyTransparentPopupBackground(new_contents.get());
    options_webview_->SetOwnedWebContents(std::move(new_contents));
    auto* child = options_webview_->GetWebContents();
    child->SetDelegate(this);
    options_delegate_->SetContentsView(std::move(contents));
    options_ = std::make_unique<views::Widget>();
    views::Widget::InitParams params(
        views::Widget::InitParams::CLIENT_OWNS_WIDGET,
        views::Widget::InitParams::TYPE_POPUP);
    params.delegate = options_delegate_.get();
    // The popup's own material, so the menu's thin glass pane blurs what is
    // behind it as the popup does; a translucent pane with nothing blurred
    // behind it would leave underlying text visible.
    params.name = "DesktopMediaPickerVisualEffect";
    // A child of the popup, so the popup never covers its own menu.
    params.parent = widget_ ? widget_->GetNativeView() : gfx::NativeView();
    params.rounded_corners = gfx::RoundedCornersF(12);
    params.opacity = views::Widget::InitParams::WindowOpacity::kTranslucent;
    // No window-server shadow: on a translucent popup it draws its own thin
    // edge around the menu.
    params.shadow_type = views::Widget::InitParams::ShadowType::kNone;
    // A menu's level, so the pointer is tracked whether or not Aux is the
    // active app: the popup shows over other apps, and a normal-level window's
    // tracking area (bridged_content_view.mm) follows the mouse only in the
    // active app, so its rows never hovered.
    params.z_order = ui::ZOrderLevel::kFloatingWindow;
    options_->Init(std::move(params));
    options_->AddObserver(this);
    // `left` and `top` are the anchor's place inside the popup (its page can't
    // see its own screen position): the menu lines up with the anchor and opens
    // above the popup, or below it when there's no room, so the popup never
    // covers its own menu.
    constexpr int kGap = 6;
    const gfx::Rect popup = widget_ ? widget_->GetWindowBoundsInScreen() : gfx::Rect();
    const gfx::Rect work = display::Screen::Get()->GetDisplayNearestPoint(popup.CenterPoint()).work_area();
    gfx::Rect bounds(popup.x() + left, popup.y() - kGap - height, width, height);
    if (bounds.y() < work.y()) bounds.set_y(popup.bottom() + kGap);
    bounds.AdjustToFit(work);
    // Already fitted to the screen; "constrained" would fit a child window
    // inside its parent's own size instead.
    options_->SetBounds(bounds);
    if (net::GetValueForKeyInQuery(target_url, "focus", &value) &&
        value == "false") {
      options_->ShowInactive();
    } else {
      options_->Show();
      options_webview_->RequestFocus();
    }
    return child;
  }
  // Keys the page leaves unhandled go on to the app's menus and the window's
  // shortcuts, as in any browser window: Edit's Paste, Copy, Cut, Select All
  // and Undo (Cmd+V, C, X, A, Z) are menu key equivalents on the Mac, and
  // without this they reached nothing.
  bool HandleKeyboardEvent(content::WebContents* source,
                           const input::NativeWebKeyboardEvent& event) override {
    views::Widget* window = IsOptionContents(source) ? options_.get() : widget_.get();
    return keyboard_.HandleKeyboardEvent(event, window ? window->GetFocusManager() : nullptr);
  }
  void DraggableRegionsChanged(
      const std::vector<blink::mojom::DraggableRegionPtr>& regions,
      content::WebContents* contents) override {
    if (contents) aux::SetDragRegion(*contents, regions);
  }
  void CloseContents(content::WebContents* source) override {
    if (IsOptionContents(source)) {
      if (!file_picker_pending_) {
        CloseOptionsAndRestoreFocus();
      }
    } else if (IsMainContents(source)) {
      RequestHide();
    }
  }
  std::optional<std::string> ResizeOptions(content::WebContents* source,
                                           gfx::Size size) {
    if (!IsOptionContents(source)) {
      return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_OPTIONS_UNAVAILABLE);
    }
    auto bounds = options_->GetWindowBoundsInScreen();
    // It grows away from the popup: up when it opened above it, down below.
    const bool below = widget_ && bounds.y() >= widget_->GetWindowBoundsInScreen().bottom();
    if (!below) bounds.set_y(bounds.bottom() - size.height());
    bounds.set_size(size);
    bounds.AdjustToFit(
        display::Screen::Get()
            ->GetDisplayNearestWindow(options_->GetNativeWindow())
            .work_area());
    SetPopupBounds(options_.get(), bounds, options_bounds_animation_);
    return std::nullopt;
  }
  void SetState(std::string state) {
    if (state == "compact") {
      Resize(gfx::Size(440, 92));
    } else if (state == "compact-with-attachments") {
      Resize(gfx::Size(440, 148));
    } else {
      Resize(gfx::Size(440, 534));
    }
  }
  void OnKeyPressed(const ui::Accelerator& accelerator) override {
    const bool slipstream = slipstream_accelerator_ == accelerator;
    const bool screen = screen_accelerator_ == accelerator;
    if (HasScreenSelection()) {
      bool popup = screen_popup_;
      FinishSelection();
      if (popup) RequestHide();
      return;
    }
    LOG(INFO) << "Aux mini popup global shortcut dispatched";
    if (!screen && !slipstream && widget_ && widget_->IsActive()) {
      RequestHide();
      return;
    }
    Profile* selected = profile_.get();
    if (auto* active =
            GlobalBrowserCollection::GetInstance()->GetLastActiveBrowser()) {
      selected = active->GetProfile();
    }
    // The profile it last opened for may be gone (a deleted Space group, a
    // closed window's profile) with no window active: any loaded profile a
    // person can use still opens it.
    if (!selected) {
      selected = ProfileManager::GetLastUsedProfileIfLoaded();
      if (selected && (!selected->IsRegularProfile() || selected->IsOffTheRecord()))
        selected = nullptr;
    }
    if (!selected && g_browser_process->profile_manager()) {
      for (auto* loaded : g_browser_process->profile_manager()->GetLoadedProfiles()) {
        if (loaded->IsRegularProfile() && !loaded->IsOffTheRecord()) {
          selected = loaded;
          break;
        }
      }
    }
    if (selected) {
      if (slipstream) {
        RequestSlipstream(selected);
        return;
      }
      if (screen) {
        BeginSelection(selected, true, {});
        return;
      }
      if (auto error = ShowFor(selected)) {
        LOG(WARNING) << "Aux mini popup could not open: " << *error;
      }
    }
  }
  void ExecuteCommand(const std::string&, const std::string&) override {
    OnKeyPressed(accelerator_);
  }
  bool AcceleratorPressed(const ui::Accelerator&) override {
    RequestHide();
    return true;
  }
  bool CanHandleAccelerators() const override {
    return widget_ && widget_->IsVisible();
  }
  void OnWidgetActivationChanged(views::Widget* widget, bool active) override {
    if (active) {
      if (widget == widget_.get() &&
          options_focus_state_ == OptionsFocusState::kWaitingForMainActivation) {
        PostFinishOptionsFocusTransfer();
      }
      return;
    }
    if (widget == options_.get()) {
      if (options_focus_state_ != OptionsFocusState::kIdle) {
        return;
      }
    } else if (widget != widget_.get()) {
      return;
    }
    PostWindowTask(&PopupManager::FinishDeactivation);
  }
  void OnWidgetVisibilityChanged(views::Widget* widget, bool visible) override {
    if (widget != options_.get() || visible ||
        options_focus_state_ != OptionsFocusState::kWaitingForOptionsHidden) {
      return;
    }
    options_focus_state_ = OptionsFocusState::kIdle;
    PostCloseOptions();
  }
  void OnProfileWillBeDestroyed(Profile*) override {
    // Only this profile's windows and binding go. The shortcut is the
    // browser's, not the profile's: unregistered here, it stayed dead with
    // the setting still on until some new window happened to be made
    // (NCR-12). Quit ends the registration and its keep-alive in Shutdown().
    Hide();
    DestroyWindows();
    profile_observer_.Reset();
    profile_.reset();
  }
  std::optional<std::string> BeginDirectoryPicker(
      content::WebContents* source) {
    if (!OwnsPopupContents(source)) {
      if (source && source->GetVisibility() == content::Visibility::VISIBLE &&
          source->GetTopLevelNativeWindow()) {
        return std::nullopt;
      }
      return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_UNAVAILABLE);
    }
    if (!widget_ || widget_->IsClosed() || !widget_->IsVisible()) {
      return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_UNAVAILABLE);
    }
    if (picker_pending_ || file_picker_pending_) {
      return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_PICKER_PENDING);
    }
    picker_pending_ = true;
    return std::nullopt;
  }
  void FinishDirectoryPicker(content::WebContents* source) {
    if (OwnsPopupContents(source)) {
      picker_pending_ = false;
    }
  }

 private:
  void FinishFilePicker() { file_picker_pending_ = false; }

  bool HasPendingWork() const {
    if (picker_pending_ || file_picker_pending_ || HasScreenSelection()) {
      return true;
    }
    bool pending = false;
    for (const auto* view : {webview_.get(), options_webview_.get()}) {
      if (!view || !view->web_contents()) {
        continue;
      }
      view->web_contents()->ForEachRenderFrameHost(
          [&](content::RenderFrameHost* frame) {
            if (frame->IsRenderFrameLive() &&
                frame->GetSuddenTerminationDisablerState(
                    blink::mojom::SuddenTerminationDisablerType::
                        kBeforeUnloadHandler)) {
              pending = true;
            }
          });
    }
    return pending;
  }
  enum class OptionsFocusState {
    kIdle,
    kWaitingForMainActivation,
    kWaitingForOptionsHidden,
  };
  // The manager outlives individual popup/options windows. A queued callback
  // must not close or focus a successor created before it runs.
  void PostWindowTask(void (PopupManager::*callback)()) {
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE,
        base::BindOnce(
            [](base::WeakPtr<PopupManager> manager, uint64_t generation,
               uint64_t options_generation, void (PopupManager::*callback)()) {
              if (manager && manager->generation_ == generation &&
                  manager->options_generation_ == options_generation) {
                (manager.get()->*callback)();
              }
            },
            weak_factory_.GetWeakPtr(), generation_, options_generation_,
            callback));
  }
  void FinishDeactivation() {
    if (screen_popup_ || picker_pending_ || file_picker_pending_ ||
        (widget_ && widget_->IsActive()) ||
        (options_ && options_->IsActive())) {
      return;
    }
    if (delegate_) {
      delegate_->SetCanActivate(false);
    }
    ClearAuxPopupActivation();
    CloseOptions();
  }
  void CloseOptions() {
    if (!options_) {
      return;
    }
    ++options_generation_;
    options_bounds_animation_.reset();
    picker_pending_ = false;
    options_focus_state_ = OptionsFocusState::kIdle;
    if (options_webview_ && options_webview_->web_contents()) {
      options_webview_->web_contents()->WasHidden();
    }
    options_webview_ = nullptr;
    options_->RemoveObserver(this);
    options_.reset();
    options_delegate_.reset();
  }
  void PostCloseOptions() {
    PostWindowTask(&PopupManager::CloseOptions);
  }
  void ActivateMain() {
    if (!widget_ || widget_->IsClosed() || !widget_->IsVisible() || !webview_) {
      return;
    }
    delegate_->SetCanActivate(true);
    CaptureAuxPopupActivation();
    widget_->Activate();
    webview_->RequestFocus();
  }
  void ActivateMainWithoutOptions() {
    if (!options_) {
      ActivateMain();
    }
  }
  void CloseOptionsAndRestoreFocus() {
    if (!widget_ || widget_->IsClosed() || !widget_->IsVisible()) {
      CloseOptions();
      return;
    }
    if (options_ && !options_->IsClosed() && options_->IsVisible()) {
      options_focus_state_ = OptionsFocusState::kWaitingForMainActivation;
      ActivateMain();
      if (widget_->IsActive()) {
        PostFinishOptionsFocusTransfer();
      }
      return;
    }
    CloseOptions();
    PostWindowTask(&PopupManager::ActivateMainWithoutOptions);
  }
  void PostFinishOptionsFocusTransfer() {
    PostWindowTask(&PopupManager::FinishOptionsFocusTransfer);
  }
  void FinishOptionsFocusTransfer() {
    if (options_focus_state_ != OptionsFocusState::kWaitingForMainActivation) {
      return;
    }
    if (!widget_ || widget_->IsClosed() || !widget_->IsVisible() || !webview_ ||
        !options_) {
      options_focus_state_ = OptionsFocusState::kIdle;
      CloseOptions();
      return;
    }
    if (!widget_->IsActive()) {
      return;
    }
    webview_->RequestFocus();
    options_focus_state_ = OptionsFocusState::kWaitingForOptionsHidden;
    if (!options_->IsClosed() && options_->IsVisible()) {
      options_->Hide();
      return;
    }
    options_focus_state_ = OptionsFocusState::kIdle;
    PostCloseOptions();
  }
  bool OwnsPopupContents(content::WebContents* source) const {
    return source &&
           ((webview_ && source == webview_->web_contents()) ||
            (options_webview_ && source == options_webview_->web_contents()));
  }
  friend class base::NoDestructor<PopupManager>;
  void ObservePreferences() {
    if (pref_registrar_.prefs() || !g_browser_process->local_state()) {
      return;
    }
    pref_registrar_.Init(g_browser_process->local_state());
    pref_registrar_.Add(
        kEnabled, base::BindRepeating(&PopupManager::EnabledPreferenceChanged,
                                      base::Unretained(this)));
    pref_registrar_.Add(
        kShortcut, base::BindRepeating(&PopupManager::ShortcutPreferenceChanged,
                                       base::Unretained(this)));
  }
  void EnabledPreferenceChanged() {
    if (writing_preference_) {
      return;
    }
    auto* prefs = pref_registrar_.prefs();
    if (prefs->GetBoolean(kEnabled)) {
      Initialize(ProfileManager::GetLastUsedProfileIfLoaded());
      return;
    }
    if (auto error = Configure(profile_.get(), false, std::string())) {
      LOG(WARNING) << "Aux mini popup global shortcut unavailable: " << *error;
    }
  }
  void ShortcutPreferenceChanged() {
    if (writing_preference_) {
      return;
    }
    if (registered_) {
      if (auto* listener = ui::GlobalAcceleratorListener::GetInstance()) {
        listener->UnregisterAccelerator(accelerator_, this);
      }
    }
    registered_ = false;
    accelerator_ = ui::Accelerator();
    keep_alive_.reset();
    auto* prefs = pref_registrar_.prefs();
    if (prefs->GetBoolean(kEnabled)) {
      Profile* profile = profile_.get();
      if (!profile) {
        profile = ProfileManager::GetLastUsedProfileIfLoaded();
      }
      if (profile && !profile->IsOffTheRecord()) {
        if (auto error = Configure(profile, true, prefs->GetString(kShortcut))) {
          LOG(WARNING) << "Aux mini popup global shortcut unavailable: " << *error;
        }
      }
    }
  }
  PopupManager()
      : app_terminating_(browser_shutdown::AddAppTerminatingCallback(
            base::BindOnce(&PopupManager::Shutdown, base::Unretained(this)))) {
    ObservePreferences();
  }
  ~PopupManager() override = default;
  base::WeakPtr<Profile> profile_;
  base::ScopedObservation<Profile, ProfileObserver> profile_observer_{this};
  base::CallbackListSubscription app_terminating_;
  bool terminating_ = false;
  std::unique_ptr<ScopedKeepAlive> keep_alive_;
  PrefChangeRegistrar pref_registrar_;
  bool writing_preference_ = false;
  ui::Accelerator accelerator_;
  bool registered_ = false;
  std::optional<ui::Accelerator> slipstream_accelerator_;
  std::unique_ptr<ScopedKeepAlive> slipstream_keep_alive_;
  bool pending_slipstream_ = false;
  std::optional<ui::Accelerator> screen_accelerator_;
  bool screen_popup_ = false;
  bool compact_selection_ = false;
  bool pending_delivery_ = false;
  bool reopen_after_cancel_ = false;
  ScreenReply screen_reply_;
  base::DictValue selection_;
  std::string selection_error_;
  std::optional<gfx::Rect> selection_anchor_;
  bool picker_pending_ = false;
  bool file_picker_pending_ = false;
  uint64_t generation_ = 0;
  uint64_t options_generation_ = 0;
  gfx::Size size_ = kLauncherFieldSize;
  bool launcher_ = true;
  bool dragging_ = false;
  GURL loaded_entry_url_;
  std::unique_ptr<views::WidgetDelegate> delegate_, options_delegate_;
  std::unique_ptr<views::Widget> widget_, options_;
  raw_ptr<views::WebView> webview_ = nullptr;
  raw_ptr<views::WebView> options_webview_ = nullptr;
  std::unique_ptr<PopupBoundsAnimation> bounds_animation_;
  std::unique_ptr<PopupBoundsAnimation> options_bounds_animation_;
  OptionsFocusState options_focus_state_ = OptionsFocusState::kIdle;
  views::UnhandledKeyboardEventHandler keyboard_;
  base::WeakPtrFactory<PopupManager> weak_factory_{this};
};
}  // namespace
void RefreshAuxScreenShortcut() {
  PopupManager::Get().RefreshScreenShortcut();
  PopupManager::Get().RefreshSlipstreamShortcut();
}
void InitializeAuxMiniPopup(Profile* profile) {
  PopupManager::Get().Initialize(profile);
}
void ShutdownAuxMiniPopup() {
  PopupManager::Get().Shutdown();
}
void RegisterAuxPopupLocalStatePrefs(PrefRegistrySimple* registry) {
  registry->RegisterBooleanPref(kEnabled, false);
  registry->RegisterBooleanPref(kSlipstreamEnabled, false);
  registry->RegisterStringPref(kSlipstreamShortcut, "Ctrl+Shift+S");
  registry->RegisterStringPref(kScreenShortcut, "Ctrl+Alt+Space");
  // macOS 27 gives Shift-Command-Space to Visual Intelligence.
  registry->RegisterStringPref(kShortcut, "Ctrl+Shift+Space");
}
std::optional<std::string> SetAuxMiniPopupShortcut(Profile* profile,
                                                  const std::string& shortcut) {
  auto* prefs = g_browser_process->local_state();
  if (prefs->IsManagedPreference(kShortcut)) return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_SHORTCUT_MANAGED);
  if (shortcut.size() > 128 ||
      ( !aux::ParseKeyboardShortcut(shortcut) &&
        ui::Command::StringToAccelerator(shortcut).key_code() == ui::VKEY_UNKNOWN))
    return l10n_util::GetStringUTF8(IDS_AUX_MINI_POPUP_SHORTCUT_INVALID);
  auto* listener = ui::GlobalAcceleratorListener::GetInstance();
  const bool suspended = listener && listener->IsShortcutHandlingSuspended();
  // Capture suspends global delivery. Registration still must really succeed;
  // preserve that suspension while updating the genuine registered owner.
  if (suspended) listener->SetShortcutHandlingSuspended(false);
  auto& manager = PopupManager::Get();
  auto error = manager.Configure(profile, prefs->GetBoolean(kEnabled), shortcut);
  if (suspended) listener->SetShortcutHandlingSuspended(true);
  if (!error) manager.SetShortcutPreference(prefs, shortcut);
  return error;
}
ExtensionFunction::ResponseAction AuxMiniPopupFunction::RunAux() {
  const auto method = std::string_view(name()).substr(13);
  auto* prefs = g_browser_process->local_state();
  if (method == "getEnabled") {
    return RespondNow(WithArguments(prefs->GetBoolean(kEnabled)));
  }
  if (method == "getShortcut") {
    return RespondNow(WithArguments(prefs->GetString(kShortcut)));
  }
  auto& manager = PopupManager::Get();
  if (method == "takeSlipstreamRequest")
    return RespondNow(WithArguments(manager.TakeSlipstreamRequest(GetSenderWebContents())));
  if (method == "getSlipstreamEnabled")
    return RespondNow(WithArguments(prefs->GetBoolean(kSlipstreamEnabled)));
  if (method == "getSlipstreamShortcut")
    return RespondNow(WithArguments(prefs->GetString(kSlipstreamShortcut)));
  if (method == "setSlipstreamEnabled" || method == "setSlipstreamShortcut") {
    const bool toggle = method == "setSlipstreamEnabled";
    if (args().size() != 1 || (toggle ? !args()[0].is_bool() :
        (!args()[0].is_string() || args()[0].GetString().size() > 128)) ||
        prefs->IsManagedPreference(toggle ? kSlipstreamEnabled : kSlipstreamShortcut))
      return RespondNow(Error("Slipstream shortcut is unavailable"));
    const bool enabled = toggle ? args()[0].GetBool() : prefs->GetBoolean(kSlipstreamEnabled);
    const auto& chord = toggle ? prefs->GetString(kSlipstreamShortcut) : args()[0].GetString();
    if (auto error = manager.ConfigureSlipstream(enabled, chord))
      return RespondNow(Error(*error));
    if (toggle)
      prefs->SetBoolean(kSlipstreamEnabled, enabled);
    else
      prefs->SetString(kSlipstreamShortcut, chord);
    manager.NotifySlipstreamChanged();
    return RespondNow(NoArguments());
  }
  if (method == "getScreenShortcut")
    return RespondNow(WithArguments(manager.EffectiveScreenShortcut(prefs)));
  if (method == "setScreenShortcut") {
    if (args().size() != 1 || !args()[0].is_string() ||
        prefs->IsManagedPreference(kScreenShortcut)) {
      return RespondNow(Error("Screen shortcut is unavailable"));
    }
    const auto& shortcut = args()[0].GetString();
    if (auto error = manager.RegisterScreenShortcut(shortcut)) {
      return RespondNow(Error(*error));
    }
    prefs->SetString(kScreenShortcut, shortcut);
    return RespondNow(NoArguments());
  }
  if (method == "captureScreen" || method == "takeScreenSelection" ||
      method == "finishScreenSelection") {
    auto* owner = GetSenderWebContents();
    const bool mini = manager.OwnsMainContents(owner);
    if (!owner || (!mini && method != "captureScreen")) {
      return RespondNow(Error("Screen selection is unavailable here"));
    }
    if (method == "finishScreenSelection") {
      manager.FinishPopupSelection();
      return RespondNow(NoArguments());
    }
    if (method == "captureScreen" && mini && !args().empty()) {
      const auto* options = args()[0].GetIfDict();
      if (options && options->FindBool("compact").value_or(false)) {
        manager.BeginSelection(profile(), true, {});
        return RespondNow(NoArguments());
      }
    }
    auto reply = base::BindOnce(
        [](scoped_refptr<AuxMiniPopupFunction> owner, base::DictValue pick,
           std::string error) {
          if (!error.empty()) {
            owner->Respond(owner->Error(error));
          } else if (pick.empty()) {
            owner->Respond(owner->NoArguments());
          } else {
            owner->Respond(owner->WithArguments(std::move(pick)));
          }
        },
        base::WrapRefCounted(this));
    if (method == "captureScreen") {
      manager.BeginSelection(profile(), mini, std::move(reply));
    } else {
      manager.TakeSelection(std::move(reply));
    }
    return did_respond() ? AlreadyResponded() : RespondLater();
  }
  if (method == "hide") {
    if (!manager.IsMainContents(GetSenderWebContents())) {
      return RespondNow(Error("Popup is unavailable for this calling page"));
    }
    const auto* options = args().empty() ? nullptr : args()[0].GetIfDict();
    manager.RequestHide(!options || options->FindBool("restoreFocus").value_or(true));
    return RespondNow(NoArguments());
  }
  if (method == "setEnabled") {
    if (args().size() != 1 || !args()[0].is_bool()) {
      return RespondNow(Error("Enabled flag required"));
    }
    if (prefs->IsManagedPreference(kEnabled)) {
      return RespondNow(Error("Popup setting is managed"));
    }
    if (auto error = manager.Configure(profile(), args()[0].GetBool(),
                                       prefs->GetString(kShortcut))) {
      return RespondNow(Error(*error));
    }
    manager.SetEnabledPreference(prefs, args()[0].GetBool());
    return RespondNow(NoArguments());
  }
  if (method == "setShortcut") {
    if (args().size() != 1 || !args()[0].is_string() ||
        args()[0].GetString().size() > 128) {
      return RespondNow(Error("Shortcut string required"));
    }
    if (auto error = SetAuxMiniPopupShortcut(profile(), args()[0].GetString())) {
      return RespondNow(Error(*error));
    }
    return RespondNow(NoArguments());
  }
  if (method == "setState") {
    if (args().size() != 1 || !args()[0].is_string() ||
        (args()[0].GetString() != "compact" &&
         args()[0].GetString() != "compact-with-attachments" &&
         args()[0].GetString() != "expanded")) {
      return RespondNow(Error("Invalid popup state"));
    }
    if (!manager.IsMainContents(GetSenderWebContents())) {
      return RespondNow(Error("Popup is unavailable for this calling page"));
    }
    manager.SetState(args()[0].GetString());
    return RespondNow(NoArguments());
  }
  if (method == "setSize" || method == "setOptionWindowSize") {
    const bool main = method == "setSize";
    if (args().size() < 2 || args().size() > (main ? 3u : 2u) ||
        !args()[0].is_int() || !args()[1].is_int()) {
      return RespondNow(Error("Integer popup dimensions required"));
    }
    const int width = args()[0].GetInt(), height = args()[1].GetInt();
    if (width <= 0 || height <= 0) {
      return RespondNow(Error("Popup dimensions are outside supported bounds"));
    }
    if (method == "setSize") {
      // Preload the restored draft or launcher's actual height before the first
      // shortcut.
      if (!manager.OwnsMainContents(GetSenderWebContents())) {
        return RespondNow(Error("Popup is unavailable for this calling page"));
      }
      const bool typed = args().size() == 3 && !args()[2].is_none();
      const bool launcher = typed && args()[2].is_string() && args()[2].GetString() == "launcher";
      if (typed && !launcher && (!args()[2].is_string() || args()[2].GetString() != "selection"))
        return RespondNow(Error("Unknown popup layout"));
      manager.Resize(gfx::Size(width, height), launcher);
    } else if (auto error = manager.ResizeOptions(GetSenderWebContents(),
                                                  gfx::Size(width, height))) {
      return RespondNow(Error(*error));
    }
    return RespondNow(NoArguments());
  }
  if (method == "switchProfile") {
    if (args().size() != 1 || !args()[0].is_int() || args()[0].GetInt() < 0) {
      return RespondNow(Error("Profile index required"));
    }
    const auto entries = g_browser_process->profile_manager()
                             ->GetProfileAttributesStorage()
                             .GetAllProfilesAttributesSortedForDisplay();
    const size_t index = args()[0].GetInt();
    if (index >= entries.size()) {
      return RespondNow(Error("Profile is no longer registered"));
    }
    auto* selected = g_browser_process->profile_manager()->GetProfileByPath(
        entries[index]->GetPath());
    if (!selected) {
      return RespondNow(Error("Selected profile is not loaded"));
    }
    if (auto error = manager.ShowFor(selected)) {
      return RespondNow(Error(*error));
    }
    return RespondNow(NoArguments());
  }
  if (method == "pickDirectory") {
    if (!args().empty() || !user_gesture()) {
      return RespondNow(Error("Directory selection requires a user gesture"));
    }
    auto* owner = GetSenderWebContents();
    if (!owner) {
      return RespondNow(Error("Calling page is unavailable"));
    }
    if (auto error = manager.BeginDirectoryPicker(owner)) {
      return RespondNow(Error(*error));
    }
    dialog_ = ui::SelectFileDialog::Create(
        this, std::make_unique<ChromeSelectFilePolicy>(owner));
    picker_hold_ = this;
    dialog_->SelectFile(ui::SelectFileDialog::SELECT_FOLDER, std::u16string(),
                        base::FilePath(), nullptr, 0,
                        base::FilePath::StringType(),
                        owner->GetTopLevelNativeWindow());
    return did_respond() ? AlreadyResponded() : RespondLater();
  }
  return RespondNow(Error("Unsupported popup method"));
}
void AuxMiniPopupFunction::FileSelected(const ui::SelectedFileInfo& file, int) {
  CompleteDirectory(file.local_path.value());
}
void AuxMiniPopupFunction::FileSelectionCanceled() {
  CompleteDirectory(std::nullopt);
}
void AuxMiniPopupFunction::CompleteDirectory(std::optional<std::string> path) {
  auto retained = std::move(picker_hold_);
  dialog_.reset();
  PopupManager::Get().FinishDirectoryPicker(GetSenderWebContents());
  Respond(path ? WithArguments(std::move(*path)) : NoArguments());
}
}  // namespace extensions
