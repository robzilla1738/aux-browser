// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_developer_bar.h"

#include <algorithm>
#include <array>
#include <utility>

#include "base/containers/span.h"
#include "base/functional/bind.h"
#include "base/memory/raw_ref.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/app/chrome_command_ids.h"
#include "chrome/app/vector_icons/vector_icons.h"
#include "chrome/browser/devtools/devtools_toggle_action.h"
#include "chrome/browser/devtools/devtools_window.h"
#include "chrome/browser/extensions/api/aux_browser_preferences/aux_element_picker_event.h"
#include "chrome/browser/extensions/api/debugger/debugger_api.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/aux_feature_commands.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/color/chrome_color_id.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_capture.h"
#include "chrome/browser/ui/views/frame/aux_element_pick.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/contents_web_view.h"
#include "chrome/grit/generated_resources.h"
#include "components/prefs/pref_service.h"
#include "components/prefs/scoped_user_pref_update.h"
#include "components/tabs/public/tab_interface.h"
#include "components/url_formatter/url_formatter.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/web_contents.h"
#include "net/base/url_util.h"
#include "ui/base/clipboard/scoped_clipboard_writer.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/menu_source_utils.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/base/models/simple_combobox_model.h"
#include "ui/compositor/layer.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/border.h"
#include "ui/views/controls/button/image_button.h"
#include "ui/views/controls/button/image_button_factory.h"
#include "ui/views/controls/button/label_button.h"
#include "ui/views/controls/combobox/combobox.h"
#include "ui/views/controls/focus_ring.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/label.h"
#include "chrome/browser/ui/views/frame/aux_action_menu.h"
#include "ui/views/layout/flex_layout.h"
#include "ui/views/view_class_properties.h"
#include "url/origin.h"

