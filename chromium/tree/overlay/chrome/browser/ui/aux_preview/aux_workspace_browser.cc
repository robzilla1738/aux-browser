// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/aux_preview/aux_workspace_browser.h"

#include <algorithm>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/bind_post_task.h"
#include "base/task/sequenced_task_runner.h"
#include "base/unguessable_token.h"
#include "base/uuid.h"
#include "build/build_config.h"
#include "chrome/app/chrome_command_ids.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "chrome/browser/content_settings/page_specific_content_settings_delegate.h"
#include "chrome/browser/file_select_helper.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/search_engines/template_url_service_factory.h"
#include "chrome/browser/ui/browser_web_contents_delegate/browser_web_contents_delegate.h"
#include "chrome/browser/ui/find_bar/find_bar_controller.h"
#include "chrome/browser/ui/find_bar/find_bar_state.h"
#include "chrome/browser/ui/prefs/prefs_tab_helper.h"
#include "chrome/browser/ui/webui/webui_embedding_context.h"
#include "chrome/common/pref_names.h"
#include "components/content_settings/browser/page_specific_content_settings.h"
#include "components/input/native_web_keyboard_event.h"
#include "components/javascript_dialogs/tab_modal_dialog_manager.h"
#include "components/permissions/permission_request_manager.h"
#include "components/prefs/pref_service.h"
#include "components/search_engines/template_url_service.h"
#include "components/surface_embed/browser/surface_embed_handle.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/document_user_data.h"
#include "content/public/browser/embedded_before_unload.h"
#include "content/public/browser/fullscreen_types.h"
#include "content/public/browser/keyboard_event_processing_result.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/page_navigator.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_process_host.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/weak_document_ptr.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_delegate.h"
#include "content/public/browser/web_contents_observer.h"
#include "content/public/browser/web_contents_user_data.h"
#include "extensions/browser/event_router.h"
#include "extensions/browser/extension_event_histogram_value.h"
#include "ui/base/window_open_disposition.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/geometry/rect.h"
#include "url/url_constants.h"

namespace aux {
namespace {

class WorkspaceGuests : public content::DocumentUserData<WorkspaceGuests> {
 public:
  ~WorkspaceGuests() override;
  std::map<std::string, std::unique_ptr<content::WebContents>> tabs;

 private:
  friend class content::DocumentUserData<WorkspaceGuests>;
  explicit WorkspaceGuests(content::RenderFrameHost* frame);

  bool NeedsBeforeUnload() const;
  void ConfirmBeforeUnload(base::OnceCallback<void(bool)> reply);
  void ContinueBeforeUnload(content::WeakDocumentPtr approved, bool proceed);

