// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_media_player.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <ranges>
#include <utility>

#include "base/functional/bind.h"
#include "base/i18n/rtl.h"
#include "base/strings/utf_string_conversions.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/favicon/favicon_utils.h"
#include "chrome/browser/ui/aux_media_commands.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/tab_enums.h"
#include "chrome/browser/ui/tabs/tab_muted_utils.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "chrome/browser/ui/views/frame/aux_site_engine_service.h"
#include "chrome/grit/generated_resources.h"
#include "components/favicon/content/content_favicon_driver.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/media_session.h"
#include "content/public/browser/media_session_service.h"
#include "content/public/browser/web_contents.h"
#include "skia/ext/image_operations.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/color/color_provider_key.h"
#include "ui/compositor/layer.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/image/image_skia_operations.h"
#include "ui/gfx/paint_vector_icon.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/controls/button/image_button.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/label.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {
#include "chrome/browser/ui/views/frame/aux_media_player_icons.inc"

using media_session::mojom::MediaSessionAction;
using media_session::mojom::MediaPlaybackState;
using media_session::mojom::MediaSessionInfo;

// The controls row, the title row hover adds above it, and their insets.
constexpr int kControlsHeight = 36;
constexpr int kButton = 28;
constexpr int kTitleHeight = kButton;
constexpr int kInset = 4;
constexpr int kIcon = 16;
constexpr base::TimeDelta kExpand = base::Milliseconds(180);

bool Dark(const views::View& view) {
  return view.GetWidget() &&
         view.GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
}
SkColor Ink(const views::View& view, SkAlpha alpha) {
  const SkColor base = Dark(view) ? SK_ColorWHITE : SkColorSetRGB(0x0a, 0x0a, 0x0a);
  return SidebarInk(view, SkColorSetA(base, alpha));
}
int CardRadius() { return aux_theme::CapsuleStyle() ? 18 : frame_metrics::kPopoverRadius; }

// A round glyph button with the sidebar rows' hover fill.
class PlayerButton final : public views::ImageButton {
  METADATA_HEADER(PlayerButton, views::ImageButton)

 public:
  PlayerButton(PressedCallback pressed, int tooltip)
      : views::ImageButton(std::move(pressed)) {
    SetPreferredSize(gfx::Size(kButton, kButton));
    SetImageHorizontalAlignment(ALIGN_CENTER);
    SetImageVerticalAlignment(ALIGN_MIDDLE);
    SetTooltip(tooltip);
    views::InstallCircleHighlightPathGenerator(this);
  }
  void SetTooltip(int tooltip) {
    SetTooltipText(l10n_util::GetStringUTF16(tooltip));
    GetViewAccessibility().SetName(l10n_util::GetStringUTF16(tooltip));
  }
  void SetIcon(const gfx::VectorIcon& icon) {
    icon_ = &icon;
    UpdateImage();
  }
  void SetPicture(const gfx::ImageSkia& picture) {
    icon_ = nullptr;
    picture_ = picture;
    UpdateImage();
  }
  void UpdateImage() {
    if (!GetWidget()) return;
    if (!icon_) {
      SetImageModel(STATE_NORMAL, ui::ImageModel::FromImageSkia(picture_));
      return;
    }
    SetImageModel(STATE_NORMAL, ui::ImageModel::FromVectorIcon(*icon_, Ink(*this, 0xd9), kIcon));
    SetImageModel(STATE_DISABLED, ui::ImageModel::FromVectorIcon(*icon_, Ink(*this, 0x4d), kIcon));
  }

 protected:
  void OnThemeChanged() override {
    views::ImageButton::OnThemeChanged();
    UpdateImage();
  }
  void StateChanged(ButtonState) override { SchedulePaint(); }
  void OnPaintBackground(gfx::Canvas* canvas) override {
    if (GetState() != STATE_HOVERED && GetState() != STATE_PRESSED) return;
    cc::PaintFlags fill;
    fill.setAntiAlias(true);
    fill.setColor(Ink(*this, GetState() == STATE_PRESSED ? 0x24 : 0x14));
    canvas->DrawCircle(gfx::RectF(GetLocalBounds()).CenterPoint(), kButton / 2.f, fill);
  }

