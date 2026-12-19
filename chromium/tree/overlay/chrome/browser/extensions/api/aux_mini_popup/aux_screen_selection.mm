// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#import "chrome/browser/extensions/api/aux_mini_popup/aux_screen_selection.h"

#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <Vision/Vision.h>

#include <algorithm>
#include <utility>
#include <vector>

#include "base/apple/scoped_cftyperef.h"
#include "base/strings/sys_string_conversions.h"
#import "chrome/browser/extensions/api/aux_mini_popup/aux_screen_source.h"
#include "chrome/browser/extensions/api/aux_mini_popup/aux_selection_geometry.h"
#include "chrome/browser/profiles/profile.h"
#include "ui/base/cocoa/permissions_utils.h"
#include "ui/gfx/mac/coordinate_conversion.h"

namespace {
using Image = base::apple::ScopedCFTypeRef<CGImageRef>;

// All drawing and mouse coordinates are in global Cocoa points. Only convert
// to display coordinates (top left, origin at main screen) at the boundary.
CGRect DisplayRect(NSRect rect) {
  return gfx::ScreenRectFromNSRect(rect).ToCGRect();
}

// The request covers only each display's intersection with the selection.
// Keep nonscreen gaps transparent and composite at the highest device scale.
using ImageReply = void (^)(CGImageRef, NSString*);

API_AVAILABLE(macos(14.0))
void CaptureRegion(SCShareableContent* content,
                   NSArray<SCWindow*>* excluded,
                   CGRect bounds,
                   ImageReply reply) {
  CGFloat scale = 1;
  NSMutableArray<SCContentFilter*>* filters = [NSMutableArray array];
  std::vector<extensions::screen_selection::DisplayCrop> crops;
  for (SCDisplay* display in content.displays) {
    auto* filter = [[SCContentFilter alloc] initWithDisplay:display
                                           excludingWindows:excluded];
    if (auto crop = extensions::screen_selection::CropForDisplay(
            gfx::Rect(bounds), gfx::Rect(display.frame),
            filter.pointPixelScale)) {
      scale = std::max<CGFloat>(scale, filter.pointPixelScale);
      [filters addObject:filter];
      crops.push_back(*crop);
    }
  }
  base::apple::ScopedCFTypeRef<CGColorSpaceRef> space(
      CGColorSpaceCreateWithName(kCGColorSpaceSRGB));
  base::apple::ScopedCFTypeRef<CGContextRef> canvas(
      CGBitmapContextCreate(nullptr, ceil(bounds.size.width * scale),
                            ceil(bounds.size.height * scale), 8, 0, space.get(),
                            kCGImageAlphaPremultipliedLast));
  if (!canvas || !filters.count) {
    reply(nil, @"Could not capture this screen area.");
    return;
  }
  CGContextScaleCTM(canvas.get(), scale, scale);
  auto group = dispatch_group_create();
  auto queue =
      dispatch_queue_create("com.aux.selection.compose", DISPATCH_QUEUE_SERIAL);
  __block NSString* failure = nil;
  for (NSUInteger i = 0; i < filters.count; ++i) {
    const auto& crop = crops[i];
    SCStreamConfiguration* config = [[SCStreamConfiguration alloc] init];
    config.sourceRect = crop.source.ToCGRect();
    config.width = crop.pixels.width();
    config.height = crop.pixels.height();
    config.showsCursor = NO;
    const CGRect dest = crop.destination.ToCGRect();
    dispatch_group_enter(group);
    [SCScreenshotManager
        captureImageWithFilter:filters[i]
                 configuration:config
             completionHandler:^(CGImageRef image, NSError* error) {
               Image held(image, base::scoped_policy::RETAIN);
               dispatch_async(queue, ^{
                 if (!held || error) {
                   failure = error.localizedDescription
                                 ?: @"Could not capture this screen area.";
                 } else {
                   CGContextDrawImage(canvas.get(), dest, held.get());
                 }
                 dispatch_group_leave(group);
               });
             }];
  }
  dispatch_group_notify(group, queue, ^{
    Image image(CGBitmapContextCreateImage(canvas.get()));
    reply(image.get(), failure);
  });
}

// Image and OCR are both derived from the crop. Recognition is best-effort,
// so graphics, unsupported languages and empty cells still make valid picks.
NSDictionary* DescribeImage(CGImageRef image, CGRect rect) {
  auto* bitmap = [[NSBitmapImageRep alloc] initWithCGImage:image];
  NSData* png = [bitmap representationUsingType:NSBitmapImageFileTypePNG
                                     properties:@{}];
  if (!png.length) {
    return nil;
  }

  VNRecognizeTextRequest* request = [[VNRecognizeTextRequest alloc] init];
  request.recognitionLevel = VNRequestTextRecognitionLevelFast;
  request.usesLanguageCorrection = NO;
  VNImageRequestHandler* handler =
      [[VNImageRequestHandler alloc] initWithCGImage:image options:@{}];
  NSMutableArray<NSString*>* lines = [NSMutableArray array];
  if ([handler performRequests:@[ request ] error:nil]) {
    for (VNRecognizedTextObservation* word in request.results) {
      NSString* line = [word topCandidates:1].firstObject.string;
      if (line.length) {
        [lines addObject:line];
      }
    }
  }
  return @{
    @"png" : [png base64EncodedStringWithOptions:0],
    @"text" : [lines componentsJoinedByString:@"\n"],
    @"rect" : [NSValue valueWithRect:rect]
  };
}
}  // namespace