  base::OnceCallback<void(bool)> before_unload_reply_;
  std::vector<content::WeakDocumentPtr> approved_documents_;
  base::WeakPtrFactory<WorkspaceGuests> weak_factory_{this};
  DOCUMENT_USER_DATA_KEY_DECL();
};
DOCUMENT_USER_DATA_KEY_IMPL(WorkspaceGuests);

void NotifyOwner(content::RenderFrameHost* owner,
                 std::string_view id,
                 std::string_view action,
                 base::DictValue state = {}) {
  auto* context = owner->GetBrowserContext();
  auto* router = extensions::EventRouter::Get(context);
  if (!router) {
    return;
  }
  auto row = base::DictValue().Set("id", id).Set("action", action);
  if (!state.empty()) {
    row.Set("state", base::Value(std::move(state)));
  }
  base::ListValue args;
  args.Append(std::move(row));
  auto event = std::make_unique<extensions::Event>(
      extensions::events::AUXBROWSERPREFERENCES_ONWORKSPACEBROWSERACTION,
      "auxBrowserPreferences.onWorkspaceBrowserAction",
      base::MakeRefCounted<extensions::EventArgs>(std::move(args)), context);
  event->restrict_to_dispatch_target =
      extensions::Event::DispatchTarget{owner->GetProcess()->GetID()};
  router->DispatchEventToExtension(kAgentExtensionId, std::move(event));
}

base::DictValue WorkspaceState(content::WebContents* guest, bool closing) {
  auto* handle = surface_embed::SurfaceEmbedHandle::FromWebContents(guest);
  return base::DictValue()
      .Set("guestId", handle ? handle->id().ToString() : std::string())
      .Set("url", guest->GetVisibleURL().spec())
      .Set("title", base::UTF16ToUTF8(guest->GetTitle()))
      .Set("back", guest->GetController().CanGoBack())
      .Set("forward", guest->GetController().CanGoForward())
      .Set("loading", guest->IsLoading())
      .Set("crashed", guest->IsCrashed())
      .Set("fullscreen", guest->IsFullscreen())
      .Set("closing", closing)
      .Set("stateEvents", true);
}

class Guest : public content::WebContentsUserData<Guest>,
              public content::WebContentsObserver,
              public content::WebContentsDelegate {
 public:
  ~Guest() override { CompleteOwnerBeforeUnload(true); }

  bool OwnedBy(content::RenderFrameHost* frame) const {
    return frame && owner_.AsRenderFrameHostIfValid() == frame;
  }

  void FocusAddress() {
    if (auto* owner = owner_.AsRenderFrameHostIfValid()) {
      NotifyOwner(owner, id_, "focusAddress");
    }
  }

  bool IsClosing() const { return closing_; }

  bool NeedsOwnerBeforeUnload() const {
    return closing_ || web_contents()->NeedToFireBeforeUnload();
  }

  void ConfirmOwnerBeforeUnload(base::OnceCallback<void(bool)> callback) {
    CHECK(!owner_before_unload_reply_);
    owner_before_unload_reply_ = std::move(callback);
    if (closing_) {
      // The explicit guest close already owns the renderer's confirmation.
      return;
    }
    owner_before_unload_invocation_ = base::UnguessableToken::Create();
    if (!web_contents()->DispatchBeforeUnloadForEmbeddingClose(
            owner_before_unload_invocation_)) {
      CompleteOwnerBeforeUnload(false);
    }
  }

  void RequestClose() {
    if (closing_) {
      return;
    }
    closing_ = true;
    NotifyState();
    if (!owner_before_unload_invocation_.is_empty()) {
      return;
    }
    if (web_contents()->NeedToFireBeforeUnloadOrUnloadEvents()) {
      web_contents()->DispatchBeforeUnload(/*auto_cancel=*/false);
    } else {
      CloseContents(web_contents());
    }
  }

 private:
  friend class content::WebContentsUserData<Guest>;
  using content::WebContentsObserver::BeforeUnloadFired;

  Guest(content::WebContents* contents,
        content::RenderFrameHost* owner,
        std::string id)
      : WebContentsUserData(*contents),
        WebContentsObserver(contents),
        owner_(owner->GetWeakDocumentPtr()),
        id_(std::move(id)) {
    contents->SetDelegate(this);
  }

  content::WebContents* OwnerContents() const {
    auto* frame = owner_.AsRenderFrameHostIfValid();
    return frame ? content::WebContents::FromRenderFrameHost(frame) : nullptr;
  }

  BrowserWindowInterface* GetBrowser() const {
    return webui::GetBrowserWindowInterface(web_contents());
  }

  BrowserWebContentsDelegate* BrowserDelegate() const {
    auto* browser = GetBrowser();
    return browser ? BrowserWebContentsDelegate::From(browser) : nullptr;
  }

  content::WebContents* FileChooserOwner() const {
    auto* owner = OwnerContents();
    if (!owner || !web_contents()->GetSurfaceEmbedConnector() ||
        owner->GetPrimaryMainFrame() != owner_.AsRenderFrameHostIfValid()) {
      return nullptr;
    }
    return owner;
  }

  content::WebContents* OpenURLFromTab(
      content::WebContents* source,
      const content::OpenURLParams& params,
      base::OnceCallback<void(content::NavigationHandle&)> callback) override {
    if (params.disposition == WindowOpenDisposition::kCurrentTab) {
      if (!IsWorkspaceBrowserNavigationAllowed(params.url,
                                               params.is_renderer_initiated)) {
        return nullptr;
      }
      auto navigation = source->GetController().LoadURLWithParams(
          content::NavigationController::LoadURLParams(params));
      if (navigation && callback) {
        std::move(callback).Run(*navigation);
      }
      return source;
    }
    auto* delegate = BrowserDelegate();
    if (!delegate || (!params.user_gesture && params.is_renderer_initiated) ||
        !IsWorkspaceBrowserNavigationAllowed(params.url,
                                             params.is_renderer_initiated)) {
      return nullptr;
    }
    return delegate->OpenURLFromTab(source, params, std::move(callback));
  }

  content::WebContents* AddNewContents(
      content::WebContents* source,
      std::unique_ptr<content::WebContents> popup,
      const GURL& target_url,
      WindowOpenDisposition disposition,
      const blink::mojom::WindowFeatures& window_features,
      bool user_gesture,
      bool* was_blocked) override {
    auto* delegate = BrowserDelegate();
    if (!delegate || !IsContentsActive(source) || !user_gesture ||
        (!target_url.is_empty() &&
         !IsWorkspaceBrowserNavigationAllowed(target_url,
                                              /*renderer_initiated=*/true))) {
      if (was_blocked) {
        *was_blocked = true;
      }
      return nullptr;
    }

    // Keep Chromium's popup, including its opener and initiating origin. A
    // workspace page is hosted in the chat, but a popup is a real browser tab
    // or window with its own permission and navigation state.
    return delegate->AddNewContents(source, std::move(popup), target_url,
                                    disposition, window_features, user_gesture,
                                    was_blocked);
  }

  bool IsContentsActive(content::WebContents* contents) override {
    return contents->GetSurfaceEmbedConnector() &&
           contents->GetVisibility() == content::Visibility::VISIBLE;
  }

  std::optional<gfx::Rect> GetWindowBoundsInScreen() override {
    // Chromium checks the top-level window for occlusion risk, not the pane.
    if (auto* delegate = BrowserDelegate(); FileChooserOwner() && delegate) {
      return delegate->GetWindowBoundsInScreen();
    }
    return std::nullopt;
  }

  content::JavaScriptDialogManager* GetJavaScriptDialogManager(
      content::WebContents* source) override {
    auto* owner = OwnerContents();
    return owner ? javascript_dialogs::TabModalDialogManager::FromWebContents(
                       owner)
                 : nullptr;
  }

  bool ShouldSuppressDialogs(content::WebContents* source) override {
    return !closing_ && owner_before_unload_invocation_.is_empty() &&
           !IsContentsActive(source);
  }

  void RunFileChooser(content::RenderFrameHost* frame,
                      scoped_refptr<content::FileSelectListener> listener,
                      const blink::mojom::FileChooserParams& params) override {
    if (!FileChooserOwner() || !IsContentsActive(web_contents())) {
      listener->FileSelectionCanceled();
      return;
    }
    FileSelectHelper::RunFileChooser(
        frame, std::move(listener), params,
        base::BindRepeating(
            [](base::WeakPtr<content::WebContents> guest) {
              auto* workspace = guest ? Guest::FromWebContents(guest.get()) : nullptr;
              return workspace ? workspace->FileChooserOwner() : nullptr;
            },
            web_contents()->GetWeakPtr()));
  }

  void EnumerateDirectory(content::WebContents* source,
                          scoped_refptr<content::FileSelectListener> listener,
                          const base::FilePath& path) override {
    FileSelectHelper::EnumerateDirectory(source, std::move(listener), path);
  }

  void RequestMediaAccessPermission(
      content::WebContents* source,
      const content::MediaStreamRequest& request,
      content::MediaResponseCallback callback) override {
    if (auto* delegate = BrowserDelegate();
        delegate && IsContentsActive(source)) {
      delegate->RequestMediaAccessPermission(source, request,
                                             std::move(callback));
      return;
    }
    WebContentsDelegate::RequestMediaAccessPermission(source, request,
                                                      std::move(callback));
  }

  bool CheckMediaAccessPermission(content::RenderFrameHost* frame,
                                  const url::Origin& origin,
                                  blink::mojom::MediaStreamType type) override {
    auto* delegate = BrowserDelegate();
    return delegate &&
           delegate->CheckMediaAccessPermission(frame, origin, type);
  }

  bool CanEnterFullscreenModeForTab(content::RenderFrameHost* frame) override {
    if (!frame ||
        content::WebContents::FromRenderFrameHost(frame) != web_contents() ||
        !IsContentsActive(web_contents()) ||
        !web_contents()->ContainsOrIsFocusedWebContents()) {
      return false;
    }
#if BUILDFLAG(IS_MAC)
    // Like FullscreenController, don't read a policy pref Mac doesn't register.
    return true;
#else
    return Profile::FromBrowserContext(frame->GetBrowserContext())
        ->GetPrefs()
        ->GetBoolean(prefs::kFullscreenAllowed);
#endif
  }

  void EnterFullscreenModeForTab(
      content::RenderFrameHost* frame,
      const blink::mojom::FullscreenOptions& options) override {
    fullscreen_ = true;
    if (auto* owner = owner_.AsRenderFrameHostIfValid()) {
      NotifyOwner(owner, id_, "enterFullscreen");
    }
    NotifyState();
  }

  void ExitFullscreenModeForTab(content::WebContents* source) override {
    if (!fullscreen_) {
      return;
    }
    fullscreen_ = false;
    if (auto* owner = owner_.AsRenderFrameHostIfValid()) {
      NotifyOwner(owner, id_, "exitFullscreen");
    }
    NotifyState();
  }

  bool IsFullscreenForTabOrPending(
      const content::WebContents* source) override {
    return fullscreen_;
  }

  content::FullscreenState GetFullscreenState(
      const content::WebContents* source) const override {
    return {.target_mode = fullscreen_ ? content::FullscreenMode::kPseudoContent
                                       : content::FullscreenMode::kWindowed};
  }

  content::KeyboardEventProcessingResult PreHandleKeyboardEvent(
      content::WebContents* source,
      const input::NativeWebKeyboardEvent& event) override {
    if (fullscreen_ &&
        event.GetType() == blink::WebInputEvent::Type::kRawKeyDown &&
        event.windows_key_code == ui::VKEY_ESCAPE) {
      source->ExitFullscreen(/*will_cause_resize=*/false);
      return content::KeyboardEventProcessingResult::HANDLED;
    }
    if (auto* delegate = KeyboardDelegate(source)) {
      return delegate->PreHandleKeyboardEvent(source, event);
    }
    return content::KeyboardEventProcessingResult::NOT_HANDLED;
  }

  bool HandleKeyboardEvent(content::WebContents* source,
                           const input::NativeWebKeyboardEvent& event) override {
    // Native key equivalents that the guest did not handle must reach the
    // browser window's post-first-responder dispatch, just like a regular tab.
    auto* delegate = KeyboardDelegate(source);
    return delegate && delegate->HandleKeyboardEvent(source, event);
  }

  BrowserWebContentsDelegate* KeyboardDelegate(content::WebContents* source) {
    auto* owner = OwnerContents();
    return FocusedWorkspaceBrowserGuest(owner) == source
               ? BrowserDelegate()
               : nullptr;
  }

  void OnVisibilityChanged(content::Visibility visibility) override {
    if (visibility != content::Visibility::HIDDEN ||
        web_contents()->IsBeingDestroyed()) {
      return;
    }
    if (fullscreen_) {
      web_contents()->ExitFullscreen(/*will_cause_resize=*/false);
    }
    if (auto* browser = GetBrowser()) {
      auto* find_bar = FindBarController::From(browser);
      if (find_bar && find_bar->web_contents() == web_contents()) {
        find_bar->ChangeWebContents(OwnerContents());
      }
    }
  }

  void BeforeUnloadFired(content::WebContents* source,
                         bool proceed,
                         bool* proceed_to_fire_unload) override {
    *proceed_to_fire_unload = proceed && closing_;
    if (!proceed) {
      closing_ = false;
    }
    NotifyState();
    if (owner_before_unload_invocation_.is_empty()) {
      CompleteOwnerBeforeUnload(proceed);
    }
  }

  void BeforeUnloadFiredWithEmbeddingInvocation(
      content::WebContents* source,
      bool proceed,
      bool* proceed_to_fire_unload,
      base::UnguessableToken invocation,
      content::WeakDocumentPtr document) override {
    if (invocation != owner_before_unload_invocation_) {
      return;
    }
    const bool approved = proceed && document.AsRenderFrameHostIfValid() ==
                                         source->GetPrimaryMainFrame();
    *proceed_to_fire_unload = approved && closing_;
    if (!approved) {
      closing_ = false;
    }
    NotifyState();
    CompleteOwnerBeforeUnload(approved);
  }

  void PrimaryPageChanged(content::Page& page) override {
    if (owner_before_unload_reply_) {
      closing_ = false;
      CompleteOwnerBeforeUnload(false);
    }
    NotifyState();
  }

  void DidFinishNavigation(content::NavigationHandle* navigation_handle) override {
    if (navigation_handle->IsInPrimaryMainFrame()) {
      NotifyState();
    }
  }

  void DidStartLoading() override { NotifyState(); }
  void DidStopLoading() override { NotifyState(); }
  void TitleWasSet(content::NavigationEntry* entry) override { NotifyState(); }

  void PrimaryMainFrameRenderProcessGone(base::TerminationStatus status) override {
    if (owner_before_unload_reply_) {
      CompleteOwnerBeforeUnload(true);
    }
    NotifyState();
  }

  void NotifyState() {
    if (!web_contents() || web_contents()->IsBeingDestroyed()) {
      return;
    }
    if (auto* owner = owner_.AsRenderFrameHostIfValid()) {
      NotifyOwner(owner, id_, "state", WorkspaceState(web_contents(), closing_));
    }
  }

  void CompleteOwnerBeforeUnload(bool proceed) {
    owner_before_unload_invocation_ = {};
    if (owner_before_unload_reply_) {
      std::move(owner_before_unload_reply_).Run(proceed);
    }
  }

  void CloseContents(content::WebContents* source) override {
    // Destruction must not run in the delegate stack, including when close
    // was requested through the synchronous extension command.
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(
                       [](content::WeakDocumentPtr owner, std::string id,
                          base::WeakPtr<content::WebContents> source) {
                         auto* frame = owner.AsRenderFrameHostIfValid();
                         if (!frame || !source) {
                           return;
                         }
                         auto* guests =
                             WorkspaceGuests::GetForCurrentDocument(frame);
                         if (!guests) {
                           return;
                         }
                         auto it = guests->tabs.find(id);
                         if (it == guests->tabs.end() ||
                             it->second.get() != source.get()) {
                           return;
                         }
                         guests->tabs.erase(it);
                         NotifyOwner(frame, id, "closed");
                       },
                       owner_, id_, source->GetWeakPtr()));
  }