namespace aux {
namespace {

// Registered alongside Aux's site preferences in browser_prefs.cc.
constexpr char kSites[] = "aux.developer_tools.sites";
constexpr char kPinned[] = "aux.developer_tools.actions";
constexpr int kButton = 24;
constexpr int kPitch = kButton + 2;

#include "chrome/browser/ui/views/frame/aux_developer_bar_icons.inc"

enum Action {
  kInspect,
  kConsole,
  kNetwork,
  kPick,
  kCapture,
  kPreview,
  kServer,
  kTerminal,
  kProject,
  kFramed,
  kCopy,
  kTools,
  kReload,
  kRecord,
  kVisible,
  kFullPage,
  kCopyOrigin,
  kCopyPath,
  kCustomize,
  kReset,
  kHide,
  kReorder,
  kPinFirst,
  kMoveFirst = kPinFirst + kCopy,
};

struct Tool {
  const char* key;
  int title;
  raw_ref<const gfx::VectorIcon> icon;
  int shortcut;
};

const std::array<Tool, kCopy> kToolsById = {{
    {"inspect", IDS_AUX_DEV_INSPECT, raw_ref(kDevInspectIcon),
     IDC_DEV_TOOLS_INSPECT},
    {"console", IDS_AUX_JAVASCRIPT_CONSOLE, raw_ref(kDevConsoleIcon),
     IDC_DEV_TOOLS_CONSOLE},
    {"network", IDS_AUX_DEV_NETWORK, raw_ref(kDevNetworkIcon),
     kAuxNetworkPanel},
    {"pick", IDS_AUX_DEV_PICK, raw_ref(kAuxChatBubbleIcon), kAuxPickForChat},
    {"capture", IDS_AUX_SITE_SCREENSHOT, raw_ref(kAuxScreenshotIcon),
     kAuxTakeScreenshot},
    {"preview", IDS_AUX_DEV_PREVIEW, raw_ref(kDevPreviewIcon), kAuxDevPreview},
    {"server", IDS_AUX_DEV_SERVER, raw_ref(kDevServerIcon), kAuxDevServer},
    {"terminal", IDS_AUX_DEV_TERMINAL, raw_ref(kDevTerminalIcon),
     kAuxDevTerminal},
    {"project", IDS_AUX_DEV_PROJECT, raw_ref(kDevProjectIcon), kAuxDevProject},
    {"framed", IDS_AUX_DEV_FRAMED, raw_ref(kDevFramedIcon), kAuxDevFramed},
}};

std::vector<int> Pinned(const PrefService& prefs) {
  if (!prefs.GetUserPrefValue(kPinned)) {
    return {kInspect, kConsole, kNetwork, kPick, kCapture};
  }
  std::vector<int> actions;
  for (const auto& entry : prefs.GetList(kPinned)) {
    for (size_t i = 0; i < std::size(kToolsById); ++i) {
      if (entry.is_string() && entry.GetString() == kToolsById[i].key &&
          !std::ranges::contains(actions, static_cast<int>(i))) {
        actions.push_back(i);
      }
    }
  }
  return actions;
}

std::string Site(const GURL& url) {
  return url::Origin::Create(url).Serialize();
}

void SetChoice(PrefService* prefs, const std::string& site, size_t choice) {
  ScopedDictPrefUpdate update(prefs, kSites);
  if (choice == 0) {
    update->Remove(site);
  } else {
    update->Set(site, choice == 1);
  }
}

void OpenPanel(content::WebContents& page, const DevToolsToggleAction& action) {
  DevToolsWindow::OpenDevToolsWindow(
      &page, action, DevToolsOpenedByAction::kPinnedToolbarButton);
}

}  // namespace

void RunDeveloperAction(content::WebContents& page, int command) {
  switch (command) {
    case kAuxNetworkPanel:
      return OpenPanel(page, DevToolsToggleAction::ShowNetworkPanel());
    case kAuxPickForChat:
      return PickElementIn(page);
    case kAuxDevPreview: {
      // The project Preview bridge only accepts localPreviewAddress URLs.
      // Every other page can resize in its own DevTools session.
      const GURL& url = page.GetLastCommittedURL();
      const auto host = url.host();
      const bool project_preview =
          !url.has_username() && !url.has_password() &&
          (host == "localhost" || host == "127.0.0.1" || host == "[::1]");
      if (!project_preview || extensions::IsAuxAgentDebugging(page) ||
          DevToolsWindow::GetInstanceForInspectedWebContents(&page)) {
        return OpenPanel(page, DevToolsToggleAction::ToggleDeviceMode());
      }
      return RunPageAction(page, ElementPickerOp::kPreview);
    }
    case kAuxDevRecord:
      return OpenPanel(page, DevToolsToggleAction::RecordAndReload());
    case kAuxDevVisible:
      return CaptureAuxPage(page, PageCapture::kVisible);
    case kAuxDevFull:
      return CaptureAuxPage(page, PageCapture::kFullPage);
    case kAuxDevOrigin:
    case kAuxDevPath: {
      const GURL& url = page.GetLastCommittedURL();
      const auto text = command == kAuxDevOrigin
                            ? Site(url)
                            : url.PathForRequest() +
                                  (url.has_ref() ? "#" + url.GetRef() : "");
      ui::ScopedClipboardWriter(ui::ClipboardBuffer::kCopyPaste)
          .WriteText(base::UTF8ToUTF16(text));
      return;
    }
    case kAuxDevServer:
      return RunPageAction(page, ElementPickerOp::kServer);
    case kAuxDevTerminal:
      return RunPageAction(page, ElementPickerOp::kTerminal);
    case kAuxDevProject:
      return RunPageAction(page, ElementPickerOp::kProject);
    case kAuxDevFramed:
      return CaptureAuxPage(page, PageCapture::kFramed);
  }
}

std::unique_ptr<views::View> CreateDeveloperSiteRow(
    content::WebContents& page) {
  const GURL& url = page.GetLastCommittedURL();
  if (!url.SchemeIsHTTPOrHTTPS()) {
    return nullptr;
  }
  auto* prefs =
      Profile::FromBrowserContext(page.GetBrowserContext())->GetPrefs();
  const std::string site = Site(url);
  auto row = std::make_unique<views::View>();
  // Keep translated choices and the title readable in the narrow popover.
  row->SetLayoutManager(std::make_unique<views::FlexLayout>())
      ->SetOrientation(views::LayoutOrientation::kVertical)
      .SetCrossAxisAlignment(views::LayoutAlignment::kStretch)
      .SetInteriorMargin(gfx::Insets::VH(3, 0));
  const auto title = l10n_util::GetStringUTF16(IDS_AUX_DEV_SITE);
  auto* label = row->AddChildView(std::make_unique<views::Label>(title));
  label->SetSubpixelRenderingEnabled(false);
  label->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  label->SetMultiLine(true);
  label->SetTooltipText(base::UTF8ToUTF16(site));
  label->SetProperty(views::kMarginsKey, gfx::Insets().set_bottom(5));
  std::vector<ui::SimpleComboboxModel::Item> choices;
  for (int id : {IDS_AUX_DEV_AUTO, IDS_AUX_DEV_ALWAYS, IDS_AUX_DEV_HIDE}) {
    choices.emplace_back(l10n_util::GetStringUTF16(id));
  }
  auto* box = row->AddChildView(std::make_unique<views::Combobox>(
      std::make_unique<ui::SimpleComboboxModel>(std::move(choices))));
  box->GetViewAccessibility().SetName(title);
  const auto current = prefs->GetDict(kSites).FindBool(site);
  box->SetSelectedIndex(!current ? 0 : *current ? 1 : 2);
  box->SetCallback(base::BindRepeating(
      [](PrefService* prefs, const std::string& site, views::Combobox* box) {
        if (auto choice = box->GetSelectedIndex()) {
          SetChoice(prefs, site, *choice);
        }
      },
      base::Unretained(prefs), site, base::Unretained(box)));
  return row;
}

DeveloperBar::DeveloperBar(ContentsWebView* pane) : pane_(pane != nullptr) {
  SetVisible(false);
  if (!pane) {
    return;
  }
  attached_ = pane->AddWebContentsAttachedCallback(base::BindRepeating(
      [](DeveloperBar* bar, views::WebView* view) {
        bar->BindPage(view->web_contents());
      },
      base::Unretained(this)));
  detached_ = pane->AddWebContentsDetachedCallback(base::BindRepeating(
      [](DeveloperBar* bar, views::WebView*) { bar->BindPage(nullptr); },
      base::Unretained(this)));
  BindPage(pane->web_contents());
}

DeveloperBar::~DeveloperBar() = default;

PrefService* DeveloperBar::Prefs() const {
  return Profile::FromBrowserContext(web_contents()->GetBrowserContext())
      ->GetPrefs();
}

void DeveloperBar::BindPage(content::WebContents* page) {
  if (page == web_contents()) {
    return;
  }
  preferences_.Reset();
  Observe(page);
  if (page) {
    preferences_.Init(Prefs());
    for (const auto* key : {kSites, kPinned}) {
      preferences_.Add(key, base::BindRepeating(&DeveloperBar::Refresh,
                                                base::Unretained(this)));
    }
  }
  Refresh();
}

void DeveloperBar::WebContentsDestroyed() {
  BindPage(nullptr);
}

void DeveloperBar::DidFinishNavigation(content::NavigationHandle* navigation) {
  if (navigation->IsInPrimaryMainFrame() && navigation->HasCommitted()) {
    Refresh();
  }
}

void DeveloperBar::DidToggleFullscreenModeForTab(bool, bool) {
  if (parent()) {
    parent()->InvalidateLayout();
  }
}

std::u16string DeveloperBar::FullAddress() const {
  return url_formatter::FormatUrl(web_contents()->GetLastCommittedURL(),
                                  url_formatter::kFormatUrlOmitUsernamePassword,
                                  base::UnescapeRule::SPACES, nullptr, nullptr,
                                  nullptr);
}

void DeveloperBar::Refresh() {
  if (runner_) {
    runner_->Cancel();
  }
  bool visible = false;
  if (web_contents()) {
    const auto& url = web_contents()->GetLastCommittedURL();
    if (url.SchemeIsHTTPOrHTTPS()) {
      visible = Prefs()->GetDict(kSites).FindBool(Site(url)).value_or(
          net::IsLocalhost(url));
    }
  }
  if (!visible && !tools_enabled_) {
    return;
  }
  tools_enabled_ = visible;
  if (tools_enabled_) {
    if (!more_) {
      BuildControls();
    }
    auto next = Pinned(*Prefs());
    if (next != pinned_) {
      pinned_ = std::move(next);
      // Keep keyboard navigation and VoiceOver in visual order after a move.
      size_t slot = address_ ? 1 : 0;
      for (int id : pinned_) {
        ReorderChildView(actions_[id], slot++);
      }
    }
    if (address_) {
      const auto address = FullAddress();
      address_->SetText(address);
      address_->SetTooltipText(address);
    }
  }
  InvalidateLayout();
  if (parent()) {
    parent()->InvalidateLayout();
  }
}

bool DeveloperBar::UpdateOmnibox(content::WebContents* page,
                                 int available_width) {
  BindPage(page);
  SetVisible(tools_enabled_ && available_width >= kPitch);
  if (GetVisible()) {
    const int count = static_cast<int>(pinned_.size()) + 1;
    SetPreferredSize(
        gfx::Size(std::min(available_width / kPitch, count) * kPitch, kButton));
  }
  return tools_enabled_;
}

bool DeveloperBar::ShowInPane() const {
  return tools_enabled_ && web_contents() && !web_contents()->IsFullscreen();
}

void DeveloperBar::BuildControls() {
  if (pane_) {
    // The page and pane outline are composited separately on macOS. Keep
    // the header above the native surface even when no button is hovered.
    SetPaintToLayer();
    layer()->SetFillsBoundsOpaquely(false);
    address_ = AddChildView(std::make_unique<views::LabelButton>(
        base::BindRepeating(&DeveloperBar::FocusAddress,
                            base::Unretained(this)),
        std::u16string()));
    // The pane header is painted over the translucent Space surface.
    address_->SetTextSubpixelRenderingEnabled(false);
    address_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    address_->SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, 6)));
    address_->SetEnabledTextColors(kColorToolbarButtonIcon);
    address_->SetElideBehavior(gfx::ELIDE_TAIL);
    address_->SetFocusBehavior(FocusBehavior::ALWAYS);
  }
  auto add = [&](views::Button::PressedCallback action,
                 const gfx::VectorIcon& icon, int title,
                 std::optional<int> shortcut) {
    auto* button = AddChildView(views::CreateVectorImageButtonWithNativeTheme(
        std::move(action), icon, 16,
        pane_ ? kColorToolbarButtonIcon : kColorOmniboxText));
    button->SetFocusBehavior(FocusBehavior::ALWAYS);
    button->SetPreferredSize(gfx::Size(kButton, kButton));
    button->SetAccessibleName(l10n_util::GetStringUTF16(title));
    ShortcutTip::Install(*button, l10n_util::GetStringUTF16(title), shortcut);
    views::InstallRoundRectHighlightPathGenerator(button, gfx::Insets(), 6);
    views::FocusRing::Install(button);
    return button;
  };
  for (size_t i = 0; i < std::size(kToolsById); ++i) {
    const auto& tool = kToolsById[i];
    actions_.push_back(
        add(base::BindRepeating(&DeveloperBar::Invoke, base::Unretained(this),
                                static_cast<int>(i)),
            *tool.icon, tool.title, tool.shortcut));
  }
  more_ =
      add(base::BindRepeating(&DeveloperBar::OpenMenu, base::Unretained(this)),
          kDevMoreIcon, IDS_SETTINGS_MORE_ACTIONS, std::nullopt);
  UpdateInk();
}

