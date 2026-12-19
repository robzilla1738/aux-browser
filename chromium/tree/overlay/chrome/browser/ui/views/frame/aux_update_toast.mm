// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_update_toast.h"

#import <Foundation/Foundation.h>

#include <algorithm>
#include <cmath>
#include <utility>

#import "chrome/browser/aux_sparkle_updater.h"
#include "base/command_line.h"
#include "base/functional/bind.h"
#include "base/i18n/number_formatting.h"
#include "base/strings/sys_string_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "base/time/time.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/ui/views/frame/aux_capsule.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/grit/generated_resources.h"
#include "third_party/skia/include/core/SkPath.h"
#include "third_party/skia/include/core/SkPathBuilder.h"
#include "third_party/skia/include/core/SkRRect.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/color/color_provider.h"
#include "ui/color/color_provider_key.h"
#include "ui/compositor/layer.h"
#include "ui/compositor/scoped_layer_animation_settings.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/geometry/rrect_f.h"
#include "ui/gfx/geometry/skia_conversions.h"
#include "ui/gfx/geometry/transform.h"
#include "ui/gfx/scoped_canvas.h"
#include "ui/gfx/shadow_value.h"
#include "ui/gfx/skia_paint_util.h"
#include "ui/strings/grit/ui_strings.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/border.h"
#include "ui/views/controls/button/label_button.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/label.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/view_targeter.h"
#include "ui/views/widget/widget.h"

namespace aux {

// The updater's state notification, observed for the toast's life.
struct AuxUpdateToast::Observer {
  ~Observer() { [NSNotificationCenter.defaultCenter removeObserver:token]; }
  id<NSObject> __strong token;
};

namespace {
constexpr int kPaneHeight = 40;
// From the page area's corner.
constexpr int kAreaGap = 16;
// Room around the pane for its shadow.
constexpr gfx::Insets kShadowMargin = gfx::Insets::TLBR(6, 12, 14, 12);
constexpr int kGlyph = 20;
constexpr base::TimeDelta kSlideIn = base::Milliseconds(220);
constexpr base::TimeDelta kSlideOut = base::Milliseconds(160);
constexpr int kSlide = 10;
constexpr float kBlurSigma = 24.f;
// One turn of the waiting ring.
constexpr base::TimeDelta kTurn = base::Milliseconds(900);

// macOS's system blue in the window's mode.
SkColor SystemBlue(bool dark) {
  return dark ? SkColorSetRGB(0x0A, 0x84, 0xFF) : SkColorSetRGB(0x00, 0x7A, 0xFF);
}
bool IsDark(const views::View& view) {
  return view.GetWidget() &&
         view.GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
}
// The pill's words and marks: the blue, held light enough to read on the dark
// glass and deep enough on the light.
SkColor Ink(const views::View& view) {
  const bool dark = IsDark(view);
  return color_utils::AlphaBlend(dark ? SK_ColorWHITE : SK_ColorBLACK, SystemBlue(dark),
                                 static_cast<SkAlpha>(dark ? 0x59 : 0x26));
}

}  // namespace

// The leading mark: a filled square with a down arrow while an update waits,
// a ring that fills as it downloads (and turns while its size is unknown), and
// a filled circle with a check once it is installed.
class UpdateToastGlyph final : public views::View {
  METADATA_HEADER(UpdateToastGlyph, views::View)

 public:
  enum class Kind { kAvailable, kDownloading, kReady };

  UpdateToastGlyph() {
    SetPreferredSize(gfx::Size(kGlyph, kGlyph));
    SetCanProcessEventsWithinSubtree(false);
  }
  void Set(Kind kind, std::optional<double> progress) {
    kind_ = kind;
    progress_ = progress;
    const bool turning = kind_ == Kind::kDownloading && !progress_ &&
                         !gfx::Animation::PrefersReducedMotion();
    if (turning && !timer_.IsRunning()) {
      started_ = base::TimeTicks::Now();
      timer_.Start(FROM_HERE, base::Hertz(60),
                   base::BindRepeating(&views::View::SchedulePaint, base::Unretained(this)));
    } else if (!turning) {
      timer_.Stop();
    }
    SchedulePaint();
  }
  void Stop() { timer_.Stop(); }

