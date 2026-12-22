// The site panel’s setting rows and what trails their values: Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt) on its 24-unit grid at
// Aux’s 1.75 stroke, one stroked path per icon. Written by scripts/make-native-lucide-icons.mjs.
// clang-format off
// Lucide moon.
constexpr gfx::PathElement kSiteDarkPageIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 20.985f, 12.486f,
    gfx::ARC_TO, 9.0f, 9.0f, 0.0f, 1.0f, 1.0f, 11.512f, 3.014f,
    gfx::CUBIC_TO, 11.917f, 2.992f, 12.129f, 3.474f, 11.914f, 3.817f,
    gfx::ARC_TO, 6.0f, 6.0f, 0.0f, 0.0f, 0.0f, 20.182f, 12.085f,
    gfx::CUBIC_TO, 20.526f, 11.87f, 21.007f, 12.081f, 20.985f, 12.486f,
};
const gfx::VectorIconRep kSiteDarkPageIconReps[] = {{kSiteDarkPageIconPath}};
const gfx::VectorIcon kSiteDarkPageIcon(kSiteDarkPageIconReps, 1, "kAuxSiteDarkPageIcon");
// Lucide history.
constexpr gfx::PathElement kSiteSinceVisitIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 3.0f, 12.0f,
    gfx::ARC_TO, 9.0f, 9.0f, 0.0f, 1.0f, 0.0f, 12.0f, 3.0f,
    gfx::ARC_TO, 9.75f, 9.75f, 0.0f, 0.0f, 0.0f, 5.26f, 5.74f,
    gfx::LINE_TO, 3.0f, 8.0f,
    gfx::MOVE_TO, 3.0f, 3.0f,
    gfx::V_LINE_TO, 8.0f,
    gfx::H_LINE_TO, 8.0f,
    gfx::MOVE_TO, 12.0f, 7.0f,
    gfx::V_LINE_TO, 12.0f,
    gfx::LINE_TO, 16.0f, 14.0f,
};
const gfx::VectorIconRep kSiteSinceVisitIconReps[] = {{kSiteSinceVisitIconPath}};
const gfx::VectorIcon kSiteSinceVisitIcon(kSiteSinceVisitIconReps, 1, "kAuxSiteSinceVisitIcon");
// Lucide globe.
constexpr gfx::PathElement kSiteEngineIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::CIRCLE, 12.0f, 12.0f, 10.0f,
    gfx::MOVE_TO, 12.0f, 2.0f,
    gfx::ARC_TO, 14.5f, 14.5f, 0.0f, 0.0f, 0.0f, 12.0f, 22.0f,
    gfx::ARC_TO, 14.5f, 14.5f, 0.0f, 0.0f, 0.0f, 12.0f, 2.0f,
    gfx::MOVE_TO, 2.0f, 12.0f,
    gfx::H_LINE_TO, 22.0f,
};
const gfx::VectorIconRep kSiteEngineIconReps[] = {{kSiteEngineIconPath}};
const gfx::VectorIcon kSiteEngineIcon(kSiteEngineIconReps, 1, "kAuxSiteEngineIcon");
// Lucide brush.
constexpr gfx::PathElement kSiteStudioIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 11.0f, 10.0f,
    gfx::LINE_TO, 14.0f, 13.0f,
    gfx::MOVE_TO, 6.5f, 21.0f,
    gfx::ARC_TO, 3.5f, 3.5f, 0.0f, 1.0f, 0.0f, 3.0f, 17.5f,
    gfx::ARC_TO, 2.62f, 2.62f, 0.0f, 0.0f, 1.0f, 2.292f, 19.292f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 3.0f, 21.0f,
    gfx::CLOSE,
    gfx::MOVE_TO, 9.969f, 17.031f,
    gfx::LINE_TO, 21.378f, 5.624f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 18.376f, 2.622f,
    gfx::LINE_TO, 6.967f, 14.031f,
};
const gfx::VectorIconRep kSiteStudioIconReps[] = {{kSiteStudioIconPath}};
const gfx::VectorIcon kSiteStudioIcon(kSiteStudioIconReps, 1, "kAuxSiteStudioIcon");
// Lucide chevron-down.
constexpr gfx::PathElement kSiteRowMenuIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 6.0f, 9.0f,
    gfx::LINE_TO, 12.0f, 15.0f,
    gfx::LINE_TO, 18.0f, 9.0f,
};
const gfx::VectorIconRep kSiteRowMenuIconReps[] = {{kSiteRowMenuIconPath}};
const gfx::VectorIcon kSiteRowMenuIcon(kSiteRowMenuIconReps, 1, "kAuxSiteRowMenuIcon");
// Lucide chevron-right.
constexpr gfx::PathElement kSiteRowDisclosureIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::FLIPS_IN_RTL,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 9.0f, 18.0f,
    gfx::LINE_TO, 15.0f, 12.0f,
    gfx::LINE_TO, 9.0f, 6.0f,
};
const gfx::VectorIconRep kSiteRowDisclosureIconReps[] = {{kSiteRowDisclosureIconPath}};
const gfx::VectorIcon kSiteRowDisclosureIcon(kSiteRowDisclosureIconReps, 1, "kAuxSiteRowDisclosureIcon");
// Lucide ellipsis.
constexpr gfx::PathElement kSiteRowMoreIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::CIRCLE, 12.0f, 12.0f, 1.0f,
    gfx::CIRCLE, 19.0f, 12.0f, 1.0f,
    gfx::CIRCLE, 5.0f, 12.0f, 1.0f,
};
const gfx::VectorIconRep kSiteRowMoreIconReps[] = {{kSiteRowMoreIconPath}};
const gfx::VectorIcon kSiteRowMoreIcon(kSiteRowMoreIconReps, 1, "kAuxSiteRowMoreIcon");
// clang-format on
