// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_capture_card.h"

#import <AppKit/AppKit.h>

namespace aux {

// ui::Clipboard would decode the PNG and encode it again on the UI thread; a
// full page is tens of megapixels. The bytes go on as they are.
bool WriteCapturePngToPasteboard(base::span<const uint8_t> png) {
  NSData* data = [NSData dataWithBytes:png.data() length:png.size()];
  NSPasteboard* pasteboard = NSPasteboard.generalPasteboard;
  [pasteboard clearContents];
  return [pasteboard setData:data forType:NSPasteboardTypePNG];
}

}  // namespace aux
