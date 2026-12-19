// The footer + menu's icons: Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt)
// on its 24-unit grid at Aux's 1.75 stroke, one stroked path per icon.
// clang-format off
// Lucide layout-grid.
constexpr gfx::PathElement kNewMenuWidgetIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::ROUND_RECT, 3.0f, 3.0f, 7.0f, 7.0f, 1.5f,
    gfx::ROUND_RECT, 14.0f, 3.0f, 7.0f, 7.0f, 1.5f,
    gfx::ROUND_RECT, 3.0f, 14.0f, 7.0f, 7.0f, 1.5f,
    gfx::ROUND_RECT, 14.0f, 14.0f, 7.0f, 7.0f, 1.5f,
};
const gfx::VectorIconRep kNewMenuWidgetIconReps[] = {{kNewMenuWidgetIconPath}};
const gfx::VectorIcon kNewMenuWidgetIcon(kNewMenuWidgetIconReps, 1, "kAuxNewMenuWidgetIcon");
// Lucide layers.
constexpr gfx::PathElement kNewMenuSpaceIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 12.83f, 2.18f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 11.17f, 2.18f,
    gfx::LINE_TO, 2.6f, 6.08f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 2.6f, 7.91f,
    gfx::LINE_TO, 11.18f, 11.82f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 12.84f, 11.82f,
    gfx::LINE_TO, 21.42f, 7.92f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 21.42f, 6.09f,
    gfx::CLOSE,
    gfx::MOVE_TO, 2.0f, 12.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 2.58f, 12.91f,
    gfx::LINE_TO, 11.18f, 16.82f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 12.83f, 16.82f,
    gfx::LINE_TO, 21.41f, 12.92f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 22.0f, 12.0f,
    gfx::MOVE_TO, 2.0f, 17.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 2.58f, 17.91f,
    gfx::LINE_TO, 11.18f, 21.82f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 12.83f, 21.82f,
    gfx::LINE_TO, 21.41f, 17.92f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 22.0f, 17.0f,
};
const gfx::VectorIconRep kNewMenuSpaceIconReps[] = {{kNewMenuSpaceIconPath}};
const gfx::VectorIcon kNewMenuSpaceIcon(kNewMenuSpaceIconReps, 1, "kAuxNewMenuSpaceIcon");
// Lucide folder-plus.
constexpr gfx::PathElement kNewMenuFolderIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 12.0f, 10.0f,
    gfx::LINE_TO, 12.0f, 16.0f,
    gfx::MOVE_TO, 9.0f, 13.0f,
    gfx::LINE_TO, 15.0f, 13.0f,
    gfx::MOVE_TO, 20.0f, 20.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 22.0f, 18.0f,
    gfx::LINE_TO, 22.0f, 8.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 20.0f, 6.0f,
    gfx::LINE_TO, 12.1f, 6.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 10.41f, 5.1f,
    gfx::LINE_TO, 9.6f, 3.9f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 7.93f, 3.0f,
    gfx::LINE_TO, 4.0f, 3.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 2.0f, 5.0f,
    gfx::LINE_TO, 2.0f, 18.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 4.0f, 20.0f,
    gfx::CLOSE,
};
const gfx::VectorIconRep kNewMenuFolderIconReps[] = {{kNewMenuFolderIconPath}};
const gfx::VectorIcon kNewMenuFolderIcon(kNewMenuFolderIconReps, 1, "kAuxNewMenuFolderIcon");
// Lucide message-square-plus.
constexpr gfx::PathElement kNewMenuChatIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 22.0f, 17.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 20.0f, 19.0f,
    gfx::LINE_TO, 6.828f, 19.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 5.414f, 19.586f,
    gfx::LINE_TO, 3.212f, 21.788f,
    gfx::ARC_TO, 0.71f, 0.71f, 0.0f, 0.0f, 1.0f, 2.0f, 21.286f,
    gfx::LINE_TO, 2.0f, 5.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 4.0f, 3.0f,
    gfx::LINE_TO, 20.0f, 3.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 22.0f, 5.0f,
    gfx::CLOSE,
    gfx::MOVE_TO, 12.0f, 8.0f,
    gfx::LINE_TO, 12.0f, 14.0f,
    gfx::MOVE_TO, 9.0f, 11.0f,
    gfx::LINE_TO, 15.0f, 11.0f,
};
const gfx::VectorIconRep kNewMenuChatIconReps[] = {{kNewMenuChatIconPath}};
const gfx::VectorIcon kNewMenuChatIcon(kNewMenuChatIconReps, 1, "kAuxNewMenuChatIcon");
// Lucide app-window.
constexpr gfx::PathElement kNewMenuLittleAuxIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::ROUND_RECT, 2.0f, 4.0f, 20.0f, 16.0f, 2.0f,
    gfx::MOVE_TO, 10.0f, 4.0f,
    gfx::LINE_TO, 10.0f, 8.0f,
    gfx::MOVE_TO, 2.0f, 8.0f,
    gfx::LINE_TO, 22.0f, 8.0f,
    gfx::MOVE_TO, 6.0f, 4.0f,
    gfx::LINE_TO, 6.0f, 8.0f,
};
const gfx::VectorIconRep kNewMenuLittleAuxIconReps[] = {{kNewMenuLittleAuxIconPath}};
const gfx::VectorIcon kNewMenuLittleAuxIcon(kNewMenuLittleAuxIconReps, 1, "kAuxNewMenuLittleAuxIcon");
// Lucide columns-2.
constexpr gfx::PathElement kNewMenuSplitIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::ROUND_RECT, 3.0f, 3.0f, 18.0f, 18.0f, 2.0f,
    gfx::MOVE_TO, 12.0f, 3.0f,
    gfx::LINE_TO, 12.0f, 21.0f,
};
const gfx::VectorIconRep kNewMenuSplitIconReps[] = {{kNewMenuSplitIconPath}};
const gfx::VectorIcon kNewMenuSplitIcon(kNewMenuSplitIconReps, 1, "kAuxNewMenuSplitIcon");
// Lucide terminal.
constexpr gfx::PathElement kNewMenuTerminalIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 12.0f, 19.0f,
    gfx::H_LINE_TO, 20.0f,
    gfx::MOVE_TO, 4.0f, 17.0f,
    gfx::LINE_TO, 10.0f, 11.0f,
    gfx::LINE_TO, 4.0f, 5.0f,
};
const gfx::VectorIconRep kNewMenuTerminalIconReps[] = {{kNewMenuTerminalIconPath}};
const gfx::VectorIcon kNewMenuTerminalIcon(kNewMenuTerminalIconReps, 1, "kAuxNewMenuTerminalIcon");
// Lucide panels-top-bottom.
constexpr gfx::PathElement kNewMenuStackedIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::ROUND_RECT, 3.0f, 3.0f, 18.0f, 18.0f, 2.0f,
    gfx::MOVE_TO, 3.0f, 12.0f,
    gfx::LINE_TO, 21.0f, 12.0f,
};
const gfx::VectorIconRep kNewMenuStackedIconReps[] = {{kNewMenuStackedIconPath}};
const gfx::VectorIcon kNewMenuStackedIcon(kNewMenuStackedIconReps, 1, "kAuxNewMenuStackedIcon");
// Lucide square-plus.
constexpr gfx::PathElement kNewMenuTabIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::ROUND_RECT, 3.0f, 3.0f, 18.0f, 18.0f, 2.0f,
    gfx::MOVE_TO, 8.0f, 12.0f,
    gfx::LINE_TO, 16.0f, 12.0f,
    gfx::MOVE_TO, 12.0f, 8.0f,
    gfx::LINE_TO, 12.0f, 16.0f,
};
const gfx::VectorIconRep kNewMenuTabIconReps[] = {{kNewMenuTabIconPath}};
const gfx::VectorIcon kNewMenuTabIcon(kNewMenuTabIconReps, 1, "kAuxNewMenuTabIcon");
// clang-format on
