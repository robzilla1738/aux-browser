// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// The agent tab group header's glyph: a browser window with a sparkle, on a
// 16-unit grid, drawn for Aux from strokes, circles and curves.
// clang-format off
// Agent window.
constexpr gfx::PathElement kAuxAgentHeaderSparklePath[] = {
    gfx::CANVAS_DIMENSIONS, 16.0f,
    gfx::STROKE, 1.338f,
    gfx::MOVE_TO, 13.996f, 5.232f,
    gfx::V_LINE_TO, 5.323f,
    gfx::ARC_TO, 1.989f, 1.989f, 0.0f, 0.0f, 0.0f, 12.007f, 3.334f,
    gfx::H_LINE_TO, 3.989f,
    gfx::ARC_TO, 1.989f, 1.989f, 0.0f, 0.0f, 0.0f, 2.0f, 5.323f,
    gfx::V_LINE_TO, 10.679f,
    gfx::ARC_TO, 1.989f, 1.989f, 0.0f, 0.0f, 0.0f, 3.989f, 12.668f,
    gfx::H_LINE_TO, 6.63f,
    gfx::NEW_PATH,
    gfx::CIRCLE, 4.0f, 5.33f, 0.65f,
    gfx::CIRCLE, 6.0f, 5.33f, 0.65f,
    gfx::CIRCLE, 8.0f, 5.33f, 0.65f,
    gfx::NEW_PATH,
    gfx::MOVE_TO, 11.327f, 8.049f,
    gfx::ARC_TO, 0.673f, 0.673f, 0.0f, 0.0f, 1.0f, 12.673f, 8.049f,
    gfx::CUBIC_TO, 12.673f, 9.484f, 13.196f, 10.007f, 14.631f, 10.007f,
    gfx::ARC_TO, 0.673f, 0.673f, 0.0f, 0.0f, 1.0f, 14.631f, 11.353f,
    gfx::CUBIC_TO, 13.196f, 11.353f, 12.673f, 11.876f, 12.673f, 13.311f,
    gfx::ARC_TO, 0.673f, 0.673f, 0.0f, 0.0f, 1.0f, 11.327f, 13.311f,
    gfx::CUBIC_TO, 11.327f, 11.876f, 10.804f, 11.353f, 9.369f, 11.353f,
    gfx::ARC_TO, 0.673f, 0.673f, 0.0f, 0.0f, 1.0f, 9.369f, 10.007f,
    gfx::CUBIC_TO, 10.804f, 10.007f, 11.327f, 9.484f, 11.327f, 8.049f,
    gfx::CLOSE,
    gfx::MOVE_TO, 12.0f, 10.34f,
    gfx::LINE_TO, 12.34f, 10.68f,
    gfx::LINE_TO, 12.0f, 11.02f,
    gfx::LINE_TO, 11.66f, 10.68f,
    gfx::CLOSE,
};
const gfx::VectorIconRep kAuxAgentHeaderSparkleReps[] = {{kAuxAgentHeaderSparklePath}};
const gfx::VectorIcon kAuxAgentHeaderSparkleIcon(kAuxAgentHeaderSparkleReps, 1, "kAuxAgentHeaderSparkleIcon");
// clang-format on
