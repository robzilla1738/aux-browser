// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/frame/aux_tab_switcher.h"
#include "chrome/browser/ui/views/frame/aux_display_clock.h"

#include <algorithm>
#include <limits>
#include <map>
#include <memory>
#include <optional>
#include <utility>
#include <vector>

#include "base/callback_list.h"
#include "base/containers/span.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/i18n/rtl.h"
#include "base/logging.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/scoped_observation.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/cancelable_task_tracker.h"
#include "base/task/sequenced_task_runner.h"
#include "cc/paint/paint_flags.h"
#include "cc/paint/paint_image.h"
#include "chrome/app/vector_icons/vector_icons.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/favicon/favicon_service_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/aux_pinned_tab_entry_identity.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "chrome/browser/ui/thumbnails/thumbnail_tab_helper.h"
#include "chrome/browser/ui/views/frame/aux_command_bar_surface.h"
#include "chrome/browser/ui/views/frame/aux_organization_ui_commands.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_tab_pictures.h"
#include "chrome/browser/ui/views/theme_copying_widget.h"
#include "chrome/grit/generated_resources.h"
#include "components/favicon/content/content_favicon_driver.h"
#include "components/favicon/core/favicon_service.h"
#include "components/favicon_base/favicon_types.h"
#include "components/keyed_service/core/service_access_type.h"
#include "components/prefs/pref_change_registrar.h"
#include "components/prefs/pref_service.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/web_contents.h"
#include "third_party/skia/include/core/SkColor.h"
#include "third_party/skia/include/core/SkPath.h"
#include "third_party/skia/include/core/SkRRect.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/base/base_window.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/base/ui_base_types.h"
#include "ui/color/color_id.h"
#include "ui/display/screen.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/animation_delegate.h"
#include "ui/gfx/animation/linear_animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/image/image_skia_rep.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/skia_conversions.h"
#include "ui/gfx/scoped_canvas.h"
#include "ui/native_theme/native_theme.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/background.h"
#include "ui/views/border.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/layout/fill_layout.h"
#include "ui/views/style/typography.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_observer.h"

namespace {
#include "chrome/browser/ui/views/frame/aux_ghost_icons.inc"

// The preview, selection and glass share concentric corners.
constexpr int kCardPadding = 8;
constexpr int kCaptionGap = 8;
constexpr int kCaptionHeight = 24;
constexpr int kPreviewRadius = 14;
constexpr int kCardRadius = kPreviewRadius + kCardPadding;
constexpr int kBadgeSize = 28;
constexpr int kGap = 8;
constexpr int kPanelInsets = 16;
constexpr int kPanelRadius = kCardRadius + kPanelInsets;
// The pane casts its shadow into this clear margin of its window.
constexpr int kShadowMargin = aux::AuxCommandBarSurface::kShadowMargin;
// It opens growing to its size from this scale as it fades in.
constexpr float kOpenScale = 0.94f;
constexpr base::TimeDelta kOpenDuration = base::Milliseconds(170);
constexpr base::TimeDelta kGlideDuration = base::Milliseconds(150);

struct PickerLayout {
  int count;
  gfx::Size preview;

  gfx::Size PanelSize() const {
    return {2 * kPanelInsets + count * (preview.width() + 2 * kCardPadding) +
                (count - 1) * kGap,
            2 * (kPanelInsets + kCardPadding) + kCaptionHeight + kCaptionGap +
                preview.height()};
  }
};

// Keep up to five complete previews. Narrow the whole row evenly before
// showing fewer cards. The selection can still traverse every tab.
PickerLayout FitPicker(gfx::Size available, int tabs) {
  constexpr int kWindowMargin = kShadowMargin;
  constexpr int kMinPreviewWidth = 152;
  constexpr int kMaxPreviewWidth = 212;
  const int room = available.width() - 2 * (kWindowMargin + kPanelInsets);
  const int count = std::clamp(
      (room + kGap) / (kMinPreviewWidth + 2 * kCardPadding + kGap), 1,
      std::min(5, tabs));
  const int width = std::clamp(
      (room + kGap) / count - kGap - 2 * kCardPadding, 1, kMaxPreviewWidth);
  const int height = available.height() -
                     2 * (kWindowMargin + kPanelInsets + kCardPadding) -
                     kCaptionHeight - kCaptionGap;
  return {count, gfx::Size(width, std::max(1, std::min(width * 3 / 4, height)))};
}

// A Space row outlives its local renderer. Only the invoking strip can supply
// a thumbnail or a live activation, even if another window shows this row.
struct SwitchTarget {
  std::string id;
  tabs::TabHandle tab;
  GURL url;
  std::u16string title;
  base::Time last_used;

