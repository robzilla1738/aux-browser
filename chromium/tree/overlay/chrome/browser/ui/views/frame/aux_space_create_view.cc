// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_space_create_view.h"
#include "base/i18n/rtl.h"
#include "chrome/browser/ui/views/frame/themed_background.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include <algorithm>
#include <limits>
#include <memory>
#include <numbers>
#include <string>
#include <string_view>
#include <utility>
#include "base/callback_list.h"
#include "base/functional/bind.h"
#include "base/location.h"
#include "base/numerics/safe_conversions.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/uuid.h"
#include "cc/paint/paint_flags.h"
#include "cc/paint/paint_shader.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/extensions/api/aux_browser_import/extension_import.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_avatar_icon_util.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/ui/browser.h"
#include "chrome/browser/ui/views/frame/aux_capsule.h"
#include "chrome/browser/ui/views/frame/aux_profile_switch_request.h"
#include "ui/base/models/simple_combobox_model.h"
#include "ui/views/controls/combobox/combobox.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/themes/theme_service.h"
#include "chrome/browser/themes/theme_service_factory.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/color/chrome_color_id.h"
#include "chrome/browser/ui/views/frame/aux_emoji_picker.h"
#include "chrome/browser/ui/views/frame/aux_sheet_button.h"
#include "chrome/browser/ui/views/frame/aux_space_glyph.h"
#include "chrome/browser/ui/views/frame/aux_organization_ui_commands.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_theme_picker.h"
#include "chrome/browser/ui/views/tabs/shared/rounded_scroll_bar.h"
#include "chrome/grit/generated_resources.h"
#include "third_party/skia/include/core/SkColor.h"
#include "third_party/skia/include/core/SkPathBuilder.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/common/extension.h"
#include "extensions/common/extension_urls.h"
#include "extensions/common/manifest_handlers/manifest_url_handlers.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/window_open_disposition.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/color/color_provider.h"
#include "ui/color/color_provider_key.h"
#include "ui/events/event.h"
#include "ui/events/event_constants.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/scoped_canvas.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/font.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/size.h"
#include "ui/strings/grit/ui_strings.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/background.h"
#include "ui/views/border.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/button/checkbox.h"
#include "ui/views/controls/button/label_button.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/scroll_view.h"
#include "ui/views/controls/textfield/textfield.h"
#include "ui/views/controls/throbber.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/widget.h"
#include "ui/color/color_id.h"
namespace aux {
namespace {
// Long enough for any real name, short enough for the footer and menus.
constexpr size_t kMaxSpaceNameLength = 64;
// The name field stands as tall as the sheet's buttons.
constexpr int kFieldHeight = SheetButton::kHeight;
constexpr int kIcon = 42;
constexpr int kSwatchCell = 28;
constexpr int kSwatchColumns = 5;
constexpr int kTightViewportHeight = 500;
constexpr int kCompactViewportHeight = 560;
constexpr int kTallViewportHeight = 760;
// Fixed baseline height of the pinned Create/Cancel footer so viewport height
// classification is monotonic and never oscillates on layout.
constexpr int kNominalFooterHeight = 2 * SheetButton::kHeight + 10 + 6 + 8;
// The extensions list scrolls past this, so the panel keeps its buttons.
constexpr int kExtensionsListHeight = 112;

int LerpInt(int low, int high, double t) {
  return base::ClampRound(low + (high - low) * t);
}
bool Dark(const views::View& view) {
  return view.GetWidget() &&
         view.GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
}
// The sidebar address field's ink; its fills are this at low alpha.
int Radius() { return std::min(aux::frame_metrics::ControlRadius(), kFieldHeight / 2); }
SkColor Ink(const views::View& view) {
  if (auto* provider = view.GetColorProvider())
    return SkColorSetA(provider->GetColor(kColorOmniboxText), 0xff);
  return Dark(view) ? SkColor(0xfffafafa) : SkColor(0xff0a0a0a);
}
gfx::FontList Font(int size, gfx::Font::Weight weight) {
  const gfx::FontList font;
  return font.Derive(size - font.GetFontSize(), gfx::Font::NORMAL, weight);
}
std::unique_ptr<views::Label> MakeLabel(std::u16string text, int size,
                                        gfx::Font::Weight weight) {
  auto label = std::make_unique<views::Label>(std::move(text));
  label->SetAutoColorReadabilityEnabled(false);
  label->SetSubpixelRenderingEnabled(false);
  label->SetFontList(Font(size, weight));
  return label;
}
// The first color of a theme, as its swatch and icon show it.
std::optional<SkColor> ThemeColor(const std::optional<base::DictValue>& tokens) {
  const auto* tint = tokens ? tokens->FindString("tint") : nullptr;
  uint32_t rgb = 0;
  if (!tint || tint->size() != 7 || !base::HexStringToUInt(std::string_view(*tint).substr(1), &rgb))
    return std::nullopt;
  return SK_ColorBLACK | rgb;
}
}  // namespace

SpaceCreateLayoutMetrics SpaceCreateLayoutMetricsForHeight(int viewport_height) {
  SpaceCreateLayoutMetrics metrics;
  if (viewport_height <= kCompactViewportHeight) {
    const double t = std::clamp(
        static_cast<double>(viewport_height - kTightViewportHeight) /
            static_cast<double>(kCompactViewportHeight - kTightViewportHeight),
        0.0, 1.0);
    metrics.form_top_inset = LerpInt(6, 8, t);
    metrics.form_bottom_inset = LerpInt(4, 8, t);
    metrics.icon_bottom_gap = LerpInt(4, 6, t);
    metrics.title_bottom_gap = 2;
    metrics.description_bottom_gap = LerpInt(6, 8, t);
    metrics.label_bottom_gap = LerpInt(3, 4, t);
    metrics.section_top_gap =
        std::max(LerpInt(6, 8, t), metrics.label_bottom_gap * 2);
    metrics.swatch_row_gap = 4;
    metrics.sign_in_card_gap = LerpInt(4, 6, t);
    metrics.card_pad_v = LerpInt(5, 7, t);
    metrics.footer_top_gap = LerpInt(6, 10, t);
    metrics.footer_button_gap = LerpInt(2, 6, t);
    metrics.outer_bottom_inset = LerpInt(4, 8, t);
    return metrics;
  }
  const double t = std::clamp(
      static_cast<double>(viewport_height - kCompactViewportHeight) /
          static_cast<double>(kTallViewportHeight - kCompactViewportHeight),
      0.0, 1.0);
  metrics.form_top_inset = LerpInt(8, 28, t);
  metrics.form_bottom_inset = LerpInt(8, 20, t);
  metrics.icon_bottom_gap = LerpInt(6, 12, t);
  metrics.title_bottom_gap = LerpInt(2, 6, t);
  metrics.description_bottom_gap = LerpInt(8, 24, t);
  metrics.label_bottom_gap = LerpInt(4, 8, t);
  metrics.section_top_gap =
      std::max(LerpInt(8, 22, t), metrics.label_bottom_gap * 2);
  metrics.swatch_row_gap = LerpInt(4, 10, t);
  metrics.sign_in_card_gap = LerpInt(6, 10, t);
  metrics.card_pad_v = 7;
  metrics.footer_top_gap = LerpInt(10, 14, t);
  metrics.footer_button_gap = 6;
  metrics.outer_bottom_inset = 8;
  return metrics;
}

// Lays its swatches out in even rows across the panel; they never shrink
// below a usable target.
class SwatchRow final : public views::View {
  METADATA_HEADER(SwatchRow, views::View)
 public:
  void SetRowGap(int row_gap) {
    if (row_gap_ == row_gap) return;
    row_gap_ = row_gap;
    PreferredSizeChanged();
    InvalidateLayout();
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds& available) const override {
    const int rows = Rows(available.width().value_or(width()));
    return gfx::Size(0, rows * (kSwatchCell + row_gap_) - row_gap_);
  }
  void Layout(PassKey) override {
    const int count = static_cast<int>(children().size());
    if (!count) return;
    const int columns = Columns(width());
    const int gap = columns > 1 ? (width() - kSwatchCell * columns) / (columns - 1) : 0;
    int index = 0;
    for (views::View* child : children()) {
      child->SetBounds((index % columns) * (kSwatchCell + gap),
                       (index / columns) * (kSwatchCell + row_gap_), kSwatchCell, kSwatchCell);
      ++index;
    }
  }

