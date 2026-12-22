// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_library_panel.h"

#include <algorithm>
#include <cstdlib>
#include <utility>

#include "base/functional/bind.h"
#include "base/i18n/number_formatting.h"
#include "base/i18n/rtl.h"
#include "base/numerics/safe_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/tabs/vertical_tab_strip_state.h"
#include "chrome/browser/ui/tabs/vertical_tab_strip_state_controller.h"
#include "chrome/browser/ui/views/frame/aux_bookmark_tab_associations.h"
#include "chrome/browser/ui/views/frame/aux_chats_controller.h"
#include "chrome/browser/ui/views/frame/aux_chats_section.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_haptics.h"
#include "chrome/browser/ui/views/frame/aux_library_pager.h"
#include "chrome/browser/ui/views/frame/aux_library_swipe.h"
#include "chrome/browser/ui/views/frame/aux_library_view.h"
#include "chrome/browser/ui/views/frame/aux_resize_edge.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_toast.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/themed_background.h"
#include "chrome/grit/generated_resources.h"
#include "content/public/browser/web_contents.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/compositor/layer.h"
#include "ui/events/event.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/scoped_canvas.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/focus_ring.h"
#include "ui/views/controls/resize_area.h"
#include "ui/views/controls/scrollbar/scroll_bar.h"
#include "ui/views/controls/textfield/textfield.h"
#include "ui/views/view_utils.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

// The sidebar's own edge: how wide it is to the pointer, how near the default
// width a drag clicks into it, and how far an arrow key moves it.
constexpr int kResizeAreaWidth = 5;
constexpr int kSnapDistance = 15;
constexpr int kKeyboardResizeWidth = 50;
constexpr auto kSlideDuration = base::Milliseconds(240);

// Tells the resize edge when the pointer comes and goes.
class LibraryResizeArea final : public views::ResizeArea {
  METADATA_HEADER(LibraryResizeArea, views::ResizeArea)

 public:
  LibraryResizeArea(views::ResizeAreaDelegate* delegate,
                    base::RepeatingClosure hover_changed)
      : views::ResizeArea(delegate), hover_changed_(std::move(hover_changed)) {}

 private:
  // views::ResizeArea:
  void OnMouseEntered(const ui::MouseEvent&) override { hover_changed_.Run(); }
  void OnMouseMoved(const ui::MouseEvent&) override { hover_changed_.Run(); }
  void OnMouseExited(const ui::MouseEvent&) override { hover_changed_.Run(); }

  base::RepeatingClosure hover_changed_;
};

BEGIN_METADATA(LibraryResizeArea)
END_METADATA

}  // namespace

AuxLibraryPanel::AuxLibraryPanel(BrowserView& browser_view)
    : views::AnimationDelegateViews(this),
      browser_view_(browser_view),
      state_(tabs::VerticalTabStripStateController::From(
          browser_view.browser())) {
  SetVisible(false);
  SetPaintToLayer();
  layer()->SetFillsBoundsOpaquely(false);
  layer()->SetMasksToBounds(true);
  GetViewAccessibility().SetRole(ax::mojom::Role::kPane);
  GetViewAccessibility().SetName(l10n_util::GetStringUTF16(IDS_AUX_LIBRARY));

  content_ = AddChildView(std::make_unique<views::View>());
  content_->SetPaintToLayer();
  content_->layer()->SetFillsBoundsOpaquely(false);

  resize_area_ = AddChildView(std::make_unique<LibraryResizeArea>(
      this, base::BindRepeating(&AuxLibraryPanel::UpdateResizeEdge,
                                base::Unretained(this))));
  resize_area_->SetFocusBehavior(FocusBehavior::ACCESSIBLE_ONLY);
  views::FocusRing::Install(resize_area_);
  resize_area_->GetViewAccessibility().SetName(
      l10n_util::GetStringUTF16(IDS_VERTICAL_RESIZE_AREA));
  resize_area_->GetViewAccessibility().SetRole(ax::mojom::Role::kSlider);
  resize_edge_ = AddChildView(std::make_unique<ResizeEdge>());

  slide_.SetSlideDuration(gfx::Animation::RichAnimationDuration(kSlideDuration));
  slide_.SetTweenType(gfx::Tween::FAST_OUT_SLOW_IN);

  if (state_) {
    state_changed_ = state_->RegisterOnAuxLibraryChanged(base::BindRepeating(
        &AuxLibraryPanel::StateChanged, base::Unretained(this),
        /*animate=*/true));
    mode_changed_ = state_->RegisterOnModeChanged(base::BindRepeating(
        [](AuxLibraryPanel* panel, tabs::VerticalTabStripStateController*) {
          panel->StateChanged(/*animate=*/false);
        },
        base::Unretained(this)));
  }
}

