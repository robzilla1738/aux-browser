// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_sidebar_body.h"

#include <algorithm>
#include <memory>
#include <optional>
#include <string>
#include <tuple>
#include <utility>

#include "base/functional/bind.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_agent_session_tabs_view.h"
#include "chrome/browser/ui/views/frame/aux_bookmark_tab_associations.h"
#include "chrome/browser/ui/views/frame/aux_bookmarks_section.h"
#include "chrome/browser/ui/views/frame/aux_chats_controller.h"
#include "chrome/browser/ui/views/frame/aux_chats_section.h"
#include "chrome/browser/ui/views/frame/aux_cross_section_drag_coordinator.h"
#include "chrome/browser/ui/views/frame/aux_cross_section_drag_preview.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_organization_tree_view.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_profile_preview_admission.h"
#include "chrome/browser/ui/views/frame/aux_saved_entry_drop_target.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_contents_view.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_projection.h"
#include "chrome/browser/ui/views/frame/aux_tab_row_drop_router.h"
#include "chrome/browser/ui/views/frame/aux_tabs_actions.h"
#include "chrome/browser/ui/views/frame/aux_tabs_section.h"
#include "chrome/browser/ui/views/frame/aux_vertical_new_tab_button.h"
#include "chrome/browser/ui/views/frame/aux_vertical_tab_bookmarks_view.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/browser_widget.h"
#include "chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h"
#include "chrome/browser/ui/views/tabs/common/tab_collection_node.h"
#include "chrome/browser/ui/views/tabs/common/tab_strip_collection_controller.h"
#include "chrome/browser/ui/views/tabs/common/tab_strip_view.h"
#include "chrome/browser/ui/views/tabs/common/unpinned_tab_container_view.h"
#include "chrome/browser/ui/views/tabs/vertical/vertical_tab_strip_scroll_bar.h"
#include "components/prefs/pref_service.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/events/event.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/point_conversions.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/widget.h"

namespace aux {

// The address field's place in the list: a row as tall as the field's slot,
// whose position the region follows when it lays the field out.
class AddressSpacer final : public views::View {
  METADATA_HEADER(AddressSpacer, views::View)

 public:
  explicit AddressSpacer(VerticalTabStripRegionView& region) : region_(region) {}
  AddressSpacer(const AddressSpacer&) = delete;
  AddressSpacer& operator=(const AddressSpacer&) = delete;
  ~AddressSpacer() override = default;

  // The slot's height changed: the list lays the row out again.
  using views::View::PreferredSizeChanged;

  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    return gfx::Size(0, region_->GetAuxAddressSlotHeight());
  }

  void OnBoundsChanged(const gfx::Rect&) override {
    region_->LayoutAuxAddressRow();
  }

 private:
  const raw_ref<VerticalTabStripRegionView> region_;
};

BEGIN_METADATA(AddressSpacer)
END_METADATA

AuxSidebarBody::AuxSidebarBody(BrowserWindowInterface& browser,
                               VerticalTabStripRegionView& region,
                               tabs::VerticalTabStripStateController& state,
                               TabHoverCardController& hover,
                               VerticalPinnedTabEntriesView& saved,
                               base::RepeatingClosure new_tab)
    : browser_(&browser),
      region_(&region),
      state_(&state),
      hover_(&hover),
      saved_(&saved),
      before_new_tab_(std::move(new_tab)) {
  ConfigureSidebarContentsScrollView(*this);
  auto scroll_bar = std::make_unique<VerticalTabStripScrollBar>(state_.get());
  scroll_bar->SetThumbVisible(false);
  SetVerticalScrollBar(std::move(scroll_bar));
}

AuxSidebarBody::~AuxSidebarBody() {
  Retire();
}

void AuxSidebarBody::Layout(PassKey) {
  auto weak = weak_.GetWeakPtr();
  LayoutSuperclass<VerticalTabStripScrollView>(this);
  // The scroll range grows frame by frame with the tree's rows.
  if (weak && tree_) {
    tree_->RevealSelectionAfterLayout();
  }
}

void AuxSidebarBody::Mount(TabStripView& strip) {
  CHECK(&strip);
  if (strip_ == &strip && body_) {
    return;
  }
  Retire();
  strip_ = &strip;
  // During a profile switch the body is built when the switch ends.
  if (!paused_) {
    Build();
  }
}

void AuxSidebarBody::Unmount() {
  Retire();
  strip_ = nullptr;
}