void DeveloperBar::OnThemeChanged() {
  views::View::OnThemeChanged();
  UpdateInk();
}

void DeveloperBar::UpdateInk() {
  if (!more_ || !GetWidget()) {
    return;
  }
  const SkColor ink = SidebarInk(
      *this, GetColorProvider()->GetColor(pane_ ? kColorToolbarButtonIcon
                                                : kColorOmniboxText));
  if (address_) {
    address_->SetEnabledTextColors(ink);
  }
  for (size_t i = 0; i < actions_.size(); ++i) {
    actions_[i]->SetImageModel(
        views::Button::STATE_NORMAL,
        ui::ImageModel::FromVectorIcon(*kToolsById[i].icon, ink, 16));
  }
  more_->SetImageModel(views::Button::STATE_NORMAL,
                       ui::ImageModel::FromVectorIcon(kDevMoreIcon, ink, 16));
}

void DeveloperBar::Layout(PassKey) {
  if (!more_) {
    return;
  }
  const int inset = pane_ ? 6 : 0;
  const int available = std::max(0, width() - inset * 2 - (pane_ ? 115 : 0));
  const int count = std::min(static_cast<int>(pinned_.size()),
                             std::max(0, available / kPitch - 1));
  const int top = (height() - kButton) / 2;
  int x = std::max(0, width() - inset - (count + 1) * kPitch);
  if (address_) {
    address_->SetBounds(inset, top, std::max(0, x - inset), kButton);
  }
  const auto visible = base::span(pinned_).first(static_cast<size_t>(count));
  for (int id = 0; id < static_cast<int>(actions_.size()); ++id) {
    actions_[id]->SetVisible(std::ranges::contains(visible, id));
  }
  for (int i = 0; i < count; ++i) {
    auto* button = actions_[pinned_[i]].get();
    button->SetBounds(x, top, kButton, kButton);
    x += kPitch;
  }
  more_->SetBounds(x, top, kButton, kButton);
}

