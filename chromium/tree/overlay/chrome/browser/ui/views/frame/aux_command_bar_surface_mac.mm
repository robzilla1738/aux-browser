// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#include "chrome/browser/ui/views/frame/aux_command_bar_surface.h"

#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#include <objc/message.h>

#include <algorithm>
#include <optional>
#include <utility>

#include "chrome/app/chrome_command_ids.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "components/remote_cocoa/app_shim/native_widget_ns_window_bridge.h"
#include "skia/ext/skia_utils_mac.h"
#include "ui/gfx/color_utils.h"
#import "ui/base/cocoa/default_command_dispatcher_delegate.h"
#import "ui/base/cocoa/nsmenu_additions.h"
#include "ui/gfx/native_ui_types.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_utils_mac.h"

// The shapes are drawing only: every click goes to the window's content view,
// which hands it to the page or to the views under it.
@interface AuxCommandBarMaterialView : NSVisualEffectView
@end
@implementation AuxCommandBarMaterialView
- (NSView*)hitTest:(NSPoint)point {
  return nil;
}
@end

API_AVAILABLE(macos(26.0))
@interface AuxCommandBarGlassView : NSGlassEffectView
@end
@implementation AuxCommandBarGlassView
- (NSView*)hitTest:(NSPoint)point {
  return nil;
}
@end

@interface AuxCommandBarVeilView : NSView
@property(nonatomic) BOOL capsule;
@end
@implementation AuxCommandBarVeilView
@synthesize capsule = _capsule;
- (void)viewDidChangeBackingProperties {
  [super viewDidChangeBackingProperties];
  if (self.capsule && self.window)
    self.layer.borderWidth = 1.0 / self.window.backingScaleFactor;
}
- (NSView*)hitTest:(NSPoint)point {
  return nil;
}
@end

namespace {

// How much of the bar's sheet is its shade over the glass: 92%, so what is
// under it is a soft blur of colour and never readable.
constexpr SkAlpha kBarVeilAlpha = 0xeb;
// Previews supply their own backgrounds. Let more of the blurred window
// show through the margins and the short title row.
constexpr SkAlpha kSwitcherVeilAlpha = 0xbf;

using EditCommand = aux::AuxCommandBarSurface::EditCommand;

std::optional<EditCommand> CommandForEditSelector(SEL selector) {
  const std::pair<SEL, EditCommand> commands[] = {
      {@selector(selectAll:), EditCommand::kSelectAll},
      {@selector(cut:), EditCommand::kCut},
      {@selector(copy:), EditCommand::kCopy},
      {@selector(paste:), EditCommand::kPaste},
      {@selector(pasteAndMatchStyle:), EditCommand::kPasteAndMatchStyle},
      {@selector(delete:), EditCommand::kDelete},
      {@selector(undo:), EditCommand::kUndo},
      {@selector(redo:), EditCommand::kRedo},
  };
  for (const auto& [action, command] : commands) {
    if (action == selector) {
      return command;
    }
  }
  return std::nullopt;
}

}  // namespace

// A child widget normally lets the browser validate or perform menu commands.
// While the command bar is key, the standard Edit items belong to its editor.
@interface AuxCommandBarDispatcher
    : DefaultCommandDispatcherDelegate <NSUserInterfaceValidations>
- (instancetype)initWithWindow:(NSWindow*)window
                          edit:(aux::AuxCommandBarSurface::Edit)edit;
@end

@implementation AuxCommandBarDispatcher {
  NSWindow* __weak _window;
  aux::AuxCommandBarSurface::Edit _edit;
  NSArray<NSMenuItem*>* __strong _claimedItems;
}

- (instancetype)initWithWindow:(NSWindow*)window
                          edit:(aux::AuxCommandBarSurface::Edit)edit {
  self = [super init];
  if (!self) {
    return nil;
  }
  _window = window;
  _edit = std::move(edit);
  NSNotificationCenter* center = NSNotificationCenter.defaultCenter;
  [center addObserver:self
             selector:@selector(windowDidBecomeKey:)
                 name:NSWindowDidBecomeKeyNotification
               object:window];
  [center addObserver:self
             selector:@selector(windowDidResignKey:)
                 name:NSWindowDidResignKeyNotification
               object:window];
  return self;
}

