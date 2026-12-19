// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_library_folder_row.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"

#include <utility>

#include "base/containers/fixed_flat_map.h"
#include "base/strings/string_number_conversions.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/ui/views/frame/aux_folder_box.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "chrome/browser/ui/views/frame/aux_tab_expand_chevron_view.h"
#include "chrome/grit/generated_resources.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/color/color_provider_key.h"
#include "ui/events/event.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/paint_vector_icon.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/border.h"
#include "ui/views/controls/button/image_button.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {
#include "chrome/browser/ui/views/frame/aux_new_chat_icon.inc"

bool Dark(const views::View& view) {
  return view.GetWidget() &&
         view.GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
}

// The agent's project colors (its tag-icon accents): Tailwind 600 on light, 400 on dark.
SkColor ProjectColor(const views::View& view, const std::string& key) {
  static constexpr auto kColors = base::MakeFixedFlatMap<std::string_view, std::pair<SkColor, SkColor>>({
      {"red", {0xffdc2626, 0xfff87171}},     {"orange", {0xffea580c, 0xfffb923c}},
      {"amber", {0xffd97706, 0xfffbbf24}},   {"yellow", {0xffca8a04, 0xfffacc15}},
      {"lime", {0xff65a30d, 0xffa3e635}},    {"green", {0xff16a34a, 0xff4ade80}},
      {"emerald", {0xff059669, 0xff34d399}}, {"cyan", {0xff0891b2, 0xff22d3ee}},
      {"sky", {0xff0284c7, 0xff38bdf8}},     {"blue", {0xff2563eb, 0xff60a5fa}},
      {"indigo", {0xff4f46e5, 0xff818cf8}},  {"violet", {0xff7c3aed, 0xffa78bfa}},
      {"fuchsia", {0xffc026d3, 0xffe879f9}}, {"pink", {0xffdb2777, 0xfff472b6}},
      {"slate", {0xff475569, 0xff94a3b8}},
  });
  const auto color = kColors.find(key);
  if (color == kColors.end()) return LibraryInk(view, 0x8c);  // "mono" and anything newer.
  return Dark(view) ? color->second.second : color->second.first;
}

// The chat rows' own status colors, so a folder's dot means what a row's does.
SkColor DotColor(const views::View& view, FolderDot dot) {
  switch (dot) {
    case FolderDot::kAttention: return Dark(view) ? 0xff22c55e : 0xff16a34a;
    case FolderDot::kFailed: return 0xfffb7171;
    case FolderDot::kUnread: return Dark(view) ? 0xff38b6f6 : 0xff0284c7;
    case FolderDot::kWorking: case FolderDot::kNone: return LibraryInk(view, 0x8c);
  }
  return LibraryInk(view, 0x8c);
}

class FolderDotView final : public views::View {
  METADATA_HEADER(FolderDotView, views::View)

 public:
  FolderDotView() {
    SetCanProcessEventsWithinSubtree(false);
    SetPreferredSize(gfx::Size(6, 6));
  }
  void SetColor(SkColor color) {
    color_ = color;
    SchedulePaint();
  }

 protected:
  void OnPaint(gfx::Canvas* canvas) override {
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(color_);
    canvas->DrawCircle(gfx::PointF(width() * .5f, height() * .5f), 3, flags);
  }

 private:
  SkColor color_ = SK_ColorTRANSPARENT;
};
BEGIN_METADATA(FolderDotView)
END_METADATA
}  // namespace

SkColor LibraryInk(const views::View& view, SkAlpha alpha) {
  const SkColor base = Dark(view) ? SK_ColorWHITE : SkColorSetRGB(0x0a, 0x0a, 0x0a);
  return SidebarInk(view, SkColorSetA(base, alpha));
}

