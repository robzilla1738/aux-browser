// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/actor/agent_surface.h"

#include <memory>
#include <string>
#include <utility>

#include "base/functional/bind.h"
#include "base/no_destructor.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/aux_background_file_chooser.h"
#include "content/public/browser/file_select_listener.h"
#include "content/public/browser/javascript_dialog_manager.h"
#include "content/public/browser/render_widget_host.h"
#include "content/public/browser/render_widget_host_view.h"
#include "net/base/auth.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/navigation_throttle.h"
#include "content/public/browser/navigation_throttle_registry.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "url/gurl.h"

namespace aux::actor {
namespace {

AgentSurface* FromFrame(content::RenderFrameHost* frame) {
  return frame ? AgentSurface::From(
                     content::WebContents::FromRenderFrameHost(frame))
               : nullptr;
}

bool Refuse(AgentSurface* surface, Interference interference) {
  if (!surface) {
    return false;
  }
  surface->Report(interference);
  return true;
}

// The user selected this agent tab: it's theirs to drive until the daemon
// resumes the agent there.
bool UserIsLooking(content::WebContents* contents) {
  tabs::TabInterface* tab = tabs::TabInterface::MaybeGetFromContents(contents);
  return tab && tab->IsActivated();
}

// Shows no JS dialog UI. A surface that holds dialogs keeps each for its
// owner's answer; otherwise every dialog is answered as if dismissed (alert
// returns, confirm is false, prompt is null). beforeunload always proceeds.
class SuppressingDialogManager : public content::JavaScriptDialogManager {
 public:
  void RunJavaScriptDialog(content::WebContents* web_contents,
                           content::RenderFrameHost* render_frame_host,
                           content::JavaScriptDialogType dialog_type,
                           const std::u16string& message_text,
                           const std::u16string& default_prompt_text,
                           DialogClosedCallback callback,
                           bool* did_suppress_message) override {
    AgentSurface* surface = AgentSurface::From(web_contents);
    std::string_view kind = "alert";
    if (dialog_type == content::JAVASCRIPT_DIALOG_TYPE_CONFIRM) {
      kind = "confirm";
    } else if (dialog_type == content::JAVASCRIPT_DIALOG_TYPE_PROMPT) {
      kind = "prompt";
    }
    if (surface && surface->HoldDialog(render_frame_host, kind, message_text,
                                       default_prompt_text, callback)) {
      return;
    }
    *did_suppress_message = true;
    Refuse(surface, Interference::kDialogUi);
  }
  void RunBeforeUnloadDialog(content::WebContents* web_contents,
                             content::RenderFrameHost* render_frame_host,
                             bool is_reload,
                             DialogClosedCallback callback) override {
    // Held like any dialog when the surface holds them: accept leaves.
    AgentSurface* surface = AgentSurface::From(web_contents);
    if (surface &&
        surface->HoldDialog(render_frame_host, "beforeunload",
                            is_reload ? u"reload" : u"leave", std::u16string(),
                            callback)) {
      return;
    }
    Refuse(surface, Interference::kDialogUi);
    std::move(callback).Run(/*success=*/true, std::u16string());
  }
  void CancelDialogs(content::WebContents* web_contents,
                     bool reset_state) override {
    if (AgentSurface* surface = AgentSurface::From(web_contents)) {
      surface->DismissDialogs();
    }
  }
};

class ScopeThrottle : public content::NavigationThrottle {
 public:
  explicit ScopeThrottle(content::NavigationThrottleRegistry& registry)
      : content::NavigationThrottle(registry) {}

  ThrottleCheckResult WillStartRequest() override { return Check(); }
  ThrottleCheckResult WillRedirectRequest() override { return Check(); }
  const char* GetNameForLogging() override {
    return "AuxAgentSurfaceScopeThrottle";
  }