@class AuxScreenSelector;

@interface AuxSelectionView : NSView
@property(nonatomic, weak) AuxScreenSelector* selector;
@end

@interface AuxSelectionPanel : NSPanel
@end
@implementation AuxSelectionPanel
- (BOOL)canBecomeKeyWindow {
  return YES;
}
@end

@interface AuxScreenSelector : NSObject
- (instancetype)initWithProfile:(Profile*)profile
                          space:(const std::string&)space
                         accent:(std::optional<SkColor>)accent
                           mini:(NSWindow*)mini
                         result:(extensions::ScreenSelectionResult)result;
- (void)start;
- (void)stop;
- (void)drawInWindow:(NSWindow*)window;
- (void)resetCursors:(NSView*)view;
- (void)beginDrag:(NSEvent*)event;
- (void)drag:(NSEvent*)event;
- (void)endDrag:(NSEvent*)event;
- (void)key:(NSEvent*)event;
- (void)shiftReleased;
- (void)cancel;
@end

@implementation AuxSelectionView
@synthesize selector = _selector;
- (BOOL)acceptsFirstResponder {
  return YES;
}
- (BOOL)acceptsFirstMouse:(NSEvent*)event {
  return YES;
}
- (void)drawRect:(NSRect)rect {
  [self.selector drawInWindow:self.window];
}
- (void)mouseDown:(NSEvent*)event {
  [self.selector beginDrag:event];
}
- (void)mouseDragged:(NSEvent*)event {
  [self.selector drag:event];
}
- (void)mouseUp:(NSEvent*)event {
  [self.selector endDrag:event];
}
- (void)rightMouseDown:(NSEvent*)event {
  [self.selector cancel];
}
- (void)keyDown:(NSEvent*)event {
  [self.selector key:event];
}
- (void)keyUp:(NSEvent*)event {
  [self.selector key:event];
}
- (void)flagsChanged:(NSEvent*)event {
  if (!(event.modifierFlags & NSEventModifierFlagShift)) {
    [self.selector shiftReleased];
  }
}
- (void)resetCursorRects {
  [self.selector resetCursors:self];
}
@end

@implementation AuxScreenSelector {
  extensions::ScreenSelectionResult _result;
  base::WeakPtr<Profile> _profile;
  std::string _spaceId;
  NSArray<AuxScreenSource*>* _sources;
  NSProgress* _progress;
  __weak NSWindow* _mini;
  NSInteger _originalLevel;
  NSWindowCollectionBehavior _originalBehavior;
  NSColor* _accent;
  NSString* _identifier;
  NSArray<AuxSelectionPanel*>* _panels;
  NSMutableArray<NSValue*>* _regions;
  NSArray<NSValue*>* _beforeDrag;
  NSUInteger _active;
  NSUInteger _revision;
  NSPoint _origin;
  NSPoint _last;
  BOOL _moving;
  BOOL _space;
  BOOL _busy;
  BOOL _adding;
  BOOL _outside;
}

