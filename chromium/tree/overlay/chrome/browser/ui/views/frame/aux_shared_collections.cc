// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_shared_collections.h"

#include <algorithm>
#include <optional>
#include <utility>

#include "base/functional/bind.h"
#include "base/location.h"
#include "base/logging.h"
#include "base/memory/raw_ref.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "chrome/browser/aux/organization/organization_model.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/color/chrome_color_id.h"
#include "chrome/browser/ui/tabs/vertical_tab_strip_state_controller.h"
#include "chrome/browser/ui/toasts/api/toast_id.h"
#include "chrome/browser/ui/toasts/toast_controller.h"
#include "chrome/browser/ui/toasts/toast_service.h"
#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_sheet_button.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_toast.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h"
#include "chrome/grit/generated_resources.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/clipboard/scoped_clipboard_writer.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/mojom/dialog_button.mojom.h"
#include "ui/color/color_provider.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/font.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/strings/grit/ui_strings.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/view.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/widget.h"
#include "url/gurl.h"
#include "url/url_constants.h"

namespace aux {
namespace {
const char kUserDataKey[] = "aux.shared_collections";
// The daemon's limit for a set of tabs.
constexpr size_t kMaxTabs = 500;
// How long a call waits for the daemon to bind this profile's account.
constexpr base::TimeDelta kBindDeadline = base::Seconds(15);
// The organization settles this long before the marks are read again.
constexpr base::TimeDelta kOrganizationSettle = base::Seconds(1);
constexpr base::TimeDelta kActivationInterval = base::Minutes(1);
// As the sidebar's own notes: a plain one briefly, one with a button longer.
constexpr base::TimeDelta kNote = base::Seconds(4);
constexpr base::TimeDelta kNoteWithAction = base::Seconds(8);

std::optional<AuxSharedCollections::Kind> ParseKind(const std::string* kind) {
  if (!kind) return std::nullopt;
  if (*kind == "space") return AuxSharedCollections::Kind::kSpace;
  if (*kind == "folder") return AuxSharedCollections::Kind::kFolder;
  return std::nullopt;
}

// A collection's address as the daemon gave it: the share page, never anything else.
bool IsShareUrl(const std::string& url) {
  const GURL parsed(url);
  return parsed.is_valid() && parsed.SchemeIs(url::kHttpsScheme) && !parsed.has_username() &&
         !parsed.has_password();
}

// What a refused share says, by its `reason`.
int ShareFailure(const std::string& reason) {
  if (reason == "signed-out") return IDS_AUX_SHARE_SIGNED_OUT;
  if (reason == "not-found") return IDS_AUX_SHARE_NOT_FOUND;
  if (reason == "empty") return IDS_AUX_SHARE_EMPTY;
  if (reason == "too-large") return IDS_AUX_SHARE_TOO_LARGE;
  if (reason == "limit") return IDS_AUX_SHARE_LIMIT;
  return IDS_AUX_SHARE_UNAVAILABLE;
}

// A shared link's copied note: who keeps it up to date, when another Mac
// does (`keptBy`, by that Mac's name when it's known).
std::u16string CopiedNote(const base::DictValue* kept_by) {
  if (!kept_by) return l10n_util::GetStringUTF16(IDS_AUX_SHARE_COPIED);
  const auto* name = kept_by->FindString("name");
  return name && !name->empty()
             ? l10n_util::GetStringFUTF16(IDS_AUX_SHARE_COPIED_KEPT_BY, base::UTF8ToUTF16(*name))
             : l10n_util::GetStringUTF16(IDS_AUX_SHARE_COPIED_KEPT_ELSEWHERE);
}

bool Ok(const base::expected<base::Value, std::string>& reply) {
  const auto* answer = reply.has_value() ? reply->GetIfDict() : nullptr;
  return answer && answer->FindBool("ok").value_or(false);
}

// ---- Stop Sharing asks first, in the sheet the install and uninstall sheets
// are (aux_app_install.cc): the popover surface, the title and a quieter line,
// the full-width pill and Cancel under it.

constexpr int kSheetWidth = 288;
constexpr int kSheetInset = 20;

gfx::FontList SheetFont(int size, gfx::Font::Weight weight) {
  const gfx::FontList font;
  return font.Derive(size - font.GetFontSize(), gfx::Font::NORMAL, weight);
}
// The address field's ink, as the other sheets'.
SkColor SheetInk(const views::View& view) {
  if (const auto* provider = view.GetColorProvider())
    return SkColorSetA(provider->GetColor(kColorOmniboxText), SK_AlphaOPAQUE);
  return GetPopupSurface(view).text;
}
std::unique_ptr<views::Label> SheetLabel(std::u16string text, int size, gfx::Font::Weight weight) {
  auto label = std::make_unique<views::Label>(std::move(text));
  label->SetAutoColorReadabilityEnabled(false);
  label->SetSubpixelRenderingEnabled(false);
  label->SetFontList(SheetFont(size, weight));
  label->SetHorizontalAlignment(gfx::ALIGN_CENTER);
  label->SetMultiLine(true);
  return label;
}
// From the middle of the page's top edge, when nothing in the sidebar asked.
gfx::Rect TopOfPage(const views::View& page) {
  const gfx::Rect bounds = page.GetBoundsInScreen();
  return gfx::Rect(bounds.CenterPoint().x(), bounds.y() + 8, 0, 0);
}

organization::OrganizationService* OrganizationOf(Profile* profile) {
  auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(profile);
  return owner ? owner->model() : nullptr;
}
// The Space's name or the folder's title, as the sidebar shows it; nullopt
// when the organization, read, has no such Space or folder.
std::optional<std::u16string> FindSourceName(Profile* profile, AuxSharedCollections::Kind kind,
                                             const std::string& id) {
  const auto* model = OrganizationOf(profile);
  std::string name;
  if (model && kind == AuxSharedCollections::Kind::kSpace) {
    const auto found = model->snapshot().spaces.find(id);
    if (found == model->snapshot().spaces.end()) return std::nullopt;
    name = found->second.name;
  } else if (model) {
    const auto found = model->snapshot().entries.find(id);
    if (found == model->snapshot().entries.end()) return std::nullopt;
    name = found->second.title;
  }
  return name.empty() ? l10n_util::GetStringUTF16(IDS_AUX_UNTITLED_FOLDER) : base::UTF8ToUTF16(name);
}

class StopSharingView final : public views::View {
  METADATA_HEADER(StopSharingView, views::View)