AuxLibraryFolderRow::AuxLibraryFolderRow(Action toggle, Action new_chat, Context context,
                                         bool collapsed, Drag drag)
    : views::Button(base::BindRepeating(
          [](AuxLibraryFolderRow* row) {
            auto toggle = row->toggle_;
            toggle.Run(row->id_);
          },
          base::Unretained(this))),
      toggle_(std::move(toggle)), new_chat_(std::move(new_chat)), context_(std::move(context)),
      drag_(std::move(drag)), collapsed_(collapsed) {
  SetFocusBehavior(views::View::FocusBehavior::ALWAYS);
  if (context_) set_context_menu_controller(this);
  SetNotifyEnterExitOnChild(true);
  auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kHorizontal, gfx::Insets::VH(6, 8)));
  layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
  icon_ = AddChildView(std::make_unique<views::ImageView>());
  icon_->SetCanProcessEventsWithinSubtree(false);
  icon_->SetPreferredSize(gfx::Size(16, 16));
  icon_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 0, 8));
  label_ = AddChildView(std::make_unique<views::Label>());
  label_->SetCanProcessEventsWithinSubtree(false);
  label_->SetAutoColorReadabilityEnabled(false);
  label_->SetSubpixelRenderingEnabled(false);
  label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  label_->SetElideBehavior(gfx::FADE_TAIL);
  const gfx::FontList font;
  label_->SetFontList(font.Derive(14 - font.GetFontSize(), gfx::Font::NORMAL,
                                 gfx::Font::Weight::MEDIUM));
  layout->SetFlexForView(label_, 1);
  dot_view_ = AddChildView(std::make_unique<FolderDotView>());
  dot_view_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 6, 0, 6));
  count_label_ = AddChildView(std::make_unique<views::Label>());
  count_label_->SetCanProcessEventsWithinSubtree(false);
  count_label_->SetAutoColorReadabilityEnabled(false);
  count_label_->SetSubpixelRenderingEnabled(false);
  count_label_->SetFontList(font.Derive(12 - font.GetFontSize(), gfx::Font::NORMAL,
                                       gfx::Font::Weight::NORMAL));
  count_label_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 0, 4));
  new_chat_button_ = AddChildView(std::make_unique<views::ImageButton>(base::BindRepeating(
      [](AuxLibraryFolderRow* row) {
        auto new_chat = row->new_chat_;
        new_chat.Run(row->id_);
      },
      base::Unretained(this))));
  new_chat_button_->SetFocusBehavior(views::View::FocusBehavior::ACCESSIBLE_ONLY);
  new_chat_button_->SetPreferredSize(gfx::Size(20, 20));
  new_chat_button_->SetImageHorizontalAlignment(views::ImageButton::ALIGN_CENTER);
  new_chat_button_->SetImageVerticalAlignment(views::ImageButton::ALIGN_MIDDLE);
  new_chat_button_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 0, 2));
  // The Space sections' chevron, which turns as the folder rolls.
  chevron_ = AddChildView(std::make_unique<AuxTabExpandChevronView>(
      !collapsed, AuxTabExpandChevronView::Foreground::kSecondary));
  Refresh();
}

AuxLibraryFolderRow::~AuxLibraryFolderRow() = default;

void AuxLibraryFolderRow::Set(const LibraryProject& project, const std::string& icon, bool collapsed) {
  const FolderDot dot = FolderDotFor(project.chats);
  const size_t count = project.chats.size();
  if (id_ == project.id && name_ == project.name && color_ == project.color && icon_name_ == icon &&
      collapsed_ == collapsed && dot_ == dot && count_ == count && more_ == project.more) {
    return;
  }
  id_ = project.id;
  name_ = project.name;
  color_ = project.color;
  icon_name_ = icon;
  collapsed_ = collapsed;
  dot_ = dot;
  count_ = count;
  more_ = project.more;
  // The Library knows a Project's newest chats; past them it says so.
  chevron_->SetExpanded(!collapsed_);
  label_->SetText(name_);
  count_label_->SetText(base::NumberToString16(count_) + (more_ ? u"+" : u""));
  const std::u16string new_chat =
      l10n_util::GetStringFUTF16(IDS_AUX_LIBRARY_NEW_CHAT_IN_PROJECT, name_);
  new_chat_button_->SetTooltipText(new_chat);
  new_chat_button_->GetViewAccessibility().SetName(new_chat);
  GetViewAccessibility().SetName(name_);
  if (collapsed_)
    GetViewAccessibility().SetIsCollapsed();
  else
    GetViewAccessibility().SetIsExpanded();
  Refresh();
}

gfx::Size AuxLibraryFolderRow::CalculatePreferredSize(const views::SizeBounds& available) const {
  auto result = views::Button::CalculatePreferredSize(available);
  result.set_height(frame_metrics::RowHeight());
  return result;
}

// A right press, VoiceOver's show-menu action and Shift+F10 all come here.
void AuxLibraryFolderRow::ShowContextMenuForViewImpl(views::View*, const gfx::Point& point,
                                                     ui::mojom::MenuSourceType source_type) {
  if (!context_) return;
  auto context = context_;
  context.Run(this, id_, point, source_type);
}

void AuxLibraryFolderRow::OnThemeChanged() {
  views::Button::OnThemeChanged();
  Refresh();
}

void AuxLibraryFolderRow::OnFocus() {
  views::Button::OnFocus();
  Refresh();
}

void AuxLibraryFolderRow::OnBlur() {
  views::Button::OnBlur();
  Refresh();
}

