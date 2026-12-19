// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SMART_COPY_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SMART_COPY_H_

#include "chrome/browser/ui/views/frame/aux_smart_copy_format.h"

class BrowserWindowInterface;

namespace content {
class RenderFrameHost;
class WebContents;
}  // namespace content

namespace aux {

// The context menu's Copy Code and Copy Table As commands, in the content
// context menu's range beside Chromium's own.
inline constexpr int kCopyTableCommand = 50250;
inline constexpr int kCopyTableMarkdownCommand = 50251;
inline constexpr int kCopyTableCsvCommand = 50252;
inline constexpr int kCopyTableJsonCommand = 50253;
inline constexpr int kCopyCodeCommand = 50254;

// Smart Copy, ⇧⌘C (IDC_AUX_SMART_COPY). Text selected on the page copies as a
// Markdown quote with the page's clean link (aux_clean_link.h) beneath it, the
// link carrying a #:~:text= fragment (Chromium's link to text) that scrolls
// back to the text; rich-text apps get the same quote as HTML. A selection
// inside a code block copies as the code alone (aux_smart_copy_format.h's
// CleanCode). With nothing selected, or the page not focused, it copies the
// clean link as Copy URL (IDC_COPY_URL) does; Copy URL itself always copies the
// link. A toast says what was copied.
void SmartCopy(BrowserWindowInterface* browser,
               content::WebContents* web_contents);

// The context menu's Copy Table As and Copy Code: the table or code block the
// menu was opened on in `frame`.
void CopyTable(BrowserWindowInterface* browser,
               content::RenderFrameHost* frame,
               smart_copy::TableFormat format);
// Copies a table already extracted from the page (for example from Capture's
// element picker) in `format` and shows the copied toast.
void CopyParsedTable(BrowserWindowInterface* browser,
                     const smart_copy::Table& table,
                     smart_copy::TableFormat format);
void CopyCode(BrowserWindowInterface* browser, content::RenderFrameHost* frame);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SMART_COPY_H_