  void OnPaint(gfx::Canvas* canvas) override {
    const SkColor ink = Ink(*this);
    const gfx::RectF box(GetLocalBounds());
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    const auto stroke = [&](float width, SkColor color) {
      flags.setStyle(cc::PaintFlags::kStroke_Style);
      flags.setStrokeWidth(width);
      flags.setStrokeCap(cc::PaintFlags::kRound_Cap);
      flags.setStrokeJoin(cc::PaintFlags::kRound_Join);
      flags.setColor(color);
    };
    const float c = box.width() / 2;
    switch (kind_) {
      case Kind::kAvailable: {
        flags.setColor(ink);
        canvas->DrawRoundRect(box, 5, flags);
        const SkColor mark = IsDark(*this) ? SkColorSetRGB(0x10, 0x14, 0x1C) : SK_ColorWHITE;
        stroke(1.8f, mark);
        SkPathBuilder arrow;
        arrow.moveTo(c, 5.5f).lineTo(c, 14).moveTo(c - 4, 10).lineTo(c, 14).lineTo(c + 4, 10);
        canvas->DrawPath(arrow.detach(), flags);
        break;
      }
      case Kind::kDownloading: {
        gfx::RectF ring = box;
        ring.Inset(2.5f);
        stroke(2.5f, SkColorSetA(ink, 0x40));
        canvas->DrawCircle(ring.CenterPoint(), ring.width() / 2, flags);
        stroke(2.5f, ink);
        SkPathBuilder arc;
        if (progress_) {
          arc.addArc(gfx::RectFToSkRect(ring), -90, 360 * std::clamp(*progress_, 0.0, 1.0));
        } else {
          // A quarter of the ring going round, or still under Reduce Motion.
          const double turns = (base::TimeTicks::Now() - started_) / kTurn;
          arc.addArc(gfx::RectFToSkRect(ring), static_cast<float>(360 * (turns - std::floor(turns))) - 90,
                     100);
        }
        canvas->DrawPath(arc.detach(), flags);
        break;
      }
      case Kind::kReady: {
        flags.setColor(ink);
        canvas->DrawCircle(box.CenterPoint(), c, flags);
        const SkColor mark = IsDark(*this) ? SkColorSetRGB(0x10, 0x14, 0x1C) : SK_ColorWHITE;
        stroke(2, mark);
        SkPathBuilder check;
        check.moveTo(c - 4.5f, c + 0.5f).lineTo(c - 1.2f, c + 3.8f).lineTo(c + 4.8f, c - 3.2f);
        canvas->DrawPath(check.detach(), flags);
        break;
      }
    }
  }

 private:
  Kind kind_ = Kind::kAvailable;
  std::optional<double> progress_;
  base::TimeTicks started_;
  base::RepeatingTimer timer_;
};
BEGIN_METADATA(UpdateToastGlyph)
END_METADATA

namespace {
// Download, Relaunch Now and the close: pills of the blue a step stronger
// than the pane, stronger again under the pointer.
class PillButton final : public views::LabelButton {
  METADATA_HEADER(PillButton, views::LabelButton)

 public:
  PillButton(PressedCallback pressed, const std::u16string& text, bool round)
      : views::LabelButton(std::move(pressed), text), round_(round) {
    const int height = kPaneHeight - 2 * kPopupInset - 2;
    SetBorder(views::CreateEmptyBorder(round ? gfx::Insets() : gfx::Insets::VH(0, 12)));
    SetHorizontalAlignment(gfx::ALIGN_CENTER);
    SetLabelStyle(views::style::STYLE_BODY_3_MEDIUM);
    label()->SetSubpixelRenderingEnabled(false);
    SetMinSize(gfx::Size(round ? height : 0, height));
    if (round) SetMaxSize(gfx::Size(height, height));
    views::InstallPillHighlightPathGenerator(this);
  }