void AuxLibraryFolderRow::StateChanged(ButtonState old_state) {
  views::Button::StateChanged(old_state);
  Refresh();
}

void AuxLibraryFolderRow::Refresh() {
  if (!GetWidget()) return;
  const bool hover = GetState() == STATE_HOVERED || GetState() == STATE_PRESSED;
  // The row's controls show where they can be used: under the pointer or with focus.
  const bool active = hover || HasFocus();
  const SkColor secondary = LibraryInk(*this, 0x8c);
  // The bookmark and tab folders' own drawing: the chosen icon, or the folder open or closed.
  icon_->SetImage(AuxFolderImage(icon_name_, !collapsed_, ProjectColor(*this, color_), 16));
  label_->SetEnabledColor(LibraryInk(*this, 0xd9));
  dot_view_->SetVisible(collapsed_ && dot_ != FolderDot::kNone);
  static_cast<FolderDotView*>(dot_view_.get())->SetColor(DotColor(*this, dot_));
  count_label_->SetEnabledColor(secondary);
  count_label_->SetVisible(collapsed_ && count_ > 0 && !active);
  new_chat_button_->SetVisible(active);
  chevron_->SetVisible(active);
  for (auto state : {STATE_NORMAL, STATE_HOVERED, STATE_PRESSED})
    new_chat_button_->SetImageModel(state,
        ui::ImageModel::FromVectorIcon(kNewChatIcon, secondary, 14));
  InvalidateLayout();
  SchedulePaint();
}

void AuxLibraryFolderRow::SetDropAfter(std::optional<bool> after) {
  if (drop_after_ == after) return;
  drop_after_ = after;
  SchedulePaint();
}

bool AuxLibraryFolderRow::OnMousePressed(const ui::MouseEvent& event) {
  dragging_ = false;
  pressed_at_.reset();
  if (drag_ && event.IsOnlyLeftMouseButton() &&
      drag_.Run(ProjectDragPhase::kPress, id_, {}))
    pressed_at_ = event.location();
  return views::Button::OnMousePressed(event);
}

bool AuxLibraryFolderRow::OnMouseDragged(const ui::MouseEvent& event) {
  if (!pressed_at_ || (!dragging_ && !ExceededDragThreshold(event.location() - *pressed_at_)))
    return views::Button::OnMouseDragged(event);
  dragging_ = true;
  gfx::Point screen = event.location();
  ConvertPointToScreen(this, &screen);
  drag_.Run(ProjectDragPhase::kMove, id_, screen);
  return true;
}

void AuxLibraryFolderRow::OnMouseReleased(const ui::MouseEvent& event) {
  if (!pressed_at_ && !dragging_) {
    views::Button::OnMouseReleased(event);
    return;
  }
  const bool drop = dragging_ && pressed_at_.has_value();
  pressed_at_.reset();
  if (!dragging_) {
    drag_.Run(ProjectDragPhase::kCancel, id_, {});
    views::Button::OnMouseReleased(event);
    return;
  }
  dragging_ = false;
  // A completed drag consumes the press and must not toggle its folder.
  views::Button::OnMouseCaptureLost();
  if (drop) {
    gfx::Point screen = event.location();
    ConvertPointToScreen(this, &screen);
    auto drag = drag_;
    const std::string id = id_;
    drag.Run(ProjectDragPhase::kDrop, id, screen);
  }
}

void AuxLibraryFolderRow::OnMouseCaptureLost() {
  if (pressed_at_) drag_.Run(ProjectDragPhase::kCancel, id_, {});
  pressed_at_.reset();
  dragging_ = false;
  views::Button::OnMouseCaptureLost();
}

bool AuxLibraryFolderRow::OnKeyPressed(const ui::KeyEvent& event) {
  if (dragging_ && event.key_code() == ui::VKEY_ESCAPE) {
    if (pressed_at_) drag_.Run(ProjectDragPhase::kCancel, id_, {});
    pressed_at_.reset();
    return true;
  }
  return views::Button::OnKeyPressed(event);
}

void AuxLibraryFolderRow::OnPaintBackground(gfx::Canvas* canvas) {
  if (drop_after_) {
    cc::PaintFlags line;
    line.setColor(LibraryInk(*this, 0xd9));
    line.setAntiAlias(true);
    canvas->DrawRoundRect(gfx::RectF(6, *drop_after_ ? height() - 2 : 0, width() - 12, 2), 1, line);
  }
  if (GetState() == STATE_NORMAL) return;
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  flags.setColor(LibraryInk(*this, 0x14));
  canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), 10, flags);
}

BEGIN_METADATA(AuxLibraryFolderRow)
END_METADATA
}  // namespace aux
