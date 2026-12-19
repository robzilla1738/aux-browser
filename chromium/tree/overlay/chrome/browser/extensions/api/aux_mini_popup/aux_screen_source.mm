// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#import "chrome/browser/extensions/api/aux_mini_popup/aux_screen_source.h"

#import <ApplicationServices/ApplicationServices.h>

#include "base/apple/bridging.h"
#include "base/apple/scoped_cftyperef.h"
#include "base/functional/bind.h"
#include "base/strings/sys_string_conversions.h"
#include "base/time/time.h"
#include "chrome/browser/extensions/api/aux_mini_popup/aux_selection_geometry.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/global_browser_collection.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "components/sessions/content/session_tab_helper.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/web_contents.h"
#include "extensions/browser/extension_api_frame_id_map.h"
#include "skia/ext/skia_utils_mac.h"
#include "ui/gfx/mac/coordinate_conversion.h"

namespace {
using AXElement = base::apple::ScopedCFTypeRef<AXUIElementRef>;

// Dock maintains a transparent display-sized backing window above ordinary
// windows. Its real tiles, menus and other partial overlays still occlude.
bool IsDockBackdrop(NSDictionary* info, CGRect frame) {
  if ([info[(__bridge NSString*)kCGWindowLayer] intValue] != kCGDockWindowLevel) {
    return false;
  }
  const pid_t pid = [info[(__bridge NSString*)kCGWindowOwnerPID] intValue];
  NSRunningApplication* app =
      [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
  if (![app.bundleIdentifier isEqualToString:@"com.apple.dock"]) {
    return false;
  }
  for (NSScreen* screen in NSScreen.screens) {
    if (CGRectEqualToRect(frame, gfx::ScreenRectFromNSRect(screen.frame).ToCGRect())) {
      return true;
    }
  }
  return false;
}

id Attribute(AXUIElementRef item, CFStringRef key) {
  CFTypeRef value = nullptr;
  if (AXUIElementCopyAttributeValue(item, key, &value) != kAXErrorSuccess) {
    return nil;
  }
  return CFBridgingRelease(value);
}

bool Bounds(AXUIElementRef item, CGRect* frame) {
  id position = Attribute(item, kAXPositionAttribute);
  id size = Attribute(item, kAXSizeAttribute);
  return position && size &&
         CFGetTypeID((__bridge CFTypeRef)position) == AXValueGetTypeID() &&
         CFGetTypeID((__bridge CFTypeRef)size) == AXValueGetTypeID() &&
         AXValueGetValue((__bridge AXValueRef)position, kAXValueTypeCGPoint,
                         &frame->origin) &&
         AXValueGetValue((__bridge AXValueRef)size, kAXValueTypeCGSize,
                         &frame->size);
}

AXElement ElementAt(AXUIElementRef app, CGPoint p) {
  AXElement found;
  AXUIElementCopyElementAtPosition(app, p.x, p.y, found.InitializeInto());
  return found;
}

id TextRangeAttribute(AXUIElementRef item, CFStringRef key, CFRange range) {
  base::apple::ScopedCFTypeRef<AXValueRef> argument(
      AXValueCreate(kAXValueTypeCFRange, &range));
  CFTypeRef value = nullptr;
  if (!argument || AXUIElementCopyParameterizedAttributeValue(
                       item, key, argument.get(), &value) != kAXErrorSuccess) {
    return nil;
  }
  return CFBridgingRelease(value);
}

// Start with only the scrolled-into-view range. Split ranges touching an
// edge until their glyph bounds are fully inside or outside the rectangle.
// Neither a large text area nor a clipped input may contribute a hidden value.
void ReadTextRange(AXUIElementRef app,
                   AXUIElementRef item,
                   NSString* role,
                   CFRange range,
                   CGRect selection,
                   NSProgress* progress,
                   NSMutableArray<NSDictionary*>* items) {
  if (progress.cancelled || range.length <= 0 || range.location < 0 ||
      range.location > LONG_MAX - range.length) {
    return;
  }
  id bounds =
      TextRangeAttribute(item, kAXBoundsForRangeParameterizedAttribute, range);
  CGRect rect;
  if (!bounds ||
      CFGetTypeID((__bridge CFTypeRef)bounds) != AXValueGetTypeID() ||
      !AXValueGetValue((__bridge AXValueRef)bounds, kAXValueTypeCGRect,
                       &rect) ||
      !CGRectIntersectsRect(rect, selection)) {
    return;
  }
  if (!CGRectContainsRect(selection, rect)) {
    if (range.length > 1) {
      const auto half = range.length / 2;
      ReadTextRange(app, item, role, CFRangeMake(range.location, half),
                    selection, progress, items);
      ReadTextRange(app, item, role,
                    CFRangeMake(range.location + half, range.length - half),
                    selection, progress, items);
    }
    return;
  }
  auto visible =
      ElementAt(app, CGPointMake(CGRectGetMidX(rect), CGRectGetMidY(rect)));
  if (!visible || !CFEqual(visible.get(), item)) {
    return;
  }
  id label =
      TextRangeAttribute(item, kAXStringForRangeParameterizedAttribute, range);
  if ([label isKindOfClass:NSString.class] && [label length]) {
    [items addObject:@{
      @"role" : role,
      @"text" : label,
      @"rect" : [NSValue valueWithRect:rect]
    }];
  }
}

// Only read a control's entire label once it is inside the selection.
// Requesting the AXValue of an intersecting text area would otherwise copy
// the entire document, including offscreen text.
void CollectLabels(AXUIElementRef app,
                   AXUIElementRef window,
                   CGRect selection,
                   NSProgress* progress,
                   NSMutableArray<NSDictionary*>* items) {
  NSMutableArray* queue = [NSMutableArray arrayWithObject:(__bridge id)window];
  NSMutableSet* seen = [NSMutableSet set];
  while (queue.count && !progress.cancelled) {
    @autoreleasepool {
      id node = queue.lastObject;
      [queue removeLastObject];
      if ([seen containsObject:node] ||
          CFGetTypeID((__bridge CFTypeRef)node) != AXUIElementGetTypeID()) {
        continue;
      }
      [seen addObject:node];
      AXUIElementRef item = (__bridge AXUIElementRef)node;
      CGRect rect = CGRectZero;
      if (Bounds(item, &rect) && !CGRectIntersectsRect(selection, rect)) {
        continue;
      }
      NSArray* children = Attribute(item, kAXVisibleChildrenAttribute)
                              ?: Attribute(item, kAXChildrenAttribute);
      if ([children isKindOfClass:NSArray.class] && children.count) {
        [queue addObjectsFromArray:children.reverseObjectEnumerator.allObjects];
      }
      if (CGRectIsEmpty(rect) ||
          [Attribute(item, kAXSubroleAttribute)
              isEqual:(__bridge NSString*)kAXSecureTextFieldSubrole]) {
        continue;
      }
      NSString* role = Attribute(item, kAXRoleAttribute);
      if (![role isKindOfClass:NSString.class]) {
        continue;
      }
      if ([role isEqual:(__bridge NSString*)kAXTextAreaRole] ||
          [role isEqual:(__bridge NSString*)kAXTextFieldRole]) {
        id visibleRange = Attribute(item, kAXVisibleCharacterRangeAttribute);
        CFRange range;
        if (visibleRange &&
            CFGetTypeID((__bridge CFTypeRef)visibleRange) ==
                AXValueGetTypeID() &&
            AXValueGetValue((__bridge AXValueRef)visibleRange,
                            kAXValueTypeCFRange, &range)) {
          ReadTextRange(app, item, role, range,
                        CGRectIntersection(selection, rect), progress, items);
        }
        continue;
      }
      if (!CGRectContainsRect(selection, rect)) {
        continue;
      }
      // Ignore hidden alternatives (stacked tabs, menus, etc.).
      auto visible =
          ElementAt(app, CGPointMake(CGRectGetMidX(rect), CGRectGetMidY(rect)));
      if (!visible || !CFEqual(visible.get(), item)) {
        continue;
      }
      NSMutableOrderedSet* parts = [NSMutableOrderedSet orderedSet];
      for (CFStringRef key :
           {kAXTitleAttribute, kAXValueAttribute, kAXDescriptionAttribute}) {
        id label = Attribute(item, key);
        if ([label isKindOfClass:NSString.class] && [label length]) {
          [parts addObject:label];
        }
      }
      if (parts.count) {
        [items addObject:@{
          @"role" : role,
          @"text" : [parts.array componentsJoinedByString:@" "],
          @"rect" : [NSValue valueWithRect:rect]
        }];
      }
    }
  }
}

std::string DocumentId(content::WebContents* contents) {
  return extensions::ExtensionApiFrameIdMap::GetDocumentId(
             contents->GetPrimaryMainFrame())
      .ToString();
}
}  // namespace

@implementation AuxScreenSource {
  pid_t _process;
  gfx::Rect _selection;
  CGRect _windowFrame;
  base::WeakPtr<content::WebContents> _page;
  gfx::Rect _viewport;
  gfx::Rect _area;
  std::string _document;
  std::string _url;
  int _tab;
}
@synthesize appName = _appName;

- (instancetype)initWithRegion:(gfx::Rect)region
                       windows:(NSArray<NSDictionary*>*)windows
                       omitted:(NSSet<NSNumber*>*)omitted
                       profile:(Profile*)profile
                         space:(const std::string&)space {
  if ((self = [super init])) {
    _selection = region;
    // Window metadata is ordered front to back. A partial intersection in
    // front invalidates a single-source read. Use the display crop instead.
    for (NSDictionary* info in windows) {
      NSNumber* number = info[(__bridge NSString*)kCGWindowNumber];
      if ([omitted containsObject:number] ||
          [info[(__bridge NSString*)kCGWindowAlpha] doubleValue] <= 0) {
        continue;
      }
      NSDictionary* bounds = info[(__bridge NSString*)kCGWindowBounds];
      CGRect frame;
      if (!CGRectMakeWithDictionaryRepresentation(
              base::apple::NSToCFPtrCast(bounds), &frame) ||
          !CGRectIntersectsRect(frame, region.ToCGRect()) ||
          IsDockBackdrop(info, frame)) {
        continue;
      }
      if (CGRectContainsRect(frame, region.ToCGRect())) {
        _windowFrame = frame;
        _process = [info[(__bridge NSString*)kCGWindowOwnerPID] intValue];
        _appName = info[(__bridge NSString*)kCGWindowOwnerName];
        if (profile && _process == getpid()) {
          [self findPageInWindow:number.integerValue
                         profile:profile
                           space:space];
        }
      }
      break;
    }
  }
  return self;
}

- (void)findPageInWindow:(NSInteger)number
                 profile:(Profile*)profile
                   space:(const std::string&)space {
  GlobalBrowserCollection::GetInstance()->ForEach(
      [&](BrowserWindowInterface* browser) {
        if (browser->GetProfile() != profile ||
            aux::AuxOrganizationWindowController::ThemeSpaceIdFor(browser) !=
                space) {
          return true;
        }
        for (auto* tab : browser->GetAllTabInterfaces()) {
          auto* page = tab->GetContents();
          auto* view = page ? page->GetRenderWidgetHostView() : nullptr;
          if (!view || !view->IsShowing()) {
            continue;
          }
          // Match the owning window. Remote Cocoa may use a detached
          // in-process placeholder for the renderer's native NSView.
          NSWindow* window = page->GetTopLevelNativeWindow().GetNativeNSWindow();
          if (window.windowNumber != number ||
              page->GetVisibility() == content::Visibility::HIDDEN) {
            continue;
          }
          auto area = extensions::screen_selection::PageArea(
              _selection, view->GetViewBounds(), gfx::Rect(_windowFrame));
          if (!area) {
            continue;
          }
          _area = *area;
          _viewport = view->GetViewBounds();
          _document = DocumentId(page);
          _url = page->GetLastCommittedURL().spec();
          _tab = sessions::SessionTabHelper::IdForTab(page).id();
          _page = page->GetWeakPtr();
          return false;
        }
        return true;
      },
      BrowserCollection::Order::kActivation);
}

- (BOOL)hasPage {
  return _page && DocumentId(_page.get()) == _document &&
         _page->GetLastCommittedURL().spec() == _url;
}

- (void)copyPageImage:(void (^)(CGImageRef))reply {
  auto* view = self.hasPage ? _page->GetRenderWidgetHostView() : nullptr;
  if (!view || view->GetViewBounds() != _viewport || !view->IsShowing()) {
    reply(nullptr);
    return;
  }
  view->CopyFromSurface(
      _area, gfx::ScaleToCeiledSize(_area.size(), view->GetDeviceScaleFactor()),
      base::Seconds(5),
      base::BindOnce(
          [](void (^done)(CGImageRef),
             const content::CopyFromSurfaceResult& result) {
            if (!result || result->bitmap.drawsNothing()) {
              done(nullptr);
              return;
            }
            done(skia::SkBitmapToNSBitmapImageRep(result->bitmap).CGImage);
          },
          reply));
}

- (NSArray<NSDictionary*>*)accessibilityItems:(NSProgress*)progress {
  if (_process <= 0 || _process == getpid() || !AXIsProcessTrusted() ||
      progress.cancelled) {
    return nil;
  }
  AXElement app(AXUIElementCreateApplication(_process));
  auto hit = ElementAt(app.get(), _selection.CenterPoint().ToCGPoint());
  if (!hit) {
    return nil;
  }
  id window = Attribute(hit.get(), kAXWindowAttribute);
  if (!window ||
      CFGetTypeID((__bridge CFTypeRef)window) != AXUIElementGetTypeID()) {
    return nil;
  }
  CGRect frame;
  if (!Bounds((__bridge AXUIElementRef)window, &frame) ||
      !CGRectEqualToRect(_windowFrame, frame)) {
    return nil;
  }
  NSMutableArray* items = [NSMutableArray array];
  CollectLabels(app.get(), (__bridge AXUIElementRef)window,
                _selection.ToCGRect(), progress, items);
  return items;
}

- (void)describe:(base::DictValue&)region items:(NSArray<NSDictionary*>*)items {
  if (_appName.length) {
    region.Set("appName", base::SysNSStringToUTF8(_appName));
  }
  if (self.hasPage) {
    base::DictValue page;
    page.Set("x", _area.x());
    page.Set("y", _area.y());
    page.Set("width", _area.width());
    page.Set("height", _area.height());
    page.Set("viewportWidth", _viewport.width());
    page.Set("viewportHeight", _viewport.height());
    page.Set("tabId", _tab);
    page.Set("documentId", _document);
    page.Set("url", _url);
    region.Set("page", std::move(page));
  }
  if (items.count) {
    base::ListValue labels;
    for (NSDictionary* item in items) {
      const gfx::Rect rect([item[@"rect"] rectValue]);
      base::DictValue label;
      label.Set("x", rect.x());
      label.Set("y", rect.y());
      label.Set("width", rect.width());
      label.Set("height", rect.height());
      label.Set("role", base::SysNSStringToUTF8(item[@"role"]));
      label.Set("text", base::SysNSStringToUTF8(item[@"text"]));
      labels.Append(std::move(label));
    }
    region.Set("accessibility", std::move(labels));
  }
}
@end

NSArray<AuxScreenSource*>* AuxVisibleScreenSources(Profile* profile,
                                                   const std::string& space,
                                                   NSArray<NSValue*>* regions,
                                                   NSSet<NSNumber*>* omitted) {
  NSArray* windows =
      base::apple::CFToNSOwnershipCast(CGWindowListCopyWindowInfo(
          kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
          kCGNullWindowID));
  NSMutableArray* sources = [NSMutableArray array];
  for (NSValue* region in regions) {
    [sources
        addObject:[[AuxScreenSource alloc]
                      initWithRegion:gfx::ScreenRectFromNSRect(region.rectValue)
                             windows:windows
                             omitted:omitted
                             profile:profile
                               space:space]];
  }
  return sources;
}