 public:
  StopSharingView(const std::u16string& question, base::RepeatingClosure stop,
                  base::RepeatingClosure cancel)
      : stop_pressed_(stop) {
    // Return stops, as a sheet's default button does; Escape cancels.
    AddAccelerator(ui::Accelerator(ui::VKEY_RETURN, ui::EF_NONE));
    SetLayoutManager(std::make_unique<views::BoxLayout>(views::BoxLayout::Orientation::kVertical))
        ->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStretch);
    // A long name wraps, at most three lines, rather than run past the sheet.
    title_ = AddChildView(SheetLabel(question, 15, gfx::Font::Weight::SEMIBOLD));
    title_->SetMaxLines(3);
    detail_ = AddChildView(SheetLabel(l10n_util::GetStringUTF16(IDS_AUX_SHARE_STOP_DETAIL), 12,
                                      gfx::Font::Weight::NORMAL));
    detail_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(8, 4, 16, 4));
    stop_ = AddChildView(std::make_unique<SheetButton>(
        std::move(stop), l10n_util::GetStringUTF16(IDS_AUX_SHARE_STOP), /*primary=*/true));
    auto* cancel_button = AddChildView(std::make_unique<SheetButton>(
        std::move(cancel), l10n_util::GetStringUTF16(IDS_APP_CANCEL), /*primary=*/false));
    cancel_button->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(6, 0, 0, 0));
  }

  views::View& stop_button() { return *stop_; }
  void SetQuestion(const std::u16string& question) { title_->SetText(question); }

  // views::View:
  void OnThemeChanged() override {
    views::View::OnThemeChanged();
    const SkColor ink = SheetInk(*this);
    title_->SetEnabledColor(ink);
    detail_->SetEnabledColor(SkColorSetA(ink, 0xb3));
  }
  bool AcceleratorPressed(const ui::Accelerator&) override {
    stop_pressed_.Run();
    return true;
  }

 private:
  raw_ptr<views::Label> title_ = nullptr;
  raw_ptr<views::Label> detail_ = nullptr;
  raw_ptr<SheetButton> stop_ = nullptr;
  const base::RepeatingClosure stop_pressed_;
};
BEGIN_METADATA(StopSharingView)
END_METADATA

