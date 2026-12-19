// The preview bars' icons, Little Aux's and Peek's. Lucide (ISC,
// vendor/aux-icons/LUCIDE-LICENSE.txt) on its 24-unit grid at Aux's 1.75
// stroke, from vendor/aux-icons.
// clang-format off
// Lucide search.
constexpr gfx::PathElement kQuickSearchIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 21.0f, 21.0f,
    gfx::LINE_TO, 16.66f, 16.66f,
    gfx::CIRCLE, 11.0f, 11.0f, 8.0f,
};
const gfx::VectorIconRep kQuickSearchIconReps[] = {{kQuickSearchIconPath}};
const gfx::VectorIcon kQuickSearchIcon(kQuickSearchIconReps, 1, "kAuxQuickSearchIcon");
// Lucide link.
constexpr gfx::PathElement kQuickLinkIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 10.0f, 13.0f,
    gfx::ARC_TO, 5.0f, 5.0f, 0.0f, 0.0f, 0.0f, 17.54f, 13.54f,
    gfx::LINE_TO, 20.54f, 10.54f,
    gfx::ARC_TO, 5.0f, 5.0f, 0.0f, 0.0f, 0.0f, 13.47f, 3.47f,
    gfx::LINE_TO, 11.75f, 5.18f,
    gfx::MOVE_TO, 14.0f, 11.0f,
    gfx::ARC_TO, 5.0f, 5.0f, 0.0f, 0.0f, 0.0f, 6.46f, 10.46f,
    gfx::LINE_TO, 3.46f, 13.46f,
    gfx::ARC_TO, 5.0f, 5.0f, 0.0f, 0.0f, 0.0f, 10.53f, 20.53f,
    gfx::LINE_TO, 12.24f, 18.82f,
};
const gfx::VectorIconRep kQuickLinkIconReps[] = {{kQuickLinkIconPath}};
const gfx::VectorIcon kQuickLinkIcon(kQuickLinkIconReps, 1, "kAuxQuickLinkIcon");
// Lucide chevron-down.
constexpr gfx::PathElement kQuickChevronIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 6.0f, 9.0f,
    gfx::LINE_TO, 12.0f, 15.0f,
    gfx::LINE_TO, 18.0f, 9.0f,
};
const gfx::VectorIconRep kQuickChevronIconReps[] = {{kQuickChevronIconPath}};
const gfx::VectorIcon kQuickChevronIcon(kQuickChevronIconReps, 1, "kAuxQuickChevronIcon");
// Lucide arrow-left.
constexpr gfx::PathElement kQuickBackIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::FLIPS_IN_RTL,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 12.0f, 19.0f,
    gfx::LINE_TO, 5.0f, 12.0f,
    gfx::LINE_TO, 12.0f, 5.0f,
    gfx::MOVE_TO, 19.0f, 12.0f,
    gfx::LINE_TO, 5.0f, 12.0f,
};
const gfx::VectorIconRep kQuickBackIconReps[] = {{kQuickBackIconPath}};
const gfx::VectorIcon kQuickBackIcon(kQuickBackIconReps, 1, "kAuxQuickBackIcon");
// Lucide x.
constexpr gfx::PathElement kQuickCloseIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 18.0f, 6.0f,
    gfx::LINE_TO, 6.0f, 18.0f,
    gfx::MOVE_TO, 6.0f, 6.0f,
    gfx::LINE_TO, 18.0f, 18.0f,
};
const gfx::VectorIconRep kQuickCloseIconReps[] = {{kQuickCloseIconPath}};
const gfx::VectorIcon kQuickCloseIcon(kQuickCloseIconReps, 1, "kAuxQuickCloseIcon");
// Lucide columns-2, as the + menu's Split (aux_new_menu_icons.inc).
constexpr gfx::PathElement kPeekSplitIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::ROUND_RECT, 3.0f, 3.0f, 18.0f, 18.0f, 2.0f,
    gfx::MOVE_TO, 12.0f, 3.0f,
    gfx::LINE_TO, 12.0f, 21.0f,
};
const gfx::VectorIconRep kPeekSplitIconReps[] = {{kPeekSplitIconPath}};
const gfx::VectorIcon kPeekSplitIcon(kPeekSplitIconReps, 1, "kAuxPeekSplitIcon");
// Lucide maximize-2.
constexpr gfx::PathElement kPeekExpandIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 15.0f, 3.0f,
    gfx::H_LINE_TO, 21.0f,
    gfx::V_LINE_TO, 9.0f,
    gfx::MOVE_TO, 21.0f, 3.0f,
    gfx::LINE_TO, 14.0f, 10.0f,
    gfx::MOVE_TO, 3.0f, 21.0f,
    gfx::LINE_TO, 10.0f, 14.0f,
    gfx::MOVE_TO, 9.0f, 21.0f,
    gfx::H_LINE_TO, 3.0f,
    gfx::V_LINE_TO, 15.0f,
};
const gfx::VectorIconRep kPeekExpandIconReps[] = {{kPeekExpandIconPath}};
const gfx::VectorIcon kPeekExpandIcon(kPeekExpandIconReps, 1, "kAuxPeekExpandIcon");
// clang-format on
