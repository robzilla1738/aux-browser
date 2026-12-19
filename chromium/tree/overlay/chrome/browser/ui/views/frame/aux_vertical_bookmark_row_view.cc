// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#include "chrome/browser/ui/views/frame/aux_vertical_bookmark_row_view.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_drag_math.h"
#include "chrome/browser/ui/views/frame/aux_favicon_contrast.h"
#include "chrome/browser/ui/views/frame/aux_folder_box.h"
#include "chrome/browser/ui/views/frame/aux_inline_name_field.h"

#include <algorithm>
#include <utility>

#include "base/functional/bind.h"
#include "base/notreached.h"
#include "base/strings/utf_string_conversions.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_contents_view.h"
#include "chrome/browser/ui/views/frame/aux_tab_expand_chevron_view.h"
#include "components/bookmarks/browser/bookmark_node.h"
#include "third_party/skia/include/core/SkPath.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/events/event.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider_key.h"
#include "ui/compositor/layer.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/aux_continuous_corners.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/rounded_corners_f.h"
#include "ui/gfx/geometry/skia_conversions.h"
#include "ui/gfx/geometry/transform.h"
#include "ui/gfx/text_constants.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/controls/button/image_button.h"
#include "ui/views/controls/focus_ring.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/style/typography.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {
#include "chrome/browser/ui/views/frame/aux_vertical_bookmark_row_icons.inc"

bool ExactButton(const ui::MouseEvent& event, int button) {
  return (event.flags() & ui::EF_MOUSE_BUTTON) == button;
}
SkColor RowInk(const views::View& view, int original_role) {
  const bool dark = view.GetWidget()->GetColorMode() ==
                    ui::ColorProviderKey::ColorMode::kDark;
  switch (original_role) {
    case 216:
      return dark ? 0x33fafafa : 0x260a0a0a;
    case 219:
      return dark ? 0x0afafafa : 0x8cffffff;
    case 221:
      return dark ? 0xd9fafafa : 0xd90a0a0a;
    case 222:
      return dark ? 0x8cfafafa : 0x8c0a0a0a;
    case 225:
      return dark ? 0xa6fafafa : 0xb80a0a0a;
    case 228:
      return dark ? 0xfffafafa : 0xff0a0a0a;
  }
  NOTREACHED();
}
SkColor RowColor(const views::View& view, int original_role) {
  return SidebarInk(view, RowInk(view, original_role));
}
void PaintRounded(gfx::Canvas* canvas,
                  const gfx::RectF& bounds,
                  SkColor color,
                  bool stroke = false) {
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  flags.setColor(color);
  if (stroke) {
    flags.setStyle(cc::PaintFlags::kStroke_Style);
    flags.setStrokeWidth(1.5f);
  }
  canvas->DrawRoundRect(bounds, 10, flags);
}
}  // namespace

