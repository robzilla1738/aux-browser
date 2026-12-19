// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_IMPORT_SPACES_IMPORT_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_IMPORT_SPACES_IMPORT_H_
#include <optional>
#include <string>
#include <vector>

#include "base/functional/callback.h"
#include "base/values.h"
class Profile;
namespace aux_import {
struct SpacesImported {
  SpacesImported();
  SpacesImported(SpacesImported&&);
  SpacesImported& operator=(SpacesImported&&);
  ~SpacesImported();
  // Pages added.
  int pages = 0;
  // The Space each source Space landed in, in the source's order; empty for
  // one there was no room for.
  std::vector<std::string> space_ids;
};

// UI sequence. Writes another browser's Spaces, in the shape space_sources.h
// describes, into `profile`'s Spaces. A source Space goes to the Space of the
// same name, else a new one with its icon and colors as its theme; its pinned
// items are kept in it, its open tabs open in it, and the source's global
// pins become the first Space's pins. A page already in the same place, or a
// folder of the same name, is not added again, so importing twice adds only
// what is new.
//
// With `create_spaces` false only open tabs come over, each Space's into the
// Space of its name, else the first Space; nothing else is added.
//
// `done` gets what was written, or nullopt when not all of it could be, so the
// caller can keep another form of it.
void ImportSpaces(Profile* profile,
                  base::DictValue spaces,
                  bool create_spaces,
                  base::OnceCallback<void(std::optional<SpacesImported>)> done);
}  // namespace aux_import
#endif  // CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_IMPORT_SPACES_IMPORT_H_
