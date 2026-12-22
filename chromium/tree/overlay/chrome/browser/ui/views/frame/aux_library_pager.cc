// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_library_pager.h"

#include <cmath>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/uuid.h"
#include "base/i18n/rtl.h"
#include "base/strings/string_number_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "chrome/app/chrome_command_ids.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "chrome/browser/aux/organization/space_directory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_commands.h"
#include "chrome/browser/ui/browser_tabstrip.h"
#include "chrome/browser/ui/views/frame/aux_page_tint.h"
#include "chrome/grit/aux_library_strings.h"
#include "ui/base/l10n/l10n_util.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_haptics.h"
#include "chrome/browser/ui/views/frame/aux_library_panel.h"
#include "chrome/browser/ui/views/frame/aux_library_view.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_profile_preview_input.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_body.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h"
#include "components/sessions/core/session_id.h"
#include "extensions/browser/extension_registry.h"
#include "net/base/url_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/compositor/compositor.h"
#include "ui/compositor/layer.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/geometry/transform.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/controls/native/native_view_host.h"
#include "ui/views/controls/webview/web_contents_set_background_color.h"
#include "ui/views/controls/webview/webview.h"
#include "ui/views/view_class_properties.h"

namespace aux {
namespace {
// How often the backstop looks for a missed frame, and the longest a flight
// may take before it simply lands.
constexpr base::TimeDelta kBackstop = base::Milliseconds(32);
constexpr base::TimeDelta kFlightLimit = base::Milliseconds(1500);

void EnsureLayer(views::View& view) {
  if (!view.layer()) {
    view.SetPaintToLayer();
    view.layer()->SetFillsBoundsOpaquely(false);
  }
}

class LibraryWebPage final : public views::WebView {
  METADATA_HEADER(LibraryWebPage, views::WebView)

 public:
  LibraryWebPage(Profile* profile, base::RepeatingClosure close)
      : views::WebView(profile), close_(std::move(close)) {}

  void CloseContents(content::WebContents* source) override {
    if (source == GetWebContents())
      base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE, close_);
  }

 private:
  base::RepeatingClosure close_;
};

BEGIN_METADATA(LibraryWebPage)
END_METADATA

GURL DeskURL(std::string route) {
  return GURL(std::string("chrome-extension://") + kAgentExtensionId + "/aux-desk.html#" + route);
}

std::unique_ptr<views::View> CreateNotesPage(base::WeakPtr<BrowserWindowInterface> browser,
                                             base::RepeatingClosure back) {
  if (!browser) return nullptr;
  auto page = std::make_unique<LibraryWebPage>(browser->GetProfile(), std::move(back));
  EnsureLayer(*page);
  page->SetAccessibleName(l10n_util::GetStringUTF16(IDS_AUX_LIBRARY_NOTES));
  views::WebContentsSetBackgroundColor::CreateForWebContentsWithColor(
      page->GetWebContents(), SK_ColorTRANSPARENT);
  RefreshAuxPageTints(*page->GetWebContents());
  page->LoadInitialURL(DeskURL("notes:" + base::NumberToString(browser->GetSessionID().id())));
  return page;
}

VerticalTabStripRegionView* RegionOf(BrowserWindowInterface& browser) {
  auto* view = BrowserView::GetBrowserViewForBrowser(&browser);
  return view ? view->vertical_tab_strip_region_view() : nullptr;
}

ProfilePreviewInput* SidebarInput(BrowserWindowInterface& browser) {
  auto* region = RegionOf(browser);
  return region && region->GetVisible() ? region->GetAuxProfilePreviewInput() : nullptr;
}

// The Library beside the page, where tabs run across the top.
AuxLibraryPanel* PanelOf(BrowserWindowInterface& browser) {
  auto* view = BrowserView::GetBrowserViewForBrowser(&browser);
  auto* panel = view ? view->aux_library_panel() : nullptr;
  return panel && panel->Available() ? panel : nullptr;
}
}  // namespace

