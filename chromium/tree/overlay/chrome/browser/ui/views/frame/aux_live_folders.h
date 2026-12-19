// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIVE_FOLDERS_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIVE_FOLDERS_H_

#include <cstdint>
#include <functional>
#include <memory>
#include <set>
#include <string>
#include <string_view>
#include <vector>

#include "base/callback_list.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/supports_user_data.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/types/expected.h"
#include "base/values.h"
#include "chrome/browser/ui/views/frame/aux_live_folder_marks.h"
#include "chrome/browser/ui/views/frame/aux_native_task_feed.h"
#include "components/prefs/pref_change_registrar.h"
#include "url/gurl.h"

class BrowserWindowInterface;
class Profile;

namespace aux::organization {
struct Delta;
}

namespace content {
class WebContents;
}

namespace aux {
// Live folders, the browser's half: the
// sidebar's marks on a live folder and its unread links, the folder's menu
// items, and the feeds a page names. A live folder is an ordinary folder the
// daemon fills from its source; the daemon knows which folders are live and
// which links are unread, and this asks it through the fixed `liveFolders`
// procedures under the profile's own account. One per profile; off-the-record
// profiles have none, nor does a profile with Live folders switched off in
// Settings › Experiments (aux_experiments.h).
class AuxLiveFolders final : public base::SupportsUserData::Data {
 public:
  using Kind = live_folders::Kind;
  using State = live_folders::State;
  using Mark = live_folders::Mark;
  // A feed a page names, or the page itself when it is one.
  struct FoundFeed {
    GURL url;
    std::u16string title;
  };
  using FeedsCallback = base::OnceCallback<void(std::vector<FoundFeed>)>;

  // Null for an off-the-record profile, or with Live folders switched off.
  static AuxLiveFolders* For(Profile* profile);
  // Existing instance for `profile`, without creating one or starting RPCs.
  static AuxLiveFolders* IfExists(Profile* profile);
  bool has_loaded_marks() const { return has_loaded_marks_; }
  // The feeds the page in `contents` names, in its order, each once: read
  // from the page as it is, nothing fetched. Empty for a page that names none.
  static void FindFeeds(content::WebContents& contents, FeedsCallback done);
  // Settings › Live Folders: the New dialog for Space `space_id`, its address
  // `url` filled in (a feed, or a page that names several); one folder's Edit.
  static std::string NewRoute(std::string_view space_id, const GURL& url);
  static std::string EditRoute(std::string_view id);
  // A tab of `profile` came forward showing entry `entry_id`: an unread
  // link's dot goes now.
  static void Opened(Profile* profile, std::string_view entry_id);

  explicit AuxLiveFolders(Profile& profile);
  AuxLiveFolders(const AuxLiveFolders&) = delete;
  AuxLiveFolders& operator=(const AuxLiveFolders&) = delete;
  ~AuxLiveFolders() override;

  // The live folder whose folder entry is `entry_id`, if it is one.
  const Mark* FolderMark(std::string_view entry_id) const;
  // Whether `entry_id` is a link the person hasn't opened yet.
  bool IsUnread(std::string_view entry_id) const;
  // Whether the live folder `entry_id` holds any unread link.
  bool FolderHasUnread(std::string_view entry_id) const;
  // How the folder is doing, in a line: "Updated 3 minutes ago",
  // "Couldn't update: …", "Updating…", "Waiting to update on this Mac".
  static std::u16string StatusText(const Mark& mark);

  // `changed` runs whenever the marks change. A new watcher is a sidebar
  // appearing, so the marks are read again (once for every watcher that
  // subscribes in the same turn).
  base::CallbackListSubscription Observe(base::RepeatingClosure changed);
  // Reads the marks again.
  void Refresh();
  // A window of this profile came forward: the marks are read again, at most
  // once a minute.
  void WindowActivated();

  // A live folder's menu items, by the live folder's id. Each reads the marks
  // again once the daemon answers.
  void Update(const std::string& id);
  void MarkAllRead(const std::string& id);
  // The folder and its links stay, as an ordinary folder.
  void StopUpdating(const std::string& id);
  // A new live folder in Space `space_id` that follows `feed`. Should the
  // daemon refuse, Settings' New dialog opens with the address, and says why.
  void Create(BrowserWindowInterface& browser, const std::string& space_id, const GURL& feed);

 private:
  struct Call {
    Call(std::string method, bool mutation, base::DictValue input,
         AuxNativeTaskFeed::RpcCallback done);
    Call(Call&&);
    Call& operator=(Call&&);
    ~Call();
    std::string method;
    bool mutation;
    base::DictValue input;
    AuxNativeTaskFeed::RpcCallback done;
  };
  // A fixed `liveFolders` procedure; waits for the feed to bind the account.
  void Rpc(std::string method, bool mutation, base::DictValue input,
           AuxNativeTaskFeed::RpcCallback done);
  void FeedUpdated(const AuxNativeTaskFeed::Snapshot& snapshot);
  void FailWaiting(const std::string& why);
  // `asked` is the read's place in `reads_`.
  void MarksRead(uint64_t asked, int64_t asked_ms, base::expected<base::Value, std::string> reply);
  // A menu item for live folder `id`: shown done at once, and `held` keeps
  // `id` until the daemon answers.
  using Ids = live_folders::Ids;
  void Act(Ids live_folders::Pending::* held, const std::string& id, std::string method);
  // A call that changes what the daemon holds; `settled` hears whether it
  // went, and the marks are read again after it.
  using Settled = base::OnceCallback<void(bool done)>;
  void Mutate(std::string method, base::DictValue input, Settled settled);
  void Mutated(const std::string& method, Settled settled,
               base::expected<base::Value, std::string> reply);
  void BindOrganization();
  void OrganizationChanged(const organization::Delta& delta);
  // The person opened `entry_ids`: their dots go now, and the daemon hears
  // of them together a moment later.
  void Seen(const std::vector<std::string>& entry_ids);
  // Tells the daemon of the opened links it hasn't heard of; those it
  // couldn't take are told again a little later.
  void ReportSeen();
  void SeenReported(std::vector<std::string> entry_ids, bool done);
  // `pending_` laid over `marks` and `unread`.
  void LayPending(std::vector<Mark>& marks, live_folders::Unread& unread) const;
  // When the entry was last active, as the organization says now; 0 unknown.
  uint64_t LastActive(std::string_view entry_id) const;

  raw_ptr<Profile> profile_;
  std::unique_ptr<AuxNativeTaskFeed> feed_;
  // The feed has bound the account and answered since the last failed call.
  bool feed_ready_ = false;
  std::vector<Call> waiting_;
  base::OneShotTimer waiting_deadline_;

  std::vector<Mark> marks_;
  live_folders::Unread unread_;
  live_folders::Pending pending_;
  // Opened links on their way to the daemon.
  std::set<std::string, std::less<>> reporting_;
  base::OneShotTimer seen_report_;
  base::TimeDelta seen_retry_;
  live_folders::ReadOrder reads_;

  base::RepeatingClosureList observers_;
  bool reading_ = false, read_again_ = false, read_posted_ = false, has_loaded_marks_ = false;
  base::TimeTicks activation_read_;

  base::CallbackListSubscription organization_ready_, organization_changes_;
  base::OneShotTimer organization_settle_;
  PrefChangeRegistrar live_switch_;
  base::WeakPtrFactory<AuxLiveFolders> weak_{this};
};
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIVE_FOLDERS_H_