VerticalBookmarkRowView::VerticalBookmarkRowView(
    VerticalBookmarkRowOwner& owner,
    const bookmarks::BookmarkNode& node,
    int depth,
    bool expanded)
    : HoverCardAnchorTarget(this),
      owner_(owner),
      node_(&node),
      depth_(depth),
      expanded_(expanded) {
  layout_ = SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kHorizontal));
  layout_->set_cross_axis_alignment(
      views::BoxLayout::CrossAxisAlignment::kCenter);
  layout_->SetCollapseMarginsSpacing(true);
  image_ = AddChildView(std::make_unique<views::ImageView>());
  image_->SetImageSize(gfx::Size(16, 16));
  image_->SetCanProcessEventsWithinSubtree(false);
  label_ = AddChildView(std::make_unique<views::Label>(
      u"", views::style::CONTEXT_LABEL, views::style::STYLE_PRIMARY));
  label_->SetCanProcessEventsWithinSubtree(false);
  label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  label_->SetElideBehavior(gfx::FADE_TAIL);
  label_->SetAutoColorReadabilityEnabled(false);
  label_->SetSubpixelRenderingEnabled(false);
  label_->SetSkipSubpixelRenderingOpacityCheck(true);
  label_->SetBackgroundColor(SK_ColorTRANSPARENT);
  label_->SetFontList(
      label_->font_list().DeriveWithSizeDelta(2).DeriveWithWeight(
          gfx::Font::Weight::NORMAL));
  layout_->SetFlexForView(label_, 1);
  chevron_ = AddChildView(std::make_unique<AuxTabExpandChevronView>(expanded));
  chevron_->SetMotion(AuxFolderBox::kFoldDuration, AuxFolderBox::kFoldCurve);
  close_ = AddChildView(MakeSidebarCloseButton(base::BindRepeating(
      &VerticalBookmarkRowView::ClosePressed, base::Unretained(this))));
  close_->SetVisible(false);
  close_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 4, 0, 0));
  // The owner keeps one row of the list as its Tab stop (BookmarkRowFocused).
  SetFocusBehavior(FocusBehavior::ALWAYS);
  set_context_menu_controller(this);
  SetNotifyEnterExitOnChild(true);
  // The pointer leaves one row straight onto the next: no gap between them
  // where neither is hovered and the folder box fades out and back.
  ClaimSidebarRowGap(*this);
  views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(), 10);
  views::FocusRing::Install(this);
  SetPaintToLayer();
  layer()->SetFillsBoundsOpaquely(false);
  UpdateTitle();
  UpdateLayout();
  UpdateAccessories();
  UpdateLayer();
}
VerticalBookmarkRowView::~VerticalBookmarkRowView() = default;
void VerticalBookmarkRowView::SetNode(const bookmarks::BookmarkNode& node) {
  node_ = &node;
  UpdateTitle();
  UpdateAccessories();
}
void VerticalBookmarkRowView::SetFavicon(ui::ImageModel image,
                                         bool has_favicon) {
  has_favicon_ = has_favicon;
  favicon_ = std::move(image);
  UpdateGlyphs();
}
ui::ImageModel VerticalBookmarkRowView::GetDragImageModel() const {
  return image_->GetImageModel();
}

