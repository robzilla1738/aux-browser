// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#ifndef CHROME_SERVICES_AUX_DOCUMENT_PDF_SAFETY_H_
#define CHROME_SERVICES_AUX_DOCUMENT_PDF_SAFETY_H_

#include "third_party/pdfium/public/fpdfview.h"

namespace aux::document {
bool IsInertPdf(FPDF_DOCUMENT document);
} // namespace aux::document

#endif // CHROME_SERVICES_AUX_DOCUMENT_PDF_SAFETY_H_
