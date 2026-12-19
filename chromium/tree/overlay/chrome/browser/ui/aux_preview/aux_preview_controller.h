// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_AUX_PREVIEW_AUX_PREVIEW_CONTROLLER_H_
#define CHROME_BROWSER_UI_AUX_PREVIEW_AUX_PREVIEW_CONTROLLER_H_
#include <optional>
#include <string>
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/callback_list.h"
#include "base/values.h"
#include "url/gurl.h"
class BrowserWindowInterface;
class Profile;
namespace content { class RenderFrameHost; class WebContents; }
namespace aux::preview {
// Spaces share Peek preferences. Shift-click and cross-site new tabs are enabled initially.
inline constexpr char kPeekOrdinaryLinksPref[] = "aux.peek_links_enabled";
inline constexpr char kPeekShiftClickPref[] = "aux.peek_shift_click_enabled";
inline constexpr char kPeekOtherSitesPref[] = "aux.peek_other_sites_enabled";
enum class Kind { kPeek, kQuick };
// kGhostClick is Option-Shift on a link: that link in a Ghost (aux_ghost.h).
enum class Trigger { kContextMenu, kModifierClick, kOptInLinkClick, kOtherSiteLink, kGhostClick };
// Native toolbar owner registers once; must install the real location bar plus
// back/dismiss/promote controls before any popup is shown. No JS registration.
void SetNativeWindowDecorator(base::RepeatingCallback<bool(BrowserWindowInterface*)>);
base::CallbackListSubscription ObservePresentation(BrowserWindowInterface*, base::RepeatingClosure);
struct OpenResult {
  raw_ptr<BrowserWindowInterface> browser = nullptr;
  std::string error;
};
// Native user intent only. These are NOT renderer-selected permission flags.
// The frame must belong to the active source tab/document at the actual event.
OpenResult OpenPeek(BrowserWindowInterface*, content::RenderFrameHost*,
                    const GURL&, Trigger);
// A Ghost (aux_ghost.h): a tab of the current Space in a clean room of its own,
// from a link pressed in `frame`, or with no frame (the command bar) from the
// window itself.
bool CanOpenGhost(BrowserWindowInterface*);
OpenResult OpenGhost(BrowserWindowInterface*, content::RenderFrameHost*, const GURL&);
// Peek's ghost button: opens the Peek's URL as a Ghost tab in its source
// window and closes Peek.
void ToggleGhost(BrowserWindowInterface* peek, base::OnceCallback<void(base::DictValue)> done);
bool CanOpenQuick(BrowserWindowInterface*);
OpenResult OpenQuick(BrowserWindowInterface*, const GURL&);
// Little Aux with no window to open over: a link from another app while no
// Aux window is open. "Open in Aux" then opens or reuses a window.
OpenResult OpenQuickForProfile(Profile*, const GURL&);
// Little Aux keeps its own place and size, apart from Chromium's popups.
void RememberQuickBounds(BrowserWindowInterface*);
std::optional<Kind> GetKind(const BrowserWindowInterface*);
// The normal window a preview was opened from, while it is still alive.
BrowserWindowInterface* GetSource(const BrowserWindowInterface*);
bool IsPeekContents(content::WebContents*);
bool IsPreviewContents(content::WebContents*);
// Root close path calls this before closing a marked window. False means retain
// the window and display the reason; never force-destroy active preview work.
bool CanClose(BrowserWindowInterface*, std::string* reason);
bool Dismiss(BrowserWindowInterface*, std::string* reason);
bool Back(BrowserWindowInterface*);
// The Space Little Aux's "Open in <Space>" and ⌘O name and open into: the one
// its source window shows, else the one the main window used last shows, never
// one only a put-away window shows. Empty when no window on screen shows a
// listed Space.
std::string OpenSpaceId(BrowserWindowInterface* preview);
// Explicit actual native destination; null chooses/creates a same-profile main
// window through Chromium. Never retarget to another profile or clone the tab.
// With no destination, `space_id` opens the page in that Space the way the
// sidebar's Space switcher opens it: the window showing the Space (or the one
// the preview came from) switches to it and comes to the front with the page
// as its tab in front. A Space in another data group gets the address only.
void Promote(BrowserWindowInterface* preview, BrowserWindowInterface* destination,
             const std::string& space_id,
             base::OnceCallback<void(base::DictValue)> done);
// Peek's "Open in split": moves the page into its source window and joins it
// to that window's active tab as a split.
void PromoteToSplit(BrowserWindowInterface* preview,
                    base::OnceCallback<void(base::DictValue)> done);
base::DictValue Presentation(BrowserWindowInterface*);
// Route downloads, child windows and other tab actions through the preview's owner.
void ReportRestriction(content::WebContents*, std::string reason);
bool CurrentOwner(content::WebContents*);
}  // namespace aux::preview
#endif