  content::WeakDocumentPtr owner_;
  const std::string id_;
  base::OnceCallback<void(bool)> owner_before_unload_reply_;
  base::UnguessableToken owner_before_unload_invocation_;
  bool closing_ = false;
  bool fullscreen_ = false;
  WEB_CONTENTS_USER_DATA_KEY_DECL();
};
WEB_CONTENTS_USER_DATA_KEY_IMPL(Guest);

WorkspaceGuests::WorkspaceGuests(content::RenderFrameHost* frame)
    : DocumentUserData(frame) {
  content::EmbeddedBeforeUnload::CreateForCurrentDocument(
      frame,
      base::BindRepeating(
          [](base::WeakPtr<WorkspaceGuests> guests) {
            return guests && guests->NeedsBeforeUnload();
          },
          weak_factory_.GetWeakPtr()),
      base::BindRepeating(&WorkspaceGuests::ConfirmBeforeUnload,
                          weak_factory_.GetWeakPtr()));
}

WorkspaceGuests::~WorkspaceGuests() {
  if (before_unload_reply_) {
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(std::move(before_unload_reply_), false));
  }
}

bool WorkspaceGuests::NeedsBeforeUnload() const {
  return before_unload_reply_ || std::ranges::any_of(tabs, [](const auto& tab) {
           return Guest::FromWebContents(tab.second.get())
               ->NeedsOwnerBeforeUnload();
         });
}

