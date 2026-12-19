// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// The Space preview's section glyphs on a 16-unit grid, drawn for Aux from
// round-capped strokes, circles and arcs. A glyph's layers never overlap, so
// translucent ink stays even.
// clang-format off
// Pinned tabs: a push pin.
constexpr gfx::PathElement kPinPath[] = {
    gfx::CANVAS_DIMENSIONS, 16.0f,
    gfx::FILL_RULE_NONZERO,
    gfx::MOVE_TO, 2.771f, 8.635f,
    gfx::LINE_TO, 3.116f, 7.879f,
    gfx::CUBIC_TO, 3.178f, 7.743f, 3.253f, 7.61f, 3.329f, 7.481f,
    gfx::CUBIC_TO, 3.405f, 7.353f, 3.485f, 7.223f, 3.573f, 7.103f,
    gfx::LINE_TO, 4.661f, 5.628f,
    gfx::LINE_TO, 4.684f, 3.921f,
    gfx::ARC_TO, 2.613f, 2.613f, 0.0f, 0.0f, 1.0f, 7.296f, 1.342f,
    gfx::LINE_TO, 8.704f, 1.342f,
    gfx::ARC_TO, 2.613f, 2.613f, 0.0f, 0.0f, 1.0f, 11.316f, 3.921f,
    gfx::LINE_TO, 11.339f, 5.628f,
    gfx::LINE_TO, 12.427f, 7.103f,
    gfx::CUBIC_TO, 12.515f, 7.223f, 12.595f, 7.353f, 12.671f, 7.481f,
    gfx::CUBIC_TO, 12.747f, 7.61f, 12.822f, 7.743f, 12.884f, 7.879f,
    gfx::LINE_TO, 13.229f, 8.635f,
    gfx::ARC_TO, 1.447f, 1.447f, 0.0f, 0.0f, 1.0f, 11.913f, 10.682f,
    gfx::LINE_TO, 4.087f, 10.682f,
    gfx::ARC_TO, 1.447f, 1.447f, 0.0f, 0.0f, 1.0f, 2.771f, 8.635f,
    gfx::CLOSE,
    gfx::MOVE_TO, 3.982f, 9.188f,
    gfx::ARC_TO, 0.115f, 0.115f, 0.0f, 0.0f, 0.0f, 4.087f, 9.351f,
    gfx::LINE_TO, 11.913f, 9.351f,
    gfx::ARC_TO, 0.115f, 0.115f, 0.0f, 0.0f, 0.0f, 12.018f, 9.188f,
    gfx::LINE_TO, 11.673f, 8.432f,
    gfx::CUBIC_TO, 11.63f, 8.338f, 11.576f, 8.245f, 11.524f, 8.157f,
    gfx::CUBIC_TO, 11.472f, 8.068f, 11.416f, 7.976f, 11.355f, 7.893f,
    gfx::LINE_TO, 10.141f, 6.246f,
    gfx::ARC_TO, 0.666f, 0.666f, 0.0f, 0.0f, 1.0f, 10.011f, 5.86f,
    gfx::LINE_TO, 9.985f, 3.938f,
    gfx::ARC_TO, 1.282f, 1.282f, 0.0f, 0.0f, 0.0f, 8.704f, 2.673f,
    gfx::LINE_TO, 7.296f, 2.673f,
    gfx::ARC_TO, 1.282f, 1.282f, 0.0f, 0.0f, 0.0f, 6.015f, 3.938f,
    gfx::LINE_TO, 5.989f, 5.86f,
    gfx::ARC_TO, 0.666f, 0.666f, 0.0f, 0.0f, 1.0f, 5.859f, 6.246f,
    gfx::LINE_TO, 4.645f, 7.893f,
    gfx::CUBIC_TO, 4.584f, 7.976f, 4.528f, 8.068f, 4.476f, 8.157f,
    gfx::CUBIC_TO, 4.424f, 8.245f, 4.37f, 8.338f, 4.327f, 8.432f,
    gfx::LINE_TO, 3.982f, 9.188f,
    gfx::CLOSE,
    gfx::MOVE_TO, 7.33f, 10.017f,
    gfx::H_LINE_TO, 8.67f,
    gfx::V_LINE_TO, 13.5f,
    gfx::LINE_TO, 8.0f, 14.794f,
    gfx::LINE_TO, 7.33f, 13.5f,
    gfx::CLOSE,
};
const gfx::VectorIconRep kPinReps[] = {{kPinPath}};
const gfx::VectorIcon kPinIcon(kPinReps, 1, "kAuxPreviewPinIcon");
// Bookmarks: a ribbon.
constexpr gfx::PathElement kBookmarkPath[] = {
    gfx::CANVAS_DIMENSIONS, 16.0f,
    gfx::FILL_RULE_NONZERO,
    gfx::MOVE_TO, 2.665f, 14.012f,
    gfx::LINE_TO, 2.665f, 4.047f,
    gfx::ARC_TO, 2.728f, 2.728f, 0.0f, 0.0f, 1.0f, 5.393f, 1.319f,
    gfx::LINE_TO, 10.607f, 1.319f,
    gfx::ARC_TO, 2.728f, 2.728f, 0.0f, 0.0f, 1.0f, 13.335f, 4.047f,
    gfx::LINE_TO, 13.335f, 14.012f,
    gfx::ARC_TO, 0.665f, 0.665f, 0.0f, 0.0f, 1.0f, 12.34f, 14.589f,
    gfx::LINE_TO, 8.0f, 12.11f,
    gfx::LINE_TO, 3.66f, 14.589f,
    gfx::ARC_TO, 0.665f, 0.665f, 0.0f, 0.0f, 1.0f, 2.665f, 14.012f,
    gfx::CLOSE,
    gfx::MOVE_TO, 3.995f, 12.866f,
    gfx::LINE_TO, 7.67f, 10.767f,
    gfx::ARC_TO, 0.665f, 0.665f, 0.0f, 0.0f, 1.0f, 8.33f, 10.767f,
    gfx::LINE_TO, 12.005f, 12.866f,
    gfx::LINE_TO, 12.005f, 4.047f,
    gfx::ARC_TO, 1.398f, 1.398f, 0.0f, 0.0f, 0.0f, 10.607f, 2.649f,
    gfx::LINE_TO, 5.393f, 2.649f,
    gfx::ARC_TO, 1.398f, 1.398f, 0.0f, 0.0f, 0.0f, 3.995f, 4.047f,
    gfx::LINE_TO, 3.995f, 12.866f,
    gfx::CLOSE,
};
const gfx::VectorIconRep kBookmarkReps[] = {{kBookmarkPath}};
const gfx::VectorIcon kBookmarkIcon(kBookmarkReps, 1, "kAuxPreviewBookmarkIcon");
// Open tabs: a globe.
constexpr gfx::PathElement kGlobePath[] = {
    gfx::CANVAS_DIMENSIONS, 16.0f,
    gfx::STROKE, 1.501f,
    gfx::CIRCLE, 7.996f, 7.996f, 6.738f,
    gfx::OVAL, 7.996f, 7.996f, 2.623f, 6.738f,
    gfx::MOVE_TO, 1.258f, 7.996f,
    gfx::LINE_TO, 14.734f, 7.996f,
};
const gfx::VectorIconRep kGlobeReps[] = {{kGlobePath}};
const gfx::VectorIcon kGlobeIcon(kGlobeReps, 1, "kAuxPreviewGlobeIcon");
// Disclosure chevron.
constexpr gfx::PathElement kDisclosurePath[] = {
    gfx::CANVAS_DIMENSIONS, 16.0f,
    gfx::STROKE, 1.301f,
    gfx::MOVE_TO, 4.016f, 6.352f,
    gfx::LINE_TO, 8.0f, 10.312f,
    gfx::MOVE_TO, 8.0f, 10.312f,
    gfx::LINE_TO, 11.984f, 6.352f,
};
const gfx::VectorIconRep kDisclosureReps[] = {{kDisclosurePath}};
const gfx::VectorIcon kDisclosureIcon(kDisclosureReps, 1, "kAuxPreviewDisclosureIcon");
// clang-format on
