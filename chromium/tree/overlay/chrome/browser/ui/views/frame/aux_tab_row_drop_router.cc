// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_space_bookmarks.h"
#include "chrome/browser/ui/views/frame/aux_tab_row_drop_router.h"
#include <array>
#include <cmath>
#include <limits>
#include <optional>
#include <vector>
#include "chrome/browser/ui/views/frame/aux_organization_ui_commands.h"
#include "ui/gfx/text_utils.h"
#include "chrome/grit/aux_library_strings.h"
#include "chrome/grit/generated_resources.h"
#include "ui/base/l10n/l10n_util.h"
#include <algorithm>
#include <utility>
#include "base/functional/bind.h"
#include "base/i18n/rtl.h"
#include "cc/paint/paint_flags.h"
#include "cc/paint/path_effect.h"
#include "ui/gfx/color_utils.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/aux_pinned_tab_entry_identity.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_bookmarks_section.h"
#include "chrome/browser/ui/views/frame/aux_cross_section_drag_preview.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_haptics.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_delegate.h"
#include "chrome/browser/ui/views/frame/aux_profile_preview_admission.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_presentation.h"
#include "chrome/browser/ui/views/frame/aux_split_commands.h"
#include "chrome/browser/ui/views/frame/aux_vertical_tab_bookmarks_view.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/multi_contents_view.h"
#include "chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h"
#include "chrome/browser/ui/views/tabs/common/pinned_tab_container_view.h"
#include "chrome/browser/ui/views/tabs/vertical/vertical_pinned_tab_entries_view.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/web_contents.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/color/color_provider_key.h"
#include "base/time/time.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/compositor/layer.h"
#include "ui/compositor/scoped_layer_animation_settings.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/linear_animation.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/views/animation/animation_delegate_views.h"
#include "ui/views/background.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/scroll_view.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/style/typography.h"
#include "ui/views/widget/widget.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
namespace aux {
namespace {
// How long the zones take to appear.
constexpr base::TimeDelta kSplitPreviewFade = base::Milliseconds(140);
// A zone's spring as it opens out to the pane it will make, or folds back.
constexpr base::TimeDelta kSplitZoneSpring = base::Milliseconds(460);

// Allow a small overshoot as the split target settles.
double Spring(double t) {
  if (t >= 1) return 1;
  return 1 - std::exp(-6.2 * t) * std::cos(9.4 * t);
}

// An edge the spring carries out past its `rest` toward `limit` gives way
// smoothly and never passes `limit`, so a zone that opens to the page's edge
// still bounces without being cut off there. Moving back in, it is untouched.
float Bounded(float edge, float rest, float limit) {
  if (edge <= rest)
    return edge;
  const float room = limit - rest;
  return room > 0 ? rest + room * std::tanh((edge - rest) / room) : rest;
}

// Show left and right split targets while dragging a tab over a page. Expand the active target to preview the new pane.
class SplitDropPreview final : public views::View, public views::AnimationDelegateViews {
  METADATA_HEADER(SplitDropPreview, views::View)
 public:
  SplitDropPreview(SkColor accent, bool dark)
      : views::AnimationDelegateViews(this), accent_(accent), dark_(dark) {
    SetPaintToLayer();
    layer()->SetFillsBoundsOpaquely(false);
    spring_.SetDuration(kSplitZoneSpring);
  }
  // `pane` is the tab's pane on the `leading` side, in this view's
  // coordinates. `both`: the page shows both sides' zones.
  void Set(const std::u16string& title, const ui::ImageModel& image, bool leading,
           const gfx::Rect& pane, bool both, bool stacked) {
    const std::array<double, 2> target = {leading ? 1.0 : 0.0, leading ? 0.0 : 1.0};
    if (shown_ && target == target_ && title == title_ && image == image_ &&
        pane == pane_ && both == both_ && stacked_ == stacked)
      return;
    const bool rich = gfx::Animation::ShouldRenderRichAnimation() &&
                      !gfx::Animation::PrefersReducedMotion();
    const bool side_changed = !shown_ || target[0] != target_[0] || stacked_ != stacked;
    // Onto a row only the one pane shows. Moving to the other side, it glides
    // there from wherever it is now, one surface the whole way: folding it to
    // a card and springing the other side open from its card showed two
    // shapes crossing, the folding one flickering out as a dark card.
    std::optional<gfx::RectF> glide_from;
    if (shown_ && side_changed && rich && !both && !both_)
      glide_from = SingleZone();
    title_ = title;
    image_ = image;
    stacked_ = stacked;
    pane_ = pane;
    both_ = both;
    if (side_changed) {
      for (int side = 0; side < 2; ++side) {
        from_[side] = glide_from ? target[side]
                      : shown_ && rich ? Engaged(side)
                      : shown_         ? target[side]
                                       : 0.0;
        target_[side] = target[side];
      }
      glide_from_ = glide_from;
      // The first time, the engaged side springs open from its card.
      if (rich) {
        spring_.Start();
      } else {
        spring_.Stop();
        glide_from_.reset();
        for (int side = 0; side < 2; ++side) from_[side] = target_[side];
      }
      shown_ = true;
    } else if (both_) {
      // Over the page both sides show and fold; only the one zone glides.
      glide_from_.reset();
    }
    SchedulePaint();
  }
  // Appears rather than pops in, the first time it shows.
  void FadeIn() {
    if (!gfx::Animation::ShouldRenderRichAnimation() || gfx::Animation::PrefersReducedMotion())
      return;
    layer()->SetOpacity(0.f);
    ui::ScopedLayerAnimationSettings settings(layer()->GetAnimator());
    settings.SetTransitionDuration(kSplitPreviewFade);
    settings.SetTweenType(gfx::Tween::EASE_OUT);
    layer()->SetOpacity(1.f);
  }
  // views::AnimationDelegateViews:
  void AnimationProgressed(const gfx::Animation*) override { SchedulePaint(); }
  void AnimationEnded(const gfx::Animation*) override { SchedulePaint(); }
  // views::View:
  void OnPaint(gfx::Canvas* canvas) override {
    if (!both_) {
      const int side = OpenSide();
      PaintZone(canvas, side, SingleZone(),
                glide_from_ ? 1.f : static_cast<float>(std::clamp(Engaged(side), 0.0, 1.0)));
      return;
    }
    for (int side = 0; side < 2; ++side) {
      PaintZone(canvas, side, Zone(side),
                static_cast<float>(std::clamp(Engaged(side), 0.0, 1.0)));
    }
  }

