// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ACTOR_AGENT_SURFACE_H_
#define CHROME_BROWSER_AUX_ACTOR_AGENT_SURFACE_H_

#include <cstdint>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <string_view>

#include <vector>

#include "base/files/file_path.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "chrome/browser/aux/actor/origin_scope.h"
#include "content/public/browser/javascript_dialog_manager.h"
#include "content/public/browser/login_delegate.h"
#include "content/public/browser/weak_document_ptr.h"
#include "content/public/common/javascript_dialog_type.h"
#include "content/public/browser/web_contents_user_data.h"
#include "third_party/blink/public/mojom/choosers/file_chooser.mojom.h"
#include "url/gurl.h"
#include "url/origin.h"

namespace net {
class AuthChallengeInfo;
}  // namespace net

namespace content {
class FileSelectListener;
class JavaScriptDialogManager;
class NavigationHandle;
class NavigationThrottleRegistry;
class RenderFrameHost;
class WebContents;
}  // namespace content

namespace aux::actor {

// Something an agent page tried that would have reached past its surface.
// Names match the contract's `interference.kind`.
enum class Interference {
  kActivateTab,
  kOpenWindow,
  kFocusWindow,
  kPopup,
  kClipboardWrite,
  kClipboardRead,
  kDownloadUi,
  kDialogUi,
  kExternalProtocol,
};
std::string_view InterferenceName(Interference interference);

// Hears what the hooks refused. The AuxActor session that owns the surface.
class AgentSurfaceOwner {
 public:
  virtual void OnInterference(content::WebContents& contents,
                              Interference interference) = 0;
  virtual void OnNavigationBlocked(content::WebContents& contents,
                                   const GURL& url) = 0;
  // A page dialog the surface now holds for an answer (AuxActor.dialogOpened).
  // `kind` is "alert", "confirm", "prompt" or "beforeunload". False when the
  // owner can't announce it: the dialog is dismissed instead.
  virtual bool OnDialogOpened(content::WebContents& contents,
                              const std::string& dialog_id,
                              std::string_view kind,
                              const std::u16string& message,
                              const std::u16string& default_prompt,
                              const url::Origin& origin) = 0;
  // A file chooser the surface now holds for an answer (fileChooserOpened).
  virtual void OnFileChooserOpened(content::WebContents& contents,
                                   const std::string& dialog_id,
                                   std::string_view mode,
                                   const std::vector<std::string>& accept) = 0;
  // A sign-in prompt the surface now holds for an answer (authRequired).
  virtual void OnAuthRequired(content::WebContents& contents,
                              const std::string& dialog_id,
                              const GURL& url,
                              const std::string& realm,
                              const std::string& scheme,
                              bool is_proxy) = 0;
  // A page on the agent surface `opener` opened `popup` (window.open with an
  // opener). Called as content creates it, before it loads anything. True when
  // the owner takes it: `popup` is then an agent surface with the opener's
  // scope and dialog mode, and stays linked to its opener (window.opener,
  // postMessage), so a sign-in or payment popup can return to the page.
  virtual bool OnPopupCreated(content::WebContents& opener,
                              content::WebContents& popup) = 0;
  // The popup OnPopupCreated took is ready to show, for `target_url`. The owner
  // takes ownership of `popup` (moving it out) and makes it a surface of the
  // opener's chat, returning it; null when it couldn't, and a `popup` still in
  // place is then destroyed. Either way a null answer reports the popup as
  // refused.
  virtual content::WebContents* OnPopupShown(
      content::WebContents& opener,
      std::unique_ptr<content::WebContents>& popup,
      const GURL& target_url) = 0;
  // The page asked to close its own window (window.close()).
  virtual void OnCloseRequested(content::WebContents& contents) = 0;

 protected:
  virtual ~AgentSurfaceOwner() = default;
};

// Marks a WebContents as an agent surface. While it's attached the tab records
// no history, opens no window in the user's view (a link meant for a new tab
// opens in the surface itself; a window.open popup with an opener becomes
// another agent surface of the same chat), takes focus and fullscreen only
// inside itself, shows no dialog, chooser, sign-in or download UI, copies and
// pastes with its own clipboard (never the user's), and its main-frame
// navigations stay in scope. Removing it releases the tab back to the user.
class AgentSurface : public content::WebContentsUserData<AgentSurface> {
 public:
  ~AgentSurface() override;

  static void Attach(content::WebContents* contents,
                     base::WeakPtr<AgentSurfaceOwner> owner,
                     OriginScope scope);
  static void Release(content::WebContents* contents);
  static AgentSurface* From(content::WebContents* contents);