void AuxSidebarBody::Build() {
  CHECK(strip_ && !body_ && !retiring_);
  building_ = true;
  TabStripModel* const model = browser_->GetTabStripModel();
  body_ = SetContents(std::make_unique<SidebarContentsView>(base::BindRepeating(
      &AuxSidebarBody::RightClick, weak_.GetWeakPtr())));

  associations_ = std::make_unique<BookmarkTabAssociations>(*browser_);
  bookmarks_ = body_->AddChildView(std::make_unique<AuxBookmarksSection>(
      *browser_->GetProfile()->GetPrefs(),
      std::make_unique<VerticalTabBookmarksView>(browser_, model, hover_,
                                                 state_),
      AuxBookmarksSection::Actions{
          .enabled_changed = base::BindRepeating(
              [](const base::WeakPtr<AuxSidebarBody>& body, bool enabled) {
                if (!body) {
                  return;
                }
                // A drag over a section that just closed has nowhere to land.
                if (!enabled && body->drag_) {
                  body->drag_->Cancel();
                }
                body->Changed();
              },
              weak_.GetWeakPtr()),
          .layout_changed = base::BindRepeating(
              [](const base::WeakPtr<AuxSidebarBody>& body) {
                if (body) {
                  body->Changed();
                }
              },
              weak_.GetWeakPtr()),
      }));
  bookmarks_->BindOrganization(*browser_);
  bookmarks_divider_ = body_->AddChildView(std::make_unique<AuxSectionDivider>());
  bookmarks_divider_->SetProperty(views::kMarginsKey, gfx::Insets::VH(4, 0));

  chats_ = std::make_unique<AuxChatsController>(
      *browser_, *associations_, GetNewChatShortcutHelp(),
      base::BindRepeating(&AuxSidebarBody::Changed, weak_.GetWeakPtr()));
  // Chats live in the Library and the footer; the sidebar keeps their
  // section mounted for its controller but never shows it.
  chats_section_ = body_->AddChildView(chats_->TakeSection());
  chats_section_->SetVisible(false);
  address_spacer_ = body_->AddChildView(std::make_unique<AddressSpacer>(*region_));

  tabs_ = body_->AddChildView(std::make_unique<AuxTabsSection>(
      AuxTabsSection::Actions{
          .tidy = base::BindRepeating(
              [](const base::WeakPtr<AuxSidebarBody>& body) {
                if (body && body->actions_) {
                  body->actions_->Tidy();
                }
              },
              weak_.GetWeakPtr()),
          .clear = base::BindRepeating(
              [](const base::WeakPtr<AuxSidebarBody>& body) {
                if (body && body->actions_) {
                  body->actions_->Clear();
                }
              },
              weak_.GetWeakPtr()),
          .new_folder = base::BindRepeating(
              [](const base::WeakPtr<AuxSidebarBody>& body) {
                if (body && body->tree_) {
                  body->tree_->NewFolder();
                }
              },
              weak_.GetWeakPtr()),
      }));

  auto* organization = AuxOrganizationWindowController::FromBrowser(browser_);
  actions_ = std::make_unique<AuxTabsActions>(
      *browser_,
      base::BindRepeating(
          [](const base::WeakPtr<AuxSidebarBody>& body) {
            return body && body->tabs_ &&
                   body->tabs_->tidy_button()->GetEnabled();
          },
          weak_.GetWeakPtr()),
      base::BindRepeating(
          [](const base::WeakPtr<AuxSidebarBody>& body, bool busy) {
            if (body && body->tabs_) {
              body->tabs_->SetTidyBusy(busy);
            }
          },
          weak_.GetWeakPtr()));

  new_tab_ = tabs_->contents()->AddChildView(
      std::make_unique<AuxVerticalNewTabButton>(*browser_));
  ClaimSidebarRowGap(*new_tab_);
  new_tab_subscription_ = new_tab_->AddBeforeInvokeCallback(before_new_tab_);
  if (organization) {
    auto tree = std::make_unique<AuxOrganizationTreeView>(
        *browser_, *organization, AuxOrganizationTreeView::Scope::kActiveSpace);
    tree->SetReadyChangedCallback(base::BindRepeating(
        [](const base::WeakPtr<AuxSidebarBody>& body, bool) {
          if (body && body->projection_) {
            body->projection_->QueueRefresh();
          }
        },
        weak_.GetWeakPtr()));
    tree->SetProperty(views::kMarginsKey,
                      gfx::Insets::TLBR(kSidebarRowGap, frame_metrics::Gutter(),
                                        0, frame_metrics::Gutter()));
    ClaimSidebarRowGap(*tree);
    tree_ = tabs_->contents()->AddChildView(std::move(tree));
    tree_->SetToast(region_->aux_toast());
  }

  views::View* const strip_view = strip_;
  tabs_->contents()->AddChildViewRaw(strip_view);
  strip_view->SetVisible(true);
  strip_->SetExternalScrollMode(true);
  strip_->SetExternalParents(region_, this);

  UnpinnedTabContainerView* const unpinned = strip_->GetUnpinnedTabsContainer();
  agent_ = reinterpret_cast<views::View*>(unpinned)->AddChildView(
      std::make_unique<AgentSessionTabsView>(
          *browser_, *model, *hover_,
          base::BindRepeating(&AuxSidebarBody::QueueProjectionRefresh,
                              weak_.GetWeakPtr())));
  unpinned->SetAgentSessionTabsView(agent_);

  projection_ = std::make_unique<AuxSidebarProjection>(
      *browser_, *associations_, *bookmarks_->bookmarks_view(), *chats_,
      *saved_, *hover_, *agent_, *strip_->collection_node(),
      base::BindRepeating(&AuxSidebarBody::Changed, weak_.GetWeakPtr()));

  preview_ = region_->AddChildView(std::make_unique<CrossSectionDragPreview>());
  preview_->SetProperty(views::kViewIgnoredByLayoutKey, true);

  if (region_->GetAuxProfilePreviewAdmission() &&
      strip_->GetPinnedTabsContainer()) {
    saved_drop_ = std::make_unique<SavedEntryDropTarget>(
        *browser_, *region_, *saved_, *strip_->GetPinnedTabsContainer(), *this,
        region_->GetTabStripCollectionController()->GetDragHandler(),
        *preview_, *region_->GetAuxProfilePreviewAdmission(),
        base::BindRepeating(
            [](const base::WeakPtr<AuxSidebarBody>& body)
                -> std::unique_ptr<ExpandOnHoverLock> {
              return body ? body->region_->AcquireDragExpansionLock() : nullptr;
            },
            weak_.GetWeakPtr()),
        base::BindRepeating(
            [](const base::WeakPtr<AuxSidebarBody>& body) {
              if (body) {
                body->region_->ClearAuxEmptyPinnedDrop();
              }
            },
            weak_.GetWeakPtr()),
        base::BindRepeating(
            [](const base::WeakPtr<AuxSidebarBody>& body) {
              if (body) {
                body->region_->SavedPinConversionCompleted();
              }
            },
            weak_.GetWeakPtr()));
    drag_ = std::make_unique<CrossSectionDragCoordinator>(
        *browser_, *region_, *bookmarks_, *tabs_, tree_, *saved_, *this,
        strip_->GetPinnedTabsContainer(),
        *region_->GetAuxProfilePreviewAdmission(), *preview_, *region_);
  }
  if (tree_ && strip_->GetPinnedTabsContainer()) {
    row_drop_ = std::make_unique<TabRowDropRouter>(
        *browser_, *region_, *this, *bookmarks_, *tabs_, *saved_,
        *strip_->GetPinnedTabsContainer(), *preview_, *organization);
    tree_->SetOutsideDropTarget(row_drop_.get());
    // Rows raise the same tab hover card as the strip's tabs.
    tree_->SetHoverCardController(hover_.get());
  }

  VerticalTabBookmarksView* const bookmarks_view = bookmarks_->bookmarks_view();
  bookmarks_view->SetActivatedCallback(base::BindRepeating(
      [](const base::WeakPtr<AuxSidebarBody>& body) {
        if (body && body->projection_) {
          body->projection_->Refresh();
        }
      },
      weak_.GetWeakPtr()));
  building_ = false;
  bookmarks_view->SetContentsChangedCallback(base::BindRepeating(
      [](const base::WeakPtr<AuxSidebarBody>& body, bool has_contents) {
        if (!body) {
          return;
        }
        body->bookmark_has_contents_ = has_contents;
        body->ApplyPresentation();
      },
      weak_.GetWeakPtr()));

  ApplyPresentation();
  chats_->Start();
  agent_->Refresh();
  projection_->Start();
  Changed();
}