 private:
  raw_ptr<const gfx::VectorIcon> icon_ = nullptr;
  gfx::ImageSkia picture_;
};
BEGIN_METADATA(PlayerButton)
END_METADATA

template <typename Method>
PlayerButton* AddButton(views::View* row, AuxMediaPlayer* player, Method method, int tooltip) {
  return row->AddChildView(std::make_unique<PlayerButton>(
      base::BindRepeating(method, base::Unretained(player)), tooltip));
}
}  // namespace

AuxMediaPlayer::AuxMediaPlayer(BrowserWindowInterface& browser)
    : views::AnimationDelegateViews(this), browser_(browser.GetWeakPtr()) {
  SetNotifyEnterExitOnChild(true);
  SetPaintToLayer();
  layer()->SetFillsBoundsOpaquely(false);
  layer()->SetMasksToBounds(true);
  SetVisible(false);
  GetViewAccessibility().SetRole(ax::mojom::Role::kGroup);
  expand_.SetSlideDuration(kExpand);
  expand_.SetTweenType(gfx::Tween::EASE_OUT);

  auto* title_row = AddChildView(std::make_unique<views::View>());
  title_row->SetPaintToLayer();
  title_row->layer()->SetFillsBoundsOpaquely(false);
  title_row->layer()->SetOpacity(0.f);
  title_row_ = title_row;
  auto label = std::make_unique<views::Label>();
  label->SetAutoColorReadabilityEnabled(false);
  label->SetSubpixelRenderingEnabled(false);
  label->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  label->SetElideBehavior(gfx::ELIDE_TAIL);
  label->SetFontList(gfx::FontList().DeriveWithWeight(gfx::Font::Weight::MEDIUM));
  title_label_ = title_row->AddChildView(std::move(label));
  pip_ = AddButton(title_row, this, &AuxMediaPlayer::TogglePictureInPicture,
                   IDS_AUX_MEDIA_PICTURE_IN_PICTURE);
  static_cast<PlayerButton*>(pip_.get())->SetIcon(kAuxPlayerPictureInPictureIcon);
  close_ = AddButton(title_row, this, &AuxMediaPlayer::Close, IDS_AUX_MEDIA_CLOSE);
  static_cast<PlayerButton*>(close_.get())->SetIcon(kAuxPlayerCloseIcon);

  controls_ = AddChildView(std::make_unique<views::View>());
  site_ = AddButton(controls_, this, &AuxMediaPlayer::GoToTab, IDS_AUX_MEDIA_GO_TO_TAB);
  previous_ = AddButton(controls_, this, &AuxMediaPlayer::Previous, IDS_AUX_MEDIA_PREVIOUS);
  static_cast<PlayerButton*>(previous_.get())->SetIcon(kAuxPlayerPreviousIcon);
  play_ = AddButton(controls_, this, &AuxMediaPlayer::PlayPause, IDS_AUX_MEDIA_PLAY);
  static_cast<PlayerButton*>(play_.get())->SetIcon(kAuxPlayerPlayIcon);
  next_ = AddButton(controls_, this, &AuxMediaPlayer::Next, IDS_AUX_MEDIA_NEXT);
  static_cast<PlayerButton*>(next_.get())->SetIcon(kAuxPlayerNextIcon);
  mute_ = AddButton(controls_, this, &AuxMediaPlayer::ToggleMute, IDS_AUX_MEDIA_MUTE);
  static_cast<PlayerButton*>(mute_.get())->SetIcon(kAuxPlayerVolumeIcon);

  browser.GetTabStripModel()->AddObserver(this);
  content::GetMediaSessionService().BindAudioFocusManager(focus_.BindNewPipeAndPassReceiver());
  focus_->AddObserver(focus_receiver_.BindNewPipeAndPassRemote());
  focus_->GetFocusRequests(base::BindOnce(&AuxMediaPlayer::FocusRequests,
                                          weak_factory_.GetWeakPtr()));
}

AuxMediaPlayer::~AuxMediaPlayer() = default;

void AuxMediaPlayer::SetNarrow(bool narrow) {
  if (narrow_ == narrow) return;
  narrow_ = narrow;
  Refresh();
}

