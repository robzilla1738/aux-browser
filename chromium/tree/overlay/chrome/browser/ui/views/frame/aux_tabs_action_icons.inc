// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// The Tabs header's Tidy action: two four-point sparkles with round tips on a
// 12-unit grid, drawn for Aux from arcs and cubic curves.
// clang-format off
// Tidy.
constexpr gfx::PathElement kTidyPath[] = {
    gfx::CANVAS_DIMENSIONS, 12.0f,
    gfx::FILL_RULE_NONZERO,
    gfx::MOVE_TO, 4.004f, 0.988f,
    gfx::ARC_TO, 0.5f, 0.5f, 0.0f, 0.0f, 1.0f, 5.004f, 0.988f,
    gfx::CUBIC_TO, 5.004f, 3.125f, 5.864f, 3.984f, 8.0f, 3.984f,
    gfx::ARC_TO, 0.5f, 0.5f, 0.0f, 0.0f, 1.0f, 8.0f, 4.984f,
    gfx::CUBIC_TO, 5.864f, 4.984f, 5.004f, 5.844f, 5.004f, 7.98f,
    gfx::ARC_TO, 0.5f, 0.5f, 0.0f, 0.0f, 1.0f, 4.004f, 7.98f,
    gfx::CUBIC_TO, 4.004f, 5.844f, 3.144f, 4.984f, 1.008f, 4.984f,
    gfx::ARC_TO, 0.5f, 0.5f, 0.0f, 0.0f, 1.0f, 1.008f, 3.984f,
    gfx::CUBIC_TO, 3.144f, 3.984f, 4.004f, 3.125f, 4.004f, 0.988f,
    gfx::CLOSE,
    gfx::MOVE_TO, 8.249f, 6.501f,
    gfx::ARC_TO, 0.5f, 0.5f, 0.0f, 0.0f, 1.0f, 9.249f, 6.501f,
    gfx::CUBIC_TO, 9.249f, 7.813f, 9.674f, 8.238f, 10.986f, 8.238f,
    gfx::ARC_TO, 0.5f, 0.5f, 0.0f, 0.0f, 1.0f, 10.986f, 9.238f,
    gfx::CUBIC_TO, 9.674f, 9.238f, 9.249f, 9.663f, 9.249f, 10.975f,
    gfx::ARC_TO, 0.5f, 0.5f, 0.0f, 0.0f, 1.0f, 8.249f, 10.975f,
    gfx::CUBIC_TO, 8.249f, 9.663f, 7.824f, 9.238f, 6.512f, 9.238f,
    gfx::ARC_TO, 0.5f, 0.5f, 0.0f, 0.0f, 1.0f, 6.512f, 8.238f,
    gfx::CUBIC_TO, 7.824f, 8.238f, 8.249f, 7.813f, 8.249f, 6.501f,
    gfx::CLOSE,
};
const gfx::VectorIconRep kTidyReps[] = {{kTidyPath}};
const gfx::VectorIcon kTidyIcon(kTidyReps, 1, "kAuxTabsTidyIcon");
// clang-format on