- (void)dealloc {
  [NSNotificationCenter.defaultCenter removeObserver:self];
  [self releaseEditItems];
}

- (void)windowDidBecomeKey:(NSNotification*)notification {
  NSMenu* menu = [NSApp.mainMenu itemWithTag:IDC_EDIT_MENU].submenu;
  NSMutableArray<NSMenuItem*>* claimed = [NSMutableArray array];
  for (NSMenuItem* item in menu.itemArray) {
    if (!item.target && CommandForEditSelector(item.action)) {
      item.target = self;
      [claimed addObject:item];
    }
  }
  _claimedItems = claimed;
}

- (void)windowDidResignKey:(NSNotification*)notification {
  [self releaseEditItems];
}

- (void)releaseEditItems {
  for (NSMenuItem* item in _claimedItems) {
    if (item.target == self) {
      item.target = nil;
    }
  }
  _claimedItems = nil;
}

- (BOOL)validateUserInterfaceItem:(id<NSValidatedUserInterfaceItem>)item {
  return _window.isKeyWindow && CommandForEditSelector(item.action).has_value();
}

- (void)performEdit:(SEL)action sender:(id)sender {
  if (!_window.isKeyWindow) {
    return;
  }
  const auto command = CommandForEditSelector(action);
  if (command && !_edit.Run(*command)) {
    // The initial native textfield keeps the AppKit editor until the page
    // acknowledges the initial text and selection and takes over.
    [_window.firstResponder tryToPerform:action with:sender];
  }
}

- (void)selectAll:(id)sender { [self performEdit:_cmd sender:sender]; }
- (void)cut:(id)sender { [self performEdit:_cmd sender:sender]; }
- (void)copy:(id)sender { [self performEdit:_cmd sender:sender]; }
- (void)paste:(id)sender { [self performEdit:_cmd sender:sender]; }
- (void)pasteAndMatchStyle:(id)sender { [self performEdit:_cmd sender:sender]; }
- (void)delete:(id)sender { [self performEdit:_cmd sender:sender]; }
- (void)undo:(id)sender { [self performEdit:_cmd sender:sender]; }
- (void)redo:(id)sender { [self performEdit:_cmd sender:sender]; }

- (ui::PerformKeyEquivalentResult)prePerformKeyEquivalent:(NSEvent*)event
                                                   window:(NSWindow*)window {
  if (window.isKeyWindow && (event.modifierFlags & NSEventModifierFlagCommand)) {
    NSMenuItem* item = [NSApp.mainMenu cr_menuItemForKeyEquivalentEvent:event];
    if (item.target == self) {
      [self performEdit:item.action sender:item];
      return ui::PerformKeyEquivalentResult::kHandled;
    }
  }
  return [super prePerformKeyEquivalent:event window:window];
}
@end

