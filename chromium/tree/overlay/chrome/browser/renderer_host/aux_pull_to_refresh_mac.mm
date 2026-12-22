// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#import "chrome/browser/renderer_host/aux_pull_to_refresh_mac.h"

#import <QuartzCore/QuartzCore.h>

#include <algorithm>
#include <cmath>
#include <numbers>
#include <utility>

#include "base/apple/scoped_cftyperef.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/browser/aux/site_engine.h"
#include "chrome/browser/devtools/devtools_window.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/views/frame/aux_haptics.h"
#include "components/prefs/pref_service.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/reload_type.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "content/public/browser/web_contents_user_data.h"
#include "skia/ext/skia_utils_mac.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/gfx/animation/animation.h"

namespace {

constexpr char kPullToRefreshPref[] = "aux.pull_to_refresh_enabled";

// The disc, and its rest below the page's top edge.
constexpr CGFloat kDisc = 32;
constexpr CGFloat kInset = 10;
// Past the threshold it gives with the rubber band, this far at most.
constexpr CGFloat kGive = 12;
constexpr CGFloat kGlyph = 16;
constexpr CGFloat kRadius = 6;
constexpr CGFloat kStroke = 1.75;
// The arrow's circle stops short of closing.
constexpr CGFloat kSweep = 300 * std::numbers::pi / 180;
constexpr CGFloat kSpinArc = 0.7;
// The arrow's opacity until the pull is far enough.
constexpr float kQuiet = 0.55;

constexpr CFTimeInterval kSettle = 0.22;
constexpr CFTimeInterval kTurn = 0.8;

// Long enough to read as a refresh when the page is back at once.
constexpr base::TimeDelta kShortestSpin = base::Milliseconds(400);
// A reload that waits on a question of the page's ("Leave site?") or never
// starts doesn't leave a spinner behind.
constexpr base::TimeDelta kLongestWait = base::Seconds(1);

}  // namespace

// Fills the page's view, as WebContentsViewCocoa lays out everything in it, and
// draws only the disc. Clicks go through.
@interface AuxPullIndicatorView : NSView
- (instancetype)initWithFrame:(NSRect)frame
                       colors:(const ui::ColorProvider&)colors;
// `progress` is 1 at the threshold; `give` is how far the page moved past it.
- (void)pullTo:(CGFloat)progress give:(CGFloat)give armed:(BOOL)armed;
- (void)spin;
// Back up out of the page, or away in place once the page is refreshed.
- (void)leaveUpward:(BOOL)upward;
@end

@implementation AuxPullIndicatorView {
  CAShapeLayer* __strong _disc;
  CALayer* __strong _glyph;
  CAShapeLayer* __strong _arc;
  CAShapeLayer* __strong _head;
  // The disc's center, from the page's top edge.
  CGFloat _drop;
  BOOL _armed;
  BOOL _still;
}

- (instancetype)initWithFrame:(NSRect)frame
                       colors:(const ui::ColorProvider&)colors {
  if (!(self = [super initWithFrame:frame])) {
    return nil;
  }
  _still = gfx::Animation::PrefersReducedMotion();
  self.layer = [CALayer layer];
  self.wantsLayer = YES;
  self.layer.masksToBounds = YES;

  const auto color = [&colors](ui::ColorId id) {
    return skia::CGColorCreateFromSkColor(colors.GetColor(id));
  };
  const auto ink = color(ui::kColorMenuItemForeground);
  // The popups' shade without their glass: there is nothing here to blur it.
  const auto fill = skia::CGColorCreateFromSkColor(
      SkColorSetA(colors.GetColor(ui::kColorMenuBackground), SK_AlphaOPAQUE));

  const CGRect disc = CGRectMake(0, 0, kDisc, kDisc);
  const base::apple::ScopedCFTypeRef<CGPathRef> round(
      CGPathCreateWithEllipseInRect(disc, nullptr));
  _disc = [CAShapeLayer layer];
  _disc.bounds = disc;
  _disc.path = round.get();
  _disc.fillColor = fill.get();
  _disc.strokeColor = color(ui::kColorBubbleBorder).get();
  _disc.lineWidth = 0.5;
  _disc.shadowPath = round.get();
  _disc.shadowOpacity = 0.14;
  _disc.shadowRadius = 5;
  _disc.shadowOffset = CGSizeMake(0, -1);
  _disc.opacity = 0;
  [self.layer addSublayer:_disc];

  const CGRect glyph = CGRectMake(0, 0, kGlyph, kGlyph);
  const CGPoint middle = CGPointMake(kGlyph / 2, kGlyph / 2);
  _glyph = [CALayer layer];
  _glyph.bounds = glyph;
  _glyph.position = CGPointMake(kDisc / 2, kDisc / 2);
  _glyph.opacity = kQuiet;
  [_disc addSublayer:_glyph];

  // Clockwise from the top.
  const base::apple::ScopedCFTypeRef<CGMutablePathRef> arc(
      CGPathCreateMutable());
  CGPathAddArc(arc.get(), nullptr, middle.x, middle.y, kRadius,
               std::numbers::pi / 2, std::numbers::pi / 2 - kSweep, true);
  _arc = [CAShapeLayer layer];
  _arc.bounds = glyph;
  _arc.position = middle;
  _arc.path = arc.get();
  _arc.fillColor = nil;
  _arc.strokeColor = ink.get();
  _arc.lineWidth = kStroke;
  _arc.lineCap = kCALineCapRound;
  _arc.strokeEnd = 0;
  [_glyph addSublayer:_arc];

  // Drawn at the top of the circle and turned to the arc's end.
  const base::apple::ScopedCFTypeRef<CGMutablePathRef> head(
      CGPathCreateMutable());
  const CGFloat top = middle.y + kRadius;
  CGPathMoveToPoint(head.get(), nullptr, middle.x, top + 3);
  CGPathAddLineToPoint(head.get(), nullptr, middle.x + 3.5, top);
  CGPathAddLineToPoint(head.get(), nullptr, middle.x, top - 3);
  CGPathCloseSubpath(head.get());
  _head = [CAShapeLayer layer];
  _head.bounds = glyph;
  _head.position = middle;
  _head.path = head.get();
  _head.fillColor = ink.get();
  _head.opacity = 0;
  [_glyph addSublayer:_head];

  _drop = _still ? [self rest] : -kDisc;
  [self layoutDisc];
  return self;
}