  bool SameTarget(const SwitchTarget& other) const {
    return id.empty() ? tab == other.tab : id == other.id;
  }
};

struct SwitchList {
  std::string space;
  std::string owner;
  std::vector<SwitchTarget> targets;
};

SwitchList SwitchableTabs(BrowserWindowInterface* browser,
                          size_t limit = std::numeric_limits<size_t>::max()) {
  SwitchList result;
  auto* strip = browser->GetTabStripModel();
  if (!strip) {
    return result;
  }
  auto* profile = browser->GetProfile();
  auto* controller = aux::AuxOrganizationWindowController::FromBrowser(browser);
  const bool scoped = controller && !profile->IsOffTheRecord();
  auto* owner = scoped ? aux::organization::OrganizationProfileServiceFactory::
                             GetForProfileIfExists(profile)
                       : nullptr;
  auto* model =
      owner && owner->EnsureCurrentBinding() ? owner->model() : nullptr;
  if (scoped) {
    result.space = controller->ActiveSpaceId();
  }
  std::map<std::string, size_t> positions;
  const bool organized = model && !model->blocked() &&
                         model->snapshot().spaces.contains(result.space);
  if (!organized) {
    // No usable snapshot (cold start, unbound or blocked model): cycle what
    // the window can show, as before the logical list existed. A ready
    // sidebar gives its loaded tabs in order; otherwise the whole strip.
    std::vector<content::WebContents*> pages;
    if (controller && controller->ready()) {
      for (const auto& id : controller->SidebarOrder()) {
        if (auto* page = controller->LoadedContents(id)) {
          pages.push_back(page);
        }
      }
      for (auto* ghost_tab : controller->GhostTabs()) {
        if (auto* page = ghost_tab ? ghost_tab->GetContents() : nullptr;
            page && !std::ranges::contains(pages, page)) {
          pages.push_back(page);
        }
      }
      if (auto* active = strip->GetActiveWebContents();
          active && !std::ranges::contains(pages, active)) {
        pages.insert(pages.begin(), active);
      }
    } else {
      for (auto* tab : *strip) {
        if (auto* page = tab->GetContents()) {
          pages.push_back(page);
        }
      }
    }
    for (auto* page : pages) {
      const int index = strip->GetIndexOfWebContents(page);
      if (index == TabStripModel::kNoTab) {
        continue;
      }
      auto& target = result.targets.emplace_back();
      target.tab = strip->GetTabAtIndex(index)->GetHandle();
      if (page->GetVisibleURL().is_valid()) {
        target.url = page->GetVisibleURL();
      }
      target.title = page->GetTitle();
      target.last_used = page->GetLastActiveTime();
      if (result.targets.size() == limit) {
        break;
      }
    }
    return result;
  }
  {
    result.owner = owner->owner_generation();
    for (const auto& id : controller->SidebarOrder()) {
      const auto& entry = model->snapshot().entries.at(id);
      positions.emplace(id, result.targets.size());
      result.targets.push_back(
          {.id = id,
           .url = GURL(entry.current_url),
           .title = base::UTF8ToUTF16(entry.title),
           .last_used = base::Time::FromMillisecondsSinceUnixEpoch(
               static_cast<int64_t>(entry.last_active_unix_ms))});
      if (result.targets.size() == limit) {
        return result;
      }
    }
  }
  for (auto* tab : *strip) {
    auto* page = tab->GetContents();
    if (!page || page->GetBrowserContext() != profile) {
      continue;
    }
    const auto id = aux::GetRememberedPinnedTabEntryId(*page);
    const auto position = id ? positions.find(*id) : positions.end();
    SwitchTarget* target;
    if (position != positions.end()) {
      target = &result.targets[position->second];
      if (target->tab.Get() && tab != strip->GetActiveTab()) {
        continue;
      }
    } else {
      // Include the originating page, this Space's Ghost tabs, and ordinary
      // tabs still waiting for their logical IDs. A cold profile cannot infer
      // which Space owns a restored physical tab until its snapshot arrives.
      const bool ghost = aux::ghost::IsGhost(page);
      if (scoped && tab != strip->GetActiveTab() &&
          (result.owner.empty() || id || !controller->ShowsInStrip(*tab) ||
           (!ghost && !controller->OrdinaryEligible(*tab)))) {
        continue;
      }
      target = &result.targets.emplace_back();
    }
    target->tab = tab->GetHandle();
    if (page->GetVisibleURL().is_valid()) {
      target->url = page->GetVisibleURL();
    }
    if (position != positions.end()) {
      const auto& entry = model->snapshot().entries.at(target->id);
      target->title =
          base::UTF8ToUTF16(controller->EntryForDisplay(entry).title);
    } else if (!page->GetTitle().empty()) {
      target->title = page->GetTitle();
    }
    target->last_used = std::max(target->last_used, page->GetLastActiveTime());
    if (result.targets.size() == limit) {
      return result;
    }
  }
  return result;
}

// The ink every wash and edge here is drawn in: the popup's own text color,
// so the cards carry the pane's hue in light and dark alike.
SkColor Ink(const views::View& view, SkAlpha alpha) {
  const bool dark = view.GetWidget() &&
                    view.GetWidget()->GetColorMode() ==
                        ui::ColorProviderKey::ColorMode::kDark;
  return SkColorSetA(dark ? SK_ColorWHITE : SK_ColorBLACK, alpha);
}

// A card's picture of its page: the page's top, filling the frame, or while
// it has none the site's icon and name.
class AuxSwitcherPicture : public views::View {
  METADATA_HEADER(AuxSwitcherPicture, views::View)

