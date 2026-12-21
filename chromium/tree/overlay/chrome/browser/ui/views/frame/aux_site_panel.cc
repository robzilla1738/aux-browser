// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_site_panel.h"
#include "chrome/browser/extensions/api/aux_browser_preferences/aux_element_picker_event.h"
#include "chrome/browser/ui/views/frame/aux_element_pick.h"

#include <algorithm>
#include <memory>
#include <string>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/i18n/rtl.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/strings/utf_string_conversions.h"
#include "build/build_config.h"
#include "cc/paint/paint_flags.h"
#include "chrome/app/chrome_command_ids.h"
#include "chrome/app/vector_icons/vector_icons.h"
#include "components/vector_icons/vector_icons.h"
#include "components/strings/grit/components_strings.h"
#include "chrome/browser/ui/views/frame/aux_site_engine_service.h"
#include "chrome/browser/ui/aux_preview/aux_preview_controller.h"
#include "chrome/browser/ui/aux_preview/aux_workspace_browser.h"
#include "chrome/browser/bookmarks/bookmark_model_factory.h"
#include "chrome/browser/extensions/commands/command_service.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/aux_feature_commands.h"
#include "chrome/browser/ui/views/aux_audio_brain_row.h"
#include "chrome/browser/ui/views/aux_dark_page_row.h"
#include "chrome/browser/ui/views/aux_neural_filter_row.h"
#include "chrome/browser/ui/views/aux_since_visit_row.h"
#include "chrome/browser/aux/component_bootstrap.h"
#include "chrome/browser/extensions/extension_context_menu_model.h"
#include "chrome/browser/ui/browser_commands.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/extensions/extensions_toolbar_view_model.h"
#include "chrome/browser/ui/page_info/chrome_page_info_delegate.h"
#include "chrome/browser/ui/page_info/chrome_page_info_ui_delegate.h"
#include "chrome/browser/ui/toolbar/toolbar_action_view_model.h"
#include "chrome/browser/ui/views/extensions/extensions_toolbar_desktop.h"
#include "chrome/browser/ui/views/frame/aux_app_install.h"
#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"
#include "chrome/browser/ui/views/frame/aux_developer_bar.h"
#include "chrome/browser/ui/views/frame/aux_compact_tabs.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_live_folders.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "components/tabs/public/tab_interface.h"
#include "chrome/browser/ui/views/page_info/page_info_view_factory.h"
#include "chrome/browser/ui/views/toolbar/toolbar_view.h"
#include "chrome/browser/web_applications/web_app_install_manager.h"
#include "chrome/browser/web_applications/web_app_install_manager_observer.h"
#include "chrome/browser/web_applications/web_app_provider.h"
#include "chrome/browser/web_applications/web_app_registrar.h"
#include "chrome/grit/generated_resources.h"
#include "components/bookmarks/browser/base_bookmark_model_observer.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/page_info/page_info.h"
#include "components/page_info/page_info_ui.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "extensions/common/api/extension_action/action_info.h"
#include "extensions/common/command.h"
#include "extensions/common/extension_urls.h"
#include "net/base/url_util.h"
#include "url/origin.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/menu_source_utils.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/mojom/dialog_button.mojom.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/base/window_open_disposition.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/paint_vector_icon.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/animation/animation_builder.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/views/context_menu_controller.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/focus_ring.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "chrome/browser/ui/views/frame/aux_action_menu.h"
#include "ui/views/controls/menu/menu_runner.h"
#include "ui/views/controls/separator.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/layout/fill_layout.h"
#include "ui/views/layout/table_layout.h"
#include "ui/views/widget/widget.h"
#include <cmath>
#include <map>
#include <optional>
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/task/sequenced_task_runner.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/side_panel/side_panel_entry_id.h"
#include "chrome/browser/ui/side_panel/side_panel_entry_key.h"
#include "chrome/browser/ui/side_panel/side_panel_ui.h"
#include "chrome/browser/ui/toolbar/toolbar_actions_model.h"
#include "chrome/browser/ui/views/frame/aux_extension_tiles.h"
#include "ui/compositor/layer.h"
#include "ui/compositor/layer_animator.h"
#include "ui/compositor/scoped_layer_animation_settings.h"
#include "ui/gfx/animation/animation_delegate.h"
#include "ui/gfx/animation/linear_animation.h"
#include "ui/gfx/geometry/point_f.h"
#include "ui/gfx/geometry/transform.h"
#include "ui/gfx/geometry/vector2d_f.h"

namespace aux {
namespace {

constexpr int kInset = 12;
constexpr int kColumns = 6;
// Every tile is this square: the page's own actions in the first row and the
// extensions under them share one grid.
constexpr int kTile = 34;
constexpr int kGap = 6;
// Between the panel's sections: twice the gap between tiles.
constexpr int kSectionGap = 2 * kGap;
constexpr int kContentWidth = kColumns * kTile + (kColumns - 1) * kGap;
constexpr int kIconSize = 16;
// A carried tile is lifted this much; the others slide aside in this time.
constexpr float kLift = 1.08f;
constexpr base::TimeDelta kReflow = base::Milliseconds(160);
constexpr base::TimeDelta kSettle = base::Milliseconds(420);
// How long the panel waits for the page to say which feeds it names, so it
// opens with its Live Folder row; a page that doesn't answer in time gets the
// panel without it.
constexpr base::TimeDelta kFeedsWait = base::Milliseconds(80);
// The ⋯ in a tile's corner, and the dots drawn in it.
constexpr int kMore = 14;
constexpr int kMoreGlyph = 12;
// The app tile's menu.
constexpr int kOpenApp = 1;
constexpr int kAppInfo = 2;
constexpr int kUninstallApp = 3;
constexpr int kWebKitOnce = 4;
constexpr int kWebKitAlways = 5;
constexpr int kUseChromium = 6;
constexpr int kEngineSettings = 7;

#include "chrome/browser/ui/views/frame/aux_site_panel_icons.inc"
// The sidebar footer's +, for the store's tile.
#include "chrome/browser/ui/views/frame/aux_footer_icons.inc"
// A live folder's feed glyph, for Follow in a Live Folder.
#include "chrome/browser/ui/views/frame/aux_live_folder_icons.inc"

SkColor Ink(const views::View& view) {
  return SidebarInk(view, view.GetColorProvider()->GetColor(ui::kColorLabelForeground));
}

// The light spring a carried tile settles with: a little past its place and
// back (as the split zones' in aux_tab_row_drop_router.cc).
double Spring(double t) {
  if (t >= 1) return 1;
  return 1 - std::exp(-6.2 * t) * std::cos(9.4 * t);
}

class Tile;
// What a tile tells the grid that arranges it.
class TileOwner {
 public:
  // The pointer, in screen coordinates, has carried `tile` past the drag
  // threshold, or moved it further; false while it is still a press.
  virtual bool TileDragged(Tile& tile, const gfx::Point& screen) = 0;
  // Let go: true when it was a drag, which then isn't a click.
  virtual bool TileReleased(Tile& tile) = 0;
  // Option-arrow: one place earlier or later.
  virtual void TileMoved(Tile& tile, int by) = 0;

 protected:
  virtual ~TileOwner() = default;
};

// The ⋯ in a tile's bottom corner: the tile's menu, found without a
// right-click. It sits on the tile's fill, with a fill of its own under the
// pointer, as the footer's ⋯ does.
class TileMore final : public views::Button {
  METADATA_HEADER(TileMore, views::Button)

 public:
  explicit TileMore(PressedCallback pressed) : views::Button(std::move(pressed)) {
    SetFocusBehavior(FocusBehavior::ALWAYS);
    GetViewAccessibility().SetHasPopup(ax::mojom::HasPopup::kMenu);
    // Its tile's layout fills the tile with its icons; the tile places this.
    SetProperty(views::kViewIgnoredByLayoutKey, true);
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(), Radius());
    views::FocusRing::Install(this);
  }
  void SetName(const std::u16string& name) {
    GetViewAccessibility().SetName(name);
    ShortcutTip::Install(*this, name);
  }

 private:
  // Concentric with its tile's corner, which it sits a point inside.
  static int Radius() { return std::min(kMore / 2, frame_metrics::ControlRadius() - 1); }
  void StateChanged(ButtonState) override { SchedulePaint(); }
  void PaintButtonContents(gfx::Canvas* canvas) override {
    if (GetState() != STATE_NORMAL) {
      cc::PaintFlags fill;
      fill.setAntiAlias(true);
      fill.setColor(GetPopupSurface(*this).row_pressed);
      canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), Radius(), fill);
    }
    canvas->DrawImageInt(
        gfx::CreateVectorIcon(kAuxMoreIcon, kMoreGlyph, SkColorSetA(Ink(*this), 0xb8)),
        (width() - kMoreGlyph) / 2, (height() - kMoreGlyph) / 2);
  }
};
BEGIN_METADATA(TileMore)
END_METADATA

