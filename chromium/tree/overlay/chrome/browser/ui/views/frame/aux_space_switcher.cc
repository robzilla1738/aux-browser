// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_space_switcher.h"

#include <algorithm>
#include <utility>

#include "base/functional/bind.h"
#include "base/location.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/aux/organization/organization_model.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_emoji_picker.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_shared_collections.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_view.h"
#include "chrome/browser/ui/views/frame/aux_space_glyph.h"
#include "chrome/browser/ui/views/frame/aux_space_menu.h"
#include "chrome/browser/ui/views/frame/aux_vertical_sidebar_profile_button.h"
#include "chrome/grit/generated_resources.h"
#include "components/vector_icons/vector_icons.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/color/color_provider_key.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/image/canvas_image_source.h"
#include "ui/gfx/paint_vector_icon.h"
#include "ui/base/models/image_model.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/animation/ink_drop.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {
// The footer's and the navigation buttons' size and corner, so the row reads as one.
constexpr int kSize = 28;
constexpr float kRadius = 10;
constexpr int kMark = 16;
constexpr int kDot = 8;
constexpr int kChevron = 13;

bool Dark(const views::View& view) {
  return view.GetWidget() &&
         view.GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
}

class DotImage final : public gfx::CanvasImageSource {
 public:
  DotImage(SkColor color, int size) : gfx::CanvasImageSource(gfx::Size(size, size)), color_(color) {}
  void Draw(gfx::Canvas* canvas) override {
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(color_);
    canvas->DrawCircle(gfx::PointF(size().width() / 2.f, size().height() / 2.f),
                       std::min(kDot, size().width()) / 2.f, flags);
  }

 private:
  const SkColor color_;
};
}  // namespace

gfx::ImageSkia SpaceMarkImage(const std::string& icon, std::optional<SkColor> color,
                              SkColor ink, int size) {
  if (!icon.empty() && !IsAuxPlaceholderSpaceIcon(icon)) {
    if (const SpaceGlyph* glyph = SpaceGlyphOf(icon)) return SpaceGlyphImage(*glyph, size, ink);
    return SpaceEmojiImage(icon, size);
  }
  return gfx::CanvasImageSource::MakeImageSkia<DotImage>(color.value_or(ink), size);
}

AuxSpaceSwitcher::AuxSpaceSwitcher(BrowserWindowInterface& browser, Style style)
    : views::Button(base::BindRepeating(&AuxSpaceSwitcher::Toggle, base::Unretained(this))),
      browser_(browser.GetWeakPtr()) {
  if (style == Style::kName) {
    // Quiet, like a section title: the name in the secondary ink, then a chevron.
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets::VH(0, 6), 4));
    layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
    private_icon_ = AddChildView(std::make_unique<views::ImageView>());
    private_icon_->SetCanProcessEventsWithinSubtree(false);
    private_icon_->SetVisible(false);
    name_ = AddChildView(std::make_unique<views::Label>());
    name_->SetFontList(name_->font_list().Derive(14 - name_->font_list().GetFontSize(),
                                                 gfx::Font::NORMAL, gfx::Font::Weight::MEDIUM));
    name_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    name_->SetElideBehavior(gfx::ELIDE_TAIL);
    name_->SetAutoColorReadabilityEnabled(false);
    name_->SetSubpixelRenderingEnabled(false);
    name_->SetCanProcessEventsWithinSubtree(false);
    layout->SetFlexForView(name_, 1);
    // Shared Collections: a link mark after the name of a shared or followed Space.
    collection_ = AddChildView(std::make_unique<views::ImageView>());
    collection_->SetCanProcessEventsWithinSubtree(false);
    collection_->SetVisible(false);
    chevron_ = AddChildView(std::make_unique<views::ImageView>());
    chevron_->SetCanProcessEventsWithinSubtree(false);
  }
  views::InkDrop::Get(this)->SetMode(views::InkDropHost::InkDropMode::OFF);
  SetAnimateOnStateChange(false);
  views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(), kRadius);
  set_context_menu_controller(this);
  GetViewAccessibility().SetHasPopup(ax::mojom::HasPopup::kMenu);
  // A browser feature: the same controller outlives same-window profile
  // switches, and its window state changes with every Space switch.
  if (auto* window = AuxOrganizationWindowController::FromBrowser(&browser))
    window_changes_ = window->ObserveWindowState(
        base::BindRepeating(&AuxSpaceSwitcher::QueueRefresh, weak_.GetWeakPtr()));
  directory_ = organization::ObserveSpaceDirectory(
      base::BindRepeating(&AuxSpaceSwitcher::QueueRefresh, weak_.GetWeakPtr()));
  Bind();
  QueueRefresh();
}