std::unique_ptr<AuxLibraryView> CreateLibraryView(
    BrowserWindowInterface& window,
    base::RepeatingCallback<AuxChatsController*()> chats,
    base::RepeatingCallback<AuxSidebarToast*()> toast,
    base::RepeatingClosure back) {
  const auto browser = window.GetWeakPtr();
  return std::make_unique<AuxLibraryView>(
      std::move(chats), std::move(toast),
      base::BindRepeating(
          [](base::WeakPtr<BrowserWindowInterface> browser) {
            if (browser) chrome::ExecuteCommand(browser.get(), IDC_AUX_OPEN_NEW_CHAT);
          },
          browser),
      std::move(back), base::BindRepeating(&CreateNotesPage, browser),
      base::BindRepeating([](base::WeakPtr<BrowserWindowInterface> browser) {
        if (browser)
          chrome::AddTabAt(browser.get(), DeskURL("note:" + base::Uuid::GenerateRandomV4().AsLowercaseString()),
                           -1, true);
      }, browser));
}

AuxLibraryPager::AuxLibraryPager(BrowserWindowInterface& browser, VerticalTabStripRegionView& region)
    : browser_(browser.GetWeakPtr()), region_(&region), swipe_(region.width()) {
  region_observation_.Observe(&region);
  if (auto* window = AuxOrganizationWindowController::FromBrowser(&browser)) {
    window_state_ = window->ObserveWindowState(
        base::BindRepeating(&AuxLibraryPager::OnWindowState, base::Unretained(this)));
  }
  ObserveWidget();
}

AuxLibraryPager::~AuxLibraryPager() {
  StopFrames();
  if (focus_manager_) focus_manager_->RemoveFocusChangeListener(this);
  // The Space comes back into place and the Library goes.
  if (swipe_.phase() != LibrarySwipe::Phase::kHidden) {
    Place(0);
    Landed(false);
  }
  if (views::View* library = library_.view(); library && library->parent())
    library->parent()->RemoveChildViewT(library);
}

void AuxLibraryPager::ObserveWidget() {
  if (auto* region = region_.view(); region && region->GetWidget() && !widget_observation_.IsObserving())
    widget_observation_.Observe(region->GetWidget());
}

bool AuxLibraryPager::CreateWidgets() {
  if (!browser_) return false;
  Profile* profile = browser_->GetProfile();
  auto* registry = extensions::ExtensionRegistry::Get(profile);
  if (!registry || !registry->enabled_extensions().Contains(kAgentExtensionId))
    return false;
  auto* window = AuxOrganizationWindowController::FromBrowser(browser_.get());
  auto url = net::AppendQueryParameter(
      GURL(std::string("chrome-extension://") + kAgentExtensionId + "/aux-widgets.html"),
      "windowId", base::NumberToString(browser_->GetSessionID().id()));
  if (window)
    url = net::AppendQueryParameter(url, "spaceId", window->ActiveSpaceId());

  auto view = std::make_unique<LibraryWebPage>(
      profile, base::BindRepeating(&AuxLibraryPager::Hide, weak_factory_.GetWeakPtr()));
  view->SetProperty(views::kViewIgnoredByLayoutKey, true);
  EnsureLayer(*view);
  view->SetVisible(false);
  auto* page = region_.view()->AddChildView(std::move(view));
  widgets_.SetView(page);
  views::WebContentsSetBackgroundColor::CreateForWebContentsWithColor(
      page->GetWebContents(), SK_ColorTRANSPARENT);
  page->LoadInitialURL(url);
  return true;
}

views::View* AuxLibraryPager::Page() {
  return widgets_side_ ? widgets_.view() : library_.view();
}

void AuxLibraryPager::FocusPage() {
  if (widgets_side_ && widgets_.view())
    widgets_.view()->RequestFocus();
  else if (auto* library = static_cast<AuxLibraryView*>(library_.view()))
    library->FocusSearch();
}