- (instancetype)initWithProfile:(Profile*)profile
                          space:(const std::string&)space
                         accent:(std::optional<SkColor>)accent
                           mini:(NSWindow*)mini
                         result:(extensions::ScreenSelectionResult)result {
  if ((self = [super init])) {
    _profile = profile->GetWeakPtr();
    _spaceId = space;
    _result = std::move(result);
    _identifier = NSUUID.UUID.UUIDString;
    _mini = mini;
    _originalLevel = mini.level;
    _originalBehavior = mini.collectionBehavior;
    _regions = [NSMutableArray array];
    _accent = accent ? [NSColor colorWithSRGBRed:SkColorGetR(*accent) / 255.0
                                           green:SkColorGetG(*accent) / 255.0
                                            blue:SkColorGetB(*accent) / 255.0
                                           alpha:1]
                     : NSColor.controlAccentColor;
  }
  return self;
}

- (void)start {
  NSMutableArray* panels = [NSMutableArray array];
  for (NSScreen* screen in NSScreen.screens) {
    AuxSelectionPanel* panel = [[AuxSelectionPanel alloc]
        initWithContentRect:screen.frame
                  styleMask:NSWindowStyleMaskBorderless |
                            NSWindowStyleMaskNonactivatingPanel
                    backing:NSBackingStoreBuffered
                      defer:NO];
    panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces |
                               NSWindowCollectionBehaviorFullScreenAuxiliary |
                               NSWindowCollectionBehaviorIgnoresCycle;
    panel.level = NSStatusWindowLevel;
    panel.releasedWhenClosed = NO;
    panel.opaque = NO;
    panel.backgroundColor = NSColor.clearColor;
    panel.hasShadow = NO;
    panel.hidesOnDeactivate = NO;
    AuxSelectionView* view =
        [[AuxSelectionView alloc] initWithFrame:panel.contentView.bounds];
    view.selector = self;
    view.accessibilityRole = NSAccessibilityGroupRole;
    view.accessibilityLabel = @"Ask Aux about this";
    view.accessibilityHelp =
        @"Drag an area or use the arrow keys to move and Shift with arrows to "
        @"resize. Press Return to use the selection or Escape to cancel.";
    panel.contentView = view;
    [panel makeFirstResponder:view];
    [panel orderFrontRegardless];
    [panels addObject:panel];
    if (NSPointInRect(NSEvent.mouseLocation, screen.frame)) {
      [panel makeKeyWindow];
    }
  }
  _panels = panels;
  _mini.level = NSStatusWindowLevel + 1;
  _mini.collectionBehavior =
      (_originalBehavior & ~(NSWindowCollectionBehaviorMoveToActiveSpace |
                             NSWindowCollectionBehaviorFullScreenPrimary |
                             NSWindowCollectionBehaviorFullScreenNone)) |
      NSWindowCollectionBehaviorCanJoinAllSpaces |
      NSWindowCollectionBehaviorFullScreenAuxiliary;
  [NSNotificationCenter.defaultCenter
      addObserver:self
         selector:@selector(screenChanged:)
             name:NSApplicationDidChangeScreenParametersNotification
           object:nil];
}

- (void)screenChanged:(NSNotification*)notification {
  [self cancel];
}

- (void)stop {
  ++_revision;
  [_progress cancel];
  _result.Reset();
  [NSNotificationCenter.defaultCenter removeObserver:self];
  for (NSPanel* panel in _panels) {
    [panel orderOut:nil];
  }
  _panels = nil;
  _mini.level = _originalLevel;
  _mini.collectionBehavior = _originalBehavior;
}

- (void)redraw {
  for (NSPanel* panel in _panels) {
    panel.contentView.needsDisplay = YES;
    if (!_beforeDrag) {
      [panel invalidateCursorRectsForView:panel.contentView];
    }
  }
}