void WorkspaceGuests::ConfirmBeforeUnload(base::OnceCallback<void(bool)> reply) {
  CHECK(!before_unload_reply_);
  before_unload_reply_ = std::move(reply);
  ContinueBeforeUnload({}, true);
}

void WorkspaceGuests::ContinueBeforeUnload(content::WeakDocumentPtr approved,
                                          bool proceed) {
  if (auto* frame = approved.AsRenderFrameHostIfValid(); proceed && frame) {
    approved_documents_.push_back(std::move(approved));
  }
  if (proceed) {
    for (const auto& [id, contents] : tabs) {
      auto* guest = Guest::FromWebContents(contents.get());
      auto* frame = contents->GetPrimaryMainFrame();
      if (guest->NeedsOwnerBeforeUnload() &&
          std::ranges::none_of(approved_documents_, [&](const auto& document) {
            return document.AsRenderFrameHostIfValid() == frame;
          })) {
        guest->ConfirmOwnerBeforeUnload(base::BindPostTaskToCurrentDefault(
            base::BindOnce(&WorkspaceGuests::ContinueBeforeUnload,
                           weak_factory_.GetWeakPtr(),
                           frame->GetWeakDocumentPtr())));
        return;
      }
    }
  }
  approved_documents_.clear();
  std::move(before_unload_reply_).Run(proceed);
}

