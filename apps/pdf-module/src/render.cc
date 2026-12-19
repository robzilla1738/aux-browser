// Copyright Aux Authors. Licensed under the Apache License, Version 2.0.
#include "document.h"

#include <zlib.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <span>

namespace aux::pdf {
namespace {

using Bytes = std::vector<unsigned char>;

void Append32(Bytes& target, uint32_t number) {
  for (int shift : {24, 16, 8, 0})
    target.push_back(static_cast<unsigned char>(number >> shift));
}

void Chunk(Bytes& target, const char (&type)[5], std::span<const unsigned char> data) {
  Append32(target, static_cast<uint32_t>(data.size()));
  size_t begin = target.size();
  target.insert(target.end(), type, type + 4);
  target.insert(target.end(), data.begin(), data.end());
  Append32(target, crc32(0, target.data() + begin, static_cast<uInt>(data.size() + 4)));
}

Bytes Png(FPDF_BITMAP bitmap, int width, int height) {
  // Ask PDFium for RGBX so Quartz can render native Mac text. Each PNG
  // scanline begins with the no-filter byte. Its alpha channel is opaque.
  const size_t row = 4 * static_cast<size_t>(width);
  Bytes pixels((row + 1) * height);
  const auto* start = static_cast<const unsigned char*>(FPDFBitmap_GetBuffer(bitmap));
  const auto stride = FPDFBitmap_GetStride(bitmap);
  for (int y = 0; y < height; ++y) {
    auto* dest = pixels.data() + y * (row + 1) + 1;
    std::memcpy(dest, start + y * stride, row);
    for (size_t i = 3; i < row; i += 4)
      dest[i] = 255;
  }

  uLongf size = compressBound(pixels.size());
  Bytes encoded(size);
  if (compress2(encoded.data(), &size, pixels.data(), pixels.size(), Z_BEST_SPEED) != Z_OK)
    throw std::runtime_error("Failed to encode rendered PDF page");
  encoded.resize(size);

  Bytes header;
  Append32(header, width);
  Append32(header, height);
  header.insert(header.end(), {8, 6, 0, 0, 0});
  Bytes image{137, 80, 78, 71, 13, 10, 26, 10};
  Chunk(image, "IHDR", header);
  Chunk(image, "IDAT", encoded);
  Chunk(image, "IEND", {});
  return image;
}

}  // namespace

void Render(FPDF_PAGE page, FPDF_FORMHANDLE form, const std::string& path,
            double limit, Value result) {
  const double w = FPDF_GetPageWidthF(page);
  const double h = FPDF_GetPageHeightF(page);
  if (!(w > 0 && h > 0 && std::isfinite(w) && std::isfinite(h)))
    throw std::runtime_error("PDF page has invalid dimensions");
  const double scale = limit / std::max(w, h);
  const int width = std::max(1, static_cast<int>(std::round(w * scale)));
  const int height = std::max(1, static_cast<int>(std::round(h * scale)));
  Resource<FPDF_BITMAP, FPDFBitmap_Destroy> bitmap(
      FPDFBitmap_Create(width, height, 0), FPDFBitmap_Destroy);
  if (!bitmap || !FPDFBitmap_FillRect(bitmap.get(), 0, 0, width, height, 0xffffffff))
    throw std::runtime_error("Failed to create PDF page bitmap");
  constexpr int kFlags = FPDF_ANNOT | FPDF_LCD_TEXT | FPDF_REVERSE_BYTE_ORDER;
  FPDF_RenderPageBitmap(bitmap.get(), page, 0, 0, width, height, 0, kFlags);
  FPDF_FFLDraw(form, bitmap.get(), page, 0, 0, width, height, 0, kFlags);

  auto image = Png(bitmap.get(), width, height);
  Output output(path, "Failed to write rendered PDF page");
  output.append(image.data(), image.size());
  output.publish();
  result.set("width", width).set("height", height);
}

}  // namespace aux::pdf