// One square tile: an icon on a quiet fill, a little stronger under the pointer.
class Tile final : public views::Button, public views::ContextMenuController {
  METADATA_HEADER(Tile, views::Button)

 public:
  using ShowContextMenuCallback =
      base::RepeatingCallback<void(const gfx::Point&, ui::mojom::MenuSourceType)>;

  Tile(PressedCallback pressed, const std::u16string& name, int height)
      : views::Button(std::move(pressed)) {
    SetFocusBehavior(FocusBehavior::ALWAYS);
    GetViewAccessibility().SetName(name);
    // Its name in Aux's tip; the panel adds a shortcut where it has one.
    ShortcutTip::Install(*this, name);
    SetPreferredSize(gfx::Size(kTile, height));
    SetLayoutManager(std::make_unique<views::FillLayout>());
    // Under the icon: the one it replaces, while it fades out.
    previous_ = AddChildView(std::make_unique<views::ImageView>());
    image_ = AddChildView(std::make_unique<views::ImageView>());
    for (views::View* child : children()) child->SetCanProcessEventsWithinSubtree(false);
    views::InstallRoundRectHighlightPathGenerator(
        this, gfx::Insets(), frame_metrics::ControlRadius());
    views::FocusRing::Install(this);
  }
  Tile(PressedCallback pressed, const std::u16string& name, int height,
       const gfx::VectorIcon& icon)
      : Tile(std::move(pressed), name, height) {
    icon_ = &icon;
  }
  ~Tile() override { set_context_menu_controller(nullptr); }

  void SetImage(const ui::ImageModel& image) { image_->SetImage(image); }
  // Another icon and name: an icon already showing cross-fades into the new
  // one, in the time the tiles slide aside. An `accent` icon is in the
  // Space's own colour, as a page's bookmarked star is.
  void SetIcon(const gfx::VectorIcon& icon, const std::u16string& name, bool accent = false) {
    GetViewAccessibility().SetName(name);
    ShortcutTip::Get(*this)->SetLabel(name);
    const bool fade = icon_ && icon_ != &icon && GetColorProvider() &&
                      gfx::Animation::ShouldRenderRichAnimation() &&
                      !gfx::Animation::PrefersReducedMotion();
    icon_ = &icon;
    accent_ = accent;
    if (!GetColorProvider()) return;
    if (fade) {
      previous_->SetImage(image_->GetImageModel());
      for (views::ImageView* image : {previous_.get(), image_.get()}) {
        image->SetPaintToLayer();
        image->layer()->SetFillsBoundsOpaquely(false);
      }
      previous_->layer()->SetOpacity(1);
      image_->layer()->SetOpacity(0);
      views::AnimationBuilder()
          .OnEnded(base::BindOnce([](views::ImageView* image) { image->SetImage(ui::ImageModel()); },
                                  base::Unretained(previous_.get())))
          .Once()
          .SetDuration(kReflow)
          .SetOpacity(previous_, 0, gfx::Tween::FAST_OUT_SLOW_IN)
          .SetOpacity(image_, 1, gfx::Tween::FAST_OUT_SLOW_IN);
    }
    image_->SetImage(ui::ImageModel::FromVectorIcon(icon, IconColor(), kIconSize));
  }
  // The tile's own static menu, as the app tile's; none when null. With `more`,
  // a ⋯ in its corner also opens it, named that.
  void SetMenu(ui::MenuModel* menu, const std::u16string& more = std::u16string()) {
    show_context_menu_.Reset();
    menu_ = menu;
    set_context_menu_controller(menu ? this : nullptr);
    if (menu && !more.empty()) {
      if (!more_) {
        more_ = AddChildView(std::make_unique<TileMore>(
            base::BindRepeating(&Tile::ShowMoreMenu, base::Unretained(this))));
      }
      more_->SetName(more);
    } else if (more_) {
      RemoveChildViewT(std::exchange(more_, nullptr));
    }
  }
  // Lazy context menu built on right-click and owned by the parent panel, so
  // rebuilding tiles during a menu command never destroys the live menu model
  // or its runner mid-execution.
  void SetContextMenuCallback(ShowContextMenuCallback callback) {
    menu_ = nullptr;
    show_context_menu_ = std::move(callback);
    set_context_menu_controller(show_context_menu_ ? this : nullptr);
    if (more_) {
      RemoveChildViewT(std::exchange(more_, nullptr));
    }
  }
  // An extension's tile: the grid arranges it, and the pointer and Option-arrow
  // can move it.
  void SetOwner(TileOwner* owner, std::string id) {
    owner_ = owner;
    id_ = std::move(id);
    SetPaintToLayer();
    layer()->SetFillsBoundsOpaquely(false);
  }
  const std::string& id() const { return id_; }
  // Pinned: kept in the extensions' own order, marked over the icon. Active:
  // its popup or side panel is open.
  void SetState(bool pinned, bool active) {
    if (pinned_ == pinned && active_ == active) return;
    pinned_ = pinned;
    active_ = active;
    SchedulePaint();
  }
  void SetLifted(bool lifted) {
    if (lifted_ == lifted) return;
    lifted_ = lifted;
    SchedulePaint();
  }

 private:
  SkColor IconColor() const {
    return accent_ ? GetColorProvider()->GetColor(ui::kColorSysPrimary) : Ink(*this);
  }
  void OnThemeChanged() override {
    views::Button::OnThemeChanged();
    if (icon_)
      image_->SetImage(ui::ImageModel::FromVectorIcon(*icon_, IconColor(), kIconSize));
  }
  void StateChanged(ButtonState) override { SchedulePaint(); }
  void OnPaintBackground(gfx::Canvas* canvas) override {
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    // A soft fill of the pane's own ink, as every control on a popup is: at
    // rest a field's weight, under the pointer, carried or open a pressed
    // row's.
    const PopupSurface surface = GetPopupSurface(*this);
    const bool strong = GetState() != STATE_NORMAL || lifted_ || active_;
    flags.setColor(strong ? surface.row_pressed : SkColorSetA(surface.row, 0x14));
    const gfx::RectF bounds(GetLocalBounds());
    canvas->DrawRoundRect(bounds, frame_metrics::ControlRadius(), flags);
    if (active_) {
      // Open: a hairline of the pane's ink round it.
      cc::PaintFlags ring;
      ring.setAntiAlias(true);
      ring.setStyle(cc::PaintFlags::kStroke_Style);
      ring.setStrokeWidth(1);
      ring.setColor(SkColorSetA(Ink(*this), 0x66));
      gfx::RectF line = bounds;
      line.Inset(0.5f);
      canvas->DrawRoundRect(line, frame_metrics::ControlRadius() - 0.5f, ring);
    }
  }
  void PaintButtonContents(gfx::Canvas* canvas) override {
    if (!pinned_) return;
    // Pinned: a small dot over the icon. Under it is the corner where an
    // extension's badge sits, which a wide badge spans the whole of.
    cc::PaintFlags dot;
    dot.setAntiAlias(true);
    dot.setColor(SkColorSetA(Ink(*this), 0x99));
    canvas->DrawCircle(gfx::PointF(width() / 2.f, 4.f), 1.5f, dot);
  }
  bool OnMouseDragged(const ui::MouseEvent& event) override {
    if (owner_ && event.IsOnlyLeftMouseButton() &&
        (dragging_ || ExceededDragThreshold(event.location() - press_))) {
      gfx::Point screen = event.location();
      views::View::ConvertPointToScreen(this, &screen);
      dragging_ = owner_->TileDragged(*this, screen);
      if (dragging_) return true;
    }
    return views::Button::OnMouseDragged(event);
  }
  bool OnMousePressed(const ui::MouseEvent& event) override {
    press_ = event.location();
    dragging_ = false;
    return views::Button::OnMousePressed(event);
  }
  void OnMouseReleased(const ui::MouseEvent& event) override {
    if (std::exchange(dragging_, false) && owner_ && owner_->TileReleased(*this)) {
      // A drag, not a click.
      views::Button::SetState(STATE_NORMAL);
      return;
    }
    views::Button::OnMouseReleased(event);
  }
  void OnMouseCaptureLost() override {
    if (std::exchange(dragging_, false) && owner_) owner_->TileReleased(*this);
    views::Button::OnMouseCaptureLost();
  }
  bool OnKeyPressed(const ui::KeyEvent& event) override {
    if (owner_ && event.IsAltDown() &&
        (event.key_code() == ui::VKEY_LEFT || event.key_code() == ui::VKEY_RIGHT)) {
      const bool move_earlier =
          (event.key_code() == ui::VKEY_LEFT) != base::i18n::IsRTL();
      owner_->TileMoved(*this, move_earlier ? -1 : 1);
      return true;
    }
    return views::Button::OnKeyPressed(event);
  }
  void Layout(PassKey) override {
    LayoutSuperclass<views::Button>(this);
    if (more_) {
      more_->SetBoundsRect(
          gfx::Rect(width() - kMore - 1, height() - kMore - 1, kMore, kMore));
    }
  }
  void ShowContextMenuForViewImpl(views::View*, const gfx::Point& point,
                                  ui::mojom::MenuSourceType source) override {
    if (show_context_menu_) {
      // Copy before invoking: a synchronous menu action (e.g. Unpin) may
      // rebuild the tile grid and destroy `this` before Run() returns.
      auto show = show_context_menu_;
      show.Run(point, source);
      return;
    }
    if (!menu_) return;
    menu_runner_ = std::make_unique<ActionMenu>(menu_);
    menu_runner_->Run(GetWidget(), gfx::Rect(point, gfx::Size()), source);
  }
  // The same menu from the ⋯, under it, as a button's menu opens.
  void ShowMoreMenu(const ui::Event& event) {
    if (!menu_) return;
    menu_runner_ = std::make_unique<ActionMenu>(menu_);
    menu_runner_->Run(GetWidget(), more_->GetBoundsInScreen(), ui::GetMenuSourceTypeForEvent(event));
  }

