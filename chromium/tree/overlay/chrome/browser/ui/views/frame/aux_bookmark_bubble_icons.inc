// The bookmark bubble’s folder menu: Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt) on its 24-unit grid at
// Aux’s 1.75 stroke, one stroked path per icon. Written by scripts/make-native-lucide-icons.mjs.
// clang-format off
// Lucide chevron-down.
constexpr gfx::PathElement kSelectChevronIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 6.0f, 9.0f,
    gfx::LINE_TO, 12.0f, 15.0f,
    gfx::LINE_TO, 18.0f, 9.0f,
};
const gfx::VectorIconRep kSelectChevronIconReps[] = {{kSelectChevronIconPath}};
const gfx::VectorIcon kSelectChevronIcon(kSelectChevronIconReps, 1, "kAuxSelectChevronIcon");
// clang-format on