 private:
  int Columns(int available) const {
    return std::clamp(available / kSwatchCell, 1, kSwatchColumns);
  }
  int Rows(int available) const {
    return (static_cast<int>(children().size()) + Columns(available) - 1) / Columns(available);
  }
  int row_gap_ = 4;
};
BEGIN_METADATA(SwatchRow)
END_METADATA

// The new Space's icon: its emoji on its color, as the footer will show it.
class SpaceIconButton final : public views::Button {
  METADATA_HEADER(SpaceIconButton, views::Button)
 public:
  explicit SpaceIconButton(PressedCallback callback) : Button(std::move(callback)) {
    SetAnimateOnStateChange(false);
    const auto name = l10n_util::GetStringUTF16(IDS_AUX_CHOOSE_ICON);
    SetTooltipText(name);
    GetViewAccessibility().SetName(name);
    views::InstallCircleHighlightPathGenerator(this);
  }
  void Set(std::u16string icon, std::optional<SkColor> color) {
    icon_ = std::move(icon);
    color_ = color;
    SchedulePaint();
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    return gfx::Size(kIcon, kIcon);
  }
 protected:
  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    SchedulePaint();
  }
  void PaintButtonContents(gfx::Canvas* canvas) override {
    const SkColor ink = Ink(*this);
    const gfx::PointF center = gfx::RectF(GetLocalBounds()).CenterPoint();
    const float radius = kIcon / 2.f - 2;
    const bool hot = GetState() == STATE_HOVERED || GetState() == STATE_PRESSED;
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(color_ ? *color_ : SkColorSetA(ink, hot ? 0x24 : 0x14));
    canvas->DrawCircle(center, radius, flags);
    // A hairline always, so a color matching the sidebar still has an edge;
    // stronger on hover.
    cc::PaintFlags ring = flags;
    ring.setStyle(cc::PaintFlags::kStroke_Style);
    ring.setStrokeWidth(hot ? 2 : 1);
    ring.setColor(SkColorSetA(ink, hot ? 0x59 : 0x33));
    canvas->DrawCircle(center, radius + (hot ? 1 : 0.5f), ring);
    if (const SpaceGlyph* glyph = SpaceGlyphOf(base::UTF16ToUTF8(icon_))) {
      // A glyph in the ink that reads on the Space's color.
      constexpr int kGlyph = 24;
      canvas->DrawImageInt(SpaceGlyphImage(*glyph, kGlyph, color_ ? color_utils::GetColorWithMaxContrast(*color_) : ink),
                           (width() - kGlyph) / 2, (height() - kGlyph) / 2);
      return;
    }
    if (!icon_.empty()) {
      const gfx::FontList font;
      canvas->DrawStringRectWithFlags(icon_, font.DeriveWithSizeDelta(20 - font.GetFontSize()),
                                      ink, GetLocalBounds(), gfx::Canvas::TEXT_ALIGN_CENTER);
      return;
    }
    // No emoji yet: a quiet smiling face says "pick one".
    const SkColor face = color_ ? color_utils::GetColorWithMaxContrast(*color_) : ink;
    cc::PaintFlags line;
    line.setAntiAlias(true);
    line.setStyle(cc::PaintFlags::kStroke_Style);
    line.setStrokeWidth(1.6f);
    line.setStrokeCap(cc::PaintFlags::kRound_Cap);
    line.setColor(SkColorSetA(face, 0x8c));
    canvas->DrawCircle(center, 8, line);
    canvas->sk_canvas()->drawArc(
        SkRect::MakeLTRB(center.x() - 4, center.y() - 2.4f, center.x() + 4, center.y() + 4),
        20, 140, line);
    flags.setColor(SkColorSetA(face, 0x8c));
    canvas->DrawCircle(center + gfx::Vector2dF(-2.8f, -2.4f), 1.1f, flags);
    canvas->DrawCircle(center + gfx::Vector2dF(2.8f, -2.4f), 1.1f, flags);
  }
 private:
  std::u16string icon_;
  std::optional<SkColor> color_;
};
BEGIN_METADATA(SpaceIconButton)
END_METADATA

