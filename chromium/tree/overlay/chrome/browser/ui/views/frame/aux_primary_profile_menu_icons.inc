// The profile menu’s icons: Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt) on its 24-unit grid at
// Aux’s 1.75 stroke, one stroked path per icon. Written by scripts/make-native-lucide-icons.mjs.
// clang-format off
// Lucide pencil.
constexpr gfx::PathElement kPrimaryEditIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 21.174f, 6.812f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 17.188f, 2.825f,
    gfx::LINE_TO, 3.842f, 16.174f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 3.342f, 17.004f,
    gfx::LINE_TO, 2.021f, 21.356f,
    gfx::ARC_TO, 0.5f, 0.5f, 0.0f, 0.0f, 0.0f, 2.644f, 21.978f,
    gfx::LINE_TO, 6.997f, 20.658f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 7.827f, 20.161f,
    gfx::CLOSE,
    gfx::MOVE_TO, 15.0f, 5.0f,
    gfx::LINE_TO, 19.0f, 9.0f,
};
const gfx::VectorIconRep kPrimaryEditIconReps[] = {{kPrimaryEditIconPath}};
const gfx::VectorIcon kPrimaryEditIcon(kPrimaryEditIconReps, 1, "kAuxPrimaryEditIcon");
// Lucide trash-2.
constexpr gfx::PathElement kPrimaryDeleteIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 10.0f, 11.0f,
    gfx::V_LINE_TO, 17.0f,
    gfx::MOVE_TO, 14.0f, 11.0f,
    gfx::V_LINE_TO, 17.0f,
    gfx::MOVE_TO, 19.0f, 6.0f,
    gfx::V_LINE_TO, 20.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 17.0f, 22.0f,
    gfx::H_LINE_TO, 7.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 5.0f, 20.0f,
    gfx::V_LINE_TO, 6.0f,
    gfx::MOVE_TO, 3.0f, 6.0f,
    gfx::H_LINE_TO, 21.0f,
    gfx::MOVE_TO, 8.0f, 6.0f,
    gfx::V_LINE_TO, 4.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 10.0f, 2.0f,
    gfx::H_LINE_TO, 14.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 16.0f, 4.0f,
    gfx::V_LINE_TO, 6.0f,
};
const gfx::VectorIconRep kPrimaryDeleteIconReps[] = {{kPrimaryDeleteIconPath}};
const gfx::VectorIcon kPrimaryDeleteIcon(kPrimaryDeleteIconReps, 1, "kAuxPrimaryDeleteIcon");
// Lucide book-marked.
constexpr gfx::PathElement kPrimaryAllBookmarksIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 10.0f, 2.0f,
    gfx::V_LINE_TO, 9.751f,
    gfx::ARC_TO, 0.25f, 0.25f, 0.0f, 0.0f, 0.0f, 10.407f, 9.946f,
    gfx::LINE_TO, 12.687f, 8.112f,
    gfx::ARC_TO, 0.5f, 0.5f, 0.0f, 0.0f, 1.0f, 13.314f, 8.112f,
    gfx::LINE_TO, 15.594f, 9.946f,
    gfx::ARC_TO, 0.25f, 0.25f, 0.0f, 0.0f, 0.0f, 16.0f, 9.751f,
    gfx::V_LINE_TO, 2.0f,
    gfx::MOVE_TO, 4.0f, 19.5f,
    gfx::V_LINE_TO, 4.5f,
    gfx::ARC_TO, 2.5f, 2.5f, 0.0f, 0.0f, 1.0f, 6.5f, 2.0f,
    gfx::H_LINE_TO, 19.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 1.0f, 20.0f, 3.0f,
    gfx::V_LINE_TO, 21.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 1.0f, 19.0f, 22.0f,
    gfx::H_LINE_TO, 6.5f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 1.0f, 6.5f, 17.0f,
    gfx::H_LINE_TO, 20.0f,
};
const gfx::VectorIconRep kPrimaryAllBookmarksIconReps[] = {{kPrimaryAllBookmarksIconPath}};
const gfx::VectorIcon kPrimaryAllBookmarksIcon(kPrimaryAllBookmarksIconReps, 1, "kAuxPrimaryAllBookmarksIcon");
// Lucide plus.
constexpr gfx::PathElement kPrimaryNewTabIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 5.0f, 12.0f,
    gfx::H_LINE_TO, 19.0f,
    gfx::MOVE_TO, 12.0f, 5.0f,
    gfx::V_LINE_TO, 19.0f,
};
const gfx::VectorIconRep kPrimaryNewTabIconReps[] = {{kPrimaryNewTabIconPath}};
const gfx::VectorIcon kPrimaryNewTabIcon(kPrimaryNewTabIconReps, 1, "kAuxPrimaryNewTabIcon");
// Lucide user-plus.
constexpr gfx::PathElement kPrimaryNewProfileIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 16.0f, 21.0f,
    gfx::V_LINE_TO, 19.0f,
    gfx::ARC_TO, 4.0f, 4.0f, 0.0f, 0.0f, 0.0f, 12.0f, 15.0f,
    gfx::H_LINE_TO, 6.0f,
    gfx::ARC_TO, 4.0f, 4.0f, 0.0f, 0.0f, 0.0f, 2.0f, 19.0f,
    gfx::V_LINE_TO, 21.0f,
    gfx::CIRCLE, 9.0f, 7.0f, 4.0f,
    gfx::MOVE_TO, 19.0f, 8.0f,
    gfx::LINE_TO, 19.0f, 14.0f,
    gfx::MOVE_TO, 22.0f, 11.0f,
    gfx::LINE_TO, 16.0f, 11.0f,
};
const gfx::VectorIconRep kPrimaryNewProfileIconReps[] = {{kPrimaryNewProfileIconPath}};
const gfx::VectorIcon kPrimaryNewProfileIcon(kPrimaryNewProfileIconReps, 1, "kAuxPrimaryNewProfileIcon");
// Lucide bookmark.
constexpr gfx::PathElement kPrimaryBookmarksIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 17.0f, 3.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 19.0f, 5.0f,
    gfx::V_LINE_TO, 20.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 1.0f, 17.504f, 20.868f,
    gfx::LINE_TO, 12.992f, 18.29f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 11.008f, 18.29f,
    gfx::LINE_TO, 6.496f, 20.868f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 1.0f, 5.0f, 20.0f,
    gfx::V_LINE_TO, 5.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 7.0f, 3.0f,
    gfx::CLOSE,
};
const gfx::VectorIconRep kPrimaryBookmarksIconReps[] = {{kPrimaryBookmarksIconPath}};
const gfx::VectorIcon kPrimaryBookmarksIcon(kPrimaryBookmarksIconReps, 1, "kAuxPrimaryBookmarksIcon");
// Lucide download.
constexpr gfx::PathElement kPrimaryDownloadsIconPath[] = {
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
const gfx::VectorIconRep kPrimaryDownloadsIconReps[] = {{kPrimaryDownloadsIconPath}};
const gfx::VectorIcon kPrimaryDownloadsIcon(kPrimaryDownloadsIconReps, 1, "kAuxPrimaryDownloadsIcon");
// Lucide puzzle.
constexpr gfx::PathElement kPrimaryExtensionsIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 15.39f, 4.39f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 17.07f, 3.916f,
    gfx::ARC_TO, 2.5f, 2.5f, 0.0f, 1.0f, 1.0f, 20.084f, 6.931f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 19.61f, 8.611f,
    gfx::LINE_TO, 21.293f, 10.293f,
    gfx::ARC_TO, 2.414f, 2.414f, 0.0f, 0.0f, 1.0f, 21.293f, 13.707f,
    gfx::LINE_TO, 19.61f, 15.39f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 1.0f, 17.93f, 14.916f,
    gfx::ARC_TO, 2.5f, 2.5f, 0.0f, 1.0f, 0.0f, 14.916f, 17.931f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 1.0f, 15.39f, 19.611f,
    gfx::LINE_TO, 13.707f, 21.293f,
    gfx::ARC_TO, 2.414f, 2.414f, 0.0f, 0.0f, 1.0f, 10.293f, 21.293f,
    gfx::LINE_TO, 8.61f, 19.61f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 6.93f, 20.084f,
    gfx::ARC_TO, 2.5f, 2.5f, 0.0f, 1.0f, 1.0f, 3.916f, 17.069f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 4.39f, 15.389f,
    gfx::LINE_TO, 2.707f, 13.707f,
    gfx::ARC_TO, 2.414f, 2.414f, 0.0f, 0.0f, 1.0f, 2.707f, 10.293f,
    gfx::LINE_TO, 4.39f, 8.61f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 1.0f, 6.07f, 9.084f,
    gfx::ARC_TO, 2.5f, 2.5f, 0.0f, 1.0f, 0.0f, 9.084f, 6.069f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 1.0f, 8.61f, 4.389f,
    gfx::LINE_TO, 10.293f, 2.707f,
    gfx::ARC_TO, 2.414f, 2.414f, 0.0f, 0.0f, 1.0f, 13.707f, 2.707f,
    gfx::CLOSE,
};
const gfx::VectorIconRep kPrimaryExtensionsIconReps[] = {{kPrimaryExtensionsIconPath}};
const gfx::VectorIcon kPrimaryExtensionsIcon(kPrimaryExtensionsIconReps, 1, "kAuxPrimaryExtensionsIcon");
// Lucide history.
constexpr gfx::PathElement kPrimaryHistoryIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 3.0f, 12.0f,
    gfx::ARC_TO, 9.0f, 9.0f, 0.0f, 1.0f, 0.0f, 12.0f, 3.0f,
    gfx::ARC_TO, 9.75f, 9.75f, 0.0f, 0.0f, 0.0f, 5.26f, 5.74f,
    gfx::LINE_TO, 3.0f, 8.0f,
    gfx::MOVE_TO, 3.0f, 3.0f,
    gfx::V_LINE_TO, 8.0f,
    gfx::H_LINE_TO, 8.0f,
    gfx::MOVE_TO, 12.0f, 7.0f,
    gfx::V_LINE_TO, 12.0f,
    gfx::LINE_TO, 16.0f, 14.0f,
};
const gfx::VectorIconRep kPrimaryHistoryIconReps[] = {{kPrimaryHistoryIconPath}};
const gfx::VectorIcon kPrimaryHistoryIcon(kPrimaryHistoryIconReps, 1, "kAuxPrimaryHistoryIcon");
// Lucide square-terminal.
constexpr gfx::PathElement kPrimaryDevelopersIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 7.0f, 11.0f,
    gfx::LINE_TO, 9.0f, 9.0f,
    gfx::LINE_TO, 7.0f, 7.0f,
    gfx::MOVE_TO, 11.0f, 13.0f,
    gfx::H_LINE_TO, 15.0f,
    gfx::ROUND_RECT, 3.0f, 3.0f, 18.0f, 18.0f, 2.0f,
};
const gfx::VectorIconRep kPrimaryDevelopersIconReps[] = {{kPrimaryDevelopersIconPath}};
const gfx::VectorIcon kPrimaryDevelopersIcon(kPrimaryDevelopersIconReps, 1, "kAuxPrimaryDevelopersIcon");
// Lucide ghost.
constexpr gfx::PathElement kPrimaryIncognitoIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 15.0f, 10.0f,
    gfx::V_LINE_TO, 11.0f,
    gfx::MOVE_TO, 7.528f, 20.472f,
    gfx::ARC_TO, 1.6f, 1.6f, 0.0f, 0.0f, 1.0f, 9.805f, 20.472f,
    gfx::LINE_TO, 10.862f, 21.528f,
    gfx::ARC_TO, 1.6f, 1.6f, 0.0f, 0.0f, 0.0f, 13.138f, 21.528f,
    gfx::LINE_TO, 14.195f, 20.472f,
    gfx::ARC_TO, 1.6f, 1.6f, 0.0f, 0.0f, 1.0f, 16.472f, 20.472f,
    gfx::LINE_TO, 17.586f, 21.586f,
    gfx::ARC_TO, 1.4f, 1.4f, 0.0f, 0.0f, 0.0f, 20.0f, 20.586f,
    gfx::V_LINE_TO, 10.0f,
    gfx::ARC_TO, 8.0f, 8.0f, 0.0f, 0.0f, 0.0f, 4.0f, 10.0f,
    gfx::V_LINE_TO, 20.586f,
    gfx::ARC_TO, 1.4f, 1.4f, 0.0f, 0.0f, 0.0f, 6.414f, 21.586f,
    gfx::CLOSE,
    gfx::MOVE_TO, 9.0f, 10.0f,
    gfx::V_LINE_TO, 11.0f,
};
const gfx::VectorIconRep kPrimaryIncognitoIconReps[] = {{kPrimaryIncognitoIconPath}};
const gfx::VectorIcon kPrimaryIncognitoIcon(kPrimaryIncognitoIconReps, 1, "kAuxPrimaryIncognitoIcon");
// Lucide bug.
constexpr gfx::PathElement kPrimaryReportBugIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 12.0f, 20.0f,
    gfx::V_LINE_TO, 11.0f,
    gfx::MOVE_TO, 14.0f, 7.0f,
    gfx::ARC_TO, 4.0f, 4.0f, 0.0f, 0.0f, 1.0f, 18.0f, 11.0f,
    gfx::V_LINE_TO, 14.0f,
    gfx::ARC_TO, 6.0f, 6.0f, 0.0f, 0.0f, 1.0f, 6.0f, 14.0f,
    gfx::V_LINE_TO, 11.0f,
    gfx::ARC_TO, 4.0f, 4.0f, 0.0f, 0.0f, 1.0f, 10.0f, 7.0f,
    gfx::CLOSE,
    gfx::MOVE_TO, 14.12f, 3.88f,
    gfx::LINE_TO, 16.0f, 2.0f,
    gfx::MOVE_TO, 21.0f, 21.0f,
    gfx::ARC_TO, 4.0f, 4.0f, 0.0f, 0.0f, 0.0f, 17.19f, 17.0f,
    gfx::MOVE_TO, 21.0f, 5.0f,
    gfx::ARC_TO, 4.0f, 4.0f, 0.0f, 0.0f, 1.0f, 17.45f, 8.97f,
    gfx::MOVE_TO, 22.0f, 13.0f,
    gfx::H_LINE_TO, 18.0f,
    gfx::MOVE_TO, 3.0f, 21.0f,
    gfx::ARC_TO, 4.0f, 4.0f, 0.0f, 0.0f, 1.0f, 6.81f, 17.0f,
    gfx::MOVE_TO, 3.0f, 5.0f,
    gfx::ARC_TO, 4.0f, 4.0f, 0.0f, 0.0f, 0.0f, 6.55f, 8.97f,
    gfx::MOVE_TO, 6.0f, 13.0f,
    gfx::H_LINE_TO, 2.0f,
    gfx::MOVE_TO, 8.0f, 2.0f,
    gfx::LINE_TO, 9.88f, 3.88f,
    gfx::MOVE_TO, 9.0f, 7.13f,
    gfx::V_LINE_TO, 6.0f,
    gfx::ARC_TO, 3.0f, 3.0f, 0.0f, 1.0f, 1.0f, 15.0f, 6.0f,
    gfx::V_LINE_TO, 7.13f,
};
const gfx::VectorIconRep kPrimaryReportBugIconReps[] = {{kPrimaryReportBugIconPath}};
const gfx::VectorIcon kPrimaryReportBugIcon(kPrimaryReportBugIconReps, 1, "kAuxPrimaryReportBugIcon");
// clang-format on