bool AuxLibraryPager::Begin(float leading_delta) {
  auto* region = region_.view();
  if (!region || !region->GetVisible() || region->width() <= 0) return false;
  if (swipe_.phase() == LibrarySwipe::Phase::kHidden) {
    if (leading_delta < 0 && !CreateWidgets()) return false;
    widgets_side_ = leading_delta < 0;
  }
  ObserveWidget();
  swipe_.SetWidth(region->width());
  Dispatch({LibrarySwipe::EventType::kBegin});
  return tracking();
}

void AuxLibraryPager::Move(float delta) {
  if (!tracking()) return;
  if (swipe_.position() + delta > 0 && !widgets_.view() && !CreateWidgets()) {
    delta = -swipe_.position();
  }
  Dispatch({LibrarySwipe::EventType::kMove, delta});
}

void AuxLibraryPager::Release(float velocity) {
  if (!tracking()) return;
  Dispatch({LibrarySwipe::EventType::kRelease, velocity});
  if (!gfx::Animation::ShouldRenderRichAnimation()) Dispatch({LibrarySwipe::EventType::kSnap});
}

void AuxLibraryPager::Interrupt() {
  Dispatch({LibrarySwipe::EventType::kInterrupt});
}

void AuxLibraryPager::Show(bool focus_search) {
  auto* region = region_.view();
  if (!region || !region->GetVisible() || region->width() <= 0) return;
  // A Show Library command always targets Library, even mid-widget gesture.
  if (widgets_side_) {
    Hide();
    Dispatch({LibrarySwipe::EventType::kSnap});
  }
  focus_search_ = focus_search;
  if (shown()) {
    if (auto* library = static_cast<AuxLibraryView*>(library_.view()); library && focus_search)
      library->FocusSearch();
    focus_search_ = false;
    return;
  }
  ObserveWidget();
  swipe_.SetWidth(region->width());
  Dispatch({LibrarySwipe::EventType::kShow});
  if (!gfx::Animation::ShouldRenderRichAnimation()) Dispatch({LibrarySwipe::EventType::kSnap});
}

void AuxLibraryPager::Hide() {
  focus_search_ = false;
  // Content that came while the Library is out (Create a Space taking the
  // list's place) takes its place now, not a frame later.
  if (swipe_.phase() != LibrarySwipe::Phase::kHidden) Place(swipe_.position());
  Dispatch({LibrarySwipe::EventType::kHide});
  if (!gfx::Animation::ShouldRenderRichAnimation()) Dispatch({LibrarySwipe::EventType::kSnap});
}

void AuxLibraryPager::Dispatch(LibrarySwipe::Event event) {
  const auto alive = weak_factory_.GetWeakPtr();
  for (const auto& effect : swipe_.Transition(event)) {
    Run(effect);
    if (!alive) return;
  }
}

void AuxLibraryPager::Run(const LibrarySwipe::Effect& effect) {
  switch (effect.type) {
    case LibrarySwipe::EffectType::kPrepare:
      return Prepare(effect.shown);
    case LibrarySwipe::EffectType::kPlace:
      return Place(effect.position);
    case LibrarySwipe::EffectType::kStartFrames:
      return StartFrames();
    case LibrarySwipe::EffectType::kStopFrames:
      return StopFrames();
    case LibrarySwipe::EffectType::kLanded:
      return Landed(effect.shown);
    case LibrarySwipe::EffectType::kCommit:
      // Aux: past the point where lifting the fingers opens (or closes) the
      // Library, and back: a level change on the trackpad each way.
      return PerformHaptic(Haptic::kLevelChange);
  }
}

