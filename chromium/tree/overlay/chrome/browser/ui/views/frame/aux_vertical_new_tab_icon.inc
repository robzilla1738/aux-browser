// A 12px cross with round caps and a 4/3px stroke.
// clang-format off
constexpr gfx::PathElement kNewTabPlusPath[] = {
    gfx::CANVAS_DIMENSIONS, 12.0f,
    gfx::MOVE_TO, 6.0f, 0.0f,
    gfx::CUBIC_TO, 6.36999989f, 0.0f, 6.67000008f, 0.300000012f, 6.67000008f, 0.670000017f,
    gfx::V_LINE_TO, 5.32999992f,
    gfx::H_LINE_TO, 11.3299999f,
    gfx::CUBIC_TO, 11.6999998f, 5.32999992f, 12.0f, 5.63000011f, 12.0f, 6.0f,
    gfx::CUBIC_TO, 12.0f, 6.36999989f, 11.6999998f, 6.67000008f, 11.3299999f, 6.67000008f,
    gfx::H_LINE_TO, 6.67000008f,
    gfx::V_LINE_TO, 11.3299999f,
    gfx::CUBIC_TO, 6.67000008f, 11.6999998f, 6.36999989f, 12.0f, 6.0f, 12.0f,
    gfx::CUBIC_TO, 5.63000011f, 12.0f, 5.32999992f, 11.6999998f, 5.32999992f, 11.3299999f,
    gfx::V_LINE_TO, 6.67000008f,
    gfx::H_LINE_TO, 0.670000017f,
    gfx::CUBIC_TO, 0.300000012f, 6.67000008f, 0.0f, 6.36999989f, 0.0f, 6.0f,
    gfx::CUBIC_TO, 0.0f, 5.63000011f, 0.300000012f, 5.32999992f, 0.670000017f, 5.32999992f,
    gfx::H_LINE_TO, 5.32999992f,
    gfx::V_LINE_TO, 0.670000017f,
    gfx::CUBIC_TO, 5.32999992f, 0.300000012f, 5.63000011f, 0.0f, 6.0f, 0.0f,
    gfx::CLOSE,
};
// clang-format on
constexpr gfx::VectorIconRep kNewTabPlusRep[] = {{kNewTabPlusPath}};
constexpr gfx::VectorIcon kNewTabPlusIcon(kNewTabPlusRep, 1, "AuxNewTabPlus");