AuxLibraryPanel::~AuxLibraryPanel() {
  DiscardLibrary();
}

bool AuxLibraryPanel::Supported() const {
  return state_ && !state_->ShouldDisplayVerticalTabs() &&
         browser_view_->GetIsNormalType() &&
         browser_view_->GetProfile()->IsRegularProfile();
}

bool AuxLibraryPanel::Available() const {
  return Supported() && browser_view_->ShouldDrawTabStrip();
}

void AuxLibraryPanel::SetOpen(bool open) {
  if (Supported()) {
    state_->SetAuxLibraryOpen(open);
  }
}

void AuxLibraryPanel::Toggle() {
  SetOpen(!open_);
}

void AuxLibraryPanel::ShowAndFocusSearch() {
  SetOpen(true);
  if (library_) {
    library_->FocusSearch();
  }
}

int AuxLibraryPanel::PreferredPanelWidth() const {
  return drag_width_.value_or(state_ ? state_->GetState().aux_library_width
                                     : 0);
}

void AuxLibraryPanel::SetPlacement(int width, int content_top, int surface_top) {
  if (full_width_ == width && content_top_ == content_top &&
      surface_top_ == surface_top) {
    return;
  }
  if (surface_top_ != surface_top) {
    SchedulePaint();
  }
  full_width_ = width;
  content_top_ = content_top;
  surface_top_ = surface_top;
  InvalidateLayout();
}

bool AuxLibraryPanel::IsPositionInWindowCaption(const gfx::Point& point) {
  // Walk up from what would take the press.
  for (views::View* target = GetEventHandlerForPoint(point);
       target && target != this; target = target->parent()) {
    if (target->GetFocusBehavior() != FocusBehavior::NEVER ||
        views::IsViewClass<views::Button>(target) ||
        views::IsViewClass<views::Textfield>(target) ||
        views::IsViewClass<views::ScrollBar>(target) ||
        target->context_menu_controller()) {
      return false;
    }
  }
  return true;
}

void AuxLibraryPanel::Retire() {
  retired_ = true;
  DiscardLibrary();
}

void AuxLibraryPanel::Resume() {
  retired_ = false;
  StateChanged(/*animate=*/false);
}

void AuxLibraryPanel::AddedToWidget() {
  AccessiblePaneView::AddedToWidget();
  // A window that opens with its Library out loads it once the browser is
  // whole: the feed needs its Space, and first paint doesn't wait for it.
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&AuxLibraryPanel::StateChanged,
                                weak_.GetWeakPtr(), /*animate=*/false));
}

void AuxLibraryPanel::StateChanged(bool animate) {
  if (!GetWidget() || retired_) {
    return;
  }
  const bool open = Supported() && state_->GetState().aux_library_open;
  if (open) {
    EnsureLibrary();
    SetVisible(true);
  }
  if (std::exchange(open_, open) != open) {
    if (!open && Contains(GetFocusManager()->GetFocusedView())) {
      // Focus goes back to the page, not to whatever comes next in the window.
      if (auto* contents = browser_view_->browser()
                               ->GetTabStripModel()
                               ->GetActiveWebContents()) {
        contents->Focus();
      }
    }
    if (animate && gfx::Animation::ShouldRenderRichAnimation() &&
        GetWidget()->IsVisible()) {
      if (open) {
        slide_.Show();
      } else {
        slide_.Hide();
      }
    } else {
      slide_.Reset(open ? 1 : 0);
    }
  }
  if (!Supported()) {
    // The sidebar has the Library now, with a feed of its own.
    DiscardLibrary();
  }
  browser_view_->InvalidateLayout();
}

void AuxLibraryPanel::EnsureLibrary() {
  if (library_) {
    return;
  }
  BrowserWindowInterface& browser = *browser_view_->browser();
  associations_ = std::make_unique<BookmarkTabAssociations>(browser);
  chats_ = std::make_unique<AuxChatsController>(
      browser, *associations_, GetNewChatShortcutHelp(), base::DoNothing());
  // The controller keeps its section mounted; the Library shows the chats.
  chats_section_ = content_->AddChildView(chats_->TakeSection());
  chats_section_->SetVisible(false);
  library_ = content_->AddChildView(CreateLibraryView(
      browser,
      base::BindRepeating(
          [](base::WeakPtr<AuxLibraryPanel> panel) {
            return panel ? panel->chats_.get() : nullptr;
          },
          weak_.GetWeakPtr()),
      base::BindRepeating(
          [](base::WeakPtr<AuxLibraryPanel> panel) {
            return panel ? panel->toast_.get() : nullptr;
          },
          weak_.GetWeakPtr()),
      base::BindRepeating(&AuxLibraryPanel::SetOpen, weak_.GetWeakPtr(),
                          false)));
  if (!library_->layer()) {
    library_->SetPaintToLayer();
    library_->layer()->SetFillsBoundsOpaquely(false);
  }
  toast_ = content_->AddChildView(std::make_unique<AuxSidebarToast>());
  library_->Reset();
  chats_->Start();
  InvalidateLayout();
}

