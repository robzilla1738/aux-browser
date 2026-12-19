// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_TABS_AUX_ORGANIZATION_PIN_ADAPTER_H_
#define CHROME_BROWSER_UI_TABS_AUX_ORGANIZATION_PIN_ADAPTER_H_
#include <optional>
#include <string>
#include <string_view>
#include <vector>
#include "base/functional/callback.h"
#include "chrome/browser/ui/tabs/aux_pinned_tab_entries.h"
class Profile;
namespace aux {
using PinCommitReply = base::OnceCallback<void(bool, std::string)>;
// nullopt means loading/unavailable, not an empty successful organization.
// `space` is the Space whose pins to read; empty reads every Space's. Reads
// the authoritative model when ready, or the persisted first-frame preview
// snapshot while loading asynchronously.
std::optional<std::vector<PinnedTabEntry>> ReadOrganizationPinnedEntries(
    Profile&, std::string_view space, bool include_descendants = false);
// Resolves the Space ID whose pins should be shown: `window_space` once the
// authoritative model is loaded, or the persisted first-frame preview's active
// Space (falling back to its first Space) while loading asynchronously.
std::string ResolveOrganizationPinSpace(Profile&, std::string_view window_space);
// Pins into `space`, the initiating window's.
void CommitOrganizationPin(Profile&, const std::string& space, const GURL&, const std::u16string&,
                           size_t index, std::string existing_id, PinCommitReply,
                           bool automatic_title = false);
void ReorderOrganizationPin(Profile&, std::string id, size_t index,
                            base::OnceCallback<void(bool)>);
void UnpinOrganizationEntry(Profile&, std::string id, std::string destination_space,
                            base::OnceCallback<void(bool)>);
}  // namespace aux
#endif
