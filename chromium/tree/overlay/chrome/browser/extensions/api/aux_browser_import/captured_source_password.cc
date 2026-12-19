// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_import/captured_source_password.h"

#include <utility>

#include "third_party/boringssl/src/include/openssl/mem.h"

namespace aux_import {
CapturedSourcePassword::CapturedSourcePassword(std::vector<uint8_t> bytes)
    : bytes_(std::move(bytes)) {}
// A vector's move takes its buffer: nothing is left in `other`.
CapturedSourcePassword::CapturedSourcePassword(
    CapturedSourcePassword&& other) noexcept = default;
CapturedSourcePassword& CapturedSourcePassword::operator=(
    CapturedSourcePassword&& other) noexcept {
  if (this != &other) {
    OPENSSL_cleanse(bytes_.data(), bytes_.size());
    bytes_ = std::move(other.bytes_);
  }
  return *this;
}
CapturedSourcePassword::~CapturedSourcePassword() {
  OPENSSL_cleanse(bytes_.data(), bytes_.size());
}
std::string_view CapturedSourcePassword::view() const {
  return bytes_.empty()
             ? std::string_view("")
             : std::string_view(reinterpret_cast<const char*>(bytes_.data()), bytes_.size());
}
}  // namespace aux_import
