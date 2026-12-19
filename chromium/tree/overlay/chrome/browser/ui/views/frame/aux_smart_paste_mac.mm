// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_smart_paste.h"

#import <AppKit/AppKit.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

#include <algorithm>
#include <array>
#include <cstdint>
#include <string>
#include <vector>

#include "base/apple/foundation_util.h"
#include "base/base64.h"
#include "base/containers/span.h"
#include "base/files/scoped_file.h"
#include "base/posix/eintr_wrapper.h"
#include "base/strings/sys_string_conversions.h"

namespace aux {
namespace {

// Generous IPC payload caps (12 MiB for binary images/PDFs, per contract).
constexpr size_t kMaxBinaryBytes = 12 * 1024 * 1024;
constexpr size_t kMaxTextBytes = 1 * 1024 * 1024;
constexpr size_t kMaxHtmlBytes = 2 * 1024 * 1024;

std::string EncodeNSDataBase64(NSData* data) {
  if (!data || data.length == 0 || data.length > kMaxBinaryBytes) {
    return std::string();
  }
  return base::Base64Encode(base::apple::NSDataToSpan(data));
}

}  // namespace

base::DictValue ReadSmartPasteClipboardSnapshot() {
  base::DictValue snapshot;
  @autoreleasepool {
    NSPasteboard* pb = NSPasteboard.generalPasteboard;
    if (!pb) {
      return snapshot;
    }

    if (NSString* text = [pb stringForType:NSPasteboardTypeString];
        text && text.length > 0) {
      std::string utf8 = base::SysNSStringToUTF8(text);
      if (utf8.size() <= kMaxTextBytes) {
        snapshot.Set("text", std::move(utf8));
      }
    }

    if (NSString* html = [pb stringForType:NSPasteboardTypeHTML];
        html && html.length > 0) {
      std::string utf8 = base::SysNSStringToUTF8(html);
      if (utf8.size() <= kMaxHtmlBytes) {
        snapshot.Set("html", std::move(utf8));
      }
    }

    NSData* png_data = [pb dataForType:NSPasteboardTypePNG];
    if (!png_data || png_data.length == 0) {
      if (NSData* tiff = [pb dataForType:NSPasteboardTypeTIFF];
          tiff && tiff.length > 0 && tiff.length <= kMaxBinaryBytes * 2) {
        NSBitmapImageRep* rep = [NSBitmapImageRep imageRepWithData:tiff];
        if (rep) {
          png_data = [rep representationUsingType:NSBitmapImageFileTypePNG
                                       properties:@{}];
        }
      }
    }
    if (std::string encoded_png = EncodeNSDataBase64(png_data);
        !encoded_png.empty()) {
      snapshot.Set("imageDataUrl", "data:image/png;base64," + encoded_png);
    }

    base::ListValue pdf_paths;
    NSString* first_pdf_path = nil;
    NSArray<NSURL*>* urls = [pb readObjectsForClasses:@[ [NSURL class] ]
                                              options:@{
                                                NSPasteboardURLReadingFileURLsOnlyKey : @YES,
                                              }];
    for (NSURL* url in urls) {
      if (!url.isFileURL) {
        continue;
      }
      NSString* path = url.path;
      if (!path || path.length == 0) {
        continue;
      }
      if ([[path.pathExtension lowercaseString] isEqualToString:@"pdf"]) {
        if (!first_pdf_path) {
          first_pdf_path = path;
        }
        pdf_paths.Append(base::SysNSStringToUTF8(path));
      }
    }
    if (!pdf_paths.empty()) {
      snapshot.Set("pdfFilePaths", std::move(pdf_paths));
    }

    NSData* pdf_data = [pb dataForType:NSPasteboardTypePDF];
    std::string encoded_pdf = EncodeNSDataBase64(pdf_data);
    if (encoded_pdf.empty() && first_pdf_path) {
      NSString* resolved = [first_pdf_path stringByResolvingSymlinksInPath];
      std::string resolved_utf8 =
          resolved ? base::SysNSStringToUTF8(resolved) : std::string();
      if (!resolved_utf8.empty()) {
        base::ScopedFD fd(HANDLE_EINTR(open(
            resolved_utf8.c_str(), O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC)));
        struct stat st {};
        if (fd.is_valid() && fstat(fd.get(), &st) == 0 && S_ISREG(st.st_mode) &&
            st.st_size > 0 &&
            static_cast<uint64_t>(st.st_size) <= kMaxBinaryBytes) {
          std::vector<uint8_t> raw_pdf;
          raw_pdf.reserve(static_cast<size_t>(st.st_size));
          std::array<uint8_t, 65536> chunk{};
          bool read_ok = true;
          while (raw_pdf.size() <= kMaxBinaryBytes) {
            const size_t remaining = kMaxBinaryBytes - raw_pdf.size();
            const size_t want = std::min(chunk.size(), remaining + 1);
            const ssize_t n = HANDLE_EINTR(read(fd.get(), chunk.data(), want));
            if (n < 0) {
              read_ok = false;
              break;
            }
            if (n == 0) {
              break;
            }
            const auto slice = base::span(chunk).first(static_cast<size_t>(n));
            if (raw_pdf.size() + slice.size() > kMaxBinaryBytes) {
              read_ok = false;
              break;
            }
            raw_pdf.insert(raw_pdf.end(), slice.begin(), slice.end());
          }
          if (read_ok && !raw_pdf.empty()) {
            encoded_pdf = base::Base64Encode(raw_pdf);
          }
        }
      }
    }
    if (!encoded_pdf.empty()) {
      snapshot.Set("pdfBase64", std::move(encoded_pdf));
    }
  }
  return snapshot;
}

bool IsSmartPasteKeyDownEvent() {
  NSEvent* current = NSApp.currentEvent;
  return current && current.type == NSEventTypeKeyDown;
}

}  // namespace aux