- (void)resetCursors:(NSView*)view {
  [view addCursorRect:view.bounds cursor:NSCursor.crosshairCursor];
  for (NSValue* area in _regions) {
    NSRect rect = [view.window convertRectFromScreen:area.rectValue];
    if (!NSIntersectsRect(view.bounds, NSInsetRect(rect, -8, -8))) {
      continue;
    }
    [view addCursorRect:NSIntersectionRect(view.bounds, rect)
                 cursor:NSCursor.openHandCursor];
    if (@available(macOS 15.0, *)) {
      for (CGFloat x : {NSMinX(rect), NSMaxX(rect)}) {
        for (CGFloat y : {NSMinY(rect), NSMaxY(rect)}) {
          NSCursorFrameResizePosition position =
              x == NSMinX(rect) ? NSCursorFrameResizePositionLeft
                                : NSCursorFrameResizePositionRight;
          const auto corner = static_cast<NSCursorFrameResizePosition>(
              position | (y == NSMinY(rect) ? NSCursorFrameResizePositionBottom
                                            : NSCursorFrameResizePositionTop));
          NSRect target =
              NSIntersectionRect(view.bounds, NSMakeRect(x - 8, y - 8, 16, 16));
          if (!NSIsEmptyRect(target)) {
            [view
                addCursorRect:target
                       cursor:
                           [NSCursor
                               frameResizeCursorFromPosition:corner
                                                inDirections:
                                                    NSCursorFrameResizeDirectionsAll]];
          }
        }
      }
    }
  }
}

- (void)drawInWindow:(NSWindow*)window {
  [[NSColor colorWithWhite:0 alpha:_regions.count ? 0.19 : 1.0 / 255] setFill];
  NSRectFillUsingOperation(window.contentView.bounds,
                           NSCompositingOperationCopy);
  for (NSValue* area in _regions) {
    NSRect rect = [window convertRectFromScreen:area.rectValue];
    if (NSIsEmptyRect(rect)) {
      continue;
    }
    // A fully transparent panel pixel passes clicks to the app underneath
    // on macOS. Keep the entire selection available for moving and resizing.
    [[NSColor colorWithWhite:0 alpha:1.0 / 255] setFill];
    NSRectFillUsingOperation(rect, NSCompositingOperationCopy);
    auto* outline =
        [NSBezierPath bezierPathWithRoundedRect:NSInsetRect(rect, -1, -1)
                                        xRadius:5
                                        yRadius:5];
    [NSColor.whiteColor setStroke];
    outline.lineWidth = 3;
    [outline stroke];
    [_accent setStroke];
    outline.lineWidth = 1.5;
    [outline stroke];
    if (_beforeDrag) {
      continue;
    }
    for (CGFloat x : {NSMinX(rect), NSMaxX(rect)}) {
      for (CGFloat y : {NSMinY(rect), NSMaxY(rect)}) {
        auto* grip = [NSBezierPath
            bezierPathWithOvalInRect:NSMakeRect(x - 4, y - 4, 8, 8)];
        [NSColor.whiteColor setFill];
        [grip fill];
        [grip stroke];
      }
    }
  }
}

- (void)beginDrag:(NSEvent*)event {
  if (_busy) {
    // Keep editing responsive during recognition. The abandoned callback
    // must never replace a later selection.
    if (!_mini.visible) {
      return;
    }
    ++_revision;
    [_progress cancel];
    _busy = NO;
  }
  [event.window makeKeyWindow];
  _last = _origin = NSEvent.mouseLocation;
  _beforeDrag = [_regions copy];
  _moving = NO;
  _outside = NO;
  if (!(event.modifierFlags & NSEventModifierFlagShift)) {
    for (NSUInteger i = _regions.count; i > 0; --i) {
      NSRect rect = _regions[i - 1].rectValue;
      if (!NSPointInRect(_origin, NSInsetRect(rect, -8, -8))) {
        continue;
      }
      _active = i - 1;
      CGFloat dx = _origin.x - NSMidX(rect);
      CGFloat dy = _origin.y - NSMidY(rect);
      if (fabs(dx) >= NSWidth(rect) / 2 - 8 &&
          fabs(dy) >= NSHeight(rect) / 2 - 8) {
        _origin = NSMakePoint(dx > 0 ? NSMinX(rect) : NSMaxX(rect),
                              dy > 0 ? NSMinY(rect) : NSMaxY(rect));
      } else {
        _moving = YES;
      }
      return;
    }
    _outside = _mini.visible;
    [_regions removeAllObjects];
  }
  _active = _regions.count;
  [_regions addObject:[NSValue valueWithRect:NSZeroRect]];
}