  raw_ptr<views::ImageView> previous_ = nullptr;
  raw_ptr<views::ImageView> image_ = nullptr;
  raw_ptr<const gfx::VectorIcon> icon_ = nullptr;
  raw_ptr<ui::MenuModel> menu_ = nullptr;
  ShowContextMenuCallback show_context_menu_;
  raw_ptr<TileMore> more_ = nullptr;
  std::unique_ptr<ActionMenu> menu_runner_;
  raw_ptr<TileOwner> owner_ = nullptr;
  std::string id_;
  gfx::Point press_;
  bool dragging_ = false, pinned_ = false, active_ = false, lifted_ = false, accent_ = false;
};
BEGIN_METADATA(Tile)
END_METADATA

// The tiles in rows of kColumns, in child order, all the same size and gap.
class TileGrid final : public views::View {
  METADATA_HEADER(TileGrid, views::View)

 public:
  static gfx::Point SlotOrigin(size_t slot) {
    const int column = static_cast<int>(slot % kColumns);
    const int row = static_cast<int>(slot / kColumns);
    return gfx::Point(column * (kTile + kGap), row * (kTile + kGap));
  }

 private:
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    const size_t rows = (children().size() + kColumns - 1) / kColumns;
    return gfx::Size(kContentWidth,
                     rows ? static_cast<int>(rows) * kTile + static_cast<int>(rows - 1) * kGap : 0);
  }
  void Layout(PassKey) override {
    for (size_t i = 0; i < children().size(); ++i)
      children()[i]->SetBoundsRect(gfx::Rect(SlotOrigin(i), gfx::Size(kTile, kTile)));
  }
};
BEGIN_METADATA(TileGrid)
END_METADATA

std::unique_ptr<views::Label> SectionLabel(int message) {
  auto label = std::make_unique<views::Label>(l10n_util::GetStringUTF16(message));
  label->SetSubpixelRenderingEnabled(false);
  label->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  label->SetTextStyle(views::style::STYLE_SECONDARY);
  label->SetTextContext(views::style::CONTEXT_LABEL);
  // A heading over its group, not one more row of it.
  label->SetFontList(label->font_list().DeriveWithWeight(gfx::Font::Weight::MEDIUM));
  // Its first letter lines up with the tiles' leading edge.
  label->SetBorder(nullptr);
  return label;
}

// A heading and what it heads, the gap of a grid between them.
views::View* AddSection(views::View& parent, int heading) {
  auto* section = parent.AddChildView(std::make_unique<views::View>());
  section->SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kVertical, gfx::Insets(), kGap));
  section->AddChildView(SectionLabel(heading));
  return section;
}

// A whole-row button's well: a faint fill at rest, the pressed fill under
// the pointer, in the controls' corner.
void PaintRowWell(const views::Button& row, gfx::Canvas* canvas) {
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  const PopupSurface surface = GetPopupSurface(row);
  flags.setColor(row.GetState() == views::Button::STATE_NORMAL ? SkColorSetA(surface.row, 0x14)
                                                               : surface.row_pressed);
  canvas->DrawRoundRect(row.GetLocalBounds(), frame_metrics::ControlRadius(), flags);
}

// Single-action rows use the same well and keyboard focus as the site footer.
class SiteActionRow final : public views::Button {
  METADATA_HEADER(SiteActionRow, views::Button)

 public:
  explicit SiteActionRow(PressedCallback pressed,
                         const gfx::VectorIcon& glyph,
                         bool menu = false)
      : views::Button(std::move(pressed)), glyph_(glyph) {
    SetFocusBehavior(FocusBehavior::ALWAYS);
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets::VH(0, 10), 8));
    layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
    icon_ = AddChildView(std::make_unique<views::ImageView>());
    label_ = AddChildView(std::make_unique<views::Label>());
    label_->SetSubpixelRenderingEnabled(false);
    label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    layout->SetFlexForView(label_, 1);
    if (menu) {
      GetViewAccessibility().SetHasPopup(ax::mojom::HasPopup::kMenu);
      arrow_ = AddChildView(std::make_unique<views::ImageView>());
    }
    for (views::View* child : children()) child->SetCanProcessEventsWithinSubtree(false);
    SetPreferredSize(gfx::Size(kContentWidth, kTile));
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(),
                                                  frame_metrics::ControlRadius());
    views::FocusRing::Install(this);
    SetVisible(false);
  }
  void SetAction(const std::u16string& name, const std::u16string& tip) {
    label_->SetText(name);
    GetViewAccessibility().SetName(name);
    if (!tip.empty()) ShortcutTip::Install(*this, tip);
  }

 private:
  void OnThemeChanged() override {
    views::Button::OnThemeChanged();
    const auto ink = SkColorSetA(Ink(*this), 0xb8);
    icon_->SetImage(ui::ImageModel::FromVectorIcon(*glyph_, ink, kIconSize));
    if (arrow_)
      arrow_->SetImage(ui::ImageModel::FromVectorIcon(kKeyboardArrowDownIcon, ink, 14));
  }
  void StateChanged(ButtonState) override { SchedulePaint(); }
  void OnPaintBackground(gfx::Canvas* canvas) override { PaintRowWell(*this, canvas); }

  const raw_ref<const gfx::VectorIcon> glyph_;
  raw_ptr<views::ImageView> icon_ = nullptr;
  raw_ptr<views::ImageView> arrow_ = nullptr;
  raw_ptr<views::Label> label_ = nullptr;
};
BEGIN_METADATA(SiteActionRow)
END_METADATA

// The panel's last row: the connection, or for a page without one the site's
// information, the whole row opening the full site information.
class FooterRow final : public views::Button {
  METADATA_HEADER(FooterRow, views::Button)

 public:
  explicit FooterRow(PressedCallback pressed) : views::Button(std::move(pressed)) {
    SetFocusBehavior(FocusBehavior::ALWAYS);
    const std::u16string name = l10n_util::GetStringUTF16(IDS_AUX_SITE_INFO);
    GetViewAccessibility().SetName(name);
    // The row shows the connection; its tip says what it opens.
    ShortcutTip::Install(*this, name);
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets::VH(0, 10), 8));
    layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
    icon_ = AddChildView(std::make_unique<views::ImageView>());
    label_ = AddChildView(std::make_unique<views::Label>(name));
    label_->SetSubpixelRenderingEnabled(false);
    label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    layout->SetFlexForView(label_, 1);
    more_ = AddChildView(std::make_unique<views::ImageView>());
    for (views::View* child : children()) child->SetCanProcessEventsWithinSubtree(false);
    SetPreferredSize(gfx::Size(kContentWidth, kTile));
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(),
                                                  frame_metrics::ControlRadius());
    views::FocusRing::Install(this);
  }
  // `secure` is unset on a page with no connection to speak of.
  void SetConnection(std::optional<bool> secure) {
    secure_ = secure;
    label_->SetText(l10n_util::GetStringUTF16(
        !secure ? IDS_AUX_SITE_INFO : *secure ? IDS_AUX_SITE_SECURE : IDS_AUX_SITE_NOT_SECURE));
    UpdateIcons();
  }

 private:
  void UpdateIcons() {
    if (!GetColorProvider()) return;
    const SkColor ink = Ink(*this);
    icon_->SetImage(ui::ImageModel::FromVectorIcon(
        !secure_ ? kAuxSiteInfoIcon : *secure_ ? kAuxSiteLockIcon : kAuxSiteLockOpenIcon,
        SkColorSetA(ink, 0xb8), kIconSize));
    more_->SetImage(ui::ImageModel::FromVectorIcon(kAuxMoreIcon, SkColorSetA(ink, 0xb8),
                                                   kIconSize));
  }
  void OnThemeChanged() override {
    views::Button::OnThemeChanged();
    UpdateIcons();
  }
  void StateChanged(ButtonState) override { SchedulePaint(); }
  void OnPaintBackground(gfx::Canvas* canvas) override { PaintRowWell(*this, canvas); }

  raw_ptr<views::ImageView> icon_ = nullptr;
  raw_ptr<views::Label> label_ = nullptr;
  raw_ptr<views::ImageView> more_ = nullptr;
  std::optional<bool> secure_;
};
BEGIN_METADATA(FooterRow)
END_METADATA