// One color choice. The profile choice shows the profile's color with a
// sparkle; the custom choice is a spectrum ring around the custom color.
class SpaceSwatch final : public views::Button {
  METADATA_HEADER(SpaceSwatch, views::Button)
 public:
  enum class Kind { kProfile, kColor, kCustom };
  SpaceSwatch(PressedCallback callback, Kind kind, std::vector<SkColor> colors,
              std::u16string name)
      : Button(std::move(callback)), kind_(kind), colors_(std::move(colors)) {
    SetAnimateOnStateChange(false);
    SetTooltipText(name);
    GetViewAccessibility().SetName(name);
    views::InstallCircleHighlightPathGenerator(this);
  }
  void SetSelected(bool selected) {
    if (selected_ == selected) return;
    selected_ = selected;
    GetViewAccessibility().SetIsSelected(selected);
    SchedulePaint();
  }
  // A ready-made theme's dot shows its light, as its tile in the picker does.
  void SetTheme(base::DictValue tokens) {
    theme_ = std::move(tokens);
    SchedulePaint();
  }
  // The profile's color, or the custom color once one is chosen.
  void SetColor(std::optional<SkColor> color) {
    colors_.clear();
    if (color) colors_.push_back(*color);
    SchedulePaint();
  }
 protected:
  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    SchedulePaint();
  }
  void PaintButtonContents(gfx::Canvas* canvas) override {
    const SkColor ink = Ink(*this);
    const gfx::PointF center = gfx::RectF(GetLocalBounds()).CenterPoint();
    const bool hot = GetState() == STATE_HOVERED || GetState() == STATE_PRESSED;
    const float radius = std::min(width(), height()) / 2.f - 4 + (hot && !selected_ ? 1 : 0);
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    if (kind_ == Kind::kCustom) {
      const SkColor4f spectrum[] = {
          SkColor4f::FromColor(SkColorSetRGB(0xF2, 0x5C, 0x5C)),
          SkColor4f::FromColor(SkColorSetRGB(0xF5, 0xCF, 0x4A)),
          SkColor4f::FromColor(SkColorSetRGB(0x3D, 0xD6, 0x8C)),
          SkColor4f::FromColor(SkColorSetRGB(0x5D, 0xB8, 0xE0)),
          SkColor4f::FromColor(SkColorSetRGB(0xB0, 0x7B, 0xB6)),
          SkColor4f::FromColor(SkColorSetRGB(0xF2, 0x5C, 0x5C))};
      flags.setShader(cc::PaintShader::MakeSweepGradient(
          center.x(), center.y(), spectrum, nullptr, std::size(spectrum),
          SkTileMode::kClamp, 0, 360));
      canvas->DrawCircle(center, radius, flags);
      flags.setShader(nullptr);
      flags.setColor(colors_.empty() ? GetColorProvider()->GetColor(ui::kColorBubbleBackground)
                                     : colors_.front());
      canvas->DrawCircle(center, radius - 3, flags);
    } else if (theme_) {
      const bool dark = GetWidget() &&
          GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
      {
        gfx::ScopedCanvas clip(canvas);
        canvas->ClipPath(SkPath::Circle(center.x(), center.y(), radius), true);
        ThemedBackground::PaintAura(
            canvas, gfx::RectF(center.x() - radius, center.y() - radius, radius * 2, radius * 2),
            aux_theme::ShownShades(*theme_, dark), aux_theme::AuraOf(*theme_), dark,
            base::i18n::IsRTL(), ThemedBackground::AuraLayout::kTile);
      }
      cc::PaintFlags edge;
      edge.setAntiAlias(true);
      edge.setStyle(cc::PaintFlags::kStroke_Style);
      edge.setStrokeWidth(1);
      edge.setColor(SkColorSetA(ink, 0x1f));
      canvas->DrawCircle(center, radius - 0.5f, edge);
    } else {
      if (colors_.size() > 1) {
        // A blend preset shows its gradient.
        const SkPoint points[2] = {SkPoint::Make(center.x() - radius, center.y() - radius),
                                   SkPoint::Make(center.x() + radius, center.y() + radius)};
        const SkColor4f colors[2] = {SkColor4f::FromColor(colors_[0]),
                                     SkColor4f::FromColor(colors_[1])};
        flags.setShader(cc::PaintShader::MakeLinearGradient(points, colors, nullptr, 2,
                                                            SkTileMode::kClamp));
      } else {
        flags.setColor(colors_.empty() ? SkColorSetA(ink, 0x26) : colors_.front());
      }
      canvas->DrawCircle(center, radius, flags);
      flags.setShader(nullptr);
      cc::PaintFlags edge;
      edge.setAntiAlias(true);
      edge.setStyle(cc::PaintFlags::kStroke_Style);
      edge.setStrokeWidth(1);
      edge.setColor(SkColorSetA(ink, 0x1f));
      canvas->DrawCircle(center, radius - 0.5f, edge);
      if (kind_ == Kind::kProfile) {
        // A small sparkle: "same as the profile", as Auto reads in the picker.
        const SkColor mark = colors_.empty() ? ink
                                             : color_utils::GetColorWithMaxContrast(colors_.front());
        flags.setColor(SkColorSetA(mark, 0xb3));
        const float r = radius * 0.55f, k = r * 0.16f;
        SkPathBuilder path;
        path.moveTo(center.x(), center.y() - r);
        path.quadTo(center.x() + k, center.y() - k, center.x() + r, center.y());
        path.quadTo(center.x() + k, center.y() + k, center.x(), center.y() + r);
        path.quadTo(center.x() - k, center.y() + k, center.x() - r, center.y());
        path.quadTo(center.x() - k, center.y() - k, center.x(), center.y() - r);
        canvas->DrawPath(path.detach(), flags);
      }
    }
    if (selected_) {
      cc::PaintFlags ring;
      ring.setAntiAlias(true);
      ring.setStyle(cc::PaintFlags::kStroke_Style);
      ring.setStrokeWidth(2);
      ring.setColor(ink);
      canvas->DrawCircle(center, radius + 2.5f, ring);
    }
  }
 private:
  const Kind kind_;
  std::vector<SkColor> colors_;
  std::optional<base::DictValue> theme_;
  bool selected_ = false;
};
BEGIN_METADATA(SpaceSwatch)
END_METADATA

// Small painted radio indicator inside a SpaceSignInCard; Views mirrors child
// bounds automatically in RTL.
class RadioDot final : public views::View {
  METADATA_HEADER(RadioDot, views::View)
 public:
  RadioDot() { SetCanProcessEventsWithinSubtree(false); }
  void SetSelected(bool selected) {
    if (selected_ == selected) return;
    selected_ = selected;
    SchedulePaint();
  }
  void SetEnabledVisual(bool enabled) {
    if (enabled_ == enabled) return;
    enabled_ = enabled;
    SchedulePaint();
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    return gfx::Size(14, 14);
  }
  void OnPaint(gfx::Canvas* canvas) override {
    const SkColor ink = Ink(*this);
    const gfx::PointF center(width() / 2.f, height() / 2.f);
    cc::PaintFlags stroke;
    stroke.setAntiAlias(true);
    stroke.setStyle(cc::PaintFlags::kStroke_Style);
    stroke.setStrokeWidth(1.5f);
    stroke.setColor(SkColorSetA(ink, !enabled_ ? 0x4d : selected_ ? 0xff : 0x73));
    canvas->DrawCircle(center, 6.25f, stroke);
    if (!selected_) return;
    cc::PaintFlags fill;
    fill.setAntiAlias(true);
    fill.setColor(SkColorSetA(ink, enabled_ ? 0xff : 0x4d));
    canvas->DrawCircle(center, 3.25f, fill);
  }
 private:
  bool selected_ = false;
  bool enabled_ = true;
};
BEGIN_METADATA(RadioDot)
END_METADATA

namespace {

// Active Space name for the "Share with <Active Space>" card label.
std::u16string ActiveSpaceName(BrowserWindowInterface& browser) {
  auto* window = AuxOrganizationWindowController::FromBrowser(&browser);
  auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(
      browser.GetProfile());
  if (!window || !owner || !owner->model()) return {};
  const auto& spaces = owner->model()->snapshot().spaces;
  const auto it = spaces.find(window->ActiveSpaceId());
  if (it == spaces.end()) return {};
  std::u16string name;
  base::TrimWhitespace(base::UTF8ToUTF16(it->second.name), base::TRIM_ALL, &name);
  return name;
}

// Self-owning writer that waits for a newly switched profile's organization
// model to finish loading and commits Space creation + contents in safe batches.
class GroupSpaceCreator final {
 public:
  GroupSpaceCreator(base::WeakPtr<BrowserWindowInterface> browser,
                    organization::Command command,
                    std::optional<base::DictValue> tokens,
                    bool fresh,
                    std::vector<organization::Command> contents,
                    base::ListValue extensions)
      : browser_(std::move(browser)),
        command_(std::move(command)),
        tokens_(std::move(tokens)),
        fresh_(fresh),
        contents_(std::move(contents)),
        extensions_(std::move(extensions)) {}

  void Try() {
    auto* owner = browser_
        ? organization::OrganizationProfileServiceFactory::GetForProfile(browser_->GetProfile())
        : nullptr;
    if (!owner) return Finish(false);
    auto* model = owner->model();
    if (!model && owner->loading()) return Wait(owner->ObserveReady(Retrier()));
    if (!model || model->blocked()) return Finish(false);
    if (model->pending()) return Wait(model->ObserveSettled(Retrier()));
    subscription_ = {};
    timeout_.Stop();
    if (!built_) {
      built_ = true;
      Build(model->snapshot());
    }
    if (next_ == batches_.size()) return Finish(true);
    organization::Context context{model->snapshot().profile_id, owner->owner_generation(),
                                  model->snapshot().revision,
                                  base::Uuid::GenerateRandomV4().AsLowercaseString()};
    auto batch = std::move(batches_[next_].commands);
    if (batch.size() == 1) {
      model->Execute(std::move(context), std::move(batch.front()),
                     base::BindOnce(&GroupSpaceCreator::Committed, weak_.GetWeakPtr()));
    } else {
      model->ExecuteBatch(std::move(context), std::move(batch),
                          base::BindOnce(&GroupSpaceCreator::Committed, weak_.GetWeakPtr()));
    }
  }

 private:
  static constexpr size_t kBatchCommands = 512;
  static constexpr size_t kBatchFingerprint = 120 * 1024;
  struct Batch {
    std::vector<organization::Command> commands;
    size_t fingerprint = 0;
  };