 private:
  void OnThemeChanged() override {
    views::LabelButton::OnThemeChanged();
    SetEnabledTextColors(Ink(*this));
    SchedulePaint();
  }
  void StateChanged(ButtonState old_state) override {
    views::LabelButton::StateChanged(old_state);
    SchedulePaint();
  }
  void OnPaintBackground(gfx::Canvas* canvas) override {
    const bool dark = IsDark(*this);
    const SkAlpha rest = dark ? 0x2E : 0x1F;
    const SkAlpha hot = dark ? 0x47 : 0x33;
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(SkColorSetA(SystemBlue(dark), GetState() == STATE_NORMAL ? rest : hot));
    const gfx::RectF bounds(GetLocalBounds());
    canvas->DrawRoundRect(bounds, bounds.height() / 2, flags);
  }
  void PaintButtonContents(gfx::Canvas* canvas) override {
    if (!round_) return;
    // The close: an x in the pill's ink.
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setStyle(cc::PaintFlags::kStroke_Style);
    flags.setStrokeWidth(1.6f);
    flags.setStrokeCap(cc::PaintFlags::kRound_Cap);
    flags.setColor(Ink(*this));
    const gfx::PointF c = gfx::RectF(GetLocalBounds()).CenterPoint();
    constexpr float kArm = 4.f;
    canvas->DrawLine(gfx::PointF(c.x() - kArm, c.y() - kArm), gfx::PointF(c.x() + kArm, c.y() + kArm),
                     flags);
    canvas->DrawLine(gfx::PointF(c.x() + kArm, c.y() - kArm), gfx::PointF(c.x() - kArm, c.y() + kArm),
                     flags);
  }

  const bool round_;
};
BEGIN_METADATA(PillButton)
END_METADATA

}  // namespace
}  // namespace aux

#if !defined(OFFICIAL_BUILD)
// --aux-preview-update-toast (development builds only, which have no
// Sparkle): stands in for the updater behind the same two calls and the same
// state notification, and walks the real toast through its steps. Available,
// then Download (or three seconds) downloads from 0 to 100% over four seconds,
// then Installed; Relaunch Now only ends the preview.
@interface AuxUpdateToastPreview : NSObject
+ (nullable AuxUpdateToastPreview*)shared;
- (NSDictionary*)toastInfo;
- (void)performToastAction:(NSString*)action;
@end

@implementation AuxUpdateToastPreview {
  NSDictionary* __strong _info;
  NSTimer* __strong _timer;
  double _progress;
}

+ (AuxUpdateToastPreview*)shared {
  static AuxUpdateToastPreview* preview = nil;
  if (!preview &&
      base::CommandLine::ForCurrentProcess()->HasSwitch("aux-preview-update-toast")) {
    preview = [[AuxUpdateToastPreview alloc] init];
    [preview post:@{@"status" : @"update_available", @"toastStage" : @"available"}];
    preview->_timer = [NSTimer scheduledTimerWithTimeInterval:3
                                                       target:preview
                                                     selector:@selector(download)
                                                     userInfo:nil
                                                      repeats:NO];
  }
  return preview;
}

- (void)post:(NSDictionary*)info {
  _info = info;
  [NSNotificationCenter.defaultCenter
      postNotificationName:@"AuxSparkleUpdaterStateDidChangeNotification"
                    object:self
                  userInfo:info];
}

- (NSDictionary*)toastInfo {
  return _info;
}

- (void)download {
  [_timer invalidate];
  _progress = 0;
  [self post:@{@"status" : @"updating", @"toastStage" : @"downloading", @"progress" : @0}];
  _timer = [NSTimer scheduledTimerWithTimeInterval:0.08
                                            target:self
                                          selector:@selector(advance)
                                          userInfo:nil
                                           repeats:YES];
}

- (void)advance {
  _progress = std::min(1.0, _progress + 0.02);
  if (_progress < 1) {
    [self post:@{@"status" : @"updating", @"toastStage" : @"downloading",
                 @"progress" : @(_progress)}];
    return;
  }
  [_timer invalidate];
  _timer = nil;
  [self post:@{@"status" : @"nearly_updated", @"toastStage" : @"ready"}];
}

