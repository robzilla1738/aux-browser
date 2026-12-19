// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/location_bar/aux_agent_button.h"
#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "ui/views/widget/widget.h"

#include <algorithm>

#include "base/functional/bind.h"
#include "base/i18n/rtl.h"
#include "base/location.h"
#include "base/task/single_thread_task_runner.h"
#include "cc/paint/paint_flags.h"
#include "chrome/app/chrome_command_ids.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_agent_identity.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "chrome/browser/ui/views/frame/aux_task_review_bubble.h"
#include "third_party/skia/include/core/SkPath.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/color/color_provider_key.h"
#include "ui/gfx/canvas.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/animation/ink_drop.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/widget/widget.h"
#include "chrome/grit/generated_resources.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/views/controls/menu/menu_runner.h"

namespace aux {
namespace {
// The sidebar address field's visible corner (its card radius, as on every
// sidebar surface), so the two read as one row.
constexpr float kRadius = 10;
// A picture's diameter; the mark's box, whose glyph fills about 80% of it.
constexpr int kFaceSize = 20;
constexpr int kMarkSize = 20;
constexpr float kDotRadius = 3.f;
// The face stays quiet while the agent's service comes up.
constexpr uint8_t kStartingAlpha = 0x80;

}  // namespace

AuxAgentButton::AuxAgentButton(BrowserWindowInterface& browser)
    : views::Button(base::BindRepeating(&AuxAgentButton::Activate, base::Unretained(this))),
      browser_(browser.GetWeakPtr()) {
  views::InkDrop::Get(this)->SetMode(views::InkDropHost::InkDropMode::OFF);
  SetAnimateOnStateChange(false);
  views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(), kRadius);
  set_context_menu_controller(this);
  IdentityChanged();
}

void AuxAgentButton::Activate() {
  auto* identity = AuxAgentIdentity::FromView(this);
  if (identity && identity->failed()) {
    identity->TryAgain();
    if (!opens_chat_directly_) return;
  }
  if (!opens_chat_directly_ && (status() == ChatStatus::kAwaitingApproval || status() == ChatStatus::kAwaitingAnswer))
    ShowApproval();
  else
    OpenAgent(browser_.get());
}

void AuxAgentButton::ShowContextMenuForViewImpl(views::View* source, const gfx::Point& point,
                                                ui::mojom::MenuSourceType source_type) {
  const auto* identity = AuxAgentIdentity::FromView(this);
  const bool failed = identity && identity->failed();
  if (!failed && status() != ChatStatus::kRunning) return;
  ShortcutTip::DismissInSubtree(this);
  menu_model_ = std::make_unique<ui::SimpleMenuModel>(this);
  menu_model_->AddItem(0, l10n_util::GetStringUTF16(failed ? IDS_AUX_AGENT_TRY_AGAIN
                                                           : IDS_AUX_AGENT_STOP));
  menu_runner_ = std::make_unique<views::MenuRunner>(menu_model_.get(), views::MenuRunner::CONTEXT_MENU);
  menu_runner_->RunMenuAt(GetWidget(), nullptr, gfx::Rect(point, gfx::Size()),
                          views::MenuAnchorPosition::kTopLeft, source_type);
}

gfx::Size AuxAgentButton::CalculatePreferredSize(const views::SizeBounds&) const {
  // The size of the buttons it sits beside.
  return gfx::Size(28, 28);
}

void AuxAgentButton::ShowApproval() {
  if (feed_ || !browser_) return;
  auto scope = ChatSpace(*browser_);
  auto* window = AuxOrganizationWindowController::FromBrowser(browser_.get());
  if (scope.empty() || !window) return;
  approval_space_ = window->ObserveWindowState(base::BindRepeating(
      [](base::WeakPtr<AuxAgentButton> button, const std::string& space) {
        if (!button || !button->browser_) return;
        auto* owner = AuxOrganizationWindowController::FromBrowser(button->browser_.get());
        if (owner && owner->ActiveSpaceId() == space) return;
        if (button->approval_widget_) button->approval_widget_->Close();
        else button->ApprovalClosed();
      }, weak_.GetWeakPtr(), window->ActiveSpaceId()));
  popup_tip_suppression_.emplace(*this);
  feed_ = std::make_unique<AuxNativeTaskFeed>(browser_->GetProfile(),
      base::BindRepeating(&AuxAgentButton::FeedUpdated, base::Unretained(this)),
      std::move(scope));
  feed_->Start();
}

