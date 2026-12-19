// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_TABS_AUX_CHAT_TAB_OWNER_H_
#define CHROME_BROWSER_UI_TABS_AUX_CHAT_TAB_OWNER_H_
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <vector>
#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "components/tabs/public/tab_interface.h"
class BrowserWindowInterface;
class Profile;
namespace content {
class WebContents;
}
namespace aux {
class BookmarkTabAssociations;
// A chat can be associated with a tab the agent did not create.
// Track the chat projection and tab ownership independently.
class AuxChatTabOwner final : public TabStripModelObserver {
 public:
  struct Classification {
    bool agent_installed = false;
    bool suppress_auto_expansion = false;
  };
  using CurrentAccount = base::RepeatingCallback<std::optional<int>()>;
  using Classify = base::RepeatingCallback<std::optional<Classification>()>;
  struct SourceEffects {
    base::RepeatingClosure expand_chats;
  };
  AuxChatTabOwner(BrowserWindowInterface&, TabStripModel&, BookmarkTabAssociations&,
                 CurrentAccount, Classify, SourceEffects,
                 base::RepeatingClosure changed);
  ~AuxChatTabOwner() override;
  void SetChats(const std::vector<std::string>& ids);
  bool Select(const std::string& id, const std::string& location = {});
  // Gets `id` ready to open, as the Library's hover intent asks. The tab
  // Select would activate starts loading if it is waiting to (restored or
  // discarded). With no tab, the chat's page loads hidden, outside the tab
  // strip, and Select puts that page in the tab it opens instead of loading it
  // again. One chat is warm at a time; true if `id` is now warm or loading.
  bool Warm(const std::string& id);
  // The hidden page warmed for `id`, if Select has not taken it, goes a
  // second from now, unless `id` is warmed again first.
  void Cool(const std::string& id);
  void SelectNewChat();
  // Show the chat document as an ordinary tab.
  // This is not tab ownership and never authorizes closing it.
  void MarkOrdinaryTab(tabs::TabHandle);
  const std::set<tabs::TabHandle>& ordinary_chat_tab_handles() const {
    return ordinary_chat_tabs_;
  }
  std::optional<tabs::TabHandle> represented_new_chat() const {
    return ScopeCurrent() ? represented_new_chat_ : std::nullopt;
  }
  std::optional<tabs::TabHandle> clicked_new_chat() const {
    return ScopeCurrent() ? clicked_new_chat_ : std::nullopt;
  }
  std::optional<tabs::TabHandle> pending_new_chat() const {
    return ScopeCurrent() ? pending_new_chat_ : std::nullopt;
  }
  bool represented_new_chat_active() const;
  bool OpenInNewTab(const std::string& id);
  // Call before opening the rename dialog, including on double click.
  void SettleForRename(const std::string& id);
  std::optional<std::string> SelectedChat();
  std::optional<std::string> Association(tabs::TabHandle) const;
  void Reconcile();
  void Retire();
  const std::set<tabs::TabHandle>& split_handles() const { return split_handles_; }
 private:
  struct PendingSelection {
    std::string id;
    std::optional<tabs::TabHandle> previous;
    tabs::TabHandle selected;
    bool created;
  };
  bool ScopeCurrent() const;
  int Index(tabs::TabHandle) const;
  int Find(const std::string&, int account, const Classification&,
           std::optional<tabs::TabHandle> excluded = std::nullopt,
           bool include_ordinary = false) const;
  void Bind(tabs::TabInterface&, const std::string&, int account,
            const Classification&);
  bool IsNewChat(tabs::TabInterface&);
  bool InvolvesChat(tabs::TabInterface*, int account) const;
  bool Trackable(const tabs::TabInterface&, const Classification&) const;
  void Clear(tabs::TabHandle);
  bool RepresentsNewChat(tabs::TabHandle, int account);
  void RefreshRepresentedNewChat(int account);
  void SchedulePendingNewChat(tabs::TabHandle);
  void ClearPendingNewChat(tabs::TabHandle);
  void PendingNewChatExpired();
  // Returns whether this tab currently shows a chat route.
  bool ReconcileTab(tabs::TabInterface&, int account);
  void OnTabStripModelChanged(TabStripModel*, const TabStripModelChange&,
                             const TabStripSelectionChange&) override;
  void OnTabChangedAt(tabs::TabInterface*, TabChangeType) override;
  void OnTabStripModelDestroyed(TabStripModel*) override;
  void OnSplitTabChanged(const SplitTabChange&) override;
  base::WeakPtr<BrowserWindowInterface> browser_;
  base::WeakPtr<Profile> profile_;
  raw_ptr<TabStripModel> model_;
  raw_ptr<BookmarkTabAssociations> bookmarks_;
  SourceEffects effects_;
  CurrentAccount account_;
  Classify classify_;
  base::RepeatingClosure changed_;
  std::set<std::string> chats_;
  // Includes chat URLs without a task association, so navigating away from
  // one still clears the active chat projection.
  std::set<tabs::TabHandle> chat_document_tabs_;
  std::optional<int> reconciled_account_;
  std::set<tabs::TabHandle> ordinary_chat_tabs_;
  std::set<tabs::TabHandle> split_handles_;
  std::map<tabs::TabHandle, std::string> associations_;
  std::map<tabs::TabHandle, std::string> pending_navigation_;
  std::map<tabs::TabHandle, base::TimeTicks> associated_at_;
  std::optional<PendingSelection> pending_selection_;
  std::optional<tabs::TabHandle> clicked_new_chat_;
  std::optional<tabs::TabHandle> represented_new_chat_;
  std::optional<tabs::TabHandle> pending_new_chat_;
  base::OneShotTimer new_chat_timer_;
  // The page Warm loaded for a chat with no tab, until Select takes it or
  // Cool, another Warm, the account changing or Retire drops it.
  struct WarmPage {
    std::string id;
    int account;
    std::unique_ptr<content::WebContents> contents;
  };
  std::unique_ptr<content::WebContents> TakeWarm(const std::string& id,
                                                 int account);
  std::optional<WarmPage> warm_;
  base::OneShotTimer cool_timer_;
  bool processing_snapshot_ = false;
  bool retired_ = false;
  base::WeakPtrFactory<AuxChatTabOwner> weak_{this};
};
}  // namespace aux
#endif
