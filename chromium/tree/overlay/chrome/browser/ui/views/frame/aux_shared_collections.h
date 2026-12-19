// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SHARED_COLLECTIONS_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SHARED_COLLECTIONS_H_

#include <memory>
#include <string>
#include <string_view>
#include <utility>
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
#include "chrome/browser/ui/views/frame/aux_native_task_feed.h"
#include "ui/views/bubble/bubble_border.h"

class BrowserWindowInterface;
class Profile;

namespace views {
class View;
}

namespace aux {
// Shared Collections, the browser's
// half: the sidebar's Share items and its link marks. One per profile; it asks
// the daemon's fixed `collections` procedures under the profile's own account,
// holds the latest marks and says when they change. Off-the-record profiles
// have none: they share nothing and ask nothing.
class AuxSharedCollections final : public base::SupportsUserData::Data {
 public:
  enum class Kind { kSpace, kFolder };
  enum class Mark { kNone, kShared, kFollowing };
  // A Space's or folder's Share items.
  enum class Command { kShare, kCopyLink, kStopSharing, kStopFollowing };
  // A Space or folder of this person's that is shared: `source_id` is the
  // Space's or folder entry's id, `id` the collection's.
  struct Shared {
    Kind kind;
    std::string source_id, id, url;
  };
  // A Space or folder that follows someone's collection: `target_id` is the
  // Space or folder entry here, `id` the following's own id.
  struct Following {
    Kind kind;
    std::string target_id, id, url;
    std::u16string title;
  };
  struct Tab {
    std::u16string title;
    std::string url;
  };

  // Null for an off-the-record profile.
  static AuxSharedCollections* For(Profile* profile);
  // `collections.share` sources. Tabs keep only web addresses
  // (http and https, no user name or password), at most 500.
  static base::DictValue SpaceSource(const std::string& space_id);
  static base::DictValue FolderSource(const std::string& entry_id);
  static base::DictValue TabsSource(const std::u16string& title, const std::vector<Tab>& tabs);

  explicit AuxSharedCollections(Profile& profile);
  AuxSharedCollections(const AuxSharedCollections&) = delete;
  AuxSharedCollections& operator=(const AuxSharedCollections&) = delete;
  ~AuxSharedCollections() override;

  const Shared* SharedFor(Kind kind, std::string_view source_id) const;
  const Following* FollowingFor(Kind kind, std::string_view target_id) const;
  Mark MarkFor(Kind kind, std::string_view id) const;
  // The Space's or folder's Share items as the marks are now, in menu order:
  // Share, or Copy Share Link and Stop Sharing; then Stop Following.
  std::vector<Command> CommandsFor(Kind kind, std::string_view id) const;
  static int LabelFor(Command command, Kind kind);

  // `changed` runs whenever the marks change. A new watcher is a sidebar
  // appearing, so the marks are read again (once for every watcher that
  // subscribes in the same turn).
  base::CallbackListSubscription Observe(base::RepeatingClosure changed);
  void Refresh();
  // A window of this profile came forward: the marks are read again, at most
  // once a minute.
  void WindowActivated();

  // Runs `command` for the Space or folder `id`, as the marks are when it
  // runs. Stop Sharing asks first, in a sheet from `anchor` with `arrow`, else
  // from the top of the page. Each says how it went in the window's toast (the
  // sidebar's, else the browser's own) and reads the marks again.
  void Run(BrowserWindowInterface& browser, Command command, Kind kind, const std::string& id,
           views::View* anchor = nullptr,
           views::BubbleBorder::Arrow arrow = views::BubbleBorder::LEFT_TOP);
  // Shares `source` (a set of tabs, or as Run's Share).
  void Share(BrowserWindowInterface& browser, base::DictValue source);

 private:
  // The button a note carries: none, Manage (Settings › Shared) or Sign In
  // (Settings › Account).
  enum class NoteAction { kNone, kManage, kSignIn };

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
  // A fixed `collections` procedure; waits for the feed to bind the account.
  void Rpc(std::string method, bool mutation, base::DictValue input,
           AuxNativeTaskFeed::RpcCallback done);
  void FeedUpdated(const AuxNativeTaskFeed::Snapshot& snapshot);
  void FailWaiting(const std::string& why);
  void ReadMarks();
  void MarksRead(base::expected<base::Value, std::string> reply);
  void BindOrganization();
  void ShareAnswered(base::WeakPtr<BrowserWindowInterface> browser,
                     base::expected<base::Value, std::string> reply);
  void CopyLink(BrowserWindowInterface& browser, const std::string& url);
  // Copies `url` and shows `note`, with Manage.
  void Copy(base::WeakPtr<BrowserWindowInterface> browser,
            const std::string& url,
            std::u16string note);
  void AskToStop(BrowserWindowInterface& browser, Kind kind, const std::string& id,
                 views::View* anchor, views::BubbleBorder::Arrow arrow);
  void StopSharing(BrowserWindowInterface& browser, const std::string& id);
  void StopFollowing(BrowserWindowInterface& browser, const std::string& following_id);
  // A one-line note, with `action`'s button.
  void Note(base::WeakPtr<BrowserWindowInterface> browser, std::u16string message,
            NoteAction action = NoteAction::kNone);
  void HideNote();

  raw_ptr<Profile> profile_;
  std::unique_ptr<AuxNativeTaskFeed> feed_;
  // The feed has bound the account and answered since the last failed call.
  bool feed_ready_ = false;
  std::vector<Call> waiting_;
  base::OneShotTimer waiting_deadline_;

  std::vector<Shared> shared_;
  std::vector<Following> following_;
  base::RepeatingClosureList observers_;
  bool reading_ = false, read_again_ = false, read_posted_ = false;
  base::TimeTicks activation_read_;

  base::CallbackListSubscription organization_ready_, organization_changes_;
  base::OneShotTimer organization_settle_;

  base::WeakPtr<BrowserWindowInterface> note_window_;
  base::OneShotTimer note_timer_;
  base::WeakPtrFactory<AuxSharedCollections> weak_{this};
};
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SHARED_COLLECTIONS_H_
