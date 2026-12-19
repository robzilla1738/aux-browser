// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#ifndef CHROME_SERVICES_AUX_DOCUMENT_DOCUMENT_SEGMENTS_H_
#define CHROME_SERVICES_AUX_DOCUMENT_DOCUMENT_SEGMENTS_H_
#include <string>
#include <vector>

#include "base/containers/span.h"
#include "chrome/services/aux_document/public/document_limits.h"
#include "chrome/services/aux_document/public/document_types.h"
#include "chrome/services/aux_document/public/mojom/document_extractor.mojom.h"
#include "crypto/hash.h"
namespace aux::document {

class DocumentSegments {
 public:
  DocumentSegments();
  ~DocumentSegments();
  mojom::Failure Add(mojom::LocatorPtr locator, std::string text);
  void Warn(mojom::WarningCode code,
            uint32_t count,
            mojom::Story story = mojom::Story::kNone,
            uint32_t page = 0,
            const std::string& part = {});
  mojom::MetadataPtr Finish();
  mojom::ChunkPtr Chunk(uint32_t index) const;
  size_t text_bytes() const { return text_bytes_; }
  uint32_t chunk_count() const { return chunks_.size(); }
  mojom::Format format = mojom::Format::kText;
  uint32_t page_count = 0;

 private:
  std::vector<mojom::ChunkPtr> chunks_;
  std::vector<mojom::WarningPtr> warnings_;
  crypto::hash::Hasher hash_{crypto::hash::kSha256};
  size_t text_bytes_ = 0;
  size_t framed_bytes_ = 0;
  size_t chunk_bytes_ = 0;
  uint32_t segment_count_ = 0;
};
mojom::Failure ExtractPdf(base::span<const uint8_t> bytes,
                          DocumentSegments& output);
mojom::Failure ExtractDocx(base::span<const uint8_t> bytes,
                           DocumentSegments& output);
}  // namespace aux::document
#endif