 private:
  ThrottleCheckResult Check() {
    content::NavigationHandle* handle = navigation_handle();
    if (!handle->IsInPrimaryMainFrame()) {
      return PROCEED;
    }
    content::WebContents* contents = handle->GetWebContents();
    AgentSurface* surface = AgentSurface::From(contents);
    if (!surface) {
      return PROCEED;
    }
    const auto approval = surface->CheckApprovedNavigation(*handle);
    if (approval.value_or(surface->scope().AllowsNavigationTo(handle->GetURL()) ||
                          UserIsLooking(contents))) {
      return PROCEED;
    }
    surface->ReportNavigationBlocked(handle->GetURL());
    return CANCEL;
  }
};

}  // namespace

std::string_view InterferenceName(Interference interference) {
  switch (interference) {
    case Interference::kActivateTab:
      return "activate-tab";
    case Interference::kOpenWindow:
      return "open-window";
    case Interference::kFocusWindow:
      return "focus-window";
    case Interference::kPopup:
      return "popup";
    case Interference::kClipboardWrite:
      return "clipboard-write";
    case Interference::kClipboardRead:
      return "clipboard-read";
    case Interference::kDownloadUi:
      return "download-ui";
    case Interference::kDialogUi:
      return "dialog-ui";
    case Interference::kExternalProtocol:
      return "external-protocol";
  }
}

AgentSurface::AgentSurface(content::WebContents* contents,
                           base::WeakPtr<AgentSurfaceOwner> owner,
                           OriginScope scope)
    : content::WebContentsUserData<AgentSurface>(*contents),
      owner_(std::move(owner)),
      scope_(std::move(scope)) {}

AgentSurface::~AgentSurface() {
  DismissDialogs();
}

AgentSurface::HeldDialog::HeldDialog() = default;
AgentSurface::HeldDialog::HeldDialog(HeldDialog&&) = default;
AgentSurface::HeldDialog& AgentSurface::HeldDialog::operator=(HeldDialog&&) =
    default;
AgentSurface::HeldDialog::~HeldDialog() = default;

bool AgentSurface::HoldDialog(
    content::RenderFrameHost* frame,
    std::string_view kind,
    const std::u16string& message,
    const std::u16string& default_prompt,
    content::JavaScriptDialogManager::DialogClosedCallback& callback) {
  if (!holds_dialogs_ || !owner_ || !frame) {
    return false;
  }
  const std::string id =
      base::StrCat({"js-", base::NumberToString(++next_dialog_)});
  if (!owner_->OnDialogOpened(GetWebContents(), id, kind, message,
                              default_prompt,
                              frame->GetLastCommittedOrigin())) {
    return false;
  }
  HeldDialog held;
  held.prompt = kind == "prompt";
  held.callback = std::move(callback);
  dialogs_.emplace(id, std::move(held));
  return true;
}

bool AgentSurface::AnswerDialog(const std::string& dialog_id,
                                bool accept,
                                const std::optional<std::u16string>& prompt) {
  auto it = dialogs_.find(dialog_id);
  if (it == dialogs_.end() || (prompt && !it->second.prompt)) {
    return false;
  }
  auto callback = std::move(it->second.callback);
  dialogs_.erase(it);
  std::move(callback).Run(accept, accept && prompt ? *prompt
                                                   : std::u16string());
  return true;
}

void AgentSurface::DismissDialogs() {
  armed_files_.reset();
  auto held = std::move(dialogs_);
  dialogs_.clear();
  for (auto& [id, dialog] : held) {
    std::move(dialog.callback).Run(false, std::u16string());
  }
  if (auto chooser = std::exchange(file_chooser_, std::nullopt)) {
    chooser->listener->FileSelectionCanceled();
  }
}

namespace {

std::string_view ModeName(blink::mojom::FileChooserParams::Mode mode) {
  switch (mode) {
    case blink::mojom::FileChooserParams::Mode::kOpen:
      return "open";
    case blink::mojom::FileChooserParams::Mode::kOpenMultiple:
      return "open-multiple";
    case blink::mojom::FileChooserParams::Mode::kUploadFolder:
      return "upload-folder";
    case blink::mojom::FileChooserParams::Mode::kOpenDirectory:
      return "open-directory";
    case blink::mojom::FileChooserParams::Mode::kSave:
      return "save";
  }
  return "open";
}

void Choose(content::FileSelectListener& listener,
            blink::mojom::FileChooserParams::Mode mode,
            const std::vector<base::FilePath>& paths) {
  std::vector<blink::mojom::FileChooserFileInfoPtr> files;
  for (const base::FilePath& path : paths) {
    files.push_back(blink::mojom::FileChooserFileInfo::NewNativeFile(
        blink::mojom::NativeFileInfo::New(
            path, path.BaseName().AsUTF16Unsafe(),
            std::vector<std::u16string>())));
  }
  listener.FileSelected(std::move(files), base::FilePath(), mode);
}

}  // namespace

void AgentSurface::ArmFiles(content::RenderFrameHost& frame,
                            std::vector<base::FilePath> files) {
  armed_files_.emplace(ArmedFiles{frame.GetWeakDocumentPtr(), std::move(files)});
  chosen_files_.reset();
}

std::optional<std::vector<std::string>> AgentSurface::TakeChosenFiles() {
  armed_files_.reset();
  return std::exchange(chosen_files_, std::nullopt);
}

bool AgentSurface::HeldFileChooser::IsLive() const {
  auto* frame = document.AsRenderFrameHostIfValid();
  return frame && frame->IsActive() && frame->IsRenderFrameLive() &&
         (!request_is_live || request_is_live.Run());
}

void AgentSurface::RunFileChooser(
    content::RenderFrameHost& frame,
    scoped_refptr<content::FileSelectListener> listener,
    const blink::mojom::FileChooserParams& params,
    base::RepeatingCallback<bool()> request_is_live) {
  if (file_chooser_ && !file_chooser_->IsLive()) {
    auto chooser = std::exchange(file_chooser_, std::nullopt);
    chooser->listener->FileSelectionCanceled();
  }
  if (file_chooser_ || !owner_) {
    listener->FileSelectionCanceled();
    return;
  }
  if (armed_files_) {
    if (armed_files_->document.AsRenderFrameHostIfValid() != &frame) {
      listener->FileSelectionCanceled();
      return;
    }
    std::vector<base::FilePath> files = std::move(armed_files_->files);
    armed_files_.reset();
    std::vector<std::string> names;
    for (const base::FilePath& file : files) {
      names.push_back(file.BaseName().AsUTF8Unsafe());
    }
    chosen_files_ = std::move(names);
    Choose(*listener, params.mode, files);
    return;
  }
  const std::string id =
      base::StrCat({"file-", base::NumberToString(++next_chooser_)});
  std::vector<std::string> accept;
  for (const std::u16string& type : params.accept_types) {
    accept.push_back(base::UTF16ToUTF8(type));
  }
  file_chooser_.emplace(HeldFileChooser{
      id, frame.GetWeakDocumentPtr(), std::move(listener), params.mode,
      std::move(request_is_live)});
  owner_->OnFileChooserOpened(GetWebContents(), id, ModeName(params.mode),
                              accept);
}

bool AgentSurface::AnswerFileChooser(const std::string& dialog_id,
                                     const std::vector<base::FilePath>* files) {
  if (!file_chooser_ || (!dialog_id.empty() && dialog_id != file_chooser_->id)) {
    return false;
  }
  auto chooser = std::exchange(file_chooser_, std::nullopt);
  if (!chooser->IsLive()) {
    chooser->listener->FileSelectionCanceled();
    return false;
  }
  if (files) {
    Choose(*chooser->listener, chooser->mode, *files);
  } else {
    chooser->listener->FileSelectionCanceled();
  }
  return true;
}

// Holds one HTTP sign-in prompt for the owner's answer. Destroyed when the
// request goes away, which cancels it.
class AgentSurface::HeldLogin : public content::LoginDelegate {
 public:
  explicit HeldLogin(content::LoginDelegate::LoginAuthRequiredCallback callback)
      : callback_(std::move(callback)) {}
  ~HeldLogin() override = default;