namespace aux {
namespace {

// How far a shape's shadow reaches past it (its blur and fall); the window's
// margin round the shapes holds it.
constexpr CGFloat kShadeReach = AuxCommandBarSurface::kShadowMargin;

// One shape: the material, and over it the veil with its hairline edge, as
// every popup's pane (BubbleBorder::GlassPaneFill and PaintRaisedEdge).
struct Shape {
  // The shape's own shadow, along its curve, under the material.
  CALayer* __strong shade = nil;
  NSView* __strong material = nil;
  AuxCommandBarVeilView* __strong veil = nil;
  // Clips the page to this shape.
  CALayer* __strong clip = nil;
  CAShapeLayer* __strong shade_mask = nil;
  std::optional<gfx::RectF> placed_rect;
  CGFloat placed_radius = 0;
  CGFloat placed_content_height = 0;
};

class AuxCommandBarSurfaceMac : public AuxCommandBarSurface {
 public:
  AuxCommandBarSurfaceMac(NSWindow* window, SkAlpha veil_alpha)
      : window_(window), content_(window.contentView), veil_alpha_(veil_alpha) {
    for (NSView* child in content_.subviews) {
      // The compositor's view (native_widget_ns_window_bridge.mm), which
      // carries the page.
      if ([NSStringFromClass([child class])
              isEqualToString:@"ViewsCompositorSuperview"]) {
        compositor_ = child;
      }
    }
    if (compositor_.layer) {
      clip_ = [CALayer layer];
      clip_.anchorPoint = CGPointZero;
      for (Shape* shape : {&capsule_, &panel_}) {
        shape->clip = [CALayer layer];
        shape->clip.anchorPoint = CGPointZero;
        shape->clip.backgroundColor = CGColorGetConstantColor(kCGColorBlack);
        shape->clip.cornerCurve = kCACornerCurveContinuous;
        [clip_ addSublayer:shape->clip];
      }
      compositor_.layer.mask = clip_;
    }
    // Each shape casts its own soft shadow, as a popover's: a window shadow
    // made from the clear window's alpha came out as a hard, stepped outline
    // round the glass.
    window_.hasShadow = NO;
    if (CALayer* layer = content_.layer) {
      for (Shape* shape : {&capsule_, &panel_}) {
        shape->shade = [CALayer layer];
        shape->shade.anchorPoint = CGPointZero;
        shape->shade.shadowColor = CGColorGetConstantColor(kCGColorBlack);
        shape->shade.shadowOpacity = 0.28;
        shape->shade.shadowRadius = 18;
        // Core Animation's y runs up: the shadow falls below the shape.
        shape->shade.shadowOffset = CGSizeMake(0, -8);
        shape->shade.hidden = YES;
        [layer insertSublayer:shape->shade atIndex:0];
      }
    }
  }

  ~AuxCommandBarSurfaceMac() override {
    for (Shape* shape : {&capsule_, &panel_}) {
      [shape->material removeFromSuperview];
      [shape->shade removeFromSuperlayer];
    }
    if (compositor_.layer.mask == clip_) {
      compositor_.layer.mask = nil;
    }
  }

  void RefreshColors(const views::View& theme_source) override {
    const PopupSurface pane = GetPopupSurface(theme_source);
    const bool glass = pane.glass && views::PopupGlassAvailable();
    const SkColor fill = glass ? pane.fill : SkColorSetA(pane.fill, SK_AlphaOPAQUE);
    const SkColor edge = pane.hairline;
    if (!capsule_.material || glass != glass_) {
      glass_ = glass;
      for (Shape* shape : {&capsule_, &panel_}) {
        [shape->material removeFromSuperview];
        MakeMaterial(*shape);
        shape->placed_rect.reset();
      }
      Apply();
    }
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    // The hairline is laid solid over the sheet's own shade, covering the
    // glass's rim of light under it: a quiet line, never a white one.
    const SkColor shade = SkColorSetA(fill, SK_AlphaOPAQUE);
    const bool dark = color_utils::IsDark(shade);
    NSWorkspace* workspace = NSWorkspace.sharedWorkspace;
    const bool high_contrast = workspace.accessibilityDisplayShouldIncreaseContrast;

    // Keep the center opaque enough for text and expose the window material along the edges.
    const bool translucent =
        glass && !high_contrast &&
        !workspace.accessibilityDisplayShouldReduceTransparency;
    SkColor bar_shade = shade;
    SkColor bar_edge = color_utils::BlendForMinContrast(
        color_utils::GetResultingPaintColor(edge, shade), shade, std::nullopt,
        high_contrast ? 3.f : 1.75f).color;
    if (dark) {
      bar_shade = color_utils::BlendForMinContrast(
          shade, SK_ColorBLACK, SkColorSetRGB(0xde, 0xe7, 0xfa), 1.57f).color;
      bar_edge = color_utils::BlendForMinContrast(
          bar_shade, bar_shade, SK_ColorWHITE,
          high_contrast ? 3.f : 2.15f).color;
    }
    const SkColor bar_fill =
        SkColorSetA(bar_shade, translucent ? veil_alpha_ : SK_AlphaOPAQUE);
    for (Shape* shape : {&capsule_, &panel_}) {
      shape->veil.layer.backgroundColor =
          skia::SkColorToSRGBNSColor(bar_fill).CGColor;
      shape->veil.layer.borderColor =
          skia::SkColorToSRGBNSColor(bar_edge).CGColor;
    }
    [CATransaction commit];
  }

