// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#ifndef CHROME_SERVICES_AUX_DOCUMENT_MEDIA_JOBS_H_
#define CHROME_SERVICES_AUX_DOCUMENT_MEDIA_JOBS_H_
#include <string>
#include <vector>

#include "base/containers/span.h"
#include "base/values.h"
namespace aux::document {
struct JobOutput {
  std::vector<uint8_t> bytes;
  std::string media_type;
  std::string label;
};
struct JobResult {
  base::DictValue report;
  std::vector<JobOutput> outputs;
  std::string failure;
};
JobResult InspectAudio(base::span<const uint8_t> bytes,
                       const std::string& media_type);
JobResult ExecutePdf(const std::vector<base::span<const uint8_t>>& sources,
                     const base::DictValue& options);
}  // namespace aux::document
#endif
