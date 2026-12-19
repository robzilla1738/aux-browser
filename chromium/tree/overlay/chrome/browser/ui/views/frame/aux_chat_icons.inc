// A chat row’s pin, error and archive icons: Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt) on its 24-unit grid at
// Aux’s 1.75 stroke, one stroked path per icon. Written by scripts/make-native-lucide-icons.mjs.
// clang-format off
// Lucide pin.
constexpr gfx::PathElement kPinIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 12.0f, 17.0f,
    gfx::V_LINE_TO, 22.0f,
    gfx::MOVE_TO, 9.0f, 10.76f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 7.89f, 12.55f,
    gfx::LINE_TO, 6.11f, 13.45f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 5.0f, 15.24f,
    gfx::V_LINE_TO, 16.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 6.0f, 17.0f,
    gfx::H_LINE_TO, 18.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 19.0f, 16.0f,
    gfx::V_LINE_TO, 15.24f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 17.89f, 13.45f,
    gfx::LINE_TO, 16.11f, 12.55f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 15.0f, 10.76f,
    gfx::V_LINE_TO, 7.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 1.0f, 16.0f, 6.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 16.0f, 2.0f,
    gfx::H_LINE_TO, 8.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 8.0f, 6.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 1.0f, 9.0f, 7.0f,
    gfx::CLOSE,
};
const gfx::VectorIconRep kPinIconReps[] = {{kPinIconPath}};
const gfx::VectorIcon kPinIcon(kPinIconReps, 1, "kAuxPinIcon");
// Lucide circle-alert.
constexpr gfx::PathElement kErrorIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::CIRCLE, 12.0f, 12.0f, 10.0f,
    gfx::MOVE_TO, 12.0f, 8.0f,
    gfx::LINE_TO, 12.0f, 12.0f,
    gfx::MOVE_TO, 12.0f, 16.0f,
    gfx::LINE_TO, 12.01f, 16.0f,
};
const gfx::VectorIconRep kErrorIconReps[] = {{kErrorIconPath}};
const gfx::VectorIcon kErrorIcon(kErrorIconReps, 1, "kAuxErrorIcon");
// Lucide archive.
constexpr gfx::PathElement kArchiveIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::ROUND_RECT, 2.0f, 3.0f, 20.0f, 5.0f, 1.0f,
    gfx::MOVE_TO, 4.0f, 8.0f,
    gfx::V_LINE_TO, 19.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 6.0f, 21.0f,
    gfx::H_LINE_TO, 18.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 20.0f, 19.0f,
    gfx::V_LINE_TO, 8.0f,
    gfx::MOVE_TO, 10.0f, 12.0f,
    gfx::H_LINE_TO, 14.0f,
};
const gfx::VectorIconRep kArchiveIconReps[] = {{kArchiveIconPath}};
const gfx::VectorIcon kArchiveIcon(kArchiveIconReps, 1, "kAuxArchiveIcon");
// clang-format on
