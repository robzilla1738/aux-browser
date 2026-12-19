// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_IMPORT_SPACE_SOURCES_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_IMPORT_SPACE_SOURCES_H_
#include <optional>
#include <string>
#include <string_view>

#include "base/values.h"
namespace aux_import {
// Pure readers that turn another browser's Spaces into the one shape
// ImportSpaces writes, the same one the Arc reader gives:
//   {spaces: [{title, icon?, colors?, entries, tabs?}], pins}
// `entries` are the Space's pinned items, kept in it; `tabs` its open tabs;
// `pins` show above every Space's list. An item is {title, url, renamed?} or a
// folder {title, icon?, children}. Colors are "#RRGGBB", first the main one.
// No file access here: the migrator reads, these only parse.

// The raw LZ4 block of a Firefox "mozLz40" file (.jsonlz4, .mozlz4, .baklz4),
// or nothing when it is not one or would be larger than `max_size`.
std::optional<std::string> DecodeMozLz4(std::string_view file, size_t max_size);

// Zen keeps its sidebar (workspaces, essentials, pinned tabs, folders and the
// tabs open in each workspace) as {spaces, tabs, folders, groups}, in
// zen-sessions.jsonlz4 now and in Firefox's session file before that. Open
// tabs are left out unless `open_tabs`. Empty when there are no workspaces.
base::DictValue ZenSpaces(const base::DictValue& sidebar, bool open_tabs);
// That sidebar from a Firefox session file of an older Zen: its windows' tabs
// (one copy each), folders and groups, and the first window's workspaces.
std::optional<base::DictValue> ZenSidebarFromSession(const base::DictValue& session);
// The oldest Zen kept workspaces and pins in places.sqlite tables. Rows are
// dicts keyed by column name, as zen_workspaces and zen_pins hold them.
base::DictValue ZenSidebarFromPlaces(const base::ListValue& workspaces,
                                     const base::ListValue& pins);

// Aux's Space glyph ("glyph:<key>") for a Zen icon path or an Aside profile
// icon name; an emoji comes back as it is. Empty when Aux has no likeness.
std::string ZenIcon(std::string_view icon);
std::string AsideIcon(std::string_view icon);
// "#RRGGBB" for a CSS color Aux can show as a Space color: #rgb, #rrggbb,
// rgb() or rgba(); and for a Chromium ARGB integer.
std::optional<std::string> CssColor(std::string_view css);
std::string ArgbColor(int argb);
}  // namespace aux_import
#endif  // CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_IMPORT_SPACE_SOURCES_H_