class SitePanelView final : public views::View,
                            public PageInfoUI,
                            public content::WebContentsObserver,
                            public TileOwner,
                            public gfx::AnimationDelegate,
                            public ExtensionsToolbarViewModel::Observer,
                            public ui::SimpleMenuModel::Delegate,
                            public web_app::WebAppInstallManagerObserver,
                            public bookmarks::BaseBookmarkModelObserver {
  METADATA_HEADER(SitePanelView, views::View)

 public:
  SitePanelView(BrowserWindowInterface& browser, content::WebContents& contents,
                base::RepeatingClosure show_page_info)
      : content::WebContentsObserver(&contents), browser_(browser),
        show_page_info_(std::move(show_page_info)),
        ui_delegate_(&contents, contents.GetVisibleURL()),
        presenter_(std::make_unique<ChromePageInfoDelegate>(
                       &contents, ChromePageInfoDelegate::DefaultGetBrowserCallback()),
                   &contents, contents.GetVisibleURL()) {
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical));
    layout->set_between_child_spacing(kSectionGap);
    // Keep the sliders at the point of the click, with the actions below.
    // This row closes the panel without changing any site setting.
    auto* toggle = AddChildView(std::make_unique<SiteActionRow>(
        base::BindRepeating(&SitePanelView::Close, base::Unretained(this)),
        vector_icons::kTuneIcon));
    toggle->SetAction(l10n_util::GetStringUTF16(IDS_AUX_SITE_CONTROLS), {});
    toggle->GetViewAccessibility().SetDescription(l10n_util::GetStringUTF16(IDS_CLOSE));
    toggle->SetVisible(true);
    auto* window = BrowserView::GetBrowserViewForBrowser(&browser);
    if (UsesCompactTabs(window)) {
      AddCompactTabControls(*this, *window);
    }
    AddActions();
    if (auto* provider = app_tile_ ? web_app::WebAppProvider::GetForWebApps(browser_->GetProfile())
                                   : nullptr) {
      install_observation_.Observe(&provider->install_manager());
    }
    AddExtensions();
    if (contents.GetLastCommittedURL().SchemeIsHTTPOrHTTPS() &&
        !site_engine::IsWebKit(&contents)) {
      auto* studio = AddChildView(std::make_unique<SiteActionRow>(
          base::BindRepeating(&SitePanelView::OpenStudio, base::Unretained(this)),
          kBrushFilledIcon));
      studio->SetAction(u"Site Studio", u"Hide elements and customize this site");
      studio->SetVisible(true);
    }
    AddEngineAction(contents);
    if (auto row = CreateAuxDarkPageRow(contents)) AddChildView(std::move(row));
    if (auto row = CreateDeveloperSiteRow(contents)) AddChildView(std::move(row));
    if (auto row = CreateAuxSinceVisitRow(contents)) AddChildView(std::move(row));
    if (auto row = CreateAuxAudioBrainRow(
            contents,
            base::BindRepeating(&SitePanelView::Close, base::Unretained(this)))) {
      AddChildView(std::move(row));
    }
    if (auto row = CreateAuxNeuralFilterRow(
            browser_.get(), contents,
            base::BindRepeating(&SitePanelView::Resize, base::Unretained(this)),
            base::BindRepeating(&SitePanelView::Close, base::Unretained(this)))) {
      AddChildView(std::move(row));
    }
    settings_ = AddSection(*this, IDS_AUX_SITE_SETTINGS);
    permissions_ = settings_->AddChildView(std::make_unique<views::View>());
    permissions_->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical, gfx::Insets(), 2));
    // A page that names a feed can be followed in a live folder; the panel
    // opens once the page has said (ShowWhenRead).
    if (AuxLiveFolders::For(browser_->GetProfile())) {
      live_folder_ = AddChildView(std::make_unique<SiteActionRow>(
          base::BindRepeating(&SitePanelView::FollowInLiveFolder, base::Unretained(this)),
          kLiveFeedIcon));
      feeds_read_ = false;
      AuxLiveFolders::FindFeeds(contents, base::BindOnce(&SitePanelView::FeedsFound,
                                                         weak_.GetWeakPtr()));
    }
    AddChildView(std::make_unique<views::Separator>())->SetColorId(ui::kColorMenuSeparator);
    footer_ = AddChildView(std::make_unique<FooterRow>(
        base::BindRepeating(&SitePanelView::ShowPageInfo, base::Unretained(this))));
    presenter_.InitializeUiState(this, base::DoNothing());
  }
  ~SitePanelView() override {
    extension_context_menu_.Close();
    if (toolbar_model_) toolbar_model_->RemoveObserver(this);
  }

  // Runs `show` once the page has said which feeds it names, so the panel
  // opens at its size, or after kFeedsWait at the latest.
  void ShowWhenRead(base::OnceClosure show) {
    if (feeds_read_) {
      std::move(show).Run();
      return;
    }
    show_ = std::move(show);
    feeds_wait_.Start(FROM_HERE, kFeedsWait, base::BindOnce(&SitePanelView::ShowNow,
                                                            base::Unretained(this)));
  }

 private:
  void Run(int command) {
    Close();
    chrome::ExecuteCommand(&browser_.get(), command);
  }
  void Close() { GetWidget()->Close(); }

  void OpenStudio() {
    if (auto* page = web_contents()) {
      RunPageAction(*page, ElementPickerOp::kSiteStudio);
    }
    Close();
  }

  void AddEngineAction(content::WebContents& page) {
    if (aux::preview::IsPreviewContents(&page) || IsWorkspaceBrowserGuest(&page))
      return;
    const GURL url = site_engine::PageURL(&page);
    if (!url.SchemeIsHTTPOrHTTPS()) return;
    engine_site_ = url::Origin::Create(url);
    const auto site = base::UTF8ToUTF16(site_engine::SiteKey(url));
    engine_row_ = AddChildView(std::make_unique<SiteActionRow>(
        base::BindRepeating(&SitePanelView::OpenEngineMenu, base::Unretained(this)),
        kGlobeIcon, true));
    const auto name = l10n_util::GetStringFUTF16(IDS_AUX_WEBKIT_ENGINE,
        site_engine::IsWebKit(&page) ? u"WebKit" : u"Chromium");
    engine_row_->SetAction(name, name + u" · " + site);
    engine_row_->SetVisible(true);
    engine_menu_.AddItemWithStringId(kWebKitOnce, IDS_AUX_WEBKIT_ONCE);
    engine_menu_.AddItem(kWebKitAlways,
                         l10n_util::GetStringFUTF16(IDS_AUX_WEBKIT_ALWAYS, site));
    engine_menu_.AddSeparator(ui::NORMAL_SEPARATOR);
    engine_menu_.AddItemWithStringId(kUseChromium, IDS_AUX_WEBKIT_CHROMIUM);
    engine_menu_.AddSeparator(ui::NORMAL_SEPARATOR);
    engine_menu_.AddItemWithStringId(kEngineSettings, IDS_AUX_WEBKIT_LOAD);
  }

  void OpenEngineMenu(const ui::Event& event) {
    engine_runner_ = std::make_unique<views::MenuRunner>(
        &engine_menu_, views::MenuRunner::HAS_MNEMONICS);
    engine_runner_->RunMenuAt(GetWidget(), nullptr, engine_row_->GetBoundsInScreen(),
                              views::MenuAnchorPosition::kTopLeft,
                              ui::GetMenuSourceTypeForEvent(event));
  }

  void ChooseEngine(site_engine::Choice choice) {
    auto* page = web_contents();
    if (!page || !engine_site_.IsSameOriginWith(site_engine::PageURL(page))) return;
    auto weak_page = page->GetWeakPtr();
    Close();
    if (weak_page) site_engine::Choose(weak_page.get(), choice);
  }

  void AddActions() {
    auto* row = AddChildView(std::make_unique<views::View>());
    // At most six, so they fill the grid's first row exactly.
    row->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets(), kGap));
    auto add = [&](base::RepeatingClosure pressed, int name, const gfx::VectorIcon& icon) {
      return row->AddChildView(std::make_unique<Tile>(
          std::move(pressed), l10n_util::GetStringUTF16(name), kTile, icon));
    };
    // A command's tile: its tip has the keys Settings › Shortcuts gives it.
    auto add_command = [&](int command, int name, const gfx::VectorIcon& icon,
                           int tip) -> Tile* {
      if (!chrome::IsCommandEnabled(&browser_.get(), command)) return nullptr;
      auto* tile =
          add(base::BindRepeating(&SitePanelView::Run, base::Unretained(this), command), name,
              icon);
      ShortcutTip::Install(*tile, l10n_util::GetStringUTF16(tip), command);
      return tile;
    };
