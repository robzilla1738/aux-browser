// The Space menu’s icons: Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt) on its 24-unit grid at
// Aux’s 1.75 stroke, one stroked path per icon. Written by scripts/make-native-lucide-icons.mjs.
// clang-format off
// Lucide smile.
constexpr gfx::PathElement kIndicatorChangeIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 15.0f, 10.0f,
    gfx::V_LINE_TO, 9.0f,
    gfx::MOVE_TO, 16.472f, 15.0f,
    gfx::ARC_TO, 6.0f, 6.0f, 0.0f, 0.0f, 1.0f, 7.529f, 15.0f,
    gfx::MOVE_TO, 9.0f, 10.0f,
    gfx::V_LINE_TO, 9.0f,
    gfx::CIRCLE, 12.0f, 12.0f, 10.0f,
};
const gfx::VectorIconRep kIndicatorChangeIconReps[] = {{kIndicatorChangeIconPath}};
const gfx::VectorIcon kIndicatorChangeIcon(kIndicatorChangeIconReps, 1, "kAuxIndicatorChangeIcon");
// Lucide settings.
constexpr gfx::PathElement kIndicatorSettingsIconPath[] = {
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
const gfx::VectorIconRep kIndicatorSettingsIconReps[] = {{kIndicatorSettingsIconPath}};
const gfx::VectorIcon kIndicatorSettingsIcon(kIndicatorSettingsIconReps, 1, "kAuxIndicatorSettingsIcon");
// Lucide log-out.
constexpr gfx::PathElement kIndicatorSignOutIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 16.0f, 17.0f,
    gfx::LINE_TO, 21.0f, 12.0f,
    gfx::LINE_TO, 16.0f, 7.0f,
    gfx::MOVE_TO, 21.0f, 12.0f,
    gfx::H_LINE_TO, 9.0f,
    gfx::MOVE_TO, 9.0f, 21.0f,
    gfx::H_LINE_TO, 5.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 3.0f, 19.0f,
    gfx::V_LINE_TO, 5.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 5.0f, 3.0f,
    gfx::H_LINE_TO, 9.0f,
};
const gfx::VectorIconRep kIndicatorSignOutIconReps[] = {{kIndicatorSignOutIconPath}};
const gfx::VectorIcon kIndicatorSignOutIcon(kIndicatorSignOutIconReps, 1, "kAuxIndicatorSignOutIcon");
// clang-format on
