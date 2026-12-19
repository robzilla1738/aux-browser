// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_page_tint.h"
#include "chrome/browser/ui/aux_preview/aux_preview_controller.h"

#include "build/build_config.h"
#include "ui/gfx/color_utils.h"

#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include <memory>
#include <optional>
#include <string>
#include <algorithm>
#include "base/memory/raw_ptr.h"
#include "base/scoped_observation.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/stringprintf.h"
#include "base/strings/utf_string_conversions.h"
#include "base/supports_user_data.h"
#include "chrome/browser/aux/component_bootstrap.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/themes/theme_service.h"
#include "chrome/browser/themes/theme_service_factory.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_setup_window.h"
#include "chrome/browser/ui/views/frame/aux_tab_search_bubble.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/common/chrome_isolated_world_ids.h"
#include "chrome/common/webui_url_constants.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "content/public/browser/web_contents_user_data.h"
#include "content/public/common/url_constants.h"
#include "extensions/browser/process_manager.h"
#include "extensions/browser/process_manager_observer.h"
#include "ui/color/color_provider_key.h"
#include "ui/native_theme/native_theme.h"
#include "ui/views/widget/widget.h"
namespace aux {
namespace {
const char kTintOwnerKey[] = "aux.kPageTintOwner";

std::string Css(SkColor color) {
  return base::StringPrintf("'#%02X%02X%02X'", SkColorGetR(color),
                            SkColorGetG(color), SkColorGetB(color));
}

// Little Aux's empty native tab takes New Tab's window shade and mode.
std::u16string LittleAuxBlankScript(SkColor shade, bool dark, bool frosted) {
  return base::UTF8ToUTF16(R"((() => {
    const root = document.documentElement;
    root.style.background = )" + (frosted ? std::string("'transparent'") : Css(shade)) + R"(;
    root.style.colorScheme = ')" + (dark ? "dark" : "light") + R"(';
    if (document.body) document.body.style.background = 'transparent';
  })())");
}

// Resolve actual attachment, including guests embedded in a sidebar page.
BrowserWindowInterface* OwningWindow(content::WebContents* contents) {
  for (auto* page = contents; page; page = page->GetOuterWebContents()) {
    if (auto* browser = GetAuxProfileSearchBrowser(page))
      return browser;
    BrowserWindowInterface* found = nullptr;
    ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
        [&](BrowserWindowInterface* browser) {
          const auto* tabs = browser->GetTabStripModel();
          if (!tabs || tabs->GetIndexOfWebContents(page) == TabStripModel::kNoTab)
            return true;
          found = browser;
          return false;
        });
    if (found)
      return found;
    for (auto* widget = views::Widget::GetWidgetForNativeView(page->GetNativeView());
         widget; widget = widget->parent()) {
      if (auto* view =
              BrowserView::GetBrowserViewForNativeWindow(widget->GetNativeWindow())) {
        return view->browser();
      }
    }
  }
  return nullptr;
}

BrowserWindowInterface* WindowFor(content::WebContents* contents) {
  if (auto* window = OwningWindow(contents))
    return window;
  // The setup window paints its own shade in the profile's theme and mode
  // (aux_setup_window.mm, SetupSurface); its page takes the same, never a
  // browser window's Space, mode or theme tick.
  if (IsSetupWindowContents(*contents))
    return nullptr;
  // Standalone Aux UI can use its latest regular window's appearance.
  BrowserWindowInterface* found = nullptr;
  auto* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
  ForEachCurrentBrowserWindowInterfaceOrderedByActivation([&](BrowserWindowInterface* browser) {
    if (browser->GetProfile() != profile) return true;
    found = browser;
    return false;
  });
  return found;
}

#if BUILDFLAG(IS_MAC)
struct SelectionPalette {
  raw_ptr<Profile> profile = nullptr;
  std::optional<SkColor> light;
  std::optional<SkColor> dark;
};

SelectionPalette SelectionPaletteFor(BrowserWindowInterface* window) {
  auto* profile = window ? window->GetProfile() : nullptr;
  if (!profile || profile->IsOffTheRecord())
    return {};
  const std::string space =
      AuxOrganizationWindowController::ThemeSpaceIdFor(window);
  const SkColor light =
      aux_theme::GetPageAccent(profile, space, false).value_or(0xff2a2a2e);
  const SkColor dark =
      aux_theme::GetPageAccent(profile, space, true).value_or(0xffe8e8ec);
  return {profile, color_utils::AlphaBlend(light, SK_ColorWHITE, SkAlpha{0x4d}),
          color_utils::AlphaBlend(dark, SkColorSetRGB(0x1e, 0x1e, 0x20),
                                  SkAlpha{0x66})};
}