#if BUILDFLAG(IS_MAC)
    if (web_contents()->GetLastCommittedURL().SchemeIsHTTPOrHTTPS()) {
      add(base::BindRepeating(&SitePanelView::Share, base::Unretained(this)),
          IDS_AUX_SITE_SHARE, kAuxShareIcon);
    }
#endif
    add_command(kAuxTakeScreenshot, IDS_AUX_SITE_SCREENSHOT, kAuxScreenshotIcon,
                IDS_AUX_SITE_SCREENSHOT_TIP);
    add_command(IDC_SHOW_READING_MODE, IDS_AUX_SITE_READER, kAuxReaderIcon,
                IDS_AUX_SITE_READER);
    bookmark_tile_ = add_command(IDC_BOOKMARK_THIS_TAB, IDS_AUX_SITE_BOOKMARK, kAuxStarIcon,
                                 IDS_AUX_SITE_BOOKMARK);
    if (bookmark_tile_) {
      if (auto* bookmarks = BookmarkModelFactory::GetForBrowserContext(browser_->GetProfile()))
        bookmark_observation_.Observe(bookmarks);
      UpdateBookmarkTile();
    }
    // The site as an app of its own: installed from here, or opened in its
    // window once it is one.
    if (GetPageApp(browser_.get(), web_contents()->GetLastCommittedURL(), web_contents()) !=
        PageApp::kNone) {
      app_tile_ = row->AddChildView(std::make_unique<Tile>(
          base::BindRepeating(&SitePanelView::InstallOrOpenApp, base::Unretained(this)),
          std::u16string(), kTile));
      UpdateAppTile();
    }
    // The shield is struck through while blocking is paused here.
    const bool paused = IsAuxSiteAdblockPaused(&browser_.get());
    const int adblock = paused ? IDS_AUX_SITE_RESUME_BLOCKING : IDS_AUX_SITE_PAUSE_BLOCKING;
    add_command(kAuxToggleSiteAdblock, adblock, paused ? kAuxShieldOffIcon : kAuxShieldIcon,
                adblock);
  }

  // The star: filled in the Space's colour once the page is bookmarked, where
  // the same press edits the bookmark; it follows the bookmarks as they
  // change, here or anywhere else.
  void UpdateBookmarkTile() {
    if (!web_contents()) return;
    auto* bookmarks = bookmark_observation_.GetSource();
    const bool starred =
        bookmarks && bookmarks->IsBookmarked(web_contents()->GetLastCommittedURL());
    const std::u16string name = l10n_util::GetStringUTF16(
        starred ? IDS_BOOKMARK_BUBBLE_PAGE_BOOKMARK : IDS_AUX_SITE_BOOKMARK);
    bookmark_tile_->SetIcon(starred ? kAuxStarFilledIcon : kAuxStarIcon, name, starred);
    ShortcutTip::Install(*bookmark_tile_, name, IDC_BOOKMARK_THIS_TAB);
  }
  // bookmarks::BaseBookmarkModelObserver:
  void BookmarkModelChanged() override { UpdateBookmarkTile(); }
  void BookmarkModelBeingDeleted() override { bookmark_observation_.Reset(); }

  // The install sheet takes the panel's place, from the same button.
  void InstallOrOpenApp() {
    auto* bubble = GetWidget()->widget_delegate()->AsBubbleDialogDelegate();
    views::View* anchor = bubble->GetAnchorView();
    // BubbleDialogDelegate already mirrored `bubble->arrow()` for RTL; pass
    // the logical arrow so the replacement sheet isn't mirrored a second time.
    const views::BubbleBorder::Arrow arrow =
        base::i18n::IsRTL()
            ? views::BubbleBorder::horizontal_mirror(bubble->arrow())
            : bubble->arrow();
    content::WebContents* contents = web_contents();
    BrowserWindowInterface& browser = browser_.get();
    Close();
    if (contents) InstallOrOpenPageAsApp(browser, *contents, anchor, arrow);
  }

  // "Install as app"; or once installed, "Open in Gmail", with a ⋯ in its
  // corner (and a right-click) for Open in Gmail, App Info and Uninstall
  // Gmail…; as the site is now.
  void UpdateAppTile() {
    const GURL url = web_contents()->GetLastCommittedURL();
    const PageApp app = GetPageApp(browser_.get(), url, web_contents());
    if (app == PageApp::kNone) return;
    const auto id = app == PageApp::kOpen ? GetPageAppId(browser_.get(), url, web_contents())
                                          : std::nullopt;
    const std::u16string open = PageAppMenuTitle(browser_.get(), url, web_contents());
    app_tile_->SetIcon(
        id ? kAuxOpenAppIcon : kAuxInstallAppIcon,
        id ? open : l10n_util::GetStringUTF16(IDS_AUX_SITE_INSTALL_APP));
    app_menu_.Clear();
    if (!id) {
      app_tile_->SetMenu(nullptr);
      return;
    }
    app_menu_.AddItem(kOpenApp, open);
    app_menu_.AddItemWithStringId(kAppInfo, IDS_APP_CONTEXT_MENU_SHOW_INFO);
    if (const std::u16string uninstall = UninstallAppMenuTitle(browser_->GetProfile(), *id);
        !uninstall.empty()) {
      app_menu_.AddSeparator(ui::NORMAL_SEPARATOR);
      app_menu_.AddItem(kUninstallApp, uninstall);
    }
    const std::string name = web_app::WebAppProvider::GetForWebApps(browser_->GetProfile())
                                 ->registrar_unsafe()
                                 .GetAppShortName(*id);
    app_tile_->SetMenu(&app_menu_, l10n_util::GetStringFUTF16(IDS_AUX_SITE_APP_MORE,
                                                              base::UTF8ToUTF16(name)));
  }

  // ui::SimpleMenuModel::Delegate: the app tile's menu. The panel closes, as
  // for its other actions. App Info is the site's full info, as the app's
  // own window shows it; uninstalling asks first in the uninstall sheet, which
  // takes the panel's place as the install sheet does.
  void ExecuteCommand(int command, int) override {
    switch (command) {
      case kEngineSettings: {
        auto* page = web_contents();
        if (!page || !engine_site_.IsSameOriginWith(site_engine::PageURL(page))) return;
        auto weak = page->GetWeakPtr();
        Close();
        if (weak) site_engine::OpenSettings(weak.get());
        return;
      }
      case kWebKitOnce:
        return ChooseEngine(site_engine::Choice::kOnce);
      case kWebKitAlways:
        return ChooseEngine(site_engine::Choice::kAlways);
      case kUseChromium:
        return ChooseEngine(site_engine::Choice::kChromium);
      case kOpenApp:
        InstallOrOpenApp();
        return;
      case kAppInfo:
        ShowPageInfo();
        return;
      case kUninstallApp: {
        const auto id = GetPageAppId(browser_.get(), web_contents()->GetLastCommittedURL(),
                                     web_contents());
        auto* bubble = GetWidget()->widget_delegate()->AsBubbleDialogDelegate();
        views::View* anchor = bubble->GetAnchorView();
        const views::BubbleBorder::Arrow arrow =
            base::i18n::IsRTL()
                ? views::BubbleBorder::horizontal_mirror(bubble->arrow())
                : bubble->arrow();
        BrowserWindowInterface& browser = browser_.get();
        Close();
        if (id) {
          UninstallApp(browser, *id, webapps::WebappUninstallSource::kAppMenu, anchor, arrow);
        }
        return;
      }
    }
  }

  // web_app::WebAppInstallManagerObserver: the tile follows the site as it is
  // installed or uninstalled, from here or anywhere else.
  void OnWebAppInstalledWithOsHooks(const webapps::AppId&) override { UpdateAppTile(); }
  void OnWebAppUninstalled(const webapps::AppId&, webapps::WebappUninstallSource) override {
    UpdateAppTile();
  }
  void OnWebAppInstallManagerDestroyed() override { install_observation_.Reset(); }

  // A page slower than kFeedsWait gets its row in the panel already open.
  void FeedsFound(std::vector<AuxLiveFolders::FoundFeed> feeds) {
    feeds_read_ = true;
    if (!feeds.empty() && web_contents()) {
      feeds_ = std::move(feeds);
      // One feed is followed from here; of several, Settings asks which.
      const bool one = feeds_.size() == 1;
      live_folder_->SetAction(
          l10n_util::GetStringUTF16(one ? IDS_AUX_LIVE_FOLDER_FOLLOW
                                        : IDS_AUX_LIVE_FOLDER_FOLLOW_CHOOSE),
          base::UTF8ToUTF16(one ? feeds_.front().url.spec()
                                : web_contents()->GetLastCommittedURL().spec()));
      live_folder_->SetVisible(true);
      Resize();
    }
    ShowNow();
  }
  void ShowNow() {
    feeds_wait_.Stop();
    if (show_) std::move(show_).Run();
  }
  // In the Space in front, as New Folder makes its folder there.
  void FollowInLiveFolder() {
    auto* live = AuxLiveFolders::For(browser_->GetProfile());
    auto* window = AuxOrganizationWindowController::FromBrowser(&browser_.get());
    if (!live || !window || feeds_.empty() || !web_contents()) return;
    const std::string space = window->ActiveSpaceId();
    const GURL page = web_contents()->GetLastCommittedURL();
    const std::vector<AuxLiveFolders::FoundFeed> feeds = feeds_;
    BrowserWindowInterface& browser = browser_.get();
    Close();
    if (feeds.size() == 1)
      live->Create(browser, space, feeds.front().url);
    else
      OpenAccountRoute(browser, AuxLiveFolders::NewRoute(space, page));
  }

