// The site panel’s tiles and its connection row: Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt) on its 24-unit grid at
// Aux’s 1.75 stroke, one stroked path per icon. Written by scripts/make-native-lucide-icons.mjs.
// clang-format off
// Lucide share.
constexpr gfx::PathElement kAuxShareIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 12.0f, 2.0f,
    gfx::V_LINE_TO, 15.0f,
    gfx::MOVE_TO, 16.0f, 6.0f,
    gfx::LINE_TO, 12.0f, 2.0f,
    gfx::LINE_TO, 8.0f, 6.0f,
    gfx::MOVE_TO, 4.0f, 12.0f,
    gfx::V_LINE_TO, 20.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 6.0f, 22.0f,
    gfx::H_LINE_TO, 18.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 20.0f, 20.0f,
    gfx::V_LINE_TO, 12.0f,
};
const gfx::VectorIconRep kAuxShareIconReps[] = {{kAuxShareIconPath}};
const gfx::VectorIcon kAuxShareIcon(kAuxShareIconReps, 1, "kAuxShareIcon");
// Lucide ellipsis.
constexpr gfx::PathElement kAuxMoreIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::CIRCLE, 12.0f, 12.0f, 1.0f,
    gfx::CIRCLE, 19.0f, 12.0f, 1.0f,
    gfx::CIRCLE, 5.0f, 12.0f, 1.0f,
};
const gfx::VectorIconRep kAuxMoreIconReps[] = {{kAuxMoreIconPath}};
const gfx::VectorIcon kAuxMoreIcon(kAuxMoreIconReps, 1, "kAuxMoreIcon");
// Lucide shield.
constexpr gfx::PathElement kAuxShieldIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 20.0f, 13.0f,
    gfx::CUBIC_TO, 20.0f, 18.0f, 16.5f, 20.5f, 12.34f, 21.95f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 1.0f, 11.67f, 21.94f,
    gfx::CUBIC_TO, 7.5f, 20.5f, 4.0f, 18.0f, 4.0f, 13.0f,
    gfx::V_LINE_TO, 6.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 1.0f, 5.0f, 5.0f,
    gfx::CUBIC_TO, 7.0f, 5.0f, 9.5f, 3.8f, 11.24f, 2.28f,
    gfx::ARC_TO, 1.17f, 1.17f, 0.0f, 0.0f, 1.0f, 12.76f, 2.28f,
    gfx::CUBIC_TO, 14.51f, 3.81f, 17.0f, 5.0f, 19.0f, 5.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 1.0f, 20.0f, 6.0f,
    gfx::CLOSE,
};
const gfx::VectorIconRep kAuxShieldIconReps[] = {{kAuxShieldIconPath}};
const gfx::VectorIcon kAuxShieldIcon(kAuxShieldIconReps, 1, "kAuxShieldIcon");
// Lucide shield-off.
constexpr gfx::PathElement kAuxShieldOffIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 2.0f, 2.0f,
    gfx::LINE_TO, 22.0f, 22.0f,
    gfx::MOVE_TO, 5.0f, 5.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 4.0f, 6.0f,
    gfx::V_LINE_TO, 13.0f,
    gfx::CUBIC_TO, 4.0f, 18.0f, 7.5f, 20.5f, 11.67f, 21.94f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 12.34f, 21.95f,
    gfx::CUBIC_TO, 14.69f, 21.13f, 16.82f, 19.98f, 18.24f, 18.24f,
    gfx::MOVE_TO, 9.309f, 3.652f,
    gfx::ARC_TO, 12.252f, 12.252f, 0.0f, 0.0f, 0.0f, 11.24f, 2.28f,
    gfx::ARC_TO, 1.17f, 1.17f, 0.0f, 0.0f, 1.0f, 12.76f, 2.28f,
    gfx::CUBIC_TO, 14.51f, 3.81f, 17.0f, 5.0f, 19.0f, 5.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 1.0f, 20.0f, 6.0f,
    gfx::V_LINE_TO, 13.0f,
    gfx::ARC_TO, 9.784f, 9.784f, 0.0f, 0.0f, 1.0f, 19.92f, 14.264f,
};
const gfx::VectorIconRep kAuxShieldOffIconReps[] = {{kAuxShieldOffIconPath}};
const gfx::VectorIcon kAuxShieldOffIcon(kAuxShieldOffIconReps, 1, "kAuxShieldOffIcon");
// Lucide monitor-down.
constexpr gfx::PathElement kAuxInstallAppIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 12.0f, 13.0f,
    gfx::V_LINE_TO, 7.0f,
    gfx::MOVE_TO, 15.0f, 10.0f,
    gfx::LINE_TO, 12.0f, 13.0f,
    gfx::LINE_TO, 9.0f, 10.0f,
    gfx::ROUND_RECT, 2.0f, 3.0f, 20.0f, 14.0f, 2.0f,
    gfx::MOVE_TO, 12.0f, 17.0f,
    gfx::V_LINE_TO, 21.0f,
    gfx::MOVE_TO, 8.0f, 21.0f,
    gfx::H_LINE_TO, 16.0f,
};
const gfx::VectorIconRep kAuxInstallAppIconReps[] = {{kAuxInstallAppIconPath}};
const gfx::VectorIcon kAuxInstallAppIcon(kAuxInstallAppIconReps, 1, "kAuxInstallAppIcon");
// Lucide external-link.
constexpr gfx::PathElement kAuxOpenAppIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 15.0f, 3.0f,
    gfx::H_LINE_TO, 21.0f,
    gfx::V_LINE_TO, 9.0f,
    gfx::MOVE_TO, 10.0f, 14.0f,
    gfx::LINE_TO, 21.0f, 3.0f,
    gfx::MOVE_TO, 18.0f, 13.0f,
    gfx::V_LINE_TO, 19.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 16.0f, 21.0f,
    gfx::H_LINE_TO, 5.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 3.0f, 19.0f,
    gfx::V_LINE_TO, 8.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 5.0f, 6.0f,
    gfx::H_LINE_TO, 11.0f,
};
const gfx::VectorIconRep kAuxOpenAppIconReps[] = {{kAuxOpenAppIconPath}};
const gfx::VectorIcon kAuxOpenAppIcon(kAuxOpenAppIconReps, 1, "kAuxOpenAppIcon");
// Lucide info.
constexpr gfx::PathElement kAuxSiteInfoIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::CIRCLE, 12.0f, 12.0f, 10.0f,
    gfx::MOVE_TO, 12.0f, 16.0f,
    gfx::V_LINE_TO, 12.0f,
    gfx::MOVE_TO, 12.0f, 8.0f,
    gfx::H_LINE_TO, 12.01f,
};
const gfx::VectorIconRep kAuxSiteInfoIconReps[] = {{kAuxSiteInfoIconPath}};
const gfx::VectorIcon kAuxSiteInfoIcon(kAuxSiteInfoIconReps, 1, "kAuxSiteInfoIcon");
// Lucide lock.
constexpr gfx::PathElement kAuxSiteLockIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::ROUND_RECT, 3.0f, 11.0f, 18.0f, 11.0f, 2.0f,
    gfx::MOVE_TO, 7.0f, 11.0f,
    gfx::V_LINE_TO, 7.0f,
    gfx::ARC_TO, 5.0f, 5.0f, 0.0f, 0.0f, 1.0f, 17.0f, 7.0f,
    gfx::V_LINE_TO, 11.0f,
};
const gfx::VectorIconRep kAuxSiteLockIconReps[] = {{kAuxSiteLockIconPath}};
const gfx::VectorIcon kAuxSiteLockIcon(kAuxSiteLockIconReps, 1, "kAuxSiteLockIcon");
// Lucide lock-open.
constexpr gfx::PathElement kAuxSiteLockOpenIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::ROUND_RECT, 3.0f, 11.0f, 18.0f, 11.0f, 2.0f,
    gfx::MOVE_TO, 7.0f, 11.0f,
    gfx::V_LINE_TO, 7.0f,
    gfx::ARC_TO, 5.0f, 5.0f, 0.0f, 0.0f, 1.0f, 16.9f, 6.0f,
};
const gfx::VectorIconRep kAuxSiteLockOpenIconReps[] = {{kAuxSiteLockOpenIconPath}};
const gfx::VectorIcon kAuxSiteLockOpenIcon(kAuxSiteLockOpenIconReps, 1, "kAuxSiteLockOpenIcon");
// clang-format on