void VerticalBookmarkRowView::SetDepth(int depth) {
  if (depth_ == depth)
    return;
  depth_ = depth;
  UpdateLayout();
}
void VerticalBookmarkRowView::SetExpanded(bool expanded) {
  if (expanded_ != expanded) {
    expanded_ = expanded;
    UpdateGlyphs();
  }
  chevron_->SetExpanded(expanded);
}
void VerticalBookmarkRowView::SetFolderIcon(const std::string& icon) {
  if (folder_icon_ == icon) return;
  folder_icon_ = icon;
  UpdateGlyphs();
}
void VerticalBookmarkRowView::BeginEditing(
    base::OnceCallback<void(std::optional<std::u16string>)> done) {
  if (editor_) return;
  auto field = std::make_unique<InlineNameField>(base::BindOnce(
      [](base::WeakPtr<VerticalBookmarkRowView> row,
         base::OnceCallback<void(std::optional<std::u16string>)> done,
         std::optional<std::u16string> name) {
        if (row) row->EndEditing();
        std::move(done).Run(std::move(name));
      }, weak_factory_.GetWeakPtr(), std::move(done)));
  field->SetText(node_->GetTitle());
  field->SetFontList(label_->font_list());
  field->SetTextColorId(ui::kColorLabelForeground);
  field->SetBackgroundEnabled(false);
  field->SetBorder(nullptr);
  field->GetViewAccessibility().SetName(node_->GetTitle());
  editor_ = AddChildViewAt(std::move(field), *GetIndexOf(label_));
  layout_->SetFlexForView(editor_, 1);
  label_->SetVisible(false);
  editor_->RequestFocus();
  editor_->SelectAll(false);
}
void VerticalBookmarkRowView::EndEditing() {
  if (!editor_) return;
  RemoveChildViewT(editor_.ExtractAsDangling());
  label_->SetVisible(true);
  InvalidateLayout();
}
void VerticalBookmarkRowView::SetCompact(bool compact) {
  if (compact_ == compact)
    return;
  compact_ = compact;
  UpdateLayout();
  UpdateAccessories();
}
void VerticalBookmarkRowView::SetActive(bool active) {
  if (active_ == active)
    return;
  active_ = active;
  UpdateColors();
  UpdateLayer();
  SchedulePaint();
}
void VerticalBookmarkRowView::SetHasAssociatedTab(bool associated) {
  if (associated_ == associated)
    return;
  associated_ = associated;
  UpdateAccessories();
}
void VerticalBookmarkRowView::SetHoverSuppressed(bool suppressed) {
  hover_suppressed_ = suppressed;
}
void VerticalBookmarkRowView::SetHovered(bool hovered) {
  if (hovered_ == hovered)
    return;
  hovered_ = hovered;
  owner_->BookmarkRowHoverChanged(*this, hovered);
  UpdateAccessories();
  UpdateColors();
  SchedulePaint();
}
void VerticalBookmarkRowView::SetDragSelected(bool selected) {
  if (drag_selected_ == selected)
    return;
  drag_selected_ = selected;
  UpdateLayer();
  SchedulePaint();
}
void VerticalBookmarkRowView::SetDragPresentation(bool dragged,
                                                  const gfx::Vector2d& offset,
                                                  bool primary) {
  dragged_ = dragged;
  drag_selected_ = dragged && primary;
  gfx::Transform transform;
  if (dragged)
    transform.Translate(offset.x(), offset.y());
  layer()->SetTransform(transform);
  layer()->SetOpacity(drag_hidden_ ? 0.f : dragged_ ? 0.94f : fold_opacity_);
  UpdateLayer();
  if (parent())
    parent()->SchedulePaint();
  SchedulePaint();
}
gfx::Rect VerticalBookmarkRowView::ShownBounds() const {
  gfx::Rect shown = bounds();
  if (fold_height_) shown.set_height(*fold_height_);
  return shown;
}
void VerticalBookmarkRowView::SetFoldEdge(int edge, bool outgoing) {
  const auto reveal = drag_math::RevealFolderRow(y(), height(), edge);
  const bool whole = reveal.height == height();
  if (whole) fold_height_.reset();
  else fold_height_ = reveal.height;
  fold_opacity_ = reveal.opacity;
  layer()->SetClipRect(whole ? gfx::Rect() : gfx::Rect(0, 0, width(), reveal.height));
  if (!dragged_ && !drag_hidden_) layer()->SetOpacity(fold_opacity_);
  SetCanProcessEventsWithinSubtree(whole && !outgoing);
}
void VerticalBookmarkRowView::SetDragHidden(bool hidden) {
  if (drag_hidden_ == hidden)
    return;
  drag_hidden_ = hidden;
  layer()->SetOpacity(hidden ? 0.f : dragged_ ? 0.94f : fold_opacity_);
  SchedulePaint();
}
void VerticalBookmarkRowView::SetDropIndicator(int indicator) {
  if (drop_indicator_ == indicator)
    return;
  drop_indicator_ = indicator;
  SchedulePaint();
}
void VerticalBookmarkRowView::UpdateTitle() {
  // A folder's name is its header, a weight up from the pages under it.
  label_->SetFontList(label_->font_list().DeriveWithWeight(
      node_->is_folder() ? gfx::Font::Weight::MEDIUM : gfx::Font::Weight::NORMAL));
  std::u16string title = node_->GetTitle();
  if (title.empty() && node_->is_url()) {
    title = base::UTF8ToUTF16(node_->url().has_host() ? node_->url().host()
                                                      : node_->url().spec());
  }
  label_->SetText(title);
  GetViewAccessibility().SetRole(node_->is_url() ? ax::mojom::Role::kLink
                                                 : ax::mojom::Role::kButton);
  GetViewAccessibility().SetName(title);
}
gfx::Size VerticalBookmarkRowView::CalculatePreferredSize(
    const views::SizeBounds& available_size) const {
  // One sidebar row height for Bookmarks, Chats, Files and Tabs.
  auto size = views::View::CalculatePreferredSize(available_size);
  size.set_height(aux::frame_metrics::RowHeight());
  return size;
}
void VerticalBookmarkRowView::UpdateLayout() {
  layout_->set_main_axis_alignment(
      compact_ ? views::BoxLayout::MainAxisAlignment::kCenter
               : views::BoxLayout::MainAxisAlignment::kStart);
  layout_->set_inside_border_insets(
      // Inside a folder, rows step in as far as its icon is wide.
      gfx::Insets::TLBR(6, compact_ ? 8 : 8 + depth_ * 16, 6,
                        8 + (!compact_ && depth_ > 0 ? kFolderTabInset : 0)));
  image_->SetProperty(views::kMarginsKey,
                      gfx::Insets::TLBR(0, 0, 0, compact_ ? 0 : 8));
  label_->SetVisible(!compact_);
}
void VerticalBookmarkRowView::UpdateAccessories() {
  const bool close_visible =
      !compact_ && hovered_ && associated_ && node_->is_url();
  chevron_->SetVisible(!compact_ && node_->is_folder());
  close_->SetVisible(close_visible);
  label_->SetProperty(
      views::kMarginsKey,
      gfx::Insets::TLBR(
          0, 0, 0, !compact_ && !close_visible && node_->is_url() ? 4 : 0));
}
void VerticalBookmarkRowView::UpdateColors() {
  if (!GetWidget())
    return;
  label_->SetEnabledColor(RowColor(*this, active_ ? 228 : 225));
  ThemeSidebarCloseButton(*close_, *this);
  UpdateGlyphs();
}
void VerticalBookmarkRowView::UpdateGlyphs() {
  if (!GetWidget())
    return;
  const SkColor color = RowColor(*this, active_ ? 221 : 222);
  if (node_->is_folder()) {
    // Match OrganizationTreeRow folder icons (role 221) in Light and Dark.
    image_->SetImage(AuxFolderImage(folder_icon_, expanded_, RowColor(*this, 221)));
    chevron_->SetForeground(
        active_ ? AuxTabExpandChevronView::Foreground::kPrimary
                : AuxTabExpandChevronView::Foreground::kSecondary);
  } else if (!has_favicon_) {
    image_->SetImage(ui::ImageModel::FromVectorIcon(kPageIcon, color, 16));
  } else {
    // A one-tone glyph such as GitHub's mark takes the row's ink.
    image_->SetImage(ReadableFavicon(favicon_, SkColorSetA(color, 0xff)));
  }
}
void VerticalBookmarkRowView::UpdateLayer() {
  if (!layer())
    return;
  SetClipPath(gfx::ContinuousRoundRectPath(gfx::RectF(GetLocalBounds()), 10));
  layer()->SetBackgroundBlur(0);
  layer()->SetBackdropFilterQuality(0);
  layer()->SetRoundedCornerRadius(
      gfx::RoundedCornersF(active_ || drag_selected_ ? 10 : 0));
}
void VerticalBookmarkRowView::Layout(PassKey) {
  LayoutSuperclass<views::View>(this);
  if (!close_->GetVisible())
    return;
  // Where a tab row's × sits.
  const auto size = close_->GetPreferredSize();
  close_->SetBounds(width() - size.width() - 6, (height() - size.height()) / 2,
                    size.width(), size.height());
}
void VerticalBookmarkRowView::OnBoundsChanged(const gfx::Rect& previous) {
  views::View::OnBoundsChanged(previous);
  UpdateLayer();
  if (parent())
    parent()->SchedulePaint();
}
void VerticalBookmarkRowView::OnThemeChanged() {
  views::View::OnThemeChanged();
  UpdateColors();
}
bool VerticalBookmarkRowView::OnMousePressed(const ui::MouseEvent& event) {
  if (editor_) return false;
  // The right press alone opens the menu, through the context menu
  // controller, once this returns.
  if (ExactButton(event, ui::EF_RIGHT_MOUSE_BUTTON))
    return true;
  if (!ExactButton(event, ui::EF_LEFT_MOUSE_BUTTON) &&
      !(ExactButton(event, ui::EF_MIDDLE_MOUSE_BUTTON) && node_->is_url()))
    return false;
  owner_->HideBookmarkHoverCard();
  pressed_ = true;
  if (ExactButton(event, ui::EF_LEFT_MOUSE_BUTTON)) {
    SetMouseHandler(this);
    if (GetWidget())
      GetWidget()->SetCapture(this);
    owner_->BookmarkRowPressed(*this, event);
  }
  return true;
}
bool VerticalBookmarkRowView::OnMouseDragged(const ui::MouseEvent& event) {
  return pressed_ && ExactButton(event, ui::EF_LEFT_MOUSE_BUTTON) &&
         owner_->BookmarkRowDragged(*this, event);
}
void VerticalBookmarkRowView::OnMouseReleased(const ui::MouseEvent& event) {
  if (!pressed_)
    return;
  auto weak = weak_factory_.GetWeakPtr();
  pressed_ = false;
  if (GetWidget() && GetWidget()->HasCapture())
    GetWidget()->ReleaseCapture();
  // Releasing capture can synchronously retire the owning view.
  if (!weak)
    return;
  if (owner_->BookmarkRowReleased(*this, event) || !weak)
    return;
  if (HitTestPoint(event.location()) &&
      (ExactButton(event, ui::EF_LEFT_MOUSE_BUTTON) ||
       (ExactButton(event, ui::EF_MIDDLE_MOUSE_BUTTON) && node_->is_url()))) {
    owner_->ActivateBookmark(*node_, event);
  }
}
void VerticalBookmarkRowView::OnMouseCaptureLost() {
  if (pressed_ && drag_selected_) {
    owner_->BookmarkRowCaptureLost(*this);
  } else {
    pressed_ = false;
  }
}
void VerticalBookmarkRowView::OnMouseEntered(const ui::MouseEvent&) {
  SetHovered(true);
  HoverCardAnchorTarget* target = nullptr;
  if (IsValidHoverCardTarget()) {
    if (auto data = owner_->BookmarkHoverCardData(*node_)) {
      SetHoverCardDataFrom(*data);
      target = this;
    }
  }
  owner_->ShowBookmarkHoverCard(target);
}
void VerticalBookmarkRowView::OnMouseExited(const ui::MouseEvent&) {
  SetHovered(false);
}
bool VerticalBookmarkRowView::OnKeyPressed(const ui::KeyEvent& event) {
  if (editor_) return false;
  if (owner_->BookmarkRowKey(*this, event)) return true;
  if (event.key_code() != ui::VKEY_SPACE && event.key_code() != ui::VKEY_RETURN)
    return false;
  owner_->ActivateBookmark(*node_, event);
  return true;
}
void VerticalBookmarkRowView::OnFocus() {
  views::View::OnFocus();
  owner_->BookmarkRowFocused(*this);
}
void VerticalBookmarkRowView::ShowContextMenuForViewImpl(views::View*, const gfx::Point& point,
                                                         ui::mojom::MenuSourceType source) {
  if (!editor_) owner_->BookmarkRowContext(*this, point, source);
}
void VerticalBookmarkRowView::ClosePressed(const ui::Event& event) {
  if (node_->is_url())
    owner_->CloseBookmarkTab(*node_, event);
}
bool VerticalBookmarkRowView::NeedsToShowThumbnail() const {
  return !owner_->BookmarkIsDragging(*node_);
}
bool VerticalBookmarkRowView::IsValidHoverCardTarget() const {
  return !hover_suppressed_ && node_->is_url() &&
         owner_->BookmarkHasLiveTab(*node_);
}
views::BubbleAnchor VerticalBookmarkRowView::GetAnchor() {
  return views::BubbleAnchor(this);
}
views::BubbleBorder::Arrow VerticalBookmarkRowView::GetAnchorPosition() const {
  return views::BubbleBorder::LEFT_TOP;
}
void VerticalBookmarkRowView::OnPaintBackground(gfx::Canvas* canvas) {
  canvas->DrawColor(SK_ColorTRANSPARENT, SkBlendMode::kSrc);
  const auto rect = gfx::RectF(GetLocalBounds());
  if (active_ || drag_selected_ || hovered_)
    PaintSidebarRowFill(canvas, *this, rect, active_ || drag_selected_, false,
                        !compact_ && depth_ > 0);
  if (drop_indicator_ == 1)
    PaintRounded(canvas, rect, RowColor(*this, 219));
}
void VerticalBookmarkRowView::OnPaint(gfx::Canvas* canvas) {
  views::View::OnPaint(canvas);
  if (drop_indicator_ == 1) {
    gfx::RectF rect(GetLocalBounds());
    rect.Inset(1);
    PaintRounded(canvas, rect, RowColor(*this, 216), true);
  }
}
BEGIN_METADATA(VerticalBookmarkRowView)
END_METADATA
}  // namespace aux
