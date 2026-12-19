// The sidebar player's icons: Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt)
// on its 24-unit grid. Transport glyphs are filled, the rest stroked at Aux's
// 1.75.
// clang-format off
// Lucide play, filled.
constexpr gfx::PathElement kAuxPlayerPlayIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::MOVE_TO, 6.0f, 5.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 9.01f, 3.27f,
    gfx::LINE_TO, 19.01f, 10.27f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 19.01f, 13.73f,
    gfx::LINE_TO, 9.01f, 20.73f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 6.0f, 19.0f,
    gfx::CLOSE,
};
const gfx::VectorIconRep kAuxPlayerPlayIconReps[] = {{kAuxPlayerPlayIconPath}};
const gfx::VectorIcon kAuxPlayerPlayIcon(kAuxPlayerPlayIconReps, 1, "kAuxPlayerPlayIcon");
// Lucide pause, filled.
constexpr gfx::PathElement kAuxPlayerPauseIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::ROUND_RECT, 6.0f, 4.0f, 4.0f, 16.0f, 1.25f,
    gfx::NEW_PATH,
    gfx::ROUND_RECT, 14.0f, 4.0f, 4.0f, 16.0f, 1.25f,
};
const gfx::VectorIconRep kAuxPlayerPauseIconReps[] = {{kAuxPlayerPauseIconPath}};
const gfx::VectorIcon kAuxPlayerPauseIcon(kAuxPlayerPauseIconReps, 1, "kAuxPlayerPauseIcon");
// Lucide skip-back, filled.
constexpr gfx::PathElement kAuxPlayerPreviousIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::MOVE_TO, 17.97f, 4.29f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 21.0f, 6.0f,
    gfx::LINE_TO, 21.0f, 18.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 17.97f, 19.71f,
    gfx::LINE_TO, 7.97f, 13.72f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 7.97f, 10.28f,
    gfx::CLOSE,
    gfx::NEW_PATH,
    gfx::ROUND_RECT, 3.0f, 4.0f, 2.5f, 16.0f, 1.25f,
};
const gfx::VectorIconRep kAuxPlayerPreviousIconReps[] = {{kAuxPlayerPreviousIconPath}};
const gfx::VectorIcon kAuxPlayerPreviousIcon(kAuxPlayerPreviousIconReps, 1, "kAuxPlayerPreviousIcon");
// Lucide skip-forward, filled.
constexpr gfx::PathElement kAuxPlayerNextIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::MOVE_TO, 6.03f, 4.29f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 3.0f, 6.0f,
    gfx::LINE_TO, 3.0f, 18.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 6.03f, 19.71f,
    gfx::LINE_TO, 16.03f, 13.72f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 16.03f, 10.28f,
    gfx::CLOSE,
    gfx::NEW_PATH,
    gfx::ROUND_RECT, 18.5f, 4.0f, 2.5f, 16.0f, 1.25f,
};
const gfx::VectorIconRep kAuxPlayerNextIconReps[] = {{kAuxPlayerNextIconPath}};
const gfx::VectorIcon kAuxPlayerNextIcon(kAuxPlayerNextIconReps, 1, "kAuxPlayerNextIcon");
// Lucide volume-2.
constexpr gfx::PathElement kAuxPlayerVolumeIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 11.0f, 4.7f,
    gfx::ARC_TO, 0.7f, 0.7f, 0.0f, 0.0f, 0.0f, 9.8f, 4.2f,
    gfx::LINE_TO, 6.41f, 7.59f,
    gfx::ARC_TO, 1.4f, 1.4f, 0.0f, 0.0f, 1.0f, 5.42f, 8.0f,
    gfx::LINE_TO, 3.0f, 8.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 2.0f, 9.0f,
    gfx::LINE_TO, 2.0f, 15.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 3.0f, 16.0f,
    gfx::LINE_TO, 5.42f, 16.0f,
    gfx::ARC_TO, 1.4f, 1.4f, 0.0f, 0.0f, 1.0f, 6.41f, 16.41f,
    gfx::LINE_TO, 9.8f, 19.8f,
    gfx::ARC_TO, 0.7f, 0.7f, 0.0f, 0.0f, 0.0f, 11.0f, 19.3f,
    gfx::CLOSE,
    gfx::MOVE_TO, 16.0f, 9.0f,
    gfx::ARC_TO, 5.0f, 5.0f, 0.0f, 0.0f, 1.0f, 16.0f, 15.0f,
    gfx::MOVE_TO, 19.36f, 18.36f,
    gfx::ARC_TO, 9.0f, 9.0f, 0.0f, 0.0f, 0.0f, 19.36f, 5.64f,
};
const gfx::VectorIconRep kAuxPlayerVolumeIconReps[] = {{kAuxPlayerVolumeIconPath}};
const gfx::VectorIcon kAuxPlayerVolumeIcon(kAuxPlayerVolumeIconReps, 1, "kAuxPlayerVolumeIcon");
// Lucide volume-x.
constexpr gfx::PathElement kAuxPlayerMutedIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 11.0f, 4.7f,
    gfx::ARC_TO, 0.7f, 0.7f, 0.0f, 0.0f, 0.0f, 9.8f, 4.2f,
    gfx::LINE_TO, 6.41f, 7.59f,
    gfx::ARC_TO, 1.4f, 1.4f, 0.0f, 0.0f, 1.0f, 5.42f, 8.0f,
    gfx::LINE_TO, 3.0f, 8.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 2.0f, 9.0f,
    gfx::LINE_TO, 2.0f, 15.0f,
    gfx::ARC_TO, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f, 3.0f, 16.0f,
    gfx::LINE_TO, 5.42f, 16.0f,
    gfx::ARC_TO, 1.4f, 1.4f, 0.0f, 0.0f, 1.0f, 6.41f, 16.41f,
    gfx::LINE_TO, 9.8f, 19.8f,
    gfx::ARC_TO, 0.7f, 0.7f, 0.0f, 0.0f, 0.0f, 11.0f, 19.3f,
    gfx::CLOSE,
    gfx::MOVE_TO, 22.0f, 9.0f,
    gfx::LINE_TO, 16.0f, 15.0f,
    gfx::MOVE_TO, 16.0f, 9.0f,
    gfx::LINE_TO, 22.0f, 15.0f,
};
const gfx::VectorIconRep kAuxPlayerMutedIconReps[] = {{kAuxPlayerMutedIconPath}};
const gfx::VectorIcon kAuxPlayerMutedIcon(kAuxPlayerMutedIconReps, 1, "kAuxPlayerMutedIcon");
// Lucide picture-in-picture-2.
constexpr gfx::PathElement kAuxPlayerPictureInPictureIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 21.0f, 9.0f,
    gfx::LINE_TO, 21.0f, 6.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 19.0f, 4.0f,
    gfx::LINE_TO, 4.0f, 4.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 2.0f, 6.0f,
    gfx::LINE_TO, 2.0f, 16.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 0.0f, 4.0f, 18.0f,
    gfx::LINE_TO, 8.0f, 18.0f,
    gfx::MOVE_TO, 14.0f, 13.0f,
    gfx::LINE_TO, 20.0f, 13.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 22.0f, 15.0f,
    gfx::LINE_TO, 22.0f, 18.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 20.0f, 20.0f,
    gfx::LINE_TO, 14.0f, 20.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 12.0f, 18.0f,
    gfx::LINE_TO, 12.0f, 15.0f,
    gfx::ARC_TO, 2.0f, 2.0f, 0.0f, 0.0f, 1.0f, 14.0f, 13.0f,
    gfx::CLOSE,
};
const gfx::VectorIconRep kAuxPlayerPictureInPictureIconReps[] = {{kAuxPlayerPictureInPictureIconPath}};
const gfx::VectorIcon kAuxPlayerPictureInPictureIcon(kAuxPlayerPictureInPictureIconReps, 1, "kAuxPlayerPictureInPictureIcon");
// Lucide x.
constexpr gfx::PathElement kAuxPlayerCloseIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 18.0f, 6.0f,
    gfx::LINE_TO, 6.0f, 18.0f,
    gfx::MOVE_TO, 6.0f, 6.0f,
    gfx::LINE_TO, 18.0f, 18.0f,
};
const gfx::VectorIconRep kAuxPlayerCloseIconReps[] = {{kAuxPlayerCloseIconPath}};
const gfx::VectorIcon kAuxPlayerCloseIcon(kAuxPlayerCloseIconReps, 1, "kAuxPlayerCloseIcon");
// clang-format on
