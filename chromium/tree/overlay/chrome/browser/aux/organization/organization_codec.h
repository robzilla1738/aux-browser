// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ORGANIZATION_ORGANIZATION_CODEC_H_
#define CHROME_BROWSER_AUX_ORGANIZATION_ORGANIZATION_CODEC_H_

#include <optional>
#include <set>
#include <string>
#include <string_view>
#include "base/functional/callback.h"
#include "base/values.h"
#include "chrome/browser/aux/organization/organization_model.h"
namespace aux::organization {
std::optional<uint64_t> ParseCanonicalUint64(std::string_view value);
struct DecodeResult {
  std::optional<Snapshot> snapshot;
  std::string error;
  // The value is sound but not this build's or this profile's to use: a later
  // schema, a field this build cannot carry, another profile's id. It is not
  // damaged, and the file it came from must stay as it is.
  bool not_damaged = false;
};
base::DictValue EncodeSnapshot(const Snapshot& snapshot);
base::ListValue ExportSyncedEntries(const Snapshot& snapshot,
                                  std::string_view space_id,
                                  const std::set<std::string>& live_tab_ids);
struct SyncCommandResult {
  std::vector<Command> commands;
  std::string error;
};
// Translates against the current projected snapshot. Live ids are browser-owned;
// an archive request is downgraded to unkeep if any descendant still has a view.
SyncCommandResult TranslateOrganizationSyncOp(
    const Snapshot& snapshot, const base::DictValue& op,
    const std::set<std::string>& live_tab_ids,
    bool allow_dormant_group = false);
DecodeResult DecodeSnapshot(const base::DictValue& value,
                            std::string_view expected_profile_id);
// Pure migration proposal: does not write preferences or delete legacy input.
// Factory must persist this snapshot through actual admitted storage before
// publishing it. Retry after a committed migration decodes aux.organization;
// never import pinned_tabs over a nonempty/unknown/newer organization value.
DecodeResult ImportLegacyPins(std::string profile_id,
                              const base::ListValue& legacy,
                              base::RepeatingCallback<std::string()> allocate_id);
bool CommandUrlsValid(const Command& command);
}  // namespace aux::organization
#endif