std::unique_ptr<content::WebContents> CreateGuest(
    content::RenderFrameHost* frame,
    const std::string& id) {
  content::WebContents::CreateParams params(frame->GetBrowserContext());
  params.initially_hidden = true;
  auto guest = content::WebContents::Create(params);
  auto* handle =
      surface_embed::SurfaceEmbedHandle::CreateForWebContents(guest.get());
  handle->SetAttachmentValidator(base::BindRepeating(
      [](content::WeakDocumentPtr owner, content::RenderFrameHost* candidate) {
        return candidate && candidate == owner.AsRenderFrameHostIfValid();
      },
      frame->GetWeakDocumentPtr()));
  Guest::CreateForWebContents(guest.get(), frame, id);
  webui::SetTabInterface(guest.get(),
                         tabs::TabInterface::MaybeGetFromContents(
                             content::WebContents::FromRenderFrameHost(frame)));
  PrefsTabHelper::CreateForWebContents(guest.get());
  content_settings::PageSpecificContentSettings::CreateForWebContents(
      guest.get(),
      std::make_unique<PageSpecificContentSettingsDelegate>(guest.get()));
  permissions::PermissionRequestManager::CreateForWebContents(guest.get());
  FindBarState::ConfigureWebContents(guest.get());
  return guest;
}