void ApplySelectionPalette(content::WebContents& contents,
                           const SelectionPalette& palette) {
  if (contents.GetBrowserContext() == palette.profile.get()) {
    contents.SetSelectionBackgroundColors(palette.light, palette.dark);
  } else {
    contents.SetSelectionBackgroundColors(std::nullopt, std::nullopt);
  }
}
#endif

// Puts the page in its window's light or dark mode and makes its surfaces the
// window's one theme shade: the page background, then cards, fills and borders
// as small steps of it toward the text. Runs in an isolated world, so the
// page's own scripts and CSP are untouched; clearing restores the page.
std::u16string Script(std::optional<SkColor> color, std::optional<SkColor> accent, bool dark,
                      bool glass, bool frosted, bool aura) {
  const std::string style =
      aux_theme::EffectiveWindowStyle() == aux_theme::WindowStyle::kStandard
          ? std::string("delete root.dataset.auxStyle;")
          : std::string("root.dataset.auxStyle = '") +
                aux_theme::WindowStyleName(aux_theme::EffectiveWindowStyle()) + "';";
  const std::string tint =
      color ? "{color:" + Css(*color) + ",accent:" + (accent ? Css(*accent) : "null") +
                  ",dark:" + (dark ? "true" : "false") +
                  // Over glass the page is the window's own surface, at the same
                  // opacity as the sidebar and edge (the gutter paints only around
                  // the card), so the three read as one even surface.
                  ",glass:" + base::NumberToString(glass ? aux_theme::GlassSurfaceOpacity() * 100 : 100) +
                  // Frosted: the page is the bare glass too, with nothing of its own behind its words.
                  ",frosted:" + (glass && frosted ? "true" : "false") +
                  // The window's Aura light: a page that is the window's own
                  // surface (New Tab) leaves its ground clear so the light runs
                  // on from the sidebar across it, painted once, behind it.
                  ",aura:" + (aura ? "true" : "false") + "}"
            : "null";
  return base::UTF8ToUTF16(R"((() => {
  const root = document.documentElement;
  )" + style + R"(
  globalThis.auxPageTint = )" + tint + R"(;
  if (!globalThis.auxApplyPageTint) {
    const names = ['--background', '--web-content-background', '--sidebar',
                   '--card', '--popover', '--muted', '--secondary', '--accent',
                   '--border', '--input', '--brand', '--brand-content',
                   '--surface-primary', '--surface-secondary', '--surface-tertiary'];
    globalThis.auxApplyPageTint = () => {
      const tint = globalThis.auxPageTint;
      if (!tint) {
        delete root.dataset.auxGlass;
        delete root.dataset.auxAura;
        if (globalThis.auxPageDark !== undefined) {
          root.classList.toggle('dark', globalThis.auxPageDark);
          root.classList.toggle('light', !globalThis.auxPageDark);
          root.style.colorScheme = globalThis.auxPageScheme;
          globalThis.auxPageDark = undefined;
        }
        for (const name of names) root.style.removeProperty(name);
        return;
      }
      if (globalThis.auxPageDark === undefined) {
        globalThis.auxPageDark = root.classList.contains('dark');
        globalThis.auxPageScheme = root.style.colorScheme;
      }
      root.classList.toggle('dark', tint.dark);
      root.classList.toggle('light', !tint.dark);
      // What the page floats its menus and dialogs over: 'glass' or 'frosted'
      // while the window shows through it, so they blur what is behind them
      // (styles/colors.css); absent on an opaque window.
      if (tint.glass < 100) root.dataset.auxGlass = tint.frosted === true ? 'frosted' : 'glass';
      else delete root.dataset.auxGlass;
      if (tint.aura === true) root.dataset.auxAura = '';
      else delete root.dataset.auxAura;
      // The page's own stored theme sets color-scheme too; left on the other
      // mode, Blink paints that mode's base under the translucent page (white
      // under a dark shade reads as mid-grey).
      root.style.colorScheme = tint.dark ? 'dark' : 'light';
      const ink = tint.dark ? 'white' : 'black';
      // Over glass the page shows what's behind the window, tinted by the shade,
      // so its fills, borders and raised surfaces are translucent steps of it:
      // they carry the same tint instead of sitting on it as opaque grey.
      const glass = tint.glass < 100;
      const step = share => glass ? `color-mix(in oklab, ${ink} ${share}%, transparent)`
                                  : `color-mix(in oklab, ${tint.color}, ${ink} ${share}%)`;
      // Raised surfaces lift toward the light in both modes.
      const lifted = tint.dark ? `color-mix(in oklab, ${tint.color}, ${ink} 6%)`
                               : `color-mix(in oklab, ${tint.color}, white 55%)`;
      const raised = glass ? `color-mix(in oklab, ${lifted} 88%, transparent)` : lifted;
      // In a frosted window a card is a faint pane of the same glass, and the
      // page's own sidebar is the glass itself. A popover is the raised shade,
      // and while the window shows through the page thins it further and blurs
      // what is under it (styles/colors.css, data-aux-glass).
      const frosted = glass && tint.frosted === true;
      const values = {
        '--background': tint.color,
        '--web-content-background': `color-mix(in oklab, ${tint.color} ${tint.glass}%, transparent)`,
        '--sidebar': frosted ? 'transparent' : tint.color, '--card': frosted ? step(5) : raised, '--popover': raised,
        '--muted': step(9), '--secondary': step(9), '--accent': step(12),
        '--border': step(16), '--input': step(16),
        '--brand': tint.accent, '--brand-content': tint.accent};
      // Composers, tool output and cards sit on the theme, not on pure white.
      values['--surface-primary'] = raised;
      values['--surface-secondary'] = `color-mix(in oklab, ${raised} 85%, transparent)`;
      values['--surface-tertiary'] = `color-mix(in oklab, ${raised} 55%, transparent)`;
      for (const name of names) {
        if (values[name]) root.style.setProperty(name, values[name]);
        else root.style.removeProperty(name);
      }
    };
    new MutationObserver(() => globalThis.auxApplyPageTint())
        .observe(root, {attributes: true, attributeFilter: ['class']});
  }
  globalThis.auxApplyPageTint();
})();)");
}