#if BUILDFLAG(IS_MAC)
  void Share() {
    auto* bubble =
        GetWidget() ? GetWidget()->widget_delegate()->AsBubbleDialogDelegate() : nullptr;
    views::View* anchor = bubble ? bubble->GetAnchorView() : nullptr;
    const GURL url = web_contents() ? web_contents()->GetLastCommittedURL() : GURL();
    Close();
    if (anchor && url.is_valid()) {
      ShowAuxSharePicker(*anchor, url);
    }
  }
#endif

  // ---- The extensions: Chromium's toolbar actions, in its own order.

  void AddExtensions() {
    auto* section = AddSection(*this, IDS_AUX_SITE_EXTENSIONS);
    grid_ = section->AddChildView(std::make_unique<TileGrid>());
    auto* container = BrowserView::GetBrowserViewForBrowser(&browser_.get())
                          ->toolbar()->extensions_container();
    toolbar_model_ = container ? container->GetToolbarViewModel() : nullptr;
    if (toolbar_model_) toolbar_model_->AddObserver(this);
    add_ = grid_->AddChildView(std::make_unique<Tile>(
        base::BindRepeating(&SitePanelView::OpenWebStore, base::Unretained(this)),
        l10n_util::GetStringUTF16(IDS_AUX_SITE_ADD_EXTENSION), kTile, kFooterPlusIcon));
    BuildTiles();
  }
  ToolbarActionsModel* ActionsModel() {
    return ToolbarActionsModel::Get(browser_->GetProfile());
  }
  // The extensions as Chromium orders them (aux_extension_tiles.h).
  extension_tiles::Ids ShownOrder() {
    extension_tiles::Ids by_name;
    std::vector<ToolbarActionViewModel*> actions;
    if (toolbar_model_) {
      for (const auto& id : toolbar_model_->GetAllActionIds()) {
        if (id == kAgentExtensionId) continue;
        if (auto* action = toolbar_model_->GetActionModelForId(id)) actions.push_back(action);
      }
    }
    std::ranges::sort(actions, {}, &ToolbarActionViewModel::GetActionName);
    for (auto* action : actions) by_name.push_back(action->GetId());
    auto* model = ActionsModel();
    return extension_tiles::Order(model ? model->pinned_action_ids() : extension_tiles::Ids(),
                                  by_name);
  }
  // Every extension's tile, in order, then the store's; each shows its own
  // icon as the toolbar would, and again whenever it changes.
  void BuildTiles() {
    std::unique_ptr<Tile> add = grid_->RemoveChildViewT(add_.get());
    tiles_.clear();
    icon_updates_.clear();
    grid_->RemoveAllChildViews();
    if (toolbar_model_) {
      for (const auto& id : ShownOrder()) {
        auto* action = toolbar_model_->GetActionModelForId(id);
        if (!action) continue;
        auto* tile = grid_->AddChildView(std::make_unique<Tile>(
            base::BindRepeating(&SitePanelView::RunAction, base::Unretained(this), id),
            action->GetTooltip(web_contents()), kTile));
        tile->SetOwner(this, id);
        tile->GetViewAccessibility().SetName(action->GetAccessibleName(web_contents()));
        ShortcutTip::Get(*tile)->SetKeys(ExtensionKeys(id));
        tile->SetEnabled(action->IsEnabled(web_contents()));
        tile->SetContextMenuCallback(base::BindRepeating(
            &SitePanelView::ShowExtensionContextMenu, base::Unretained(this), id));
        icon_updates_.push_back(action->RegisterIconUpdateObserver(base::BindRepeating(
            &SitePanelView::UpdateIcon, base::Unretained(this), id)));
        tiles_.push_back(tile);
        UpdateIcon(id);
      }
    }
    add_ = grid_->AddChildView(std::move(add));
    UpdateStates();
    Resize();
  }
  // The keys the extension's own button has, from chrome://extensions/shortcuts.
  std::optional<ui::Accelerator> ExtensionKeys(const std::string& id) {
    auto* commands = extensions::CommandService::Get(browser_->GetProfile());
    extensions::Command command;
    for (auto type : {extensions::ActionInfo::Type::kAction, extensions::ActionInfo::Type::kBrowser,
                      extensions::ActionInfo::Type::kPage}) {
      if (commands &&
          commands->GetExtensionActionCommand(id, type, extensions::CommandService::ACTIVE,
                                              &command, nullptr) &&
          !command.accelerator().IsEmpty()) {
        return command.accelerator();
      }
    }
    return std::nullopt;
  }
  Tile* TileFor(const std::string& id) {
    const auto found = std::ranges::find(tiles_, id, &Tile::id);
    return found == tiles_.end() ? nullptr : found->get();
  }
  void UpdateIcon(const std::string& id) {
    auto* action = toolbar_model_ ? toolbar_model_->GetActionModelForId(id) : nullptr;
    // Drawn at the tile's size, as the toolbar draws an action at its button's
    // (ExtensionsToolbarDesktop::GetExtensionIcon): the 16 icon in the middle
    // of a 28 area, and its badge, 14 high, on that area's bottom edge (in its
    // right corner unless wide), over only the icon's lower part.
    // Its tip says what it can do on this page, as the toolbar button's
    // tooltip does ("Has access to this site"), and follows it as it changes.
    if (auto* tile = TileFor(id); tile && action) {
      tile->SetImage(action->GetIcon(web_contents(), gfx::Size(kTile, kTile)));
      ShortcutTip::Get(*tile)->SetLabel(action->GetTooltip(web_contents()));
    }
  }
  void UpdateStates() {
    if (!toolbar_model_) return;
    auto* model = ActionsModel();
    auto* panels = SidePanelUI::From(&browser_.get());
    for (Tile* tile : tiles_) {
      auto* action = toolbar_model_->GetActionModelForId(tile->id());
      const bool panel = panels && panels->IsSidePanelEntryShowing(
          SidePanelEntryKey(SidePanelEntryId::kExtension, tile->id()));
      tile->SetState(model && model->IsActionPinned(tile->id()),
                     panel || (action && action->IsShowingPopup()));
    }
  }

  void RunAction(const std::string& id) {
    auto* action = toolbar_model_ ? toolbar_model_->GetActionModelForId(id) : nullptr;
    Close();
    // Its popup, its side panel or its click, as its toolbar button would.
    if (action)
      action->ExecuteUserAction(ToolbarActionViewModel::InvocationSource::kToolbarButton);
  }

  void OpenWebStore() {
    Close();
    browser_->OpenGURL(extension_urls::GetWebstoreLaunchURL(),
                       WindowOpenDisposition::kNewForegroundTab);
  }

  // Where the tiles stand while one is carried: its drop as it would land.
  extension_tiles::Ids PreviewOrder(const std::string& dragged, size_t slot) {
    if (extension_tiles::Ids shown = ShownOrder(); IndexOf(shown, dragged) == slot)
      return shown;
    auto* model = ActionsModel();
    const extension_tiles::Ids pinned = extension_tiles::PinnedAfterDrop(
        model ? model->pinned_action_ids() : extension_tiles::Ids(), dragged, slot);
    extension_tiles::Ids by_name = ShownOrder();
    std::ranges::sort(by_name, {}, [this](const std::string& id) {
      auto* action = toolbar_model_->GetActionModelForId(id);
      return action ? action->GetActionName() : std::u16string();
    });
    return extension_tiles::Order(pinned, by_name);
  }
  size_t IndexOf(const extension_tiles::Ids& order, const std::string& id) {
    return static_cast<size_t>(std::ranges::find(order, id) - order.begin());
  }
  // Each tile slides to its place in `order`, the carried one excepted.
  void Reflow(const extension_tiles::Ids& order, const Tile* carried) {
    for (Tile* tile : tiles_) {
      if (tile == carried) continue;
      const gfx::Point target =
          grid_->GetMirroredRect(
                   gfx::Rect(TileGrid::SlotOrigin(IndexOf(order, tile->id())),
                             gfx::Size(kTile, kTile)))
              .origin();
      const gfx::Vector2d offset = target - tile->GetMirroredBounds().origin();
      gfx::Transform transform;
      transform.Translate(offset.x(), offset.y());
      if (tile->layer()->GetTargetTransform() == transform) continue;
      std::optional<ui::ScopedLayerAnimationSettings> settings;
      if (gfx::Animation::ShouldRenderRichAnimation()) {
        settings.emplace(tile->layer()->GetAnimator());
        settings->SetTransitionDuration(kReflow);
        settings->SetTweenType(gfx::Tween::FAST_OUT_SLOW_IN);
        settings->SetPreemptionStrategy(ui::LayerAnimator::IMMEDIATELY_ANIMATE_TO_NEW_TARGET);
      }
      tile->layer()->SetTransform(transform);
    }
  }
  // TileOwner:
  bool TileDragged(Tile& tile, const gfx::Point& screen) override {
    if (settle_.is_animating()) return false;
    gfx::Point at = screen;
    views::View::ConvertPointFromScreen(grid_, &at);
    const gfx::Point tile_origin = tile.GetMirroredBounds().origin();
    if (!carried_) {
      carried_ = &tile;
      grab_ = at - tile_origin;
      tile.layer()->GetAnimator()->StopAnimating();
      tile.layer()->parent()->StackAtTop(tile.layer());
      tile.SetLifted(true);
    }
    // The carried tile follows the pointer, lifted.
    const gfx::Point origin = at - grab_;
    gfx::Transform transform;
    transform.Translate((origin - tile_origin).x(), (origin - tile_origin).y());
    transform.Translate(kTile / 2.f, kTile / 2.f);
    transform.Scale(kLift, kLift);
    transform.Translate(-kTile / 2.f, -kTile / 2.f);
    tile.layer()->SetTransform(transform);
    const gfx::Point center = origin + gfx::Vector2d(kTile / 2, kTile / 2);
    drop_slot_ = extension_tiles::SlotAt(grid_->GetMirroredXInView(center.x()),
                                         center.y(), kColumns, kTile, kGap,
                                         tiles_.size());
    Reflow(PreviewOrder(tile.id(), drop_slot_), &tile);
    return true;
  }
  bool TileReleased(Tile& tile) override {
    if (carried_ != &tile) return false;
    carried_ = nullptr;
    tile.SetLifted(false);
    PostCommit(tile.id(), drop_slot_, false);
    return true;
  }
  void TileMoved(Tile& tile, int by) override {
    const auto order = ShownOrder();
    const size_t at = IndexOf(order, tile.id());
    if ((by < 0 && at == 0) || at + by >= order.size()) return;
    PostCommit(tile.id(), at + by, true);
  }
  // The tiles are made again once the order is saved, so the tile whose event
  // this is must outlive it: the save runs after the event.
  void PostCommit(std::string id, size_t slot, bool focus) {
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(
                       [](base::WeakPtr<SitePanelView> panel, std::string id, size_t slot,
                          bool focus) {
                         if (!panel) return;
                         panel->Commit(id, slot);
                         if (Tile* moved = focus ? panel->TileFor(id) : nullptr)
                           moved->RequestFocus();
                       },
                       weak_.GetWeakPtr(), std::move(id), slot, focus));
  }
  // Saves the new order in Chromium's extensions model, lays the tiles out in
  // it and lets each spring from where it showed into its place.
  void Commit(std::string id, size_t slot) {
    std::map<std::string, gfx::PointF> shown;
    for (Tile* tile : tiles_)
      shown[tile->id()] = tile->layer()->transform().MapPoint(gfx::PointF()) +
                          tile->GetMirroredBounds().origin().OffsetFromOrigin();
    // Put back where it was, nothing changes: not even a pin.
    auto* model = IndexOf(ShownOrder(), id) == slot ? nullptr : ActionsModel();
    if (model) {
      const extension_tiles::Ids pinned =
          extension_tiles::PinnedAfterDrop(model->pinned_action_ids(), id, slot);
      const bool pin = std::ranges::find(pinned, id) != pinned.end();
      committing_ = true;
      if (model->IsActionPinned(id) != pin) model->SetActionVisibility(id, pin);
      if (pin) model->MovePinnedAction(id, IndexOf(pinned, id));
      committing_ = false;
    }
    BuildTiles();
    grid_->DeprecatedLayoutImmediately();
    settle_from_.clear();
    for (Tile* tile : tiles_) {
      const auto was = shown.find(tile->id());
      if (was == shown.end()) continue;
      settle_from_[tile->id()] =
          was->second - gfx::PointF(tile->GetMirroredBounds().origin());
    }
    settled_id_ = id;
    if (gfx::Animation::ShouldRenderRichAnimation()) {
      settle_.SetDuration(kSettle);
      settle_.Start();
    } else {
      AnimationEnded(&settle_);
    }
  }
  // gfx::AnimationDelegate: the spring into place.
  void AnimationProgressed(const gfx::Animation*) override {
    const double left = 1 - Spring(settle_.GetCurrentValue());
    for (Tile* tile : tiles_) {
      const auto from = settle_from_.find(tile->id());
      if (from == settle_from_.end()) continue;
      gfx::Transform transform;
      transform.Translate(from->second.x() * left, from->second.y() * left);
      if (tile->id() == settled_id_) {
        // The carried tile comes down from its lift as it lands.
        const float scale = 1 + (kLift - 1) * static_cast<float>(std::max(0.0, left));
        transform.Translate(kTile / 2.f, kTile / 2.f);
        transform.Scale(scale, scale);
        transform.Translate(-kTile / 2.f, -kTile / 2.f);
      }
      tile->layer()->SetTransform(transform);
    }
  }
  void AnimationEnded(const gfx::Animation*) override {
    for (Tile* tile : tiles_) tile->layer()->SetTransform(gfx::Transform());
    settle_from_.clear();
  }

  void ShowExtensionContextMenu(const std::string& id,
                                const gfx::Point& point,
                                ui::mojom::MenuSourceType source) {
    auto* action = toolbar_model_ ? toolbar_model_->GetActionModelForId(id) : nullptr;
    extension_context_menu_.Show(GetWidget(), action, point, source);
  }

  // ExtensionsToolbarViewModel::Observer: the panel follows the extensions as
  // they come, go, change or are pinned elsewhere.
  void OnActionsInitialized() override { Rebuild(); }
  void OnActionAdded(const ToolbarActionsModel::ActionId&) override { Rebuild(); }
  void OnActionRemoved(const ToolbarActionsModel::ActionId& id) override {
    extension_context_menu_.OnActionRemoved(id);
    Rebuild();
  }
  void OnActionUpdated(const ToolbarActionsModel::ActionId& id) override {
    UpdateIcon(id);
    UpdateStates();
  }
  void OnPinnedActionsChanged() override { Rebuild(); }
  void OnActiveWebContentsChanged(bool, content::WebContents*) override { UpdateStates(); }
  void Rebuild() {
    // Its own save rebuilds once it is done; a carried tile keeps the grid.
    if (committing_ || carried_ || settle_.is_animating()) return;
    BuildTiles();
  }

  void ShowPageInfo() {
    auto show = show_page_info_;
    Close();
    show.Run();
  }

  // PageInfoUI:
  void SetPermissionInfo(const PermissionInfoList& permissions,
                         ChosenObjectInfoList) override {
    permissions_->RemoveAllChildViews();
    // Only what this site has been given or refused; defaults are noise here.
    bool any = false;
    for (const auto& permission : permissions) {
      if (!permission.setting)
        continue;
      any = true;
      auto* row = permissions_->AddChildView(std::make_unique<views::View>());
      // On the tiles' grid: the icon in a tile's width, the name from where a
      // tile's would start.
      auto* layout = row->SetLayoutManager(std::make_unique<views::BoxLayout>(
          views::BoxLayout::Orientation::kHorizontal, gfx::Insets::VH(4, 0), 8));
      layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
      auto* icon = row->AddChildView(std::make_unique<views::ImageView>(
          PageInfoViewFactory::GetPermissionIcon(permission)));
      icon->SetPreferredSize(gfx::Size(kIconSize, kIconSize));
      auto* name = row->AddChildView(std::make_unique<views::Label>(
          PageInfoUI::PermissionTypeToUIString(permission.type)));
      name->SetSubpixelRenderingEnabled(false);
      name->SetHorizontalAlignment(gfx::ALIGN_LEFT);
      layout->SetFlexForView(name, 1);
      auto* state = row->AddChildView(std::make_unique<views::Label>(
          PageInfoUI::PermissionStateToUIString(&ui_delegate_, permission)));
      state->SetSubpixelRenderingEnabled(false);
      state->SetTextStyle(views::style::STYLE_SECONDARY);
    }
    settings_->SetVisible(any);
    Resize();
  }

  void SetIdentityInfo(const IdentityInfo& info) override {
    // Aux's own pages and chrome:// have no connection to speak of.
    const bool page = web_contents()->GetLastCommittedURL().SchemeIsHTTPOrHTTPS();
    footer_->SetConnection(page ? std::optional<bool>(GetSecurityDescription(info)->summary_style ==
                                                      SecuritySummaryColor::GREEN)
                                : std::nullopt);
    Resize();
  }

  // WebContentsObserver:
  void WebContentsDestroyed() override { Close(); }
  void PrimaryPageChanged(content::Page&) override { Close(); }

  void Resize() {
    if (auto* widget = GetWidget())
      widget->widget_delegate()->AsBubbleDialogDelegate()->SizeToContents();
  }

  const raw_ref<BrowserWindowInterface> browser_;
  base::RepeatingClosure show_page_info_;
  ChromePageInfoUiDelegate ui_delegate_;
  PageInfo presenter_;
  raw_ptr<Tile> app_tile_ = nullptr;
  raw_ptr<Tile> bookmark_tile_ = nullptr;
  base::ScopedObservation<bookmarks::BookmarkModel, bookmarks::BookmarkModelObserver>
      bookmark_observation_{this};
  ui::SimpleMenuModel app_menu_{this};
  base::ScopedObservation<web_app::WebAppInstallManager, web_app::WebAppInstallManagerObserver>
      install_observation_{this};
  raw_ptr<views::View> settings_ = nullptr;
  raw_ptr<views::View> permissions_ = nullptr;
  raw_ptr<FooterRow> footer_ = nullptr;
  raw_ptr<SiteActionRow> engine_row_ = nullptr;
  url::Origin engine_site_;
  ui::SimpleMenuModel engine_menu_{this};
  std::unique_ptr<views::MenuRunner> engine_runner_;
  raw_ptr<SiteActionRow> live_folder_ = nullptr;
  std::vector<AuxLiveFolders::FoundFeed> feeds_;
  bool feeds_read_ = true;
  base::OnceClosure show_;
  base::OneShotTimer feeds_wait_;
  raw_ptr<views::View> grid_ = nullptr;
  raw_ptr<ExtensionsToolbarViewModel> toolbar_model_ = nullptr;
  raw_ptr<Tile> add_ = nullptr;
  std::vector<raw_ptr<Tile>> tiles_;
  std::vector<base::CallbackListSubscription> icon_updates_;
  ExtensionActionContextMenuRunner extension_context_menu_;
  raw_ptr<Tile> carried_ = nullptr;
  gfx::Vector2d grab_;
  size_t drop_slot_ = 0;
  bool committing_ = false;
  gfx::LinearAnimation settle_{this};
  std::map<std::string, gfx::Vector2dF> settle_from_;
  std::string settled_id_;
  base::WeakPtrFactory<SitePanelView> weak_{this};
};
BEGIN_METADATA(SitePanelView)
END_METADATA

}  // namespace