  void Answer(const std::optional<net::AuthCredentials>& credentials) {
    if (callback_) {
      std::move(callback_).Run(credentials);
    }
  }
  base::WeakPtr<HeldLogin> GetWeakPtr() { return weak_factory_.GetWeakPtr(); }

 private:
  content::LoginDelegate::LoginAuthRequiredCallback callback_;
  base::WeakPtrFactory<HeldLogin> weak_factory_{this};
};

std::unique_ptr<content::LoginDelegate> AgentSurface::HoldLogin(
    const net::AuthChallengeInfo& auth_info,
    const GURL& url,
    content::LoginDelegate::LoginAuthRequiredCallback callback) {
  auto held = std::make_unique<HeldLogin>(std::move(callback));
  if (!owner_) {
    // No one to answer: cancelled, not shown to the user.
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&HeldLogin::Answer, held->GetWeakPtr(),
                                  std::nullopt));
    return held;
  }
  const std::string id =
      base::StrCat({"auth-", base::NumberToString(++next_login_)});
  std::erase_if(logins_, [](const auto& entry) { return !entry.second; });
  logins_.emplace(id, held->GetWeakPtr());
  owner_->OnAuthRequired(GetWebContents(), id, url, auth_info.realm,
                         auth_info.scheme, auth_info.is_proxy);
  return held;
}