void AuxSidebarBody::Retire() {
  if (!body_ || retiring_) {
    return;
  }
  retiring_ = true;
  if (tree_) {
    tree_->SetOutsideDropTarget(nullptr);
    tree_->SetHoverCardController(nullptr);
  }
  // The router's teardown clears any empty-pinned drop it showed.
  row_drop_.reset();
  if (tree_) {
    tree_->SetToast(nullptr);
  }
  if (saved_drop_) {
    saved_drop_->Retire();
    saved_drop_.reset();
  }
  if (drag_) {
    drag_->Retire();
    drag_.reset();
  }
  projection_->Retire();
  projection_.reset();
  actions_->Retire();
  actions_.reset();
  chats_->Retire();
  chats_.reset();
  bookmarks_->RetireForProfileChange();
  new_tab_subscription_ = {};

  // The agent rows leave the tab strip with the body; the strip goes back to
  // the region that owns it.
  CHECK(strip_);
  agent_->Retire();
  UnpinnedTabContainerView* const unpinned = strip_->GetUnpinnedTabsContainer();
  unpinned->SetAgentSessionTabsView(nullptr);
  reinterpret_cast<views::View*>(unpinned)->RemoveChildViewT(
      agent_.ExtractAsDangling());
  strip_->SetExternalParents(nullptr, nullptr);
  if (strip_->parent() != region_) {
    region_->AddChildViewRaw(strip_.get());
  }
  associations_.reset();
  region_->RemoveChildViewT(preview_.ExtractAsDangling());

  bookmarks_ = nullptr;
  chats_section_ = nullptr;
  bookmarks_divider_ = nullptr;
  address_spacer_ = nullptr;
  tabs_ = nullptr;
  tree_ = nullptr;
  new_tab_ = nullptr;
  bookmark_has_contents_ = false;
  presentation_.reset();
  laid_out_.reset();
  body_ = nullptr;
  SetContents(std::unique_ptr<views::View>());
  if (running_) {
    running_.Run(false);
  }
  retiring_ = false;
}