  void SetShapes(const Shapes& shapes) override {
    shapes_ = shapes;
    Apply();
  }

  void SetScale(float scale) override {
    CALayer* layer = content_.layer;
    if (!layer) {
      return;
    }
    // The transform turns about the layer's anchor; the bar's about its
    // center.
    const CGSize size = layer.bounds.size;
    const CGFloat dx = size.width * (0.5 - layer.anchorPoint.x);
    const CGFloat dy = size.height * (0.5 - layer.anchorPoint.y);
    CATransform3D transform = CATransform3DMakeTranslation(dx, dy, 0);
    transform = CATransform3DScale(transform, scale, scale, 1);
    transform = CATransform3DTranslate(transform, -dx, -dy, 0);
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    layer.sublayerTransform = transform;
    [CATransaction commit];
  }

 private:
  void MakeMaterial(Shape& shape) {
    shape.veil = [[AuxCommandBarVeilView alloc] initWithFrame:NSZeroRect];
    shape.veil.wantsLayer = YES;
    shape.veil.layer.cornerCurve = kCACornerCurveContinuous;
    shape.veil.layer.masksToBounds = YES;
    shape.veil.capsule = &shape == &capsule_;
    shape.veil.layer.borderWidth = shape.veil.capsule ? 1.0 / window_.backingScaleFactor : 1;
    shape.veil.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    NSView* material = nil;
    if (@available(macOS 26, *)) {
      if (glass_) {
        AuxCommandBarGlassView* glass =
            [[AuxCommandBarGlassView alloc] initWithFrame:NSZeroRect];
        glass.style = NSGlassEffectViewStyleRegular;
        glass.contentView = shape.veil;
        // The veil keeps its own colour, as on every popup's glass.
        SEL selector =
            NSSelectorFromString(@"_setVibrantBlendingStyleForSubtree:");
        if ([glass respondsToSelector:selector]) {
          reinterpret_cast<void (*)(id, SEL, NSInteger)>(objc_msgSend)(
              glass, selector, 0);
        }
        // The glass draws a rim of light round its shape (its key highlight)
        // over what it holds; with the veil over the glass instead, the veil's
        // hairline is the shape's one edge.
        SEL above = NSSelectorFromString(@"set_placesContentAboveGlass:");
        if ([glass respondsToSelector:above]) {
          reinterpret_cast<void (*)(id, SEL, BOOL)>(objc_msgSend)(glass, above,
                                                                  YES);
        }
        material = glass;
      }
    }
    if (!material) {
      // Before macOS 26, or with no glass (Reduce Transparency, Increase
      // Contrast), where the opaque veil covers it.
      AuxCommandBarMaterialView* visual =
          [[AuxCommandBarMaterialView alloc] initWithFrame:NSZeroRect];
      visual.material = NSVisualEffectMaterialPopover;
      visual.blendingMode = NSVisualEffectBlendingModeBehindWindow;
      visual.state = NSVisualEffectStateActive;
      visual.wantsLayer = YES;
      visual.layer.cornerCurve = kCACornerCurveContinuous;
      visual.layer.masksToBounds = YES;
      [visual addSubview:shape.veil];
      material = visual;
    }
    material.hidden = YES;
    shape.material = material;
    // Under the compositor's view, as every popup's material is.
    [content_ addSubview:material positioned:NSWindowBelow relativeTo:nil];
  }