gfx::Size AuxMediaPlayer::CalculatePreferredSize(const views::SizeBounds&) const {
  // Below the card, the gutter the footer's rows keep above them.
  return gfx::Size(0, kControlsHeight +
      static_cast<int>(std::lround(kTitleHeight * expand_.GetCurrentValue())) +
      frame_metrics::Gutter());
}

void AuxMediaPlayer::Layout(PassKey) {
  const gfx::Rect card(frame_metrics::Gutter(), 0,
                       std::max(0, width() - 2 * frame_metrics::Gutter()),
                       height() - frame_metrics::Gutter());
  // The controls hold the card's bottom; the title row is uncovered above them.
  controls_->SetBounds(card.x() + kInset, card.bottom() - kControlsHeight + (kControlsHeight - kButton) / 2,
                       card.width() - 2 * kInset, kButton);
  // Space the controls evenly with the site first. Media transport controls stay
  // in physical left-to-right order (previous, play/pause, next) in RTL.
  const bool rtl = base::i18n::IsRTL();
  const std::array<views::View*, 5> ordered = {
      site_.get(), rtl ? next_.get() : previous_.get(), play_.get(),
      rtl ? previous_.get() : next_.get(), mute_.get()};
  const int count = static_cast<int>(ordered.size());
  const int gap = count > 1 ? (controls_->width() - count * kButton) / (count - 1) : 0;
  for (int i = 0; i < count; ++i)
    ordered[i]->SetBounds(i * (kButton + gap), 0, kButton, kButton);
  title_row_->SetBounds(card.x() + kInset, controls_->y() - kTitleHeight,
                        card.width() - 2 * kInset, kTitleHeight);
  close_->SetBounds(title_row_->width() - kButton, (kTitleHeight - kButton) / 2, kButton, kButton);
  pip_->SetBounds(close_->x() - kButton, close_->y(), kButton, kButton);
  title_label_->SetBounds(6, 0, std::max(0, pip_->x() - 10), kTitleHeight);
}

void AuxMediaPlayer::OnMouseEntered(const ui::MouseEvent&) {
  expand_.Show();
}

void AuxMediaPlayer::OnMouseExited(const ui::MouseEvent&) {
  if (!IsMouseHovered()) expand_.Hide();
}

void AuxMediaPlayer::AnimationProgressed(const gfx::Animation*) {
  title_row_->layer()->SetOpacity(static_cast<float>(expand_.GetCurrentValue()));
  PreferredSizeChanged();
}

void AuxMediaPlayer::AnimationEnded(const gfx::Animation* animation) {
  AnimationProgressed(animation);
}

void AuxMediaPlayer::OnThemeChanged() {
  views::View::OnThemeChanged();
  UpdateColors();
}

void AuxMediaPlayer::UpdateColors() {
  if (!GetWidget()) return;
  title_label_->SetEnabledColor(Ink(*this, 0xd9));
  SchedulePaint();
}

void AuxMediaPlayer::OnPaintBackground(gfx::Canvas* canvas) {
  // The sidebar's own soft fill, as under the address and search fields, so the
  // card takes on any theme's tint instead of sitting on it as a dark slab.
  cc::PaintFlags fill;
  fill.setAntiAlias(true);
  fill.setColor(Ink(*this, 0x14));
  canvas->DrawRoundRect(gfx::RectF(frame_metrics::Gutter(), 0,
                                   std::max(0, width() - 2 * frame_metrics::Gutter()),
                                   height() - frame_metrics::Gutter()),
                        CardRadius(), fill);
}

void AuxMediaPlayer::OnTabStripModelChanged(TabStripModel* model,
                                            const TabStripModelChange& change,
                                            const TabStripSelectionChange& selection) {
  if (web_contents() && model->GetIndexOfWebContents(web_contents()) == TabStripModel::kNoTab) {
    Forget();
    return;
  }
  if (!web_contents() && !GetVisible()) {
    return;
  }
  Refresh();
}

