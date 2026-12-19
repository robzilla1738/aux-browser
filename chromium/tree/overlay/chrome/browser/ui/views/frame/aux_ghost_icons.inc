// A Ghost’s mark, in Peek’s bar and the link menu: Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt) on its 24-unit grid at
// Aux’s 1.75 stroke, one stroked path per icon. Written by scripts/make-native-lucide-icons.mjs.
// clang-format off
// Lucide ghost.
constexpr gfx::PathElement kGhostIconPath[] = {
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
const gfx::VectorIconRep kGhostIconReps[] = {{kGhostIconPath}};
const gfx::VectorIcon kGhostIcon(kGhostIconReps, 1, "kAuxGhostIcon");
// clang-format on
