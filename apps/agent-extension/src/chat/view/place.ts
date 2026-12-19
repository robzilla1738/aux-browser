
/** As much of the list as this reads and moves. */
export type List = {scrollTop: number; getBoundingClientRect(): {top: number}; querySelectorAll(selector: string): ArrayLike<Row>};
type Row = {isConnected: boolean; getBoundingClientRect(): {top: number; bottom: number}};
export type Place = {row: Row; offset: number};

/** A row's top in the list's content: where it is from the list's top, plus how far the list is scrolled. */
const offsetOf = (list: List, row: Row) => row.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;

/** The first row whose bottom is below the list's top edge, and its offset in the content. */
export function placeOf(list: List): Place | undefined {
  const edge = list.getBoundingClientRect().top;
  const rows = list.querySelectorAll('[data-turn] > *');
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    const box = row.getBoundingClientRect();
    if (box.bottom > edge) return {row, offset: box.top - edge + list.scrollTop};
  }
  return undefined;
}

/** How far to scroll so the row stays where it was in view: as far as the content above it grew. A scroll since the
 * place was taken moved the view, not the row, so it asks for nothing. */
export const shiftFor = (list: List, place: Place | undefined): number => (place?.row.isConnected ? offsetOf(list, place.row) - place.offset : 0);
