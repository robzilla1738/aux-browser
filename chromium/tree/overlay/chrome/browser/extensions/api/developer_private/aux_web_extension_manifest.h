// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXTENSIONS_API_DEVELOPER_PRIVATE_AUX_WEB_EXTENSION_MANIFEST_H_
#define CHROME_BROWSER_EXTENSIONS_API_DEVELOPER_PRIVATE_AUX_WEB_EXTENSION_MANIFEST_H_

#include <string>

#include "base/types/expected.h"

namespace base {
class FilePath;
}

namespace extensions {

// On a blocking sequence, adapt a private, link-free copy of a Firefox or
// Safari WebExtension. Discard the staging directory on failure. The caller
// still runs Chromium's ordinary extension validation and permission checks.
base::expected<void, std::string> PrepareAuxWebExtension(
    const base::FilePath& root);

}  // namespace extensions

#endif  // CHROME_BROWSER_EXTENSIONS_API_DEVELOPER_PRIVATE_AUX_WEB_EXTENSION_MANIFEST_H_