 public:
  AuxSwitcherPicture(const ui::ImageModel& icon, const std::u16string& site) {
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical, gfx::Insets::VH(0, 10), 8));
    layout->set_main_axis_alignment(views::BoxLayout::MainAxisAlignment::kCenter);
    layout->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kCenter);
    badge_ = AddChildView(std::make_unique<views::ImageView>(icon));
    badge_->SetImageSize(gfx::Size(kBadgeSize, kBadgeSize));
    if (!site.empty()) {
      site_ = AddChildView(std::make_unique<views::Label>(
          site, views::style::CONTEXT_MENU, views::style::STYLE_BODY_4));
      site_->SetEnabledColor(ui::kColorSysOnSurfaceSubtle);
      site_->SetElideBehavior(gfx::ELIDE_MIDDLE);
    }
  }

  void SetPreviewSize(const gfx::Size& size) {
    SetPreferredSize(size);
    if (site_) {
      site_->SetMaximumWidthSingleLine(std::max(1, size.width() - 20));
    }
  }

  bool has_picture() const { return picture_.has_value(); }

  void SetIcon(const ui::ImageModel& icon) { badge_->SetImage(icon); }

  void SetPicture(const gfx::ImageSkia& image) {
    if (image.isNull()) {
      return;
    }
    // The thumbnail's pixels, drawn at the screen's own density (or the
    // sharpest representation already loaded).
    float scale = 1.0f;
    if (const views::Widget* widget = GetWidget()) {
      scale = display::Screen::Get()
                  ->GetDisplayNearestView(widget->GetNativeView())
                  .device_scale_factor();
    }
    for (const gfx::ImageSkiaRep& rep : image.image_reps()) {
      scale = std::max(scale, rep.scale());
    }
    const SkBitmap bitmap = image.GetRepresentation(scale).GetBitmap();
    if (bitmap.drawsNothing()) {
      return;
    }
    picture_ = cc::PaintImage::CreateFromBitmap(bitmap);
    for (views::View* child : children()) {
      child->SetVisible(false);
    }
    SchedulePaint();
  }

  void OnPaint(gfx::Canvas* canvas) override {
    const gfx::RectF bounds(GetLocalBounds());
    SkPath frame = SkPath::RRect(SkRRect::MakeRectXY(
        gfx::RectFToSkRect(bounds), kPreviewRadius, kPreviewRadius));
    gfx::ScopedCanvas clip(canvas);
    canvas->ClipPath(frame, /*do_anti_alias=*/true);
    if (picture_) {
      const float width = picture_->width();
      const float height = picture_->height();
      const float scale = std::max(bounds.width() / width,
                                   bounds.height() / height);
      // The page's top, centered across: where its heading and controls are.
      const SkRect source = SkRect::MakeXYWH(
          (width - bounds.width() / scale) / 2, 0, bounds.width() / scale,
          bounds.height() / scale);
      canvas->sk_canvas()->drawImageRect(
          *picture_, source, gfx::RectFToSkRect(bounds),
          SkSamplingOptions(SkFilterMode::kLinear, SkMipmapMode::kLinear),
          nullptr, SkCanvas::kStrict_SrcRectConstraint);
    } else {
      canvas->FillRect(GetLocalBounds(), Ink(*this, 0x0d));
    }
    // A hairline holds a white page's edge on a light pane.
    cc::PaintFlags edge;
    edge.setAntiAlias(true);
    edge.setStyle(cc::PaintFlags::kStroke_Style);
    edge.setStrokeWidth(1);
    edge.setColor(Ink(*this, 0x1a));
    gfx::RectF inner = bounds;
    inner.Inset(0.5f);
    canvas->DrawRoundRect(inner, kPreviewRadius - 0.5f, edge);
  }

 private:
  std::optional<cc::PaintImage> picture_;
  raw_ptr<views::ImageView> badge_;
  raw_ptr<views::Label> site_ = nullptr;
};

BEGIN_METADATA(AuxSwitcherPicture)
END_METADATA

class AuxSwitcherCard : public views::View {
  METADATA_HEADER(AuxSwitcherCard, views::View)

