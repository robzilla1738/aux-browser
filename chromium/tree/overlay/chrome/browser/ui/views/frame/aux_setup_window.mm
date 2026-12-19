// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_setup_window.h"

#import <AppKit/AppKit.h>

#include <memory>
#include <string>
#include <string_view>
#include <utility>

#include "base/command_line.h"
#include "base/functional/bind.h"
#include "base/memory/raw_ptr.h"
#include "base/no_destructor.h"
#include "base/scoped_observation.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "base/timer/timer.h"
#include "chrome/browser/aux/component_bootstrap.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/extensions/chrome_extension_web_contents_observer.h"
#include "chrome/browser/file_select_helper.h"
#include "chrome/browser/profiles/keep_alive/profile_keep_alive_types.h"
#include "chrome/browser/profiles/keep_alive/scoped_profile_keep_alive.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/themes/theme_service.h"
#include "chrome/browser/themes/theme_service_factory.h"
#include "chrome/browser/themes/theme_service_observer.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/navigator/browser_navigator.h"
#include "chrome/browser/ui/navigator/browser_navigator_params.h"
#include "chrome/browser/ui/views/frame/aux_page_tint.h"
#include "chrome/grit/generated_resources.h"
#include "components/keep_alive_registry/keep_alive_types.h"
#include "components/keep_alive_registry/scoped_keep_alive.h"
#include "components/prefs/pref_service.h"
#include "components/remote_cocoa/common/native_widget_ns_window.mojom.h"
#include "components/strings/grit/components_strings.h"
#include "content/public/browser/file_select_listener.h"
#include "content/public/browser/host_zoom_map.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_delegate.h"
#include "content/public/browser/web_contents_observer.h"
#include "extensions/browser/extension_registry.h"
#include "third_party/blink/public/common/page/page_zoom.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/base_window.h"
#include "ui/base/hit_test.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/mojom/window_open_disposition.mojom.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider_key.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/outsets.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_conversions.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/native_theme/native_theme.h"
#include "ui/native_theme/native_theme_observer.h"
#include "ui/views/background.h"
#include "ui/views/controls/button/md_text_button.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/webview/unhandled_keyboard_event_handler.h"
#include "ui/views/controls/webview/web_contents_set_background_color.h"
#include "ui/views/controls/webview/webview.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/layout/fill_layout.h"
#include "ui/views/view.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/native_widget_mac.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_delegate.h"
#include "ui/views/widget/widget_observer.h"
#include "ui/views/window/frame_view.h"
#include "ui/views/window/native_frame_view.h"
#include "url/origin.h"
#include "url/url_constants.h"

namespace aux {
namespace {
constexpr char kCompletedPref[] = "aux.onboarding_completed";
constexpr char kReplaySwitch[] = "aux-replay-setup";
constexpr gfx::Size kWindowSize(1100, 720);
// Holds the widest step: the password manager list beside its 420 DIP picture.
constexpr gfx::Size kSmallestWindow(900, 600);
// The strip along the top moves the window, as a title bar does.
constexpr int kCaptionHeight = 40;
// A page that shows nothing by then isn't going to.
constexpr base::TimeDelta kLoadDeadline = base::Seconds(15);

// A titled Mac window whose page runs up behind the traffic lights. The browser
// window class brings the window surface: Liquid Glass or the opaque style, and
// the switch between them, exactly as a browser window has them.
class SetupNativeWidget final : public views::NativeWidgetMac {
 public:
  using views::NativeWidgetMac::NativeWidgetMac;

 protected:
  void PopulateCreateWindowParams(const views::Widget::InitParams& widget_params,
                                  remote_cocoa::mojom::CreateWindowParams* params) override {
    views::NativeWidgetMac::PopulateCreateWindowParams(widget_params, params);
    params->window_class = remote_cocoa::mojom::WindowClass::kBrowser;
    params->style_mask = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                         NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable |
                         NSWindowStyleMaskFullSizeContentView;
    params->titlebar_appears_transparent = true;
    params->window_title_hidden = true;
    params->animation_enabled = true;
  }
};

class SetupFrameView final : public views::NativeFrameView {
  METADATA_HEADER(SetupFrameView, views::NativeFrameView)