 private:
  // 0 folded to a card, 1 open to the pane. Opening springs a little past
  // the pane and settles; folding eases back without overshoot, so a card
  // never shrinks past its rest and flickers out on the rebound.
  double Engaged(int side) const {
    const double t = spring_.is_animating() ? spring_.GetCurrentValue() : 1.0;
    const double progress =
        target_[side] >= from_[side]
            ? Spring(t)
            : gfx::Tween::CalculateValue(gfx::Tween::EASE_OUT, t);
    return from_[side] + (target_[side] - from_[side]) * progress;
  }
  // The side whose pane is open (the only one onto a row).
  int OpenSide() const { return target_[0] > target_[1] ? 0 : 1; }
  // Side 0 is the left of the page, 1 the right.
  gfx::RectF Card(int side) const {
    const gfx::RectF page(GetLocalBounds());
    if (stacked_) {
      const float w = std::min(page.width() * 0.7f, 248.f);
      const float h = std::min(page.height() * 0.21f, 108.f);
      const float inset = std::min(page.height() * 0.04f, 24.f);
      return gfx::RectF(page.CenterPoint().x() - w / 2, side == 0 ? inset : page.bottom() - inset - h, w, h);
    }
    const float width = std::clamp(page.width() * 0.16f, 96.f, 164.f);
    const float height = std::clamp(page.height() * 0.34f, 128.f, 248.f);
    const float inset = std::clamp(page.width() * 0.03f, 12.f, 28.f);
    return gfx::RectF(side == 0 ? page.x() + inset : page.right() - inset - width,
                      page.CenterPoint().y() - height / 2, width, height);
  }
  gfx::RectF Open(int side) const {
    // The pane the tab will have, a little in from its edges; a card on the
    // other side opens to that side's half.
    gfx::RectF pane(pane_);
    if (side != OpenSide()) {
      // Mirror the other half without including the resize handle.
      if (stacked_) pane.set_y(height() - pane.bottom());
      else pane.set_x(width() - pane.right());
    }
    pane.Inset(8);
    return pane;
  }
  // A side's zone between its card and its open pane, as engaged now.
  gfx::RectF Zone(int side) const {
    const double e = Engaged(side);
    const gfx::RectF card = Card(side), open = Open(side);
    const auto mix = [e](float a, float b) { return static_cast<float>(a + (b - a) * e); };
    return InsidePage(gfx::RectF(mix(card.x(), open.x()), mix(card.y(), open.y()),
                                 std::max(1.f, mix(card.width(), open.width())),
                                 std::max(1.f, mix(card.height(), open.height()))),
                      gfx::UnionRects(card, open));
  }
  // The one zone onto a row: opening from its card the first time, then
  // gliding from side to side as a whole.
  gfx::RectF SingleZone() const {
    const int side = OpenSide();
    if (!glide_from_)
      return Zone(side);
    const double t = gfx::Tween::CalculateValue(
        gfx::Tween::ACCEL_LIN_DECEL_100,
        spring_.is_animating() ? spring_.GetCurrentValue() : 1.0);
    const gfx::RectF open = Open(side);
    return gfx::Tween::RectFValueBetween(t, *glide_from_, open);
  }
  // The bounce stays inside the page, with room for the dashed edge.
  gfx::RectF InsidePage(const gfx::RectF& zone, const gfx::RectF& rest) const {
    gfx::RectF page(GetLocalBounds());
    page.Inset(2);
    const float left = -Bounded(-zone.x(), -rest.x(), -page.x());
    const float top = -Bounded(-zone.y(), -rest.y(), -page.y());
    const float right = Bounded(zone.right(), rest.right(), page.right());
    const float bottom = Bounded(zone.bottom(), rest.bottom(), page.bottom());
    return gfx::RectF(left, top, std::max(1.f, right - left), std::max(1.f, bottom - top));
  }
  void PaintZone(gfx::Canvas* canvas, int side, const gfx::RectF& zone, float lit) {
    const float radius = std::min(frame_metrics::CardRadius() + 4.f, zone.height() / 2);
    const SkColor ink = dark_ ? SK_ColorWHITE : SK_ColorBLACK;
    const SkColor ground = dark_ ? SkColorSetRGB(0x1C, 0x1C, 0x1E) : SkColorSetRGB(0xF5, 0xF5, 0xF7);
    // A quiet glass card at rest, the theme's light through it when open.
    cc::PaintFlags fill;
    fill.setAntiAlias(true);
    fill.setColor(SkColorSetA(
        color_utils::AlphaBlend(accent_, ground, static_cast<SkAlpha>(lit * (dark_ ? 0x47 : 0x33))),
        dark_ ? 0xD9 : 0xE6));
    canvas->DrawRoundRect(zone, radius, fill);
    cc::PaintFlags edge;
    edge.setAntiAlias(true);
    edge.setStyle(cc::PaintFlags::kStroke_Style);
    edge.setStrokeWidth(1.5f);
    const float dash[] = {6, 5};
    edge.setPathEffect(cc::PathEffect::MakeDash(dash, 2, 0));
    edge.setColor(color_utils::AlphaBlend(accent_, SkColorSetA(ink, 0x59),
                                          static_cast<SkAlpha>(lit * 255)));
    gfx::RectF line = zone;
    line.Inset(0.75f);
    canvas->DrawRoundRect(line, radius - 0.75f, edge);

    // The split mark, or the tab's own icon once the side is open; then the
    // side's name, and the tab's under it when open.
    const SkColor text = color_utils::AlphaBlend(
        dark_ ? color_utils::AlphaBlend(SK_ColorWHITE, accent_, SkAlpha{0x66})
              : color_utils::AlphaBlend(SK_ColorBLACK, accent_, SkAlpha{0x40}),
        SkColorSetA(ink, 0xB3), static_cast<SkAlpha>(lit * 255));
    const gfx::FontList label_font = gfx::FontList().DeriveWithSizeDelta(0).DeriveWithWeight(
        gfx::Font::Weight::MEDIUM);
    const gfx::FontList title_font = gfx::FontList().DeriveWithSizeDelta(-1);
    const std::u16string label = l10n_util::GetStringUTF16(
        stacked_ ? (side == 0 ? IDS_AUX_SPLIT_ABOVE : IDS_AUX_SPLIT_BELOW)
                 : (side == 0 ? IDS_AUX_SPLIT_ADD_LEFT : IDS_AUX_SPLIT_ADD_RIGHT));
    constexpr int kMark = 24, kGap = 8;
    const int text_width = std::max(0, static_cast<int>(zone.width()) - 24);
    const int label_height = label_font.GetHeight() *
        (gfx::GetStringWidth(label, label_font) <= text_width ? 1 : 2);
    const bool show_title = lit > 0.5f && !title_.empty() &&
        zone.height() >= kMark + kGap + label_height + title_font.GetHeight() + 20;
    const int content = kMark + kGap + label_height + (show_title ? title_font.GetHeight() + 4 : 0);
    if (zone.height() < content + 16) {
      if (zone.height() >= label_height)
        canvas->DrawStringRectWithFlags(
            label, label_font, text,
            gfx::Rect(zone.x() + 12, zone.CenterPoint().y() - label_height / 2,
                      text_width, label_height),
            gfx::Canvas::TEXT_ALIGN_CENTER | gfx::Canvas::MULTI_LINE);
      return;
    }
    const gfx::PointF center = zone.CenterPoint();
    int y = static_cast<int>(center.y() - content / 2.f);
    const gfx::Rect mark(static_cast<int>(center.x()) - kMark / 2, y, kMark, kMark);
    if (lit > 0.5f && !image_.IsEmpty()) {
      canvas->DrawImageInt(image_.Rasterize(GetColorProvider()), 0, 0, image_.Size().width(),
                           image_.Size().height(), mark.x(), mark.y(), kMark, kMark, true);
    } else {
      // Fill the pane this zone adds.
      cc::PaintFlags glyph;
      glyph.setAntiAlias(true);
      const gfx::RectF frame(mark.x() + 1, mark.y() + 4, kMark - 2, kMark - 8);
      gfx::RectF half = frame;
      if (stacked_) {
        half.set_height(frame.height() / 2 - 1.5f);
        if (side == 1) half.set_y(frame.bottom() - half.height());
      } else {
        half.set_width(frame.width() / 2 - 1.5f);
        if (side == 1) half.set_x(frame.right() - half.width());
      }
      glyph.setColor(text);
      canvas->DrawRoundRect(half, 2.5f, glyph);
      glyph.setStyle(cc::PaintFlags::kStroke_Style);
      glyph.setStrokeWidth(1.5f);
      gfx::RectF outline = frame;
      outline.Inset(0.75f);
      canvas->DrawRoundRect(outline, 3.5f, glyph);
    }
    y += kMark + kGap;
    const int x = static_cast<int>(center.x()) - text_width / 2;
    canvas->DrawStringRectWithFlags(
        label, label_font, text, gfx::Rect(x, y, text_width, label_height),
        gfx::Canvas::TEXT_ALIGN_CENTER | gfx::Canvas::MULTI_LINE);
    if (show_title) {
      y += label_height + 4;
      canvas->DrawStringRectWithFlags(
          title_, title_font, SkColorSetA(ink, 0x99),
          gfx::Rect(x, y, text_width, title_font.GetHeight()), gfx::Canvas::TEXT_ALIGN_CENTER);
    }
  }