  void Build(const organization::Snapshot& snapshot) {
    // A brand-new group starts with one empty Space; rename it into this Space.
    if (fresh_ && snapshot.spaces.size() == 1) {
      command_.action = organization::Action::kRenameSpace;
      command_.id = snapshot.spaces.begin()->first;
    }
    id_ = command_.id;
    Add(std::move(command_));
    for (auto& entry : contents_) {
      if (!entry.space_id.empty()) {
        entry.space_id =
            organization::IsPinScope(entry.space_id) ? organization::PinScope(id_) : id_;
      }
      Add(std::move(entry));
    }
    contents_.clear();
  }

  void Add(organization::Command command) {
    const size_t size = organization::Fingerprint(command).size() + 16;
    if (batches_.empty() || batches_.back().commands.size() >= kBatchCommands ||
        batches_.back().fingerprint + size > kBatchFingerprint) {
      batches_.emplace_back();
    }
    batches_.back().fingerprint += size;
    batches_.back().commands.push_back(std::move(command));
  }

  base::RepeatingClosure Retrier() {
    return base::BindRepeating(
        [](base::WeakPtr<GroupSpaceCreator> self) {
          base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
              FROM_HERE, base::BindOnce(&GroupSpaceCreator::Try, self));
        },
        weak_.GetWeakPtr());
  }

  void Wait(base::CallbackListSubscription subscription) {
    subscription_ = std::move(subscription);
    if (timeout_.IsRunning()) return;
    timeout_.Start(FROM_HERE, base::Seconds(10),
                   base::BindOnce(&GroupSpaceCreator::Finish, weak_.GetWeakPtr(), false));
  }

  void Committed(organization::CommitResult result) {
    if (result.error != organization::Error::kNone &&
        result.error != organization::Error::kReplay) {
      return Finish(false);
    }
    if (++next_ == batches_.size()) return Finish(true);
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&GroupSpaceCreator::Try, weak_.GetWeakPtr()));
  }

  void Finish(bool success) {
    if (success && browser_) {
      if (tokens_) aux_theme::SaveTokens(browser_->GetProfile(), id_, std::move(*tokens_));
      if (auto* window = AuxOrganizationWindowController::FromBrowser(browser_.get()))
        window->SelectSpace(id_);
      if (!extensions_.empty()) {
        aux_import::InstallChromiumExtensions(browser_->GetProfile(), extensions_);
      }
    }
    delete this;
  }

  base::WeakPtr<BrowserWindowInterface> browser_;
  organization::Command command_;
  std::optional<base::DictValue> tokens_;
  const bool fresh_;
  std::vector<organization::Command> contents_;
  base::ListValue extensions_;
  std::string id_;
  std::vector<Batch> batches_;
  size_t next_ = 0;
  bool built_ = false;
  base::CallbackListSubscription subscription_;
  base::OneShotTimer timeout_;
  base::WeakPtrFactory<GroupSpaceCreator> weak_{this};
};
}  // namespace

namespace {
constexpr int kCardPadH = 10;
constexpr int kCardDotSize = 14;
constexpr int kCardDotGap = 8;
constexpr int kCardTextGap = 2;
constexpr int kCardDefaultWidth = 220;
}  // namespace

SpaceSignInCard::SpaceSignInCard(PressedCallback callback,
                                 base::RepeatingClosure on_navigate,
                                 std::u16string title,
                                 std::u16string description,
                                 int pos_in_set)
    : views::Button(std::move(callback)), on_navigate_(std::move(on_navigate)) {
  SetAnimateOnStateChange(false);
  StyleAuxFocusRing(this, /*inside=*/false, &Radius);
  dot_ = AddChildView(std::make_unique<RadioDot>());
  title_label_ = AddChildView(MakeLabel(title, 13, gfx::Font::Weight::MEDIUM));
  title_label_->SetMultiLine(true);
  title_label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  title_label_->SetCanProcessEventsWithinSubtree(false);
  desc_label_ = AddChildView(MakeLabel(description, 12, gfx::Font::Weight::NORMAL));
  desc_label_->SetMultiLine(true);
  desc_label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  desc_label_->SetCanProcessEventsWithinSubtree(false);
  auto& ax = GetViewAccessibility();
  ax.SetRole(ax::mojom::Role::kRadioButton);
  ax.SetName(title);
  ax.SetDescription(description);
  ax.SetPosInSet(pos_in_set);
  ax.SetSetSize(2);
  ax.SetCheckedState(ax::mojom::CheckedState::kFalse);
}

SpaceSignInCard::~SpaceSignInCard() = default;

void SpaceSignInCard::SetSelected(bool selected) {
  selected_ = selected;
  dot_->SetSelected(selected);
  SetFocusBehavior(selected ? FocusBehavior::ALWAYS : FocusBehavior::ACCESSIBLE_ONLY);
  GetViewAccessibility().SetCheckedState(
      selected ? ax::mojom::CheckedState::kTrue : ax::mojom::CheckedState::kFalse);
  UpdateColors();
  SchedulePaint();
}

void SpaceSignInCard::SetVerticalPadding(int pad_v) {
  if (pad_v_ == pad_v) return;
  pad_v_ = pad_v;
  PreferredSizeChanged();
  InvalidateLayout();
}

gfx::Size SpaceSignInCard::CalculatePreferredSize(const views::SizeBounds& available_size) const {
  const bool bounded =
      available_size.width().is_bounded() && available_size.width().value() > 0;
  const int measure_w =
      bounded ? available_size.width().value() : (width() > 0 ? width() : kCardDefaultWidth);
  const int text_w = std::max(40, measure_w - 2 * kCardPadH - kCardDotSize - kCardDotGap);
  const int title_h = title_label_->GetHeightForWidth(text_w);
  const int desc_h = desc_label_->GetHeightForWidth(text_w);
  const int content_h = std::max(kCardDotSize, title_h + kCardTextGap + desc_h);
  return gfx::Size(bounded ? measure_w : 0, content_h + 2 * pad_v_);
}

void SpaceSignInCard::Layout(PassKey) {
  const int text_x = kCardPadH + kCardDotSize + kCardDotGap;
  const int text_w = std::max(0, width() - text_x - kCardPadH);
  const int title_h = title_label_->GetHeightForWidth(text_w);
  const int desc_h = desc_label_->GetHeightForWidth(text_w);
  const int first_line_h = title_label_->GetLineHeight();
  const int dot_y = pad_v_ + std::max(0, (first_line_h - kCardDotSize) / 2);
  dot_->SetBounds(kCardPadH, dot_y, kCardDotSize, kCardDotSize);
  title_label_->SetBounds(text_x, pad_v_, text_w, title_h);
  desc_label_->SetBounds(text_x, pad_v_ + title_h + kCardTextGap, text_w, desc_h);
  LayoutSuperclass<views::Button>(this);
}

bool SpaceSignInCard::OnKeyPressed(const ui::KeyEvent& event) {
  // Return submits the sheet via AuxSpaceCreateView::AcceleratorPressed.
  if (event.key_code() == ui::VKEY_RETURN) return false;
  if (event.key_code() == ui::VKEY_SPACE) {
    NotifyClick(event);
    return true;
  }
  if (event.key_code() == ui::VKEY_UP || event.key_code() == ui::VKEY_DOWN ||
      event.key_code() == ui::VKEY_LEFT || event.key_code() == ui::VKEY_RIGHT) {
    if (on_navigate_) on_navigate_.Run();
    return true;
  }
  return views::Button::OnKeyPressed(event);
}

void SpaceSignInCard::StateChanged(ButtonState old_state) {
  views::Button::StateChanged(old_state);
  dot_->SetEnabledVisual(GetEnabled());
  UpdateColors();
  SchedulePaint();
}

void SpaceSignInCard::OnThemeChanged() {
  views::Button::OnThemeChanged();
  UpdateColors();
  SchedulePaint();
}