ExtensionActionContextMenuRunner::ExtensionActionContextMenuRunner() = default;
ExtensionActionContextMenuRunner::~ExtensionActionContextMenuRunner() {
  Close();
}

bool ExtensionActionContextMenuRunner::Show(views::Widget* widget,
                                            ToolbarActionViewModel* action,
                                            const gfx::Point& point,
                                            ui::mojom::MenuSourceType source,
                                            int32_t run_types) {
  // Release any previous MenuRunner BEFORE asking the action model for a fresh
  // ExtensionContextMenuModel, because GetContextMenu() destroys and replaces
  // the model's previous menu instance on every call.
  Close();
  if (!widget || !action) {
    return false;
  }
  ui::MenuModel* menu = action->GetContextMenu(
      extensions::ExtensionContextMenuModel::ContextMenuSource::kToolbarAction);
  if (!menu) {
    return false;
  }
  action_id_ = action->GetId();
  const int32_t flags =
      run_types ? run_types
                : (views::MenuRunner::HAS_MNEMONICS |
                   views::MenuRunner::CONTEXT_MENU);
  runner_ = std::make_unique<views::MenuRunner>(
      menu, flags,
      base::BindRepeating(&ExtensionActionContextMenuRunner::OnClosed,
                          weak_factory_.GetWeakPtr()));
  runner_->RunMenuAt(widget, nullptr, gfx::Rect(point, gfx::Size()),
                     views::MenuAnchorPosition::kTopLeft, source);
  return true;
}