// Chromium's own pages, which take Aux's Space palette and light/dark mode
// through the shared --background/--surface-primary/--popover/--muted/--brand
// tokens instead of keeping Google's Material greys.
bool IsBuiltInPage(const GURL& url) {
  static constexpr std::string_view kHosts[] = {
      chrome::kChromeUIAboutHost,
      chrome::kChromeUIAccessibilityHost,
      "apps",
      chrome::kChromeUIBookmarksHost,
      "certificate-manager",
      "chrome-urls",
      chrome::kChromeUIComponentsHost,
      chrome::kChromeUICrashesHost,
      chrome::kChromeUICreditsHost,
      chrome::kChromeUIDownloadsHost,
      chrome::kChromeUIExtensionsHost,
      chrome::kChromeUIFlagsHost,
      chrome::kChromeUIHistoryHost,
      chrome::kChromeUIInspectHost,
      chrome::kChromeUIManagementHost,
      "password-manager",
      chrome::kChromeUIPolicyHost,
      chrome::kChromeUIPrintHost,
      chrome::kChromeUISettingsHost,
      "system",
      chrome::kChromeUIVersionHost};
  return url.SchemeIs(content::kChromeUIScheme) &&
         std::ranges::find(kHosts, url.host()) != std::end(kHosts);
}

// True while the window's surface shows an Aura light: a theme with light to
// show and contrast not raised. The surface runs behind a page that leaves its
// ground clear in every layout: the sidebar's surface with tabs in the
// sidebar, the page card's with tabs across the top
// (multi_contents_background_view.cc), see-through or not.
bool WindowHasAura(BrowserView* view, Profile* profile, std::string_view space, bool dark) {
  if (!view ||
      view->GetNativeTheme()->preferred_contrast() == ui::NativeTheme::PreferredContrast::kMore)
    return false;
  const auto backdrop = aux_theme::GetBackdrop(profile, space, dark);
  return backdrop && backdrop->colors.size() > 1;
}