// Asks about one link, and follows it while it asks: the sheet goes when the
// link stops or its Space or folder goes, from anywhere, and the question
// takes a rename (as the uninstall sheet follows its app).
class StopSharingSheet final : public views::BubbleDialogDelegate {
 public:
  // `top_of_page`: `anchor` is the page, and the sheet hangs from the middle
  // of its top edge.
  static void Show(views::View& anchor, views::BubbleBorder::Arrow arrow, bool top_of_page,
                   AuxSharedCollections& collections, Profile* profile,
                   AuxSharedCollections::Kind kind, const std::string& id, base::OnceClosure stop) {
    views::Widget* widget = CreateAuxBubble(std::make_unique<StopSharingSheet>(
        anchor, arrow, top_of_page, collections, profile, kind, id, std::move(stop)));
    AnimateAsPopover(*widget);
    widget->Show();
  }

  StopSharingSheet(views::View& anchor, views::BubbleBorder::Arrow arrow, bool top_of_page,
                   AuxSharedCollections& collections, Profile* profile,
                   AuxSharedCollections::Kind kind, const std::string& id, base::OnceClosure stop)
      : views::BubbleDialogDelegate(&anchor, arrow),
        top_of_page_(top_of_page),
        collections_(collections),
        profile_(profile),
        kind_(kind),
        id_(id) {
    SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
    SetShowCloseButton(false);
    set_margins(gfx::Insets::TLBR(kSheetInset - 4, kSheetInset, kSheetInset - 4, kSheetInset));
    set_fixed_width(kSheetWidth);
    set_corner_radius(frame_metrics::PopoverRadius());
    SetAcceptCallback(std::move(stop));
    question_ = Question();
    SetAccessibleTitle(question_);
    auto view = std::make_unique<StopSharingView>(
        question_, base::BindRepeating(&StopSharingSheet::Stop, base::Unretained(this)),
        base::BindRepeating(&StopSharingSheet::CancelDialog, base::Unretained(this)));
    view_ = view.get();
    SetInitiallyFocusedView(&view->stop_button());
    SetContentsView(std::move(view));
    // Unretained: the subscriptions go with the sheet.
    link_changes_ = collections.Observe(
        base::BindRepeating(&StopSharingSheet::Follow, base::Unretained(this)));
    if (auto* model = OrganizationOf(profile_))
      organization_changes_ = model->Observe(base::BindRepeating(
          [](StopSharingSheet* sheet, const organization::Delta& delta) {
            if (!delta.empty() && !delta.activity_only) sheet->Follow();
          },
          base::Unretained(this)));
  }

 private:
  std::u16string Question() const {
    return l10n_util::GetStringFUTF16(
        IDS_AUX_SHARE_STOP_QUESTION,
        FindSourceName(profile_, kind_, id_)
            .value_or(l10n_util::GetStringUTF16(IDS_AUX_UNTITLED_FOLDER)));
  }
  // The link stopped (here, on another Mac, or by a restore), or its Space or
  // folder went: nothing is left to ask. Renamed: the question says so.
  void Follow() {
    if (!collections_->SharedFor(kind_, id_) || !FindSourceName(profile_, kind_, id_)) {
      if (auto* widget = GetWidget()) widget->Close();
      return;
    }
    std::u16string question = Question();
    if (question == question_) return;
    question_ = std::move(question);
    SetAccessibleTitle(question_);
    view_->SetQuestion(question_);
    SizeToContents();
  }

  // views::BubbleDialogDelegate:
  gfx::Rect GetAnchorRect() const override {
    if (!top_of_page_ || !GetAnchorView()) return views::BubbleDialogDelegate::GetAnchorRect();
    return TopOfPage(*GetAnchorView());
  }

  void Stop() { AcceptDialog(); }