void AuxSidebarBody::ApplyPresentation() {
  if (building_ || !body_ || !tabs_ || retiring_) {
    return;
  }
  const ProfilePreviewAdmission* const admission =
      region_->GetAuxProfilePreviewAdmission();
  if (!admission) {
    return;
  }
  const bool bookmarks_enabled =
      browser_->GetProfile()->GetPrefs()->GetBoolean(
          kBookmarksSectionEnabledPref);
  const SidebarSectionPresentation presentation =
      CalculateSidebarSectionPresentation(
          *admission, region_->width(), bookmarks_enabled,
          bookmark_has_contents_);
  presentation_ = presentation;
  bookmarks_->SetVisible(presentation.bookmarks_visible);
  chats_section_->SetVisible(false);
  bookmarks_divider_->SetVisible(presentation.divider_visible);
  address_spacer_->SetVisible(presentation.content_visible &&
                              region_->GetAuxAddressSlotHeight() > 0);
  tabs_->SetVisible(presentation.content_visible);
  new_tab_->SetVisible(presentation.content_visible);
  new_tab_->SetCompact(presentation.compact);
  new_tab_->SetProperty(views::kMarginsKey,
                        gfx::Insets::VH(0, frame_metrics::Gutter()));
  bookmarks_->bookmarks_view()->SetCompact(presentation.compact);
  agent_->SetExternalVisibility(presentation.content_visible);
}

void AuxSidebarBody::Changed() {
  if (building_ || retiring_ || paused_) {
    return;
  }
  if (running_ && chats_) {
    running_.Run(std::ranges::any_of(chats_->chats(), [](const Chat& chat) {
      return chat.status == ChatStatus::kRunning;
    }));
  }
  ApplyPresentation();
  const bool pinned_changed = region_->RefreshAuxPinnedPresentation();
  // Rows that come, go or change size lay themselves out; the sidebar lays
  // out again only when its sections or the projection changed.
  if (presentation_) {
    auto shown = std::make_tuple(*presentation_,
                                 projection_ ? projection_->publication() : 0);
    if (!pinned_changed && laid_out_ == shown) {
      return;
    }
    laid_out_ = std::move(shown);
  }
  InvalidateLayout();
  PreferredSizeChanged();
}