bool AgentSurface::AnswerLogin(
    const std::string& dialog_id,
    const std::optional<std::pair<std::u16string, std::u16string>>&
        credentials) {
  auto it = logins_.find(dialog_id);
  if (it == logins_.end() || !it->second) {
    return false;
  }
  base::WeakPtr<HeldLogin> held = it->second;
  logins_.erase(it);
  if (credentials) {
    held->Answer(net::AuthCredentials(credentials->first, credentials->second));
  } else {
    held->Answer(std::nullopt);
  }
  return true;
}

void AgentSurface::SetFullscreen(bool fullscreen) {
  if (fullscreen_ == fullscreen) {
    return;
  }
  fullscreen_ = fullscreen;
  // The page learns it through its visual properties.
  if (content::RenderWidgetHostView* view =
          GetWebContents().GetRenderWidgetHostView()) {
    view->GetRenderWidgetHost()->SynchronizeVisualProperties();
  }
}

void AgentSurface::SetClipboard(std::u16string text,
                                std::u16string html,
                                GURL url) {
  clipboard_.text = std::move(text);
  clipboard_.html = std::move(html);
  clipboard_.url = std::move(url);
  ++clipboard_.sequence;
}

// static
void AgentSurface::Attach(content::WebContents* contents,
                          base::WeakPtr<AgentSurfaceOwner> owner,
                          OriginScope scope) {
  CHECK(!FromWebContents(contents));
  CreateForWebContents(contents, std::move(owner), std::move(scope));
  content::AuxBackgroundFileChooser::CreateForWebContents(
      contents, base::BindRepeating(&aux::actor::RunFileChooser));
}

// static
void AgentSurface::Release(content::WebContents* contents) {
  contents->RemoveUserData(content::AuxBackgroundFileChooser::UserDataKey());
  contents->RemoveUserData(UserDataKey());
}

// static
AgentSurface* AgentSurface::From(content::WebContents* contents) {
  return contents ? FromWebContents(contents) : nullptr;
}

base::ScopedClosureRunner AgentSurface::ApproveNavigation(const GURL& url) {
  CHECK(!approved_navigation_);
  approved_navigation_.emplace(url, std::nullopt);
  return base::ScopedClosureRunner(base::BindOnce(
      [](base::WeakPtr<AgentSurface> surface) {
        if (surface) {
          surface->approved_navigation_.reset();
        }
      },
      weak_factory_.GetWeakPtr()));
}

std::optional<bool> AgentSurface::CheckApprovedNavigation(
    content::NavigationHandle& handle) {
  if (!approved_navigation_) {
    return std::nullopt;
  }
  auto& approval = *approved_navigation_;
  if (!approval.navigation_id && !handle.IsRendererInitiated() &&
      !handle.WasServerRedirect() && approval.url.EqualsIgnoringRef(handle.GetURL())) {
    approval.navigation_id = handle.GetNavigationId();
  }
  if (approval.navigation_id != handle.GetNavigationId()) {
    return std::nullopt;
  }
  return url::Origin::Create(approval.url).IsSameOriginWith(handle.GetURL());
}

void AgentSurface::Report(Interference interference) {
  if (owner_) {
    owner_->OnInterference(GetWebContents(), interference);
  }
}

void AgentSurface::ReportNavigationBlocked(const GURL& url) {
  if (owner_) {
    owner_->OnNavigationBlocked(GetWebContents(), url);
  }
}

WEB_CONTENTS_USER_DATA_KEY_IMPL(AgentSurface);

bool IsAgentSurface(content::WebContents* contents) {
  return AgentSurface::From(contents);
}

bool RefuseNewContents(content::WebContents* source) {
  return Refuse(AgentSurface::From(source), Interference::kPopup);
}

bool OverridesPopupCreation(content::RenderFrameHost* opener) {
  AgentSurface* surface = FromFrame(opener);
  return !surface || !surface->owner();
}

void PopupCreated(content::WebContents* source,
                  content::WebContents* new_contents) {
  AgentSurface* surface = AgentSurface::From(source);
  if (!surface || !new_contents || AgentSurface::From(new_contents)) {
    return;
  }
  if (base::WeakPtr<AgentSurfaceOwner> owner = surface->owner()) {
    owner->OnPopupCreated(*source, *new_contents);
  }
}