  void Place(Shape& shape, const gfx::RectF& rect, float radius) {
    const bool shown = !rect.IsEmpty();
    const CGFloat held = std::max<CGFloat>(
        0, std::min<CGFloat>(radius, std::min(rect.width(), rect.height()) / 2));
    // AppKit's and Core Animation's y runs up from the window's bottom.
    const CGFloat height = NSHeight(content_.bounds);
    if (shape.placed_rect == rect && shape.placed_radius == held &&
        shape.placed_content_height == height) {
      return;
    }
    shape.placed_rect = rect;
    shape.placed_radius = held;
    shape.placed_content_height = height;
    const NSRect frame = NSMakeRect(rect.x(), height - rect.bottom(),
                                    rect.width(), rect.height());
    if (NSView* material = shape.material) {
      material.hidden = !shown;
      material.frame = frame;
      shape.veil.frame = material.bounds;
      shape.veil.layer.cornerRadius = held;
      // The glass rounds itself; the older material by its layer.
      if ([material isKindOfClass:[AuxCommandBarMaterialView class]]) {
        material.layer.cornerRadius = held;
      } else {
        [material setValue:@(held) forKey:@"cornerRadius"];
      }
    }
    if (CALayer* clip = shape.clip) {
      clip.hidden = !shown;
      clip.frame = NSRectToCGRect(frame);
      clip.cornerRadius = held;
    }
    if (CALayer* shade = shape.shade) {
      shade.hidden = !shown;
      shade.frame = NSRectToCGRect(frame);
      const CGRect bounds = CGRectMake(0, 0, NSWidth(frame), NSHeight(frame));
      CGPathRef path = CGPathCreateWithRoundedRect(bounds, held, held, nullptr);
      shade.shadowPath = path;
      // Only outside the shape: under it the shadow would darken the glass.
      CGMutablePathRef outside = CGPathCreateMutable();
      CGPathAddRect(outside, nullptr, CGRectInset(bounds, -kShadeReach, -kShadeReach));
      CGPathAddPath(outside, nullptr, path);
      if (!shape.shade_mask) {
        shape.shade_mask = [CAShapeLayer layer];
        shape.shade_mask.fillRule = kCAFillRuleEvenOdd;
        shade.mask = shape.shade_mask;
      }
      shape.shade_mask.path = outside;
      CGPathRelease(outside);
      CGPathRelease(path);
    }
  }

  void Apply() {
    if (!content_) {
      return;
    }
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    clip_.frame = compositor_.layer.bounds;
    Place(capsule_, shapes_.capsule, shapes_.capsule_radius);
    Place(panel_, shapes_.panel, shapes_.panel_radius);
    [CATransaction commit];
  }

  NSWindow* __weak window_;
  NSView* __weak content_;
  const SkAlpha veil_alpha_;
  NSView* __weak compositor_ = nil;
  CALayer* __strong clip_ = nil;
  Shape capsule_;
  Shape panel_;
  Shapes shapes_;
  bool glass_ = false;
};

}  // namespace

// static
std::unique_ptr<AuxCommandBarSurface> AuxCommandBarSurface::Create(
    views::Widget& widget, Edit edit) {
  NSWindow* window = widget.GetNativeWindow().GetNativeNSWindow();
  if (auto* bridge =
          remote_cocoa::NativeWidgetNSWindowBridge::GetFromNSWindow(window)) {
    bridge->SetCommandDispatcher(
        [[AuxCommandBarDispatcher alloc] initWithWindow:window
                                                  edit:std::move(edit)], nil);
  }
  return std::make_unique<AuxCommandBarSurfaceMac>(window, kBarVeilAlpha);
}

// static
std::unique_ptr<AuxCommandBarSurface> AuxCommandBarSurface::CreateForTabSwitcher(
    views::Widget& widget) {
  return std::make_unique<AuxCommandBarSurfaceMac>(
      widget.GetNativeWindow().GetNativeNSWindow(), kSwitcherVeilAlpha);
}

}  // namespace aux
