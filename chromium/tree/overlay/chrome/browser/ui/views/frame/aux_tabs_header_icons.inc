// The Tabs header’s New Folder and Clear buttons: Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt) on its 24-unit grid at
// Aux’s 1.75 stroke, one stroked path per icon. Written by scripts/make-native-lucide-icons.mjs.
// clang-format off
// Lucide folder-plus.
constexpr gfx::PathElement kTabsNewFolderIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 12.0f, 10.0f,
    gfx::V_LINE_TO, 16.0f,
    gfx::MOVE_TO, 9.0f, 13.0f,
    gfx::H_LINE_TO, 15.0f,
    gfx::MOVE_TO, 20.0f, 20.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 22.0f, 18.0f,
    gfx::V_LINE_TO, 8.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 20.0f, 6.0f,
    gfx::H_LINE_TO, 12.1f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 10.41f, 5.1f,
    gfx::LINE_TO, 9.6f, 3.9f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 7.93f, 3.0f,
    gfx::H_LINE_TO, 4.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 2.0f, 5.0f,
    gfx::V_LINE_TO, 18.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 4.0f, 20.0f,
    gfx::CLOSE,
};
const gfx::VectorIconRep kTabsNewFolderIconReps[] = {{kTabsNewFolderIconPath}};
const gfx::VectorIcon kTabsNewFolderIcon(kTabsNewFolderIconReps, 1, "kAuxTabsNewFolderIcon");
// Lucide arrow-down.
constexpr gfx::PathElement kTabsClearIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 12.0f, 5.0f,
    gfx::V_LINE_TO, 19.0f,
    gfx::MOVE_TO, 19.0f, 12.0f,
    gfx::LINE_TO, 12.0f, 19.0f,
    gfx::LINE_TO, 5.0f, 12.0f,
};
const gfx::VectorIconRep kTabsClearIconReps[] = {{kTabsClearIconPath}};
const gfx::VectorIcon kTabsClearIcon(kTabsClearIconReps, 1, "kAuxTabsClearIcon");
// clang-format on
