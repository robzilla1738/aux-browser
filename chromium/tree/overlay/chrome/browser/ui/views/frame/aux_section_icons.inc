// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// The sidebar section disclosure chevron: a filled, round-ended outline on a
// 16-unit grid.
// clang-format off
constexpr gfx::PathElement kDisclosurePath[] = {
    gfx::CANVAS_DIMENSIONS, 16.0f,
    gfx::MOVE_TO, 4.47141981f, 5.86199999f,
    gfx::CUBIC_TO, 4.21109009f, 5.60169983f, 3.78908992f, 5.60169983f, 3.5286901f, 5.86199999f,
    gfx::CUBIC_TO, 3.26834989f, 6.12236023f, 3.26834989f, 6.54437017f, 3.5286901f, 6.80474997f,
    gfx::LINE_TO, 7.52868986f, 10.8047504f,
    gfx::CUBIC_TO, 7.78909016f, 11.0650797f, 8.21109009f, 11.0650797f, 8.47142029f, 10.8047504f,
    gfx::LINE_TO, 12.4714003f, 6.80474997f,
    gfx::CUBIC_TO, 12.7318001f, 6.54437017f, 12.7318001f, 6.12236023f, 12.4714003f, 5.86199999f,
    gfx::CUBIC_TO, 12.2110996f, 5.60169983f, 11.7890997f, 5.60169983f, 11.5286999f, 5.86199999f,
    gfx::LINE_TO, 8.00008965f, 9.39068031f,
    gfx::LINE_TO, 4.47141981f, 5.86199999f,
    gfx::CLOSE,
};
const gfx::VectorIconRep kDisclosureReps[] = {{kDisclosurePath}};
const gfx::VectorIcon kDisclosureIcon(kDisclosureReps, 1, "kAuxSectionDisclosureIcon");
// clang-format on
