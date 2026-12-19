// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_IMPORT_CAPTURED_SOURCE_PASSWORD_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_IMPORT_CAPTURED_SOURCE_PASSWORD_H_
#include <cstdint>
#include <string_view>
#include <vector>
namespace aux_import {
// A password read for an import (a source's Safe Storage secret, or the
// primary password typed into Aux's sheet): moved, never copied, and wiped
// when its last holder lets it go, including a callback that is never run.
class CapturedSourcePassword {
 public:
  explicit CapturedSourcePassword(std::vector<uint8_t> bytes);
  CapturedSourcePassword(CapturedSourcePassword&& other) noexcept;
  CapturedSourcePassword& operator=(CapturedSourcePassword&& other) noexcept;
  ~CapturedSourcePassword();
  CapturedSourcePassword(const CapturedSourcePassword&) = delete;
  CapturedSourcePassword& operator=(const CapturedSourcePassword&) = delete;
  std::string_view view() const;
 private:
  std::vector<uint8_t> bytes_;
};
}  // namespace aux_import
#endif  // CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_IMPORT_CAPTURED_SOURCE_PASSWORD_H_