- (CGFloat)rest {
  return kInset + kDisc / 2;
}

- (void)layoutDisc {
  _disc.position = CGPointMake(std::round(NSMidX(self.bounds)),
                               NSMaxY(self.bounds) - _drop);
}

- (void)setFrameSize:(NSSize)size {
  [super setFrameSize:size];
  [CATransaction begin];
  CATransaction.disableActions = YES;
  [self layoutDisc];
  [CATransaction commit];
}

- (void)viewDidMoveToWindow {
  [super viewDidMoveToWindow];
  [self matchScale];
}

- (void)viewDidChangeBackingProperties {
  [super viewDidChangeBackingProperties];
  [self matchScale];
}

- (void)matchScale {
  const CGFloat scale = self.window ? self.window.backingScaleFactor : 2;
  for (CALayer* layer in @[ _disc, _glyph, _arc, _head ]) {
    layer.contentsScale = scale;
  }
}

- (NSView*)hitTest:(NSPoint)point {
  return nil;
}

- (BOOL)isAccessibilityElement {
  return NO;
}

- (void)pullTo:(CGFloat)progress give:(CGFloat)give armed:(BOOL)armed {
  const CGFloat pulled = std::clamp<CGFloat>(progress, 0, 1);
  [CATransaction begin];
  CATransaction.disableActions = YES;
  if (_still) {
    _disc.opacity = pulled;
  } else {
    // Quick off the edge, slowing into its rest.
    const CGFloat eased = 1 - (1 - pulled) * (1 - pulled);
    _drop = std::lerp(-kDisc, [self rest], eased) + std::min(give, kGive);
    _disc.opacity = std::min<CGFloat>(1, pulled * 3);
    [self layoutDisc];
  }
  _arc.strokeEnd = pulled;
  _head.transform = CATransform3DMakeRotation(-kSweep * pulled, 0, 0, 1);
  _head.opacity = std::clamp<CGFloat>((pulled - 0.2) / 0.3, 0, 1);
  [CATransaction commit];

  if (armed == _armed) {
    return;
  }
  _armed = armed;
  // Full ink says letting go now refreshes.
  [CATransaction begin];
  CATransaction.animationDuration = 0.12;
  _glyph.opacity = armed ? 1 : kQuiet;
  [CATransaction commit];
  if (armed && !_still) {
    CAKeyframeAnimation* pop =
        [CAKeyframeAnimation animationWithKeyPath:@"transform.scale"];
    pop.values = @[ @1, @1.08, @1 ];
    pop.duration = 0.2;
    [_disc addAnimation:pop forKey:@"pop"];
  }
}

