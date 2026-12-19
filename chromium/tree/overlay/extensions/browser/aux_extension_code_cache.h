// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef EXTENSIONS_BROWSER_AUX_EXTENSION_CODE_CACHE_H_
#define EXTENSIONS_BROWSER_AUX_EXTENSION_CODE_CACHE_H_

#include <optional>
#include <string_view>

#include "base/files/file_path.h"
#include "mojo/public/cpp/base/big_buffer.h"

namespace extensions {

// Loads a bundled Tier 2 V8 bytecode sidecar for Aux's built-in Agent
// extension (`<extension_root>/aux-code-cache/<relative_path>.v8cache`) if one
// exists, is a regular non-symlink file within bounds, and carries a valid
// Blink `ScriptCachedMetadataHandlerWithHashing` header. Returns `std::nullopt`
// for any other extension, non-JS path, missing sidecar, or invalid header so
// the renderer falls back cleanly to normal compilation + PersistentCache.
std::optional<mojo_base::BigBuffer> TryLoadAuxExtensionCodeCache(
    std::string_view extension_id,
    const base::FilePath& extension_root,
    const base::FilePath& relative_path);

}  // namespace extensions

#endif  // EXTENSIONS_BROWSER_AUX_EXTENSION_CODE_CACHE_H_
