// The New Chat row’s icon: Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt) on its 24-unit grid at
// Aux’s 1.75 stroke, one stroked path per icon. Written by scripts/make-native-lucide-icons.mjs.
// clang-format off
// Lucide square-pen.
constexpr gfx::PathElement kNewChatIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 12.0f, 3.0f,
    gfx::H_LINE_TO, 5.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 3.0f, 5.0f,
    gfx::V_LINE_TO, 19.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 5.0f, 21.0f,
    gfx::H_LINE_TO, 19.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 21.0f, 19.0f,
    gfx::V_LINE_TO, 12.0f,
    gfx::MOVE_TO, 18.375f, 2.625f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 1.0f, 21.375f, 5.625f,
    gfx::LINE_TO, 12.362f, 14.639f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 11.509f, 15.144f,
    gfx::LINE_TO, 8.636f, 15.984f,
    gfx::ARC_TO, 0.5f, 0.5f, 0.0f, 0.0f, 1.0f, 8.016f, 15.364f,
    gfx::LINE_TO, 8.856f, 12.491f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 9.362f, 11.639f,
    gfx::CLOSE,
};
const gfx::VectorIconRep kNewChatIconReps[] = {{kNewChatIconPath}};
const gfx::VectorIcon kNewChatIcon(kNewChatIconReps, 1, "kAuxNewChatIcon");
// clang-format on