base::DictValue Failure(std::string error) {
  return base::DictValue().Set("error", std::move(error));
}

}  // namespace

bool IsWorkspaceBrowserGuest(content::WebContents* contents) {
  return contents && Guest::FromWebContents(contents);
}

bool OwnsWorkspaceBrowserGuest(content::RenderFrameHost* frame,
                               content::WebContents* contents) {
  auto* guest = contents ? Guest::FromWebContents(contents) : nullptr;
  return guest && guest->OwnedBy(frame);
}

bool IsWorkspaceBrowserNavigationAllowed(const GURL& url,
                                         bool renderer_initiated) {
  return url.is_valid() &&
         (url.SchemeIsHTTPOrHTTPS() ||
          (renderer_initiated && (url.IsAboutBlank() || url.SchemeIsBlob() ||
                                  url.SchemeIs(url::kDataScheme))));
}

content::WebContents* FocusedWorkspaceBrowserGuest(
    content::WebContents* owner) {
  auto* view = owner ? owner->GetRenderWidgetHostView() : nullptr;
  if (!view || !view->HasFocus()) {
    return nullptr;
  }
  auto* guests =
      WorkspaceGuests::GetForCurrentDocument(owner->GetPrimaryMainFrame());
  if (!guests) {
    return nullptr;
  }
  for (const auto& [id, guest] : guests->tabs) {
    if (guest->GetSurfaceEmbedConnector() &&
        guest->GetVisibility() == content::Visibility::VISIBLE &&
        guest->ContainsOrIsFocusedWebContents()) {
      return guest.get();
    }
  }
  return nullptr;
}

bool ExecuteWorkspaceBrowserCommand(content::WebContents* owner, int command) {
  if (command != IDC_CLOSE_TAB && command != IDC_FOCUS_LOCATION &&
      command != IDC_RELOAD && command != IDC_RELOAD_BYPASSING_CACHE &&
      command != IDC_CLOSE_FIND_OR_STOP) {
    return false;
  }
  auto* contents = FocusedWorkspaceBrowserGuest(owner);
  if (!contents) {
    return false;
  }
  auto* guest = Guest::FromWebContents(contents);
  switch (command) {
    case IDC_CLOSE_TAB:
      guest->RequestClose();
      return true;
    case IDC_FOCUS_LOCATION:
      if (contents->IsFullscreen()) {
        contents->ExitFullscreen(/*will_cause_resize=*/false);
      }
      guest->FocusAddress();
      return true;
    case IDC_RELOAD:
    case IDC_RELOAD_BYPASSING_CACHE:
      contents->GetController().Reload(
          command == IDC_RELOAD ? content::ReloadType::NORMAL
                                : content::ReloadType::BYPASSING_CACHE,
          /*check_for_repost=*/true);
      return true;
    case IDC_CLOSE_FIND_OR_STOP:
      if (contents->IsFullscreen()) {
        contents->ExitFullscreen(/*will_cause_resize=*/false);
        return true;
      }
      return false;
    default:
      return false;
  }
}