  const bool top_of_page_;
  const raw_ref<AuxSharedCollections> collections_;
  const raw_ptr<Profile> profile_;
  const AuxSharedCollections::Kind kind_;
  const std::string id_;
  std::u16string question_;
  raw_ptr<StopSharingView> view_ = nullptr;
  base::CallbackListSubscription link_changes_, organization_changes_;
};

}  // namespace

AuxSharedCollections::Call::Call(std::string method, bool mutation, base::DictValue input,
                                 AuxNativeTaskFeed::RpcCallback done)
    : method(std::move(method)), mutation(mutation), input(std::move(input)),
      done(std::move(done)) {}
AuxSharedCollections::Call::Call(Call&&) = default;
AuxSharedCollections::Call& AuxSharedCollections::Call::operator=(Call&&) = default;
AuxSharedCollections::Call::~Call() = default;

// static
AuxSharedCollections* AuxSharedCollections::For(Profile* profile) {
  if (!profile || profile->IsOffTheRecord()) return nullptr;
  auto* client = static_cast<AuxSharedCollections*>(profile->GetUserData(kUserDataKey));
  if (client) return client;
  auto created = std::make_unique<AuxSharedCollections>(*profile);
  client = created.get();
  profile->SetUserData(kUserDataKey, std::move(created));
  return client;
}

// static
base::DictValue AuxSharedCollections::SpaceSource(const std::string& space_id) {
  return base::DictValue().Set("kind", "space").Set("spaceId", space_id);
}

// static
base::DictValue AuxSharedCollections::FolderSource(const std::string& entry_id) {
  return base::DictValue().Set("kind", "folder").Set("entryId", entry_id);
}

// static
base::DictValue AuxSharedCollections::TabsSource(const std::u16string& title,
                                                 const std::vector<Tab>& tabs) {
  base::ListValue list;
  for (const auto& tab : tabs) {
    const GURL url(tab.url);
    if (!url.is_valid() || !url.SchemeIsHTTPOrHTTPS() || url.has_username() ||
        url.has_password())
      continue;
    list.Append(base::DictValue().Set("title", tab.title).Set("url", url.spec()));
    if (list.size() == kMaxTabs) break;
  }
  return base::DictValue().Set("kind", "tabs").Set("title", title).Set("tabs", std::move(list));
}

AuxSharedCollections::AuxSharedCollections(Profile& profile) : profile_(&profile) {
  if (auto* owner = organization::OrganizationProfileServiceFactory::GetForProfile(&profile)) {
    organization_ready_ = owner->ObserveReady(base::BindRepeating(
        [](base::WeakPtr<AuxSharedCollections> self) {
          // Not from inside the notification that holds the subscription list.
          if (self)
            base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
                FROM_HERE, base::BindOnce(&AuxSharedCollections::BindOrganization, self));
        },
        weak_.GetWeakPtr()));
  }
  BindOrganization();
}

AuxSharedCollections::~AuxSharedCollections() {
  HideNote();
}

void AuxSharedCollections::BindOrganization() {
  organization_changes_ = {};
  auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(profile_);
  if (!owner || !owner->model()) return;
  organization_changes_ = owner->model()->Observe(base::BindRepeating(
      [](base::WeakPtr<AuxSharedCollections> self, const organization::Delta& delta) {
        if (!self || self->observers_.empty() || delta.empty() || delta.activity_only) return;
        // A Space or folder came, went or changed: a new following lands, a
        // shared one is deleted. A tab's title or address changes no mark.
        bool structural = delta.sections_changed || !delta.changed_spaces.empty();
        auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(
            self->profile_);
        const auto* snapshot = owner && owner->model() ? &owner->model()->snapshot() : nullptr;
        for (const auto& id : delta.changed_entries) {
          if (structural || !snapshot) break;
          const auto found = snapshot->entries.find(id);
          structural = found == snapshot->entries.end() ||
                       found->second.kind == organization::EntryKind::kFolder;
        }
        if (structural || !snapshot)
          self->organization_settle_.Start(FROM_HERE, kOrganizationSettle,
                                           base::BindOnce(&AuxSharedCollections::Refresh, self));
      },
      weak_.GetWeakPtr()));
}

