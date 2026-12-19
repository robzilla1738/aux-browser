// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CHATS_TRANSPORT_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CHATS_TRANSPORT_H_

#include <map>
#include <memory>
#include <optional>
#include <string>
#include <vector>
#include "base/callback_list.h"
#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/values.h"
#include "chrome/browser/ui/views/frame/aux_chats_model.h"
#include "chrome/browser/ui/views/frame/aux_daemon_event_bus.h"
#include "chrome/browser/ui/views/frame/aux_library_model.h"
#include "chrome/browser/ui/views/frame/aux_menu_bar_model.h"

class BrowserWindowInterface;
class Profile;
namespace network { class SimpleURLLoader; }
namespace aux {
class AuxWindowSeen;
// Whether `browser`'s window is on screen: neither hidden (a put-away Space)
// nor minimized. Background polls slow down while it isn't.
bool AuxWindowShown(BrowserWindowInterface* browser);
// Each window tracks one poll and any pending actions.
// Retire them when the window changes profiles.
class AuxChatsTransport {
 public:
  using Updated = base::RepeatingCallback<void(const std::vector<Chat>&)>;
  using LibraryUpdated = base::RepeatingCallback<void(const Library&)>;
  // The menu bar item's feed for `account`; null once it is no longer known.
  using MenuBarUpdated = base::RepeatingCallback<void(int account, const MenuBarFeed*)>;
  struct ActionResult {
    int status = 0;
    std::optional<base::Value> body;
    bool ok() const { return status == 200; }
  };
  using ActionDone = base::OnceCallback<void(ActionResult)>;
  // kStopAll interrupts every chat the agent is working on.
  enum class BulkAction { kMarkAllRead, kArchiveAllChats, kStopAll };
  void PerformBulkAction(BulkAction action, ActionDone done);
  base::WeakPtr<AuxChatsTransport> GetWeakPtr() { return weak_.GetWeakPtr(); }
  explicit AuxChatsTransport(BrowserWindowInterface& browser, Updated updated);
  ~AuxChatsTransport();
  void Start();
  void Stop();
  void Refresh();
  // While set, each poll also reads the Library's feed; a null callback stops it.
  void WatchLibrary(LibraryUpdated updated);
  // While set, each poll also reads the menu bar item's feed; a null callback stops it.
  void WatchMenuBar(MenuBarUpdated updated);
  // Captures actual current account/profile before auth and rechecks on reply.
  void PerformAction(std::string session, std::string action,
                     base::DictValue input, ActionDone done);
  // Settles (or with `settled` false unsettles) `sessions` in one request, the
  // daemon's settle route; its reply names the chats it `changed`.
  void SettleChats(std::vector<std::string> sessions, bool settled, ActionDone done);
  // The Agent's custom avatar (PNG bytes) for `account`; nullopt on any failure.
  using AvatarDone = base::OnceCallback<void(std::optional<std::string>)>;
  void FetchAgentAvatar(int account, AvatarDone done);
  // The Library's full-text search: up to `limit` chats whose messages match
  // `query`, newest first, each with its match. nullopt when it couldn't be read.
  using SearchDone = base::OnceCallback<void(std::optional<std::vector<Chat>>)>;
  void SearchChats(std::string query, int limit, SearchDone done);
  bool running() const { return running_; }
  bool IsEventBusConnected() const;
  std::optional<int> account_id() const { return account_id_; }
 private:
  using AccountDone = base::OnceCallback<void(std::optional<int>)>;
  using Loaded = base::OnceCallback<void(int, std::optional<std::string>)>;
  bool ScopeCurrent() const;
  // The bound account, read once per binding epoch: the read revalidates the
  // daemon's signature, too costly for every poll. A sign-in, sign-out or
  // rebind rotates the epoch and so reads it again.
  void ResolveAccount(AccountDone done);
  // Whether `account` is still the one read for the current epoch, for
  // replies that arrive after it may have changed.
  bool StillAccount(int account) const;
  void PollAccount(std::optional<int> account);
  void PollAuthorized(int account, bool retried, std::optional<std::string> token);
  void PollLoaded(int account, bool retried, int status,
                  std::optional<std::string> body);
  void PollFinished();
  void LibraryLoaded(int account, uint64_t generation, std::string authorization,
                     int status, std::optional<std::string> body);
  void ResetLibraryPoll();
  void MenuBarLoaded(int account, uint64_t generation, int status,
                     std::optional<std::string> body);
  void ResetMenuBarPoll();
  void EnsureEventBusSubscription(int account);
  void OnEventBusUpdate(AuxDaemonEventBus::Update update);
  void OnWindowVisibilityChanged();
  void OnProfileBindingChanged();
  void OnDaemonStateChanged();
  void RequestFreshRefresh();
  void Schedule();
  void Tick();
  void ActionAuthorized(int account, std::string session, std::string action,
                        base::DictValue input, ActionDone done,
                        std::optional<std::string> token);
  void Load(std::string path, int account, std::string authorization,
            std::optional<std::string> input, size_t response_limit, Loaded loaded);
  base::WeakPtr<BrowserWindowInterface> browser_;
  base::WeakPtr<Profile> profile_;
  base::FilePath profile_path_;
  std::string space_id_;
  Updated updated_;
  LibraryUpdated library_updated_;
  bool running_ = false;
  bool poll_pending_ = false;
  bool refresh_again_ = false;
  bool library_refresh_again_ = false;
  bool bypass_fresh_cache_ = false;
  bool window_was_shown_ = false;
  // Polls in a row that got no answer; they space out the next ones.
  int failures_ = 0;
  std::optional<int> account_id_;
  std::optional<int> subscribed_account_;
  base::CallbackListSubscription event_bus_sub_;
  base::CallbackListSubscription binding_changed_;
  base::CallbackListSubscription daemon_state_sub_;
  std::unique_ptr<AuxWindowSeen> window_seen_;
  struct ResolvedAccount {
    std::string epoch;
    std::optional<int> account;
  };
  std::optional<ResolvedAccount> resolved_;
  // The revisions last applied; polls ask only for changes since them.
  std::optional<int64_t> library_revision_;
  bool library_pending_ = false;
  uint64_t library_generation_ = 0;
  std::optional<LibraryFeed> library_pages_;
  std::optional<int64_t> chats_revision_;
  MenuBarUpdated menu_bar_updated_;
  std::optional<int64_t> menu_bar_revision_;
  bool menu_bar_pending_ = false;
  bool menu_bar_refresh_again_ = false;
  uint64_t menu_bar_generation_ = 0;
  base::OneShotTimer timer_;
  base::TimeTicks last_poll_;
  uint64_t next_request_ = 0;
  std::map<uint64_t, std::unique_ptr<network::SimpleURLLoader>> requests_;
  base::WeakPtrFactory<AuxChatsTransport> weak_{this};
};
}  // namespace aux
#endif
