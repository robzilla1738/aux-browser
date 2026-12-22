// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_web_header_drag.h"

#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

#include <cmath>

#include "base/functional/bind.h"
#include "base/no_destructor.h"
#include "base/strings/stringprintf.h"
#include "base/strings/sys_string_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/values.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/common/chrome_isolated_world_ids.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/weak_document_ptr.h"

namespace aux {
namespace {

// Evaluated only for a real press in a page, after dispatch so the page can
// claim the pointer. No page listeners, layout changes or messages to native.
constexpr char kHitTest[] = R"JS(
(x, y) => {
  let hit = document.elementFromPoint(x, y)
  while (hit?.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y)
    if (!inner || inner === hit) break
    hit = inner
  }
  if (!hit || document.designMode === 'on') return false

  const controls = 'a,button,input,select,option,textarea,label,summary,iframe,object,embed,img,picture,video,audio,canvas,svg,[tabindex],[aria-haspopup],[aria-controls],[aria-expanded],[aria-pressed],[data-no-drag],[onclick],[onmousedown],[onpointerdown],[ondragstart],[ontouchstart]'
  const containers = new Set(['banner', 'navigation', 'toolbar', 'none', 'presentation', 'group', 'generic'])
  let header = false
  const parent = el => el.assignedSlot || el.parentElement ||
      (el.parentNode instanceof ShadowRoot ? el.parentNode.host : null)
  for (let el = hit; el; el = parent(el)) {
    const role = el.getAttribute('role')?.trim().toLowerCase()
    if (el.isContentEditable || el.draggable || el.hasPointerCapture(1) ||
        el.matches(controls) || (role && !containers.has(role))) return false

    const css = getComputedStyle(el)
    if (css.getPropertyValue('-webkit-app-region') === 'no-drag' ||
        css.webkitUserDrag === 'element' || !['auto', 'manipulation'].includes(css.touchAction) ||
        !['auto', 'default'].includes(css.cursor)) return false

    const box = el.getBoundingClientRect()
    const semantic = el.matches('header,nav') || ['banner', 'navigation', 'toolbar'].includes(role)
    // Also cover site bars built from plain divs. Never infer a bar from
    // page whitespace, an individual cell, or a tall side navigation rail.
    const bar = el !== document.body && el !== document.documentElement &&
        box.width >= innerWidth * 0.55 && box.top <= 8 && box.height >= 24 && box.height <= 112
    if (bar || (semantic && box.top <= 96 && box.height <= 192)) header = true
  }
  if (!header) return false

  // A caret snaps to nearby text even when the click is in a blank
  // gutter. Inspect the occupied boxes, including pointer-transparent labels.
  const range = document.createRange()
  for (const child of hit.childNodes) {
    let boxes
    if (child.nodeType === Node.TEXT_NODE && child.data.trim()) {
      range.selectNodeContents(child)
      boxes = range.getClientRects()
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      boxes = child.getClientRects()
    } else {
      continue
    }
    for (const r of boxes) {
      if (x >= r.left && x < r.right && y >= r.top && y < r.bottom) return false
    }
  }
  return true
}
)JS";

bool CanMove(NSWindow* window) {
  return window && window.isKeyWindow && window.isVisible && window.isMovable &&
         !window.attachedSheet && !(window.styleMask & NSWindowStyleMaskFullScreen);
}

content::WebContents* Page(NSWindow* window) {
  auto* browser = BrowserView::GetBrowserViewForNativeWindow(gfx::NativeWindow(window));
  return browser && browser->GetIsNormalType() ? browser->GetActiveWebContents() : nullptr;
}

// Draggable chrome can keep focus in the renderer without delivering the
// press to it. Let the active Agent page dismiss transient menus on that
// press. A click in the page follows Blink's usual light-dismiss path.
void NotifyChatOfOutsidePress(NSEvent* event) {
  NSWindow* window = event.window;
  auto* page = window ? Page(window) : nullptr;
  auto* frame = page ? page->GetPrimaryMainFrame() : nullptr;
  if (!frame || !IsAuxChatPage(frame->GetLastCommittedURL())) {
    return;
  }
  NSView* root = window.contentView;
  NSView* container = page->GetNativeView().GetNativeNSView();
  NSPoint point = [root.superview convertPoint:event.locationInWindow
                                     fromView:nil];
  if (!container || [[root hitTest:point] isDescendantOf:container]) {
    return;
  }
  if (frame->IsRenderFrameLive()) {
    frame->ExecuteJavaScriptInIsolatedWorld(
        u"document.dispatchEvent(new Event('aux-native-outside-press'))",
        {}, ISOLATED_WORLD_ID_CHROME_INTERNAL);
  }
}

constexpr auto kModifiers = NSEventModifierFlagControl | NSEventModifierFlagCommand |
                            NSEventModifierFlagOption | NSEventModifierFlagShift;

