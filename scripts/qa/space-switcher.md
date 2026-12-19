# Space selection and tab reveal on macOS

Open a development build as described in [the manual checks](README.md), with **Spaces at the bottom** on and the sidebar expanded.

1. Keep Main. Create a blue Space with a briefcase and a green Space with a test tube, each with separate sign-ins, and give each a different page so the page, frame colour and selected icon are independent signals.
2. Start in green. Click blue, green, then blue again, moving the pointer off the row after each click. On every return the larger, full-colour icon matches both the page and the frame, and the other marks are smaller and faded. Check the first frame of each return as well as the settled state; checking only the first visit misses the bug this guards against.
3. Repeat with horizontal swipes over the lower quarter of the sidebar. Reverse during a transition, then make a short drag that returns to its start. Hover across the icons and leave the row: the current mark stays selected and no box appears. Vertical scrolling still moves the tab list.
4. Repeat with two Spaces that share sign-ins, which also exercises selection within one window. Switch once from the Spaces menu, then return with an icon.
5. In Main, open enough tabs to overflow the sidebar. Choose the last tab with Command-9, then open a new tab with Command-T and Return, several times quickly. The newest row is fully visible, the list stays near the bottom and the command bar takes the next action.
6. Scroll up in that list and Command-click a page link. The new background tab leaves the scroll position alone, and its notice appears at the top centre of the webpage.

## Window stacks

Use a window manager that stacks windows as tabs, such as WinMux, with Accessibility allowed for it.

1. Tile Aux on the left and Terminal on the right. Focus Terminal and stack the two (Control-Command-Shift-H with WinMux's default bindings), then select Aux in the stack. Note the tab order and window bounds.
2. Create a blue Space with separate sign-ins. Return to Main from the Spaces menu, switch to blue, then switch quickly in both directions. The selected stack tab stays in the same slot, Aux stays the front app, the stack holds exactly one Aux tab, and the frame stays in place.
3. Select Terminal, then Aux. Resize the tile while the second Space is active: the visible window follows, and the size survives the return to Main. Open a second Aux window; switching Spaces in either leaves the other in place. Quit and reopen, then repeat with two Spaces that share sign-ins.
4. Open Print in a normal tab and cancel it. The tab is still usable.