void AuxMediaPlayer::OnTabChangedAt(tabs::TabInterface* tab, TabChangeType type) {
  if (type != TabChangeType::kLoadingOnly && tab && web_contents() &&
      tab->GetContents() == web_contents() && site_engine::IsWebKit(web_contents())) {
    Refresh();
  }
}

void AuxMediaPlayer::DidUpdateAudioMutingState(bool) {
  Refresh();
}

void AuxMediaPlayer::TitleWasSet(content::NavigationEntry*) {
  Refresh();
}

void AuxMediaPlayer::WebContentsDestroyed() {
  Forget();
}

void AuxMediaPlayer::FocusRequests(
    std::vector<media_session::mojom::AudioFocusRequestStatePtr> requests) {
  // The newest request is last; follow the newest one in this window.
  const auto ended = std::exchange(ended_, nullptr);
  for (auto& request : std::views::reverse(requests)) {
    if (!request->request_id) continue;
    if (request->session_info &&
        request->session_info->state == MediaSessionInfo::SessionState::kInactive) {
      continue;
    }
    auto* contents = content::MediaSession::GetWebContentsFromRequestId(*request->request_id);
    if (contents && contents == ended.get()) continue;
    if (contents && browser_ &&
        browser_->GetTabStripModel()->GetIndexOfWebContents(contents) != TabStripModel::kNoTab) {
      Follow(contents);
      return;
    }
  }
}

void AuxMediaPlayer::OnFocusGained(media_session::mojom::AudioFocusRequestStatePtr state) {
  if (!state->request_id || !browser_) return;
  auto* contents = content::MediaSession::GetWebContentsFromRequestId(*state->request_id);
  if (contents &&
      browser_->GetTabStripModel()->GetIndexOfWebContents(contents) != TabStripModel::kNoTab)
    Follow(contents);
}

void AuxMediaPlayer::Follow(content::WebContents* contents) {
  if (contents == web_contents()) return;
  Forget();
  Observe(contents);
  dismissed_ = false;
  // The session sends its info, metadata and actions as the observer joins.
  content::MediaSession::Get(contents)->AddObserver(session_receiver_.BindNewPipeAndPassRemote());
}

void AuxMediaPlayer::Forget() {
  session_receiver_.reset();
  Observe(nullptr);
  actions_.clear();
  title_.clear();
  active_ = playing_ = false;
  Refresh();
}

void AuxMediaPlayer::MediaSessionInfoChanged(media_session::mojom::MediaSessionInfoPtr info) {
  const bool was_playing = playing_;
  active_ = info && info->state != MediaSessionInfo::SessionState::kInactive;
  playing_ = info && info->playback_state == MediaPlaybackState::kPlaying;
  // Closed, it returns once its media plays again.
  if (playing_ && !was_playing) dismissed_ = false;
  if (!active_) {
    // The newest session ended; an older tab of this window may still play.
    ended_ = web_contents() ? web_contents()->GetWeakPtr() : nullptr;
    Forget();
    focus_->GetFocusRequests(base::BindOnce(&AuxMediaPlayer::FocusRequests,
                                            weak_factory_.GetWeakPtr()));
    return;
  }
  Refresh();
}

void AuxMediaPlayer::MediaSessionMetadataChanged(
    const std::optional<media_session::MediaMetadata>& metadata) {
  title_ = metadata ? metadata->title : std::u16string();
  Refresh();
}

void AuxMediaPlayer::MediaSessionActionsChanged(
    const std::vector<MediaSessionAction>& actions) {
  actions_ = actions;
  Refresh();
}

bool AuxMediaPlayer::Has(MediaSessionAction action) const {
  return std::ranges::find(actions_, action) != actions_.end();
}

