// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_AUX_FEATURE_COMMANDS_H_
#define CHROME_BROWSER_UI_AUX_FEATURE_COMMANDS_H_
#include <string>
#include <vector>
class BrowserWindowInterface;
namespace aux {
// Aux's own window commands, each with its place in the menus and shortcuts.
inline constexpr int kAuxToggleMinimalUi = 34120;
inline constexpr int kAuxToggleSidebarNavigation = 34121;
inline constexpr int kAuxNewSpace = 34122;
inline constexpr int kAuxNextSpace = 34123;
inline constexpr int kAuxPreviousSpace = 34124;
inline constexpr int kAuxNewFolder = 34125;
// The tab in front: pin or unpin it, keep it in its Space, close it in every
// window, unload it.
inline constexpr int kAuxPinCurrentTab = 34126;
inline constexpr int kAuxKeepTabInSpace = 34127;
inline constexpr int kAuxCloseTabEverywhere = 34128;
inline constexpr int kAuxUnloadTab = 34129;
// Split view: the next or previous pane, a split side by side or stacked, unsplit.
inline constexpr int kAuxNextPane = 34130;
inline constexpr int kAuxPreviousPane = 34131;
inline constexpr int kAuxSplitPaneSideBySide = 34132;
inline constexpr int kAuxSplitPaneStacked = 34133;
inline constexpr int kAuxRemoveSplit = 34134;
inline constexpr int kAuxQuickWindow = 34135;
inline constexpr int kAuxTakeScreenshot = 34136;
inline constexpr int kAuxPictureInPicture = 34137;
inline constexpr int kAuxToggleDeveloperMode = 34138;
inline constexpr int kAuxEditSpaceTheme = 34139;
// The first of them: IsAuxFeatureCommand's range starts here.
inline constexpr int kAuxFeatureCommandFirst = kAuxToggleMinimalUi;
// Switch to Space 1..9: kAuxSwitchToSpaceFirst + 0..8, Ctrl+1..9 by default.
inline constexpr int kAuxSwitchToSpaceFirst = 34140;
inline constexpr int kAuxSwitchToSpaceLast = 34148;
// Help › Keyboard Shortcuts.
inline constexpr int kAuxShowKeyboardShortcuts = 34149;
// Settings' New Live Folder dialog, for the current Space and the page in front.
inline constexpr int kAuxNewLiveFolder = 34151;
// Darken the active tab's site, or stop darkening it: the opposite of what it shows now.
inline constexpr int kAuxToggleSiteDarkPage = 34160;
inline constexpr int kAuxSendBetaFeedback = 34161;
// Pause or resume ad blocking on the active tab's site, then reload it. It
// was 34150, which is IDC_AUX_SHOW_CHATS, so Control-Command-A paused blocking
// on the site instead of showing every chat.
inline constexpr int kAuxToggleSiteAdblock = 34162;
// Capture to pop out (aux_element_popout.h), or put it away.
inline constexpr int kAuxPopOutElement = 34170;
// Open the active tab's URL in a fresh Ghost pane beside it in one Split View.
inline constexpr int kAuxSplitWithGhost = 34171;
// Silent Audio Brain: toggle live capture, ask Aux about live audio, mark moment.
inline constexpr int kAuxToggleAudioBrain = 34180;
inline constexpr int kAuxAskAudioBrain = 34181;
inline constexpr int kAuxMarkAudioBrainMoment = 34182;
inline constexpr int kAuxNetworkPanel = 34183;
inline constexpr int kAuxPickForChat = 34184;
inline constexpr int kAuxDevPreview = 34185;
inline constexpr int kAuxDevServer = 34186;
inline constexpr int kAuxDevTerminal = 34187;
inline constexpr int kAuxDevProject = 34188;
inline constexpr int kAuxDevFramed = 34189;
inline constexpr int kAuxDevRecord = 34190;
inline constexpr int kAuxDevVisible = 34191;
inline constexpr int kAuxDevFull = 34192;
inline constexpr int kAuxDevOrigin = 34193;
inline constexpr int kAuxDevPath = 34194;

inline constexpr bool IsAuxDeveloperAction(int command) {
  return command >= kAuxNetworkPanel && command <= kAuxDevPath;
}
// The window's Spaces in order, for the Spaces menu.
struct AuxSpaceMenuEntry {
  std::u16string name;
  // The macOS symbol of a Space whose icon is a glyph; an emoji is in `name`.
  std::string symbol;
  bool active = false;
};
// Tag identical names with their ordinal among matching entries.
std::vector<std::u16string> DisambiguateSpaceMenuNames(
    const std::vector<std::string>& names);
std::vector<AuxSpaceMenuEntry> GetAuxSpaceMenuEntries(BrowserWindowInterface* browser);
// Tab › Move to Space: where the selected tab can go, as the sidebar's Move to
// Space lists it (every other Space, in any data group, in the sidebar's order).
struct AuxMoveToSpaceEntry {
  std::u16string name;
  // As in AuxSpaceMenuEntry.
  std::string symbol;
  std::string group;
  std::string id;
};
std::vector<AuxMoveToSpaceEntry> GetAuxMoveToSpaceEntries(BrowserWindowInterface* browser);
// Moves the selected tab to Space `id` of data group `group`, when it's still
// one of those.
bool MoveAuxSelectedTabToSpace(BrowserWindowInterface* browser,
                               const std::string& group,
                               const std::string& id);
bool IsAuxFeatureCommand(int command);
// Says a link on the page in front opened in a tab behind it (Command-click,
// middle-click), so the page staying put doesn't read as nothing happening.
void NoteOpenedInBackground(BrowserWindowInterface& browser);
// Whether ad blocking is paused on the active tab's site.
bool IsAuxSiteAdblockPaused(BrowserWindowInterface* browser);
bool IsAuxFeatureCommandEnabled(BrowserWindowInterface* browser, int command);
bool ExecuteAuxFeatureCommand(BrowserWindowInterface* browser, int command);
// Chromium's tab groups are Aux's folders: a new group is a new folder holding
// the tab in front, made where the sidebar can name it in place.
bool CreateAuxFolderWithSelectedTab(BrowserWindowInterface* browser);
}  // namespace aux
#endif