// There is one physical left button. Never transfer an asynchronous answer
// across presses, documents, panes or Space changes.
class HeaderDrag {
 public:
  NSEvent* Handle(NSEvent* event) {
    if (event.type != NSEventTypeLeftMouseDragged) {
      Reset();
      if (event.type == NSEventTypeLeftMouseDown && event.clickCount == 1 &&
          !(event.modifierFlags & kModifiers) && CanMove(event.window)) {
        press_ = event;
        window_ = event.window;
        const auto serial = serial_;
        dispatch_async(dispatch_get_main_queue(), ^{
          if (serial == serial_) Probe();
        });
      }
      return event;
    }
    // AppKit keeps sending drags during a system move. Do not let them
    // extend a page selection. The original down still gets its matching up.
    if (moving_) return nil;
    if (!press_) return event;
    if (event.window != window_ || (event.modifierFlags & kModifiers)) {
      Reset();
      return event;
    }
    const NSPoint from = press_.locationInWindow;
    const NSPoint to = event.locationInWindow;
    if (std::hypot(from.x - to.x, from.y - to.y) < 3) return event;
    // Once the page starts dragging, it owns the rest of the gesture.
    NSWindow* window = window_;
    NSEvent* press = press_;
    auto* page = CanMove(window) ? Page(window) : nullptr;
    const bool move = eligible_ && page &&
        page->GetPrimaryMainFrame() == document_.AsRenderFrameHostIfValid() &&
        surface_ && surface_.window == window && !surface_.hiddenOrHasHiddenAncestor;
    Reset();
    if (!move) return event;
    moving_ = true;
    [window performWindowDragWithEvent:press];
    return nil;
  }

 private:
  void Reset() {
    ++serial_;
    moving_ = false;
    press_ = nil;
    window_ = nil;
    surface_ = nil;
    document_ = {};
    eligible_ = false;
  }

  void Probe() {
    NSWindow* window = window_;
    auto* page = CanMove(window) ? Page(window) : nullptr;
    if (!page) return;
    const auto& url = page->GetPrimaryMainFrame()->GetLastCommittedURL();
    if (!url.SchemeIsHTTPOrHTTPS() && !url.SchemeIsFile() &&
        !IsAgentExtensionUrl(url)) {
      return;
    }
    NSView* root = window.contentView;
    NSPoint point = press_.locationInWindow;
    NSView* hit = [root hitTest:[root.superview convertPoint:point fromView:nil]];
    NSView* container = page->GetNativeView().GetNativeNSView();
    if (!container || ![hit isDescendantOf:container]) return;

    // WebKit lives in a separately loaded component. Use its client world
    // without loading the framework in Chromium-only sessions.
    WKWebView* web = nil;
    for (NSView* view = hit; view && view != container; view = view.superview) {
      if ([view isKindOfClass:NSClassFromString(@"WKWebView")]) {
        web = (WKWebView*)view;
        break;
      }
    }
    NSView* surface = web ?: page->GetContentNativeView().GetNativeNSView();
    if (!surface || ![hit isDescendantOf:surface]) return;
    NSPoint p = [surface convertPoint:point fromView:nil];
    const NSRect bounds = surface.bounds;
    const double x = p.x - NSMinX(bounds);
    const double y = surface.isFlipped ? p.y - NSMinY(bounds) : NSMaxY(bounds) - p.y;
    if (!NSPointInRect(p, bounds) || y > 384) return;
    auto* frame = page->GetPrimaryMainFrame();
    if (!frame->IsRenderFrameLive()) return;
    document_ = frame->GetWeakDocumentPtr();
    surface_ = surface;
    const auto serial = serial_;
    const auto script = base::StringPrintf(
        "(%s)(%f * innerWidth / visualViewport.scale, %f * innerHeight / visualViewport.scale)",
        kHitTest, x / NSWidth(bounds), y / NSHeight(bounds));
    if (web) {
      Class world = NSClassFromString(@"WKContentWorld");
      [web evaluateJavaScript:base::SysUTF8ToNSString(script) inFrame:nil
               inContentWorld:[world defaultClientWorld]
            completionHandler:^(id result, NSError* error) {
              if (serial == serial_) eligible_ = !error && [@YES isEqual:result];
            }];
      return;
    }
    frame->ExecuteJavaScriptInIsolatedWorld(base::UTF8ToUTF16(script),
        base::BindOnce([](HeaderDrag* self, uint64_t serial, base::Value result) {
          if (serial == self->serial_) self->eligible_ = result.is_bool() && result.GetBool();
        }, base::Unretained(this), serial), ISOLATED_WORLD_ID_CHROME_INTERNAL);
  }

  uint64_t serial_ = 0;
  NSEvent* __strong press_ = nil;
  NSWindow* __weak window_ = nil;
  NSView* __weak surface_ = nil;
  content::WeakDocumentPtr document_;
  bool eligible_ = false;
  bool moving_ = false;
};

}  // namespace

void InstallWebHeaderDrag() {
  static base::NoDestructor<HeaderDrag> drag;
  static id monitor = [NSEvent
      addLocalMonitorForEventsMatchingMask:NSEventMaskLeftMouseDown |
                                           NSEventMaskLeftMouseDragged |
                                           NSEventMaskLeftMouseUp
      handler:^NSEvent*(NSEvent* event) {
        if (event.type == NSEventTypeLeftMouseDown) {
          NotifyChatOfOutsidePress(event);
        }
        return drag->Handle(event);
      }];
  (void)monitor;
}

}  // namespace aux