void AuxLibraryPanel::DiscardLibrary() {
  if (!library_) {
    return;
  }
  chats_->Retire();
  content_->RemoveChildViewT(library_.ExtractAsDangling());
  content_->RemoveChildViewT(toast_.ExtractAsDangling());
  chats_.reset();
  content_->RemoveChildViewT(chats_section_.ExtractAsDangling());
  associations_.reset();
}

void AuxLibraryPanel::Layout(PassKey) {
  // The panel's bounds are what shows of it. Its content keeps its full width
  // and comes in from past the leading edge.
  const int height = std::max(0, this->height() - content_top_);
  content_->SetBounds(width() - full_width_, content_top_, full_width_, height);
  content_->layer()->SetOpacity(PanelContentsOpacity(1.0 - shown()));
  if (library_) {
    library_->SetBounds(0, 0, full_width_, height);
    toast_->SetFloor(height - frame_metrics::Gutter());
  }
  const bool resizable = open_ && !sliding();
  resize_area_->SetVisible(resizable);
  resize_area_->SetBounds(width() - kResizeAreaWidth, content_top_,
                          kResizeAreaWidth, height);
  resize_edge_->SetVisible(resizable);
  resize_edge_->SetBounds(width() - ResizeEdge::kWidth, content_top_,
                          ResizeEdge::kWidth, height);
}

void AuxLibraryPanel::OnPaint(gfx::Canvas* canvas) {
  // The frame paints a solid window's surface behind this view. In a
  // see-through one it paints only the top of the window, and what is below
  // paints the same surface over the material itself, as the ground around the
  // pages does.
  if (!aux_theme::GlassWindow(GetWidget())) {
    return;
  }
  gfx::ScopedCanvas scoped(canvas);
  canvas->ClipRect(
      gfx::Rect(0, surface_top_, width(), std::max(0, height() - surface_top_)));
  ThemedBackground::PaintAuxWindowSurface(canvas, this, &*browser_view_);
}

bool AuxLibraryPanel::OnKeyPressed(const ui::KeyEvent& event) {
  if (resize_area_->HasFocus()) {
    const int step = event.key_code() == ui::VKEY_LEFT    ? -kKeyboardResizeWidth
                     : event.key_code() == ui::VKEY_RIGHT ? kKeyboardResizeWidth
                                                          : 0;
    if (step) {
      OnResize(base::i18n::IsRTL() ? -step : step, /*done_resizing=*/true);
      const double share = static_cast<double>(PreferredPanelWidth()) /
                           std::max(1, browser_view_->width());
      resize_area_->GetViewAccessibility().AnnounceText(
          base::FormatPercent(base::ClampRound(share * 100)));
      return true;
    }
  }
  return AccessiblePaneView::OnKeyPressed(event);
}

void AuxLibraryPanel::OnResize(int resize_amount, bool done_resizing) {
  UpdateResizeEdge();
  if (!drag_width_) {
    drag_origin_ = width();
    drag_width_ = drag_origin_;
  }
  const int before = *drag_width_;
  int width = std::clamp(drag_origin_ + resize_amount, tabs::kAuxLibraryMinWidth,
                         tabs::kVerticalTabStripUncollapsedMaxWidth);
  if (std::abs(width - tabs::kVerticalTabStripDefaultUncollapsedWidth) <
      kSnapDistance) {
    width = tabs::kVerticalTabStripDefaultUncollapsedWidth;
  }
  // A tap of the trackpad as the edge reaches the default width or an end.
  if (width != before &&
      (width == tabs::kAuxLibraryMinWidth ||
       width == tabs::kVerticalTabStripDefaultUncollapsedWidth ||
       width == tabs::kVerticalTabStripUncollapsedMaxWidth)) {
    PerformHaptic(Haptic::kAlignment);
  }
  drag_width_ = width;
  if (done_resizing) {
    drag_width_.reset();
    state_->SetAuxLibraryWidth(width);
  }
  browser_view_->InvalidateLayout();
}

void AuxLibraryPanel::UpdateResizeEdge() {
  resize_edge_->UpdateInteraction(resize_area_->IsMouseHovered(),
                                  resize_area_->is_resizing());
}

void AuxLibraryPanel::AnimationProgressed(const gfx::Animation* animation) {
  InvalidateLayout();
  browser_view_->InvalidateLayout();
}

void AuxLibraryPanel::AnimationEnded(const gfx::Animation* animation) {
  AnimationProgressed(animation);
}

BEGIN_METADATA(AuxLibraryPanel)
END_METADATA

}  // namespace aux
