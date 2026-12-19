// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/ui/tabs/aux_chat_tab_owner.h"

#include <tuple>
#include <utility>

#include "base/check.h"
#include "base/functional/bind.h"
#include "base/trace_event/trace_event.h"
#include "chrome/app/chrome_command_ids.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/tab_contents/tab_util.h"
#include "chrome/browser/ui/browser_commands.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/navigator/browser_navigator.h"
#include "chrome/browser/ui/navigator/browser_navigator_params.h"
#include "chrome/browser/ui/tabs/aux_chat_tab_association.h"
#include "chrome/browser/ui/tabs/tab_enums.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/tabs/tab_strip_user_gesture_details.h"
#include "chrome/browser/ui/views/frame/aux_bookmark_tab_associations.h"
#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/web_contents.h"
#include "ui/base/window_open_disposition.h"
#include "ui/gfx/geometry/rect.h"

namespace aux {
namespace {

// A warmed page is kept this long after the pointer leaves its row.
constexpr auto kWarmRetention = base::Seconds(1);
// How long a tab leaving the new chat page still counts as the new chat.
constexpr auto kDraftNavigationTimeout = base::Milliseconds(1250);

}  // namespace

AuxChatTabOwner::AuxChatTabOwner(BrowserWindowInterface& browser,
                                 TabStripModel& model,
                                 BookmarkTabAssociations& bookmarks,
                                 CurrentAccount account,
                                 Classify classify,
                                 SourceEffects effects,
                                 base::RepeatingClosure changed)
    : browser_(browser.GetWeakPtr()),
      profile_(browser.GetProfile()->GetWeakPtr()),
      model_(&model),
      bookmarks_(&bookmarks),
      effects_(std::move(effects)),
      account_(std::move(account)),
      classify_(std::move(classify)),
      changed_(std::move(changed)) {
  CHECK(account_ && classify_ && changed_ && effects_.expand_chats);
  CHECK(browser.GetTabStripModel() == &model);
  for (int i = 0; i < model_->count(); ++i) {
    auto* tab = model_->GetTabAtIndex(i);
    if (tab->GetSplit()) {
      split_handles_.insert(tab->GetHandle());
    }
  }
  model_->AddObserver(this);
}

AuxChatTabOwner::~AuxChatTabOwner() {
  Retire();
}

bool AuxChatTabOwner::ScopeCurrent() const {
  return !retired_ && browser_ && profile_ && model_ &&
         browser_->GetProfile() == profile_.get() &&
         browser_->GetTabStripModel() == model_;
}

void AuxChatTabOwner::Retire() {
  retired_ = true;
  weak_.InvalidateWeakPtrs();
  TabStripModelObserver::StopObservingAll(this);
  model_ = nullptr;
  pending_selection_.reset();
  warm_.reset();
  cool_timer_.Stop();
  new_chat_timer_.Stop();
  pending_new_chat_.reset();
  represented_new_chat_.reset();
  clicked_new_chat_.reset();
}

void AuxChatTabOwner::SetChats(const std::vector<std::string>& ids) {
  if (!ScopeCurrent()) {
    return;
  }
  chats_ = {ids.begin(), ids.end()};
  const bool already_processing = std::exchange(processing_snapshot_, true);
  auto alive = weak_.GetWeakPtr();
  // Reconcile can retire this owner; restore only a surviving one.
  Reconcile();
  if (alive) {
    processing_snapshot_ = already_processing;
  }
}

int AuxChatTabOwner::Index(tabs::TabHandle handle) const {
  if (!ScopeCurrent()) {
    return TabStripModel::kNoTab;
  }
  for (int i = 0; i < model_->count(); ++i) {
    if (model_->GetTabAtIndex(i)->GetHandle() == handle) {
      return i;
    }
  }
  return TabStripModel::kNoTab;
}

std::optional<std::string> AuxChatTabOwner::Association(
    tabs::TabHandle handle) const {
  if (!ScopeCurrent() || Index(handle) == TabStripModel::kNoTab) {
    return std::nullopt;
  }
  const auto entry = associations_.find(handle);
  return entry == associations_.end() ? std::nullopt
                                      : std::make_optional(entry->second);
}

bool AuxChatTabOwner::Trackable(const tabs::TabInterface& tab,
                               const Classification& classification) const {
  return classification.agent_installed && !tab.IsPinned() && !tab.GetSplit() &&
         !ordinary_chat_tabs_.contains(tab.GetHandle()) &&
         !IsPlacedAuxLibraryTab(*tab.GetContents()) &&
         !split_handles_.contains(tab.GetHandle());
}

int AuxChatTabOwner::Find(const std::string& id, int account,
                          const Classification& classification,
                          std::optional<tabs::TabHandle> excluded,
                          bool include_ordinary) const {
  // An association on the active tab wins at once; else the last associated
  // tab, then the active tab showing the chat, then the first one.
  int explicit_match = TabStripModel::kNoTab;
  int active_url = TabStripModel::kNoTab;
  int first_url = TabStripModel::kNoTab;
  auto* window = AuxOrganizationWindowController::FromBrowser(browser_.get());
  for (int i = 0; i < model_->count(); ++i) {
    auto* tab = model_->GetTabAtIndex(i);
    if (excluded == tab->GetHandle() ||
        (window &&
         window->SitePreferenceSpace(*tab) != window->ActiveSpaceId())) {
      continue;
    }
    const auto found = associations_.find(tab->GetHandle());
    if (found != associations_.end() && found->second == id) {
      if (i == model_->active_index()) {
        return i;
      }
      explicit_match = i;
      continue;
    }
    if (!include_ordinary && IsPlacedAuxLibraryTab(*tab->GetContents())) {
      continue;
    }
    if (ChatIdFromWebContents(*tab->GetContents(), account) == id) {
      if (i == model_->active_index()) {
        active_url = i;
      }
      if (first_url == TabStripModel::kNoTab) {
        first_url = i;
      }
    }
  }
  if (explicit_match != TabStripModel::kNoTab) {
    return explicit_match;
  }
  return active_url != TabStripModel::kNoTab ? active_url : first_url;
}

bool AuxChatTabOwner::Warm(const std::string& id) {
  if (!ScopeCurrent() || id.empty()) {
    return false;
  }
  auto alive = weak_.GetWeakPtr();
  const auto account = account_.Run();
  if (!alive || !ScopeCurrent() || !account) {
    return false;
  }
  const auto classification = classify_.Run();
  if (!alive || !ScopeCurrent() || !classification) {
    return false;
  }
  if (const int index = Find(id, *account, *classification);
      index != TabStripModel::kNoTab) {
    auto& controller = model_->GetWebContentsAt(index)->GetController();
    if (!controller.NeedsReload()) {
      return false;
    }
    controller.LoadIfNecessary();
    return true;
  }
  // Select opens a new tab only for an installed agent.
  if (!classification->agent_installed) {
    return false;
  }
  if (warm_ && warm_->id == id && warm_->account == *account &&
      !warm_->contents->IsCrashed()) {
    cool_timer_.Stop();
    return true;
  }
  cool_timer_.Stop();
  // Made as a new tab's page is: hidden, and laid out at the tab's size.
  // Loading it is not showing it, so the chat is not marked read yet.
  const GURL url = ChatURL(*account, id);
  content::WebContents::CreateParams params(
      profile_.get(), tab_util::GetSiteInstanceForNewTab(profile_.get(), url));
  params.initially_hidden = true;
  auto* active = model_->GetActiveWebContents();
  if (active) {
    params.context = active->GetNativeView();
  }
  auto contents = content::WebContents::Create(params);
  if (active) {
    contents->Resize(gfx::Rect(active->GetContainerBounds().size()));
  }
  content::NavigationController::LoadURLParams load(url);
  load.transition_type = ui::PAGE_TRANSITION_LINK;
  contents->GetController().LoadURLWithParams(load);
  warm_ = WarmPage{id, *account, std::move(contents)};
  return true;
}

void AuxChatTabOwner::Cool(const std::string& id) {
  if (!warm_ || warm_->id != id) {
    return;
  }
  cool_timer_.Start(FROM_HERE, kWarmRetention,
                    base::BindOnce(
                        [](AuxChatTabOwner* owner, std::string id) {
                          if (owner->warm_ && owner->warm_->id == id) {
                            owner->warm_.reset();
                          }
                        },
                        base::Unretained(this), id));
}

std::unique_ptr<content::WebContents> AuxChatTabOwner::TakeWarm(
    const std::string& id, int account) {
  cool_timer_.Stop();
  auto warm = std::exchange(warm_, std::nullopt);
  if (!warm || warm->id != id || warm->account != account ||
      warm->contents->IsCrashed()) {
    return nullptr;
  }
  return std::move(warm->contents);
}

bool AuxChatTabOwner::Select(const std::string& id,
                             const std::string& location) {
  if (!ScopeCurrent() || id.empty()) {
    return false;
  }
  auto alive = weak_.GetWeakPtr();
  const auto account = account_.Run();
  if (!alive || !ScopeCurrent() || !account) {
    return false;
  }
  const auto classification = classify_.Run();
  if (!alive || !ScopeCurrent() || !classification) {
    return false;
  }
  std::optional<tabs::TabHandle> previous;
  if (auto* active = model_->GetActiveTab()) {
    previous = active->GetHandle();
  }
  const GURL url(ChatURL(*account, id).spec() + location);
  int existing = Find(id, *account, *classification);
  if (!location.empty() && existing != TabStripModel::kNoTab &&
      ChatIdFromURL(model_->GetWebContentsAt(existing)->GetVisibleURL(),
                    *account) != id) {
    // A chat can also own a page it browsed; a place in the transcript opens
    // in a tab showing the chat.
    existing = TabStripModel::kNoTab;
    for (int i = 0; i < model_->count(); ++i) {
      if (ChatIdFromURL(model_->GetWebContentsAt(i)->GetVisibleURL(),
                        *account) == id) {
        existing = i;
        break;
      }
    }
  }
  if (existing != TabStripModel::kNoTab) {
    auto* tab = model_->GetTabAtIndex(existing);
    if (Trackable(*tab, *classification)) {
      pending_selection_ =
          PendingSelection{id, previous, tab->GetHandle(), false};
      pending_navigation_.erase(tab->GetHandle());
      associations_[tab->GetHandle()] = id;
      associated_at_[tab->GetHandle()] = base::TimeTicks::Now();
    }
    model_->ActivateTabAt(existing);
    if (!location.empty() && alive && ScopeCurrent()) {
      NavigateParams params(browser_.get(), url, ui::PAGE_TRANSITION_LINK);
      params.disposition = WindowOpenDisposition::kCurrentTab;
      params.source_contents = model_->GetActiveWebContents();
      Navigate(&params);
    }
    if (alive && ScopeCurrent()) {
      changed_.Run();
    }
    return true;
  }
  if (!classification->agent_installed) {
    return false;
  }
  // The page the row's hover warmed goes in the new tab as it is; a place in
  // the transcript asks for another address, so it loads afresh.
  auto warm = location.empty() ? TakeWarm(id, *account) : nullptr;
  std::optional<NavigateParams> route;
  if (warm) {
    route.emplace(browser_.get(), std::move(warm));
    route->url = url;
  } else {
    route.emplace(browser_.get(), url, ui::PAGE_TRANSITION_LINK);
  }
  route->disposition = WindowOpenDisposition::kNewForegroundTab;
  Navigate(&*route);
  if (!alive || !ScopeCurrent()) {
    return false;
  }
  auto* contents = route->navigated_or_inserted_contents.get();
  const int index = contents ? model_->GetIndexOfWebContents(contents)
                             : TabStripModel::kNoTab;
  if (index == TabStripModel::kNoTab) {
    return false;
  }
  auto* tab = model_->GetTabAtIndex(index);
  if (Trackable(*tab, *classification)) {
    pending_selection_ = PendingSelection{id, previous, tab->GetHandle(), true};
    associations_[tab->GetHandle()] = id;
    pending_navigation_[tab->GetHandle()] = id;
    associated_at_[tab->GetHandle()] = base::TimeTicks::Now();
  }
  changed_.Run();
  return true;
}

void AuxChatTabOwner::MarkOrdinaryTab(tabs::TabHandle handle) {
  if (!ScopeCurrent() || Index(handle) == TabStripModel::kNoTab) {
    return;
  }
  ordinary_chat_tabs_.insert(handle);
  Clear(handle);
  if (pending_selection_ && pending_selection_->selected == handle) {
    pending_selection_.reset();
  }
  MarkAuxLibraryTab(*handle.Get()->GetContents());
  if (auto* window =
          AuxOrganizationWindowController::FromBrowser(browser_.get())) {
    window->CommitLibraryTabPlacement(handle);
  }
}

bool AuxChatTabOwner::OpenInNewTab(const std::string& id) {
  if (!ScopeCurrent() || id.empty()) {
    return false;
  }
  auto alive = weak_.GetWeakPtr();
  const auto account = account_.Run();
  if (!alive || !ScopeCurrent() || !account) {
    return false;
  }
  const auto classification = classify_.Run();
  if (!alive || !ScopeCurrent() || !classification) {
    return false;
  }
  // A tab already showing the chat, ordinary ones included, is used rather
  // than opening another.
  const int existing =
      Find(id, *account, *classification, std::nullopt, /*include_ordinary=*/true);
  if (existing != TabStripModel::kNoTab) {
    MarkOrdinaryTab(model_->GetTabAtIndex(existing)->GetHandle());
    model_->ActivateTabAt(
        existing, TabStripUserGestureDetails(
                      TabStripUserGestureDetails::GestureType::kNone));
    if (alive && ScopeCurrent()) {
      changed_.Run();
    }
    return true;
  }
  if (!classification->agent_installed) {
    return false;
  }
  NavigateParams route(browser_.get(), AuxLibraryTabURL(ChatURL(*account, id)),
                       ui::PAGE_TRANSITION_LINK);
  route.disposition = WindowOpenDisposition::kNewForegroundTab;
  Navigate(&route);
  if (!alive || !ScopeCurrent()) {
    return false;
  }
  auto* contents = route.navigated_or_inserted_contents.get();
  const int index = contents ? model_->GetIndexOfWebContents(contents)
                             : TabStripModel::kNoTab;
  if (index == TabStripModel::kNoTab) {
    return false;
  }
  MarkOrdinaryTab(model_->GetTabAtIndex(index)->GetHandle());
  changed_.Run();
  return true;
}

bool AuxChatTabOwner::IsNewChat(tabs::TabInterface& tab) {
  auto alive = weak_.GetWeakPtr();
  const auto classification = classify_.Run();
  if (!alive || !ScopeCurrent() || !classification ||
      !Trackable(tab, *classification)) {
    return false;
  }
  return IsNewChatDocument(*tab.GetContents(), *profile_);
}

void AuxChatTabOwner::SelectNewChat() {
  if (!ScopeCurrent()) {
    return;
  }
  const bool had_representation = represented_new_chat_.has_value();
  auto alive = weak_.GetWeakPtr();
  // Whether the command ran or not, the active tab it leaves is recorded only
  // if it is the new chat.
  chrome::ExecuteCommand(browser_.get(), IDC_AUX_OPEN_NEW_CHAT);
  if (!alive || !ScopeCurrent()) {
    return;
  }
  if (!had_representation) {
    if (auto* tab = model_->GetActiveTab()) {
      const auto handle = tab->GetHandle();
      const bool eligible = IsNewChat(*tab);
      if (!alive || !ScopeCurrent()) {
        return;
      }
      if (eligible && Index(handle) != TabStripModel::kNoTab) {
        clicked_new_chat_ = handle;
      }
    }
  }
  Reconcile();
}

bool AuxChatTabOwner::represented_new_chat_active() const {
  if (!ScopeCurrent() || !represented_new_chat_) {
    return false;
  }
  auto* active = model_->GetActiveTab();
  return active && active->GetHandle() == *represented_new_chat_;
}

void AuxChatTabOwner::ClearPendingNewChat(tabs::TabHandle handle) {
  if (pending_new_chat_ != handle) {
    return;
  }
  new_chat_timer_.Stop();
  pending_new_chat_.reset();
}

void AuxChatTabOwner::SchedulePendingNewChat(tabs::TabHandle handle) {
  if (!ScopeCurrent() || Index(handle) == TabStripModel::kNoTab) {
    return;
  }
  // Reconciling again keeps the deadline already running.
  if (pending_new_chat_ == handle && new_chat_timer_.IsRunning()) {
    return;
  }
  pending_new_chat_ = handle;
  new_chat_timer_.Start(FROM_HERE, kDraftNavigationTimeout, this,
                        &AuxChatTabOwner::PendingNewChatExpired);
}

void AuxChatTabOwner::PendingNewChatExpired() {
  if (!ScopeCurrent() || !pending_new_chat_) {
    return;
  }
  const auto handle = *pending_new_chat_;
  pending_new_chat_.reset();
  if (clicked_new_chat_ == handle) {
    clicked_new_chat_.reset();
  }
  if (represented_new_chat_ == handle) {
    represented_new_chat_.reset();
  }
  Reconcile();
}

bool AuxChatTabOwner::RepresentsNewChat(tabs::TabHandle handle, int account) {
  auto* tab = handle.Get();
  if (!tab || !tab->GetContents() || associations_.contains(handle)) {
    return false;
  }
  auto alive = weak_.GetWeakPtr();
  const bool new_chat = IsNewChat(*tab);
  if (!alive || !ScopeCurrent()) {
    return false;
  }
  if (!new_chat && pending_new_chat_ != handle &&
      represented_new_chat_ != handle) {
    return false;
  }
  // A drag can show this window a tab not yet in its strip; check membership
  // only for a real candidate.
  const int index = Index(handle);
  if (index == TabStripModel::kNoTab) {
    return false;
  }
  if (new_chat) {
    ClearPendingNewChat(handle);
    return true;
  }
  if (pending_new_chat_ == handle) {
    return true;
  }
  // Just left the new chat page for a chat the list doesn't have yet: still
  // the new chat, for a moment.
  const auto id =
      ChatIdFromWebContents(*model_->GetWebContentsAt(index), account);
  if (!id || chats_.contains(*id)) {
    return false;
  }
  SchedulePendingNewChat(handle);
  return true;
}

void AuxChatTabOwner::RefreshRepresentedNewChat(int account) {
  auto alive = weak_.GetWeakPtr();
  std::optional<tabs::TabHandle> selected;
  const auto consider = [&](tabs::TabHandle handle) {
    if (RepresentsNewChat(handle, account)) {
      selected = handle;
    }
  };
  // The active tab, then the one already representing it, then tab order.
  if (auto* active = model_->GetActiveTab()) {
    consider(active->GetHandle());
  }
  if (!alive || !ScopeCurrent()) {
    return;
  }
  if (!selected && represented_new_chat_) {
    consider(*represented_new_chat_);
  }
  if (!alive || !ScopeCurrent()) {
    return;
  }
  if (!selected) {
    std::vector<tabs::TabHandle> handles;
    for (int i = 0; i < model_->count(); ++i) {
      handles.push_back(model_->GetTabAtIndex(i)->GetHandle());
    }
    for (const auto handle : handles) {
      consider(handle);
      if (!alive || !ScopeCurrent()) {
        return;
      }
      if (selected) {
        break;
      }
    }
  }
  represented_new_chat_ = selected;
  if (pending_new_chat_ && pending_new_chat_ != selected) {
    new_chat_timer_.Stop();
    pending_new_chat_.reset();
  }
}

void AuxChatTabOwner::Clear(tabs::TabHandle handle) {
  associations_.erase(handle);
  pending_navigation_.erase(handle);
  associated_at_.erase(handle);
}

void AuxChatTabOwner::SettleForRename(const std::string& id) {
  if (!ScopeCurrent() || !pending_selection_) {
    return;
  }
  const auto selection = std::exchange(pending_selection_, std::nullopt);
  if (selection->id != id) {
    return;
  }
  auto alive = weak_.GetWeakPtr();
  // Only the exact tab this owner opened for this click may be closed; a tab
  // that merely shows the chat is the person's.
  if (selection->created) {
    const int index = Index(selection->selected);
    if (index != TabStripModel::kNoTab) {
      Clear(selection->selected);
      ordinary_chat_tabs_.erase(selection->selected);
      model_->CloseWebContentsAt(index, TabCloseTypes::CLOSE_USER_GESTURE);
      if (!alive || !ScopeCurrent()) {
        return;
      }
    }
  }
  if (selection->previous) {
    const int index = Index(*selection->previous);
    if (index != TabStripModel::kNoTab) {
      model_->ActivateTabAt(index);
      if (!alive || !ScopeCurrent()) {
        return;
      }
    }
  }
  changed_.Run();
}

bool AuxChatTabOwner::ReconcileTab(tabs::TabInterface& tab, int account) {
  auto alive = weak_.GetWeakPtr();
  const bool new_chat = IsNewChat(tab);
  if (!alive || !ScopeCurrent()) {
    return false;
  }
  const auto handle = tab.GetHandle();
  if (new_chat) {
    Clear(handle);
    ordinary_chat_tabs_.erase(handle);
    return true;
  }
  const auto id = ChatIdFromWebContents(*tab.GetContents(), account);
  if (id) {
    pending_navigation_.erase(handle);
    if (chats_.contains(*id)) {
      const auto classification = classify_.Run();
      if (!alive || !ScopeCurrent() || !classification) {
        return true;
      }
      Bind(tab, *id, account, *classification);
    }
    return true;
  }
  // A chat tab still on its way to the chat keeps its association.
  if (pending_navigation_.contains(handle) && associations_.contains(handle)) {
    return false;
  }
  if (associations_.contains(handle) &&
      !tab.GetContents()->GetController().GetLastCommittedEntry()) {
    return false;
  }
  Clear(handle);
  ordinary_chat_tabs_.erase(handle);
  return false;
}

void AuxChatTabOwner::Reconcile() {
  if (!ScopeCurrent()) {
    return;
  }
  TRACE_EVENT("browser", "AuxChatTabOwner::Reconcile");
  auto alive = weak_.GetWeakPtr();
  const auto account = account_.Run();
  if (!alive || !ScopeCurrent() || !account) {
    return;
  }
  std::set<tabs::TabHandle> live;
  for (int i = 0; i < model_->count(); ++i) {
    auto* tab = model_->GetTabAtIndex(i);
    const auto handle = tab->GetHandle();
    live.insert(handle);
    const bool chat_document = ReconcileTab(*tab, *account);
    if (!alive || !ScopeCurrent()) {
      return;
    }
    if (chat_document) {
      chat_document_tabs_.insert(handle);
    } else {
      chat_document_tabs_.erase(handle);
    }
  }
  const auto gone = [&](tabs::TabHandle handle) {
    return !live.contains(handle);
  };
  std::erase_if(chat_document_tabs_, gone);
  std::erase_if(associations_,
                [&](const auto& entry) { return gone(entry.first); });
  std::erase_if(pending_navigation_,
                [&](const auto& entry) { return gone(entry.first); });
  std::erase_if(associated_at_,
                [&](const auto& entry) { return gone(entry.first); });
  std::erase_if(ordinary_chat_tabs_, gone);
  RefreshRepresentedNewChat(*account);
  if (!alive || !ScopeCurrent()) {
    return;
  }
  reconciled_account_ = account;
  changed_.Run();
}

std::optional<std::string> AuxChatTabOwner::SelectedChat() {
  if (!ScopeCurrent()) {
    return std::nullopt;
  }
  auto* tab = model_->GetActiveTab();
  if (!tab) {
    return std::nullopt;
  }
  const auto handle = tab->GetHandle();
  const auto pending = pending_navigation_.find(handle);
  if (pending != pending_navigation_.end() && !pending->second.empty()) {
    return pending->second;
  }
  if (auto association = Association(handle);
      association && !association->empty()) {
    return association;
  }
  auto alive = weak_.GetWeakPtr();
  const auto account = account_.Run();
  if (!alive || !ScopeCurrent() || !account) {
    return std::nullopt;
  }
  const int index = Index(handle);
  return index != TabStripModel::kNoTab
             ? ChatIdFromWebContents(
                   *model_->GetTabAtIndex(index)->GetContents(), *account)
             : std::nullopt;
}

void AuxChatTabOwner::Bind(tabs::TabInterface& tab, const std::string& id,
                           int account, const Classification& classification) {
  // The pending navigation goes whether or not the tab is bound.
  const auto handle = tab.GetHandle();
  pending_navigation_.erase(handle);
  const auto prior = associations_.find(handle);
  const bool same = prior != associations_.end() && prior->second == id;
  if (!Trackable(tab, classification) || !chats_.contains(id)) {
    Clear(handle);
    return;
  }
  auto alive = weak_.GetWeakPtr();
  ClearPendingNewChat(handle);
  if (!alive || !ScopeCurrent() || Index(handle) == TabStripModel::kNoTab) {
    return;
  }
  const bool represented_bookmark = bookmarks_->entries().contains(handle);
  if (same && !represented_bookmark) {
    associated_at_.try_emplace(handle, base::TimeTicks::Now());
    return;
  }
  if (represented_bookmark) {
    bookmarks_->RemoveForTab(&tab);
    if (!alive || !ScopeCurrent() || Index(handle) == TabStripModel::kNoTab) {
      return;
    }
  }
  if (same) {
    return;
  }
  // Another tab already showing the chat keeps it; this one is left unbound,
  // never closed.
  if (Find(id, account, classification, handle) != TabStripModel::kNoTab) {
    Clear(handle);
  } else {
    associations_[handle] = id;
    associated_at_[handle] = base::TimeTicks::Now();
  }
  if (!processing_snapshot_ && !classification.suppress_auto_expansion) {
    effects_.expand_chats.Run();
  }
}

bool AuxChatTabOwner::InvolvesChat(tabs::TabInterface* tab, int account) const {
  if (!tab) {
    return false;
  }
  const auto handle = tab->GetHandle();
  // Chat pages not yet matched to a saved chat count too, so leaving one
  // clears the active chat.
  if (chat_document_tabs_.contains(handle) || associations_.contains(handle) ||
      pending_navigation_.contains(handle) ||
      ordinary_chat_tabs_.contains(handle) || clicked_new_chat_ == handle ||
      represented_new_chat_ == handle || pending_new_chat_ == handle) {
    return true;
  }
  auto* contents = tab->GetContents();
  return contents && (ChatIdFromWebContents(*contents, account).has_value() ||
                      IsNewChatDocument(*contents, *profile_));
}

void AuxChatTabOwner::OnTabStripModelChanged(
    TabStripModel*,
    const TabStripModelChange& change,
    const TabStripSelectionChange& selection) {
  if (change.type() == TabStripModelChange::kSelectionOnly) {
    if (!selection.active_tab_changed() || !ScopeCurrent()) {
      return;
    }
    auto alive = weak_.GetWeakPtr();
    const auto account = account_.Run();
    if (!alive || !ScopeCurrent() || !account) {
      return;
    }
    // A pending entry can change with no tab strip notice, so a background
    // new chat is checked again on every switch.
    if (reconciled_account_ == account && !represented_new_chat_ &&
        !pending_new_chat_ && !InvolvesChat(selection.old_tab, *account) &&
        !InvolvesChat(selection.new_tab, *account)) {
      return;
    }
  }
  Reconcile();
}

void AuxChatTabOwner::OnTabChangedAt(tabs::TabInterface* tab,
                                     TabChangeType type) {
  if (!tab || !tab->GetContents()) {
    Reconcile();
    return;
  }
  if (!ScopeCurrent()) {
    return;
  }
  const auto handle = tab->GetHandle();
  auto alive = weak_.GetWeakPtr();
  const auto account = account_.Run();
  if (!alive || !ScopeCurrent() || !account) {
    return;
  }
  if (reconciled_account_ != account) {
    Reconcile();
    return;
  }
  if (handle.Get() != tab ||
      tab->GetBrowserWindowInterface() != browser_.get() ||
      !tab->GetContents()) {
    return;
  }
  if (!represented_new_chat_ && !pending_new_chat_ &&
      !InvolvesChat(tab, *account)) {
    return;
  }
  if (type != TabChangeType::kLoadingOnly) {
    // A committed address can change which of several tabs shows a chat.
    Reconcile();
    return;
  }
  if (Index(handle) == TabStripModel::kNoTab) {
    return;
  }
  // A loading tick only touches this tab's association, though it can also
  // change the represented new chat or its deadline.
  const auto tab_state = [&] {
    const auto id = [&](const auto& ids) -> std::optional<std::string> {
      const auto entry = ids.find(handle);
      return entry == ids.end() ? std::nullopt
                                : std::make_optional(entry->second);
    };
    return std::make_tuple(id(associations_), id(pending_navigation_),
                           ordinary_chat_tabs_.contains(handle));
  };
  const auto before = tab_state();
  const auto represented = represented_new_chat_;
  const auto pending_new = pending_new_chat_;
  const bool chat_document = ReconcileTab(*tab, *account);
  if (!alive || !ScopeCurrent()) {
    return;
  }
  // Keep a departing chat page until the full navigation has been published.
  if (chat_document) {
    chat_document_tabs_.insert(handle);
  }
  RefreshRepresentedNewChat(*account);
  if (!alive || !ScopeCurrent()) {
    return;
  }
  if (before != tab_state() || represented != represented_new_chat_ ||
      pending_new != pending_new_chat_) {
    changed_.Run();
  }
}

void AuxChatTabOwner::OnSplitTabChanged(const SplitTabChange& change) {
  if (!ScopeCurrent() || change.model != model_) {
    return;
  }
  const auto add = [this](const auto& tabs) {
    for (const auto& [tab, index] : tabs) {
      if (tab) {
        split_handles_.insert(tab->GetHandle());
      }
    }
  };
  const auto remove = [this](const auto& tabs) {
    for (const auto& [tab, index] : tabs) {
      if (tab) {
        split_handles_.erase(tab->GetHandle());
      }
    }
  };
  switch (change.type) {
    case SplitTabChange::Type::kAdded:
      add(change.GetAddedChange()->tabs());
      break;
    case SplitTabChange::Type::kContentsChanged:
      remove(change.GetContentsChange()->prev_tabs());
      add(change.GetContentsChange()->new_tabs());
      break;
    case SplitTabChange::Type::kRemoved:
      remove(change.GetRemovedChange()->tabs());
      break;
    case SplitTabChange::Type::kVisualsChanged:
      break;
  }
  changed_.Run();
}

void AuxChatTabOwner::OnTabStripModelDestroyed(TabStripModel* model) {
  if (model_ == model) {
    Retire();
  }
}

}  // namespace aux
