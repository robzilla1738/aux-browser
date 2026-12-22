// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_toolbar_downloads_button.h"

#include "base/functional/bind.h"
#include "base/i18n/rtl.h"
#include "chrome/app/chrome_command_ids.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/actions/chrome_action_id.h"
#include "chrome/browser/ui/color/chrome_color_id.h"
#include "chrome/browser/ui/views/download/bubble/download_toolbar_ui_controller.h"
#include "chrome/browser/ui/views/frame/aux_download_fly.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/toolbar/pinned_action_toolbar_button_menu_model.h"
#include "chrome/grit/generated_resources.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/compositor/layer.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/paint_vector_icon.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/controls/menu/menu_runner.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {
#include "chrome/browser/ui/views/frame/aux_footer_icons.inc"

constexpr base::TimeDelta kReveal = base::Milliseconds(180);
}  // namespace

ToolbarDownloadsButton::ToolbarDownloadsButton(BrowserView& view, int size)
    : ProfileSearchButton(base::BindRepeating(&ToolbarDownloadsButton::Pressed,
                                              base::Unretained(this)),
                          kFooterDownloadIcon,
                          l10n_util::GetStringUTF16(IDS_TOOLTIP_DOWNLOAD_ICON)),
      view_(view),
      size_(size) {
  SetFocusBehavior(FocusBehavior::ALWAYS);
  ShortcutTip::Install(*this,
                       l10n_util::GetStringUTF16(IDS_TOOLTIP_DOWNLOAD_ICON),
                       IDC_SHOW_DOWNLOADS);
  // The menu's Pin and Unpin read the action from here.
  SetProperty(kActionIdKey, kActionShowDownloads);
  set_context_menu_controller(this);
  SetPaintToLayer();
  layer()->SetFillsBoundsOpaquely(false);
  reveal_.SetSlideDuration(kReveal);
  reveal_.SetTweenType(gfx::Tween::FAST_OUT_SLOW_IN);
  SetVisible(false);
  RebindProfile();
}

ToolbarDownloadsButton::~ToolbarDownloadsButton() = default;

void ToolbarDownloadsButton::SetWanted(bool wanted) {
  wanted_ = wanted;
  Update();
}

void ToolbarDownloadsButton::SetInToolbar(bool in_toolbar) {
  if (in_toolbar_ == in_toolbar) {
    return;
  }
  in_toolbar_ = in_toolbar;
  // It moves with the whole toolbar, so nothing slides.
  reveal_.Reset(wanted_ || pinned_ ? 1 : 0);
  Update();
}

void ToolbarDownloadsButton::SetProgress(int count,
                                         int percentage,
                                         bool certain,
                                         bool unseen) {
  ring_.Set(count, percentage, certain, unseen);
  ShortcutTip::Get(*this)->SetLabel(ring_.Tooltip());
}

void ToolbarDownloadsButton::Started(content::WebContents* contents) {
  if (!contents || !GetWidget()) {
    return;
  }
  // The button may only now be taking its place. The chip heads for where it
  // ends up: the trailing edge stays put while the button widens.
  GetWidget()->LayoutRootViewIfNecessary();
  gfx::Rect spot = GetBoundsInScreen();
  if (!base::i18n::IsRTL()) {
    spot.set_x(spot.right() - size_);
  }
  spot.set_width(size_);
  ShowAuxDownloadFly(contents, *this,
                     base::BindOnce(&ToolbarDownloadsButton::Landed,
                                    weak_factory_.GetWeakPtr()),
                     spot.CenterPoint());
}

void ToolbarDownloadsButton::Finished() {
  SetIcon(kFooterDoneIcon);
  done_.Start(FROM_HERE, kDownloadDoneShown,
              base::BindOnce(&ToolbarDownloadsButton::SetIcon,
                             base::Unretained(this),
                             std::cref(kFooterDownloadIcon)));
}

void ToolbarDownloadsButton::RebindProfile() {
  menu_.reset();
  wanted_ = false;
  pins_.Reset();
  if (auto* model = PinnedToolbarActionsModel::Get(view_->GetProfile())) {
    pins_.Observe(model);
  }
  OnActionsChanged();
}

gfx::Size ToolbarDownloadsButton::CalculatePreferredSize(
    const views::SizeBounds& available_size) const {
  return gfx::Size(reveal_.CurrentValueBetween(0, size_), size_);
}

void ToolbarDownloadsButton::PaintButtonContents(gfx::Canvas* canvas) {
  ProfileSearchButton::PaintButtonContents(canvas);
  if (ring_.shown()) {
    ring_.Paint(canvas, gfx::RectF(GetLocalBounds()).CenterPoint(),
                GetColorProvider()->GetColor(kColorToolbarButtonIcon),
                GetColorProvider()->GetColor(ui::kColorAccent));
  }
}

void ToolbarDownloadsButton::Pressed() {
  if (auto* downloads = DownloadToolbarUIController::From(view_->browser())) {
    downloads->InvokeUI();
  }
}

void ToolbarDownloadsButton::Landed() {
  BounceDownloadsButton(*this);
}

void ToolbarDownloadsButton::Update() {
  const bool show = wanted_ || pinned_;
  if (!in_toolbar_) {
    SetVisible(false);
    return;
  }
  if (!GetWidget() || gfx::Animation::PrefersReducedMotion()) {
    reveal_.Reset(show ? 1 : 0);
  } else if (show) {
    reveal_.Show();
  } else {
    reveal_.Hide();
  }
  layer()->SetOpacity(reveal_.GetCurrentValue());
  // Leaving, it stays until it has slid shut.
  SetVisible(show || reveal_.is_animating());
  PreferredSizeChanged();
}

void ToolbarDownloadsButton::AnimationProgressed(
    const gfx::Animation* animation) {
  if (animation != &reveal_) {
    ProfileSearchButton::AnimationProgressed(animation);
    return;
  }
  layer()->SetOpacity(reveal_.GetCurrentValue());
  PreferredSizeChanged();
}

void ToolbarDownloadsButton::AnimationEnded(const gfx::Animation* animation) {
  if (animation != &reveal_) {
    ProfileSearchButton::AnimationEnded(animation);
    return;
  }
  AnimationProgressed(animation);
  SetVisible(in_toolbar_ && (wanted_ || pinned_));
}

void ToolbarDownloadsButton::ShowContextMenuForViewImpl(
    views::View* source,
    const gfx::Point& point,
    ui::mojom::MenuSourceType source_type) {
  menu_.reset();
  menu_model_ = std::make_unique<PinnedActionToolbarButtonMenuModel>(
      view_->browser(), kActionShowDownloads);
  menu_ = std::make_unique<views::MenuRunner>(
      menu_model_.get(),
      views::MenuRunner::HAS_MNEMONICS | views::MenuRunner::CONTEXT_MENU);
  menu_->RunMenuAt(GetWidget(), nullptr, gfx::Rect(point, gfx::Size()),
                   views::MenuAnchorPosition::kTopLeft, source_type);
}

void ToolbarDownloadsButton::OnActionsChanged() {
  pinned_ = pins_.IsObserving() &&
            pins_.GetSource()->Contains(kActionShowDownloads);
  Update();
}

BEGIN_METADATA(ToolbarDownloadsButton)
END_METADATA

}  // namespace aux