AuxSpaceSwitcher::~AuxSpaceSwitcher() = default;

void AuxSpaceSwitcher::Bind() {
  // Binds to the window's profile, which a same-window switch changes.
  ready_ = {};
  changes_ = {};
  collections_ = {};
  if (!browser_) return;
  bound_profile_ = browser_->GetProfile()->GetWeakPtr();
  if (auto* shared = collection_ ? AuxSharedCollections::For(browser_->GetProfile()) : nullptr)
    collections_ = shared->Observe(
        base::BindRepeating(&AuxSpaceSwitcher::QueueRefresh, weak_.GetWeakPtr()));
  if (auto* owner = organization::OrganizationProfileServiceFactory::GetForProfile(
          browser_->GetProfile())) {
    // Once ready, its model has the Space changes to follow.
    ready_ = owner->ObserveReady(base::BindRepeating(
        [](base::WeakPtr<AuxSpaceSwitcher> button) {
          if (!button) return;
          // Replacing this subscription inside Notify would append another
          // callback to the same iteration. Rebind on the posted refresh.
          button->bound_profile_.reset();
          button->QueueRefresh();
        },
        weak_.GetWeakPtr()));
    if (owner->model())
      changes_ = owner->model()->Observe(base::BindRepeating(
          [](base::WeakPtr<AuxSpaceSwitcher> button, const organization::Delta& delta) {
            if (button && (!delta.changed_spaces.empty() || delta.sections_changed))
              button->QueueRefresh();
          },
          weak_.GetWeakPtr()));
  }
}

void AuxSpaceSwitcher::QueueRefresh() {
  // Posted: a Space switch notifies from inside the commit that made it.
  if (refresh_queued_) return;
  refresh_queued_ = true;
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(
                     [](base::WeakPtr<AuxSpaceSwitcher> button) {
                       if (button) button->Refresh();
                     },
                     weak_.GetWeakPtr()));
}

bool AuxSpaceSwitcher::IsPrivateMode() const {
  Profile* const profile = browser_ ? browser_->GetProfile() : nullptr;
  return profile &&
         (profile->IsIncognitoProfile() || profile->IsGuestSession());
}

int AuxSpaceSwitcher::PrivateFullNameWidth() const {
  // Horizontal BoxLayout insets (6 + 6) + spacing (4) + full label + chevron.
  return 12 + 4 + name_->GetPreferredSize({}).width() +
         chevron_->GetPreferredSize({}).width();
}

int AuxSpaceSwitcher::PrivateCompactIconWidth() const {
  // Horizontal BoxLayout insets (6 + 6) + spacing (4) + icon + chevron.
  return 12 + 4 + kMark + chevron_->GetPreferredSize({}).width();
}

void AuxSpaceSwitcher::Refresh() {
  refresh_queued_ = false;
  if (browser_ && bound_profile_.get() != browser_->GetProfile()) Bind();
  Profile* const profile = browser_ ? browser_->GetProfile() : nullptr;
  if (IsPrivateMode()) {
    const bool incognito = profile->IsIncognitoProfile();
    const std::u16string label = l10n_util::GetStringUTF16(
        incognito ? IDS_INCOGNITO_PROFILE_MENU_TITLE : IDS_GUEST_PROFILE_NAME);
    const std::u16string tooltip = l10n_util::GetStringUTF16(
        incognito ? IDS_AVATAR_BUTTON_INCOGNITO_TOOLTIP : IDS_AVATAR_BUTTON_GUEST_TOOLTIP);
    space_.reset();
    color_.reset();
    mark_ = gfx::ImageSkia();
    SetTooltipText(tooltip);
    GetViewAccessibility().SetName(tooltip);
    if (private_icon_ && GetColorProvider()) {
      const SkColor ink =
          SidebarInk(*this, Dark(*this) ? SkColor(0x99fafafa) : SkColor(0x990a0a0a));
      private_icon_->SetImage(ui::ImageModel::FromVectorIcon(
          SidebarProfileVectorIcon(incognito ? SidebarProfileGlyph::kIncognito
                                             : SidebarProfileGlyph::kGuest),
          ink, kMark));
    }
    if (name_ && name_->GetText() != label) {
      name_->SetText(label);
    }
    PreferredSizeChanged();
    InvalidateLayout();
    UpdateCollectionMark();
    SchedulePaint();
    return;
  }
  if (private_icon_ && private_icon_->GetVisible()) {
    private_icon_->SetVisible(false);
    PreferredSizeChanged();
  }
  if (name_ && !name_->GetVisible()) {
    name_->SetVisible(true);
    PreferredSizeChanged();
  }
  auto* window = browser_ ? AuxOrganizationWindowController::FromBrowser(browser_.get()) : nullptr;
  std::optional<organization::DirectorySpace> space;
  std::vector<organization::DirectorySpace> directory;
  if (window) {
    const std::string group =
        organization::GroupOf(browser_->GetProfile()->GetOriginalProfile()->GetPath());
    const std::string active = window->ActiveSpaceId();
    directory = organization::ReadSpaceDirectory();
    for (const auto& entry : directory) {
      if (entry.group == group && entry.id == active) {
        space = entry;
        break;
      }
    }
  }
  const std::u16string name = space ? base::UTF8ToUTF16(space->name) : std::u16string();
  const std::u16string tooltip =
      name.empty() ? l10n_util::GetStringUTF16(IDS_AUX_SPACES)
                   : organization::SpaceSignInTooltip(directory, *space);
  const auto color = space ? aux_theme::SpaceColor(browser_->GetProfile(), space->id) : std::nullopt;
  if (space == space_ && color == color_ && tooltip == GetTooltipText() && !mark_.isNull())
    return;
  space_ = std::move(space);
  color_ = color;
  mark_ = gfx::ImageSkia();
  SetTooltipText(tooltip);
  GetViewAccessibility().SetName(tooltip);
  if (name_) {
    name_->SetText(name.empty() ? l10n_util::GetStringUTF16(IDS_AUX_SPACES) : name);
    PreferredSizeChanged();
  }
  UpdateCollectionMark();
  SchedulePaint();
}

