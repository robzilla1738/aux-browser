// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_chats_section.h"

#include <cmath>
#include <memory>
#include <utility>

#include "base/check.h"
#include "base/functional/bind.h"
#include "base/time/time.h"
#include "chrome/browser/ui/views/frame/aux_new_chat_view.h"
#include "chrome/browser/ui/views/frame/aux_section_clip_view.h"
#include "chrome/grit/generated_resources.h"
#include "components/pref_registry/pref_registry_syncable.h"
#include "components/prefs/pref_service.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/view_class_properties.h"

namespace aux {
namespace {

constexpr char kExpanded[] = "aux.vertical_tabs.chats_section_expanded";
constexpr auto kSectionInsets = gfx::Insets::TLBR(4, 0, 4, 0);
constexpr int kContentTopMargin = 3;
constexpr int kSideInset = 8;
constexpr int kRowGap = 3;
// The list keeps a point below its last row, so that row's highlight is
// never cut off by the clip.
constexpr int kListBottomRoom = 1;
constexpr base::TimeDelta kSlideDuration = base::Milliseconds(180);

}  // namespace

// static
void AuxChatsSection::RegisterPrefs(user_prefs::PrefRegistrySyncable* registry) {
  registry->RegisterBooleanPref(kExpanded, true);
}

AuxChatsSection::AuxChatsSection(PrefService& prefs,
                                 Actions actions,
                                 std::u16string shortcut_help)
    : AuxSectionView(l10n_util::GetStringUTF16(IDS_AUX_CHATS),
                     /*disclosure=*/true,
                     base::BindRepeating(&AuxChatsSection::Toggle,
                                         base::Unretained(this)),
                     kSectionInsets,
                     {},
                     {},
                     kContentTopMargin),
      actions_(std::move(actions)) {
  header_button()->SetTooltipText(
      l10n_util::GetStringUTF16(IDS_AUX_CHATS_TOOLTIP));
  SetSectionContext(base::BindRepeating(&AuxChatsSection::ShowSectionContext,
                                        base::Unretained(this)));

  new_chat_ = contents()->AddChildView(std::make_unique<AuxNewChatView>(
      actions_.new_chat, std::move(shortcut_help)));
  new_chat_->SetProperty(views::kMarginsKey, gfx::Insets::VH(0, kSideInset));

  auto rows = std::make_unique<views::View>();
  auto* rows_layout = rows->SetLayoutManager(
      std::make_unique<views::BoxLayout>(views::BoxLayout::Orientation::kVertical));
  rows_layout->set_cross_axis_alignment(
      views::BoxLayout::CrossAxisAlignment::kStretch);
  rows_layout->SetCollapseMarginsSpacing(true);
  rows_view_ = rows.get();
  clip_ = contents()->AddChildView(
      std::make_unique<AuxSectionClipView>(std::move(rows)));
  clip_->SetProperty(views::kMarginsKey,
                     gfx::Insets::TLBR(kRowGap, kSideInset, 0, kSideInset));
  clip_->SetVisible(false);

  animation_.SetSlideDuration(gfx::Animation::ShouldRenderRichAnimation()
                                  ? kSlideDuration
                                  : base::TimeDelta());
  BindProfilePrefs(prefs);
}

AuxChatsSection::~AuxChatsSection() = default;

void AuxChatsSection::SetChats(const std::vector<Chat>& chats) {
  if (chats == chats_) return;
  chats_ = chats;
  rows_.clear();
  rows_view_->RemoveAllChildViews();
  for (const Chat& chat : chats_) {
    auto* row = rows_view_->AddChildView(std::make_unique<AuxChatRow>(
        chat, actions_.selected, actions_.rename, actions_.archive,
        actions_.context));
    if (!rows_.empty())
      row->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(kRowGap, 0, 0, 0));
    row->SetSelected(selected_id_ && chat.id == *selected_id_);
    rows_.push_back(row);
  }
  if (!chats_.empty()) {
    Chat all;
    all.title = l10n_util::GetStringUTF16(IDS_AUX_SHOW_ALL);
    auto* show_all = rows_view_->AddChildView(std::make_unique<AuxChatRow>(
        std::move(all),
        base::BindRepeating(
            [](const base::RepeatingClosure& all_chats, const std::string&) {
              if (all_chats) all_chats.Run();
            },
            actions_.all_chats),
        AuxChatRow::Action(), AuxChatRow::Action(), AuxChatRow::Context(),
        /*show_all=*/true));
    show_all->SetProperty(views::kMarginsKey,
                          gfx::Insets::TLBR(kRowGap, 0, 0, 0));
  }
  ApplyHeight();
}

void AuxChatsSection::SetSelectedChat(std::optional<std::string> id) {
  selected_id_ = std::move(id);
  for (AuxChatRow* row : rows_)
    row->SetSelected(selected_id_ && row->chat().id == *selected_id_);
}

void AuxChatsSection::SetNewChatRepresentedTab(std::optional<tabs::TabHandle> tab,
                                               bool active) {
  new_chat_->SetRepresentedTab(tab, active);
}

void AuxChatsSection::PauseProfileObservation() {
  pref_observer_.RemoveAll();
  prefs_ = nullptr;
}

void AuxChatsSection::BindProfilePrefs(PrefService& prefs) {
  CHECK(prefs.FindPreference(kExpanded));
  PauseProfileObservation();
  prefs_ = &prefs;
  pref_observer_.Init(prefs_);
  pref_observer_.Add(kExpanded,
                     base::BindRepeating(&AuxChatsSection::PreferenceChanged,
                                         base::Unretained(this)));
  expanded_ = prefs_->GetBoolean(kExpanded);
  animation_.Reset(expanded_ ? 1 : 0);
  SetDisclosureOpen(expanded_, /*animate=*/false);
  ApplyHeight();
}

void AuxChatsSection::ExpandFromTaskAssociation() {
  if (expanded_) return;
  expanded_ = true;
  SetDisclosureOpen(true);
  clip_->SetVisible(!chats_.empty());
  animation_.Show();
  ApplyHeight();
}

void AuxChatsSection::Toggle() {
  if (prefs_) prefs_->SetBoolean(kExpanded, !expanded_);
}

void AuxChatsSection::PreferenceChanged() {
  if (!prefs_) return;
  const bool expanded = prefs_->GetBoolean(kExpanded);
  if (expanded == expanded_) return;
  expanded_ = expanded;
  SetDisclosureOpen(expanded_);
  clip_->SetVisible(!chats_.empty());
  if (expanded_)
    animation_.Show();
  else
    animation_.Hide();
  ApplyHeight();
}

void AuxChatsSection::ApplyHeight() {
  const int natural =
      chats_.empty()
          ? 0
          : rows_view_->GetPreferredSize().height() + kListBottomRoom;
  const int height =
      static_cast<int>(std::round(natural * animation_.GetCurrentValue()));
  clip_->SetHeights(height, natural);
  clip_->SetVisible(!chats_.empty() &&
                    (height > 0 || animation_.is_animating()));
  PreferredSizeChanged();
}

void AuxChatsSection::ShowSectionContext(views::View* source,
                                         const ui::MouseEvent& event) {
  if (actions_.section_context) actions_.section_context.Run(source, event);
}

void AuxChatsSection::AnimationProgressed(const gfx::Animation*) {
  ApplyHeight();
}

void AuxChatsSection::AnimationEnded(const gfx::Animation*) {
  ApplyHeight();
}

void AuxChatsSection::AnimationCanceled(const gfx::Animation*) {
  ApplyHeight();
}

BEGIN_METADATA(AuxChatsSection)
END_METADATA

}  // namespace aux
