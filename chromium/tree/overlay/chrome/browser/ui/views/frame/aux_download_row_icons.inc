// A download row’s buttons, its kind and state glyphs, the finished check and the empty list’s glyph: Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt) on its 24-unit grid at
// Aux’s 1.75 stroke, one stroked path per icon. Written by scripts/make-native-lucide-icons.mjs.
// clang-format off
// Lucide folder-open.
constexpr gfx::PathElement kDownloadRevealIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 6.0f, 14.0f,
    gfx::LINE_TO, 7.5f, 11.1f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 9.24f, 10.0f,
    gfx::H_LINE_TO, 20.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 21.94f, 12.5f,
    gfx::LINE_TO, 20.4f, 18.5f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 18.45f, 20.0f,
    gfx::H_LINE_TO, 4.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 2.0f, 18.0f,
    gfx::V_LINE_TO, 5.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 4.0f, 3.0f,
    gfx::H_LINE_TO, 7.9f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 9.59f, 3.9f,
    gfx::LINE_TO, 10.4f, 5.1f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 12.07f, 6.0f,
    gfx::H_LINE_TO, 18.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 20.0f, 8.0f,
    gfx::V_LINE_TO, 10.0f,
};
const gfx::VectorIconRep kDownloadRevealIconReps[] = {{kDownloadRevealIconPath}};
const gfx::VectorIcon kDownloadRevealIcon(kDownloadRevealIconReps, 1, "kAuxDownloadRevealIcon");
// Lucide ellipsis.
constexpr gfx::PathElement kDownloadMoreIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::CIRCLE, 12.0f, 12.0f, 1.0f,
    gfx::CIRCLE, 19.0f, 12.0f, 1.0f,
    gfx::CIRCLE, 5.0f, 12.0f, 1.0f,
};
const gfx::VectorIconRep kDownloadMoreIconReps[] = {{kDownloadMoreIconPath}};
const gfx::VectorIcon kDownloadMoreIcon(kDownloadMoreIconReps, 1, "kAuxDownloadMoreIcon");
// Lucide file.
constexpr gfx::PathElement kDownloadFileIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 6.0f, 22.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 4.0f, 20.0f,
    gfx::V_LINE_TO, 4.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 6.0f, 2.0f,
    gfx::H_LINE_TO, 14.0f,
    gfx::ARC_TO, 2.4f, 2.4f, 0.0f, 0.0f, 1.0f, 15.704f, 2.706f,
    gfx::LINE_TO, 19.292f, 6.294f,
    gfx::ARC_TO, 2.4f, 2.4f, 0.0f, 0.0f, 1.0f, 20.0f, 8.0f,
    gfx::V_LINE_TO, 20.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 18.0f, 22.0f,
    gfx::CLOSE,
    gfx::MOVE_TO, 14.0f, 2.0f,
    gfx::V_LINE_TO, 7.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 15.0f, 8.0f,
    gfx::H_LINE_TO, 20.0f,
};
const gfx::VectorIconRep kDownloadFileIconReps[] = {{kDownloadFileIconPath}};
const gfx::VectorIcon kDownloadFileIcon(kDownloadFileIconReps, 1, "kAuxDownloadFileIcon");
// Lucide file-image.
constexpr gfx::PathElement kDownloadImageIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 6.0f, 22.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 4.0f, 20.0f,
    gfx::V_LINE_TO, 4.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 6.0f, 2.0f,
    gfx::H_LINE_TO, 14.0f,
    gfx::ARC_TO, 2.4f, 2.4f, 0.0f, 0.0f, 1.0f, 15.704f, 2.706f,
    gfx::LINE_TO, 19.292f, 6.294f,
    gfx::ARC_TO, 2.4f, 2.4f, 0.0f, 0.0f, 1.0f, 20.0f, 8.0f,
    gfx::V_LINE_TO, 20.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 18.0f, 22.0f,
    gfx::CLOSE,
    gfx::MOVE_TO, 14.0f, 2.0f,
    gfx::V_LINE_TO, 7.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 15.0f, 8.0f,
    gfx::H_LINE_TO, 20.0f,
    gfx::CIRCLE, 10.0f, 12.0f, 2.0f,
    gfx::MOVE_TO, 20.0f, 17.0f,
    gfx::LINE_TO, 18.704f, 15.704f,
    gfx::ARC_TO, 2.41f, 2.41f, 0.0f, 0.0f, 0.0f, 15.296f, 15.704f,
    gfx::LINE_TO, 9.0f, 22.0f,
};
const gfx::VectorIconRep kDownloadImageIconReps[] = {{kDownloadImageIconPath}};
const gfx::VectorIcon kDownloadImageIcon(kDownloadImageIconReps, 1, "kAuxDownloadImageIcon");
// Lucide file-play.
constexpr gfx::PathElement kDownloadVideoIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 6.0f, 22.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 4.0f, 20.0f,
    gfx::V_LINE_TO, 4.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 6.0f, 2.0f,
    gfx::H_LINE_TO, 14.0f,
    gfx::ARC_TO, 2.4f, 2.4f, 0.0f, 0.0f, 1.0f, 15.704f, 2.706f,
    gfx::LINE_TO, 19.292f, 6.294f,
    gfx::ARC_TO, 2.4f, 2.4f, 0.0f, 0.0f, 1.0f, 20.0f, 8.0f,
    gfx::V_LINE_TO, 20.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 18.0f, 22.0f,
    gfx::CLOSE,
    gfx::MOVE_TO, 14.0f, 2.0f,
    gfx::V_LINE_TO, 7.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 15.0f, 8.0f,
    gfx::H_LINE_TO, 20.0f,
    gfx::MOVE_TO, 15.033f, 13.44f,
    gfx::ARC_TO, 0.647f, 0.647f, 0.0f, 0.0f, 1.0f, 15.033f, 14.56f,
    gfx::LINE_TO, 10.968f, 16.912f,
    gfx::ARC_TO, 0.645f, 0.645f, 0.0f, 0.0f, 1.0f, 10.0f, 16.352f,
    gfx::V_LINE_TO, 11.648f,
    gfx::ARC_TO, 0.645f, 0.645f, 0.0f, 0.0f, 1.0f, 10.967f, 11.088f,
    gfx::CLOSE,
};
const gfx::VectorIconRep kDownloadVideoIconReps[] = {{kDownloadVideoIconPath}};
const gfx::VectorIcon kDownloadVideoIcon(kDownloadVideoIconReps, 1, "kAuxDownloadVideoIcon");
// Lucide file-music.
constexpr gfx::PathElement kDownloadAudioIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 11.65f, 22.0f,
    gfx::H_LINE_TO, 18.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 20.0f, 20.0f,
    gfx::V_LINE_TO, 8.0f,
    gfx::ARC_TO, 2.4f, 2.4f, 0.0f, 0.0f, 0.0f, 19.294f, 6.294f,
    gfx::LINE_TO, 15.706f, 2.706f,
    gfx::ARC_TO, 2.4f, 2.4f, 0.0f, 0.0f, 0.0f, 14.0f, 2.0f,
    gfx::H_LINE_TO, 6.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 4.0f, 4.0f,
    gfx::V_LINE_TO, 14.35f,
    gfx::MOVE_TO, 14.0f, 2.0f,
    gfx::V_LINE_TO, 7.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 15.0f, 8.0f,
    gfx::H_LINE_TO, 20.0f,
    gfx::MOVE_TO, 8.0f, 20.0f,
    gfx::V_LINE_TO, 13.0f,
    gfx::LINE_TO, 11.0f, 14.474f,
    gfx::CIRCLE, 6.0f, 20.0f, 2.0f,
};
const gfx::VectorIconRep kDownloadAudioIconReps[] = {{kDownloadAudioIconPath}};
const gfx::VectorIcon kDownloadAudioIcon(kDownloadAudioIconReps, 1, "kAuxDownloadAudioIcon");
// Lucide file-text.
constexpr gfx::PathElement kDownloadTextIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 6.0f, 22.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 4.0f, 20.0f,
    gfx::V_LINE_TO, 4.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 6.0f, 2.0f,
    gfx::H_LINE_TO, 14.0f,
    gfx::ARC_TO, 2.4f, 2.4f, 0.0f, 0.0f, 1.0f, 15.704f, 2.706f,
    gfx::LINE_TO, 19.292f, 6.294f,
    gfx::ARC_TO, 2.4f, 2.4f, 0.0f, 0.0f, 1.0f, 20.0f, 8.0f,
    gfx::V_LINE_TO, 20.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 18.0f, 22.0f,
    gfx::CLOSE,
    gfx::MOVE_TO, 14.0f, 2.0f,
    gfx::V_LINE_TO, 7.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 15.0f, 8.0f,
    gfx::H_LINE_TO, 20.0f,
    gfx::MOVE_TO, 10.0f, 9.0f,
    gfx::H_LINE_TO, 8.0f,
    gfx::MOVE_TO, 16.0f, 13.0f,
    gfx::H_LINE_TO, 8.0f,
    gfx::MOVE_TO, 16.0f, 17.0f,
    gfx::H_LINE_TO, 8.0f,
};
const gfx::VectorIconRep kDownloadTextIconReps[] = {{kDownloadTextIconPath}};
const gfx::VectorIcon kDownloadTextIcon(kDownloadTextIconReps, 1, "kAuxDownloadTextIcon");
// Lucide file-code.
constexpr gfx::PathElement kDownloadCodeIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 6.0f, 22.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 4.0f, 20.0f,
    gfx::V_LINE_TO, 4.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 6.0f, 2.0f,
    gfx::H_LINE_TO, 14.0f,
    gfx::ARC_TO, 2.4f, 2.4f, 0.0f, 0.0f, 1.0f, 15.704f, 2.706f,
    gfx::LINE_TO, 19.292f, 6.294f,
    gfx::ARC_TO, 2.4f, 2.4f, 0.0f, 0.0f, 1.0f, 20.0f, 8.0f,
    gfx::V_LINE_TO, 20.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 18.0f, 22.0f,
    gfx::CLOSE,
    gfx::MOVE_TO, 14.0f, 2.0f,
    gfx::V_LINE_TO, 7.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 15.0f, 8.0f,
    gfx::H_LINE_TO, 20.0f,
    gfx::MOVE_TO, 10.0f, 12.5f,
    gfx::LINE_TO, 8.0f, 15.0f,
    gfx::LINE_TO, 10.0f, 17.5f,
    gfx::MOVE_TO, 14.0f, 12.5f,
    gfx::LINE_TO, 16.0f, 15.0f,
    gfx::LINE_TO, 14.0f, 17.5f,
};
const gfx::VectorIconRep kDownloadCodeIconReps[] = {{kDownloadCodeIconPath}};
const gfx::VectorIcon kDownloadCodeIcon(kDownloadCodeIconReps, 1, "kAuxDownloadCodeIcon");
// Lucide file-spreadsheet.
constexpr gfx::PathElement kDownloadSheetIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 6.0f, 22.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 4.0f, 20.0f,
    gfx::V_LINE_TO, 4.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 6.0f, 2.0f,
    gfx::H_LINE_TO, 14.0f,
    gfx::ARC_TO, 2.4f, 2.4f, 0.0f, 0.0f, 1.0f, 15.704f, 2.706f,
    gfx::LINE_TO, 19.292f, 6.294f,
    gfx::ARC_TO, 2.4f, 2.4f, 0.0f, 0.0f, 1.0f, 20.0f, 8.0f,
    gfx::V_LINE_TO, 20.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 18.0f, 22.0f,
    gfx::CLOSE,
    gfx::MOVE_TO, 14.0f, 2.0f,
    gfx::V_LINE_TO, 7.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 15.0f, 8.0f,
    gfx::H_LINE_TO, 20.0f,
    gfx::MOVE_TO, 8.0f, 13.0f,
    gfx::H_LINE_TO, 10.0f,
    gfx::MOVE_TO, 14.0f, 13.0f,
    gfx::H_LINE_TO, 16.0f,
    gfx::MOVE_TO, 8.0f, 17.0f,
    gfx::H_LINE_TO, 10.0f,
    gfx::MOVE_TO, 14.0f, 17.0f,
    gfx::H_LINE_TO, 16.0f,
};
const gfx::VectorIconRep kDownloadSheetIconReps[] = {{kDownloadSheetIconPath}};
const gfx::VectorIcon kDownloadSheetIcon(kDownloadSheetIconReps, 1, "kAuxDownloadSheetIcon");
// Lucide file-archive.
constexpr gfx::PathElement kDownloadArchiveIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 13.659f, 22.0f,
    gfx::H_LINE_TO, 18.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 20.0f, 20.0f,
    gfx::V_LINE_TO, 8.0f,
    gfx::ARC_TO, 2.4f, 2.4f, 0.0f, 0.0f, 0.0f, 19.294f, 6.294f,
    gfx::LINE_TO, 15.706f, 2.706f,
    gfx::ARC_TO, 2.4f, 2.4f, 0.0f, 0.0f, 0.0f, 14.0f, 2.0f,
    gfx::H_LINE_TO, 6.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 4.0f, 4.0f,
    gfx::V_LINE_TO, 15.5f,
    gfx::MOVE_TO, 14.0f, 2.0f,
    gfx::V_LINE_TO, 7.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 15.0f, 8.0f,
    gfx::H_LINE_TO, 20.0f,
    gfx::MOVE_TO, 8.0f, 12.0f,
    gfx::V_LINE_TO, 11.0f,
    gfx::MOVE_TO, 8.0f, 18.0f,
    gfx::V_LINE_TO, 16.0f,
    gfx::MOVE_TO, 8.0f, 7.0f,
    gfx::V_LINE_TO, 6.0f,
    gfx::CIRCLE, 8.0f, 20.0f, 2.0f,
};
const gfx::VectorIconRep kDownloadArchiveIconReps[] = {{kDownloadArchiveIconPath}};
const gfx::VectorIcon kDownloadArchiveIcon(kDownloadArchiveIconReps, 1, "kAuxDownloadArchiveIcon");
// Lucide hard-drive.
constexpr gfx::PathElement kDownloadDiskIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 10.0f, 16.0f,
    gfx::H_LINE_TO, 10.01f,
    gfx::MOVE_TO, 2.212f, 11.577f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 2.0f, 12.473f,
    gfx::V_LINE_TO, 18.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 4.0f, 20.0f,
    gfx::H_LINE_TO, 20.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 22.0f, 18.0f,
    gfx::V_LINE_TO, 12.473f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 21.788f, 11.577f,
    gfx::LINE_TO, 18.55f, 5.11f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 16.76f, 4.0f,
    gfx::H_LINE_TO, 7.24f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 5.45f, 5.11f,
    gfx::CLOSE,
    gfx::MOVE_TO, 21.946f, 12.013f,
    gfx::H_LINE_TO, 2.054f,
    gfx::MOVE_TO, 6.0f, 16.0f,
    gfx::H_LINE_TO, 6.01f,
};
const gfx::VectorIconRep kDownloadDiskIconReps[] = {{kDownloadDiskIconPath}};
const gfx::VectorIcon kDownloadDiskIcon(kDownloadDiskIconReps, 1, "kAuxDownloadDiskIcon");
// Lucide package.
constexpr gfx::PathElement kDownloadPackageIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 11.0f, 21.73f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 13.0f, 21.73f,
    gfx::LINE_TO, 20.0f, 17.73f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 21.0f, 16.0f,
    gfx::V_LINE_TO, 8.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 20.0f, 6.27f,
    gfx::LINE_TO, 13.0f, 2.27f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 11.0f, 2.27f,
    gfx::LINE_TO, 4.0f, 6.27f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 3.0f, 8.0f,
    gfx::V_LINE_TO, 16.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 4.0f, 17.73f,
    gfx::CLOSE,
    gfx::MOVE_TO, 12.0f, 22.0f,
    gfx::V_LINE_TO, 12.0f,
    gfx::MOVE_TO, 3.29f, 7.0f,
    gfx::LINE_TO, 12.0f, 12.0f,
    gfx::LINE_TO, 20.71f, 7.0f,
    gfx::MOVE_TO, 7.5f, 4.27f,
    gfx::LINE_TO, 16.5f, 9.42f,
};
const gfx::VectorIconRep kDownloadPackageIconReps[] = {{kDownloadPackageIconPath}};
const gfx::VectorIcon kDownloadPackageIcon(kDownloadPackageIconReps, 1, "kAuxDownloadPackageIcon");
// Lucide file-key.
constexpr gfx::PathElement kDownloadKeyIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 14.0f, 2.0f,
    gfx::V_LINE_TO, 7.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 15.0f, 8.0f,
    gfx::H_LINE_TO, 20.0f,
    gfx::MOVE_TO, 4.0f, 12.0f,
    gfx::V_LINE_TO, 18.0f,
    gfx::MOVE_TO, 4.0f, 14.0f,
    gfx::H_LINE_TO, 6.0f,
    gfx::MOVE_TO, 9.65f, 22.0f,
    gfx::H_LINE_TO, 18.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 20.0f, 20.0f,
    gfx::V_LINE_TO, 8.0f,
    gfx::ARC_TO, 2.4f, 2.4f, 0.0f, 0.0f, 0.0f, 19.294f, 6.294f,
    gfx::LINE_TO, 15.706f, 2.706f,
    gfx::ARC_TO, 2.4f, 2.4f, 0.0f, 0.0f, 0.0f, 14.0f, 2.0f,
    gfx::H_LINE_TO, 6.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 4.0f, 4.0f,
    gfx::V_LINE_TO, 8.0f,
    gfx::CIRCLE, 4.0f, 20.0f, 2.0f,
};
const gfx::VectorIconRep kDownloadKeyIconReps[] = {{kDownloadKeyIconPath}};
const gfx::VectorIcon kDownloadKeyIcon(kDownloadKeyIconReps, 1, "kAuxDownloadKeyIcon");
// Lucide file-x.
constexpr gfx::PathElement kDownloadFailedIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 6.0f, 22.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 4.0f, 20.0f,
    gfx::V_LINE_TO, 4.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 6.0f, 2.0f,
    gfx::H_LINE_TO, 14.0f,
    gfx::ARC_TO, 2.4f, 2.4f, 0.0f, 0.0f, 1.0f, 15.704f, 2.706f,
    gfx::LINE_TO, 19.292f, 6.294f,
    gfx::ARC_TO, 2.4f, 2.4f, 0.0f, 0.0f, 1.0f, 20.0f, 8.0f,
    gfx::V_LINE_TO, 20.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 18.0f, 22.0f,
    gfx::CLOSE,
    gfx::MOVE_TO, 14.0f, 2.0f,
    gfx::V_LINE_TO, 7.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 15.0f, 8.0f,
    gfx::H_LINE_TO, 20.0f,
    gfx::MOVE_TO, 14.5f, 12.5f,
    gfx::LINE_TO, 9.5f, 17.5f,
    gfx::MOVE_TO, 9.5f, 12.5f,
    gfx::LINE_TO, 14.5f, 17.5f,
};
const gfx::VectorIconRep kDownloadFailedIconReps[] = {{kDownloadFailedIconPath}};
const gfx::VectorIcon kDownloadFailedIcon(kDownloadFailedIconReps, 1, "kAuxDownloadFailedIcon");
// Lucide shield-alert.
constexpr gfx::PathElement kDownloadDangerIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 20.0f, 13.0f,
    gfx::CUBIC_TO, 20.0f, 18.0f, 16.5f, 20.5f, 12.34f, 21.95f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 1.0f, 11.67f, 21.94f,
    gfx::CUBIC_TO, 7.5f, 20.5f, 4.0f, 18.0f, 4.0f, 13.0f,
    gfx::V_LINE_TO, 6.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 1.0f, 5.0f, 5.0f,
    gfx::CUBIC_TO, 7.0f, 5.0f, 9.5f, 3.8f, 11.24f, 2.28f,
    gfx::ARC_TO, 1.17f, 1.17f, 0.0f, 0.0f, 1.0f, 12.76f, 2.28f,
    gfx::CUBIC_TO, 14.51f, 3.81f, 17.0f, 5.0f, 19.0f, 5.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 1.0f, 20.0f, 6.0f,
    gfx::CLOSE,
    gfx::MOVE_TO, 12.0f, 8.0f,
    gfx::V_LINE_TO, 12.0f,
    gfx::MOVE_TO, 12.0f, 16.0f,
    gfx::H_LINE_TO, 12.01f,
};
const gfx::VectorIconRep kDownloadDangerIconReps[] = {{kDownloadDangerIconPath}};
const gfx::VectorIcon kDownloadDangerIcon(kDownloadDangerIconReps, 1, "kAuxDownloadDangerIcon");
// Lucide check.
constexpr gfx::PathElement kDownloadDoneIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 20.0f, 6.0f,
    gfx::LINE_TO, 9.0f, 17.0f,
    gfx::LINE_TO, 4.0f, 12.0f,
};
const gfx::VectorIconRep kDownloadDoneIconReps[] = {{kDownloadDoneIconPath}};
const gfx::VectorIcon kDownloadDoneIcon(kDownloadDoneIconReps, 1, "kAuxDownloadDoneIcon");
// Lucide download.
constexpr gfx::PathElement kDownloadEmptyIconPath[] = {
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
const gfx::VectorIconRep kDownloadEmptyIconReps[] = {{kDownloadEmptyIconPath}};
const gfx::VectorIcon kDownloadEmptyIcon(kDownloadEmptyIconReps, 1, "kAuxDownloadEmptyIcon");
// clang-format on
