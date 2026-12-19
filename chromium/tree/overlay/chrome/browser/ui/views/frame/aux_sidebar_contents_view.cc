// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_sidebar_contents_view.h"

#include <algorithm>
#include <cmath>
#include <memory>
#include <optional>
#include <utility>

#include "base/check.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/views/frame/aux_capsule.h"
#include "chrome/browser/ui/views/frame/aux_folder_box.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_drag_math.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "chrome/grit/generated_resources.h"
#include "components/vector_icons/vector_icons.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/color/color_provider_key.h"
#include "third_party/skia/include/core/SkClipOp.h"
#include "third_party/skia/include/core/SkRRect.h"
#include "ui/events/event.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/insets_f.h"
#include "ui/gfx/geometry/outsets.h"
#include "ui/gfx/geometry/point.h"
#include "ui/gfx/geometry/point_f.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/rrect_f.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/scoped_canvas.h"
#include "ui/views/animation/ink_drop.h"
#include "ui/views/animation/ink_drop_host.h"
#include "ui/views/controls/button/image_button.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/scroll_view.h"
#include "ui/views/layout/flex_layout.h"
#include "ui/views/layout/flex_layout_types.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/view_hierarchy_changed_details.h"
#include "ui/views/view_targeter.h"
#include "ui/views/view_targeter_delegate.h"
#include "ui/views/view_utils.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

// Dragging within this band of the list's visible edge scrolls it.
constexpr int kAutoscrollBandHeight = 28;
constexpr int kAutoscrollMaxStep = 12;
constexpr int kCloseButtonSize = 20;
constexpr int kCloseIconSize = 12;
constexpr SkAlpha kHoverFillAlpha = 0x14;
constexpr SkAlpha kPressedFillAlpha = 0x26;
constexpr SkAlpha kRaisedFillAlpha = 0x1F;
constexpr SkAlpha kLightRaisedFillAlpha = 0xCC;

bool IsDark(const views::View& view) {
  return view.GetWidget()->GetColorMode() ==
         ui::ColorProviderKey::ColorMode::kDark;
}

// A row's bounds and the half of the row gap on either side of them. Rows a
// gap apart then meet, each taking its half, and none overlaps the next.
class SidebarRowGapTargeter final : public views::ViewTargeterDelegate {
 public:
  bool DoesIntersectRect(const views::View* target,
                         const gfx::Rect& rect) const override {
    gfx::Rect area = target->GetLocalBounds();
    // A row with no height (one on its way in or out) answers for nothing.
    if (area.IsEmpty()) {
      return false;
    }
    area.Outset(gfx::Outsets::TLBR(kSidebarGapAbove, 0, kSidebarGapBelow, 0));
    return area.Intersects(rect);
  }
};

// The × answers across its row's height and a little beside the glyph, for the
// press and the release alike, so a click near it or a small slip of the
// pointer still closes. Dragging off it cancels, as any button does.
class SidebarCloseButton final : public views::ImageButton,
                                 public views::ViewTargeterDelegate {
  METADATA_HEADER(SidebarCloseButton, views::ImageButton)

 public:
  explicit SidebarCloseButton(PressedCallback callback)
      : views::ImageButton(std::move(callback)) {
    SetEventTargeter(std::make_unique<views::ViewTargeter>(this));
  }
  ~SidebarCloseButton() override = default;

  bool DoesIntersectRect(const views::View* target,
                         const gfx::Rect& rect) const override {
    gfx::Rect area = target->GetLocalBounds();
    area.Outset(gfx::Outsets::VH(6, 4));
    return area.Intersects(rect);
  }
};

BEGIN_METADATA(SidebarCloseButton)
END_METADATA

}  // namespace

SidebarContentsView::SidebarContentsView(RightClick right_click)
    : right_click_(std::move(right_click)) {
  CHECK(right_click_);
  // Nested lists invalidate their layout up through this view without telling
  // it their size changed; watching its own invalidations keeps the cache true.
  AddObserver(this);
  auto* layout = SetLayoutManager(std::make_unique<views::FlexLayout>());
  layout->SetOrientation(views::LayoutOrientation::kVertical)
      .SetCollapseMargins(true)
      .SetCrossAxisAlignment(views::LayoutAlignment::kStretch)
      .SetDefault(views::kFlexBehaviorKey,
                  views::FlexSpecification(
                      views::LayoutOrientation::kVertical,
                      views::MinimumFlexSizeRule::kPreferred,
                      views::MaximumFlexSizeRule::kPreferred,
                      /*adjust_height_for_width=*/false,
                      views::MinimumFlexSizeRule::kPreferred));
}

SidebarContentsView::~SidebarContentsView() {
  RemoveObserver(this);
}