void DeveloperBar::FocusAddress() {
  if (!web_contents()) {
    return;
  }
  auto* tab = tabs::TabInterface::MaybeGetFromContents(web_contents());
  auto* browser = tab ? tab->GetBrowserWindowInterface() : nullptr;
  if (!browser) {
    return;
  }
  auto* strip = browser->GetTabStripModel();
  const int index = strip->GetIndexOfWebContents(web_contents());
  auto* view = BrowserView::GetBrowserViewForBrowser(browser);
  if (!view || index < 0) {
    return;
  }
  if (strip->active_index() != index) {
    strip->ActivateTabAt(index);
  }
  view->SetFocusToLocationBar(true);
}

void DeveloperBar::Invoke(int command) {
  if (!tools_enabled_ || !web_contents()) {
    return;
  }
  auto& page = *web_contents();
  switch (command) {
    case kInspect:
      return OpenPanel(page, DevToolsToggleAction::Inspect());
    case kConsole:
      return OpenPanel(page, DevToolsToggleAction::ShowConsolePanel());
    case kNetwork:
    case kPick:
    case kPreview:
    case kServer:
    case kTerminal:
    case kProject:
    case kFramed:
      return RunDeveloperAction(page, kToolsById[command].shortcut);
    case kTools:
      return OpenPanel(page, DevToolsToggleAction::Show());
    case kReload:
      return page.GetController().Reload(content::ReloadType::BYPASSING_CACHE,
                                         true);
    case kCapture:
      StartAuxCapture(page);
      break;
    case kVisible:
      return CaptureAuxPage(page, PageCapture::kVisible);
    case kFullPage:
      return CaptureAuxPage(page, PageCapture::kFullPage);
    case kRecord:
      return RunDeveloperAction(page, kAuxDevRecord);
    case kCopyOrigin:
      return RunDeveloperAction(page, kAuxDevOrigin);
    case kCopyPath:
      return RunDeveloperAction(page, kAuxDevPath);
    case kCopy: {
      GURL::Replacements clear;
      clear.ClearUsername();
      clear.ClearPassword();
      const auto url = page.GetLastCommittedURL().ReplaceComponents(clear);
      ui::ScopedClipboardWriter(ui::ClipboardBuffer::kCopyPaste)
          .WriteText(base::UTF8ToUTF16(url.spec()));
      break;
    }
    case kHide:
      SetChoice(Prefs(), Site(page.GetLastCommittedURL()), 2);
      break;
    case kReset:
      Prefs()->ClearPref(kPinned);
      break;
  }
}