base::DictValue WorkspaceBrowserCommand(content::RenderFrameHost* frame,
                                        const base::DictValue& request) {
  if (!frame || !frame->IsInPrimaryMainFrame() ||
      !IsAuxChatPage(frame->GetLastCommittedURL())) {
    return Failure("A workspace browser requires an open Aux chat.");
  }
  const auto* key = request.FindString("id");
  const auto* action = request.FindString("action");
  if (!key || !base::Uuid::ParseLowercase(*key).is_valid() || !action) {
    return Failure("Invalid workspace tab.");
  }
  auto& tabs = WorkspaceGuests::GetOrCreateForCurrentDocument(frame)->tabs;
  if (*action == "discard") {
    tabs.erase(*key);
    return base::DictValue();
  }
  auto it = tabs.find(*key);
  if (*action == "close") {
    if (it == tabs.end()) {
      return base::DictValue();
    }
    Guest::FromWebContents(it->second.get())->RequestClose();
    return base::DictValue().Set("closing", true);
  }
  if (it == tabs.end()) {
    if (*action != "open") {
      return Failure("The workspace tab has closed.");
    }
    it = tabs.emplace(*key, CreateGuest(frame, *key)).first;
  }
  const auto* address = request.FindString("url");
  const auto* query = request.FindString("query");
  const bool open_initial_page =
      *action == "open" && it->second->GetController().IsInitialNavigation();
  const bool search = *action == "search" || (open_initial_page && query);
  GURL destination;
  if (search) {
    const auto* text = *action == "search" ? address : query;
    if (!text || text->empty() || text->size() > 8192 ||
        (*action == "open" && address)) {
      return Failure("Enter a search query.");
    }
    auto* service = TemplateURLServiceFactory::GetForProfile(
        Profile::FromBrowserContext(frame->GetBrowserContext()));
    if (service) {
      destination = service->GenerateSearchURLForDefaultSearchProvider(
          base::UTF8ToUTF16(*text));
    }
    if (!IsWorkspaceBrowserNavigationAllowed(destination,
                                             /*renderer_initiated=*/false)) {
      return Failure("The default search engine is unavailable.");
    }
  } else if (*action == "navigate" || (open_initial_page && address)) {
    destination = GURL(address ? *address : "");
    if (!IsWorkspaceBrowserNavigationAllowed(destination,
                                             /*renderer_initiated=*/false)) {
      return Failure("Enter an HTTP or HTTPS address.");
    }
  }
  if ((*action == "reload" || destination.is_valid()) &&
      it->second->IsCrashed() &&
      !Guest::FromWebContents(it->second.get())->IsClosing()) {
    auto replacement = CreateGuest(frame, *key);
    replacement->GetController().CopyStateFrom(&it->second->GetController(),
                                               /*needs_reload=*/true);
    it->second = std::move(replacement);
  }
  auto* guest = it->second.get();
  auto& controller = guest->GetController();
  if (Guest::FromWebContents(guest)->IsClosing() &&
      (*action != "state" && (*action != "open" || destination.is_valid()))) {
    return Failure("The workspace tab is closing.");
  }
  if (destination.is_valid()) {
    controller.LoadURLWithParams(
        content::NavigationController::LoadURLParams(destination));
  } else if (*action == "back" && controller.CanGoBack()) {
    controller.GoBack();
  } else if (*action == "forward" && controller.CanGoForward()) {
    controller.GoForward();
  } else if (*action == "reload") {
    controller.Reload(content::ReloadType::NORMAL, /*check_for_repost=*/true);
  } else if (*action == "stop") {
    guest->Stop();
  } else if (*action == "exitFullscreen" && guest->IsFullscreen()) {
    guest->ExitFullscreen(/*will_cause_resize=*/false);
  }
  return WorkspaceState(guest, Guest::FromWebContents(guest)->IsClosing());
}

}  // namespace aux