  const OriginScope& scope() const { return scope_; }
  // The owning session widens or narrows where the surface may go and act
  // (AuxActor.setOriginScope). Takes effect for the next navigation and act.
  void SetScope(OriginScope scope) { scope_ = std::move(scope); }

  // Binds a one-action approval to this request URL and to the first matching
  // browser-initiated navigation, without changing the surface's owned scope.
  base::ScopedClosureRunner ApproveNavigation(const GURL& url);
  std::optional<bool> CheckApprovedNavigation(content::NavigationHandle& handle);

  void Report(Interference interference);
  void ReportNavigationBlocked(const GURL& url);

  // Whether page dialogs wait for the owner's answer (createSurface dialogs:
  // "hold") instead of being dismissed at once.
  void set_holds_dialogs(bool holds) { holds_dialogs_ = holds; }
  // Holds a page's alert, confirm, prompt or beforeunload (`kind`) for
  // AuxActor.respond, taking `callback`, when the surface holds dialogs and its
  // owner announced it. It waits for the owner's answer with no time limit,
  // until Stop, a navigation or the tab closing dismisses it. False (and
  // `callback` untouched) otherwise.
  bool HoldDialog(content::RenderFrameHost* frame,
                  std::string_view kind,
                  const std::u16string& message,
                  const std::u16string& default_prompt,
                  content::JavaScriptDialogManager::DialogClosedCallback& callback);
  // Answers a held dialog. False when `dialog_id` isn't held, or when
  // `prompt` is given for a dialog that isn't a prompt.
  bool AnswerDialog(const std::string& dialog_id,
                    bool accept,
                    const std::optional<std::u16string>& prompt);
  // Dismisses every held dialog: the page navigated, closed or reset them.
  void DismissDialogs();

  // The chooser opened by the armed document takes the files at once. An
  // unarmed chooser waits for the owner's answer (fileChooserOpened).
  void ArmFiles(content::RenderFrameHost& frame,
                std::vector<base::FilePath> files);
  bool HasChosenFiles() const { return chosen_files_.has_value(); }
  // The names of the files the last armed chooser took, once; nullopt when
  // none took them. Disarms.
  std::optional<std::vector<std::string>> TakeChosenFiles();
  void RunFileChooser(content::RenderFrameHost& frame,
                      scoped_refptr<content::FileSelectListener> listener,
                      const blink::mojom::FileChooserParams& params,
                      base::RepeatingCallback<bool()> request_is_live = {});
  // Answers the held chooser (`dialog_id`, or its current ID when empty) with
  // `files`, or cancels it when `files` is null. False when none is held.
  bool AnswerFileChooser(const std::string& dialog_id,
                         const std::vector<base::FilePath>* files);

  // HTTP sign-in prompts, held for the owner's answer (authRequired).
  std::unique_ptr<content::LoginDelegate> HoldLogin(
      const net::AuthChallengeInfo& auth_info,
      const GURL& url,
      content::LoginDelegate::LoginAuthRequiredCallback callback);
  // Sends credentials, or cancels when they're null. False when `dialog_id`
  // isn't held.
  bool AnswerLogin(const std::string& dialog_id,
                   const std::optional<std::pair<std::u16string, std::u16string>>&
                       credentials);

  // Fullscreen inside the surface: the page's element fills the surface's
  // viewport; the user's window doesn't change.
  bool fullscreen() const { return fullscreen_; }
  void SetFullscreen(bool fullscreen);

  // The surface's own clipboard.
  struct Clipboard {
    std::u16string text;
    std::u16string html;
    GURL url;
    uint64_t sequence = 0;
  };
  const Clipboard& clipboard() const { return clipboard_; }
  void SetClipboard(std::u16string text, std::u16string html, GURL url);

  base::WeakPtr<AgentSurfaceOwner> owner() const { return owner_; }
  bool holds_dialogs() const { return holds_dialogs_; }
  // Set on a popup between its creation and its adoption by the owner.
  void set_pending_popup(bool pending) { pending_popup_ = pending; }
  bool pending_popup() const { return pending_popup_; }

 private:
  friend WebContentsUserData;
  AgentSurface(content::WebContents* contents,
               base::WeakPtr<AgentSurfaceOwner> owner,
               OriginScope scope);

  struct ApprovedNavigation {
    GURL url;
    std::optional<int64_t> navigation_id;
  };

  struct HeldDialog {
    HeldDialog();
    HeldDialog(HeldDialog&&);
    HeldDialog& operator=(HeldDialog&&);
    ~HeldDialog();
    bool prompt = false;
    content::JavaScriptDialogManager::DialogClosedCallback callback;
  };
  class HeldLogin;