const AuxSharedCollections::Shared* AuxSharedCollections::SharedFor(
    Kind kind, std::string_view source_id) const {
  const auto found = std::ranges::find_if(shared_, [&](const Shared& item) {
    return item.kind == kind && item.source_id == source_id;
  });
  return found == shared_.end() ? nullptr : &*found;
}

const AuxSharedCollections::Following* AuxSharedCollections::FollowingFor(
    Kind kind, std::string_view target_id) const {
  const auto found = std::ranges::find_if(following_, [&](const Following& item) {
    return item.kind == kind && item.target_id == target_id;
  });
  return found == following_.end() ? nullptr : &*found;
}

AuxSharedCollections::Mark AuxSharedCollections::MarkFor(Kind kind, std::string_view id) const {
  if (id.empty()) return Mark::kNone;
  if (SharedFor(kind, id)) return Mark::kShared;
  return FollowingFor(kind, id) ? Mark::kFollowing : Mark::kNone;
}

std::vector<AuxSharedCollections::Command> AuxSharedCollections::CommandsFor(
    Kind kind, std::string_view id) const {
  std::vector<Command> commands;
  if (SharedFor(kind, id)) {
    commands = {Command::kCopyLink, Command::kStopSharing};
  } else {
    commands = {Command::kShare};
  }
  if (FollowingFor(kind, id)) commands.push_back(Command::kStopFollowing);
  return commands;
}

// static
int AuxSharedCollections::LabelFor(Command command, Kind kind) {
  switch (command) {
    case Command::kShare:
      return kind == Kind::kSpace ? IDS_AUX_SHARE_SPACE : IDS_AUX_SHARE_FOLDER;
    case Command::kCopyLink:
      return IDS_AUX_SHARE_COPY_LINK;
    case Command::kStopSharing:
      return IDS_AUX_SHARE_STOP;
    case Command::kStopFollowing:
      return IDS_AUX_SHARE_STOP_FOLLOWING;
  }
}

void AuxSharedCollections::Run(BrowserWindowInterface& browser, Command command, Kind kind,
                               const std::string& id, views::View* anchor,
                               views::BubbleBorder::Arrow arrow) {
  // As the marks are now, which may have changed while a menu was open.
  const auto* link = SharedFor(kind, id);
  const auto* following = FollowingFor(kind, id);
  switch (command) {
    case Command::kShare:
      // Linked meanwhile, here or on another Mac: the daemon answers with that
      // link to copy, and which Mac keeps it up to date; it never takes it over.
      Share(browser, kind == Kind::kSpace ? SpaceSource(id) : FolderSource(id));
      return;
    case Command::kCopyLink:
      if (link) CopyLink(browser, link->url);
      return;
    case Command::kStopSharing:
      if (link) AskToStop(browser, kind, id, anchor, arrow);
      return;
    case Command::kStopFollowing:
      if (following) StopFollowing(browser, following->id);
      return;
  }
}

void AuxSharedCollections::AskToStop(BrowserWindowInterface& browser, Kind kind,
                                     const std::string& id, views::View* anchor,
                                     views::BubbleBorder::Arrow arrow) {
  // A row that scrolled away or closed with its menu: from the top of the page.
  const bool top_of_page = !anchor || !anchor->GetWidget() || !anchor->IsDrawn();
  if (top_of_page) {
    auto* view = BrowserView::GetBrowserViewForBrowser(&browser);
    anchor = view ? view->contents_container() : nullptr;
    arrow = views::BubbleBorder::TOP_CENTER;
  }
  if (!anchor) return;
  StopSharingSheet::Show(
      *anchor, arrow, top_of_page, *this, profile_, kind, id,
      base::BindOnce(
          [](base::WeakPtr<AuxSharedCollections> self,
             base::WeakPtr<BrowserWindowInterface> browser, Kind kind, std::string id) {
            if (!self || !browser) return;
            // The link as it is now: stopped or re-shared while the sheet was up.
            if (const auto* link = self->SharedFor(kind, id)) self->StopSharing(*browser, link->id);
          },
          weak_.GetWeakPtr(), browser.GetWeakPtr(), kind, id));
}