 public:
  AuxSwitcherCard(const SwitchTarget& target, Profile& profile)
      : target_(target), profile_(profile.GetWeakPtr()) {
    auto* tab = target.tab.Get();
    auto* contents = tab ? tab->GetContents() : nullptr;
    const bool ghost = aux::ghost::IsGhost(contents);
    const std::u16string site = base::UTF8ToUTF16(target.url.host());
    const std::u16string title =
        target.title.empty()
            ? (site.empty() ? base::UTF8ToUTF16(target.url.spec()) : site)
            : target.title;
    const std::u16string accessible_title =
        ghost ? title + u" \u2014 " +
                    l10n_util::GetStringUTF16(IDS_AUX_GHOST_LABEL)
              : title;
    GetViewAccessibility().SetRole(ax::mojom::Role::kListBoxOption);
    GetViewAccessibility().SetName(accessible_title);
    SetTooltipText(accessible_title);
    SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical, gfx::Insets(kCardPadding),
        kCaptionGap));
    ui::ImageModel icon = ui::ImageModel::FromVectorIcon(
        ghost ? kGhostIcon : kGlobeIcon, ui::kColorSysOnSurfaceSubtle, 16);
    if (auto* driver =
            contents ? favicon::ContentFaviconDriver::FromWebContents(contents)
                     : nullptr) {
      const gfx::Image favicon = driver->GetFavicon();
      if (!favicon.IsEmpty()) {
        icon = ui::ImageModel::FromImage(favicon);
        has_icon_ = true;
      }
    }
    caption_ = AddChildView(std::make_unique<views::View>());
    auto* line = caption_->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets::VH(0, 8), 8));
    line->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kCenter);
    favicon_ = caption_->AddChildView(std::make_unique<views::ImageView>(icon));
    favicon_->SetImageSize(gfx::Size(16, 16));
    title_ = caption_->AddChildView(std::make_unique<views::Label>(
        title, views::style::CONTEXT_MENU, views::style::STYLE_BODY_3_MEDIUM));
    title_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    title_->SetElideBehavior(gfx::ELIDE_TAIL);
    title_->SetEnabledColor(ui::kColorSysOnSurfaceSubtle);
    line->SetFlexForView(title_, 1);
    if (ghost && has_icon_) {
      auto* badge = caption_->AddChildView(std::make_unique<views::ImageView>(
          ui::ImageModel::FromVectorIcon(kGhostIcon,
                                         ui::kColorSysOnSurfaceSubtle, 14)));
      badge->SetImageSize(gfx::Size(14, 14));
    }
    picture_ = AddChildView(std::make_unique<AuxSwitcherPicture>(icon, site));

    if (!ghost && !has_icon_ && target.url.is_valid()) {
      // A sleeping tab has no page to ask: History has its site's icon.
      if (auto* service = FaviconServiceFactory::GetForProfile(
              &profile, ServiceAccessType::EXPLICIT_ACCESS)) {
        service->GetFaviconImageForPageURL(
            target.url,
            base::BindOnce(&AuxSwitcherCard::OnHistoryIcon,
                           base::Unretained(this)),
            &icon_tasks_);
      }
    }
    if (!ghost && !target.id.empty()) {
      // The picture kept as the tab was last left, until a live one comes.
      aux::AuxTabPictures::For(profile).Load(
          target.id, base::BindOnce(&AuxSwitcherCard::OnKeptPicture,
                                    weak_factory_.GetWeakPtr()));
    }
    auto* helper = tab ? ThumbnailTabHelper::From(tab) : nullptr;
    if (helper) {
      auto thumbnail = helper->thumbnail();
      subscription_ = thumbnail->Subscribe();
      subscription_->SetUncompressedImageCallback(base::BindRepeating(
          &AuxSwitcherCard::OnThumbnail, base::Unretained(this)));
      if (!ghost && !target.id.empty()) {
        subscription_->SetCompressedImageCallback(base::BindRepeating(
            &AuxSwitcherCard::OnCompressedThumbnail, base::Unretained(this)));
      }
      thumbnail->RequestThumbnailImage();
    }
  }

  void SetPreviewSize(const gfx::Size& preview) {
    if (picture_->GetPreferredSize() == preview) {
      return;
    }
    caption_->SetPreferredSize(gfx::Size(preview.width(), kCaptionHeight));
    picture_->SetPreviewSize(preview);
    if (subscription_) {
      subscription_->SetSizeHint(preview);
    }
  }

  bool Displays(const SwitchTarget& target) const {
    return target_.SameTarget(target) && target_.tab == target.tab &&
           target_.url == target.url && target_.title == target.title;
  }

  void SetSelected(bool selected) {
    if (selected_ == selected) {
      return;
    }
    selected_ = selected;
    title_->SetEnabledColor(selected ? ui::kColorSysOnSurface
                                     : ui::kColorSysOnSurfaceSubtle);
    GetViewAccessibility().SetIsSelected(selected);
    if (selected && GetWidget() && GetWidget()->IsVisible()) {
      GetViewAccessibility().AnnouncePolitely(GetTooltipText());
    }
  }

 private:
  void OnThumbnail(gfx::ImageSkia image) {
    if (!image.isNull()) {
      live_ = true;
      picture_->SetPicture(image);
    }
  }

  void OnCompressedThumbnail(ThumbnailImage::CompressedThumbnailData data) {
    if (profile_) {
      aux::AuxTabPictures::For(*profile_).Store(target_.id, std::move(data));
    }
  }

  void OnKeptPicture(gfx::ImageSkia image) {
    if (!live_) {
      picture_->SetPicture(image);
    }
  }

  void OnHistoryIcon(const favicon_base::FaviconImageResult& result) {
    if (result.image.IsEmpty()) {
      return;
    }
    const auto icon = ui::ImageModel::FromImage(result.image);
    favicon_->SetImage(icon);
    picture_->SetIcon(icon);
  }

  const SwitchTarget target_;
  const base::WeakPtr<Profile> profile_;
  raw_ptr<views::View> caption_;
  raw_ptr<AuxSwitcherPicture> picture_;
  raw_ptr<views::ImageView> favicon_;
  raw_ptr<views::Label> title_;
  bool has_icon_ = false;
  bool live_ = false;
  std::optional<bool> selected_;
  base::CancelableTaskTracker icon_tasks_;
  std::unique_ptr<ThumbnailImage::Subscription> subscription_;
  base::WeakPtrFactory<AuxSwitcherCard> weak_factory_{this};
};

BEGIN_METADATA(AuxSwitcherCard)
END_METADATA

enum class SwitchGesture { kControlTab, kArrows };

// The row of cards on the switcher's pane, and the wash under the chosen one,
// which glides from card to card as the choice moves. With `on_key`, as after
// ⌘T's arrows, it takes the keyboard: arrows, Return and Escape.
class AuxSwitcherPanel : public views::View, public gfx::AnimationDelegate {
  METADATA_HEADER(AuxSwitcherPanel, views::View)