 public:
  using views::NativeFrameView::NativeFrameView;
  int NonClientHitTest(const gfx::Point& point) override {
    return point.y() < kCaptionHeight ? HTCAPTION : views::NativeFrameView::NonClientHitTest(point);
  }
};
BEGIN_METADATA(SetupFrameView)
END_METADATA

// Laid over a control on the page for a bubble to hang from, a few points
// clear of it, as a popover keeps from its button.
class ControlAnchor final : public views::View {
  METADATA_HEADER(ControlAnchor, views::View)

 public:
  gfx::Rect GetAnchorBoundsInScreen() const override {
    gfx::Rect bounds = GetBoundsInScreen();
    bounds.Outset(kPopoverGap);
    return bounds;
  }

 private:
  static constexpr gfx::Outsets kPopoverGap = gfx::Outsets::VH(6, 0);
};
BEGIN_METADATA(ControlAnchor)
END_METADATA

// The window's one shade under the see-through page, as themed_background.cc
// paints a browser window: tinting the glass when windows show it.
class SetupSurface final : public views::View {
  METADATA_HEADER(SetupSurface, views::View)

 public:
  explicit SetupSurface(Profile& profile) : profile_(profile) {
    SetLayoutManager(std::make_unique<views::FillLayout>());
    bubble_anchor_ = AddChildView(std::make_unique<ControlAnchor>());
    bubble_anchor_->SetProperty(views::kViewIgnoredByLayoutKey, true);
  }
  // A bubble opened from a control on the page hangs from this, laid over the
  // control (SetupWindow::AnchorAt).
  views::View* bubble_anchor() { return bubble_anchor_; }
  void OnPaintBackground(gfx::Canvas* canvas) override {
    // The mode the page behind it takes, not the system's: the one being
    // tried in the theme picker while it is open, else the one chosen.
    const bool dark = aux_theme::SpaceDark(&*profile_, {});
    SkColor shade = aux_theme::GetThemeColor(&*profile_, {}, dark)
                        .value_or(aux_theme::DefaultShade(dark));
    if (aux_theme::GlassWindow())
      shade = SkColorSetA(shade, static_cast<SkAlpha>(aux_theme::GlassPanelOpacity() * 255));
    canvas->DrawColor(shade, SkBlendMode::kSrc);
  }
  gfx::Size GetMinimumSize() const override { return kSmallestWindow; }
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override { return kWindowSize; }