base::CallbackListSubscription AuxSharedCollections::Observe(base::RepeatingClosure changed) {
  if (!read_posted_) {
    read_posted_ = true;
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(
                       [](base::WeakPtr<AuxSharedCollections> self) {
                         if (!self) return;
                         self->read_posted_ = false;
                         self->Refresh();
                       },
                       weak_.GetWeakPtr()));
  }
  return observers_.Add(std::move(changed));
}

void AuxSharedCollections::WindowActivated() {
  const auto now = base::TimeTicks::Now();
  if (observers_.empty() ||
      (!activation_read_.is_null() && now - activation_read_ < kActivationInterval))
    return;
  activation_read_ = now;
  Refresh();
}

void AuxSharedCollections::Refresh() {
  organization_settle_.Stop();
  // One read at a time; a request meanwhile reads once more after it.
  if (reading_) {
    read_again_ = true;
    return;
  }
  reading_ = true;
  read_again_ = false;
  Rpc("collections.marks", false, base::DictValue(),
      base::BindOnce(&AuxSharedCollections::MarksRead, weak_.GetWeakPtr()));
}

void AuxSharedCollections::MarksRead(base::expected<base::Value, std::string> reply) {
  reading_ = false;
  const auto* answer = reply.has_value() ? reply->GetIfDict() : nullptr;
  const auto* shared = answer ? answer->FindList("shared") : nullptr;
  const auto* following = answer ? answer->FindList("following") : nullptr;
  // An unreadable answer keeps the marks shown, rather than flicker them off.
  if (shared && following) {
    std::vector<Shared> next_shared;
    for (const auto& value : *shared) {
      const auto* row = value.GetIfDict();
      const auto kind = row ? ParseKind(row->FindString("kind")) : std::nullopt;
      const auto* source = row ? row->FindString("sourceId") : nullptr;
      const auto* id = row ? row->FindString("id") : nullptr;
      const auto* url = row ? row->FindString("url") : nullptr;
      if (kind && source && id && url && !source->empty() && !id->empty() && IsShareUrl(*url))
        next_shared.push_back({*kind, *source, *id, *url});
    }
    std::vector<Following> next_following;
    for (const auto& value : *following) {
      const auto* row = value.GetIfDict();
      const auto kind = row ? ParseKind(row->FindString("kind")) : std::nullopt;
      const auto* target = row ? row->FindString("targetId") : nullptr;
      const auto* id = row ? row->FindString("id") : nullptr;
      const auto* url = row ? row->FindString("url") : nullptr;
      const auto* title = row ? row->FindString("title") : nullptr;
      if (kind && target && id && !target->empty() && !id->empty())
        next_following.push_back({*kind, *target, *id, url ? *url : std::string(),
                                  title ? base::UTF8ToUTF16(*title) : std::u16string()});
    }
    const auto same_shared = [](const Shared& a, const Shared& b) {
      return a.kind == b.kind && a.source_id == b.source_id && a.id == b.id && a.url == b.url;
    };
    const auto same_following = [](const Following& a, const Following& b) {
      return a.kind == b.kind && a.target_id == b.target_id && a.id == b.id && a.url == b.url &&
             a.title == b.title;
    };
    const bool changed = !std::ranges::equal(next_shared, shared_, same_shared) ||
                         !std::ranges::equal(next_following, following_, same_following);
    shared_ = std::move(next_shared);
    following_ = std::move(next_following);
    if (changed) observers_.Notify();
  } else if (!reply.has_value()) {
    VLOG(1) << "Aux shared collections: marks unavailable: " << reply.error();
  }
  if (read_again_) Refresh();
}

void AuxSharedCollections::Rpc(std::string method, bool mutation, base::DictValue input,
                               AuxNativeTaskFeed::RpcCallback done) {
  if (!feed_)
    feed_ = std::make_unique<AuxNativeTaskFeed>(
        profile_, base::BindRepeating(&AuxSharedCollections::FeedUpdated, weak_.GetWeakPtr()));
  if (feed_ready_ && feed_->snapshot().state == AuxNativeTaskFeed::State::kReady) {
    feed_->Rpc(method, mutation, std::move(input),
               base::BindOnce(
                   [](base::WeakPtr<AuxSharedCollections> self,
                      AuxNativeTaskFeed::RpcCallback done,
                      base::expected<base::Value, std::string> reply) {
                     // A failure may be the binding changing: the next call
                     // binds again first.
                     if (self && !reply.has_value()) self->feed_ready_ = false;
                     std::move(done).Run(std::move(reply));
                   },
                   weak_.GetWeakPtr(), std::move(done)));
    return;
  }
  waiting_.emplace_back(std::move(method), mutation, std::move(input), std::move(done));
  if (!waiting_deadline_.IsRunning())
    waiting_deadline_.Start(FROM_HERE, kBindDeadline,
                            base::BindOnce(&AuxSharedCollections::FailWaiting,
                                           weak_.GetWeakPtr(), "daemon did not answer"));
  feed_->Refresh();
}