void AuxSpaceSwitcher::UpdateCollectionMark() {
  if (!collection_) return;
  using Mark = AuxSharedCollections::Mark;
  const auto* shared = browser_ ? AuxSharedCollections::For(browser_->GetProfile()) : nullptr;
  const Mark mark = shared && space_ ? shared->MarkFor(AuxSharedCollections::Kind::kSpace, space_->id)
                                     : Mark::kNone;
  if (mark == Mark::kNone) {
    GetViewAccessibility().RemoveDescription();
  } else {
    const std::u16string label = l10n_util::GetStringUTF16(
        mark == Mark::kShared ? IDS_AUX_COLLECTION_SHARED : IDS_AUX_COLLECTION_FOLLOWING);
    collection_->GetViewAccessibility().SetName(label);
    GetViewAccessibility().SetDescription(label);
    // In the name's own ink, as tall as its letters.
    if (GetColorProvider())
      collection_->SetImage(ui::ImageModel::FromVectorIcon(
          vector_icons::kLinkIcon,
          SidebarInk(*this, Dark(*this) ? SkColor(0x99fafafa) : SkColor(0x990a0a0a)),
          name_->font_list().GetFontSize()));
  }
  if (collection_->GetVisible() != (mark != Mark::kNone)) {
    collection_->SetVisible(mark != Mark::kNone);
    PreferredSizeChanged();
  }
}

void AuxSpaceSwitcher::AddedToWidget() {
  views::Button::AddedToWidget();
  QueueRefresh();
}

void AuxSpaceSwitcher::OnThemeChanged() {
  views::Button::OnThemeChanged();
  // A Space's color comes from its theme, and the glyph from the ink.
  mark_ = gfx::ImageSkia();
  if (name_) {
    const SkColor ink = SidebarInk(*this, Dark(*this) ? SkColor(0x99fafafa) : SkColor(0x990a0a0a));
    name_->SetEnabledColor(ink);
    chevron_->SetImage(
        ui::ImageModel::FromVectorIcon(vector_icons::kKeyboardArrowDownIcon, ink, kChevron));
    if (private_icon_ && IsPrivateMode()) {
      private_icon_->SetImage(ui::ImageModel::FromVectorIcon(
          SidebarProfileVectorIcon(browser_->GetProfile()->IsIncognitoProfile()
                                       ? SidebarProfileGlyph::kIncognito
                                       : SidebarProfileGlyph::kGuest),
          ink, kMark));
    }
  }
  QueueRefresh();
}

void AuxSpaceSwitcher::StateChanged(ButtonState old_state) {
  views::Button::StateChanged(old_state);
  SchedulePaint();
}

void AuxSpaceSwitcher::Layout(PassKey) {
  if (name_ && IsPrivateMode()) {
    // Show the full localized label ("Incognito"/"Guest") when it fits without
    // eliding; otherwise switch cleanly to the icon + chevron so no locale
    // ever truncates to "Inc..." in the narrow sidebar caption slot.
    const bool show_name = width() >= PrivateFullNameWidth();
    name_->SetVisible(show_name);
    if (private_icon_) {
      private_icon_->SetVisible(!show_name);
    }
  }
  LayoutSuperclass<views::Button>(this);
}