void AuxMediaPlayer::Refresh() {
  content::WebContents* contents = web_contents();
  const bool in_front = contents && browser_ &&
      browser_->GetTabStripModel()->GetActiveWebContents() == contents;
  const bool show = contents && active_ && !dismissed_ && !in_front && !narrow_;
  if (show != GetVisible()) {
    SetVisible(show);
    if (!show) expand_.Reset(0);
    AnimationProgressed(&expand_);
  }
  if (!contents) return;
  const auto media = site_engine::MediaState(contents);
  if (media.active) {
    title_label_->SetText(media.title && *media.title ? base::UTF8ToUTF16(media.title)
                                                     : contents->GetTitle());
  } else {
    title_label_->SetText(title_.empty() ? contents->GetTitle() : title_);
  }
  GetViewAccessibility().SetName(std::u16string(title_label_->GetText()));
  auto* driver = favicon::ContentFaviconDriver::FromWebContents(contents);
  gfx::Image favicon = driver ? driver->GetFavicon() : gfx::Image();
  if (favicon.IsEmpty()) favicon = favicon::GetDefaultFavicon();
  static_cast<PlayerButton*>(site_.get())->SetPicture(gfx::ImageSkiaOperations::CreateResizedImage(
      *favicon.ToImageSkia(), skia::ImageOperations::RESIZE_BEST, gfx::Size(kIcon, kIcon)));
  auto* play = static_cast<PlayerButton*>(play_.get());
  play->SetIcon(playing_ ? kAuxPlayerPauseIcon : kAuxPlayerPlayIcon);
  play->SetTooltip(playing_ ? IDS_AUX_MEDIA_PAUSE : IDS_AUX_MEDIA_PLAY);
  previous_->SetEnabled(media.active ? media.previous_track : Has(MediaSessionAction::kPreviousTrack));
  next_->SetEnabled(media.active ? media.next_track : Has(MediaSessionAction::kNextTrack));
  const bool muted = contents->IsAudioMuted();
  auto* mute = static_cast<PlayerButton*>(mute_.get());
  mute->SetIcon(muted ? kAuxPlayerMutedIcon : kAuxPlayerVolumeIcon);
  mute->SetTooltip(muted ? IDS_AUX_MEDIA_UNMUTE : IDS_AUX_MEDIA_MUTE);
  pip_->SetEnabled(media.picture_in_picture || contents->HasPictureInPictureVideo() ||
                   Has(MediaSessionAction::kEnterPictureInPicture));
}

void AuxMediaPlayer::GoToTab() {
  if (!browser_ || !web_contents()) return;
  auto* model = browser_->GetTabStripModel();
  const int index = model->GetIndexOfWebContents(web_contents());
  if (index != TabStripModel::kNoTab) model->ActivateTabAt(index);
}

void AuxMediaPlayer::Previous() {
  if (site_engine::IsWebKit(web_contents())) {
    site_engine::MediaCommand(web_contents(), AUX_WK_PREVIOUS);
    return;
  }
  if (web_contents()) content::MediaSession::Get(web_contents())->PreviousTrack();
}

void AuxMediaPlayer::PlayPause() {
  if (!web_contents()) return;
  auto* session = content::MediaSession::Get(web_contents());
  if (playing_)
    session->Suspend(media_session::mojom::MediaSession::SuspendType::kUI);
  else
    session->Resume(media_session::mojom::MediaSession::SuspendType::kUI);
}

void AuxMediaPlayer::Next() {
  if (site_engine::IsWebKit(web_contents())) {
    site_engine::MediaCommand(web_contents(), AUX_WK_NEXT);
    return;
  }
  if (web_contents()) content::MediaSession::Get(web_contents())->NextTrack();
}

void AuxMediaPlayer::ToggleMute() {
  if (auto* contents = web_contents())
    SetTabAudioMuted(contents, !contents->IsAudioMuted(), TabMutedReason::kAudioIndicator,
                     std::string());
}

void AuxMediaPlayer::TogglePictureInPicture() {
  if (site_engine::IsWebKit(web_contents())) {
    site_engine::MediaCommand(web_contents(), AUX_WK_TOGGLE_PIP);
    return;
  }
  if (web_contents()) ToggleAuxVideoPictureInPicture(web_contents());
}

void AuxMediaPlayer::Close() {
  if (!web_contents()) return;
  // Closing stops the media; the player returns once it plays again.
  if (playing_)
    content::MediaSession::Get(web_contents())->Suspend(
        media_session::mojom::MediaSession::SuspendType::kUI);
  dismissed_ = true;
  Refresh();
}

BEGIN_METADATA(AuxMediaPlayer)
END_METADATA
}  // namespace aux