- (void)spin {
  _drop = [self rest];
  [CATransaction begin];
  CATransaction.animationDuration = kSettle;
  CATransaction.animationTimingFunction =
      [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
  [self layoutDisc];
  _disc.opacity = 1;
  _head.opacity = 0;
  _arc.strokeEnd = kSpinArc;
  [CATransaction commit];

  CABasicAnimation* turn;
  if (_still) {
    turn = [CABasicAnimation animationWithKeyPath:@"opacity"];
    turn.fromValue = @1;
    turn.toValue = @0.4;
    turn.autoreverses = YES;
  } else {
    turn = [CABasicAnimation animationWithKeyPath:@"transform.rotation.z"];
    turn.byValue = @(-2 * std::numbers::pi);
  }
  turn.duration = kTurn;
  turn.repeatCount = HUGE_VALF;
  [_glyph addAnimation:turn forKey:@"turn"];
}

- (void)leaveUpward:(BOOL)upward {
  [CATransaction begin];
  CATransaction.animationDuration = kSettle;
  CATransaction.animationTimingFunction =
      [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
  CATransaction.completionBlock = ^{
    [self removeFromSuperview];
  };
  _disc.opacity = 0;
  if (!_still && upward) {
    _drop = -kDisc;
    [self layoutDisc];
  } else if (!_still) {
    _disc.transform = CATransform3DMakeScale(0.7, 0.7, 1);
  }
  [CATransaction commit];
}

@end

namespace aux {
namespace {

// The disc over one tab's page. The tab holds it, not the page view: a reload
// can bring a new page view, and the disc spins until that one has something to
// show.
class PullIndicator final : public content::WebContentsObserver,
                            public content::WebContentsUserData<PullIndicator> {
 public:
  ~PullIndicator() override { [view_ removeFromSuperview]; }

  void Pull(float progress, bool armed) {
    if (!view_ || refreshing_) {
      // A second pull while the last refresh still spins starts over.
      [view_ leaveUpward:NO];
      Reset();
      NSView* page = web_contents()->GetNativeView().GetNativeNSView();
      view_ = [[AuxPullIndicatorView alloc]
          initWithFrame:page.bounds
                 colors:web_contents()->GetColorProvider()];
      [page addSubview:view_];
    }
    const float past = std::max(0.f, progress - 1) * PullTracker::kThreshold;
    [view_ pullTo:progress give:past / PullTracker::kStretch armed:armed];
  }

  void LetGo() {
    if (!refreshing_) {
      Leave(/*upward=*/true);
    }
  }

  void Refresh() {
    if (!view_ || refreshing_) {
      return;
    }
    refreshing_ = true;
    spinning_since_ = base::TimeTicks::Now();
    [view_ spin];
    timer_.Start(FROM_HERE, kLongestWait,
                 base::BindOnce(&PullIndicator::Leave, base::Unretained(this),
                                /*upward=*/false));
  }

 private:
  friend WebContentsUserData;

  explicit PullIndicator(content::WebContents* contents)
      : content::WebContentsObserver(contents),
        content::WebContentsUserData<PullIndicator>(*contents) {}

  // content::WebContentsObserver:
  void DidStartNavigation(content::NavigationHandle* handle) override {
    if (refreshing_ && handle->IsInPrimaryMainFrame() &&
        !handle->IsSameDocument()) {
      started_ = true;
      timer_.Stop();
    }
  }
  void PrimaryPageChanged(content::Page& page) override {
    committed_ = started_;
    if (!refreshing_) {
      // The page being pulled is gone.
      Leave(/*upward=*/true);
    }
  }
  void PrimaryMainFrameRenderProcessGone(
      base::TerminationStatus status) override {
    Leave(/*upward=*/false);
  }
  void DidFirstVisuallyNonEmptyPaint() override {
    if (committed_) {
      Finish();
    }
  }
  void DidStopLoading() override {
    if (started_) {
      Finish();
    }
  }
  void OnVisibilityChanged(content::Visibility visibility) override {
    if (visibility == content::Visibility::HIDDEN) {
      [view_ removeFromSuperview];
      Reset();
    }
  }

  void Finish() {
    started_ = committed_ = false;
    timer_.Start(
        FROM_HERE,
        std::max(base::TimeDelta(),
                 kShortestSpin - (base::TimeTicks::Now() - spinning_since_)),
        base::BindOnce(&PullIndicator::Leave, base::Unretained(this),
                       /*upward=*/false));
  }

  void Leave(bool upward) {
    [view_ leaveUpward:upward];
    Reset();
  }

  void Reset() {
    timer_.Stop();
    view_ = nil;
    refreshing_ = started_ = committed_ = false;
  }

  AuxPullIndicatorView* __strong view_ = nil;
  bool refreshing_ = false;
  bool started_ = false;
  bool committed_ = false;
  base::TimeTicks spinning_since_;
  base::OneShotTimer timer_;

  WEB_CONTENTS_USER_DATA_KEY_DECL();
};

WEB_CONTENTS_USER_DATA_KEY_IMPL(PullIndicator);

// Websites and local files in a tab, Peek's and Little Aux's included. Not
// Aux's own pages, a PDF, a page showing itself full screen (a video, a game),
// or a tab WebKit draws, whose page isn't this one.
bool CanPull(content::WebContents* contents) {
  if (!contents || !tabs::TabInterface::MaybeGetFromContents(contents)) {
    return false;
  }
  const GURL& url = contents->GetLastCommittedURL();
  return (url.SchemeIsHTTPOrHTTPS() || url.SchemeIsFile()) &&
         contents->GetContentsMimeType() != "application/pdf" &&
         !contents->IsFullscreen() && !site_engine::IsWebKit(contents) &&
         Profile::FromBrowserContext(contents->GetBrowserContext())
             ->GetPrefs()
             ->GetBoolean(kPullToRefreshPref);
}

}  // namespace

PullToRefresh::PullToRefresh(
    base::RepeatingCallback<content::WebContents*()> contents)
    : contents_(std::move(contents)) {}

PullToRefresh::~PullToRefresh() {
  Cancel();
}

void PullToRefresh::OnScrollWheel(NSEvent* event) {
  // A mouse wheel has no phase, and momentum has only its own.
  switch (event.phase) {
    case NSEventPhaseBegan:
      Cancel();
      if (!event.hasPreciseScrollingDeltas) {
        return;
      }
      tracker_.Begin();
      [[fallthrough]];
    case NSEventPhaseChanged:
      tracker_.Move(gfx::Vector2dF(event.scrollingDeltaX,
                                   event.scrollingDeltaY),
                    base::TimeTicks::Now());
      Update();
      break;
    case NSEventPhaseEnded:
      End(/*lifted=*/true);
      break;
    case NSEventPhaseCancelled:
      Cancel();
      break;
    default:
      break;
  }
}

void PullToRefresh::OnGestureAck(const blink::WebGestureEvent& event,
                                 bool consumed) {
  tracker_.OnGestureAck(event, consumed);
  Update();
}

void PullToRefresh::OnOverscroll(const ui::DidOverscrollParams& params) {
  tracker_.OnOverscroll(params);
  Update();
}

void PullToRefresh::Cancel() {
  End(/*lifted=*/false);
}

void PullToRefresh::Update() {
  if (!tracker_.pulling()) {
    return;
  }
  content::WebContents* contents = contents_.Run();
  if (!shown_) {
    if (!CanPull(contents)) {
      tracker_.Cancel();
      return;
    }
    shown_ = true;
    const auto alive = weak_.GetWeakPtr();
    lift_monitor_ = [NSEvent
        addLocalMonitorForEventsMatchingMask:NSEventMaskScrollWheel
                                     handler:^(NSEvent* event) {
                                       if (alive &&
                                           event.phase == NSEventPhaseEnded) {
                                         alive->End(/*lifted=*/true);
                                       } else if (alive &&
                                                  event.phase ==
                                                      NSEventPhaseCancelled) {
                                         alive->Cancel();
                                       }
                                       return event;
                                     }];
  }
  if (!contents) {
    Cancel();
    return;
  }
  const bool armed = tracker_.state() == PullTracker::State::kArmed;
  if (armed && !armed_) {
    PerformHaptic(Haptic::kLevelChange);
  }
  armed_ = armed;
  PullIndicator::CreateForWebContents(contents);
  PullIndicator::FromWebContents(contents)->Pull(tracker_.progress(), armed);
}

void PullToRefresh::End(bool lifted) {
  const bool refresh = tracker_.End() && lifted;
  StopWatching();
  if (!std::exchange(shown_, false)) {
    return;
  }
  armed_ = false;
  content::WebContents* contents = contents_.Run();
  PullIndicator* indicator =
      contents ? PullIndicator::FromWebContents(contents) : nullptr;
  if (!indicator) {
    return;
  }
  // The tab may have been switched away from under the fingers.
  if (!refresh || contents->GetVisibility() == content::Visibility::HIDDEN) {
    indicator->LetGo();
    return;
  }
  indicator->Refresh();
  // As the Reload command does, for this pane rather than the active one.
  DevToolsWindow* devtools =
      DevToolsWindow::GetInstanceForInspectedWebContents(contents);
  if (!devtools || !devtools->ReloadInspectedWebContents(false)) {
    contents->GetController().Reload(content::ReloadType::NORMAL, true);
  }
}

void PullToRefresh::StopWatching() {
  if (lift_monitor_) {
    [NSEvent removeMonitor:lift_monitor_];
    lift_monitor_ = nil;
  }
}

}  // namespace aux