AuxLibraryView* AuxLibraryPager::EnsureLibrary() {
  auto* region = region_.view();
  if (auto* library = static_cast<AuxLibraryView*>(library_.view()); library || !region)
    return library;
  if (!browser_) return nullptr;
  auto view = CreateLibraryView(
      *browser_,
      base::BindRepeating(
          [](views::ViewTracker* region) -> AuxChatsController* {
            auto* view = static_cast<VerticalTabStripRegionView*>(region->view());
            auto* body = view ? view->GetAuxSidebarBody() : nullptr;
            return body ? body->chats() : nullptr;
          },
          base::Unretained(&region_)),
      base::BindRepeating(
          [](views::ViewTracker* region) -> AuxSidebarToast* {
            auto* view = static_cast<VerticalTabStripRegionView*>(region->view());
            return view ? view->aux_toast() : nullptr;
          },
          base::Unretained(&region_)),
      base::BindRepeating(&AuxLibraryPager::Hide, base::Unretained(this)));
  view->SetProperty(views::kViewIgnoredByLayoutKey, true);
  view->SetPaintToLayer();
  view->layer()->SetFillsBoundsOpaquely(false);
  view->SetVisible(false);
  auto* library = static_cast<VerticalTabStripRegionView*>(region)->AddChildView(std::move(view));
  library_.SetView(library);
  return library;
}

std::string AuxLibraryPager::CurrentKey() const {
  auto* window = browser_ ? AuxOrganizationWindowController::FromBrowser(browser_.get()) : nullptr;
  if (!window || !browser_->GetProfile()) return std::string();
  return organization::GroupOf(browser_->GetProfile()->GetOriginalProfile()->GetPath()) + "/" +
         window->ActiveSpaceId();
}

void AuxLibraryPager::OnWindowState() {
  // A Space picked another way (its footer icon, a shortcut) closes the
  // Library over it at once.
  if (swipe_.phase() == LibrarySwipe::Phase::kHidden || CurrentKey() == library_key_) return;
  focus_search_ = false;
  Dispatch({LibrarySwipe::EventType::kInterrupt});
  Dispatch({LibrarySwipe::EventType::kHide});
  Dispatch({LibrarySwipe::EventType::kSnap});
}

void AuxLibraryPager::Prepare(bool from_shown) {
  auto* region = static_cast<VerticalTabStripRegionView*>(region_.view());
  auto* page = widgets_side_ ? widgets_.view() : EnsureLibrary();
  if (!region || !page) return;
  if (!from_shown) {
    if (!widgets_side_) static_cast<AuxLibraryView*>(page)->Reset();
    library_key_ = CurrentKey();
  } else {
    // On its way back: the Space's content can be reached again once it lands.
    SetSpaceContentReachable(true);
  }
  page->SetBoundsRect(LibraryBounds());
  page->SetVisible(true);
  region->SetAuxPagesSliding(true);
  if (auto* hover = region->GetAuxHoverCardController(); hover && !hover_lock_)
    hover_lock_ = hover->GetHoverCardHideLock();
  // Both start where the position says, before any frame shows them.
  Place(swipe_.position());
}

void AuxLibraryPager::Place(double position) {
  auto* region = static_cast<VerticalTabStripRegionView*>(region_.view());
  if (!region) return;
  // Library comes from the leading side and Widgets from the trailing side.
  if (position != 0 && widgets_side_ != (position > 0)) {
    // Retain the outgoing page for a reversal. The gesture owns both pages
    // until it lands, without rebuilding the widget renderer at each crossing.
    if (auto* old = Page()) old->SetVisible(false);
    widgets_side_ = position > 0;
    auto* next = widgets_side_ ? widgets_.view() : EnsureLibrary();
    if (next) {
      next->SetBoundsRect(LibraryBounds());
      next->SetVisible(true);
    }
  }
  const float width = base::i18n::IsRTL() ? -region->width() : region->width();
  // Each page fades only as it nears the edge.
  gfx::Transform out;
  out.Translate(-position * width, 0);
  const float space_opacity = PanelContentsOpacity(std::abs(position));
  // Every frame, so content that comes while the Library is out (Create a
  // Space taking the list's place) moves with the rest from its first frame.
  for (views::View* view : region->GetAuxSpaceContent()) {
    if (!view) continue;
    EnsureLayer(*view);
    view->layer()->SetTransform(out);
    view->layer()->SetOpacity(space_opacity);
  }
  if (auto* page = Page(); page && page->layer()) {
    gfx::Transform in;
    in.Translate(((widgets_side_ ? 1 : -1) - position) * width, 0);
    page->layer()->SetTransform(in);
    page->layer()->SetOpacity(PanelContentsOpacity(1 - std::abs(position)));
  }
}