 public:
  explicit AuxSwitcherPanel(
      base::RepeatingCallback<void(ui::KeyboardCode)> on_key)
      : on_key_(std::move(on_key)) {
    SetBorder(views::CreateEmptyBorder(gfx::Insets(kShadowMargin + kPanelInsets)));
    SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets(), kGap));
    GetViewAccessibility().SetRole(ax::mojom::Role::kListBox);
    if (on_key_) {
      SetFocusBehavior(FocusBehavior::ALWAYS);
      for (auto key :
           {ui::VKEY_LEFT, ui::VKEY_RIGHT, ui::VKEY_RETURN, ui::VKEY_ESCAPE}) {
        AddAccelerator(ui::Accelerator(key, ui::EF_NONE));
      }
    }
  }

  void Highlight(const gfx::Rect& bounds, bool glide) {
    const gfx::RectF to(bounds);
    if (highlight_ == to && !glide_.is_animating()) {
      return;
    }
    glide_.Stop();
    if (glide && highlight_ && gfx::Animation::ShouldRenderRichAnimation()) {
      from_ = *highlight_;
      to_ = to;
      glide_.Start();
    } else {
      highlight_ = to;
      SchedulePaint();
    }
  }

  bool AcceleratorPressed(const ui::Accelerator& accelerator) override {
    on_key_.Run(accelerator.key_code());
    return true;
  }

  void OnPaint(gfx::Canvas* canvas) override {
    views::View::OnPaint(canvas);
    if (!highlight_) {
      return;
    }
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(Ink(*this, 0x20));
    gfx::RectF rect = *highlight_;
    if (base::i18n::IsRTL()) {
      rect.set_x(width() - rect.right());
    }
    canvas->DrawRoundRect(rect, kCardRadius, flags);
    const bool contrast = GetNativeTheme()->preferred_contrast() ==
                          ui::NativeTheme::PreferredContrast::kMore;
    const float stroke = contrast ? 2.f : 1.f / canvas->image_scale();
    flags.setStyle(cc::PaintFlags::kStroke_Style);
    flags.setStrokeWidth(stroke);
    flags.setColor(Ink(*this, contrast ? 0xb0 : 0x27));
    rect.Inset(stroke / 2);
    canvas->DrawRoundRect(rect, kCardRadius - stroke / 2, flags);
  }

 private:
  void AnimationProgressed(const gfx::Animation* animation) override {
    highlight_ = gfx::Tween::RectFValueBetween(
        gfx::Tween::CalculateValue(gfx::Tween::FAST_OUT_SLOW_IN,
                                   animation->GetCurrentValue()),
        from_, to_);
    SchedulePaint();
  }

  base::RepeatingCallback<void(ui::KeyboardCode)> on_key_;
  std::optional<gfx::RectF> highlight_;
  gfx::RectF from_;
  gfx::RectF to_;
  gfx::LinearAnimation glide_{kGlideDuration, gfx::LinearAnimation::kDefaultFrameRate, this};
  aux::DisplayClock clock_{*this, {raw_ref<gfx::Animation>(glide_)}};
};

BEGIN_METADATA(AuxSwitcherPanel)
END_METADATA