void AuxSharedCollections::FeedUpdated(const AuxNativeTaskFeed::Snapshot& snapshot) {
  using State = AuxNativeTaskFeed::State;
  if (snapshot.state == State::kConnecting) return;
  if (snapshot.state != State::kReady) {
    feed_ready_ = false;
    FailWaiting(base::UTF16ToUTF8(snapshot.error));
    return;
  }
  feed_ready_ = true;
  waiting_deadline_.Stop();
  // Each call may queue another; this list is the ones waiting now.
  auto calls = std::exchange(waiting_, {});
  auto self = weak_.GetWeakPtr();
  for (auto& call : calls) {
    if (!self) return;
    Rpc(std::move(call.method), call.mutation, std::move(call.input), std::move(call.done));
  }
}

void AuxSharedCollections::FailWaiting(const std::string& why) {
  waiting_deadline_.Stop();
  auto calls = std::exchange(waiting_, {});
  auto self = weak_.GetWeakPtr();
  for (auto& call : calls) {
    if (!self) return;
    std::move(call.done).Run(base::unexpected(why.empty() ? std::string("unavailable") : why));
  }
}

void AuxSharedCollections::Share(BrowserWindowInterface& browser, base::DictValue source) {
  Rpc("collections.share", true, base::DictValue().Set("source", std::move(source)),
      base::BindOnce(&AuxSharedCollections::ShareAnswered, weak_.GetWeakPtr(),
                     browser.GetWeakPtr()));
}

void AuxSharedCollections::ShareAnswered(base::WeakPtr<BrowserWindowInterface> browser,
                                         base::expected<base::Value, std::string> reply) {
  Refresh();
  const auto* answer = reply.has_value() ? reply->GetIfDict() : nullptr;
  const auto* url = answer ? answer->FindString("url") : nullptr;
  if (Ok(reply) && url && IsShareUrl(*url)) {
    Copy(browser, *url, CopiedNote(answer->FindDict("keptBy")));
    return;
  }
  const auto* reason = answer ? answer->FindString("reason") : nullptr;
  if (!reply.has_value())
    LOG(WARNING) << "Aux sharing failed: " << reply.error();
  const int message = ShareFailure(reason ? *reason : std::string());
  Note(browser, l10n_util::GetStringUTF16(message),
       message == IDS_AUX_SHARE_SIGNED_OUT ? NoteAction::kSignIn : NoteAction::kNone);
}

void AuxSharedCollections::CopyLink(BrowserWindowInterface& browser, const std::string& url) {
  // A copy: `url` may be one of the marks, which a read replaces.
  const std::string link = url;
  if (!IsShareUrl(link)) return;
  auto self = weak_.GetWeakPtr();
  Copy(browser.GetWeakPtr(), link, l10n_util::GetStringUTF16(IDS_AUX_SHARE_COPIED));
  if (self) Refresh();
}

void AuxSharedCollections::Copy(base::WeakPtr<BrowserWindowInterface> browser,
                                const std::string& url,
                                std::u16string note) {
  // Writing the clipboard notifies its observers, which can close windows and
  // retire profile-bound owners: keep only weak pointers across it.
  auto self = weak_.GetWeakPtr();
  {
    ui::ScopedClipboardWriter writer(ui::ClipboardBuffer::kCopyPaste);
    writer.WriteText(base::UTF8ToUTF16(url));
  }
  if (!self) return;
  Note(browser, std::move(note), NoteAction::kManage);
}