void SpaceSignInCard::PaintButtonContents(gfx::Canvas* canvas) {
  if (!GetWidget()) return;
  const SkColor ink = Ink(*this);
  const bool hot = GetEnabled() && (GetState() == STATE_HOVERED || GetState() == STATE_PRESSED);
  const float radius = static_cast<float>(Radius());
  const gfx::RectF bounds(GetLocalBounds());
  cc::PaintFlags fill;
  fill.setAntiAlias(true);
  fill.setColor(SkColorSetA(ink, selected_ ? (hot ? 0x26 : 0x1f) : (hot ? 0x1c : 0x10)));
  canvas->DrawRoundRect(bounds, radius, fill);
  cc::PaintFlags stroke;
  stroke.setAntiAlias(true);
  stroke.setStyle(cc::PaintFlags::kStroke_Style);
  const float stroke_w = selected_ ? 1.5f : 1.f;
  stroke.setStrokeWidth(stroke_w);
  stroke.setColor(SkColorSetA(ink, selected_ ? 0x66 : (hot ? 0x2e : 0x1c)));
  gfx::RectF inset = bounds;
  inset.Inset(stroke_w / 2.f);
  canvas->DrawRoundRect(inset, std::max(0.f, radius - stroke_w / 2.f), stroke);
}

void SpaceSignInCard::UpdateColors() {
  if (!GetWidget()) return;
  const SkColor ink = Ink(*this);
  const bool enabled = GetEnabled();
  title_label_->SetEnabledColor(SkColorSetA(ink, enabled ? 0xff : 0x66));
  desc_label_->SetEnabledColor(SkColorSetA(ink, enabled ? 0xbf : 0x4d));
}
BEGIN_METADATA(SpaceSignInCard)
END_METADATA