void ExtensionActionContextMenuRunner::OnActionRemoved(
    const std::string& action_id) {
  if (action_id_ == action_id) {
    Close();
  }
}

void ExtensionActionContextMenuRunner::Close() {
  action_id_.clear();
  runner_.reset();
}

bool ExtensionActionContextMenuRunner::IsRunning() const {
  return runner_ && runner_->IsRunning();
}

void ExtensionActionContextMenuRunner::OnClosed() {
  Close();
}

class SiteBubble final : public views::BubbleDialogDelegate {
 public:
  SiteBubble(views::View& anchor, bool sidebar)
      : views::BubbleDialogDelegate(&anchor, sidebar ? views::BubbleBorder::TOP_LEFT
                                                     : views::BubbleBorder::TOP_RIGHT),
        sidebar_(sidebar) {}
  gfx::Rect GetAnchorRect() const override {
    gfx::Rect bounds = views::BubbleDialogDelegate::GetAnchorRect();
    if (!sidebar_) return bounds;
    const auto center = bounds.CenterPoint();
    // The first row's 10-point inset precedes a 16-point glyph.
    return gfx::Rect(center.x() - kInset - 10 - kIconSize / 2,
                     center.y() - kInset - kTile / 2 - 1, 1, 1);
  }
 private:
  const bool sidebar_;
};

views::Widget* ShowAuxSitePanel(BrowserWindowInterface& browser, content::WebContents& contents,
                                views::View& anchor,
                                base::RepeatingClosure show_page_info,
                                bool sidebar) {
  auto panel = std::make_unique<SitePanelView>(browser, contents, std::move(show_page_info));
  auto bubble = std::make_unique<SiteBubble>(anchor, sidebar);
  bubble->SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
  bubble->SetShowCloseButton(false);
  bubble->set_margins(gfx::Insets(kInset));
  bubble->set_fixed_width(kContentWidth + 2 * kInset);
  // The panel overlaps the page when the anchor lives in the sidebar.
  bubble->SetBackgroundColor(ui::kColorToastBackground);
  // A plain bubble: its widget is the popup surface (aux_popup_surface.h),
  // with the popover's corner in the current style.
  bubble->set_corner_radius(frame_metrics::PopoverRadius());
  // Focus stays on the panel; Tab reaches the tiles, and a ring shows then.
  bubble->SetInitiallyFocusedView(nullptr);
  SitePanelView& view = *bubble->SetContentsView(std::move(panel));
  auto* widget = CreateAuxBubble(std::move(bubble));
  // Feed discovery can finish after a tab or orientation switch. Discard
  // a stale panel instead of showing controls for the previous page.
  view.ShowWhenRead(base::BindOnce(
      [](base::WeakPtr<views::Widget> widget,
         base::WeakPtr<BrowserWindowInterface> browser,
         base::WeakPtr<content::WebContents> page) {
        if (!widget || widget->IsClosed()) {
          return;
        }
        auto* tab = browser ? browser->GetActiveTabInterface() : nullptr;
        auto* bubble = widget->widget_delegate()->AsBubbleDialogDelegate();
        auto* anchor = bubble ? bubble->GetAnchorView() : nullptr;
        if (!tab || !page || tab->GetContents() != page.get() ||
            !anchor || !anchor->IsDrawn() || anchor->GetVisibleBounds().IsEmpty()) {
          widget->Close();
          return;
        }
        widget->Show();
      },
      widget->GetWeakPtr(), browser.GetWeakPtr(), contents.GetWeakPtr()));
  return widget;
}
}  // namespace aux