- (void)drag:(NSEvent*)event {
  if (!_beforeDrag) {
    return;
  }
  NSPoint p = NSEvent.mouseLocation;
  NSRect rect = _regions[_active].rectValue;
  if (_moving || _space) {
    CGFloat dx = p.x - _last.x, dy = p.y - _last.y;
    _origin.x += dx;
    _origin.y += dy;
    rect = NSOffsetRect(rect, dx, dy);
  } else {
    rect = NSMakeRect(std::min(p.x, _origin.x), std::min(p.y, _origin.y),
                      fabs(p.x - _origin.x), fabs(p.y - _origin.y));
  }
  _last = p;
  _regions[_active] = [NSValue valueWithRect:NSIntegralRect(rect)];
  [self redraw];
}

- (void)endDrag:(NSEvent*)event {
  if (!_beforeDrag) {
    return;
  }
  if (NSIsEmptyRect(_regions[_active].rectValue)) {
    _regions = [_beforeDrag mutableCopy];
    if (_outside) {
      return [self cancel];
    }
    if (_regions.count) {
      _active = std::min(_active, _regions.count - 1);
      if (_mini.visible) {
        [self capture];
      }
    }
  } else {
    _adding = event.modifierFlags & NSEventModifierFlagShift;
    if (!_adding) {
      [self capture];
    }
  }
  _beforeDrag = nil;
  [self redraw];
}

- (void)shiftReleased {
  if (_adding && !_busy && !_beforeDrag && _regions.count) {
    [self capture];
  }
}

- (void)key:(NSEvent*)event {
  if (event.keyCode == 49) {
    _space = event.type == NSEventTypeKeyDown;
    return;
  }
  if (event.type != NSEventTypeKeyDown) {
    return;
  }
  if (event.keyCode == 53) {
    if (!_beforeDrag) {
      return [self cancel];
    }
    _regions = [_beforeDrag mutableCopy];
    if (_regions.count) {
      _active = std::min(_active, _regions.count - 1);
    }
    _beforeDrag = nil;
    if (_regions.count && _mini.visible) {
      [self capture];
    }
    [self redraw];
    return;
  }
  if (_busy || _beforeDrag) {
    return;
  }
  if (event.keyCode == 36 || event.keyCode == 76) {
    if (_regions.count) {
      [self capture];
    }
    return;
  }
  if (event.keyCode < 123 || event.keyCode > 126) {
    return;
  }
  if (!_regions.count) {
    NSPoint p = NSEvent.mouseLocation;
    [_regions addObject:[NSValue valueWithRect:NSMakeRect(p.x - 80, p.y - 35,
                                                          160, 70)]];
    _active = 0;
  }
  _active = std::min(_active, _regions.count - 1);
  CGFloat dx = (event.keyCode == 124) - (event.keyCode == 123);
  CGFloat dy = (event.keyCode == 126) - (event.keyCode == 125);
  NSRect rect = _regions[_active].rectValue;
  if (event.modifierFlags & NSEventModifierFlagShift) {
    rect.size.width = std::max<CGFloat>(1, rect.size.width + dx);
    rect.size.height = std::max<CGFloat>(1, rect.size.height + dy);
    rect.origin.y -= dy;
  } else {
    rect = NSOffsetRect(rect, dx, dy);
  }
  _regions[_active] = [NSValue valueWithRect:rect];
  [self redraw];
}

- (void)cancel {
  if (_result) {
    _result.Run({}, {}, {});
  }
}