class AuxSwitcherSession : public views::WidgetObserver,
                           public TabStripModelObserver,
                           public gfx::AnimationDelegate {
 public:
  AuxSwitcherSession(BrowserWindowInterface* browser,
                     bool forward,
                     SwitchGesture gesture)
      : browser_(browser->GetWeakPtr()),
        profile_(browser->GetProfile()->GetWeakPtr()),
        gesture_(gesture) {
    auto list = SwitchableTabs(browser);
    origin_space_ = list.space;
    owner_ = list.owner;
    tabs_ = std::move(list.targets);
    OrderTabs();
    order_pref_.Init(browser->GetProfile()->GetPrefs());
    order_pref_.Add("aux.browser.tab_switcher_mru",
                    base::BindRepeating(&AuxSwitcherSession::QueueRefresh,
                                        weak_factory_.GetWeakPtr()));
    auto* strip = browser->GetTabStripModel();
    strip->AddObserver(this);
    if (auto* controller =
            aux::AuxOrganizationWindowController::FromBrowser(browser)) {
      changes_ = controller->ObserveWindowState(base::BindRepeating(
          &AuxSwitcherSession::QueueRefresh, weak_factory_.GetWeakPtr()));
    }
    selected_ = forward ? 1 : static_cast<int>(tabs_.size()) - 1;
    close_subscription_ = browser->RegisterBrowserDidClose(
        base::BindRepeating([](AuxSwitcherSession* self,
                               BrowserWindowInterface*) { self->Dismiss(); },
                            base::Unretained(this)));
    active_ = tabs_.size() > 1;
  }

  bool IsFor(BrowserWindowInterface* browser) const {
    return browser_.get() == browser;
  }

  bool active() const { return active_; }
  bool held() const { return gesture_ == SwitchGesture::kControlTab; }

  void OnWidgetBoundsChanged(views::Widget* widget,
                             const gfx::Rect& bounds) override {
    if (parent_.IsObservingSource(widget)) {
      if (field_) {
        field_->Offset(bounds.origin() - parent_origin_);
      }
      parent_origin_ = bounds.origin();
      QueueRefresh();
      return;
    }
    if (surface_) {
      gfx::Rect pane(bounds.size());
      pane.Inset(kShadowMargin);
      surface_->SetShapes(
          {.capsule = gfx::RectF(pane), .capsule_radius = kPanelRadius});
    }
  }

  void OnWidgetDestroying(views::Widget* widget) override {
    if (parent_.IsObservingSource(widget)) {
      Dismiss();
    }
  }

  void OnWidgetThemeChanged(views::Widget*) override {
    if (surface_ && strip_) {
      surface_->RefreshColors(*strip_);
    }
  }

  void OnWidgetActivationChanged(views::Widget* widget, bool active) override {
    if (widget == widget_.get() && !active && active_ && picker_has_focus_) {
      Dismiss();
    }
  }

  void HandleArrowKey(ui::KeyboardCode key) {
    if (!active_) {
      return;
    }
    if (key == ui::VKEY_RETURN) {
      Commit();
    } else if (key == ui::VKEY_ESCAPE) {
      Dismiss();
    } else {
      Advance(base::i18n::IsRTL() ? key == ui::VKEY_LEFT : key == ui::VKEY_RIGHT);
    }
  }

  void Advance(bool forward) {
    if (tabs_.size() <= 1) {
      return;
    }
    const int count = static_cast<int>(tabs_.size());
    selected_ = (selected_ + (forward ? 1 : count - 1)) % count;
    UpdateSelection();
  }

  // Activates the highlighted tab and closes the panel.
  void Commit() {
    if (!active_ || !browser_ || browser_->GetProfile() != profile_.get()) {
      Dismiss();
      return;
    }
    const auto choice = tabs_[selected_];
    Dismiss();
    // A loaded tab still in this window is activated whatever else changed
    // during the gesture, as the strip switcher always did.
    if (auto* tab = choice.tab.Get()) {
      auto* strip = browser_->GetTabStripModel();
      const int index = strip->GetIndexOfWebContents(tab->GetContents());
      if (index != TabStripModel::kNoTab) {
        strip->ActivateTabAt(index);
        return;
      }
    }
    const auto current = SwitchableTabs(browser_.get());
    if (!InOrigin(current)) {
      return;
    }
    auto found = std::ranges::find_if(current.targets, [&](const auto& target) {
      return choice.SameTarget(target);
    });
    if (found == current.targets.end()) {
      return;
    }
    if (auto* tab = found->tab.Get()) {
      auto* strip = browser_->GetTabStripModel();
      int index = strip->GetIndexOfWebContents(tab->GetContents());
      if (index != TabStripModel::kNoTab) {
        strip->ActivateTabAt(index);
      }
    } else if (!found->id.empty()) {
      // A title or activity save may already be in flight. Check the Space,
      // owner and exact sidebar ID again as soon as the save has settled.
      aux::RunWhenOrganizationSettles(
          browser_,
          base::BindOnce(
              [](base::WeakPtr<BrowserWindowInterface> browser,
                 base::WeakPtr<Profile> profile, std::string space,
                 std::string owner, std::string id,
                 aux::organization::OrganizationService&,
                 aux::organization::Context ctx,
                 aux::organization::OrganizationService::Reply done) {
                auto* controller =
                    browser && profile && browser->GetProfile() == profile.get()
                        ? aux::AuxOrganizationWindowController::FromBrowser(
                              browser.get())
                        : nullptr;
                auto* service =
                    profile
                        ? aux::organization::OrganizationProfileServiceFactory::
                              GetForProfileIfExists(profile.get())
                        : nullptr;
                if (controller && service && service->EnsureCurrentBinding() &&
                    service->owner_generation() == owner &&
                    controller->ActiveSpaceId() == space &&
                    ctx.owner_generation == owner &&
                    std::ranges::contains(controller->SidebarOrder(), id)) {
                  controller->OpenLogicalTab(id, base::DoNothing());
                }
                std::move(done).Run({});
              },
              browser_, profile_, origin_space_, owner_, found->id),
          base::DoNothing());
    }
  }

  void Dismiss() {
    active_ = false;
    parent_.Reset();
    opening_.Stop();
    changes_ = {};
    order_pref_.Reset();
    TabStripModelObserver::StopObservingAll(this);
    // A tab can dismiss its picker during WebContents destruction. Drop
    // preview subscriptions before deferring deletion of the focused widget.
    if (strip_) {
      strip_->RemoveAllChildViews();
    }
    strip_ = nullptr;
    if (widget_) {
      widget_->RemoveObserver(this);
      surface_.reset();
      widget_->Close();
      // The focused strip can dismiss itself during its own key dispatch.
      base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(
          FROM_HERE, std::move(widget_));
    }
  }

 private:
  bool InOrigin(const SwitchList& list) const {
    return browser_ && browser_->GetProfile() == profile_.get() &&
           list.space == origin_space_ && list.owner == owner_;
  }

  void OrderTabs() {
    const bool mru =
        profile_->GetPrefs()->GetBoolean("aux.browser.tab_switcher_mru");
    if (mru) {
      std::stable_sort(tabs_.begin(), tabs_.end(),
                       [](const auto& a, const auto& b) {
                         return a.last_used > b.last_used;
                       });
    }
    auto* active = browser_->GetTabStripModel()->GetActiveTab();
    auto current = std::ranges::find_if(tabs_, [active](const auto& row) {
      return active && row.tab.Get() == active;
    });
    if (current != tabs_.end()) {
      std::rotate(tabs_.begin(), current,
                  mru ? std::next(current) : tabs_.end());
    }
  }

  void OnTabStripModelChanged(TabStripModel*,
                              const TabStripModelChange&,
                              const TabStripSelectionChange&) override {
    QueueRefresh();
  }
  void OnTabStripModelDestroyed(TabStripModel*) override { Dismiss(); }

  void QueueRefresh() {
    if (!active_ || refresh_queued_) {
      return;
    }
    refresh_queued_ = true;
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&AuxSwitcherSession::Refresh,
                                  weak_factory_.GetWeakPtr()));
  }

  void Refresh() {
    refresh_queued_ = false;
    if (!active_ || !browser_) {
      return;
    }
    auto list = SwitchableTabs(browser_.get());
    const auto previous = tabs_[selected_];
    if (!InOrigin(list)) {
      // The Space or owner changed mid-gesture: keep offering the loaded tabs
      // still in this window rather than closing the picker.
      std::erase_if(tabs_, [&](const auto& target) {
        auto* tab = target.tab.Get();
        return !tab || browser_->GetTabStripModel()->GetIndexOfWebContents(
                           tab->GetContents()) == TabStripModel::kNoTab;
      });
      list.targets = tabs_;
    }
    if (list.targets.size() < 2) {
      Dismiss();
      return;
    }
    tabs_ = std::move(list.targets);
    OrderTabs();
    const auto selected = std::ranges::find_if(
        tabs_, [&](const auto& target) { return previous.SameTarget(target); });
    selected_ = selected == tabs_.end()
                    ? std::min(selected_, static_cast<int>(tabs_.size()) - 1)
                    : static_cast<int>(selected - tabs_.begin());
    if (widget_) {
      widget_->SetBounds(WindowBounds());
    }
    UpdateSelection();
  }

  gfx::Rect AvailableBounds() const {
    gfx::Rect bounds = browser_->GetWindow()->GetBounds();
    const gfx::Rect work_area =
        display::Screen::Get()->GetDisplayMatching(field_.value_or(bounds))
            .work_area();
    bounds.Intersect(work_area);
    if (bounds.IsEmpty()) {
      return work_area;
    }
    return bounds;
  }

  // Where the pane is: centered in the window, or after ⌘T's arrows where the
  // bar's field was.
  gfx::Rect PanelBounds() {
    const gfx::Rect available = AvailableBounds();
    layout_ = FitPicker(available.size(), static_cast<int>(tabs_.size()));
    gfx::Rect bounds = available;
    bounds.ClampToCenteredSize(layout_.PanelSize());
    if (field_) {
      bounds.set_x(field_->CenterPoint().x() - bounds.width() / 2);
      bounds.set_y(field_->y());
      bounds.AdjustToFit(available);
    }
    return bounds;
  }

  // The pane's window, with the clear margin its shadow falls in.
  gfx::Rect WindowBounds() {
    gfx::Rect bounds = PanelBounds();
    bounds.Outset(kShadowMargin);
    return bounds;
  }

 public:
  AuxArrowTabHandoff Stage(gfx::Rect field) {
    field_ = field;
    Show();
    auto weak = weak_factory_.GetWeakPtr();
    return {base::BindRepeating(&AuxSwitcherSession::PaintHandoff, weak),
            base::BindRepeating(&AuxSwitcherSession::HandleArrowKey, weak),
            base::BindOnce(&AuxSwitcherSession::FocusPicker, weak),
            base::BindOnce(&AuxSwitcherSession::Dismiss, weak)};
  }

 private:
  // ⌘T's bar fades as the pane comes up in its place: the bar paces both.
  void PaintHandoff(double progress) {
    if (active_ && widget_) {
      Reveal(progress);
    }
  }

  // The pane at `progress` of its opening, eased: growing to its size about
  // its center as it fades in.
  void Reveal(double progress) {
    widget_->SetOpacity(static_cast<float>(progress));
    surface_->SetScale(static_cast<float>(
        gfx::Tween::DoubleValueBetween(progress, kOpenScale, 1.0)));
  }

  void AnimationProgressed(const gfx::Animation* animation) override {
    if (widget_) {
      Reveal(gfx::Tween::CalculateValue(gfx::Tween::FAST_OUT_SLOW_IN,
                                        animation->GetCurrentValue()));
    }
  }

  void FocusPicker() {
    if (!active_ || !widget_) {
      return;
    }
    PaintHandoff(1);
    picker_has_focus_ = true;
    widget_->Activate();
    if (widget_) {
      strip_->RequestFocus();
    }
  }

 public:
  void Show() {
    if (!active_) {
      return;
    }
    if (held() && !AuxIsControlStillDown()) {
      Commit();
      return;
    }
    auto panel = std::make_unique<AuxSwitcherPanel>(
        held() ? base::RepeatingCallback<void(ui::KeyboardCode)>()
               : base::BindRepeating(&AuxSwitcherSession::HandleArrowKey,
                                     weak_factory_.GetWeakPtr()));
    strip_ = panel.get();

    views::Widget::InitParams params(
        views::Widget::InitParams::CLIENT_OWNS_WIDGET,
        views::Widget::InitParams::TYPE_POPUP);
    params.bounds = WindowBounds();
    params.animation_enabled = false;
    views::Widget* parent = views::Widget::GetWidgetForNativeWindow(
        browser_->GetWindow()->GetNativeWindow());
    if (parent) {
      params.parent = parent->GetNativeView();
      parent_origin_ = parent->GetWindowBoundsInScreen().origin();
      parent_.Observe(parent);
    }
    params.activatable = held() ? views::Widget::InitParams::Activatable::kNo
                                : views::Widget::InitParams::Activatable::kYes;
    params.name = "AuxTabSwitcher";
    // Clear round the pane, which casts its own shadow there along its curve
    // (aux_command_bar_surface.h), as ⌘T's bar does.
    params.opacity = views::Widget::InitParams::WindowOpacity::kTranslucent;
    params.shadow_type = views::Widget::InitParams::ShadowType::kNone;
    if (parent) {
      widget_ = std::make_unique<ThemeCopyingWidget>(parent);
    } else {
      widget_ = std::make_unique<views::Widget>();
    }
    widget_->Init(std::move(params));
    if (parent) {
      widget_->SetColorModeOverride(parent->GetColorMode());
    }
    widget_->SetContentsView(std::move(panel));
    surface_ = aux::AuxCommandBarSurface::CreateForTabSwitcher(*widget_);
    widget_->AddObserver(this);
    clock_.emplace(*widget_->GetRootView(), std::initializer_list<raw_ref<gfx::Animation>>{raw_ref<gfx::Animation>(opening_)});
    OnWidgetThemeChanged(widget_.get());
    OnWidgetBoundsChanged(widget_.get(), widget_->GetWindowBoundsInScreen());
    UpdateSelection();
    // After ⌘T's arrows the bar paces the opening (PaintHandoff); Control-Tab
    // opens on its own.
    const bool animate = field_ || gfx::Animation::ShouldRenderRichAnimation();
    Reveal(animate ? 0 : 1);
    widget_->ShowInactive();
    if (!field_ && animate) {
      opening_.Start();
    }
    auto* selected = static_cast<AuxSwitcherCard*>(
        strip_->children()[selected_ - first_visible_]);
    selected->GetViewAccessibility().AnnouncePolitely(
        selected->GetTooltipText());
  }

 private:
  void UpdateSelection() {
    if (!strip_) {
      return;
    }
    const int count = layout_.count;
    const int shown_from = first_visible_;
    first_visible_ =
        std::clamp(first_visible_, std::max(0, selected_ - count + 1),
                   std::min(selected_, static_cast<int>(tabs_.size()) - count));
    // Only visible cards subscribe to thumbnails. Keep overlapping cards alive
    // while sliding the strip so their previews don't flicker or decode again.
    auto visible = base::span(tabs_).subspan(
        static_cast<size_t>(first_visible_), static_cast<size_t>(count));
    for (size_t i = strip_->children().size(); i > 0; --i) {
      auto* card = static_cast<AuxSwitcherCard*>(strip_->children()[i - 1]);
      if (!std::ranges::any_of(visible, [card](const auto& target) {
            return card->Displays(target);
          })) {
        strip_->RemoveChildViewT(card);
      }
    }
    for (int i = 0; i < count; ++i) {
      const auto& target = visible[i];
      auto match = std::ranges::find_if(
          strip_->children(), [&target](views::View* child) {
            return static_cast<AuxSwitcherCard*>(child)->Displays(target);
          });
      auto* card =
          match == strip_->children().end()
              ? strip_->AddChildView(
                    std::make_unique<AuxSwitcherCard>(target, *profile_))
              : static_cast<AuxSwitcherCard*>(*match);
      card->SetPreviewSize(layout_.preview);
      strip_->ReorderChildView(card, i);
      card->GetViewAccessibility().SetSetSize(static_cast<int>(tabs_.size()));
      card->GetViewAccessibility().SetPosInSet(first_visible_ + i + 1);
      card->SetSelected(first_visible_ + i == selected_);
    }
    // The wash glides to the chosen card while the cards stay put; when they
    // slide to bring it into view it is already under it.
    widget_->LayoutRootViewIfNecessary();
    const auto& selected = strip_->children()[selected_ - first_visible_];
    strip_->Highlight(selected->bounds(), /*glide=*/shown_from == first_visible_);
  }

  const base::WeakPtr<BrowserWindowInterface> browser_;
  const base::WeakPtr<Profile> profile_;
  const SwitchGesture gesture_;
  PickerLayout layout_{};
  base::ScopedObservation<views::Widget, views::WidgetObserver> parent_{this};
  gfx::Point parent_origin_;
  std::optional<gfx::Rect> field_;
  bool picker_has_focus_ = false;
  std::string origin_space_;
  std::string owner_;
  std::vector<SwitchTarget> tabs_;
  base::CallbackListSubscription changes_;
  PrefChangeRegistrar order_pref_;
  bool refresh_queued_ = false;
  raw_ptr<AuxSwitcherPanel> strip_ = nullptr;
  int first_visible_ = 0;
  int selected_ = 0;
  std::unique_ptr<views::Widget> widget_;
  std::unique_ptr<aux::AuxCommandBarSurface> surface_;
  gfx::LinearAnimation opening_{kOpenDuration,
                                gfx::LinearAnimation::kDefaultFrameRate, this};
  std::optional<aux::DisplayClock> clock_;
  bool active_ = false;
  base::CallbackListSubscription close_subscription_;
  base::WeakPtrFactory<AuxSwitcherSession> weak_factory_{this};
};

