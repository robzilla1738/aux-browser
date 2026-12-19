// A live folder’s marks and the rows that make one: Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt) on its 24-unit grid at
// Aux’s 1.75 stroke, one stroked path per icon. Written by scripts/make-native-lucide-icons.mjs.
// clang-format off
// Lucide rss.
constexpr gfx::PathElement kLiveFeedIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 4.0f, 11.0f,
    gfx::ARC_TO, 9.0f, 9.0f, 0.0f, 0.0f, 1.0f, 13.0f, 20.0f,
    gfx::MOVE_TO, 4.0f, 4.0f,
    gfx::ARC_TO, 16.0f, 16.0f, 0.0f, 0.0f, 1.0f, 20.0f, 20.0f,
    gfx::CIRCLE, 5.0f, 19.0f, 1.0f,
};
const gfx::VectorIconRep kLiveFeedIconReps[] = {{kLiveFeedIconPath}};
const gfx::VectorIcon kLiveFeedIcon(kLiveFeedIconReps, 1, "kAuxLiveFeedIcon");
// Lucide git-pull-request.
constexpr gfx::PathElement kLiveGitHubIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::CIRCLE, 18.0f, 18.0f, 3.0f,
    gfx::CIRCLE, 6.0f, 6.0f, 3.0f,
    gfx::MOVE_TO, 13.0f, 6.0f,
    gfx::H_LINE_TO, 16.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 18.0f, 8.0f,
    gfx::V_LINE_TO, 15.0f,
    gfx::MOVE_TO, 6.0f, 9.0f,
    gfx::LINE_TO, 6.0f, 21.0f,
};
const gfx::VectorIconRep kLiveGitHubIconReps[] = {{kLiveGitHubIconPath}};
const gfx::VectorIcon kLiveGitHubIcon(kLiveGitHubIconReps, 1, "kAuxLiveGitHubIcon");
// Lucide circle-alert.
constexpr gfx::PathElement kLiveErrorIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::CIRCLE, 12.0f, 12.0f, 10.0f,
    gfx::MOVE_TO, 12.0f, 8.0f,
    gfx::LINE_TO, 12.0f, 12.0f,
    gfx::MOVE_TO, 12.0f, 16.0f,
    gfx::LINE_TO, 12.01f, 16.0f,
};
const gfx::VectorIconRep kLiveErrorIconReps[] = {{kLiveErrorIconPath}};
const gfx::VectorIcon kLiveErrorIcon(kLiveErrorIconReps, 1, "kAuxLiveErrorIcon");
// clang-format on
