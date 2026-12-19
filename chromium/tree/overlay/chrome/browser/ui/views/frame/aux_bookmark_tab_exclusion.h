// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_BOOKMARK_TAB_EXCLUSION_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_BOOKMARK_TAB_EXCLUSION_H_

#include <optional>
#include "components/tab_groups/tab_group_id.h"
#include "components/tab_groups/tab_group_visual_data.h"

class TabStripModel;
namespace content { class WebContents; }
namespace tabs { class TabInterface; }
namespace aux {

// WebContents user data keeps the group identity and visual data
// while the owner temporarily detaches the group.
struct RetainedTabGroup {
  tab_groups::TabGroupId id;
  tab_groups::TabGroupVisualData visual_data;
};
void SetRetainedTabGroup(content::WebContents&, const RetainedTabGroup&);
std::optional<RetainedTabGroup> GetRetainedTabGroup(content::WebContents&);
void ClearRetainedTabGroup(content::WebContents&);

// Check for a retained group snapshot or an active Agent group.
// Ordinary grouping, pinned state, split state and URL/title are not this rule.
// This check uses only the tab itself, even when it belongs to another model.
bool HasCurrentOrRetainedGroup(const tabs::TabInterface&);
bool IsBookmarkTabExcluded(tabs::TabInterface*, const TabStripModel*);
// The tab sits in the agent's own group right now (the flag alone).
bool IsAgentGroupTab(const tabs::TabInterface*, const TabStripModel*);
}  // namespace aux
#endif