std::unique_ptr<AuxSwitcherSession>& Session() {
  static base::NoDestructor<std::unique_ptr<AuxSwitcherSession>> session;
  return *session;
}

}  // namespace

bool AuxCanSwitchTabs(BrowserWindowInterface* browser) {
  return SwitchableTabs(browser, 2).targets.size() > 1;
}

void AuxCycleTabs(BrowserWindowInterface* browser, bool forward) {
  if (Session() && Session()->active() && Session()->held() &&
      Session()->IsFor(browser)) {
    Session()->Advance(forward);
    return;
  }
  // Register for Control release before showing the non-key picker.
  AuxIsControlKeyDown();
  if (Session() && Session()->active()) {
    Session()->Dismiss();
  }
  Session() = std::make_unique<AuxSwitcherSession>(browser, forward,
                                                   SwitchGesture::kControlTab);
  if (!Session()->active()) {
    Session().reset();
    return;
  }
  Session()->Show();
}

std::optional<AuxArrowTabHandoff> AuxStageArrowTabSwitcher(
    BrowserWindowInterface* browser,
    bool forward,
    const gfx::Rect& field) {
  if (Session() && Session()->active()) {
    Session()->Dismiss();
  }
  Session() = std::make_unique<AuxSwitcherSession>(browser, forward,
                                                   SwitchGesture::kArrows);
  if (!Session()->active()) {
    Session().reset();
    return std::nullopt;
  }
  return Session()->Stage(field);
}

void AuxControlReleased() {
  if (Session() && Session()->active() && Session()->held()) {
    Session()->Commit();
  }
}

bool AuxCancelTabSwitch() {
  if (!Session() || !Session()->active() || !Session()->held()) {
    return false;
  }
  Session()->Dismiss();
  return true;
}