void AuxLibraryPager::Landed(bool shown) {
  hover_lock_.reset();
  auto* region = static_cast<VerticalTabStripRegionView*>(region_.view());
  if (!region) return;
  // The sidebar clips as it did before, so nothing of a swipe stays clipped.
  region->SetAuxPagesSliding(false);
  SetSpaceContentReachable(!shown);
  if ((!shown || !widgets_side_) && widgets_.view()) {
    auto* page = widgets_.view();
    widgets_.SetView(nullptr);
    widgets_side_ = false;
    page->parent()->RemoveChildViewT(page);
  }
  auto* page = Page();
  if (!page) return;
  page->SetVisible(shown);
  if (!shown && page->layer()) {
    page->layer()->SetTransform(gfx::Transform());
    page->layer()->SetOpacity(1);
  }
  if (!shown) return;
  if (widgets_side_) {
    // Keep the native scroll target out of the way while the fingers own
    // the gesture. Once settled, sync the input view to the final transform
    // even when the WebView's layout bounds did not change.
    static_cast<LibraryWebPage*>(page)->holder()->InvalidateLayout();
  }
  if (std::exchange(focus_search_, false)) FocusPage();
  // Focus left in the Space's content comes to the Library.
  if (auto* manager = page->GetFocusManager()) {
    if (auto* focused = manager->GetFocusedView()) OnDidChangeFocus(nullptr, focused);
  }
}

void AuxLibraryPager::SetSpaceContentReachable(bool reachable) {
  auto* region = static_cast<VerticalTabStripRegionView*>(region_.view());
  if (!region) return;
  for (views::View* view : region->GetAuxSpaceContent()) {
    if (!view) continue;
    view->SetCanProcessEventsWithinSubtree(reachable);
    // Out of the accessibility tree, children and all, while the Library covers it.
    view->GetViewAccessibility().SetIsIgnored(!reachable);
    view->GetViewAccessibility().SetIsLeaf(!reachable);
  }
  // Focus wandering into the covered content comes back to the Library.
  auto* widget = region->GetWidget();
  auto* manager = widget ? widget->GetFocusManager() : nullptr;
  if (!reachable && manager && manager != focus_manager_) {
    if (focus_manager_) focus_manager_->RemoveFocusChangeListener(this);
    focus_manager_ = manager;
    focus_manager_->AddFocusChangeListener(this);
  } else if (reachable && focus_manager_) {
    focus_manager_->RemoveFocusChangeListener(this);
    focus_manager_ = nullptr;
  }
}

void AuxLibraryPager::OnDidChangeFocus(views::View*, views::View* focused_now) {
  auto* region = static_cast<VerticalTabStripRegionView*>(region_.view());
  if (!focused_now || !region || !Page() || !shown()) return;
  for (views::View* view : region->GetAuxSpaceContent()) {
    if (view && view->Contains(focused_now)) {
      FocusPage();
      return;
    }
  }
}

gfx::Rect AuxLibraryPager::LibraryBounds() const {
  const auto* region = static_cast<const VerticalTabStripRegionView*>(region_.view());
  if (!region) return gfx::Rect();
  gfx::Rect column;
  for (views::View* view : region->GetAuxSpaceContent())
    if (view && view->GetVisible() && !view->bounds().IsEmpty()) column.Union(view->bounds());
  if (column.IsEmpty()) column = region->GetLocalBounds();
  column.set_x(0);
  column.set_width(region->width());
  return column;
}

