// The Space list’s mark for the current Space, its ⋯ menu, and reorder arrows: Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt) on its 24-unit grid at
// Aux’s 1.75 stroke, one stroked path per icon. Written by scripts/make-native-lucide-icons.mjs.
// clang-format off
// Lucide check.
constexpr gfx::PathElement kSpaceCurrentIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 20.0f, 6.0f,
    gfx::LINE_TO, 9.0f, 17.0f,
    gfx::LINE_TO, 4.0f, 12.0f,
};
const gfx::VectorIconRep kSpaceCurrentIconReps[] = {{kSpaceCurrentIconPath}};
const gfx::VectorIcon kSpaceCurrentIcon(kSpaceCurrentIconReps, 1, "kAuxSpaceCurrentIcon");
// Lucide ellipsis.
constexpr gfx::PathElement kSpaceMoreIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::CIRCLE, 12.0f, 12.0f, 1.0f,
    gfx::CIRCLE, 19.0f, 12.0f, 1.0f,
    gfx::CIRCLE, 5.0f, 12.0f, 1.0f,
};
const gfx::VectorIconRep kSpaceMoreIconReps[] = {{kSpaceMoreIconPath}};
const gfx::VectorIcon kSpaceMoreIcon(kSpaceMoreIconReps, 1, "kAuxSpaceMoreIcon");
// Lucide arrow-up.
constexpr gfx::PathElement kSpaceMoveUpIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 5.0f, 12.0f,
    gfx::LINE_TO, 12.0f, 5.0f,
    gfx::LINE_TO, 19.0f, 12.0f,
    gfx::MOVE_TO, 12.0f, 19.0f,
    gfx::V_LINE_TO, 5.0f,
};
const gfx::VectorIconRep kSpaceMoveUpIconReps[] = {{kSpaceMoveUpIconPath}};
const gfx::VectorIcon kSpaceMoveUpIcon(kSpaceMoveUpIconReps, 1, "kAuxSpaceMoveUpIcon");
// Lucide arrow-down.
constexpr gfx::PathElement kSpaceMoveDownIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 12.0f, 5.0f,
    gfx::V_LINE_TO, 19.0f,
    gfx::MOVE_TO, 19.0f, 12.0f,
    gfx::LINE_TO, 12.0f, 19.0f,
    gfx::LINE_TO, 5.0f, 12.0f,
};
const gfx::VectorIconRep kSpaceMoveDownIconReps[] = {{kSpaceMoveDownIconPath}};
const gfx::VectorIcon kSpaceMoveDownIcon(kSpaceMoveDownIconReps, 1, "kAuxSpaceMoveDownIcon");
// clang-format on
