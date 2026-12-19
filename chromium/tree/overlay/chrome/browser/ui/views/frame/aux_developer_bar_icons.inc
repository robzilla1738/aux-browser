// Developer tools beside the page address: Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt) on its 24-unit grid at
// Aux’s 1.75 stroke, one stroked path per icon. Written by scripts/make-native-lucide-icons.mjs.
// clang-format off
// Lucide square-mouse-pointer.
constexpr gfx::PathElement kDevInspectIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 12.034f, 12.681f,
    gfx::ARC_TO, 0.498f, 0.498f, 0.0f, 0.0f, 1.0f, 12.681f, 12.034f,
    gfx::LINE_TO, 21.681f, 15.534f,
    gfx::ARC_TO, 0.5f, 0.5f, 0.0f, 0.0f, 1.0f, 21.648f, 16.477f,
    gfx::LINE_TO, 18.204f, 17.545f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 17.544f, 18.205f,
    gfx::LINE_TO, 16.477f, 21.648f,
    gfx::ARC_TO, 0.5f, 0.5f, 0.0f, 0.0f, 1.0f, 15.534f, 21.681f,
    gfx::CLOSE,
    gfx::MOVE_TO, 21.0f, 11.0f,
    gfx::V_LINE_TO, 5.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 19.0f, 3.0f,
    gfx::H_LINE_TO, 5.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 3.0f, 5.0f,
    gfx::V_LINE_TO, 19.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 5.0f, 21.0f,
    gfx::H_LINE_TO, 11.0f,
};
const gfx::VectorIconRep kDevInspectIconReps[] = {{kDevInspectIconPath}};
const gfx::VectorIcon kDevInspectIcon(kDevInspectIconReps, 1, "kAuxDevInspectIcon");
// Lucide square-terminal.
constexpr gfx::PathElement kDevConsoleIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 7.0f, 11.0f,
    gfx::LINE_TO, 9.0f, 9.0f,
    gfx::LINE_TO, 7.0f, 7.0f,
    gfx::MOVE_TO, 11.0f, 13.0f,
    gfx::H_LINE_TO, 15.0f,
    gfx::ROUND_RECT, 3.0f, 3.0f, 18.0f, 18.0f, 2.0f,
};
const gfx::VectorIconRep kDevConsoleIconReps[] = {{kDevConsoleIconPath}};
const gfx::VectorIcon kDevConsoleIcon(kDevConsoleIconReps, 1, "kAuxDevConsoleIcon");
// Lucide globe.
constexpr gfx::PathElement kDevNetworkIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::CIRCLE, 12.0f, 12.0f, 10.0f,
    gfx::MOVE_TO, 12.0f, 2.0f,
    gfx::ARC_TO, 14.5f, 14.5f, 0.0f, 0.0f, 0.0f, 12.0f, 22.0f,
    gfx::ARC_TO, 14.5f, 14.5f, 0.0f, 0.0f, 0.0f, 12.0f, 2.0f,
    gfx::MOVE_TO, 2.0f, 12.0f,
    gfx::H_LINE_TO, 22.0f,
};
const gfx::VectorIconRep kDevNetworkIconReps[] = {{kDevNetworkIconPath}};
const gfx::VectorIcon kDevNetworkIcon(kDevNetworkIconReps, 1, "kAuxDevNetworkIcon");
// Lucide ellipsis.
constexpr gfx::PathElement kDevMoreIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::CIRCLE, 12.0f, 12.0f, 1.0f,
    gfx::CIRCLE, 19.0f, 12.0f, 1.0f,
    gfx::CIRCLE, 5.0f, 12.0f, 1.0f,
};
const gfx::VectorIconRep kDevMoreIconReps[] = {{kDevMoreIconPath}};
const gfx::VectorIcon kDevMoreIcon(kDevMoreIconReps, 1, "kAuxDevMoreIcon");
// Lucide monitor-smartphone.
constexpr gfx::PathElement kDevPreviewIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 18.0f, 8.0f,
    gfx::V_LINE_TO, 6.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 16.0f, 4.0f,
    gfx::H_LINE_TO, 4.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 2.0f, 6.0f,
    gfx::V_LINE_TO, 13.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 4.0f, 15.0f,
    gfx::H_LINE_TO, 12.0f,
    gfx::MOVE_TO, 10.0f, 19.0f,
    gfx::V_LINE_TO, 15.04f,
    gfx::V_LINE_TO, 18.19f,
    gfx::MOVE_TO, 7.0f, 19.0f,
    gfx::H_LINE_TO, 12.0f,
    gfx::ROUND_RECT, 16.0f, 12.0f, 6.0f, 10.0f, 2.0f,
};
const gfx::VectorIconRep kDevPreviewIconReps[] = {{kDevPreviewIconPath}};
const gfx::VectorIcon kDevPreviewIcon(kDevPreviewIconReps, 1, "kAuxDevPreviewIcon");
// Lucide server.
constexpr gfx::PathElement kDevServerIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::ROUND_RECT, 2.0f, 2.0f, 20.0f, 8.0f, 2.0f,
    gfx::ROUND_RECT, 2.0f, 14.0f, 20.0f, 8.0f, 2.0f,
    gfx::MOVE_TO, 6.0f, 6.0f,
    gfx::LINE_TO, 6.01f, 6.0f,
    gfx::MOVE_TO, 6.0f, 18.0f,
    gfx::LINE_TO, 6.01f, 18.0f,
};
const gfx::VectorIconRep kDevServerIconReps[] = {{kDevServerIconPath}};
const gfx::VectorIcon kDevServerIcon(kDevServerIconReps, 1, "kAuxDevServerIcon");
// Lucide terminal.
constexpr gfx::PathElement kDevTerminalIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 12.0f, 19.0f,
    gfx::H_LINE_TO, 20.0f,
    gfx::MOVE_TO, 4.0f, 17.0f,
    gfx::LINE_TO, 10.0f, 11.0f,
    gfx::LINE_TO, 4.0f, 5.0f,
};
const gfx::VectorIconRep kDevTerminalIconReps[] = {{kDevTerminalIconPath}};
const gfx::VectorIcon kDevTerminalIcon(kDevTerminalIconReps, 1, "kAuxDevTerminalIcon");
// Lucide folder-code.
constexpr gfx::PathElement kDevProjectIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 10.0f, 10.5f,
    gfx::LINE_TO, 8.0f, 13.0f,
    gfx::LINE_TO, 10.0f, 15.5f,
    gfx::MOVE_TO, 14.0f, 10.5f,
    gfx::LINE_TO, 16.0f, 13.0f,
    gfx::LINE_TO, 14.0f, 15.5f,
    gfx::MOVE_TO, 20.0f, 20.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 22.0f, 18.0f,
    gfx::V_LINE_TO, 8.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 20.0f, 6.0f,
    gfx::H_LINE_TO, 12.1f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 10.41f, 5.1f,
    gfx::LINE_TO, 9.6f, 3.9f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 7.93f, 3.0f,
    gfx::H_LINE_TO, 4.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 2.0f, 5.0f,
    gfx::V_LINE_TO, 18.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 4.0f, 20.0f,
    gfx::CLOSE,
};
const gfx::VectorIconRep kDevProjectIconReps[] = {{kDevProjectIconPath}};
const gfx::VectorIcon kDevProjectIcon(kDevProjectIconReps, 1, "kAuxDevProjectIcon");
// Lucide frame.
constexpr gfx::PathElement kDevFramedIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 22.0f, 6.0f,
    gfx::LINE_TO, 2.0f, 6.0f,
    gfx::MOVE_TO, 22.0f, 18.0f,
    gfx::LINE_TO, 2.0f, 18.0f,
    gfx::MOVE_TO, 6.0f, 2.0f,
    gfx::LINE_TO, 6.0f, 22.0f,
    gfx::MOVE_TO, 18.0f, 2.0f,
    gfx::LINE_TO, 18.0f, 22.0f,
};
const gfx::VectorIconRep kDevFramedIconReps[] = {{kDevFramedIconPath}};
const gfx::VectorIcon kDevFramedIcon(kDevFramedIconReps, 1, "kAuxDevFramedIcon");
// clang-format on