  base::WeakPtr<AgentSurfaceOwner> owner_;
  OriginScope scope_;
  std::optional<ApprovedNavigation> approved_navigation_;
  bool holds_dialogs_ = false;
  bool pending_popup_ = false;
  int next_dialog_ = 0;
  std::map<std::string, HeldDialog> dialogs_;
  struct ArmedFiles {
    content::WeakDocumentPtr document;
    std::vector<base::FilePath> files;
  };
  struct HeldFileChooser {
    bool IsLive() const;

    std::string id;
    content::WeakDocumentPtr document;
    scoped_refptr<content::FileSelectListener> listener;
    blink::mojom::FileChooserParams::Mode mode;
    base::RepeatingCallback<bool()> request_is_live;
  };
  std::optional<ArmedFiles> armed_files_;
  std::optional<std::vector<std::string>> chosen_files_;
  int next_chooser_ = 0;
  std::optional<HeldFileChooser> file_chooser_;
  int next_login_ = 0;
  std::map<std::string, base::WeakPtr<HeldLogin>> logins_;
  bool fullscreen_ = false;
  Clipboard clipboard_;
  base::WeakPtrFactory<AgentSurface> weak_factory_{this};

  WEB_CONTENTS_USER_DATA_KEY_DECL();
};

// Hooks for upstream code. Each is false or null for ordinary tabs; for an
// agent surface it refuses and reports the interference.
bool IsAgentSurface(content::WebContents* contents);
// window.open, target=_blank, modified clicks: no new tab or window.
bool RefuseNewContents(content::WebContents* source);
// IsWebContentsCreationOverridden for a window.open from `opener`: false (let
// content create the popup, with its opener) when `opener` is in an agent
// surface whose owner adopts popups; true (create nothing) for any other agent
// surface, which RefuseNewContents then reports. Unused for ordinary tabs.
bool OverridesPopupCreation(content::RenderFrameHost* opener);
// WebContentsCreated: a popup of an agent surface is offered to its owner
// before it loads, so it starts as an agent surface.
void PopupCreated(content::WebContents* source,
                  content::WebContents* new_contents);
// AddNewContents: nullopt for ordinary tabs. For an agent surface, the adopted
// popup (now owned by the surface's owner), or null when it was refused, in
// which case `new_contents` is destroyed by the caller.
std::optional<content::WebContents*> TakeNewContents(
    content::WebContents* source,
    std::unique_ptr<content::WebContents>& new_contents,
    const GURL& target_url);
// CloseContents from the page (window.close()): its owner learns the page
// closed itself before the tab goes.
void CloseRequested(content::WebContents* contents);
// window.focus() and ActivateContents: an agent surface takes page focus
// inside itself and never activates its tab or window. True when handled.
bool RefuseActivation(content::WebContents* contents);
// Pointer lock would capture the user's real pointer: refused.
bool RefuseExclusiveAccess(content::WebContents* contents);
// Fullscreen of an agent surface stays inside it (AgentSurface::SetFullscreen).
// Each is nullopt for ordinary tabs.
std::optional<bool> CanEnterFullscreen(content::WebContents* contents);
bool EnterFullscreen(content::WebContents* contents);
bool ExitFullscreen(content::WebContents* contents);
std::optional<bool> IsFullscreen(const content::WebContents* contents);
// RunFileChooser: true when the agent surface answered or holds it.
bool RunFileChooser(content::RenderFrameHost* frame,
                    scoped_refptr<content::FileSelectListener>& listener,
                    const blink::mojom::FileChooserParams& params,
                    base::RepeatingCallback<bool()> request_is_live = {});
// CreateLoginDelegate: nullopt for ordinary tabs; for an agent surface, a
// delegate that holds the prompt for its owner (never the browser's dialog).
std::optional<std::unique_ptr<content::LoginDelegate>> CreateLoginDelegate(
    content::WebContents* contents,
    const net::AuthChallengeInfo& auth_info,
    const GURL& url,
    content::LoginDelegate::LoginAuthRequiredCallback& callback);
// The download bubble and its animation in the user's window.
bool RefuseDownloadUi(content::WebContents* contents);
// The user's clipboard: an agent surface's pages use the surface's own
// (surface_clipboard.h), so these refuse what still reaches the system one.
bool RefuseClipboardWrite(content::RenderFrameHost* frame);
bool RefuseClipboardRead(content::RenderFrameHost* frame);
// The dialog manager for agent surfaces, or null for ordinary tabs: a dialog
// is held for the owner's answer when the surface holds dialogs, else answered
// as dismissed.
content::JavaScriptDialogManager* GetDialogManager(
    content::WebContents* contents);
void AddNavigationThrottle(content::NavigationThrottleRegistry& registry);

}  // namespace aux::actor

#endif  // CHROME_BROWSER_AUX_ACTOR_AGENT_SURFACE_H_
