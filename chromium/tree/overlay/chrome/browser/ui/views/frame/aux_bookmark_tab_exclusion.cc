// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_bookmark_tab_exclusion.h"

#include <memory>

#include "base/supports_user_data.h"
#include "chrome/browser/ui/tabs/tab_group_features.h"
#include "chrome/browser/ui/tabs/tab_group_model.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "components/tabs/public/tab_group.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/web_contents.h"

namespace aux {
namespace {

char kSnapshot;

struct GroupSnapshot final : base::SupportsUserData::Data {
  explicit GroupSnapshot(const RetainedTabGroup& value) : group(value) {}
  const RetainedTabGroup group;
};

bool HasSnapshot(const tabs::TabInterface& tab) {
  const auto* page = tab.GetContents();
  return page && page->GetUserData(&kSnapshot);
}

}  // namespace

void SetRetainedTabGroup(content::WebContents& contents,
                         const RetainedTabGroup& group) {
  contents.SetUserData(&kSnapshot, std::make_unique<GroupSnapshot>(group));
}

std::optional<RetainedTabGroup> GetRetainedTabGroup(
    content::WebContents& contents) {
  auto* data = contents.GetUserData(&kSnapshot);
  if (!data) {
    return std::nullopt;
  }
  return static_cast<const GroupSnapshot*>(data)->group;
}

void ClearRetainedTabGroup(content::WebContents& contents) {
  contents.RemoveUserData(&kSnapshot);
}

bool HasCurrentOrRetainedGroup(const tabs::TabInterface& tab) {
  return tab.GetGroup().has_value() || HasSnapshot(tab);
}

bool IsAgentGroupTab(const tabs::TabInterface* tab,
                     const TabStripModel* model) {
  if (!tab || !model) {
    return false;
  }

  const auto id = tab->GetGroup();
  auto* groups = model->group_model();
  if (!id || !groups || !groups->ContainsTabGroup(*id)) {
    return false;
  }
  auto* group = groups->GetTabGroup(*id);
  const auto* features = group ? group->GetTabGroupFeatures() : nullptr;
  return features && features->is_agent_group();
}

bool IsBookmarkTabExcluded(tabs::TabInterface* tab, const TabStripModel* model) {
  return tab && model && (HasSnapshot(*tab) || IsAgentGroupTab(tab, model));
}

}  // namespace aux
