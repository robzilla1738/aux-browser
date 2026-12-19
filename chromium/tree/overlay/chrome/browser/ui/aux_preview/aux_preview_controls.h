// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_AUX_PREVIEW_AUX_PREVIEW_CONTROLS_H_
#define CHROME_BROWSER_UI_AUX_PREVIEW_AUX_PREVIEW_CONTROLS_H_
#include <optional>
#include <string>
#include "ui/gfx/geometry/rect.h"
class BrowserWindowInterface;
namespace content { class WebContents; }
namespace views { class ImageButton; class View; class Widget; }
namespace aux::preview {
// Registers the native decorator. Called before native preview creation; no
// renderer or startup feature flag is allowed to install a substitute.
void EnsureNativePreviewControls();
int NativePreviewControlsWidth(BrowserWindowInterface*);
// The space above and below a preview's field, inside its bar.
int NativePreviewBarPadding(BrowserWindowInterface*);
// ⌘O in a preview. Little Aux's "Open in <Space>": moves its page into the
// main window, in the Space that window shows. Peek's "Expand to tab": keeps
// its page as a tab in the window it came from, the panel opening onto the
// card. False for any other window.
bool OpenQuickInAux(BrowserWindowInterface*);
// Little Aux's copy-link button: copies the page's address, and `button`, the
// one in its field, is a check for a moment. False for any other window.
bool CopyQuickLink(BrowserWindowInterface*, views::ImageButton* button);
// That button's glyph in the field: quiet at rest, in full ink under the pointer.
void StyleQuickLinkButton(views::ImageButton* button);
// A Quick window opened with no address starts with an empty field, ready to type.
void ClearQuickAddress(BrowserWindowInterface*);
// Peek is a sheet at about 90% of its source window's page card, in screen
// coordinates. Empty when the source has no card to sit over.
std::optional<gfx::Rect> PeekSheetBounds(BrowserWindowInterface* source);
// Once Peek is shown: dims the source card, flies the sheet out of the link
// that was pressed, and keeps it over the card.
void PresentPeekSheet(BrowserWindowInterface* peek);
// Peek's window is a panel over its card: no traffic lights, and it neither
// moves nor resizes on its own (aux_peek_window_mac.mm).
void PreparePeekWindow(views::Widget& widget);
// A short status over the bottom of a window's card that fades on its own,
// in place of a modal alert.
void ShowPreviewStatus(BrowserWindowInterface*, const std::u16string& text);
}
#endif