- (void)performToastAction:(NSString*)action {
  if ([action isEqualToString:@"download"] && [_info[@"toastStage"] isEqual:@"available"]) {
    [self download];
  } else if ([action isEqualToString:@"relaunch"]) {
    [_timer invalidate];
    _timer = nil;
    [self post:@{@"status" : @"idle"}];
  }
}
@end
#endif

namespace aux {
namespace {
id SparkleUpdater() {
  Class updater_class = NSClassFromString(@"AuxSparkleUpdater");
  if (id updater = updater_class ? [updater_class sharedUpdater] : nil) return updater;
#if !defined(OFFICIAL_BUILD)
  return [AuxUpdateToastPreview shared];
#else
  return nil;
#endif
}

std::pair<std::optional<std::string>, std::optional<double>> Read(NSDictionary* info) {
  std::optional<std::string> stage;
  std::optional<double> progress;
  if (NSString* value = info[@"toastStage"]; [value isKindOfClass:NSString.class])
    stage = base::SysNSStringToUTF8(value);
  if (NSNumber* value = info[@"progress"]; [value isKindOfClass:NSNumber.class])
    progress = std::clamp(value.doubleValue, 0.0, 1.0);
  return {stage, progress};
}
}  // namespace

AuxUpdateToast::AuxUpdateToast(views::View* area) : area_(area) {
  auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kHorizontal,
      gfx::Insets::TLBR(0, 12, 0, kPopupInset + 1) + kShadowMargin, 10));
  layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
  SetProperty(views::kViewIgnoredByLayoutKey, true);
  SetEventTargeter(std::make_unique<views::ViewTargeter>(this));
  SetPaintToLayer();
  layer()->SetFillsBoundsOpaquely(false);
  glyph_ = AddChildView(std::make_unique<UpdateToastGlyph>());
  label_ = AddChildView(std::make_unique<views::Label>(
      std::u16string(), views::style::CONTEXT_LABEL, views::style::STYLE_BODY_3_MEDIUM));
  label_->SetAutoColorReadabilityEnabled(false);
  label_->SetSubpixelRenderingEnabled(false);
  label_->GetViewAccessibility().SetRole(ax::mojom::Role::kStatus);
  percent_ = AddChildView(std::make_unique<views::Label>(
      std::u16string(), views::style::CONTEXT_LABEL, views::style::STYLE_BODY_3_MEDIUM));
  percent_->SetAutoColorReadabilityEnabled(false);
  percent_->SetSubpixelRenderingEnabled(false);
  percent_->SetHorizontalAlignment(gfx::ALIGN_RIGHT);
  // Room for "100%", so the pill keeps its width as the number climbs.
  percent_->SetText(base::FormatPercent(100));
  percent_->SetPreferredSize(percent_->GetPreferredSize({}));
  action_ = AddChildView(std::make_unique<PillButton>(
      base::BindRepeating(
          [](AuxUpdateToast* toast) {
            toast->Act(toast->stage_ == "available" ? "download" : "relaunch");
          },
          base::Unretained(this)),
      std::u16string(), /*round=*/false));
  close_ = AddChildView(std::make_unique<PillButton>(
      base::BindRepeating(&AuxUpdateToast::Dismiss, base::Unretained(this)), std::u16string(),
      /*round=*/true));
  close_->SetTooltipText(l10n_util::GetStringUTF16(IDS_APP_CLOSE));
  close_->GetViewAccessibility().SetName(l10n_util::GetStringUTF16(IDS_APP_CLOSE));
  SetVisible(false);
  if (area_) area_observation_.Observe(area_);

  base::WeakPtr<AuxUpdateToast> weak = weak_.GetWeakPtr();
  observer_ = std::make_unique<Observer>();
  observer_->token = [NSNotificationCenter.defaultCenter
      addObserverForName:@"AuxSparkleUpdaterStateDidChangeNotification"
                  object:nil
                   queue:NSOperationQueue.mainQueue
              usingBlock:^(NSNotification* notification) {
                if (!weak) return;
                auto [stage, progress] = Read(notification.userInfo);
                weak->Update(stage, progress);
              }];
}