AuxSpaceCreateView::AuxSpaceCreateView(BrowserWindowInterface& browser,
                                       base::OnceClosure done)
    : browser_(browser.GetWeakPtr()), profile_(browser.GetProfile()->GetWeakPtr()),
      done_(std::move(done)) {
  if (auto* window = AuxOrganizationWindowController::FromBrowser(&browser))
    preview_space_ = window->ThemePreviewScope();
  outer_layout_ = SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kVertical,
      gfx::Insets::TLBR(0, 0, layout_metrics_.outer_bottom_inset, 0)));
  outer_layout_->set_cross_axis_alignment(
      views::BoxLayout::CrossAxisAlignment::kStretch);
  // A short window scrolls the form; Create and Cancel always stay in view.
  scroll_ = AddChildView(std::make_unique<views::ScrollView>());
  scroll_->ClipHeightTo(0, 0);
  scroll_->SetBackgroundColor(std::nullopt);
  scroll_->SetDrawOverflowIndicator(false);
  scroll_->SetHorizontalScrollBarMode(views::ScrollView::ScrollBarMode::kDisabled);
  // The sidebar's own scroll bar: it fades in over the form while scrolling,
  // never a track beside it, even where macOS always shows scroll bars.
  scroll_->SetVerticalScrollBar(std::make_unique<tabs::RoundedScrollBar>());
  outer_layout_->SetFlexForView(scroll_, 1);
  form_ = scroll_->SetContents(std::make_unique<views::View>());
  // 8px pill edge for fields and buttons; text sits on the 16px content edge.
  form_layout_ = form_->SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kVertical,
      gfx::Insets::TLBR(layout_metrics_.form_top_inset, 8,
                        layout_metrics_.form_bottom_inset, 8)));
  form_layout_->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStretch);
  icon_row_ = form_->AddChildView(std::make_unique<views::View>());
  icon_row_->SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kHorizontal))
      ->set_main_axis_alignment(views::BoxLayout::MainAxisAlignment::kCenter);
  icon_button_ = icon_row_->AddChildView(std::make_unique<SpaceIconButton>(
      base::BindRepeating(&AuxSpaceCreateView::ChooseIcon, base::Unretained(this))));
  title_ = form_->AddChildView(MakeLabel(l10n_util::GetStringUTF16(IDS_AUX_CREATE_SPACE),
                                   16, gfx::Font::Weight::SEMIBOLD));
  title_->SetHorizontalAlignment(gfx::ALIGN_CENTER);
  title_->GetViewAccessibility().SetRole(ax::mojom::Role::kHeading);
  description_ = form_->AddChildView(MakeLabel(
      l10n_util::GetStringUTF16(IDS_AUX_SPACE_CREATE_DESCRIPTION), 12,
      gfx::Font::Weight::NORMAL));
  description_->SetMultiLine(true);
  description_->SetHorizontalAlignment(gfx::ALIGN_CENTER);
  field_ = form_->AddChildView(std::make_unique<views::View>());
  field_->SetPreferredSize(gfx::Size(0, kFieldHeight));
  field_->SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kHorizontal, gfx::Insets::VH(0, 8), 8))
      ->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
  name_ = field_->AddChildView(std::make_unique<views::Textfield>());
  name_->SetController(this);
  // An empty border also drops the default focus ring; the fill shows focus.
  name_->SetBorder(views::CreateEmptyBorder(gfx::Insets()));
  name_->SetBackgroundEnabled(false);
  name_->SetBackgroundColor(SK_ColorTRANSPARENT);
  name_->SetFontList(Font(13, gfx::Font::Weight::NORMAL));
  name_->SetPlaceholderText(l10n_util::GetStringUTF16(IDS_AUX_SPACE_NAME_PLACEHOLDER));
  name_->GetViewAccessibility().SetName(
      l10n_util::GetStringUTF16(IDS_AUX_SPACE_NAME_PLACEHOLDER));
  static_cast<views::BoxLayout*>(field_->GetLayoutManager())->SetFlexForView(name_, 1);
  saving_ = field_->AddChildView(std::make_unique<views::Throbber>(14));
  saving_->SetVisible(false);
  name_focus_.Observe(name_.get());
  color_label_ = form_->AddChildView(MakeLabel(l10n_util::GetStringUTF16(IDS_AUX_SPACE_COLOR),
                                         12, gfx::Font::Weight::MEDIUM));
  color_label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  swatch_row_ = form_->AddChildView(std::make_unique<SwatchRow>());
  swatch_row_->SetProperty(views::kMarginsKey, gfx::Insets::VH(0, 4));
  const auto add = [&](SpaceSwatch::Kind kind, std::vector<SkColor> colors,
                       std::u16string name, views::Button::PressedCallback pressed) {
    swatches_.push_back(swatch_row_->AddChildView(std::make_unique<SpaceSwatch>(
        std::move(pressed), kind, std::move(colors), std::move(name))));
  };
  add(SpaceSwatch::Kind::kProfile, {}, l10n_util::GetStringUTF16(IDS_AUX_SPACE_COLOR_PROFILE),
      base::BindRepeating(&AuxSpaceCreateView::ChooseSolid, base::Unretained(this), 0,
                          std::nullopt));
  const auto& presets = AuxThemePresets();
  for (size_t i = 0; i < presets.size(); ++i) {
    add(SpaceSwatch::Kind::kColor, presets[i].colors,
        l10n_util::GetStringUTF16(presets[i].name_id),
        base::BindRepeating(&AuxSpaceCreateView::ChooseSolid, base::Unretained(this),
                            swatches_.size(), std::make_optional(i)));
    swatches_.back()->SetTheme(AuxThemeTokensFor(presets[i]));
  }
  add(SpaceSwatch::Kind::kCustom, {}, l10n_util::GetStringUTF16(IDS_AUX_SPACE_COLOR_CUSTOM),
      base::BindRepeating(&AuxSpaceCreateView::ChooseCustomColor, base::Unretained(this)));
  swatches_.front()->SetSelected(true);
  // Its own light or dark, beside its colors; it starts as Aux is now. A
  // Space's own mode wins over Settings › Appearance › Theme, which shows and
  // changes it while that Space is open (aux_browser_preferences_api.cc).
  mode_label_ = form_->AddChildView(MakeLabel(l10n_util::GetStringUTF16(IDS_AUX_SPACE_MODE),
                                              12, gfx::Font::Weight::MEDIUM));
  mode_label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  mode_model_ = std::make_unique<ui::SimpleComboboxModel>(std::vector<ui::SimpleComboboxModel::Item>{
      ui::SimpleComboboxModel::Item(l10n_util::GetStringUTF16(IDS_AUX_THEME_MODE_AUTO)),
      ui::SimpleComboboxModel::Item(l10n_util::GetStringUTF16(IDS_AUX_THEME_MODE_LIGHT)),
      ui::SimpleComboboxModel::Item(l10n_util::GetStringUTF16(IDS_AUX_THEME_MODE_DARK))});
  mode_ = form_->AddChildView(std::make_unique<views::Combobox>(mode_model_.get()));
  switch (ThemeServiceFactory::GetForProfile(profile_.get())->GetBrowserColorScheme()) {
    case ThemeService::BrowserColorScheme::kLight: mode_->SetSelectedIndex(1); break;
    case ThemeService::BrowserColorScheme::kDark: mode_->SetSelectedIndex(2); break;
    default: mode_->SetSelectedIndex(0); break;
  }
  mode_->GetViewAccessibility().SetName(l10n_util::GetStringUTF16(IDS_AUX_SPACE_MODE));
  mode_->SetCallback(base::BindRepeating(&AuxSpaceCreateView::ModeChosen, base::Unretained(this)));
  // The mode shown is the one the Space gets, chosen or not.
  draft_ = WithMode(std::nullopt);
  // Sign-ins & cookies: Separate sign-ins is always the default so new Spaces
  // keep their own cookies, logins, history, and extensions unless opted in.
  sign_ins_label_ = form_->AddChildView(MakeLabel(
      l10n_util::GetStringUTF16(IDS_AUX_SPACE_SIGN_INS), 12, gfx::Font::Weight::MEDIUM));
  sign_ins_label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  sign_ins_group_ = form_->AddChildView(std::make_unique<views::View>());
  sign_ins_layout_ = sign_ins_group_->SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kVertical, gfx::Insets(),
      layout_metrics_.sign_in_card_gap));
  sign_ins_layout_->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStretch);
  sign_ins_group_->GetViewAccessibility().SetRole(ax::mojom::Role::kRadioGroup);
  sign_ins_group_->GetViewAccessibility().SetName(
      l10n_util::GetStringUTF16(IDS_AUX_SPACE_SIGN_INS));
  const std::u16string active_space_name = ActiveSpaceName(browser);
  const std::u16string share_title = active_space_name.empty()
      ? l10n_util::GetStringUTF16(IDS_AUX_SPACE_SIGN_INS_SHARE_CURRENT_TITLE)
      : l10n_util::GetStringFUTF16(IDS_AUX_SPACE_SIGN_INS_SHARE_TITLE, active_space_name);
  separate_card_ = sign_ins_group_->AddChildView(std::make_unique<SpaceSignInCard>(
      base::BindRepeating(&AuxSpaceCreateView::SelectSignInMode, base::Unretained(this), true, true),
      base::BindRepeating(&AuxSpaceCreateView::SelectSignInMode, base::Unretained(this), false, true),
      l10n_util::GetStringUTF16(IDS_AUX_SPACE_SIGN_INS_SEPARATE_TITLE),
      l10n_util::GetStringUTF16(IDS_AUX_SPACE_SIGN_INS_SEPARATE_DESC),
      /*pos_in_set=*/1));
  share_card_ = sign_ins_group_->AddChildView(std::make_unique<SpaceSignInCard>(
      base::BindRepeating(&AuxSpaceCreateView::SelectSignInMode, base::Unretained(this), false, true),
      base::BindRepeating(&AuxSpaceCreateView::SelectSignInMode, base::Unretained(this), true, true),
      share_title,
      l10n_util::GetStringUTF16(IDS_AUX_SPACE_SIGN_INS_SHARE_DESC),
      /*pos_in_set=*/2));
  // An isolated Space starts with no extensions; these reinstall in one step.
  auto list = std::make_unique<views::View>();
  list->SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kVertical, gfx::Insets::VH(0, 8), 4))
      ->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStart);
  for (const auto& extension : extensions::ExtensionRegistry::Get(profile_.get())->enabled_extensions()) {
    if (!extension->from_webstore() || !extension->is_extension()) continue;
    GURL update_url = extensions::ManifestURL::GetUpdateURL(extension.get());
    if (!update_url.is_valid()) {
      update_url = extension_urls::GetWebstoreUpdateUrl();
    }
    installable_extensions_.emplace_back(extension->id(), std::move(update_url));
    extension_boxes_.push_back(list->AddChildView(std::make_unique<views::Checkbox>(
        base::UTF8ToUTF16(extension->name()))));
  }
  extensions_label_ = form_->AddChildView(MakeLabel(l10n_util::GetStringUTF16(IDS_AUX_SPACE_ADD_EXTENSIONS),
                                              12, gfx::Font::Weight::MEDIUM));
  extensions_label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  extensions_ = form_->AddChildView(std::make_unique<views::ScrollView>());
  extensions_->SetBackgroundColor(std::nullopt);
  extensions_->SetHorizontalScrollBarMode(views::ScrollView::ScrollBarMode::kDisabled);
  extensions_->SetVerticalScrollBar(std::make_unique<tabs::RoundedScrollBar>());
  extensions_->SetOverflowGradientMask(views::ScrollView::GradientDirection::kVerticalLeading);
  extensions_->ClipHeightTo(0, kExtensionsListHeight);
  extensions_->SetContents(std::move(list));
  SelectSignInMode(/*separate=*/true, /*move_focus=*/false);
  error_ = form_->AddChildView(MakeLabel(std::u16string(), 12, gfx::Font::Weight::NORMAL));
  error_->SetMultiLine(true);
  error_->SetVisible(false);
  create_ = AddChildView(std::make_unique<SheetButton>(
      base::BindRepeating(&AuxSpaceCreateView::Create, base::Unretained(this)),
      l10n_util::GetStringUTF16(IDS_AUX_CREATE_SPACE_BUTTON), true));
  cancel_ = AddChildView(std::make_unique<SheetButton>(
      base::BindRepeating(&AuxSpaceCreateView::Finish, base::Unretained(this)),
      l10n_util::GetStringUTF16(IDS_APP_CANCEL), false));
  cancel_->SetProperty(views::kMarginsKey, gfx::Insets::VH(0, 8));
  ApplyLayoutMetrics(SpaceCreateLayoutMetrics(), /*force=*/true);
  AddAccelerator(ui::Accelerator(ui::VKEY_ESCAPE, ui::EF_NONE));
  AddAccelerator(ui::Accelerator(ui::VKEY_RETURN, ui::EF_NONE));
  UpdateCreateEnabled();
}
AuxSpaceCreateView::~AuxSpaceCreateView() {
  // A window closing under the panel must not leave its preview behind.
  if (previewing_ && profile_ && aux_theme::IsPreviewing(profile_.get(), preview_space_))
    aux_theme::EndPreviewLater(profile_.get());
}
void AuxSpaceCreateView::FocusName() { name_->RequestFocus(); }
void AuxSpaceCreateView::Layout(PassKey) {
  const int viewport_height = std::max(0, height() - kNominalFooterHeight);
  ApplyLayoutMetrics(SpaceCreateLayoutMetricsForHeight(viewport_height));
  LayoutSuperclass<views::View>(this);
}
void AuxSpaceCreateView::ApplyLayoutMetrics(const SpaceCreateLayoutMetrics& metrics,
                                            bool force) {
  if (!force && layout_metrics_ == metrics) return;
  layout_metrics_ = metrics;
  outer_layout_->set_inside_border_insets(
      gfx::Insets::TLBR(0, 0, metrics.outer_bottom_inset, 0));
  form_layout_->set_inside_border_insets(
      gfx::Insets::TLBR(metrics.form_top_inset, 8, metrics.form_bottom_inset, 8));
  icon_row_->SetProperty(views::kMarginsKey,
                         gfx::Insets::TLBR(0, 0, metrics.icon_bottom_gap, 0));
  title_->SetProperty(views::kMarginsKey,
                      gfx::Insets::TLBR(0, 8, metrics.title_bottom_gap, 8));
  description_->SetProperty(
      views::kMarginsKey,
      gfx::Insets::TLBR(0, 8, metrics.description_bottom_gap, 8));
  const gfx::Insets section_label_margins =
      gfx::Insets::TLBR(metrics.section_top_gap, 8, metrics.label_bottom_gap, 8);
  color_label_->SetProperty(views::kMarginsKey, section_label_margins);
  swatch_row_->SetRowGap(metrics.swatch_row_gap);
  mode_label_->SetProperty(views::kMarginsKey, section_label_margins);
  sign_ins_label_->SetProperty(views::kMarginsKey, section_label_margins);
  sign_ins_layout_->set_between_child_spacing(metrics.sign_in_card_gap);
  if (separate_card_) separate_card_->SetVerticalPadding(metrics.card_pad_v);
  if (share_card_) share_card_->SetVerticalPadding(metrics.card_pad_v);
  if (sign_ins_group_) sign_ins_group_->InvalidateLayout();
  extensions_label_->SetProperty(views::kMarginsKey, section_label_margins);
  error_->SetProperty(views::kMarginsKey,
                      gfx::Insets::TLBR(metrics.section_top_gap, 8, 0, 8));
  create_->SetProperty(
      views::kMarginsKey,
      gfx::Insets::TLBR(metrics.footer_top_gap, 8, metrics.footer_button_gap, 8));
  if (form_) form_->InvalidateLayout();
}
bool AuxSpaceCreateView::AcceleratorPressed(const ui::Accelerator& accelerator) {
  // Only while focus is in the panel; a page keeps its own Escape.
  auto* focus = GetFocusManager();
  auto* focused = focus ? focus->GetFocusedView() : nullptr;
  if (!Contains(focused)) return false;
  if (accelerator.key_code() == ui::VKEY_ESCAPE) {
    Finish();
    return true;
  }
  // Enter creates from anywhere in the panel; the name field handles its own
  // (an input method may be composing), and controls keep theirs.
  if (accelerator.key_code() != ui::VKEY_RETURN || focused == name_ ||
      focused == cancel_ || views::IsViewClass<views::Checkbox>(focused))
    return false;
  Create();
  return true;
}
void AuxSpaceCreateView::OnThemeChanged() {
  views::View::OnThemeChanged();
  const SkColor ink = Ink(*this);
  title_->SetEnabledColor(ink);
  description_->SetEnabledColor(SkColorSetA(ink, 0xb3));
  color_label_->SetEnabledColor(SkColorSetA(ink, 0xb3));
  mode_label_->SetEnabledColor(SkColorSetA(ink, 0xb3));
  sign_ins_label_->SetEnabledColor(SkColorSetA(ink, 0xb3));
  extensions_label_->SetEnabledColor(SkColorSetA(ink, 0xb3));
  error_->SetEnabledColor(SkColorSetA(ink, 0xb3));
  // The profile swatch and the icon follow the profile's current color.
  const auto profile_color = profile_
      ? aux_theme::SpaceColor(profile_.get(), std::string()) : std::nullopt;
  swatches_.front()->SetColor(profile_color);
  // A draft with no tint of its own is the profile's colors with a mode.
  const auto draft_color = ThemeColor(draft_);
  icon_button_->Set(icon_, draft_color ? draft_color : profile_color);
  UpdateFieldFill();
}
void AuxSpaceCreateView::UpdateFieldFill() {
  if (!GetWidget()) return;
  // Same fills as the sidebar address field: soft at rest, brighter focused.
  field_->SetBackground(views::CreateRoundedRectBackground(
      SkColorSetA(Ink(*this), name_->HasFocus() ? 0x29 : 0x14), static_cast<float>(Radius())));
  // The mode menu wears the name field's fill too, so the panel reads as one surface on any theme,
  // in place of the stock dark box and outline.
  if (mode_) {
    mode_->SetBackground(views::CreateRoundedRectBackground(
        SkColorSetA(Ink(*this), 0x14), static_cast<float>(Radius())));
    mode_->SetBorder(views::CreateRoundedRectBorder(1, Radius(), SK_ColorTRANSPARENT));
  }
}
void AuxSpaceCreateView::OnViewFocused(views::View*) { UpdateFieldFill(); }
void AuxSpaceCreateView::OnViewBlurred(views::View*) { UpdateFieldFill(); }
std::u16string AuxSpaceCreateView::Name() const {
  return std::u16string(base::TrimWhitespace(name_->GetText(), base::TRIM_ALL));
}
void AuxSpaceCreateView::ContentsChanged(views::Textfield*, const std::u16string&) {
  error_->SetVisible(false);
  UpdateCreateEnabled();
}
bool AuxSpaceCreateView::HandleKeyEvent(views::Textfield* sender,
                                        const ui::KeyEvent& event) {
  if (event.type() != ui::EventType::kKeyPressed || sender->IsIMEComposing())
    return false;
  if (event.key_code() == ui::VKEY_RETURN) { Create(); return true; }
  if (event.key_code() == ui::VKEY_ESCAPE) { Finish(); return true; }
  return false;
}
void AuxSpaceCreateView::UpdateCreateEnabled() {
  create_->SetEnabled(!pending_ && !Name().empty());
  // While the Space is being saved nothing can change under it, and the
  // panel can't be dismissed half-way (that left a Space with no theme).
  if (cancel_) cancel_->SetEnabled(!pending_);
  if (name_) name_->SetReadOnly(pending_);
  if (icon_button_) icon_button_->SetEnabled(!pending_);
  for (auto& swatch : swatches_) swatch->SetEnabled(!pending_);
  if (mode_) mode_->SetEnabled(!pending_);
  if (separate_card_) separate_card_->SetEnabled(!pending_);
  if (share_card_) share_card_->SetEnabled(!pending_);
  for (auto& box : extension_boxes_) box->SetEnabled(!pending_);
  if (saving_) {
    saving_->SetVisible(pending_);
    if (pending_) saving_->Start(); else saving_->Stop();
  }
}
void AuxSpaceCreateView::ModeChosen() {
  draft_ = WithMode(color_ ? std::make_optional(color_->Clone()) : std::nullopt);
  Preview();
  OnThemeChanged();
}
std::optional<base::DictValue> AuxSpaceCreateView::WithMode(
    std::optional<base::DictValue> tokens) const {
  if (!profile_) return tokens;
  const size_t mode = mode_->GetSelectedIndex().value_or(0);
  // A Space with no theme of its own follows the system (an absent scheme
  // reads as "system", aux_space_theme_scheme.h), which is what Auto shows.
  if (!tokens && mode == 0) return tokens;
  if (!tokens) tokens = aux_theme::GetTokens(profile_.get(), std::string());
  tokens->Set("scheme", mode == 1 ? "light" : mode == 2 ? "dark" : "system");
  return tokens;
}
void AuxSpaceCreateView::SelectSignInMode(bool separate, bool move_focus) {
  separate_sign_ins_ = separate;
  if (separate_card_) separate_card_->SetSelected(separate);
  if (share_card_) share_card_->SetSelected(!separate);
  DataChosen();
  if (move_focus) {
    if (auto* target = separate ? separate_card_.get() : share_card_.get())
      target->RequestFocus();
  }
}
void AuxSpaceCreateView::DataChosen() {
  const bool offer = !installable_extensions_.empty() && separate_sign_ins_;
  extensions_label_->SetVisible(offer);
  extensions_->SetVisible(offer);
  if (auto* parent = extensions_->parent()) parent->InvalidateLayout();
}
void AuxSpaceCreateView::ChooseIcon() {
  // A second press on the icon closes the picker.
  if (auto picker = ShowAuxEmojiPicker(
          icon_button_, base::BindOnce(&AuxSpaceCreateView::SetIcon, weak_.GetWeakPtr())))
    SetPopupToggle(*icon_button_, *picker);
}
void AuxSpaceCreateView::SetIcon(std::u16string icon) {
  icon_ = std::move(icon);
  OnThemeChanged();
  // Picking an icon first should leave typing the name one keystroke away.
  if (name_->GetText().empty()) FocusName();
}
void AuxSpaceCreateView::ChooseSolid(size_t swatch, std::optional<size_t> preset) {
  ChooseColor(swatch, preset ? std::make_optional(AuxThemeTokensFor(AuxThemePresets()[*preset]))
                             : std::nullopt);
}
void AuxSpaceCreateView::ChooseColor(size_t swatch, std::optional<base::DictValue> tokens) {
  for (size_t i = 0; i < swatches_.size(); ++i) swatches_[i]->SetSelected(i == swatch);
  color_ = std::move(tokens);
  draft_ = WithMode(color_ ? std::make_optional(color_->Clone()) : std::nullopt);
  Preview();
  OnThemeChanged();
}
void AuxSpaceCreateView::ChooseCustomColor() {
  if (!profile_) return;
  // The picker's Mode and the sheet's are one choice: it opens on the
  // sheet's, and what it closes on shows here (CustomColorChosen).
  auto tokens = WithMode(draft_ ? draft_->Clone()
                                : aux_theme::GetTokens(profile_.get(), std::string()));
  ShowAuxThemeDraftPicker(swatches_.back(), profile_.get(), preview_space_,
                          std::move(*tokens),
                          base::BindOnce(&AuxSpaceCreateView::CustomColorChosen,
                                         weak_.GetWeakPtr()));
}
void AuxSpaceCreateView::CustomColorChosen(std::optional<base::DictValue> tokens) {
  if (tokens) {
    const auto* scheme = tokens->FindString("scheme");
    mode_->SetSelectedIndex(!scheme ? 0 : *scheme == "light" ? 1 : *scheme == "dark" ? 2 : 0);
    swatches_.back()->SetColor(ThemeColor(tokens));
    ChooseColor(swatches_.size() - 1, std::move(tokens));
    return;
  }
  // Escape in the picker: back to what was chosen before it opened.
  Preview();
}
void AuxSpaceCreateView::Preview() {
  if (!profile_) return;
  if (!draft_) { EndPreview(); return; }
  previewing_ = aux_theme::PreviewTokens(profile_.get(), preview_space_, *draft_);
}
void AuxSpaceCreateView::EndPreview() {
  if (previewing_ && profile_) aux_theme::EndPreview(profile_.get(), preview_space_);
  previewing_ = false;
}
void AuxSpaceCreateView::Create() {
  const std::u16string name = Name();
  if (pending_ || !browser_ || !done_) return;
  if (name.empty()) {
    ShowError(l10n_util::GetStringUTF16(IDS_AUX_SPACE_NAME_REQUIRED));
    FocusName();
    return;
  }
  if (name.size() > kMaxSpaceNameLength) {
    ShowError(l10n_util::GetStringUTF16(IDS_AUX_SPACE_NAME_TOO_LONG));
    FocusName();
    return;
  }
  organization::Command command;
  command.action = organization::Action::kCreateSpace;
  command.id = base::Uuid::GenerateRandomV4().AsLowercaseString();
  command.title = base::UTF16ToUTF8(name);
  command.icon = base::UTF16ToUTF8(icon_);
  command.index = std::numeric_limits<uint64_t>::max();
  std::string id = command.id;
  // Its own data: a new group, which the window moves to, and the Space is
  // made there. The panel is done here; the switch carries on without it.
  if (separate_sign_ins_) {
    std::optional<base::DictValue> tokens = draft_ ? std::make_optional(draft_->Clone()) : std::nullopt;
    base::ListValue extensions_to_install;
    for (size_t i = 0; i < extension_boxes_.size(); ++i) {
      if (extension_boxes_[i]->GetChecked()) {
        extensions_to_install.Append(
            base::DictValue()
                .Set("id", installable_extensions_[i].first)
                .Set("updateUrl", installable_extensions_[i].second.spec()));
      }
    }
    ProfileManager::CreateMultiProfileAsync(
        name, profiles::GetPlaceholderAvatarIndex(), false, base::BindOnce(
        [](base::WeakPtr<BrowserWindowInterface> browser, organization::Command command,
           std::optional<base::DictValue> tokens, base::ListValue extensions_to_install,
           Profile* profile) {
          if (browser && profile)
            CreateSpaceInGroup(browser, profile->GetPath(), std::move(command), std::move(tokens),
                               true, {}, std::move(extensions_to_install));
        }, browser_, std::move(command), std::move(tokens), std::move(extensions_to_install)));
    Finish();
    return;
  }
  pending_ = true;
  error_->SetVisible(false);
  UpdateCreateEnabled();
  RunOrganizationCommands(browser_, {std::move(command)},
      base::BindOnce(&AuxSpaceCreateView::Created, weak_.GetWeakPtr(), std::move(id)));
}
void AuxSpaceCreateView::Created(std::string id, organization::CommitResult result) {
  pending_ = false;
  UpdateCreateEnabled();
  if (result.error != organization::Error::kNone) {
    ShowError(OrganizationErrorMessage(result.error));
    UpdateCreateEnabled();
    return;
  }
  // The chosen color becomes the Space's own theme. The preview showed in
  // this window's own scope, which saving the Space leaves alone, so the
  // sheet ends it: the window then shows the new Space's saved theme.
  if (draft_ && profile_) aux_theme::SaveTokens(profile_.get(), id, draft_->Clone());
  EndPreview();
  if (auto* window = AuxOrganizationWindowController::FromBrowser(browser_.get()))
    window->SelectSpace(id);
  Finish();
}
// static
void AuxSpaceCreateView::CreateSpaceInGroup(base::WeakPtr<BrowserWindowInterface> browser,
    base::FilePath group, organization::Command command,
    std::optional<base::DictValue> tokens, bool fresh, std::vector<organization::Command> contents,
    base::ListValue extensions) {
  ProfileSwitchRequest::Dispatch(browser, std::move(group), base::BindOnce(
      [](organization::Command command, std::optional<base::DictValue> tokens, bool fresh,
         std::vector<organization::Command> contents, base::ListValue extensions, Browser* switched) {
        if (!switched) return;
        (new GroupSpaceCreator(switched->GetWeakPtr(), std::move(command), std::move(tokens),
                               fresh, std::move(contents), std::move(extensions)))
            ->Try();
      }, std::move(command), std::move(tokens), fresh, std::move(contents), std::move(extensions)));
}
void AuxSpaceCreateView::ShowError(const std::u16string& message) {
  error_->SetText(message);
  error_->SetVisible(!message.empty());
}
void AuxSpaceCreateView::Finish() {
  // Mid-save the panel stays until the save settles (Created closes it).
  if (pending_) return;
  EndPreview();
  // Posted: the owner removes this view, never inside a button or key handler.
  if (done_)
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE, std::move(done_));
}
BEGIN_METADATA(AuxSpaceCreateView)
END_METADATA
}  // namespace aux