void AuxAgentButton::FeedUpdated(const AuxNativeTaskFeed::Snapshot& snapshot) {
  if (snapshot.state == AuxNativeTaskFeed::State::kConnecting) return;
  feed_->Stop();
  const auto task = std::ranges::find_if(snapshot.tasks, [](const AuxNativeTask& task) {
    return task.pending_action.has_value();
  });
  // Nothing the popover can show: the conversation can.
  if (task == snapshot.tasks.end()) {
    OpenAgent(browser_.get());
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE,
        base::BindOnce(&AuxAgentButton::ApprovalClosed, weak_.GetWeakPtr()));
    return;
  }
  auto* bubble = AuxTaskReviewBubble::Show(this, *task,
      base::BindRepeating(&AuxNativeTaskFeed::PerformAction, feed_->GetWeakPtr()),
      base::BindOnce([](base::WeakPtr<BrowserWindowInterface> browser) {
        OpenAgent(browser.get());
      }, browser_),
      base::BindOnce(&AuxAgentButton::ApprovalClosed, weak_.GetWeakPtr()));
  if (bubble) approval_widget_ = bubble->GetWeakPtr();
}

void AuxAgentButton::ApprovalClosed() {
  approval_space_ = {};
  approval_widget_.reset();
  popup_tip_suppression_.reset();
  feed_.reset();
}

void AuxAgentButton::ExecuteCommand(int, int) {
  auto* identity = AuxAgentIdentity::FromView(this);
  if (!identity) return;
  if (identity->failed()) {
    identity->TryAgain();
  } else {
    identity->Stop();
  }
}

AuxAgentButton::~AuxAgentButton() = default;

void AuxAgentButton::AddedToWidget() {
  views::Button::AddedToWidget();
  if (auto* identity = AuxAgentIdentity::FromView(this)) {
    subscription_ = identity->RegisterChanged(
        base::BindRepeating(&AuxAgentButton::IdentityChanged, base::Unretained(this)));
    announced_ = identity->identity().status;
  }
  IdentityChanged();
}

void AuxAgentButton::RemovedFromWidget() {
  subscription_ = {};
  views::Button::RemovedFromWidget();
}

void AuxAgentButton::OnThemeChanged() {
  views::Button::OnThemeChanged();
  SchedulePaint();
}

void AuxAgentButton::StateChanged(ButtonState old_state) {
  views::Button::StateChanged(old_state);
  SchedulePaint();
  if (hover_changed_) hover_changed_.Run();
}

void AuxAgentButton::IdentityChanged() {
  const auto* identity = AuxAgentIdentity::FromView(this);
  if (identity) {
    // Only the window in front speaks; the others follow the same agent.
    if (IsDrawn() && GetWidget()->IsActive()) {
      const auto text = AgentStatusAnnouncement(announced_, identity->identity());
      if (!text.empty()) GetViewAccessibility().AnnounceText(text);
    }
    announced_ = identity->identity().status;
  }
  const auto ask = AskAgentText(identity);
  // The status is part of the name, so it is heard on focus, not only when it changes.
  const auto state = identity && identity->reachable() && !identity->starting() && !identity->failed()
      ? AgentStatusAnnouncement(ChatStatus::kIdle, identity->identity()) : std::u16string();
  GetViewAccessibility().SetName(state.empty() ? ask : ask + u", " + state);
  // With the keys Settings › Shortcuts gives the side chat now, as its
  // neighbours' tips have; after the name, which the tip's words are compared to.
  aux::ShortcutTip::Install(*this, ask, IDC_AUX_ASK);
  SchedulePaint();
  if (hover_changed_) hover_changed_.Run();
}