AuxUpdateToast::~AuxUpdateToast() = default;

void AuxUpdateToast::AddedToWidget() {
  // A window that opens while an update waits shows it at once.
  id updater = SparkleUpdater();
  if ([updater respondsToSelector:@selector(toastInfo)]) {
    auto [stage, progress] = Read([updater toastInfo]);
    Update(stage, progress);
  }
}

void AuxUpdateToast::Update(std::optional<std::string> stage, std::optional<double> progress) {
  // A put-away toast stays away for its step; the next step shows again.
  const bool changed = stage != stage_;
  if (changed) dismissed_.reset();
  stage_ = stage;
  if (!stage_) {
    glyph_->Stop();
    Present(false);
    return;
  }
  if (*stage_ == "available") {
    glyph_->Set(UpdateToastGlyph::Kind::kAvailable, std::nullopt);
    label_->SetText(l10n_util::GetStringUTF16(IDS_AUX_UPDATE_TOAST_AVAILABLE));
    action_->SetText(l10n_util::GetStringUTF16(IDS_AUX_UPDATE_TOAST_DOWNLOAD));
  } else if (*stage_ == "downloading") {
    glyph_->Set(UpdateToastGlyph::Kind::kDownloading, progress);
    label_->SetText(l10n_util::GetStringUTF16(IDS_AUX_UPDATE_TOAST_DOWNLOADING));
    if (progress) percent_->SetText(base::FormatPercent(static_cast<int>(*progress * 100)));
  } else {
    glyph_->Set(UpdateToastGlyph::Kind::kReady, std::nullopt);
    label_->SetText(l10n_util::GetStringUTF16(IDS_AUX_UPDATE_TOAST_INSTALLED));
    action_->SetText(l10n_util::GetStringUTF16(IDS_AUX_UPDATE_TOAST_RELAUNCH));
  }
  const bool downloading = *stage_ == "downloading";
  percent_->SetVisible(downloading && progress.has_value());
  action_->SetVisible(!downloading);
  close_->SetVisible(!downloading);
  if (changed) label_->GetViewAccessibility().AnnouncePolitely(label_->GetText());
  InvalidateLayout();
  Present(dismissed_ != stage_);
}

void AuxUpdateToast::Act(const char* action) {
  id updater = SparkleUpdater();
  if ([updater respondsToSelector:@selector(performToastAction:)])
    [updater performToastAction:base::SysUTF8ToNSString(action)];
}

void AuxUpdateToast::Dismiss() {
  dismissed_ = stage_;
  Present(false);
}

void AuxUpdateToast::Present(bool shown) {
  if (shown) Place();
  if (shown == shown_) return;
  shown_ = shown;
  layer()->GetAnimator()->StopAnimating();
  gfx::Transform below;
  if (!gfx::Animation::PrefersReducedMotion()) below.Translate(0, kSlide);
  if (shown) {
    SetVisible(true);
    SetCanProcessEventsWithinSubtree(true);
    layer()->SetTransform(below);
    layer()->SetOpacity(0.f);
    ui::ScopedLayerAnimationSettings slide(layer()->GetAnimator());
    slide.SetTransitionDuration(kSlideIn);
    slide.SetTweenType(gfx::Tween::EASE_OUT_3);
    layer()->SetTransform(gfx::Transform());
    layer()->SetOpacity(1.f);
    return;
  }
  glyph_->Stop();
  SetCanProcessEventsWithinSubtree(false);
  {
    ui::ScopedLayerAnimationSettings slide(layer()->GetAnimator());
    slide.SetTransitionDuration(kSlideOut);
    slide.SetTweenType(gfx::Tween::EASE_IN);
    slide.SetPreemptionStrategy(ui::LayerAnimator::IMMEDIATELY_ANIMATE_TO_NEW_TARGET);
    layer()->SetTransform(below);
    layer()->SetOpacity(0.f);
  }
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
      FROM_HERE,
      base::BindOnce(
          [](base::WeakPtr<AuxUpdateToast> toast) {
            if (toast && !toast->shown_) toast->SetVisible(false);
          },
          weak_.GetWeakPtr()),
      kSlideOut);
}