std::optional<content::WebContents*> TakeNewContents(
    content::WebContents* source,
    std::unique_ptr<content::WebContents>& new_contents,
    const GURL& target_url) {
  AgentSurface* surface = AgentSurface::From(source);
  if (!surface) {
    return std::nullopt;
  }
  AgentSurface* popup =
      new_contents ? AgentSurface::From(new_contents.get()) : nullptr;
  base::WeakPtr<AgentSurfaceOwner> owner = surface->owner();
  if (popup && popup->pending_popup() && owner) {
    if (content::WebContents* adopted =
            owner->OnPopupShown(*source, new_contents, target_url)) {
      return adopted;
    }
  }
  // Not adopted: released first, so its teardown reports nothing of its own.
  if (new_contents && AgentSurface::From(new_contents.get())) {
    AgentSurface::Release(new_contents.get());
  }
  surface->Report(Interference::kPopup);
  return nullptr;
}

void CloseRequested(content::WebContents* contents) {
  AgentSurface* surface = AgentSurface::From(contents);
  if (!surface) {
    return;
  }
  if (base::WeakPtr<AgentSurfaceOwner> owner = surface->owner()) {
    owner->OnCloseRequested(*contents);
  }
}

bool RefuseActivation(content::WebContents* contents) {
  if (!AgentSurface::From(contents)) {
    return false;
  }
  // window.focus() gets the page's focus inside the surface; the tab, the
  // window and the user's keyboard focus don't move.
  if (content::RenderWidgetHostView* view = contents->GetRenderWidgetHostView()) {
    view->GetRenderWidgetHost()->Focus();
  }
  return true;
}

bool RefuseExclusiveAccess(content::WebContents* contents) {
  return Refuse(AgentSurface::From(contents), Interference::kFocusWindow);
}

std::optional<bool> CanEnterFullscreen(content::WebContents* contents) {
  if (!AgentSurface::From(contents)) {
    return std::nullopt;
  }
  return true;
}

bool EnterFullscreen(content::WebContents* contents) {
  AgentSurface* surface = AgentSurface::From(contents);
  if (!surface) {
    return false;
  }
  surface->SetFullscreen(true);
  return true;
}

bool ExitFullscreen(content::WebContents* contents) {
  AgentSurface* surface = AgentSurface::From(contents);
  if (!surface) {
    return false;
  }
  surface->SetFullscreen(false);
  return true;
}

std::optional<bool> IsFullscreen(const content::WebContents* contents) {
  const AgentSurface* surface =
      contents ? AgentSurface::FromWebContents(contents) : nullptr;
  if (!surface) {
    return std::nullopt;
  }
  return surface->fullscreen();
}

bool RunFileChooser(content::RenderFrameHost* frame,
                    scoped_refptr<content::FileSelectListener>& listener,
                    const blink::mojom::FileChooserParams& params,
                    base::RepeatingCallback<bool()> request_is_live) {
  AgentSurface* surface = FromFrame(frame);
  if (!surface || !surface->owner()) {
    return false;
  }
  surface->RunFileChooser(*frame, std::move(listener), params,
                          std::move(request_is_live));
  return true;
}

std::optional<std::unique_ptr<content::LoginDelegate>> CreateLoginDelegate(
    content::WebContents* contents,
    const net::AuthChallengeInfo& auth_info,
    const GURL& url,
    content::LoginDelegate::LoginAuthRequiredCallback& callback) {
  AgentSurface* surface = AgentSurface::From(contents);
  if (!surface) {
    return std::nullopt;
  }
  return surface->HoldLogin(auth_info, url, std::move(callback));
}

bool RefuseDownloadUi(content::WebContents* contents) {
  return Refuse(AgentSurface::From(contents), Interference::kDownloadUi);
}

bool RefuseClipboardWrite(content::RenderFrameHost* frame) {
  return Refuse(FromFrame(frame), Interference::kClipboardWrite);
}

bool RefuseClipboardRead(content::RenderFrameHost* frame) {
  return Refuse(FromFrame(frame), Interference::kClipboardRead);
}

content::JavaScriptDialogManager* GetDialogManager(
    content::WebContents* contents) {
  if (!IsAgentSurface(contents)) {
    return nullptr;
  }
  static base::NoDestructor<SuppressingDialogManager> manager;
  return manager.get();
}

void AddNavigationThrottle(content::NavigationThrottleRegistry& registry) {
  registry.AddThrottle(std::make_unique<ScopeThrottle>(registry));
}

}  // namespace aux::actor