void DeveloperBar::OpenMenu(const ui::Event& event) {
  if (!tools_enabled_ || !web_contents()) {
    return;
  }
  runner_.reset();
  menu_.Clear();
  customize_.Clear();
  first_.Clear();
  for (int id = 0; id < static_cast<int>(std::size(kToolsById)); ++id) {
    if (!actions_[id]->GetVisible() && id != kFramed) {
      menu_.AddItemWithStringId(id, kToolsById[id].title);
    }
    customize_.AddCheckItemWithStringId(kPinFirst + id, kToolsById[id].title);
  }
  customize_.AddSeparator(ui::NORMAL_SEPARATOR);
  if (pinned_.size() > 1) {
    for (int id : pinned_) {
      if (id != pinned_.front()) {
        first_.AddItemWithStringId(kMoveFirst + id, kToolsById[id].title);
      }
    }
    customize_.AddSubMenuWithStringId(kReorder, IDS_AUX_DEV_FIRST, &first_);
  }
  customize_.AddItemWithStringId(kReset, IDS_SETTINGS_RESET_TO_DEFAULT);
  menu_.AddItemWithStringId(kTools, IDS_AUX_DEVELOPER_TOOLS);
  menu_.AddItemWithStringId(kRecord, IDS_AUX_DEV_RECORD);
  menu_.AddItemWithStringId(kReload, IDS_RELOAD_BYPASSING_CACHE_MENU_MAC);
  menu_.AddSeparator(ui::NORMAL_SEPARATOR);
  if (!actions_[kFramed]->GetVisible()) {
    menu_.AddItemWithStringId(kFramed, IDS_AUX_DEV_FRAMED);
  }
  menu_.AddItemWithStringId(kVisible, IDS_AUX_CAPTURE_VISIBLE);
  menu_.AddItemWithStringId(kFullPage, IDS_AUX_CAPTURE_FULL_PAGE);
  menu_.AddSeparator(ui::NORMAL_SEPARATOR);
  menu_.AddItemWithStringId(kCopy, IDS_AUX_MENU_COPY_URL);
  menu_.AddItemWithStringId(kCopyOrigin, IDS_AUX_DEV_ORIGIN);
  menu_.AddItemWithStringId(kCopyPath, IDS_AUX_DEV_PATH);
  menu_.AddSeparator(ui::NORMAL_SEPARATOR);
  menu_.AddSubMenuWithStringId(kCustomize, IDS_SETTINGS_CUSTOMIZE_TOOLBAR,
                               &customize_);
  menu_.AddItemWithStringId(kHide, IDS_AUX_DEV_HIDE);
  runner_ = std::make_unique<ActionMenu>(&menu_);
  runner_->Run(GetWidget(), more_->GetBoundsInScreen(), ui::GetMenuSourceTypeForEvent(event));
}

bool DeveloperBar::IsCommandIdChecked(int command) const {
  return command >= kPinFirst &&
         std::ranges::contains(pinned_, command - kPinFirst);
}

void DeveloperBar::ExecuteCommand(int command, int) {
  if (!tools_enabled_ || !web_contents()) {
    return;
  }
  if (command < kPinFirst) {
    return Invoke(command);
  }
  auto actions = pinned_;
  if (command >= kMoveFirst) {
    const int id = command - kMoveFirst;
    if (!std::erase(actions, id)) {
      return;
    }
    actions.insert(actions.begin(), id);
  } else if (!std::erase(actions, command - kPinFirst)) {
    actions.push_back(command - kPinFirst);
  }
  base::ListValue list;
  for (int id : actions) {
    list.Append(kToolsById[id].key);
  }
  Prefs()->SetList(kPinned, std::move(list));
}

BEGIN_METADATA(DeveloperBar)
END_METADATA

}  // namespace aux