void AuxUpdateToast::Place() {
  if (!area_ || !parent()) return;
  const gfx::Rect area = views::View::ConvertRectToTarget(area_->parent(), parent(), area_->bounds());
  const gfx::Size size = GetPreferredSize({});
  gfx::Rect pane(area.right() - kAreaGap - (size.width() - kShadowMargin.width()),
                 area.bottom() - kAreaGap - kPaneHeight, size.width() - kShadowMargin.width(),
                 kPaneHeight);
  pane.Inset(-kShadowMargin);
  SetBoundsRect(pane);
  layer()->SetBackgroundBlur(kBlurSigma);
  layer()->SetBackdropFilterBounds(gfx::RRectF(gfx::RectF(Pane()), kPaneHeight / 2.f));
}

gfx::Rect AuxUpdateToast::Pane() const {
  gfx::Rect pane = GetLocalBounds();
  pane.Inset(kShadowMargin);
  return pane;
}

SkColor AuxUpdateToast::Blue() const {
  return SystemBlue(IsDark(*this));
}

void AuxUpdateToast::OnThemeChanged() {
  views::View::OnThemeChanged();
  label_->SetEnabledColor(Ink(*this));
  percent_->SetEnabledColor(Ink(*this));
  SchedulePaint();
}

void AuxUpdateToast::OnPaintBackground(gfx::Canvas* canvas) {
  const PopupSurface surface = GetPopupSurface(*this);
  const gfx::RectF pane(Pane());
  const float radius = pane.height() / 2;
  const bool dark = IsDark(*this);
  {
    // The shadow, outside the pane only: under the glass it would darken it.
    gfx::ScopedCanvas scoped(canvas);
    const SkPath outline =
        SkPathBuilder().addRRect(SkRRect::MakeRectXY(gfx::RectFToSkRect(pane), radius, radius)).detach();
    canvas->sk_canvas()->clipPath(outline, SkClipOp::kDifference, true);
    cc::PaintFlags shadow;
    shadow.setAntiAlias(true);
    shadow.setColor(SkColorSetA(surface.fill, SK_AlphaOPAQUE));
    shadow.setLooper(gfx::CreateShadowDrawLooper(
        {gfx::ShadowValue(gfx::Vector2d(0, 4), 16, dark ? 0x59000000 : 0x29000000)}));
    canvas->DrawRoundRect(pane, radius, shadow);
  }
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  // The popups' own glass, then the blue through it.
  flags.setColor(surface.fill);
  canvas->DrawRoundRect(pane, radius, flags);
  flags.setColor(SkColorSetA(Blue(), dark ? 0x3D : 0x2B));
  canvas->DrawRoundRect(pane, radius, flags);
  gfx::RectF edge = pane;
  edge.Inset(0.5f);
  flags.setStyle(cc::PaintFlags::kStroke_Style);
  flags.setStrokeWidth(1);
  flags.setColor(SkColorSetA(Blue(), dark ? 0x66 : 0x4D));
  canvas->DrawRoundRect(edge, radius - 0.5f, flags);
  PaintAuxSheen(canvas, pane, radius, surface.fill);
}

void AuxUpdateToast::OnViewBoundsChanged(views::View* observed) {
  if (shown_) Place();
}

void AuxUpdateToast::OnViewVisibilityChanged(views::View* observed,
                                             views::View* starting,
                                             bool visible) {
  if (shown_) Place();
}

void AuxUpdateToast::OnViewIsDeleting(views::View* observed) {
  area_observation_.Reset();
  area_ = nullptr;
}

bool AuxUpdateToast::DoesIntersectRect(const views::View* target, const gfx::Rect& rect) const {
  return Pane().Intersects(rect);
}

BEGIN_METADATA(AuxUpdateToast)
END_METADATA
}  // namespace aux
