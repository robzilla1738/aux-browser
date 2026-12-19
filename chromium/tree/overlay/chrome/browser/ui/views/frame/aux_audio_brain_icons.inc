// Silent Audio Brain native UI icons: Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt)
// on its 24-unit grid at Aux's 1.75 stroke.
// clang-format off
// Lucide audio-lines.
constexpr gfx::PathElement kAuxAudioBrainWaveformIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 2.0f, 10.0f,
    gfx::V_LINE_TO, 13.0f,
    gfx::MOVE_TO, 6.0f, 6.0f,
    gfx::V_LINE_TO, 17.0f,
    gfx::MOVE_TO, 10.0f, 3.0f,
    gfx::V_LINE_TO, 21.0f,
    gfx::MOVE_TO, 14.0f, 8.0f,
    gfx::V_LINE_TO, 15.0f,
    gfx::MOVE_TO, 18.0f, 5.0f,
    gfx::V_LINE_TO, 18.0f,
    gfx::MOVE_TO, 22.0f, 10.0f,
    gfx::V_LINE_TO, 13.0f,
};
const gfx::VectorIconRep kAuxAudioBrainWaveformIconReps[] = {
    {kAuxAudioBrainWaveformIconPath}};
const gfx::VectorIcon kAuxAudioBrainWaveformIcon(
    kAuxAudioBrainWaveformIconReps, 1, "kAuxAudioBrainWaveformIcon");

// Lucide mic.
constexpr gfx::PathElement kAuxAudioBrainMicIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::ROUND_RECT, 9.0f, 2.0f, 6.0f, 13.0f, 3.0f,
    gfx::MOVE_TO, 19.0f, 10.0f,
    gfx::V_LINE_TO, 12.0f,
    gfx::ARC_TO, 7.0f, 7.0f, 0.0f, 0, 1, 5.0f, 12.0f,
    gfx::V_LINE_TO, 10.0f,
    gfx::MOVE_TO, 12.0f, 19.0f,
    gfx::V_LINE_TO, 22.0f,
};
const gfx::VectorIconRep kAuxAudioBrainMicIconReps[] = {
    {kAuxAudioBrainMicIconPath}};
const gfx::VectorIcon kAuxAudioBrainMicIcon(
    kAuxAudioBrainMicIconReps, 1, "kAuxAudioBrainMicIcon");

// Lucide x.
constexpr gfx::PathElement kAuxAudioBrainDismissIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 18.0f, 6.0f,
    gfx::LINE_TO, 6.0f, 18.0f,
    gfx::MOVE_TO, 6.0f, 6.0f,
    gfx::LINE_TO, 18.0f, 18.0f,
};
const gfx::VectorIconRep kAuxAudioBrainDismissIconReps[] = {
    {kAuxAudioBrainDismissIconPath}};
const gfx::VectorIcon kAuxAudioBrainDismissIcon(
    kAuxAudioBrainDismissIconReps, 1, "kAuxAudioBrainDismissIcon");
// clang-format on