bool SidebarContentsView::OnMousePressed(const ui::MouseEvent& event) {
  if (!event.IsOnlyRightMouseButton()) {
    return false;
  }
  // The callback may close the window; nothing here is touched after it.
  RightClick callback = right_click_;
  callback.Run(this, event);
  return true;
}

gfx::Size SidebarContentsView::CalculatePreferredSize(
    const views::SizeBounds& available_size) const {
  // An unbounded query is answered for the width the view already has.
  std::optional<int> width_key;
  if (available_size.width().is_bounded()) {
    width_key = available_size.width().value();
  } else if (width() > 0) {
    width_key = width();
  }
  if (auto it = preferred_sizes_.find(width_key); it != preferred_sizes_.end()) {
    return it->second;
  }
  const views::SizeBounds query(
      width_key ? views::SizeBound(*width_key) : views::SizeBound(),
      views::SizeBound());
  const gfx::Size size = views::View::CalculatePreferredSize(query);
  preferred_sizes_.emplace(width_key, size);
  return size;
}

void SidebarContentsView::ChildPreferredSizeChanged(views::View* /*child*/) {
  ClearSizeCache();
}

void SidebarContentsView::ChildVisibilityChanged(views::View* /*child*/) {
  ClearSizeCache();
}

void SidebarContentsView::ViewHierarchyChanged(
    const views::ViewHierarchyChangedDetails& details) {
  if (details.parent == this) {
    ClearSizeCache();
  }
}

void SidebarContentsView::OnViewLayoutInvalidated(
    views::View* /*observed_view*/) {
  // The invalidation is already on its way up; only the cache goes.
  preferred_sizes_.clear();
}

void SidebarContentsView::ClearSizeCache() {
  preferred_sizes_.clear();
  PreferredSizeChanged();
}

void ConfigureSidebarContentsScrollView(views::ScrollView& scroll) {
  scroll.SetUseContentsPreferredSize(true);
  scroll.ClipHeightTo(0, 0);
  scroll.SetBackgroundColor(std::nullopt);
  // A vertical list, even while the sidebar is narrower than its rows.
  scroll.SetHorizontalScrollBarMode(
      views::ScrollView::ScrollBarMode::kDisabled);
  scroll.SetOverflowGradientMask(
      views::ScrollView::GradientDirection::kVertical);
  scroll.SetProperty(
      views::kFlexBehaviorKey,
      views::FlexSpecification(views::LayoutOrientation::kVertical,
                               views::MinimumFlexSizeRule::kScaleToMinimum,
                               views::MaximumFlexSizeRule::kUnbounded,
                               /*adjust_height_for_width=*/false,
                               views::MinimumFlexSizeRule::kPreferred)
          .WithWeight(1));
}

bool InAutoscrollBand(const views::ScrollView& scroll,
                      const gfx::Point& screen_point) {
  const gfx::Rect bounds = scroll.GetBoundsInScreen();
  return screen_point.y() < bounds.y() + kAutoscrollBandHeight ||
         screen_point.y() > bounds.bottom() - kAutoscrollBandHeight;
}

void AutoscrollStep(views::ScrollView& scroll, const gfx::Point& screen_point) {
  const gfx::Rect bounds = scroll.GetBoundsInScreen();
  const int top_edge = bounds.y() + kAutoscrollBandHeight;
  const int bottom_edge = bounds.bottom() - kAutoscrollBandHeight;
  const int y = screen_point.y();
  const int distance = y < top_edge      ? y - top_edge
                       : y > bottom_edge ? y - bottom_edge
                                         : 0;
  if (distance) {
    scroll.ScrollToPosition(
        scroll.vertical_scroll_bar(),
        scroll.GetVisibleRect().y() +
            std::clamp(distance / 2, -kAutoscrollMaxStep, kAutoscrollMaxStep));
  }
}

SkColor SidebarRowInk(const views::View& row) {
  const SkColor plain = IsDark(row) ? SkColorSetRGB(0xFA, 0xFA, 0xFA)
                                    : SkColorSetRGB(0x0A, 0x0A, 0x0A);
  const SkColor foreground = SidebarInk(row, plain);
  // A theme's contrast override is drawn as is; fills stay translucent.
  if (foreground != plain) {
    return SkColorSetA(foreground, SK_AlphaOPAQUE);
  }
  // Fills are the surface's own ink, so a selected row carries the theme.
  return aux_theme::TintedInk(
      row.GetColorProvider()->GetColor(ui::kColorFrameActive));
}