  const SkColor accent_;
  const bool dark_;
  std::u16string title_;
  ui::ImageModel image_;
  gfx::Rect pane_;
  bool both_ = true;
  bool stacked_ = false;
  bool shown_ = false;
  // Where the one zone onto a row set off from when it changed sides.
  std::optional<gfx::RectF> glide_from_;
  std::array<double, 2> from_ = {0, 0};
  std::array<double, 2> target_ = {0, 0};
  gfx::LinearAnimation spring_{this};
};
BEGIN_METADATA(SplitDropPreview)
END_METADATA
}  // namespace
TabRowDropRouter::TabRowDropRouter(BrowserWindowInterface& browser,
    VerticalTabStripRegionView& region, views::ScrollView& body,
    AuxBookmarksSection& bookmarks, views::View& tabs,
    VerticalPinnedTabEntriesView& pins,
    PinnedTabContainerView& live_pins, CrossSectionDragPreview& preview,
    OrganizationWindowDelegate& window)
    : browser_(browser.GetWeakPtr()), region_(region), body_(body),
      bookmarks_(bookmarks), tabs_(tabs), pins_(pins), live_pins_(live_pins),
      preview_(preview), window_(window) {}
TabRowDropRouter::~TabRowDropRouter() {
  carried_.clear();
  Clear(Target::kNone);
  preview_->Hide();
}
drag_math::Section TabRowDropRouter::SectionAt(const AuxOrganizationTreeView::OutsideDrag& drag,
                                               const gfx::Point& point) {
  auto sections = GetAuxSidebarDragSections(*region_, *body_,
      bookmarks_->expanded() ? &*bookmarks_ : nullptr, &*tabs_, *pins_);
  // A page that can't be kept has only the tab list to go to.
  if (drag.folder) sections.pins = gfx::Rect();
  else if (!CanKeepPageUrl(drag.url)) sections.pins = sections.bookmarks = gfx::Rect();
  section_ = drag_math::SectionAt(sections, point, section_);
  return section_;
}
bool TabRowDropRouter::UpdateOutsideDrop(const AuxOrganizationTreeView::OutsideDrag& drag,
                                         const gfx::Point& point) {
  if (!browser_) return false;
  const Target was = target_;
  const std::string was_folder = pinned_folder_;
  const bool was_leading = leading_;
  const bool was_stacked = stacked_;
  into_folder_ = tab_split_ = false;
  bool taken = false;
  switch (SectionAt(drag, point)) {
    case drag_math::Section::kBookmarks:
      taken = UpdateBookmarks(drag, point);
      break;
    case drag_math::Section::kPins:
      taken = UpdatePinnedFolder(drag, point) || UpdatePins(drag, point);
      break;
    case drag_math::Section::kNone:
      taken = !drag.folder && UpdateSplit(drag, point);
      break;
    case drag_math::Section::kTabs:
      break;
  }
  if (!taken) {
    Clear(Target::kNone);
    return false;
  }
  // Aux: from one place outside the list to another (Bookmarks, Pins, a
  // pinned folder, the page) is a level change on the trackpad, and the
  // page's other half an alignment. Leaving the list is the list's to feel
  // (AuxOrganizationTreeView::SetDetent), and Bookmarks and Pins feel their
  // own places.
  if (was != Target::kNone) {
    if (target_ != was || pinned_folder_ != was_folder)
      PerformHaptic(Haptic::kLevelChange);
    else if (target_ == Target::kSplit && (leading_ != was_leading || stacked_ != was_stacked))
      PerformHaptic(Haptic::kAlignment);
  }
  ShowCard(drag, point);
  return true;
}
void TabRowDropRouter::CarryRow(const AuxOrganizationTreeView::OutsideDrag& drag,
                                const gfx::Point& point, bool into_folder) {
  if (!browser_) return;
  into_folder_ = into_folder;
  // The pointer is over the list, so the next time it leaves starts afresh.
  section_ = drag_math::Section::kTabs;
  ShowCard(drag, point);
}
bool TabRowDropRouter::UpdateBookmarks(const AuxOrganizationTreeView::OutsideDrag& drag,
                                       const gfx::Point& point) {
  auto* view = bookmarks_->bookmarks_view();
  // Anywhere in the section's part of the sidebar counts: over its heading
  // the row goes first, under its last bookmark it goes last.
  const gfx::Rect rows = gfx::IntersectRects(view->GetBoundsInScreen(), body_->GetBoundsInScreen());
  if (rows.IsEmpty()) return false;
  const gfx::Point in_rows(std::clamp(point.x(), rows.x(), rows.right() - 1),
                           std::clamp(point.y(), rows.y(), rows.bottom() - 1));
  const auto insertion = drag.folder ? view->UpdateExternalFolderInsertion(in_rows)
                                     : view->UpdateExternalBookmarkInsertion(drag.url, drag.title, in_rows);
  if (!insertion) return false;
  Clear(Target::kBookmarks);
  target_ = Target::kBookmarks;
  slot_ = *insertion;
  into_folder_ = view->external_insertion_into_folder();
  return true;
}
bool TabRowDropRouter::UpdatePinnedFolder(const AuxOrganizationTreeView::OutsideDrag& drag,
                                          const gfx::Point& point) {
  auto* tree = region_->aux_pinned_folders_tree();
  const auto folder = tree ? tree->MarkFolderAt(point) : std::nullopt;
  if (!folder) return false;
  Clear(Target::kPinnedFolder);
  target_ = Target::kPinnedFolder;
  pinned_folder_ = *folder;
  into_folder_ = true;
  return true;
}
bool TabRowDropRouter::UpdatePins(const AuxOrganizationTreeView::OutsideDrag& drag,
                                  const gfx::Point& point) {
  // The tiles make room at the nearest place; with nothing pinned yet, the
  // grid shows its first place at the top of the sidebar.
  auto target = pins_->UpdateDropInsertion(point);
  if (target && target->IsEmpty()) {
    // The grid has only now come into the sidebar: lay it out to learn the place.
    if (auto* widget = region_->GetWidget()) widget->LayoutRootViewIfNecessary();
    target = pins_->UpdateDropInsertion(point);
  }
  if (!target || target->IsEmpty()) return false;
  Clear(Target::kPins);
  target_ = Target::kPins;
  slot_ = *target;
  return true;
}
bool TabRowDropRouter::UpdateSplit(const AuxOrganizationTreeView::OutsideDrag& drag,
                                   const gfx::Point& point) {
  auto* browser_view = BrowserView::GetBrowserViewForBrowser(browser_.get());
  auto* contents = browser_view ? browser_view->contents_container() : nullptr;
  auto* panes = browser_view ? browser_view->multi_contents_view() : nullptr;
  auto active = window_->SelectedLogicalTabId();
  if (!contents || !panes || region_->GetBoundsInScreen().Contains(point)) return false;
  const gfx::Rect page = contents->GetBoundsInScreen();
  if (!page.Contains(point)) return false;
  // Pressing the row opened the dragged tab; the page it is carried onto is
  // the one that was open before.
  if (active == drag.id) {
    active = drag.previous;
    if (active.empty() || active == drag.id) return false;
    carried_ = drag.id;
    window_->OpenLogicalTab(active, base::DoNothing());
  }
  if (active.empty()) return false;
  gfx::Point in_panes = point;
  views::View::ConvertPointFromScreen(panes, &in_panes);
  // Over a split, the pane under the pointer is the one that divides: the tab
  // joins that split beside it.
  if (auto* under = panes->IsInSplitView() ? panes->GetAuxSplitDropContents(in_panes) : nullptr) {
    if (const auto id = GetRememberedPinnedTabEntryId(*under); id && !id->empty() && *id != drag.id)
      active = *id;
  }
  split_target_ = active;
  split_point_ = in_panes;
  // The side of the page that divides (the card, or that pane of a split)
  // the pointer is over.
  const auto drop = SplitDropAt(panes->GetAuxSplitDropTarget(in_panes), in_panes, false);
  leading_ = drop.before;
  stacked_ = drop.stacked;
  Clear(Target::kSplit);
  target_ = Target::kSplit;
  ShowSplit(drag, *panes, leading_, /*both=*/true);
  return true;
}
void TabRowDropRouter::ShowCard(const AuxOrganizationTreeView::OutsideDrag& drag,
                                const gfx::Point& point) {
  // An expanded-on-hover sidebar stays open until the drop.
  if (auto* admission = region_->GetAuxProfilePreviewAdmission();
      admission && admission->hover_expanded() && !lock_)
    lock_ = region_->AcquireDragExpansionLock();
  using Shape = CrossSectionDragPreview::Shape;
  const bool tile = target_ == Target::kPins;
  preview_->Carry(drag.title, drag.image, drag.source, Shape::kRow, point,
                  tile ? Shape::kTile : Shape::kRow, tile ? slot_.size() : drag.source.size());
  // The page shows a split's own picture of the tab, and a folder its light:
  // the card gives way to both.
  preview_->SetShown(target_ == Target::kSplit || tab_split_ ? 0.f : into_folder_ ? 0.55f : 1.f);
}
void TabRowDropRouter::ShowSplit(const AuxOrganizationTreeView::OutsideDrag& drag,
                                 MultiContentsView& panes, bool leading, bool both) {
  // The preview covers the page that divides and draws the tab's pane in it,
  // both taken from the layout the split itself will use.
  // Over the page, the pane under the pointer; onto a row, the page on show.
  const std::optional<gfx::Point> point = both ? split_point_ : std::nullopt;
  gfx::Rect bounds = panes.GetAuxSplitDropTarget(point);
  const bool stacked = both && stacked_;
  gfx::Rect pane = panes.GetAuxSplitDropBounds(leading, point, stacked);
  views::View::ConvertRectToScreen(&panes, &bounds);
  views::View::ConvertRectToScreen(&panes, &pane);
  pane.Offset(-bounds.OffsetFromOrigin());
  if (!split_) {
    auto* parent = region_->GetWidget();
    if (!parent) return;
    const bool dark = parent->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
    const SkColor tint = SplitDropAccent(*browser_, dark);
    split_ = std::make_unique<views::Widget>();
    views::Widget::InitParams params(views::Widget::InitParams::CLIENT_OWNS_WIDGET,
                                     views::Widget::InitParams::TYPE_POPUP);
    params.parent = parent->GetNativeView();
    params.opacity = views::Widget::InitParams::WindowOpacity::kTranslucent;
    params.activatable = views::Widget::InitParams::Activatable::kNo;
    params.accept_events = false;
    params.shadow_type = views::Widget::InitParams::ShadowType::kNone;
    params.bounds = bounds;
    params.name = "AuxSplitDropPreview";
    split_->Init(std::move(params));
    split_->SetContentsView(std::make_unique<SplitDropPreview>(tint, dark))->FadeIn();
    split_->ShowInactive();
  }
  if (split_->GetWindowBoundsInScreen() != bounds) split_->SetBounds(bounds);
  static_cast<SplitDropPreview*>(split_->GetContentsView())
      ->Set(drag.title, drag.image, stacked ? leading : leading != base::i18n::IsRTL(), pane, both, stacked);
}
void TabRowDropRouter::Clear(Target keep) {
  if (keep != Target::kBookmarks) bookmarks_->bookmarks_view()->ClearExternalBookmarkInsertion(true);
  if (keep != Target::kPins) {
    pins_->SetDropInsertion(std::nullopt);
    region_->ClearAuxEmptyPinnedDrop();
  }
  if (keep != Target::kPinnedFolder)
    if (auto* tree = region_->aux_pinned_folders_tree()) tree->MarkFolderAt(std::nullopt);
  if (keep != Target::kSplit) {
    split_.reset();
    // The page showed what the tab would join; with no split it shows that tab again.
    if (!carried_.empty()) window_->OpenLogicalTab(std::exchange(carried_, {}), base::DoNothing());
  }
  if (keep != target_) target_ = Target::kNone;
}
GURL TabRowDropRouter::LiveUrl(const AuxOrganizationTreeView::OutsideDrag& drag) const {
  // The list's record of a tab's address can trail the tab (a navigation
  // still on its way). A bookmark saved under the old one would never take
  // the tab, and both would show.
  auto* model = browser_->GetTabStripModel();
  for (int i = 0; i < model->count(); ++i) {
    auto* contents = model->GetTabAtIndex(i)->GetContents();
    if (!contents || GetRememberedPinnedTabEntryId(*contents) != drag.id) continue;
    GURL url = contents->GetVisibleURL();
    if (!url.is_valid()) url = contents->GetLastCommittedURL();
    return CanKeepPageUrl(url) ? url : drag.url;
  }
  return drag.url;
}
bool TabRowDropRouter::FinishOutsideDrop(const AuxOrganizationTreeView::OutsideDrag& drag,
                                         base::OnceCallback<void(std::u16string)> failed) {
  using Shape = CrossSectionDragPreview::Shape;
  const Target target = std::exchange(target_, Target::kNone);
  // A folder that sprang open under the row moved the place it goes to.
  if (target == Target::kBookmarks)
    slot_ = bookmarks_->bookmarks_view()->external_insertion_slot().value_or(slot_);
  section_ = drag_math::Section::kNone;
  lock_.reset();
  if (!browser_) carried_.clear();
  if (!browser_) { Clear(Target::kNone); preview_->Hide(); return false; }
  if (target == Target::kSplit) carried_.clear();
  bool leaves = false;
  switch (target) {
    case Target::kBookmarks:
      // The tab stays open; Aux then shows it as that bookmark, in the place
      // the gap showed, and the card settles there.
      if (drag.folder) {
        auto* view = bookmarks_->bookmarks_view();
        leaves = view->CommitExternalTabFolder(drag.id, std::move(failed));
      } else {
        leaves = !!bookmarks_->bookmarks_view()->CommitExternalBookmark(LiveUrl(drag), drag.title);
      }
      if (leaves) preview_->Settle(slot_, Shape::kRow);
      break;
    case Target::kPins:
      pins_->CommitDroppedEntryAsync(drag.url, drag.title, drag.id, base::BindOnce(
          [](base::WeakPtr<TabRowDropRouter> router, std::string logical_id,
             bool success, std::string pin_id) {
            if (!router) return;
            if (success) router->PinLiveTab(logical_id, pin_id);
            // Nothing was pinned: the place that opened for it closes.
            else router->pins_->SetDropInsertion(std::nullopt);
          }, weak_.GetWeakPtr(), drag.id));
      preview_->Settle(slot_, Shape::kTile);
      leaves = true;
      break;
    case Target::kPinnedFolder: {
      organization::Command move;
      move.action = organization::Action::kMoveEntry;
      move.id = drag.id; move.space_id = organization::PinScope(window_->ActiveSpaceId());
      move.parent_id = pinned_folder_; move.index = std::numeric_limits<uint64_t>::max();
      std::vector<organization::Command> commands;
      commands.push_back(std::move(move));
      RunOrganizationCommands(browser_, std::move(commands), base::BindOnce(
          [](base::OnceCallback<void(std::u16string)> failed, organization::CommitResult result) {
            if (result.error != organization::Error::kNone)
              std::move(failed).Run(OrganizationErrorMessage(result.error));
          }, std::move(failed)));
      leaves = true;
      break;
    }
    case Target::kSplit:
      // The drop lands with a tap, as the zone did when it opened.
      PerformHaptic(Haptic::kLevelChange);
      window_->SplitLogicalTabs(drag.id, split_target_, stacked_, leading_,
          base::BindOnce([](base::OnceCallback<void(std::u16string)> failed, bool success) {
            if (!success) std::move(failed).Run(l10n_util::GetStringUTF16(IDS_AUX_ORG_SPLIT_FAILED));
          }, std::move(failed)));
      break;
    case Target::kNone:
      break;
  }
  // The place a pin opened stays open until the pin itself is in it.
  Clear(target == Target::kPins ? Target::kPins : Target::kNone);
  if (!preview_->landing()) preview_->Hide();
  return leaves;
}
void TabRowDropRouter::PinLiveTab(const std::string& logical_id, const std::string& pin_id) {
  if (!browser_) return;
  // As when a tab is dropped on Pins from the strip: the open page becomes the
  // pin's page. A tab that isn't loaded leaves the list for the pin instead.
  auto* model = browser_->GetTabStripModel();
  for (int i = 0; i < model->count(); ++i) {
    auto* tab = model->GetTabAtIndex(i);
    if (!tab->GetContents() || tab->GetGroup() ||
        GetRememberedPinnedTabEntryId(*tab->GetContents()) != logical_id) continue;
    RememberPinnedTabEntryId(*tab->GetContents(), pin_id);
    model->PinTabsForAuxSavedEntryDrop({i});
    region_->SavedPinConversionCompleted();
    return;
  }
  window_->ArchiveLogicalEntry(logical_id, base::DoNothing());
}
void TabRowDropRouter::CancelOutsideDrop() {
  section_ = drag_math::Section::kNone;
  into_folder_ = tab_split_ = false;
  Clear(Target::kNone);
}
void TabRowDropRouter::LandRow(const gfx::Rect& slot, bool dropped, base::OnceClosure landed) {
  using Shape = CrossSectionDragPreview::Shape;
  lock_.reset();
  section_ = drag_math::Section::kNone;
  into_folder_ = tab_split_ = false;
  if (slot.IsEmpty()) {
    preview_->Hide();
    if (landed) std::move(landed).Run();
  } else if (dropped) {
    preview_->Settle(slot, Shape::kRow, std::move(landed));
  } else {
    preview_->Return(slot, Shape::kRow, std::move(landed));
  }
}
void TabRowDropRouter::ShowTabSplit(const AuxOrganizationTreeView::OutsideDrag& target,
                                    bool dragged_leading) {
  auto* browser_view = BrowserView::GetBrowserViewForBrowser(browser_.get());
  auto* panes = browser_view ? browser_view->multi_contents_view() : nullptr;
  if (!panes) return;
  // The page shows the dragged tab, opened on press; the other half previews
  // the tab it joins.
  ShowSplit(target, *panes, !dragged_leading, /*both=*/false);
  // The row it joins is lit under the pointer: the card would cover it.
  tab_split_ = true;
  preview_->SetShown(0.f);
}
void TabRowDropRouter::HideTabSplit() {
  split_.reset();
  tab_split_ = false;
}
void TabRowDropRouter::BookmarkRow(const AuxOrganizationTreeView::OutsideDrag& drag) {
  if (browser_) bookmarks_->bookmarks_view()->CommitExternalBookmark(LiveUrl(drag), drag.title);
}
}  // namespace aux
