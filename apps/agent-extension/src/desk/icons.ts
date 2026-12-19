// Stroke icons share one optical size across sidebar, picker and keyboard rows.
const paths = {
  heading: 'M4 5v14M16 5v14M4 12h12M19 14h2l-2 5h3',
  bold: 'M6 4h7a4 4 0 0 1 0 8H6zM6 12h9a4 4 0 0 1 0 8H6z',
  italic: 'M10 4h10M4 20h10M15 4 9 20',
  bullets: 'M9 6h12M9 12h12M9 18h12M3 6h1M3 12h1M3 18h1',
  numbers: 'M10 7h11M10 17h11M3 4h1v6M2 10h4M2 15q1-2 3 0v1l-3 4h4',
  table: 'M3 4h18v16H3zM3 10h18M3 15h18M9 4v16M15 4v16',
  addRow: 'M3 3h18v7H3zM8 17h8M12 13v8',
  addColumn: 'M3 3h7v18H3zM13 12h8M17 8v8',
  removeRow: 'M3 3h18v7H3zM8 17h8',
  removeColumn: 'M3 3h7v18H3zM13 12h8',
  removeTable: 'M3 4h18v16H3zM9 9l6 6m0-6-6 6',
  stack: 'm3 7 9-4 9 4-9 4z M3 12l9 4 9-4 M3 17l9 4 9-4',
  history: 'M3 5v5h5M3 10a9 9 0 1 1 2 8M12 7v5l3 2',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3',
  trash: 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  duplicate: 'M9 8h10a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM3 15V5a2 2 0 0 1 2-2h10',
  rename: 'M4 16 16 4a2.8 2.8 0 0 1 4 4L8 20l-5 1zM14 6l4 4',
  image: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM3 17l5-5 4 4 4-5 5 6M9 8a.8.8 0 1 1-1.6 0 .8.8 0 1 1 1.6 0z',
  task: 'M20 11v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h10M9 11l3 3 9-10',
  quote: 'M4 6h6v7q0 5-6 6l4-7H4zM14 6h6v7q0 5-6 6l4-7h-4z',
  code: 'm7 7-5 5 5 5M17 7l5 5-5 5M14 4l-4 16',
  divider: 'M3 12h18',
  add: 'M5 12h14M12 5v14',
  park: 'M5 14h14',
  forward: 'm9 6 6 6-6 6',
  back: 'm15 6-6 6 6 6',
  little: 'M4 6h16a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z M6 12h5',
  split: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM12 4v16',
  stacked: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM3 12h18',
  terminal: 'M3 5h18v14H3z M7 9l3 3-3 3m6 0h4',
  widget: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 17.5h7m-3.5-3.5v7',
  more: 'M5 12a.8.8 0 1 0 1.6 0 .8.8 0 1 0-1.6 0M11.2 12a.8.8 0 1 0 1.6 0 .8.8 0 1 0-1.6 0M17.4 12a.8.8 0 1 0 1.6 0 .8.8 0 1 0-1.6 0',
  close: 'M6 6l12 12M18 6 6 18',
  folder: 'M3 7V5a1 1 0 0 1 1-1h5l2 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z M3 10h18',
  live: 'M5 17a1 1 0 1 1 0 2 1 1 0 1 1 0-2z M4 11a9 9 0 0 1 9 9M4 4a16 16 0 0 1 16 16',
  space: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0zM3 12h18M12 3q-8 9 0 18 8-9 0-18',
  enter: 'M20 5v10H4m6-6-6 6 6 6',
  blank: 'M5 3h14a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z M8 12h8m-4-4v8',
  note: 'M6 3h12a2 2 0 0 1 2 2v10l-6 6H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z M14 21v-4a2 2 0 0 1 2-2h4 M8 8h8m-8 4h5',
  chat: 'M21 11.5a9 8.5 0 0 1-9 8.5c-1.6 0-3-.3-4.2-.9L3 21l1.3-4.8A9 8.5 0 1 1 21 11.5Z',
  agent: 'm4 3 16 9-7 1-3 7z M17 3v4m-2-2h4',
  meeting: 'M3 10v4M7.5 6v12M12 3v18M16.5 7v10M21 10v4',
  routine: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0zM12 7v5l3 2',
  search: 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0zM15 15l6 6',
  tab: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM3 9h18',
  check: 'm5 12 4 4L19 6',
};
export type Icon = keyof typeof paths;
export function icon(kind: Icon) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', paths[kind]);
  svg.append(path);
  return svg;
}