void AuxLibraryPager::StartFrames() {
  auto* region = region_.view();
  ui::Compositor* compositor = region && region->GetWidget() ? region->GetWidget()->GetCompositor() : nullptr;
  last_step_ = base::TimeTicks::Now();
  flight_limit_.Start(FROM_HERE, kFlightLimit, base::BindOnce(
      [](AuxLibraryPager* pager) { pager->Dispatch({LibrarySwipe::EventType::kSnap}); },
      base::Unretained(this)));
  if (!compositor) {
    // Nothing draws without a compositor, so there's nothing to animate: it
    // lands next, outside the transition that started it.
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE, base::BindOnce(
        [](base::WeakPtr<AuxLibraryPager> pager) {
          if (pager) pager->Dispatch({LibrarySwipe::EventType::kSnap});
        }, weak_factory_.GetWeakPtr()));
    return;
  }
  if (compositor_ != compositor) {
    if (compositor_) compositor_->RemoveAnimationObserver(this);
    compositor_ = compositor;
    compositor->AddAnimationObserver(this);
  }
  backstop_.Start(FROM_HERE, kBackstop,
                  base::BindRepeating(&AuxLibraryPager::BackstopStep, base::Unretained(this)));
}

void AuxLibraryPager::StopFrames() {
  backstop_.Stop();
  flight_limit_.Stop();
  if (ui::Compositor* compositor = std::exchange(compositor_, nullptr).get())
    compositor->RemoveAnimationObserver(this);
}

void AuxLibraryPager::Step() {
  const base::TimeTicks now = base::TimeTicks::Now();
  const double seconds = (now - last_step_).InSecondsF();
  last_step_ = now;
  Dispatch({LibrarySwipe::EventType::kFrame, seconds});
}

void AuxLibraryPager::BackstopStep() {
  if (base::TimeTicks::Now() - last_step_ >= kBackstop) Step();
}

void AuxLibraryPager::OnAnimationStep(base::TimeTicks) {
  Step();
}

void AuxLibraryPager::OnCompositingShuttingDown(ui::Compositor* compositor) {
  if (compositor != compositor_) return;
  // The window is going: land where the spring was headed.
  StopFrames();
  Dispatch({LibrarySwipe::EventType::kSnap});
}

void AuxLibraryPager::OnViewBoundsChanged(views::View*) {
  auto* region = region_.view();
  auto* page = Page();
  if (!region) return;
  swipe_.SetWidth(region->width());
  if (!page || !page->GetVisible()) return;
  page->SetBoundsRect(LibraryBounds());
  if (!moving()) Place(swipe_.position());
}

void AuxLibraryPager::OnWidgetActivationChanged(views::Widget*, bool active) {
  // A window put away or left mid-gesture never keeps the fingers' state.
  if (!active && tracking()) Interrupt();
}

void AuxLibraryPager::OnWidgetDestroying(views::Widget*) {
  StopFrames();
  if (focus_manager_) focus_manager_->RemoveFocusChangeListener(this);
  focus_manager_ = nullptr;
  widget_observation_.Reset();
}

bool CanShowAuxLibrary(BrowserWindowInterface& browser) {
  return SidebarInput(browser) || PanelOf(browser);
}

bool ShowAuxLibrary(BrowserWindowInterface& browser) {
  if (auto* panel = PanelOf(browser)) {
    panel->ShowAndFocusSearch();
    return true;
  }
  auto* input = SidebarInput(browser);
  return input && input->ShowLibrary();
}

bool ToggleAuxLibrary(BrowserWindowInterface& browser) {
  if (auto* panel = PanelOf(browser)) {
    panel->Toggle();
    return true;
  }
  auto* input = SidebarInput(browser);
  return input && input->ToggleLibrary();
}

bool IsAuxLibraryShown(BrowserWindowInterface& browser) {
  if (auto* panel = PanelOf(browser)) return panel->open();
  auto* input = SidebarInput(browser);
  return input && input->library_shown();
}
}  // namespace aux