- (BOOL)requestScreenPermission {
  // Avoid covering the macOS prompt with our transient selection panels.
  for (NSPanel* panel in _panels) {
    [panel orderOut:nil];
  }
  const auto level = _mini.level;
  _mini.level = NSNormalWindowLevel;
  const BOOL granted = ui::TryPromptUserForScreenCapture();
  if (!_result) {
    return NO;
  }
  _mini.level = level;
  for (NSPanel* panel in _panels) {
    [panel orderFrontRegardless];
  }
  return granted;
}

- (void)capture {
  _adding = NO;
  _busy = YES;
  if (@available(macOS 14.0, *)) {
    NSMutableSet* omitted = [NSMutableSet set];
    for (NSPanel* panel in _panels) {
      [omitted addObject:@(panel.windowNumber)];
    }
    if (_mini) {
      [omitted addObject:@(_mini.windowNumber)];
    }
    NSArray<NSValue*>* regions = [_regions copy];
    _progress = [NSProgress discreteProgressWithTotalUnitCount:1];
    _sources =
        AuxVisibleScreenSources(_profile.get(), _spaceId, regions, omitted);
    BOOL needsDisplay = NO;
    for (AuxScreenSource* source in _sources) {
      if (!source.hasPage) {
        needsDisplay = YES;
        break;
      }
    }
    // Visible Aux pages never require an OS grant. If Accessibility already
    // supplies usable evidence for another app it remains independent, too.
    BOOL displayAllowed = needsDisplay && ui::IsScreenCaptureAllowed();
    if (needsDisplay && !displayAllowed && !AXIsProcessTrusted()) {
      displayAllowed = [self requestScreenPermission];
      if (!_result) {
        return;
      }
      if (!displayAllowed) {
        _result.Run(
            {}, {},
            "Allow Aux in System Settings > Privacy & Security > Screen "
            "& System Audio Recording to capture other apps.");
        return;
      }
    }
    if (_mini) {
      base::DictValue pending;
      pending.Set("id", base::SysNSStringToUTF8(_identifier));
      pending.Set("regions", base::ListValue());
      _result.Run(std::move(pending),
                  gfx::ScreenRectFromNSRect(_regions[_active].rectValue), {});
      if (!_result) {
        return;
      }
    }
    if (!displayAllowed) {
      [self captureRegions:regions
                   content:nil
                  excluded:@[]
                   results:[NSMutableArray array]];
      return;
    }
    NSUInteger revision = ++_revision;
    __weak AuxScreenSelector* weakSelf = self;
    auto handler = ^(SCShareableContent* content, NSError* error) {
      dispatch_async(dispatch_get_main_queue(), ^{
        AuxScreenSelector* owner = weakSelf;
        if (!owner || owner->_revision != revision) {
          return;
        }
        if (error || !content) {
          owner->_result.Run(
              {}, {},
              base::SysNSStringToUTF8(error.localizedDescription
                                          ?: @"Check Screen Recording access "
                                             @"for Aux in System Settings."));
          return;
        }
        NSMutableArray<SCWindow*>* excluded = [NSMutableArray array];
        for (SCWindow* window in content.windows) {
          if ([omitted containsObject:@(window.windowID)]) {
            [excluded addObject:window];
          }
        }
        [owner captureRegions:regions
                      content:content
                     excluded:excluded
                      results:[NSMutableArray array]];
      });
    };
    [SCShareableContent getShareableContentExcludingDesktopWindows:NO
                                               onScreenWindowsOnly:YES
                                                 completionHandler:handler];
  } else {
    _result.Run({}, {}, "Screen selection requires macOS 14 or later.");
  }
}

