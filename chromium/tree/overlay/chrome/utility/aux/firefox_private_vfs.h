// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#ifndef CHROME_UTILITY_AUX_FIREFOX_PRIVATE_VFS_H_
#define CHROME_UTILITY_AUX_FIREFOX_PRIVATE_VFS_H_
#include "base/files/file.h"
#include "base/files/file_path.h"
namespace aux {
// Registers the maintained SQLite sandbox VFS against exact transferred copy
// handles. It never opens a path. The scope closes all duplicate handles after
// the synchronous utility decoder and its real database close have completed.
class FirefoxPrivateVfsScope {
 public:
  FirefoxPrivateVfsScope(base::File database, base::File wal, base::File journal);
  ~FirefoxPrivateVfsScope();
  bool valid() const { return valid_; }
  const base::FilePath& path() const { return path_; }
  static const char* name();
 private:
  base::FilePath path_;
  bool valid_ = false;
};
}  // namespace aux
#endif