std::optional<gfx::Rect> AuxSidebarBody::GetAddressSpacerBounds() const {
  if (!address_spacer_ || !address_spacer_->IsDrawn() || !IsDrawn() ||
      !region_->Contains(address_spacer_)) {
    return std::nullopt;
  }
  return views::View::ConvertRectToTarget(address_spacer_, region_,
                                          address_spacer_->GetLocalBounds());
}

void AuxSidebarBody::AddressSlotChanged() {
  if (!address_spacer_) {
    return;
  }
  address_spacer_->PreferredSizeChanged();
  ApplyPresentation();
}

void AuxSidebarBody::SetStatusMuted(bool muted) {
  if (tree_) {
    tree_->SetStatusMuted(muted);
  }
}

void AuxSidebarBody::QueueProjectionRefresh() {
  if (projection_) {
    projection_->QueueRefresh();
  }
  Changed();
}

bool AuxSidebarBody::IsPublishingProjection() const {
  return projection_ && projection_->publishing();
}

TabDragTarget* AuxSidebarBody::GetProvidedSavedDropTarget(
    const gfx::Point& point) {
  if (!saved_drop_ || !strip_ || building_ || retiring_ || paused_) {
    return nullptr;
  }
  switch (GetSavedEntryDropRoute(region_->GetDragContext(), *saved_, *region_,
                                 this, point)) {
    case SavedEntryDropRoute::kNone:
      return nullptr;
    case SavedEntryDropRoute::kSavedEntries:
      region_->ClearAuxEmptyPinnedDrop();
      return saved_drop_.get();
    case SavedEntryDropRoute::kUnpinnedTopBand:
      region_->ClearAuxEmptyPinnedDrop();
      if (UnpinnedTabContainerView* const unpinned =
              strip_->GetUnpinnedTabsContainer()) {
        return &unpinned->GetTabDragTarget(point);
      }
      return nullptr;
  }
}

TabDragTarget* AuxSidebarBody::GetProvidedBookmarkDropTarget(
    const gfx::Point& point) const {
  if (building_ || retiring_ || paused_ || !bookmarks_ ||
      !bookmarks_->GetVisible()) {
    return nullptr;
  }
  // The section takes a drop anywhere in the sidebar column the drag routes
  // here, so a tab can land in an empty section or on its header.
  VerticalTabBookmarksView* const view = bookmarks_->bookmarks_view();
  if (!view->GetVisible() || !region_->GetBoundsInScreen().Contains(point)) {
    return nullptr;
  }
  return view;
}

bool AuxSidebarBody::CanRebindForAuxProfileSwitch(Profile* profile) const {
  return profile && !paused_ && !retiring_;
}

uint64_t AuxSidebarBody::BeginAuxProfileSwitch(Profile* profile) {
  CHECK(CanRebindForAuxProfileSwitch(profile));
  // Everything bound to the old profile goes before its identity changes;
  // the strip stays with the region until the switch ends.
  paused_ = true;
  Retire();
  return ++generation_;
}

void AuxSidebarBody::RebindAuxProfileSwitch() {
  CHECK(paused_);
}

void AuxSidebarBody::EndAuxProfileSwitch(uint64_t generation) {
  CHECK(paused_ && generation == generation_);
  paused_ = false;
  if (strip_ && !body_) {
    Build();
  }
}

void AuxSidebarBody::SetRunningChangedCallback(
    base::RepeatingCallback<void(bool)> cb) {
  running_ = std::move(cb);
}

bool AuxSidebarBody::ShowsSpaceContent() const {
  return tabs_ && tabs_->GetVisible();
}

bool AuxSidebarBody::ShowsSpaceContentInRegion() const {
  return ShowsSpaceContent() && IsDrawn() && region_->Contains(this);
}

void AuxSidebarBody::NewFolder(const GURL& url, const std::u16string& title) {
  if (bookmarks_) {
    bookmarks_->bookmarks_view()->NewFolder(url, title);
  }
}

views::View* AuxSidebarBody::drag_preview() const {
  return preview_;
}

void AuxSidebarBody::RightClick(views::View* view, const ui::MouseEvent& event) {
  gfx::Point point = gfx::ToFlooredPoint(event.location_f());
  views::View::ConvertPointToScreen(view, &point);
  BrowserView::GetBrowserViewForBrowser(browser_)
      ->browser_widget()
      ->ShowContextMenuForViewImpl(view, point,
                                   ui::mojom::MenuSourceType::kMouse);
}

BEGIN_METADATA(AuxSidebarBody)
END_METADATA

}  // namespace aux
