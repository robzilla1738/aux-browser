// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SMART_PASTE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SMART_PASTE_H_

#include "base/values.h"

class BrowserWindowInterface;

namespace content {
class RenderFrameHost;
class WebContents;
}  // namespace content

namespace aux {

// Editable web-page context menu command ID for Smart Paste.
inline constexpr int kSmartPasteContextCommand = 34176;

enum class SmartPasteSource {
  kShortcut,
  kContextMenu,
  kEditMenu,
};

// Returns true when `contents` is an http(s) web page eligible for Smart Paste.
// When `require_focused_editable` is true (keyboard shortcut path), the web
// page must currently hold native focus inside an editable form control — never
// firing inside Aux's chrome-extension:// chat composer, chrome:// pages, or
// native UI text fields like the omnibox.
bool CanSmartPaste(BrowserWindowInterface* browser,
                   content::WebContents* contents,
                   bool require_focused_editable);

// Convenience check for the ⌘⇧V shortcut resolver.
bool CanSmartPasteShortcut(BrowserWindowInterface* browser);

// Captures the macOS NSPasteboard snapshot (text, html, PNG imageDataUrl,
// PDF file paths and PDF bytes capped at 12 MiB) and dispatches
// `chrome.auxBrowserPreferences.onSmartPasteRequested` to Aux's agent
// extension. Returns true if dispatched.
bool SmartPaste(BrowserWindowInterface* browser,
                content::WebContents* contents,
                content::RenderFrameHost* frame,
                SmartPasteSource source);

// Platform helper (aux_smart_paste_mac.mm): reads the system clipboard into
// `{ text?, html?, imageDataUrl?, pdfFilePaths?, pdfBase64? }`.
base::DictValue ReadSmartPasteClipboardSnapshot();

// Returns true if the current AppKit event is a key-down (shortcut) vs a menu
// click.
bool IsSmartPasteKeyDownEvent();

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SMART_PASTE_H_
