// The arch mark (assets/brand/arch-mark.svg, the arch and its chevron) on its
// 80-unit canvas, y down, as absolute path segments: the menu bar item's
// template image. Converted from the SVG's two paths; the bounds below are
// the drawn shape's.
// clang-format off
enum class ArchSegment { kMoveTo, kLineTo, kCurveTo, kClose };
struct ArchPathElement {
  ArchSegment segment;
  // kMoveTo and kLineTo use the first two; kCurveTo is two control points
  // then the end point.
  std::array<float, 6> points;
};
constexpr ArchPathElement kArchMark[] = {
    {ArchSegment::kMoveTo, {40.02f, 10.25f, 0.00f, 0.00f, 0.00f, 0.00f}},
    {ArchSegment::kCurveTo, {22.57f, 10.25f, 8.68f, 25.58f, 8.68f, 43.52f}},
    {ArchSegment::kLineTo, {8.68f, 64.52f, 0.00f, 0.00f, 0.00f, 0.00f}},
    {ArchSegment::kCurveTo, {8.68f, 66.99f, 11.19f, 67.96f, 13.28f, 66.62f}},
    {ArchSegment::kCurveTo, {20.49f, 61.14f, 25.26f, 51.02f, 25.26f, 41.08f}},
    {ArchSegment::kLineTo, {25.26f, 40.27f, 0.00f, 0.00f, 0.00f, 0.00f}},
    {ArchSegment::kCurveTo, {25.26f, 31.86f, 32.20f, 25.54f, 39.99f, 25.54f}},
    {ArchSegment::kCurveTo, {47.79f, 25.54f, 54.69f, 32.23f, 54.69f, 40.27f}},
    {ArchSegment::kLineTo, {54.69f, 41.08f, 0.00f, 0.00f, 0.00f, 0.00f}},
    {ArchSegment::kCurveTo, {54.69f, 51.39f, 59.58f, 61.16f, 66.68f, 66.61f}},
    {ArchSegment::kCurveTo, {68.75f, 67.99f, 71.24f, 67.00f, 71.24f, 64.61f}},
    {ArchSegment::kLineTo, {71.09f, 44.15f, 0.00f, 0.00f, 0.00f, 0.00f}},
    {ArchSegment::kCurveTo, {71.09f, 25.09f, 57.48f, 10.25f, 40.02f, 10.25f}},
    {ArchSegment::kClose, {0.00f, 0.00f, 0.00f, 0.00f, 0.00f, 0.00f}},
    {ArchSegment::kMoveTo, {50.38f, 52.49f, 0.00f, 0.00f, 0.00f, 0.00f}},
    {ArchSegment::kLineTo, {42.94f, 40.40f, 0.00f, 0.00f, 0.00f, 0.00f}},
    {ArchSegment::kCurveTo, {42.32f, 39.32f, 41.15f, 38.73f, 39.95f, 38.73f}},
    {ArchSegment::kCurveTo, {38.75f, 38.73f, 37.58f, 39.44f, 36.94f, 40.50f}},
    {ArchSegment::kLineTo, {29.59f, 52.52f, 0.00f, 0.00f, 0.00f, 0.00f}},
    {ArchSegment::kCurveTo, {28.89f, 53.72f, 29.24f, 55.39f, 30.43f, 56.31f}},
    {ArchSegment::kCurveTo, {31.57f, 57.11f, 33.17f, 56.81f, 34.21f, 55.93f}},
    {ArchSegment::kCurveTo, {36.08f, 54.31f, 37.94f, 53.13f, 39.92f, 53.13f}},
    {ArchSegment::kCurveTo, {42.03f, 53.13f, 43.99f, 54.37f, 45.80f, 55.93f}},
    {ArchSegment::kCurveTo, {46.89f, 56.81f, 48.37f, 57.11f, 49.58f, 56.36f}},
    {ArchSegment::kCurveTo, {50.82f, 55.55f, 51.08f, 53.80f, 50.38f, 52.49f}},
    {ArchSegment::kClose, {0.00f, 0.00f, 0.00f, 0.00f, 0.00f, 0.00f}},
};
// The mark's own extent on that canvas.
constexpr float kArchMarkLeft = 8.68f;
constexpr float kArchMarkTop = 10.25f;
constexpr float kArchMarkWidth = 62.56f;
constexpr float kArchMarkHeight = 57.74f;
// clang-format on
