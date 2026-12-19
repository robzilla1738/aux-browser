// The capture card’s Copy, Save, Show in Finder, Style, Screenshot settings and close buttons: Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt) on its 24-unit grid at
// Aux’s 1.75 stroke, one stroked path per icon. Written by scripts/make-native-lucide-icons.mjs.
// clang-format off
// Lucide copy.
constexpr gfx::PathElement kCaptureCopyIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::ROUND_RECT, 8.0f, 8.0f, 14.0f, 14.0f, 2.0f,
    gfx::MOVE_TO, 4.0f, 16.0f,
    gfx::CUBIC_TO, 2.9f, 16.0f, 2.0f, 15.1f, 2.0f, 14.0f,
    gfx::V_LINE_TO, 4.0f,
    gfx::CUBIC_TO, 2.0f, 2.9f, 2.9f, 2.0f, 4.0f, 2.0f,
    gfx::H_LINE_TO, 14.0f,
    gfx::CUBIC_TO, 15.1f, 2.0f, 16.0f, 2.9f, 16.0f, 4.0f,
};
const gfx::VectorIconRep kCaptureCopyIconReps[] = {{kCaptureCopyIconPath}};
const gfx::VectorIcon kCaptureCopyIcon(kCaptureCopyIconReps, 1, "kAuxCaptureCopyIcon");
// Lucide check.
constexpr gfx::PathElement kCaptureCopiedIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 20.0f, 6.0f,
    gfx::LINE_TO, 9.0f, 17.0f,
    gfx::LINE_TO, 4.0f, 12.0f,
};
const gfx::VectorIconRep kCaptureCopiedIconReps[] = {{kCaptureCopiedIconPath}};
const gfx::VectorIcon kCaptureCopiedIcon(kCaptureCopiedIconReps, 1, "kAuxCaptureCopiedIcon");
// Lucide download.
constexpr gfx::PathElement kCaptureSaveIconPath[] = {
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
const gfx::VectorIconRep kCaptureSaveIconReps[] = {{kCaptureSaveIconPath}};
const gfx::VectorIcon kCaptureSaveIcon(kCaptureSaveIconReps, 1, "kAuxCaptureSaveIcon");
// Lucide folder-open.
constexpr gfx::PathElement kCaptureRevealIconPath[] = {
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
const gfx::VectorIconRep kCaptureRevealIconReps[] = {{kCaptureRevealIconPath}};
const gfx::VectorIcon kCaptureRevealIcon(kCaptureRevealIconReps, 1, "kAuxCaptureRevealIcon");
// Lucide palette.
constexpr gfx::PathElement kCaptureStyleIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 12.0f, 22.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 1.0f, 12.0f, 2.0f,
    gfx::ARC_TO, 10.0f, 9.0f, 0.0f, 0.0f, 1.0f, 22.0f, 11.0f,
    gfx::ARC_TO, 5.0f, 5.0f, 0.0f, 0.0f, 1.0f, 17.0f, 16.0f,
    gfx::H_LINE_TO, 14.75f,
    gfx::ARC_TO, 1.75f, 1.75f, 0.0f, 0.0f, 0.0f, 13.35f, 18.8f,
    gfx::LINE_TO, 13.65f, 19.2f,
    gfx::ARC_TO, 1.75f, 1.75f, 0.0f, 0.0f, 1.0f, 12.25f, 22.0f,
    gfx::CLOSE,
    gfx::CIRCLE, 13.5f, 6.5f, 0.5f,
    gfx::CIRCLE, 17.5f, 10.5f, 0.5f,
    gfx::CIRCLE, 6.5f, 12.5f, 0.5f,
    gfx::CIRCLE, 8.5f, 7.5f, 0.5f,
};
const gfx::VectorIconRep kCaptureStyleIconReps[] = {{kCaptureStyleIconPath}};
const gfx::VectorIcon kCaptureStyleIcon(kCaptureStyleIconReps, 1, "kAuxCaptureStyleIcon");
// Lucide settings.
constexpr gfx::PathElement kCaptureSettingsIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 9.671f, 4.136f,
    gfx::ARC_TO, 2.34f, 2.34f, 0.0f, 0.0f, 1.0f, 14.33f, 4.136f,
    gfx::ARC_TO, 2.34f, 2.34f, 0.0f, 0.0f, 0.0f, 17.649f, 6.051f,
    gfx::ARC_TO, 2.34f, 2.34f, 0.0f, 0.0f, 1.0f, 19.979f, 10.084f,
    gfx::ARC_TO, 2.34f, 2.34f, 0.0f, 0.0f, 0.0f, 19.979f, 13.915f,
    gfx::ARC_TO, 2.34f, 2.34f, 0.0f, 0.0f, 1.0f, 17.649f, 17.948f,
    gfx::ARC_TO, 2.34f, 2.34f, 0.0f, 0.0f, 0.0f, 14.33f, 19.863f,
    gfx::ARC_TO, 2.34f, 2.34f, 0.0f, 0.0f, 1.0f, 9.671f, 19.863f,
    gfx::ARC_TO, 2.34f, 2.34f, 0.0f, 0.0f, 0.0f, 6.351f, 17.948f,
    gfx::ARC_TO, 2.34f, 2.34f, 0.0f, 0.0f, 1.0f, 4.021f, 13.915f,
    gfx::ARC_TO, 2.34f, 2.34f, 0.0f, 0.0f, 0.0f, 4.021f, 10.084f,
    gfx::ARC_TO, 2.34f, 2.34f, 0.0f, 0.0f, 1.0f, 6.35f, 6.051f,
    gfx::ARC_TO, 2.34f, 2.34f, 0.0f, 0.0f, 0.0f, 9.669f, 4.136f,
    gfx::CIRCLE, 12.0f, 12.0f, 3.0f,
};
const gfx::VectorIconRep kCaptureSettingsIconReps[] = {{kCaptureSettingsIconPath}};
const gfx::VectorIcon kCaptureSettingsIcon(kCaptureSettingsIconReps, 1, "kAuxCaptureSettingsIcon");
// Lucide table.
constexpr gfx::PathElement kCaptureTableIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 12.0f, 3.0f,
    gfx::V_LINE_TO, 21.0f,
    gfx::ROUND_RECT, 3.0f, 3.0f, 18.0f, 18.0f, 2.0f,
    gfx::MOVE_TO, 3.0f, 9.0f,
    gfx::H_LINE_TO, 21.0f,
    gfx::MOVE_TO, 3.0f, 15.0f,
    gfx::H_LINE_TO, 21.0f,
};
const gfx::VectorIconRep kCaptureTableIconReps[] = {{kCaptureTableIconPath}};
const gfx::VectorIcon kCaptureTableIcon(kCaptureTableIconReps, 1, "kAuxCaptureTableIcon");
// Lucide x.
constexpr gfx::PathElement kCaptureCloseIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 18.0f, 6.0f,
    gfx::LINE_TO, 6.0f, 18.0f,
    gfx::MOVE_TO, 6.0f, 6.0f,
    gfx::LINE_TO, 18.0f, 18.0f,
};
const gfx::VectorIconRep kCaptureCloseIconReps[] = {{kCaptureCloseIconPath}};
const gfx::VectorIcon kCaptureCloseIcon(kCaptureCloseIconReps, 1, "kAuxCaptureCloseIcon");
// clang-format on