void Apply(content::RenderFrameHost* frame, BrowserWindowInterface* known_window = nullptr) {
  // Every Agent document, including frames inside a page: the side panel's
  // content is one.
  auto* contents = content::WebContents::FromRenderFrameHost(frame);
  if (!contents || !frame->IsRenderFrameLive()) return;
  const GURL& url = frame->GetLastCommittedURL();
  auto* window = known_window ? known_window : WindowFor(contents);
  if (frame->IsInPrimaryMainFrame() && url == GURL("about:blank") &&
      aux::preview::GetKind(window) == aux::preview::Kind::kQuick) {
    auto* view = BrowserView::GetBrowserViewForBrowser(window);
    auto* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
    const std::string space =
        AuxOrganizationWindowController::ThemeSpaceIdFor(window);
    const bool dark = view && view->GetWidget()
        ? view->GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark
        : aux_theme::SpaceDark(profile, space);
    const SkColor shade = aux_theme::PagePanelShade(profile, space, dark);
    const bool frosted = aux_theme::FrostedWindow(view ? view->GetWidget() : nullptr);
    contents->SetPageBaseBackgroundColor(frosted ? SK_ColorTRANSPARENT : shade);
    frame->ExecuteJavaScriptInIsolatedWorld(LittleAuxBlankScript(shade, dark, frosted),
        base::NullCallback(), ISOLATED_WORLD_ID_CHROME_INTERNAL);
    return;
  }
  if (frame->IsInPrimaryMainFrame() && url.host() != kAgentExtensionId &&
      aux::preview::GetKind(window) == aux::preview::Kind::kQuick)
    contents->SetPageBaseBackgroundColor(std::nullopt);
  const bool built_in = frame->IsInPrimaryMainFrame() && IsBuiltInPage(url);
  if (!built_in && url.host() != kAgentExtensionId) return;
  auto* view = window ? BrowserView::GetBrowserViewForBrowser(window) : nullptr;
  if (!built_in && window && window->GetProfile()->IsOffTheRecord()) {
    // Spanning-mode Incognito surfaces (such as the Command Bar) keep their
    // window style (e.g. Capsule corners) without taking any regular Space's
    // color tint or light mode.
    frame->ExecuteJavaScriptInIsolatedWorld(
        Script(std::nullopt, std::nullopt, /*dark=*/true, /*glass=*/false,
               /*frosted=*/false, /*aura=*/false),
        base::NullCallback(), ISOLATED_WORLD_ID_CHROME_INTERNAL);
    return;
  }
  auto* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
  const std::string space =
      AuxOrganizationWindowController::ThemeSpaceIdFor(window);
  // The page follows its window's mode, so the shade and its text match.
  const bool dark = view && view->GetWidget()
      ? view->GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark
      : aux_theme::SpaceDark(profile, space);
  auto color = aux_theme::GetThemeColor(profile, space, dark);
  // With no Space color the window still has one surface, the frame's; the
  // page takes it too rather than keeping a palette of its own.
  // In Glass and Capsule the page takes the deeper frame's own shade, so the
  // page and its frame read as one surface, themed or not.
  if (aux_theme::GlassMaterial())
    color = aux_theme::PagePanelShade(profile, space, dark);
  if (!color && view && view->GetColorProvider())
    color = SkColorSetA(view->GetColorProvider()->GetColor(ui::kColorFrameActive), SK_AlphaOPAQUE);
  // A page outside any browser window (the setup window) has no frame to
  // read; it takes the default theme's shade in its mode, as its window
  // paints it. Left without one, the tint cleared and the page fell back to
  // the system's mode over a window drawn in the chosen one.
  if (!color && !view && !built_in)
    color = aux_theme::PagePanelShade(profile, space, dark);
  if (built_in && !color) return;
  // The page is see-through only while its window is: not in full screen,
  // where nothing is behind the window and the page, like the surface around
  // it, takes the shade at full strength.
  const views::Widget* const widget = view ? view->GetWidget() : nullptr;
  frame->ExecuteJavaScriptInIsolatedWorld(
      Script(color, aux_theme::GetPageAccent(profile, space, dark), dark,
             !built_in && aux_theme::GlassWindow(widget),
             aux_theme::FrostedWindow(widget),
             !built_in && WindowHasAura(view, profile, space, dark)),
      base::NullCallback(), ISOLATED_WORLD_ID_CHROME_INTERNAL);
}

// Tints one Agent page as soon as its document exists (before it paints in
// its own palette), and again for each frame once it's ready.
class PageTintObserver final : public content::WebContentsObserver,
                               public content::WebContentsUserData<PageTintObserver> {
 public:
  void PrimaryMainDocumentElementAvailable() override {
    RefreshAuxPageSelectionTint(*web_contents(), OwningWindow(web_contents()));
    Apply(web_contents()->GetPrimaryMainFrame());
  }
  void DOMContentLoaded(content::RenderFrameHost* frame) override { Apply(frame); }
  void DidFinishNavigation(content::NavigationHandle* navigation) override {
    // A warmed New Tab already fired DOMContentLoaded in its old window scope.
    if (navigation->HasCommitted() && navigation->IsPrerenderedPageActivation()) {
      RefreshAuxPageSelectionTint(*web_contents(), OwningWindow(web_contents()));
      Apply(navigation->GetRenderFrameHost());
    }
  }
 private:
  friend WebContentsUserData;
  explicit PageTintObserver(content::WebContents* contents)
      : content::WebContentsObserver(contents), WebContentsUserData(*contents) {}
  WEB_CONTENTS_USER_DATA_KEY_DECL();
};
WEB_CONTENTS_USER_DATA_KEY_IMPL(PageTintObserver);

