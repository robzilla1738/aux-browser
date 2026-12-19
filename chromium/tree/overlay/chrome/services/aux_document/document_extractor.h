// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#ifndef CHROME_SERVICES_AUX_DOCUMENT_DOCUMENT_EXTRACTOR_H_
#define CHROME_SERVICES_AUX_DOCUMENT_DOCUMENT_EXTRACTOR_H_
#include <optional>

#include "base/memory/read_only_shared_memory_region.h"
#include "base/memory/weak_ptr.h"
#include "base/threading/sequence_bound.h"
#include "chrome/services/aux_document/public/mojom/document_extractor.mojom.h"
#include "mojo/public/cpp/bindings/receiver.h"
namespace aux::document {
class DocumentExtractor final : public mojom::DocumentExtractor {
 public:
  explicit DocumentExtractor(
      mojo::PendingReceiver<mojom::DocumentExtractor> receiver);
  ~DocumentExtractor() override;
  void Start(base::ReadOnlySharedMemoryRegion source,
             uint32_t source_bytes,
             StartCallback callback) override;
  void ReadChunk(uint32_t index, ReadChunkCallback callback) override;

  void Execute(std::vector<mojom::JobSourcePtr> sources,
               base::DictValue request,
               ExecuteCallback callback) override;

 private:
  class Parser;
  void Started(StartCallback callback, mojom::StartResultPtr result);
  mojo::Receiver<mojom::DocumentExtractor> receiver_;
  base::SequenceBound<Parser> parser_;
  bool started_ = false;
  uint32_t chunk_count_ = 0;
  base::WeakPtrFactory<DocumentExtractor> weak_factory_{this};
};
}  // namespace aux::document
#endif