void PaintSidebarRowFill(gfx::Canvas* canvas,
                         const views::View& row,
                         gfx::RectF bounds,
                         bool raised,
                         bool pressed,
                         bool in_folder,
                         std::optional<gfx::Vector2dF> shown_offset) {
  if (in_folder) {
    // Folder children keep the same height and corners as top-level rows.
    bounds.Inset(gfx::InsetsF::VH(0.0f, static_cast<float>(kFolderTabInset)));
    if (bounds.IsEmpty()) {
      return;
    }
  }
  const bool dark = IsDark(row);
  const SkColor surface =
      row.GetColorProvider()->GetColor(ui::kColorFrameActive);
  const float row_radius = static_cast<float>(frame_metrics::RowRadius());
  const float radius = std::min(row_radius, bounds.height() / 2.0f);
  if (raised && aux_theme::GlassMaterial()) {
    PaintAuxCapsule(canvas, bounds, row_radius, surface, pressed);
    return;
  }
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  if (raised && !pressed && !dark) {
    // Translucent so the fill carries the theme's hue: the light active row
    // is a white wash, not an opaque pill.
    flags.setColor(SkColorSetA(
        color_utils::AlphaBlend(SK_ColorWHITE, surface,
                                static_cast<SkAlpha>(0xE6)),
        kLightRaisedFillAlpha));
    canvas->DrawRoundRect(bounds, radius, flags);
  } else {
    // The group under a row is the same ink: on it the row adds only the
    // rest, as much as the group shows this frame, and past its edge the rest
    // of the fill makes up the whole.
    const SkColor ink = SidebarRowInk(row);
    const SkAlpha total = pressed  ? kPressedFillAlpha
                          : raised ? kRaisedFillAlpha
                                   : kHoverFillAlpha;
    // Inside an open folder the group's tint is the row's background, so the
    // row keeps its full fill; only a moving group is made up for.
    const AuxFolderBox* box =
        in_folder ? nullptr : views::AsViewClass<AuxFolderBox>(row.parent());
    const auto group =
        box ? box->SurfaceUnder(row, shown_offset.value_or(
                                         row.GetTransform().To2dTranslation()))
            : std::nullopt;
    if (group) {
      const drag_math::GroupFill fill =
          drag_math::FillOverGroup(total, group->alpha);
      flags.setColor(SkColorSetA(ink, fill.on));
      canvas->DrawRoundRect(bounds, radius, flags);
      if (!group->rect.Contains(bounds)) {
        gfx::ScopedCanvas off_group(canvas);
        canvas->sk_canvas()->clipRRect(
            SkRRect(gfx::RRectF(group->rect, group->radius)),
            SkClipOp::kDifference, true);
        flags.setColor(SkColorSetA(ink, fill.off));
        canvas->DrawRoundRect(bounds, radius, flags);
      }
    } else {
      flags.setColor(SkColorSetA(ink, total));
      canvas->DrawRoundRect(bounds, radius, flags);
    }
  }
  // The chosen row is a lens: its rim lit from above.
  if (raised && !pressed) {
    PaintAuxLensEdge(canvas, bounds, row_radius, surface);
  }
}

std::unique_ptr<views::ImageButton> MakeSidebarCloseButton(
    views::Button::PressedCallback callback) {
  auto button = std::make_unique<SidebarCloseButton>(std::move(callback));
  button->SetImageHorizontalAlignment(views::ImageButton::ALIGN_CENTER);
  button->SetImageVerticalAlignment(views::ImageButton::ALIGN_MIDDLE);
  button->SetPreferredSize(gfx::Size(kCloseButtonSize, kCloseButtonSize));
  button->SetFocusBehavior(views::View::FocusBehavior::NEVER);
  button->SetTooltipText(l10n_util::GetStringUTF16(IDS_TOOLTIP_CLOSE_TAB));
  views::InstallCircleHighlightPathGenerator(button.get());
  views::InkDrop::Get(button.get())
      ->SetMode(views::InkDropHost::InkDropMode::ON);
  return button;
}

void ThemeSidebarCloseButton(views::ImageButton& button,
                             const views::View& row) {
  const bool dark = IsDark(row);
  button.SetImageModel(
      views::Button::STATE_NORMAL,
      ui::ImageModel::FromVectorIcon(
          vector_icons::kCloseIcon,
          SidebarInk(row, dark ? SkColorSetARGB(0xB3, 0xFA, 0xFA, 0xFA)
                               : SkColorSetARGB(0xA6, 0x0A, 0x0A, 0x0A)),
          kCloseIconSize));
  views::InkDrop::Get(&button)->SetBaseColor(
      SidebarInk(row, dark ? SkColorSetRGB(0xFA, 0xFA, 0xFA)
                           : SkColorSetRGB(0x0A, 0x0A, 0x0A)));
}

void ClaimSidebarRowGap(views::View& view) {
  view.SetEventTargeter(std::make_unique<views::ViewTargeter>(
      std::make_unique<SidebarRowGapTargeter>()));
}

BEGIN_METADATA(SidebarContentsView)
END_METADATA

}  // namespace aux