// Per profile: watches for new Agent frames so each page gets its observer.
class TintOwner final : public base::SupportsUserData::Data,
                        public extensions::ProcessManagerObserver {
 public:
  explicit TintOwner(Profile* profile) : profile_(profile) {
    if (auto* manager = extensions::ProcessManager::Get(profile))
      observation_.Observe(manager);
  }
  void OnExtensionFrameRegistered(const std::string& extension_id,
                                  content::RenderFrameHost* frame) override {
    if (extension_id != kAgentExtensionId) return;
    if (auto* contents = content::WebContents::FromRenderFrameHost(frame))
      PageTintObserver::CreateForWebContents(contents);
  }
  void OnProcessManagerShutdown(extensions::ProcessManager*) override {
    observation_.Reset();
  }
  // Only `window`'s pages: each window's theme tick covers its own.
  void Refresh(BrowserWindowInterface& window) {
#if BUILDFLAG(IS_MAC)
    const auto palette = SelectionPaletteFor(&window);
#endif
    if (auto* manager = extensions::ProcessManager::Get(profile_)) {
      for (auto* frame : manager->GetRenderFrameHostsForExtension(kAgentExtensionId)) {
        auto* contents = content::WebContents::FromRenderFrameHost(frame);
        if (!contents || WindowFor(contents) != &window)
          continue;
#if BUILDFLAG(IS_MAC)
        if (OwningWindow(contents) == &window)
          ApplySelectionPalette(*contents, palette);
#endif
        PageTintObserver::CreateForWebContents(contents);
        Apply(frame, &window);
      }
    }
    if (auto* tabs = window.GetTabStripModel()) {
      for (int i = 0; i < tabs->count(); ++i) {
        auto* contents = tabs->GetWebContentsAt(i);
#if BUILDFLAG(IS_MAC)
        ApplySelectionPalette(*contents, palette);
#endif
        if (IsBuiltInPage(contents->GetLastCommittedURL()) ||
            (contents->GetLastCommittedURL() == GURL("about:blank") &&
             aux::preview::GetKind(&window) == aux::preview::Kind::kQuick)) {
          Apply(contents->GetPrimaryMainFrame(), &window);
        }
      }
    }
  }
 private:
  const raw_ptr<Profile> profile_;
  base::ScopedObservation<extensions::ProcessManager, extensions::ProcessManagerObserver>
      observation_{this};
};
TintOwner& OwnerFor(Profile& profile) {
  auto* owner = static_cast<TintOwner*>(profile.GetUserData(&kTintOwnerKey));
  if (!owner) {
    auto data = std::make_unique<TintOwner>(&profile);
    owner = data.get();
    profile.SetUserData(&kTintOwnerKey, std::move(data));
  }
  return *owner;
}
}  // namespace

bool WindowShowsAura(BrowserView& view) {
  const std::string space =
      AuxOrganizationWindowController::ThemeSpaceIdFor(view.browser());
  const bool dark = view.GetWidget()
      ? view.GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark
      : aux_theme::SpaceDark(view.GetProfile(), space);
  return WindowHasAura(&view, view.GetProfile(), space, dark);
}

void AttachPageTint(content::WebContents& contents) {
  if (!Profile::FromBrowserContext(contents.GetBrowserContext())->IsOffTheRecord())
    PageTintObserver::CreateForWebContents(&contents);
}

void RefreshAuxPageTints(BrowserWindowInterface& window) {
  auto* profile = window.GetProfile();
  if (!profile || profile->IsOffTheRecord()) return;
  OwnerFor(*profile).Refresh(window);
}

void RefreshAuxPageSelectionTint(content::WebContents& contents,
                                 BrowserWindowInterface* window) {
#if BUILDFLAG(IS_MAC)
  ApplySelectionPalette(contents, SelectionPaletteFor(window));
#endif
}

void RefreshAuxPageTints(content::WebContents& contents) {
  auto* profile = Profile::FromBrowserContext(contents.GetBrowserContext());
  if (!profile || profile->IsOffTheRecord()) return;
  OwnerFor(*profile);
  PageTintObserver::CreateForWebContents(&contents);
  RefreshAuxPageSelectionTint(contents, OwningWindow(&contents));
  Apply(contents.GetPrimaryMainFrame());
}
}  // namespace aux
