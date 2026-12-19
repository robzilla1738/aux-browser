// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.

#include "components/user_data_importer/utility/safari_archive_validator.h"

#include <string>

#include "base/containers/span_rust.h"
#include "components/user_data_importer/utility/parsing_ffi/lib.rs.h"

namespace user_data_importer {

bool IsSafariExportArchive(const base::FilePath& path) {
  const std::string filename = path.AsUTF8Unsafe();
  auto opened = new_archive(base::SpanToRustSlice(base::as_byte_span(filename)));
  if (opened->err()) {
    return false;
  }

  auto archive = opened->unwrap();
  std::string data;
  return archive->unzip(FileType::Bookmarks, data) ||
         archive->unzip(FileType::SafariHistory, data) ||
         archive->unzip(FileType::Passwords, data);
}

}  // namespace user_data_importer