- (void)captureRegions:(NSArray<NSValue*>*)regions
               content:(SCShareableContent*)content
              excluded:(NSArray<SCWindow*>*)excluded
               results:(NSMutableArray<NSDictionary*>*)results
    API_AVAILABLE(macos(14.0)) {
  CGRect bounds = DisplayRect(regions[results.count].rectValue);
  NSUInteger revision = _revision;
  __weak AuxScreenSelector* weakSelf = self;
  NSProgress* progress = _progress;
  AuxScreenSource* source = _sources[results.count];
  auto finish = ^(NSDictionary* result, NSString* failure) {
    dispatch_async(dispatch_get_main_queue(), ^{
      AuxScreenSelector* owner = weakSelf;
      if (!owner || owner->_revision != revision || progress.cancelled) {
        return;
      }
      if (!result) {
        if (!content && !source.hasPage && !ui::IsScreenCaptureAllowed()) {
          if ([owner requestScreenPermission]) {
            [owner capture];
            return;
          }
          if (!owner->_result) {
            return;
          }
        }
        owner->_result.Run({}, {},
                           base::SysNSStringToUTF8(
                               failure ?: @"Could not save this screen area."));
        return;
      }
      [results addObject:result];
      if (results.count < regions.count) {
        [owner captureRegions:regions
                      content:content
                     excluded:excluded
                      results:results];
      } else {
        [owner deliver:results];
      }
    });
  };
  if (content) {
    CaptureRegion(
        content, excluded, bounds, ^(CGImageRef image, NSString* failure) {
          if (!progress.cancelled) {
            finish(image && !failure ? DescribeImage(image, bounds) : nil,
                   failure);
          }
        });
    return;
  }
  auto queue = dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
  if (source.hasPage) {
    [source copyPageImage:^(CGImageRef image) {
      Image held(image, base::scoped_policy::RETAIN);
      dispatch_async(queue, ^{
        if (!progress.cancelled) {
          finish(held ? DescribeImage(held.get(), bounds) : nil,
                 @"This page changed before Aux could capture it.");
        }
      });
    }];
    return;
  }
  dispatch_async(queue, ^{
    NSArray* items = [source accessibilityItems:progress];
    if (!items.count) {
      finish(nil, @"No complete accessible labels in this area. Allow Aux in "
                  @"System Settings > Privacy & Security > Screen & System "
                  @"Audio Recording to capture its pixels.");
      return;
    }
    finish(@{
      @"rect" : [NSValue valueWithRect:bounds],
      @"text" : [[items valueForKey:@"text"] componentsJoinedByString:@"\n"],
      @"accessibility" : items
    },
           nil);
  });
}

- (void)deliver:(NSArray<NSDictionary*>*)results {
  _busy = NO;
  base::DictValue selection;
  selection.Set("id", base::SysNSStringToUTF8(_identifier));
  base::ListValue regions;
  for (NSDictionary* record in results) {
    NSRect rect = [record[@"rect"] rectValue];
    base::DictValue region;
    region.Set("x", static_cast<int>(rect.origin.x));
    region.Set("y", static_cast<int>(rect.origin.y));
    region.Set("width", static_cast<int>(rect.size.width));
    region.Set("height", static_cast<int>(rect.size.height));
    if (record[@"png"]) {
      region.Set("png", base::SysNSStringToUTF8(record[@"png"]));
    }
    [_sources[regions.size()] describe:region items:record[@"accessibility"]];
    NSString* text = record[@"text"];
    if (text.length) {
      region.Set("text", base::SysNSStringToUTF8(text));
    }
    regions.Append(std::move(region));
  }
  selection.Set("regions", std::move(regions));
  auto anchor = gfx::ScreenRectFromNSRect(_regions[_active].rectValue);
  NSString* application = _sources[_active].appName;
  if (application.length) {
    selection.Set("appName", base::SysNSStringToUTF8(application));
  }
  _result.Run(std::move(selection), anchor, {});
}
@end

namespace extensions {
namespace {
AuxScreenSelector* g_selector;
}  // namespace
void StartScreenSelection(Profile* profile,
                          const std::string& space,
                          std::optional<SkColor> accent,
                          gfx::NativeWindow mini,
                          ScreenSelectionResult result) {
  g_selector =
      [[AuxScreenSelector alloc] initWithProfile:profile
                                           space:space
                                          accent:accent
                                            mini:mini.GetNativeNSWindow()
                                          result:std::move(result)];
  [g_selector start];
}

void StopScreenSelection() {
  [g_selector stop];
  g_selector = nil;
}

bool HasScreenSelection() {
  return g_selector != nil;
}

}  // namespace extensions