void AuxSharedCollections::StopSharing(BrowserWindowInterface& browser, const std::string& id) {
  if (id.empty()) return;
  Rpc("collections.stop", true, base::DictValue().Set("id", id),
      base::BindOnce(
          [](base::WeakPtr<AuxSharedCollections> self,
             base::WeakPtr<BrowserWindowInterface> browser,
             base::expected<base::Value, std::string> reply) {
            if (!self) return;
            self->Refresh();
            self->Note(browser, l10n_util::GetStringUTF16(
                                    Ok(reply) ? IDS_AUX_SHARE_STOPPED : IDS_AUX_SHARE_STOP_FAILED));
          },
          weak_.GetWeakPtr(), browser.GetWeakPtr()));
}

void AuxSharedCollections::StopFollowing(BrowserWindowInterface& browser,
                                         const std::string& following_id) {
  if (following_id.empty()) return;
  Rpc("collections.unfollow", true, base::DictValue().Set("id", following_id),
      base::BindOnce(
          [](base::WeakPtr<AuxSharedCollections> self,
             base::WeakPtr<BrowserWindowInterface> browser,
             base::expected<base::Value, std::string> reply) {
            if (!self) return;
            self->Refresh();
            self->Note(browser, l10n_util::GetStringUTF16(Ok(reply) ? IDS_AUX_SHARE_UNFOLLOWED
                                                                    : IDS_AUX_SHARE_UNFOLLOW_FAILED));
          },
          weak_.GetWeakPtr(), browser.GetWeakPtr()));
}

void AuxSharedCollections::Note(base::WeakPtr<BrowserWindowInterface> browser,
                                std::u16string message, NoteAction action) {
  // A window that closed, or moved to another profile, hears nothing.
  if (!browser || browser->GetProfile() != profile_) return;
  HideNote();
  const bool has_action = action != NoteAction::kNone;
  auto* view = BrowserView::GetBrowserViewForBrowser(browser.get());
  const auto* layout = tabs::VerticalTabStripStateController::From(browser.get());
  auto* region = view && layout && layout->ShouldDisplayVerticalTabs()
                     ? view->vertical_tab_strip_region_view()
                     : nullptr;
  if (auto* toast = region ? region->aux_toast() : nullptr) {
    base::RepeatingClosure pressed;
    if (has_action)
      pressed = base::BindRepeating(
          [](base::WeakPtr<AuxSharedCollections> self,
             base::WeakPtr<BrowserWindowInterface> browser, std::string route) {
            // The note goes with its button's press.
            if (self) self->HideNote();
            if (browser) OpenAccountRoute(*browser, route);
          },
          weak_.GetWeakPtr(), browser,
          std::string(action == NoteAction::kManage ? "/settings/shared" : "/settings/account"));
    toast->Show(this, message, std::move(pressed),
                has_action ? l10n_util::GetStringUTF16(action == NoteAction::kManage
                                                           ? IDS_AUX_SHARE_MANAGE
                                                           : IDS_AUX_SHARE_SIGN_IN)
                           : std::u16string());
    note_window_ = browser;
    note_timer_.Start(FROM_HERE, has_action ? kNoteWithAction : kNote,
                      base::BindOnce(&AuxSharedCollections::HideNote, weak_.GetWeakPtr()));
    return;
  }
  // Tabs across the top: the browser's own toast carries the note, and the
  // same button (toast_service.cc registers it).
  auto* service = ToastService::From(browser.get());
  auto* controller = service ? service->toast_controller() : nullptr;
  if (!controller) return;
  ToastParams params(action == NoteAction::kManage   ? ToastId::kAuxShareManage
                     : action == NoteAction::kSignIn ? ToastId::kAuxShareSignIn
                                                     : ToastId::kAuxShareNote);
  params.body_string_override = std::move(message);
  controller->MaybeShowToast(std::move(params));
}

void AuxSharedCollections::HideNote() {
  note_timer_.Stop();
  auto browser = std::exchange(note_window_, nullptr);
  auto* view = browser ? BrowserView::GetBrowserViewForBrowser(browser.get()) : nullptr;
  auto* region = view ? view->vertical_tab_strip_region_view() : nullptr;
  if (auto* toast = region ? region->aux_toast() : nullptr) toast->Hide(this);
}
}  // namespace aux
