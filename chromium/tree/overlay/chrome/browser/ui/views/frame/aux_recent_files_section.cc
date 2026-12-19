// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_recent_files_section.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_contents_view.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include <cmath>
#include <utility>
#include "base/functional/bind.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "base/time/time.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/aux_recent_files_service.h"
#include "chrome/browser/ui/aux_chosen_files_service.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_section_clip_view.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_presentation.h"
#include "chrome/grit/generated_resources.h"
#include "components/prefs/pref_service.h"
#include "components/vector_icons/vector_icons.h"
#include "components/pref_registry/pref_registry_syncable.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/color/color_provider_key.h"
#include "ui/events/event.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/button/button_controller.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/widget.h"
namespace aux {
namespace {
constexpr char kExpanded[] = "aux.vertical_tabs.recent_files_expanded";
#include "chrome/browser/ui/views/frame/aux_vertical_bookmark_row_icons.inc"
SkColor RowColor(const views::View& view, bool secondary) {
  const bool dark = view.GetWidget() && view.GetWidget()->GetColorMode() ==
      ui::ColorProviderKey::ColorMode::kDark;
  return secondary ? (dark ? 0x8cfafafa : 0x8c0a0a0a)
                   : (dark ? 0xa6fafafa : 0xb80a0a0a);
}
// Retains the existing 32px / 14pt row, 16px icon, 10px hover corners.
class RecentFileRow final : public views::Button {
  METADATA_HEADER(RecentFileRow, views::Button)
 public:
  RecentFileRow(std::u16string name, bool available,
                base::RepeatingClosure reveal, base::RepeatingClosure drag)
      : views::Button(std::move(reveal)), name_(name), drag_(std::move(drag)), available_(available) {
    button_controller()->set_notify_action(views::ButtonController::NotifyAction::kOnRelease);
    SetFocusBehavior(FocusBehavior::ALWAYS);
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets::VH(6, 8)));
    layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
    icon_ = AddChildView(std::make_unique<views::ImageView>());
    icon_->SetCanProcessEventsWithinSubtree(false);
    icon_->SetPreferredSize(gfx::Size(16, 16));
    icon_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 0, 8));
    label_ = AddChildView(std::make_unique<views::Label>(
        available_ ? name
                   : l10n_util::GetStringFUTF16(IDS_AUX_RECENT_FILE_UNAVAILABLE, name)));
    label_->SetCanProcessEventsWithinSubtree(false);
    label_->SetAutoColorReadabilityEnabled(false);
    label_->SetSubpixelRenderingEnabled(false);
    label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    label_->SetElideBehavior(gfx::FADE_TAIL);
    const gfx::FontList font;
    label_->SetFontList(font.Derive(14 - font.GetFontSize(), gfx::Font::NORMAL,
                                   gfx::Font::Weight::NORMAL));
    layout->SetFlexForView(label_, 1);
    SetEnabled(available_);
    SetTooltipText(l10n_util::GetStringFUTF16(
        available_ ? IDS_AUX_RECENT_FILE_TOOLTIP
                   : IDS_AUX_RECENT_FILE_UNAVAILABLE_TOOLTIP,
        name));
    GetViewAccessibility().SetName(
        available_ ? name
                   : l10n_util::GetStringFUTF16(IDS_AUX_RECENT_FILE_UNAVAILABLE, name));
    Refresh();
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds& bounds) const override {
    auto size = views::Button::CalculatePreferredSize(bounds);
    size.set_height(aux::frame_metrics::RowHeight()); return size;
  }
  bool OnMousePressed(const ui::MouseEvent& event) override {
    pressed_ = event.IsOnlyLeftMouseButton(); dragged_ = false;
    origin_ = event.location();
    return views::Button::OnMousePressed(event);
  }
  bool OnMouseDragged(const ui::MouseEvent& event) override {
    if (pressed_ && !dragged_ && ExceededDragThreshold(event.location() - origin_)) {
      dragged_ = true; pressed_ = false;
      // Native drag may synchronously retire this row during a nested run loop.
      auto callback = drag_;
      SetState(STATE_NORMAL);
      callback.Run(); return true;
    }
    return views::Button::OnMouseDragged(event);
  }
  void OnMouseReleased(const ui::MouseEvent& event) override {
    pressed_ = false;
    if (dragged_) { SetState(STATE_NORMAL); return; }
    views::Button::OnMouseReleased(event);
  }
  void OnMouseCaptureLost() override {
    pressed_ = false;
    views::Button::OnMouseCaptureLost();
  }
 protected:
  void OnThemeChanged() override { views::Button::OnThemeChanged(); Refresh(); }
  void StateChanged(ButtonState old) override {
    views::Button::StateChanged(old); SchedulePaint();
  }
  void OnPaintBackground(gfx::Canvas* canvas) override {
    if (GetState() == STATE_NORMAL || GetState() == STATE_DISABLED) return;
    const bool dark = GetWidget() && GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
    cc::PaintFlags flags; flags.setAntiAlias(true);
    flags.setColor(dark ? 0x14fafafa : 0x140a0a0a);
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), 10, flags);
  }
 private:
  void Refresh() {
    label_->SetEnabledColor(RowColor(*this, !available_));
    icon_->SetImage(ui::ImageModel::FromVectorIcon(FileIcon(), RowColor(*this, true), 16));
  }
  // A file-type glyph from the name; the bookmark page icon read as a website.
  const gfx::VectorIcon& FileIcon() const {
    const auto dot = name_.rfind(u'.');
    const auto extension = dot == std::u16string::npos ? std::u16string()
        : base::ToLowerASCII(name_.substr(dot + 1));
    for (const char16_t* image : {u"png", u"jpg", u"jpeg", u"gif", u"webp", u"heic", u"heif", u"avif", u"tif", u"tiff", u"bmp", u"svg"})
      if (extension == image) return vector_icons::kPhotoIcon;
    for (const char16_t* video : {u"mov", u"mp4", u"m4v", u"webm", u"mkv", u"avi"})
      if (extension == video) return vector_icons::kVideoLibraryIcon;
    return vector_icons::kDescriptionIcon;
  }
  const std::u16string name_;
  base::RepeatingClosure drag_;
  raw_ptr<views::ImageView> icon_ = nullptr;
  raw_ptr<views::Label> label_ = nullptr;
  gfx::Point origin_;
  bool pressed_ = false, dragged_ = false;
  const bool available_;
};
BEGIN_METADATA(RecentFileRow)
END_METADATA
}  // namespace
void AuxRecentFilesSection::RegisterPrefs(user_prefs::PrefRegistrySyncable* registry) {
  registry->RegisterBooleanPref(kExpanded, true);
}
AuxRecentFilesSection::AuxRecentFilesSection(BrowserWindowInterface& browser)
    : AuxSectionView(l10n_util::GetStringUTF16(IDS_AUX_RECENT_FILES), true,
        base::BindRepeating(&AuxRecentFilesSection::Toggle, base::Unretained(this)),
        gfx::Insets::TLBR(4, 0, 4, 0), {}, {}, 2) {
  auto rows = std::make_unique<views::View>();
  auto* layout = rows->SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kVertical));
  layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStretch);
  layout->SetCollapseMarginsSpacing(true);
  rows_ = rows.get();
  clip_ = contents()->AddChildView(std::make_unique<AuxSectionClipView>(std::move(rows)));
  clip_->SetProperty(views::kMarginsKey, gfx::Insets::VH(0, 8));
  // The same thin divider as Bookmarks and Chats; it follows this section's
  // own visibility (no files, no section, no divider).
  auto* divider = AddChildView(std::make_unique<AuxSectionDivider>());
  divider->SetVisible(true);
  divider->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(8, 0, 0, 0));
  animation_.SetSlideDuration(gfx::Animation::ShouldRenderRichAnimation()
      ? base::Milliseconds(180) : base::TimeDelta());
  BindBrowser(browser);
}
AuxRecentFilesSection::~AuxRecentFilesSection() { PauseProfileObservation(); }
void AuxRecentFilesSection::PauseProfileObservation() {
  weak_factory_.InvalidateWeakPtrs(); refresh_pending_ = false;
  prefs_.RemoveAll(); chosen_changed_ = {};
  if (manager_) manager_->RemoveObserver(this);
  manager_ = nullptr;
  for (const auto& [item, state] : observed_) item->RemoveObserver(this);
  observed_.clear(); profile_.reset();
  rows_->RemoveAllChildViews(); row_count_ = 0; listed_.clear(); SetVisible(false);
}
void AuxRecentFilesSection::BindBrowser(BrowserWindowInterface& browser) {
  PauseProfileObservation();
  auto* profile = browser.GetProfile();
  if (!profile || profile->IsOffTheRecord()) return;
  profile_ = profile->GetWeakPtr();
  chosen_changed_ = files::ObserveChosenFilesChanged(profile,
      base::BindRepeating(&AuxRecentFilesSection::ScheduleRefresh, weak_factory_.GetWeakPtr()));
  manager_ = profile->GetDownloadManager();
  manager_->AddObserver(this);
  content::DownloadManager::DownloadVector items;
  manager_->GetAllDownloads(&items);
  for (download::DownloadItem* item : items) { observed_.emplace(item, item->GetState()); item->AddObserver(this); }
  prefs_.Init(profile->GetPrefs());
  prefs_.Add(kExpanded, base::BindRepeating(&AuxRecentFilesSection::PreferenceChanged,
                                         base::Unretained(this)));
  expanded_ = profile->GetPrefs()->GetBoolean(kExpanded);
  animation_.Reset(expanded_ ? 1 : 0); SetDisclosureOpen(expanded_, /*animate=*/false);
  Refresh();
}
void AuxRecentFilesSection::Toggle() {
  if (profile_) profile_->GetPrefs()->SetBoolean(kExpanded, !expanded_);
}
void AuxRecentFilesSection::PreferenceChanged() {
  if (!profile_) return;
  expanded_ = profile_->GetPrefs()->GetBoolean(kExpanded);
  SetDisclosureOpen(expanded_); clip_->SetVisible(true);
  if (expanded_) animation_.Show(); else animation_.Hide();
  ApplyHeight();
}
void AuxRecentFilesSection::ScheduleRefresh() {
  if (refresh_pending_ || !manager_) return;
  refresh_pending_ = true;
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE,
      base::BindOnce(&AuxRecentFilesSection::Refresh, weak_factory_.GetWeakPtr()));
}
void AuxRecentFilesSection::Refresh() {
  refresh_pending_ = false;
  if (!profile_ || !manager_) {
    rows_->RemoveAllChildViews(); row_count_ = 0; listed_.clear();
    SetVisible(false); return;
  }
  auto listing = files::ListRecentFiles(profile_.get());
  std::vector<std::tuple<std::string, std::string, bool>> listed;
  if (const auto* entries = listing.FindList("files")) for (const auto& entry : *entries) {
    const auto* file = entry.GetIfDict();
    const auto* id = file ? file->FindString("id") : nullptr;
    const auto* name = file ? file->FindString("name") : nullptr;
    if (!id || !name) continue;
    listed.emplace_back(*id, *name, file->FindBool("available").value_or(false));
    if (listed.size() == 5) break;
  }
  // The same rows as shown: they stay, with any press or hover on them.
  if (listed == listed_ && row_count_ == static_cast<int>(listed.size())) return;
  rows_->RemoveAllChildViews(); row_count_ = 0;
  listed_ = std::move(listed);
  for (const auto& [id, name, available] : listed_) {
    auto row = std::make_unique<RecentFileRow>(base::UTF8ToUTF16(name), available,
        base::BindRepeating(&AuxRecentFilesSection::Reveal, weak_factory_.GetWeakPtr(), id),
        base::BindRepeating(&AuxRecentFilesSection::Drag, weak_factory_.GetWeakPtr(), id));
    if (row_count_) row->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(kSidebarRowGap, 0, 0, 0));
    rows_->AddChildView(std::move(row));
    ++row_count_;
  }
  SetVisible(row_count_ > 0); ApplyHeight();
}
void AuxRecentFilesSection::Reveal(const std::string& guid) {
  if (profile_) files::RevealRecentFile(profile_.get(), guid);
}
void AuxRecentFilesSection::Drag(const std::string& guid) {
  if (profile_ && GetWidget())
    files::DragRecentDownload(profile_.get(), guid, GetWidget()->GetNativeView());
}
void AuxRecentFilesSection::ApplyHeight() {
  const int natural = rows_->GetPreferredSize().height();
  const int height = std::round(natural * animation_.GetCurrentValue());
  clip_->SetHeights(height, natural);
  clip_->SetVisible(height > 0 || animation_.is_animating());
}
void AuxRecentFilesSection::OnDownloadCreated(content::DownloadManager* manager, download::DownloadItem* item) {
  if (manager != manager_) return;
  if (observed_.emplace(item, item->GetState()).second) item->AddObserver(this);
  ScheduleRefresh();
}
void AuxRecentFilesSection::OnManagerInitialized() { ScheduleRefresh(); }
void AuxRecentFilesSection::ManagerGoingDown(content::DownloadManager*) { PauseProfileObservation(); }
void AuxRecentFilesSection::OnDownloadUpdated(download::DownloadItem* item) {
  // Only finished downloads are listed, so progress changes nothing here: a
  // refresh waits for a change of state, or news of a finished one (its file
  // moved or removed).
  const auto state = item->GetState();
  const auto found = observed_.find(item);
  const bool changed = found == observed_.end() || found->second != state;
  if (found != observed_.end()) found->second = state;
  if (changed || state == download::DownloadItem::COMPLETE) ScheduleRefresh();
}
void AuxRecentFilesSection::OnDownloadRemoved(download::DownloadItem* item) {
  if (observed_.erase(item)) item->RemoveObserver(this);
  ScheduleRefresh();
}
void AuxRecentFilesSection::OnDownloadDestroyed(download::DownloadItem* item) {
  observed_.erase(item); ScheduleRefresh();
}
void AuxRecentFilesSection::AnimationProgressed(const gfx::Animation*) { ApplyHeight(); }
void AuxRecentFilesSection::AnimationEnded(const gfx::Animation*) { ApplyHeight(); }
void AuxRecentFilesSection::AnimationCanceled(const gfx::Animation*) { ApplyHeight(); }
BEGIN_METADATA(AuxRecentFilesSection)
END_METADATA
}  // namespace aux
