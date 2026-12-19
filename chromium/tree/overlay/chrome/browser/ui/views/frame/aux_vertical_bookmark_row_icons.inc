// A bookmark or tab with no favicon: Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt) on its 24-unit grid at
// Aux’s 1.75 stroke, one stroked path per icon. Written by scripts/make-native-lucide-icons.mjs.
// clang-format off
// Lucide file.
constexpr gfx::PathElement kPageIconPath[] = {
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
const gfx::VectorIconRep kPageIconReps[] = {{kPageIconPath}};
const gfx::VectorIcon kPageIcon(kPageIconReps, 1, "kAuxPageIcon");
// clang-format on