gfx::Size AuxSpaceSwitcher::CalculatePreferredSize(const views::SizeBounds& available) const {
  if (!name_) {
    return gfx::Size(kSize, kSize);
  }
  if (IsPrivateMode()) {
    const int full = PrivateFullNameWidth();
    if (available.width().is_bounded() && available.width().value() < full) {
      return gfx::Size(PrivateCompactIconWidth(), kSize);
    }
    return gfx::Size(full, kSize);
  }
  const int natural = views::Button::CalculatePreferredSize({}).width();
  const int width = available.width().is_bounded()
                        ? std::min(natural, available.width().value())
                        : natural;
  return gfx::Size(width, kSize);
}

void AuxSpaceSwitcher::PaintButtonContents(gfx::Canvas* canvas) {
  if (!GetColorProvider()) return;
  const bool dark = Dark(*this);
  if (!PopupHoverSuppressed(*this) &&
      (GetState() == STATE_HOVERED || GetState() == STATE_PRESSED)) {
    cc::PaintFlags fill;
    fill.setAntiAlias(true);
    fill.setColor(SidebarInk(*this, GetState() == STATE_PRESSED
                                        ? (dark ? 0x26fafafau : 0x1a0a0a0au)
                                        : (dark ? 0x14fafafau : 0x140a0a0au)));
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), kRadius, fill);
  }
  if (name_) return;
  if (mark_.isNull()) {
    const SkColor ink = SidebarInk(*this, dark ? SkColor(0xe6fafafa) : SkColor(0xe60a0a0a));
    Profile* const profile = browser_ ? browser_->GetProfile() : nullptr;
    if (profile && (profile->IsIncognitoProfile() || profile->IsGuestSession())) {
      mark_ = gfx::CreateVectorIcon(
          SidebarProfileVectorIcon(profile->IsIncognitoProfile()
                                       ? SidebarProfileGlyph::kIncognito
                                       : SidebarProfileGlyph::kGuest),
          kMark, ink);
    } else {
      // A Space color too close to the sidebar's own shade reads in the ink instead.
      std::optional<SkColor> color = color_;
      if (color && color_utils::GetContrastRatio(
                       *color, GetColorProvider()->GetColor(ui::kColorFrameActive)) < 1.8f)
        color.reset();
      mark_ = SpaceMarkImage(space_ ? space_->icon : std::string(), color, ink, kMark);
    }
  }
  canvas->DrawImageInt(mark_, (width() - mark_.width()) / 2, (height() - mark_.height()) / 2);
}

void AuxSpaceSwitcher::Toggle() {
  // A pointer's press while the list is open never gets here: SetPopupToggle
  // takes it and closes the list. On the keyboard, Space opens the list and
  // focus moves into it, so Escape closes it, as upstream's menus do; a key
  // press doesn't reach this button while the list is open. Anything else that
  // presses the button while the list is still there, as an accessibility press
  // can, only closes it.
  if (switcher_ && !switcher_->IsClosed()) {
    switcher_->Close();
    return;
  }
  if (!browser_) return;
  switcher_ = ShowAuxSpaceSwitcher(
      browser_.get(), this,
      base::BindOnce(
          [](base::WeakPtr<AuxSpaceSwitcher> button) {
            if (button) button->SchedulePaint();
          },
          weak_.GetWeakPtr()));
  if (switcher_) SetPopupToggle(*this, *switcher_);
  SchedulePaint();
}

void AuxSpaceSwitcher::ShowContextMenuForViewImpl(views::View* source, const gfx::Point& point,
                                                  ui::mojom::MenuSourceType source_type) {
  if (!browser_ || !space_) return;
  menu_ = std::make_unique<AuxSpaceMenu>(*browser_, *this, space_->id);
  menu_->RunAt(point, source_type);
}

void AuxSpaceSwitcher::RunSpaceCommand(SpaceCommand command, const std::string& group,
                                       const std::string& id) {
  if (!browser_) return;
  switch (command) {
    case SpaceCommand::kTheme: EditAuxSpaceTheme(*browser_, *this, id); break;
    case SpaceCommand::kIcon: ChangeAuxSpaceIcon(*browser_, *this, id); break;
    case SpaceCommand::kRename: RenameAuxSpace(*browser_, *this, id); break;
    case SpaceCommand::kOpen: OpenSpace(*browser_, group, id); break;
    case SpaceCommand::kDelete: DeleteAuxSpaceInGroup(*browser_, group, id); break;
  }
}

BEGIN_METADATA(AuxSpaceSwitcher)
END_METADATA
}  // namespace aux
