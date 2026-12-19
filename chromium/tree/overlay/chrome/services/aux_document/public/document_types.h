// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#ifndef CHROME_SERVICES_AUX_DOCUMENT_PUBLIC_DOCUMENT_TYPES_H_
#define CHROME_SERVICES_AUX_DOCUMENT_PUBLIC_DOCUMENT_TYPES_H_
#include <string>

#include "chrome/services/aux_document/public/mojom/document_extractor.mojom.h"
namespace aux::document {
std::string LocatorKey(const mojom::Locator& locator);
mojom::Story PartStory(const std::string& part);
bool IsStoryPart(const std::string& part);
}  // namespace aux::document
#endif