 private:
  const raw_ref<Profile> profile_;
  raw_ptr<views::View> bubble_anchor_ = nullptr;
};
BEGIN_METADATA(SetupSurface)
END_METADATA

// The two Support Aux checkout pages, as setup opens them: with the signed-in
// account's `ref` (the extension's `supportCheckout`), or none signed out.
// Anything else from setup opens in a browser window.
bool IsSupportCheckoutUrl(const GURL& url) {
  if (!url.SchemeIs(url::kHttpsScheme) || url.host() != "withaux.com" ||
      url.has_port() || url.has_username() || url.has_password() ||
      url.has_ref()) {
    return false;
  }
  const std::string_view path = url.path();
  if (path != "/support-aux/checkout/once" &&
      path != "/support-aux/checkout/monthly") {
    return false;
  }
  if (!url.has_query()) {
    return true;
  }
  constexpr std::string_view kRef = "ref=";
  const std::string_view query = url.query();
  return query.size() > kRef.size() && query.starts_with(kRef) &&
         query.find_first_of("&=", kRef.size()) == std::string_view::npos;
}

// A top-level document so Stripe keeps its normal redirect and payment flows.
// The toolbar belongs to the setup window and reports the actual page origin.
class SupportCheckoutView final : public views::View,
                                  public content::WebContentsObserver {
  METADATA_HEADER(SupportCheckoutView, views::View)

 public:
  SupportCheckoutView(Profile& profile,
                      content::WebContentsDelegate& delegate,
                      base::RepeatingClosure back)
      : back_(std::move(back)) {
    auto* layout =
        SetLayoutManager(std::make_unique<views::BoxLayout>(
            views::BoxLayout::Orientation::kVertical,
            gfx::Insets::TLBR(kCaptionHeight, 0, 0, 0)));
    SetBackground(views::CreateSolidBackground(ui::kColorSysSurface));

    auto* toolbar = AddChildView(std::make_unique<views::View>());
    auto* toolbar_layout =
        toolbar->SetLayoutManager(std::make_unique<views::BoxLayout>(
            views::BoxLayout::Orientation::kHorizontal, gfx::Insets::VH(8, 16),
            12));
    toolbar_layout->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kCenter);
    back_button_ = toolbar->AddChildView(std::make_unique<views::MdTextButton>(
        back_, l10n_util::GetStringUTF16(IDS_HISTORY_BACK_MAC)));
    origin_ = toolbar->AddChildView(std::make_unique<views::Label>());
    origin_->SetHorizontalAlignment(gfx::ALIGN_CENTER);
    toolbar_layout->SetFlexForView(origin_, 1);
    reload_button_ =
        toolbar->AddChildView(std::make_unique<views::MdTextButton>(
            base::BindRepeating(&SupportCheckoutView::Reload,
                                base::Unretained(this)),
            l10n_util::GetStringUTF16(IDS_CONTENT_CONTEXT_RELOAD)));

    web_view_ = AddChildView(std::make_unique<views::WebView>(&profile));
    layout->SetFlexForView(web_view_, 1);
    auto* contents = web_view_->GetWebContents();
    contents->SetDelegate(&delegate);
    Observe(contents);
    AddAccelerator(ui::Accelerator(ui::VKEY_ESCAPE, ui::EF_NONE));
    ShowLoading();
  }

  ~SupportCheckoutView() override {
    if (web_contents()) {
      web_contents()->SetDelegate(nullptr);
    }
    Observe(nullptr);
  }

  void FocusCheckout() { back_button_->RequestFocus(); }

 private:
  bool AcceleratorPressed(const ui::Accelerator& accelerator) override {
    back_.Run();
    return true;
  }

  void ShowLoading() {
    origin_->SetDirectionalityMode(gfx::DIRECTIONALITY_FROM_TEXT);
    origin_->SetText(l10n_util::GetStringUTF16(IDS_TAB_LOADING_TITLE));
    reload_button_->SetVisible(false);
    web_view_->SetVisible(true);
  }

  void ShowFailure() {
    origin_->SetText(std::u16string());
    reload_button_->SetVisible(true);
  }

  void Reload() {
    ShowLoading();
    web_contents()->GetController().Reload(content::ReloadType::NORMAL,
                                           /*check_for_repost=*/true);
  }

  void DidFinishNavigation(content::NavigationHandle* navigation) override {
    if (!navigation->IsInPrimaryMainFrame() || !navigation->HasCommitted()) {
      return;
    }
    if (navigation->IsErrorPage()) {
      ShowFailure();
      return;
    }
    const auto& current_url = navigation->GetURL();
    if (!current_url.SchemeIs(url::kHttpsScheme)) {
      origin_->SetDirectionalityMode(gfx::DIRECTIONALITY_FROM_TEXT);
      origin_->SetText(
          l10n_util::GetStringUTF16(IDS_PAGE_INFO_NOT_SECURE_SUMMARY));
      reload_button_->SetVisible(false);
      web_view_->SetVisible(false);
      return;
    }
    origin_->SetDirectionalityMode(gfx::DIRECTIONALITY_AS_URL);
    origin_->SetText(
        base::UTF8ToUTF16(url::Origin::Create(current_url).Serialize()));
    reload_button_->SetVisible(false);
    web_view_->SetVisible(true);
  }

