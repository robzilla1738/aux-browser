// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SPLIT_COMMANDS_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SPLIT_COMMANDS_H_
#include "components/split_tabs/split_pane_tree.h"
#include "components/split_tabs/split_tab_id.h"
#include "third_party/skia/include/core/SkColor.h"
class BrowserWindowInterface;
namespace gfx { class Point; class Rect; }
namespace tabs { class TabInterface; }
namespace aux {
struct SplitDrop {
  bool stacked;
  bool before;
  bool swap;
};
SplitDrop SplitDropAt(const gfx::Rect& bounds, const gfx::Point& point, bool moving_pane);
bool PlaceSplitPane(BrowserWindowInterface& browser, tabs::TabInterface* source,
                    tabs::TabInterface* target, SplitDrop drop);
// An ordinary new tab is unpinned and has no physical Chrome group.
bool CanAppendNativePane(BrowserWindowInterface& browser,
                         tabs::TabInterface* target);
// Preserve custom widths and stacks. Keep evenly sized columns even when
// the number of panes changes.
void BalanceDeskColumns(const split_tabs::SplitPaneTree& before,
                        split_tabs::SplitPaneTree& after);
bool AppendDeskPane(BrowserWindowInterface& browser,
                    tabs::TabInterface* anchor, tabs::TabInterface* source);
bool CanJoinNativeSplit(BrowserWindowInterface& browser,
                        tabs::TabInterface* target, tabs::TabInterface* source);
bool JoinNativeSplit(BrowserWindowInterface& browser,
                     tabs::TabInterface* target, tabs::TabInterface* source,
                     split_tabs::SplitPaneTree::Axis axis, bool before);
bool RestoreNativeSplitPane(BrowserWindowInterface& browser, tabs::TabInterface* tab,
                            split_tabs::SplitTabId id,
                            const split_tabs::SplitPaneTree& previous, uint32_t slot);
// Whether the tab in front can be split (Split Side by Side, Split Stacked).
bool CanSplitActiveTab(BrowserWindowInterface& browser);
// Splits the tab in front with the next tab the Space lists after it, loaded or
// not, as in the sidebar's order: a pin with the next pin, a tab with the next
// tab. A tab with no other to pair with gets a New Tab beside it, its field
// ready for what goes there. The tab in front stays in front.
bool SplitActiveTab(BrowserWindowInterface& browser,
                    split_tabs::SplitPaneTree::Axis axis);
bool CycleNativeSplitPane(BrowserWindowInterface& browser, int direction);
// Two panes of a split change places, whatever the split's shape.
bool SwapNativeSplitPanes(BrowserWindowInterface& browser, tabs::TabInterface* first,
                          tabs::TabInterface* second);
bool SetNativeSplitOrientation(BrowserWindowInterface& browser,
                               split_tabs::SplitPaneTree::Axis axis);
// The light a split's drop zones take as a dragged tab engages them: the
// window's theme's (an Aura theme's glow, or its one color), else the system's
// blue where the theme is a neutral.
SkColor SplitDropAccent(BrowserWindowInterface& browser, bool dark);
}  // namespace aux
#endif
