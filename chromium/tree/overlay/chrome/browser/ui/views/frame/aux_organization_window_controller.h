// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ORGANIZATION_WINDOW_CONTROLLER_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ORGANIZATION_WINDOW_CONTROLLER_H_
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <tuple>
#include <utility>
#include <vector>
#include "base/callback_list.h"
#include "base/timer/timer.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/values.h"
#include "components/prefs/pref_change_registrar.h"
#include "chrome/browser/aux/organization/organization_model.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_delegate.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/weak_document_ptr.h"
#include "url/gurl.h"
class BrowserWindowInterface;
class Profile;
namespace content { class WebContents; }
namespace aux {
class AuxOrganizationWindowController final : public OrganizationWindowDelegate,
                                              public TabStripModelObserver {
 public:
  explicit AuxOrganizationWindowController(BrowserWindowInterface&);
  ~AuxOrganizationWindowController() override;
  static AuxOrganizationWindowController* FromBrowser(BrowserWindowInterface*);
  static AuxOrganizationWindowController* GetForTabStripModel(const TabStripModel*);
  void RebindForProfileSwitch();
  void Shutdown();
  bool is_shutdown() const { return shutdown_; }
  // Bound to the ordinary-row projection before its organization
  // filter. No URL guesses or recursive eligibility query.
  void SetOrdinaryEligibility(base::RepeatingCallback<bool(const tabs::TabInterface&)>);
  void RefreshOrdinaryEligibility();
  // The window's tabs moved between the sidebar and the top (BrowserView).
  // With tabs across the top there is no sidebar to project the Space's lists,
  // so the window says itself which tabs are ordinary.
  void TabLayoutChanged();
  // Whether the strip across the top shows `tab`: the tabs of this window's
  // Space, the tab in front, and a tab no Space has taken yet. The sidebar
  // shows a Space the same way through its lists.
  std::string SitePreferenceSpace(const tabs::TabInterface& tab) const;
  bool ShowsInStrip(const tabs::TabInterface& tab) const;
  // Whether `tab` is an ordinary tab of the Space's list: the sidebar's rule
  // while it is there, the window's own with tabs across the top. A chat, the
  // agent's tabs and a bookmark's tab are not; the strip and the sidebar's
  // Tabs list show the same ones.
  bool OrdinaryEligible(const tabs::TabInterface& tab) const;
  // Open bookmarks have their own sidebar rows. They are still live tabs for
  // the horizontal strip and the switcher, even without an ordinary entry.
  std::optional<int64_t> OpenBookmarkNodeId(tabs::TabInterface& tab) const;
  // Whether anything says which tabs are ordinary: the sidebar's projection, or
  // this window's own rule with tabs across the top.
  bool HasOrdinaryEligibility() const;
  // With tabs across the top, the strip selects its own Cmd+1-9 place (index
  // -1 is the last): it knows what it shows. Null when it goes.
  void SetStripNumbering(base::RepeatingCallback<bool(int)> select) {
    strip_numbering_ = std::move(select);
  }
  void RestoreActiveSpace(const std::string&);
  bool IsProjectionReady() const override;
  bool IsProjectionReadyForUpdate(bool* cacheable) const;
  bool ShouldDisplayLogicalEntry(const std::string&) const override;
  bool ShouldDisplayPreviewEntry(const organization::Entry& entry) const;
  std::string ActiveSpaceId() const override;
  // Where this window reads its theme: its own preview while one runs, else its
  // Space. Previews use ThemePreviewScope, so they show in this window alone.
  std::string ThemeSpaceId() const;
  // The Space whose theme `browser` wears: its own, or for Peek and Little
  // Aux the Space of the window they came from (else the last one used), so a
  // small window matches the one it opens into.
  static std::string ThemeSpaceIdFor(BrowserWindowInterface* browser);
  const std::string& ThemePreviewScope() const { return theme_preview_scope_; }
  std::string SelectedLogicalTabId() const override;
  bool SelectSpace(const std::string&) override;
  void OpenLogicalTab(const std::string&, base::OnceCallback<void(bool)>) override;
  void SplitLogicalTabs(const std::string&, const std::string&, bool, bool,
                        base::OnceCallback<void(bool)>) override;
  void UnloadLogicalTab(const std::string&, base::OnceCallback<void(bool)>) override;
  void ArchiveLogicalEntry(const std::string&, base::OnceCallback<void(bool)>) override;
  void ArchiveFolderAndContents(const std::string&, base::OnceCallback<void(bool)>);
  // Archives them in one save, undone as one.
  void ArchiveLogicalEntries(std::vector<std::string>, base::OnceCallback<void(bool)>);
  // Puts a short note on this window's status line, with Undo when `undoable`.
  void AnnounceStatus(const std::u16string& message, const std::string& undo_token = {});
  // The Undo of the last archive the person asked for, once; empty after.
  std::string TakeArchiveUndoToken();
  base::CallbackListSubscription ObserveWindowState(base::RepeatingClosure) override;
  base::CallbackListSubscription ObserveSelectionChanged(SelectionCallback) override;
  base::CallbackListSubscription ObservePageChanged(PageCallback) override;
  base::CallbackListSubscription ObserveStatus(StatusCallback) override;
  // Remote canonical URL changes never navigate a live page implicitly.
  bool HasPendingSharedUpdate(const std::string&) const;
  // Presentation follows this window's retained live page; shared topology
  // and manually chosen titles stay authoritative in the logical record.
  organization::Entry EntryForDisplay(const organization::Entry&) const;
  // Restore/discard placeholders cannot replace the last committed title with
  // Chromium's display-URL fallback before an actual document has loaded.
  std::optional<std::u16string> ReadAutomaticTitle(tabs::TabInterface*) const;
  bool IsLogicalEntryProtected(const std::string&) const;
  bool IsLogicalTabSelected(const std::string&) const;
  // This window's live page for a logical tab, or null when it isn't loaded.
  content::WebContents* LoadedContents(const std::string&) const;
  // Tabs in the order the sidebar shows them: global pins first, then the
  // active Space's list with folders flattened. Ctrl+Tab and Cmd+1-9 use it.
  std::vector<std::string> SidebarOrder() const;
  // The other tab of the split `id` is open in, when it has a sidebar row.
  // A live pinned tab whose pin belongs to a Space other than the active one.
  bool IsPinOfAnotherSpace(const tabs::TabInterface& tab) const;
  // A live pinned tab whose pin is inside a pinned folder (a live folder's
  // link, say): the pins' folder row shows it, never a tile.
  bool IsPinInFolder(const tabs::TabInterface& tab) const;
  // The open tab showing this entry, or null while it isn't loaded here.
  tabs::TabInterface* LiveTabForLogicalId(const std::string& id) const;
  // The other tabs of `id`'s split, by logical id, in the split's own order.
  std::vector<std::string> SplitMembers(const std::string& id) const;
  // A row of the Space's list, as Bookmark All Tabs keeps it: a tab, with the
  // address and title its row shows, or a folder (an empty `url`) with what
  // is in it.
  struct ListedTab {
    ListedTab();
    ListedTab(ListedTab&&);
    ListedTab& operator=(ListedTab&&);
    ~ListedTab();
    std::u16string title;
    GURL url;
    std::vector<ListedTab> children;
  };
  // The Space's tabs as its sidebar lists them, loaded or not: its pins, then
  // its list, each folder as a folder and each pane of a split as its own tab.
  std::vector<ListedTab> ListedTabs() const;
  // Tabs are about to leave this window (Move to New Window). When the one in
  // front is among them, the Space shows its next page here first, as a close
  // does, so the window stays on its Space instead of closing with them.
  void ShowSpacePageWithout(const std::vector<tabs::TabInterface*>& leaving);
  // Cmd+1-8 and Cmd+9 (`index` -1 is the last): opens that tab of
  // SidebarOrder(). False when this window doesn't keep a sidebar list.
  static bool SelectNumberedTab(BrowserWindowInterface*, int index);
  // Cmd+Shift+T is about to reopen a closed tab: when it comes back with its
  // sidebar identity, it returns to the list instead of showing as recovery.
  void ExpectReopenedTab() { reopen_expected_until_ = base::TimeTicks::Now() + base::Seconds(3); }
  // What a tab closing into Recently Closed keeps of its entry: the id and,
  // when the person's close archived it here, the place it had in its list.
  void PopulateReopenExtraData(content::WebContents&, std::map<std::string, std::string>&) const;
  // Native row input only: select existing current-window ordinary views. The
  // caller's visible IDs restrict ranges; native selection owns the anchor.
  bool SelectLoadedLogicalTab(const std::string&, bool toggle, bool range,
                             const std::vector<std::string>& visible_ids);
  void ApplyPendingSharedUpdate(const std::string&, base::OnceCallback<void(bool)>);
  // Local rows derive from the native session identity and the durable archived
  // record. They are never new shared records or replacement WebContents.
  std::vector<organization::Entry> RecoveryEntries() const;
  bool IsRecoveryActive(const std::string&) const;
  bool ActivateRecovery(const std::string&);
  void CloseRecovery(const std::string&, base::OnceCallback<void(bool)>);
  // Ephemeral Ghost tabs of the active Space (aux_ghost.h): live-only rows,
  // never persisted to organization::Model, gone cleanly on close.
  static std::string GhostRowId(tabs::TabHandle handle);
  static bool IsGhostRowId(std::string_view id);
  std::vector<tabs::TabInterface*> GhostTabs() const;
  tabs::TabInterface* GhostTabForRowId(std::string_view id) const;
  bool IsGhostActive(std::string_view id) const;
  bool ActivateGhost(std::string_view id);
  void CloseGhost(std::string_view id);
  bool OpenGhostNormallyById(std::string_view id);
  // The sidebar's close button: a loaded view closes exactly as Cmd+W does;
  // an unloaded tab is archived, an unloaded pinned tab is left in place.
  void CloseLogicalTab(const std::string&, base::OnceCallback<void(bool)>);
  void CommitLibraryTabPlacement(tabs::TabHandle);
  void KeepIndependentCopy(const std::string&, base::OnceCallback<void(bool)>);
  base::ListValue SnapshotViews() const;
  // Root close gate: handled/refused means stop the original close. A browser
  // closing all tabs is separate and leaves its shared logical records intact.
  bool HandleClose(tabs::TabHandle);
  void CancelManualUnload(content::WebContents*);
  bool IsExplicitUnload(tabs::TabHandle) const;
  bool ready(bool* cacheable = nullptr) const;
 private:
  // Opens or brings forward a tab entry. A person's open waits out a save in
  // flight; a Space's own page (ShowSpacePage) is decided at once instead.
  void OpenLogicalTabNow(const std::string& id, base::OnceCallback<void(bool)> reply,
                         bool wait_for_save);
  class PageObserver;
  struct ManualClose {
    tabs::TabHandle target;
    content::WeakDocumentPtr document;
    base::WeakPtr<Profile> profile;
    std::string logical, view_document, url, generation;
  };
  void ContinueManualClose(ManualClose);
  struct ManualUnload {
    ~ManualUnload();
    content::WeakDocumentPtr document;
    base::OnceCallback<void(bool)> reply;
  };
  void FinishManualUnload(tabs::TabHandle, bool);
  std::map<tabs::TabHandle, ManualUnload> manual_unloads_;
  struct AutomaticArchive;
  void InvalidateAutomaticArchive(tabs::TabHandle, uint64_t activated_at = 0);
  bool AutomaticArchiveStillEligible() const;
  void AutomaticArchiveCommitted(const std::string& operation_id, bool committed);
  void ContinueAutomaticArchive();
  void FinishAutomaticArchive(const std::string& operation_id, bool success);
  struct ViewRecord {
    std::string logical_id, view_id, document_id, loaded_url, shared_url, pending_shared_url;
    std::unique_ptr<PageObserver> observer;
    std::optional<organization::TitleMode> title_mode;
  };
  std::optional<tabs::TabHandle> FindLocalView(const std::string&) const;
  void ReleaseIfMovedOut(base::WeakPtr<content::WebContents>, const std::string& logical_id);
  void BindFreshIdentity();
  void Bind();
  void QueueReconcile();
  void Reconcile();
  void PublishNavigations();
  void RecordActivation(tabs::TabHandle);
  enum class MetadataFlush { kDue, kClosingWindow, kBeforeArchive };
  void PublishTabMetadata(MetadataFlush flush);
  void TitleChanged(tabs::TabHandle);
  void PageStateChanged(tabs::TabHandle);
  struct TitleWrite;
  std::optional<TitleWrite> PrepareTitle(tabs::TabHandle);
  void ScheduleTitles();
  bool ArchiveOneClosedNewTab();
  // A page left open under a closed (archived) record becomes an ordinary tab
  // again, as its own new record, one per pass. True when one started.
  bool AdoptOneRecovery();
  void MaybeRunCleanup();
  void CleanupNext();
  bool CanCleanup(const std::string&) const;
  void NavigationCommitted(tabs::TabHandle);
  void DocumentChanged(tabs::TabHandle);
  void PersistIdentity(tabs::TabHandle, const std::string&);
  void PersistSpace();
  // After a Space is selected: show its page, or start it on a new tab.
  friend class AuxSpaceSelectionBrowserTest;
  void SwitchSpace(const std::string& id, const organization::Snapshot&);
  std::optional<std::string> TransientChatId(const tabs::TabInterface&) const;
  void RememberSpaceChat();
  bool RestoreSpaceChat();
  // `leaving` are on their way out of this window and are not shown.
  void ShowSpacePage(const organization::Snapshot&,
                     const std::vector<const tabs::TabInterface*>& leaving = {});
  void Notify();
  bool Current() const;
  // True while this window's tabs are across the top.
  bool HorizontalLayout() const;
  bool StripEligible(const tabs::TabInterface& tab) const;
  bool Protected(tabs::TabInterface*, bool include_unload_events = true) const;
  // Protected() decides what Aux may close on its own; a close the person asked
  // for only waits for the page's own unload handlers.
  bool CloseViewNow(tabs::TabHandle, bool historical = false);
  // `historical` puts the tab in Recently Closed, so Cmd+Shift+T brings it
  // back: true only for a close the person asked for.
  bool CloseRequestedView(tabs::TabHandle, bool historical = false);
  bool UnloadViewNow(tabs::TabHandle);
  void ArchiveEntry(const std::string&, bool allow_pinned_folder, base::OnceCallback<void(bool)>, bool automated = false);
  void ArchiveEntries(std::vector<std::string>, bool allow_pinned_folder, base::OnceCallback<void(bool)>, bool automated = false);
  void EnsureSavedThenClose(tabs::TabHandle, base::OnceCallback<void(bool)>);
  void OnTabStripModelChanged(TabStripModel*, const TabStripModelChange&,
                              const TabStripSelectionChange&) override;
  void OnTabPinnedStateChanged(tabs::TabInterface*, int) override;
  void OnTabStripModelDestroyed(TabStripModel*) override;
  void TabGroupedStateChanged(TabStripModel*, std::optional<tab_groups::TabGroupId>,
                              std::optional<tab_groups::TabGroupId>, tabs::TabInterface*, int) override;
  void OnTabGroupChanged(const TabGroupChange&) override;
  // A split forming, changing panes or coming apart changes which tabs share a
  // sidebar row, with no tab strip change of its own.
  void OnSplitTabChanged(const SplitTabChange&) override;
  void OnTabCloseCancelled(const tabs::TabInterface*) override;
  base::WeakPtr<BrowserWindowInterface> browser_;
  raw_ptr<Profile> profile_ = nullptr;
  raw_ptr<TabStripModel> model_ = nullptr;
  // Tab strip indices, built on first use after a change to the strip.
  int TabIndex(const tabs::TabInterface* tab) const;
  mutable std::map<tabs::TabHandle, int> tab_indices_;
  struct SpaceChatSelection {
    tabs::TabHandle tab;
    content::WeakDocumentPtr document;
    std::string chat_id;
  };
  std::map<std::string, SpaceChatSelection> space_chat_selections_;
  std::string active_space_, restored_space_;
  // Where the active Space sat, to find its neighbour if it's deleted.
  uint64_t active_space_order_ = 0;
  // The Space whose theme this window last drew.
  std::string themed_space_;
  const std::string theme_preview_scope_;
  std::map<tabs::TabHandle, ViewRecord> views_;
  // By logical and recovery id, rebuilt only when views_ membership/ids change.
  std::map<std::string, tabs::TabHandle> local_views_;
  bool views_dirty_ = true;
  // Logical IDs with a non-empty pending_shared_url, rebuilt lazily on query.
  mutable std::set<std::string> pending_shared_ids_;
  mutable bool pending_shared_dirty_ = true;
  // Cached ready() result for the current vertical sidebar strip/snapshot/space state.
  mutable std::optional<bool> cached_ready_;
  mutable uint64_t cached_ready_revision_ = 0;
  mutable std::string cached_ready_space_;
  // What the last Reconcile told observers; the strip changing always counts.
  std::pair<uint64_t, std::string> reconciled_;
  bool strip_changed_ = false;
  // Unregistered ordinary views still observe their first native commit.
  std::map<tabs::TabHandle, std::unique_ptr<PageObserver>> candidate_observers_;
  // Live-only observers for Ghost tabs so title/URL/favicon/audio updates repaint.
  std::map<tabs::TabHandle, std::unique_ptr<PageObserver>> ghost_observers_;
  std::set<tabs::TabHandle> explicit_unloads_;
  // Pages AdoptOneRecovery is turning back into ordinary tabs.
  std::set<tabs::TabHandle> adopting_;
  // The Space each not-yet-registered tab was opened in.
  std::map<tabs::TabHandle, std::string> inserted_space_;
  base::TimeTicks reopen_expected_until_;
  // The place each entry the person closed had before its archive moved it,
  // newest last, for Recently Closed to keep (PopulateReopenExtraData).
  std::vector<std::pair<std::string, uint64_t>> closed_orders_;
  // A close re-asked once after its page moved on mid-close.
  std::set<tabs::TabHandle> retried_closes_;
  std::map<tabs::TabHandle, ManualClose> deferred_manual_closes_;
  // Closes and archives asked for while an earlier save is still settling run
  // in order once it settles, rather than failing.
  struct DeferredArchive {
    std::vector<std::string> ids;
    bool allow_pinned_folder = false;
    base::OnceCallback<void(bool)> reply;
  };
  std::vector<DeferredArchive> deferred_archives_;
  base::RepeatingCallbackList<void(const std::u16string&, const std::string&)> status_observers_;
  std::string archive_undo_token_;
  std::set<tabs::TabHandle> dirty_navigation_;
  std::set<tabs::TabHandle> dirty_titles_;
  std::map<tabs::TabHandle, uint64_t> dirty_activation_;
  // Activity times are written together once this runs out, or at Shutdown.
  base::OneShotTimer activity_flush_;
  bool activity_due_ = false;
  // Page titles settle while pages load; they are written together once this
  // runs out. Structural changes and navigations still write at once.
  base::OneShotTimer title_flush_;
  bool titles_due_ = false;
  // One startup-cleanup archive or its exact compensation. Reconciliation is
  // awakened by genuine storage settlement, never by a polling/reclose loop.
  std::unique_ptr<AutomaticArchive> automatic_archive_;
  std::vector<std::string> cleanup_ids_;
  size_t cleanup_cursor_ = 0;
  bool cleanup_running_ = false, cleanup_waiting_ = false;
  base::RepeatingTimer cleanup_timer_;
  PrefChangeRegistrar fresh_identity_;
  bool shutdown_ = false;
  bool reconcile_queued_ = false, registering_ = false, opening_ = false;
  base::CallbackListSubscription ready_subscription_, model_changes_, settled_, session_restored_, activation_;
  base::RepeatingClosureList observers_;
  base::RepeatingCallbackList<void(bool, bool)> selection_observers_;
  base::RepeatingCallbackList<void(const std::string&)> page_observers_;
  bool notified_ready_ = false;
  base::RepeatingCallback<bool(const tabs::TabInterface&)> ordinary_eligible_;
  base::RepeatingCallback<bool(int)> strip_numbering_;
  base::WeakPtrFactory<AuxOrganizationWindowController> weak_{this};
};
}  // namespace aux
#endif