  void PrimaryMainFrameRenderProcessGone(base::TerminationStatus) override {
    ShowFailure();
  }

  const base::RepeatingClosure back_;
  raw_ptr<views::MdTextButton> back_button_ = nullptr;
  raw_ptr<views::Label> origin_ = nullptr;
  raw_ptr<views::MdTextButton> reload_button_ = nullptr;
  raw_ptr<views::WebView> web_view_ = nullptr;
};
BEGIN_METADATA(SupportCheckoutView)
END_METADATA

class SetupWindow final : public views::WidgetDelegate,
                          public views::WidgetObserver,
                          public content::WebContentsDelegate,
                          public content::WebContentsObserver,
                          public ThemeServiceObserver,
                          public ui::NativeThemeObserver {
 public:
  SetupWindow(Profile& profile, base::OnceClosure open_browser)
      : profile_(profile),
        open_browser_(std::move(open_browser)),
        keep_alive_(std::make_unique<ScopedKeepAlive>(KeepAliveOrigin::USER_MANAGER_VIEW,
                                                      KeepAliveRestartOption::DISABLED)),
        profile_keep_alive_(ScopedProfileKeepAlive::TryAcquire(&profile, ProfileKeepAliveOrigin::kAppWindow)) {
    SetTitle(IDS_AUX_SETUP_WINDOW_TITLE);
    SetShowTitle(false);
    SetHasWindowSizeControls(true);
    SetCanMaximize(false);
    SetCanFullscreen(false);
    SetFrameViewFactory(base::BindRepeating(
        [](views::Widget* widget) -> std::unique_ptr<views::FrameView> {
          return std::make_unique<SetupFrameView>(widget);
        }));
    auto* surface = SetContentsView(std::make_unique<SetupSurface>(profile));
    surface_ = surface;
    web_view_ = surface->AddChildView(std::make_unique<views::WebView>(&profile));
    auto* contents = web_view_->GetWebContents();
    extensions::ChromeExtensionWebContentsObserver::CreateForWebContents(contents);
    views::WebContentsSetBackgroundColor::CreateForWebContentsWithColor(contents, SK_ColorTRANSPARENT);
    contents->SetPageBaseBackgroundColor(SK_ColorTRANSPARENT);
    contents->SetDelegate(this);
    Observe(contents);
    themes_.Observe(ThemeServiceFactory::GetForProfile(&profile));
    RefreshAuxPageTints(*contents);

    widget_ = std::make_unique<views::Widget>();
    views::Widget::InitParams params(views::Widget::InitParams::CLIENT_OWNS_WIDGET,
                                     views::Widget::InitParams::TYPE_WINDOW);
    params.delegate = this;
    params.native_widget = new SetupNativeWidget(widget_.get());
    params.opacity = views::Widget::InitParams::WindowOpacity::kTranslucent;
    params.name = "AuxSetupWindow";
    widget_->Init(std::move(params));
    SyncMode();
    native_theme_.Observe(widget_->GetNativeTheme());
    widget_->AddObserver(this);
    widget_->CenterWindow(kWindowSize);
    web_view_->LoadInitialURL(GURL("chrome-extension://" + std::string(kAgentExtensionId) +
                                   "/main.html?setup=1#/onboarding/glance"));
    deadline_.Start(FROM_HERE, kLoadDeadline, base::BindOnce(&SetupWindow::GiveUp, base::Unretained(this)));
  }
  ~SetupWindow() override {
    if (widget_) widget_->RemoveObserver(this);
  }

  void Activate() {
    if (!web_view_) return;
    widget_->Show();
    widget_->Activate();
    if (checkout_) {
      checkout_->FocusCheckout();
    } else {
      web_view_->RequestFocus();
    }
  }
  // The browser comes up behind the window, so the desk is never empty, and the
  // window then leaves. The task lets the extension call that asked return first.
  void Finish() {
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&SetupWindow::OpenBrowserAndClose, weak_.GetWeakPtr()));
  }
  void Abandon() {
    open_browser_.Reset();
    keep_alive_.reset();
    if (widget_) widget_->CloseNow();
  }
  bool Hosts(const content::WebContents& contents) const {
    return web_view_ && web_view_->web_contents() == &contents;
  }
  views::View* Page(Profile& profile) {
    return &*profile_ == &profile ? web_view_.get() : nullptr;
  }
  views::View* AnchorAt(const gfx::RectF& control) {
    const auto zoom = static_cast<float>(blink::ZoomLevelToZoomFactor(
        content::HostZoomMap::GetZoomLevel(web_view_->web_contents())));
    auto* anchor = surface_->bubble_anchor();
    gfx::Rect bounds = gfx::ToEnclosingRect(views::View::ConvertRectToTarget(
        web_view_.get(), surface_.get(), gfx::ScaleRect(control, zoom)));
    bounds.set_x(
        surface_->GetMirroredXWithWidthInView(bounds.x(), bounds.width()));
    anchor->SetBoundsRect(bounds);
    return anchor;
  }

 private:
  content::WebContents* OpenCheckout(
      const GURL& url,
      base::OnceCallback<void(content::NavigationHandle&)> callback = {}) {
    if (checkout_) {
      return checkout_->web_contents();
    }
    checkout_ = surface_->AddChildView(std::make_unique<SupportCheckoutView>(
        *profile_, *this,
        base::BindRepeating(&SetupWindow::RequestReturnFromCheckout,
                            weak_.GetWeakPtr())));
    web_view_->SetVisible(false);
    checkout_->FocusCheckout();
    auto* contents = checkout_->web_contents();
    const auto handle = contents->GetController().LoadURLWithParams(
        content::NavigationController::LoadURLParams(url));
    if (handle && callback) {
      std::move(callback).Run(*handle);
    }
    return contents;
  }

  void RequestReturnFromCheckout() {
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&SetupWindow::ReturnFromCheckout,
                                  weak_.GetWeakPtr()));
  }

  void ReturnFromCheckout() {
    if (!checkout_) {
      return;
    }
    auto removed = surface_->RemoveChildViewT(checkout_.get());
    checkout_ = nullptr;
    web_view_->SetVisible(true);
    web_view_->RequestFocus();
  }

  void OpenBrowser() {
    deadline_.Stop();
    if (!open_browser_) return;
    if (auto* prefs = g_browser_process->local_state()) prefs->SetBoolean(kCompletedPref, true);
    // A link followed from a step already opened one.
    BrowserWindowInterface* open = nullptr;
    ForEachCurrentBrowserWindowInterfaceOrderedByActivation([&](BrowserWindowInterface* browser) {
      if (browser->GetProfile() != &*profile_) return true;
      open = browser;
      return false;
    });
    auto launch = std::move(open_browser_);
    if (open) open->GetWindow()->Activate();
    else std::move(launch).Run();
  }
  void OpenBrowserAndClose() {
    OpenBrowser();
    if (widget_) widget_->Close();
  }
  void GiveUp() {
    LOG(ERROR) << "Aux setup: the page did not load; going on to the browser";
    OpenBrowserAndClose();
  }
  void Reveal() {
    deadline_.Stop();
    if (revealed_ || !web_view_) return;
    revealed_ = true;
    // Show, not Activate: whoever launched Aux decides whether it comes forward.
    widget_->Show();
    web_view_->RequestFocus();
  }

  // views::WidgetObserver:
  void OnWidgetDestroying(views::Widget*) override {
    checkout_ = nullptr;
    web_view_ = nullptr;
    surface_ = nullptr;
    Observe(nullptr);
    // The close button and Command-W land here. The owner goes after this stack.
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&SetupWindow::Retire, weak_.GetWeakPtr()));
  }
  void Retire();

  // The window's mode is its page's, so what it owns (the theme picker's
  // bubble) is light or dark with the window and not with the system.
  void SyncMode() {
    if (!widget_) return;
    widget_->SetColorModeOverride(aux_theme::SpaceDark(&*profile_, {})
                                      ? ui::ColorProviderKey::ColorMode::kDark
                                      : ui::ColorProviderKey::ColorMode::kLight);
  }

  // The window, its shade and its page take the mode and theme now in force.
  void FollowTheme() {
    SyncMode();
    if (surface_) surface_->SchedulePaint();
    if (auto* contents = web_contents()) RefreshAuxPageTints(*contents);
  }
  // ThemeServiceObserver: a theme or window style chosen in a step shows at once.
  void OnThemeChanged() override { FollowTheme(); }
  // ui::NativeThemeObserver: with the scheme on System, the Mac's light or dark
  // switch is the mode, and ThemeService says nothing of it.
  void OnNativeThemeUpdated(ui::NativeTheme*) override { FollowTheme(); }

  // content::WebContentsObserver:
  void DidFirstVisuallyNonEmptyPaint() override { Reveal(); }
  void DidFinishLoad(content::RenderFrameHost* frame, const GURL&) override {
    if (frame->IsInPrimaryMainFrame()) Reveal();
  }
  void DidFailLoad(content::RenderFrameHost* frame, const GURL&, int) override {
    if (frame->IsInPrimaryMainFrame()) GiveUp();
  }
  void PrimaryMainFrameRenderProcessGone(base::TerminationStatus) override { GiveUp(); }

  content::WebContents* OpenURLFromTab(
      content::WebContents* source,
      const content::OpenURLParams& params,
      base::OnceCallback<void(content::NavigationHandle&)> callback) override {
    if (source && Hosts(*source) && params.user_gesture &&
        IsSupportCheckoutUrl(params.url)) {
      return OpenCheckout(params.url, std::move(callback));
    }
    if (checkout_ && source == checkout_->web_contents() &&
        params.disposition == WindowOpenDisposition::kCurrentTab) {
      const auto handle = source->GetController().LoadURLWithParams(
          content::NavigationController::LoadURLParams(params));
      if (handle && callback) {
        std::move(callback).Run(*handle);
      }
      return source;
    }

    NavigateParams navigate(&*profile_, params.url, params.transition);
    navigate.disposition = WindowOpenDisposition::kNewForegroundTab;
    const auto handle = Navigate(&navigate);
    if (handle && callback) {
      std::move(callback).Run(*handle);
    }
    return navigate.navigated_or_inserted_contents;
  }

  content::WebContents* AddNewContents(
      content::WebContents* source,
      std::unique_ptr<content::WebContents> new_contents,
      const GURL& target_url,
      WindowOpenDisposition disposition,
      const blink::mojom::WindowFeatures& window_features,
      bool user_gesture,
      bool* was_blocked) override {
    if (source && Hosts(*source) && user_gesture &&
        IsSupportCheckoutUrl(target_url)) {
      OpenCheckout(target_url);
      return nullptr;
    }
    NavigateParams navigate(&*profile_, target_url, ui::PAGE_TRANSITION_LINK);
    if (checkout_ && source == checkout_->web_contents()) {
      // Keep Stripe and bank authentication popups related to their opener.
      navigate.contents_to_insert = std::move(new_contents);
      navigate.disposition = disposition;
      navigate.window_features = window_features;
      navigate.user_gesture = user_gesture;
      navigate.opened_by_another_window = true;
      Navigate(&navigate);
      return navigate.navigated_or_inserted_contents;
    }
    navigate.disposition = WindowOpenDisposition::kNewForegroundTab;
    Navigate(&navigate);
    return nullptr;
  }
  void RunFileChooser(
      content::RenderFrameHost* frame,
      scoped_refptr<content::FileSelectListener> listener,
      const blink::mojom::FileChooserParams& params) override {
    FileSelectHelper::RunFileChooser(frame, std::move(listener), params);
  }
  void CloseContents(content::WebContents* source) override {
    if (checkout_ && source == checkout_->web_contents()) {
      RequestReturnFromCheckout();
      return;
    }
    if (widget_) widget_->Close();
  }
  bool HandleKeyboardEvent(content::WebContents*, const input::NativeWebKeyboardEvent& event) override {
    return keyboard_.HandleKeyboardEvent(event, widget_ ? widget_->GetFocusManager() : nullptr);
  }

  const raw_ref<Profile> profile_;
  base::OnceClosure open_browser_;
  std::unique_ptr<ScopedKeepAlive> keep_alive_;
  std::unique_ptr<ScopedProfileKeepAlive> profile_keep_alive_;
  std::unique_ptr<views::Widget> widget_;
  raw_ptr<SetupSurface> surface_ = nullptr;
  raw_ptr<views::WebView> web_view_ = nullptr;
  raw_ptr<SupportCheckoutView> checkout_ = nullptr;
  views::UnhandledKeyboardEventHandler keyboard_;
  base::OneShotTimer deadline_;
  bool revealed_ = false;
  base::ScopedObservation<ThemeService, ThemeServiceObserver> themes_{this};
  base::ScopedObservation<ui::NativeTheme, ui::NativeThemeObserver> native_theme_{this};
  base::WeakPtrFactory<SetupWindow> weak_{this};
};
std::unique_ptr<SetupWindow>& Instance() {
  static base::NoDestructor<std::unique_ptr<SetupWindow>> window;
  return *window;
}
void SetupWindow::Retire() {
  OpenBrowser();
  auto retired = std::move(Instance());
}
}  // namespace