ChatStatus AuxAgentButton::status() const {
  // A service that doesn't answer shows nothing in progress.
  const auto* identity = AuxAgentIdentity::FromView(this);
  return identity && identity->reachable() && !identity->starting() && !identity->failed()
             ? identity->identity().status
             : ChatStatus::kIdle;
}

bool AuxAgentButton::working() const {
  return status() == ChatStatus::kRunning;
}

bool AuxAgentButton::Dark() const {
  return GetWidget() && GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
}

void AuxAgentButton::PaintBezel(gfx::Canvas* canvas, const gfx::RectF& bounds) const {
  const bool hovered = GetState() == STATE_HOVERED;
  const bool pressed = GetState() == STATE_PRESSED;
  cc::PaintFlags fill;
  fill.setAntiAlias(true);
  // Like the navigation buttons: bare until the pointer is on it.
  if (!hovered && !pressed) return;
  fill.setColor(aux::SidebarInk(*this, hovered ? (Dark() ? 0x14fafafau : 0x140a0a0au)
                                               : (Dark() ? 0x26fafafau : 0x1a0a0a0au)));
  canvas->DrawRoundRect(bounds, kRadius, fill);
}

void AuxAgentButton::PaintFace(gfx::Canvas* canvas, const gfx::Point& center) const {
  const auto* identity = AuxAgentIdentity::FromView(this);
  if (identity && !identity->avatar().isNull()) {
    const auto& image = identity->avatar();
    const gfx::Rect picture(center.x() - kFaceSize / 2, center.y() - kFaceSize / 2,
                            kFaceSize, kFaceSize);
    canvas->Save();
    canvas->ClipPath(SkPath::Circle(picture.CenterPoint().x(), picture.CenterPoint().y(),
                                    kFaceSize / 2.f),
                     true);
    canvas->DrawImageInt(image, 0, 0, image.width(), image.height(), picture.x(), picture.y(),
                         picture.width(), picture.height(), true);
    canvas->Restore();
    return;
  }
  // The mark matches the field's text: primary, never the dimmed omnibox gray.
  PaintAgentMark(canvas, gfx::Point(center.x() - kMarkSize / 2, center.y() - kMarkSize / 2),
                 kMarkSize, GetColorProvider()->GetColor(ui::kColorLabelForeground));
}

void AuxAgentButton::PaintButtonContents(gfx::Canvas* canvas) {
  const auto* colors = GetColorProvider();
  if (!colors) return;
  const gfx::RectF bounds(GetLocalBounds());
  const gfx::Point center = GetLocalBounds().CenterPoint();
  // An unread or waiting dot sits at the face's upper right, like a badge,
  // placed from the face's center so it holds there at any button size.
  const gfx::PointF badge(
      center.x() + (base::i18n::IsRTL() ? -7.5f : 7.5f), center.y() - 7.5f);
  PaintBezel(canvas, bounds);
  const auto* identity = AuxAgentIdentity::FromView(this);
  const bool starting = identity && identity->starting();
  if (starting) canvas->SaveLayerAlpha(kStartingAlpha);
  PaintFace(canvas, center);
  if (starting) canvas->Restore();
  if (identity && identity->failed()) {
    cc::PaintFlags dot;
    dot.setAntiAlias(true);
    dot.setColor(colors->GetColor(ui::kColorAlertHighSeverity));
    canvas->DrawCircle(badge, kDotRadius, dot);
    return;
  }
  switch (status()) {
    case ChatStatus::kAwaitingApproval:
    case ChatStatus::kAwaitingAnswer:
    case ChatStatus::kFinishedUnread: {
      cc::PaintFlags dot;
      dot.setAntiAlias(true);
      dot.setColor(colors->GetColor(status() == ChatStatus::kFinishedUnread
                                        ? ui::kColorAccent
                                        : ui::kColorAlertMediumSeverityIcon));
      canvas->DrawCircle(badge, kDotRadius, dot);
      return;
    }
    default:
      return;
  }
}

BEGIN_METADATA(AuxAgentButton)
END_METADATA
}  // namespace aux
