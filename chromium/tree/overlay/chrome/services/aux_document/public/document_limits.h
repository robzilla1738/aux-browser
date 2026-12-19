// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#ifndef CHROME_SERVICES_AUX_DOCUMENT_PUBLIC_DOCUMENT_LIMITS_H_
#define CHROME_SERVICES_AUX_DOCUMENT_PUBLIC_DOCUMENT_LIMITS_H_
#include <cstddef>
namespace aux::document {
inline constexpr size_t kMaxSourceBytes = 64 * 1024 * 1024;
inline constexpr size_t kMaxTextBytes = 16 * 1024 * 1024;
inline constexpr size_t kMaxFramedBytes = 32 * 1024 * 1024;
inline constexpr size_t kMaxSegmentBytes = 32 * 1024;
inline constexpr size_t kMaxChunkBytes = 128 * 1024;
}  // namespace aux::document
#endif
