// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ACTOR_AUX_ACTOR_HANDLER_H_
#define CHROME_BROWSER_AUX_ACTOR_AUX_ACTOR_HANDLER_H_

#include <map>
#include <memory>
#include <optional>
#include <string>

#include "base/memory/weak_ptr.h"
#include "chrome/browser/aux/actor/agent_surface.h"
#include "chrome/browser/aux/actor/confirmations.h"
#include "chrome/browser/aux/actor/headless_surface.h"
#include "chrome/browser/aux/actor/origin_scope.h"
#include "chrome/browser/aux/actor/space_window_wait.h"
#include "chrome/browser/devtools/protocol/aux_actor.h"
#include "chrome/browser/devtools/protocol/aux_actor_handler_factory.h"
#include "url/gurl.h"

namespace aux::actor {

// The AuxActor CDP domain defined in AuxActor.pdl
// for one authenticated browser session. The session owns its surfaces: when
// it closes, their tasks stop, their tabs are released to the user, and their
// headless pages are destroyed.
class Handler : public DomainHandler,
                public protocol::AuxActor::Backend,
                public AgentSurfaceOwner {
 public:
  explicit Handler(protocol::UberDispatcher* dispatcher);
  Handler(const Handler&) = delete;
  Handler& operator=(const Handler&) = delete;
  ~Handler() override;

  // protocol::AuxActor::Backend:
  protocol::DispatchResponse GetVersion(
      protocol::String* out_contract,
      std::unique_ptr<protocol::Array<protocol::String>>* out_methods,
      std::unique_ptr<protocol::Array<protocol::String>>* out_kinds,
      std::unique_ptr<protocol::Array<protocol::String>>* out_actions,
      std::unique_ptr<protocol::Array<protocol::String>>* out_wait_until,
      std::unique_ptr<protocol::Array<protocol::String>>* out_events,
      std::unique_ptr<protocol::Array<protocol::String>>* out_features) override;
  void CreateSurface(
      const protocol::String& chat,
      std::optional<protocol::String> space_id,
      const protocol::String& kind,
      std::optional<protocol::String> url,
      std::unique_ptr<protocol::Array<protocol::String>> allowed_origins,
      std::optional<protocol::String> navigation,
      std::optional<protocol::String> confirmations,
      std::optional<protocol::String> dialogs,
      std::unique_ptr<CreateSurfaceCallback> callback) override;
  protocol::DispatchResponse DestroySurface(const protocol::String& chat,
                                            const protocol::String& surface_id,
                                            protocol::String* out_contract,
                                            bool* out_destroyed) override;
  protocol::DispatchResponse ListSurfaces(
      const protocol::String& chat,
      protocol::String* out_contract,
      std::unique_ptr<protocol::Array<protocol::AuxActor::Surface>>*
          out_surfaces) override;
  void Observe(const protocol::String& chat,
               const protocol::String& surface_id,
               std::optional<int> since,
               std::optional<protocol::String> scope,
               std::optional<protocol::String> since_hash,
               std::unique_ptr<ObserveCallback> callback) override;
  void ObserveTarget(const protocol::String& target_id,
                     std::optional<protocol::String> scope,
                     std::optional<protocol::String> since_hash,
                     std::unique_ptr<ObserveTargetCallback> callback) override;
  void Act(const protocol::String& chat,
           const protocol::String& surface_id,
           int observation_id,
           std::unique_ptr<protocol::Array<protocol::AuxActor::Action>> actions,
           std::optional<bool> stop_on_failure,
           std::optional<protocol::String> approved_origin,
           std::optional<protocol::String> observe,
           std::optional<bool> since,
           std::optional<int> settle_ms,
           std::optional<int> settle_quiet_ms,
           std::unique_ptr<ActCallback> callback) override;
  protocol::DispatchResponse Stop(
      const protocol::String& chat,
      std::optional<protocol::String> surface_id,
      protocol::String* out_contract,
      std::unique_ptr<protocol::Array<protocol::String>>* out_surface_ids)
      override;
  // Pending in slice 1: each answers `unsupported`.
  protocol::DispatchResponse Describe(
      const protocol::String& chat,
      const protocol::String& surface_id,
      int observation_id,
      std::unique_ptr<protocol::Array<protocol::AuxActor::Target>> targets,
      protocol::String* out_contract,
      std::unique_ptr<protocol::Array<protocol::AuxActor::DescribedTarget>>*
          out_targets) override;
  void Capture(const protocol::String& chat,
               const protocol::String& surface_id,
               const protocol::String& space_id,
               int observation_id,
               std::optional<int> x,
               std::optional<int> y,
               std::optional<int> width,
               std::optional<int> height,
               std::optional<protocol::String> format,
               std::optional<int> quality,
               std::optional<double> scale,
               std::optional<bool> marks,
               std::optional<bool> full_page,
               std::unique_ptr<CaptureCallback> callback) override;
  protocol::DispatchResponse Respond(const protocol::String& chat,
                                     const protocol::String& surface_id,
                                     const protocol::String& dialog_id,
                                     bool accept,
                                     std::optional<protocol::String> prompt_text,
                                     std::optional<protocol::String> origin,
                                     std::unique_ptr<protocol::Array<protocol::String>> files,
                                     std::optional<protocol::String> username,
                                     std::optional<protocol::String> password,
                                     protocol::String* out_contract,
                                     bool* out_handled) override;
  protocol::DispatchResponse SetOriginScope(
      const protocol::String& chat,
      const protocol::String& surface_id,
      std::unique_ptr<protocol::Array<protocol::String>> allowed_origins,
      std::optional<protocol::String> navigation,
      protocol::String* out_contract,
      std::unique_ptr<protocol::Array<protocol::String>>* out_allowed_origins,
      protocol::String* out_navigation) override;
  // Live: holds surfaces at the dispatch boundary until resume.
  protocol::DispatchResponse Pause(
      const protocol::String& chat,
      std::optional<protocol::String> surface_id,
      const protocol::String& reason,
      protocol::String* out_contract,
      std::unique_ptr<protocol::Array<protocol::String>>* out_surface_ids)
      override;
  protocol::DispatchResponse SetViewport(const protocol::String& chat,
                                         const protocol::String& surface_id,
                                         int width,
                                         int height,
                                         protocol::String* out_contract) override;
  protocol::DispatchResponse Clipboard(const protocol::String& chat,
                                       const protocol::String& surface_id,
                                       std::optional<protocol::String> text,
                                       std::optional<protocol::String> html,
                                       protocol::String* out_contract,
                                       protocol::String* out_text,
                                       protocol::String* out_html) override;
  protocol::DispatchResponse Resume(
      const protocol::String& chat,
      std::optional<protocol::String> surface_id,
      protocol::String* out_contract,
      std::unique_ptr<protocol::Array<protocol::String>>* out_surface_ids)
      override;
  protocol::DispatchResponse WatchConsole(const protocol::String& target_id,
                                          std::optional<bool> enabled,
                                          protocol::String* out_contract,
                                          bool* out_enabled) override;
  protocol::DispatchResponse GetConsoleMessages(
      const protocol::String& target_id,
      std::optional<int> since,
      std::optional<bool> clear,
      protocol::String* out_contract,
      std::unique_ptr<protocol::Array<protocol::AuxActor::ConsoleMessage>>*
          out_messages) override;

  // AgentSurfaceOwner:
  void OnInterference(content::WebContents& contents,
                      Interference interference) override;
  void OnNavigationBlocked(content::WebContents& contents,
                           const GURL& url) override;
  bool OnDialogOpened(content::WebContents& contents,
                      const std::string& dialog_id,
                      std::string_view kind,
                      const std::u16string& message,
                      const std::u16string& default_prompt,
                      const url::Origin& origin) override;
  void OnFileChooserOpened(content::WebContents& contents,
                           const std::string& dialog_id,
                           std::string_view mode,
                           const std::vector<std::string>& accept) override;
  void OnAuthRequired(content::WebContents& contents,
                      const std::string& dialog_id,
                      const GURL& url,
                      const std::string& realm,
                      const std::string& scheme,
                      bool is_proxy) override;
  bool OnPopupCreated(content::WebContents& opener,
                      content::WebContents& popup) override;
  content::WebContents* OnPopupShown(
      content::WebContents& opener,
      std::unique_ptr<content::WebContents>& popup,
      const GURL& target_url) override;
  void OnCloseRequested(content::WebContents& contents) override;

 private:
  class Surface;
  class Batch;
  class ConsoleWatcher;

  // createSurface once the Space's window is known: nullopt for an unknown
  // Space, no window for needsWindow, else a new agent tab in `target->window`.
  void CreateSurfaceIn(std::string chat,
                       std::optional<std::string> requested,
                       GURL start,
                       OriginScope scope,
                       ConfirmationDelegate::Mode confirmations,
                       bool hold_dialogs,
                       std::unique_ptr<CreateSurfaceCallback> callback,
                       std::optional<SpaceWindow> target);
  // createSurface for kind headless: a page in the Space's loaded profile, in
  // no window. needsWindow when that profile isn't loaded; nothing loads it.
  void CreateHeadless(std::string chat,
                      std::optional<std::string> requested,
                      std::optional<std::string> chat_space,
                      GURL start,
                      OriginScope scope,
                      ConfirmationDelegate::Mode confirmations,
                      bool hold_dialogs,
                      std::unique_ptr<CreateSurfaceCallback> callback);
  // Ends an adopted popup whose task couldn't take it.
  void FinishPopup(std::string id, bool ok);
  // Answers createSurface once the new surface's task holds it, then starts
  // `start` if non-blank so visibility/capture is active before navigation.
  void FinishCreate(std::string id,
                    GURL start,
                    std::unique_ptr<CreateSurfaceCallback> callback,
                    bool ok);
  // A headless page asked to close (window.close()).
  void OnHeadlessPageClosed(base::WeakPtr<content::WebContents> contents);
  // The surface `surface_id` names if this session owns it for `chat`.
  Surface* Find(const std::string& chat, const std::string& surface_id);
  Surface* FindByContents(content::WebContents& contents);
  // Stops, releases and closes a surface's tab, or destroys its headless page;
  // `notify` sends surfaceClosed with `reason`.
  void Close(Surface* surface,
             bool notify,
             std::string_view reason = "destroyed");
  // Ends a surface the user or the browser closed.
  void OnSurfaceGone(Surface* surface, std::string_view reason);
  void FinishBatch(Surface* surface);
  void OnConsoleWatcherGone(const std::string& target_id);

  std::unique_ptr<protocol::AuxActor::Frontend> frontend_;
  // Set while the session closes: confirmations refused then send nothing.
  bool closing_ = false;
  std::map<std::string, std::unique_ptr<Surface>> surfaces_;
  std::map<std::string, std::unique_ptr<ConsoleWatcher>> console_watchers_;
  uint64_t next_serial_ = 0;
  base::WeakPtrFactory<Handler> weak_factory_{this};
};

}  // namespace aux::actor

#endif  // CHROME_BROWSER_AUX_ACTOR_AUX_ACTOR_HANDLER_H_