namespace {
bool& SetupWindowShown() {
  static bool shown = false;
  return shown;
}
}  // namespace

bool SetupWindowPending(const Profile& profile, const base::CommandLine& command_line) {
  if (SetupWindowShown() || !profile.IsRegularProfile()) return false;
  const auto* prefs = g_browser_process->local_state();
  return command_line.HasSwitch(kReplaySwitch) || (prefs && !prefs->GetBoolean(kCompletedPref));
}

bool SetupWindowDue(Profile& profile, const base::CommandLine& command_line) {
  if (!SetupWindowPending(profile, command_line)) return false;
  const auto* registry = extensions::ExtensionRegistry::Get(&profile);
  if (!registry || !registry->ready_extensions().Contains(kAgentExtensionId)) return false;
  SetupWindowShown() = true;
  return true;
}
void ShowSetupWindow(Profile& profile, base::OnceClosure open_browser) {
  if (Instance()) Instance()->Activate();
  else Instance() = std::make_unique<SetupWindow>(profile, std::move(open_browser));
}
bool ActivateSetupWindow() {
  if (!Instance()) return false;
  Instance()->Activate();
  return true;
}
bool SetupWindowOpen() {
  return !!Instance();
}
bool IsSetupWindowContents(const content::WebContents& contents) {
  return Instance() && Instance()->Hosts(contents);
}
bool FinishSetupWindow(content::WebContents& sender) {
  if (!Instance() || !Instance()->Hosts(sender)) return false;
  Instance()->Finish();
  return true;
}
views::View* SetupWindowAnchor(content::WebContents& sender, const gfx::RectF& control) {
  return Instance() && Instance()->Hosts(sender) ? Instance()->AnchorAt(control) : nullptr;
}
views::View* SetupWindowPage(Profile& profile) {
  return Instance() ? Instance()->Page(profile) : nullptr;
}
void AbandonSetupWindow() {
  if (!Instance()) return;
  Instance()->Abandon();
  Instance().reset();
}
}  // namespace aux
