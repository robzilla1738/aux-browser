// The sidebar footer’s Downloads button, its mark for a finished download, and the + button: Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt) on its 24-unit grid at
// Aux’s 1.75 stroke, one stroked path per icon. Written by scripts/make-native-lucide-icons.mjs.
// clang-format off
// Lucide download.
constexpr gfx::PathElement kFooterDownloadIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 12.0f, 15.0f,
    gfx::V_LINE_TO, 3.0f,
    gfx::MOVE_TO, 21.0f, 15.0f,
    gfx::V_LINE_TO, 19.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 19.0f, 21.0f,
    gfx::H_LINE_TO, 5.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 3.0f, 19.0f,
    gfx::V_LINE_TO, 15.0f,
    gfx::MOVE_TO, 7.0f, 10.0f,
    gfx::LINE_TO, 12.0f, 15.0f,
    gfx::LINE_TO, 17.0f, 10.0f,
};
const gfx::VectorIconRep kFooterDownloadIconReps[] = {{kFooterDownloadIconPath}};
const gfx::VectorIcon kFooterDownloadIcon(kFooterDownloadIconReps, 1, "kAuxFooterDownloadIcon");
// Lucide check.
constexpr gfx::PathElement kFooterDoneIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 20.0f, 6.0f,
    gfx::LINE_TO, 9.0f, 17.0f,
    gfx::LINE_TO, 4.0f, 12.0f,
};
const gfx::VectorIconRep kFooterDoneIconReps[] = {{kFooterDoneIconPath}};
const gfx::VectorIcon kFooterDoneIcon(kFooterDoneIconReps, 1, "kAuxFooterDoneIcon");
// Lucide plus.
constexpr gfx::PathElement kFooterPlusIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 5.0f, 12.0f,
    gfx::H_LINE_TO, 19.0f,
    gfx::MOVE_TO, 12.0f, 5.0f,
    gfx::V_LINE_TO, 19.0f,
};
const gfx::VectorIconRep kFooterPlusIconReps[] = {{kFooterPlusIconPath}};
const gfx::VectorIcon kFooterPlusIcon(kFooterPlusIconReps, 1, "kAuxFooterPlusIcon");
// clang-format on
