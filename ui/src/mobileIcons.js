// The phone layout's glyphs (docs/mockups/mobile): Tabler-weight strokes in
// currentColor, as static markup. Only ever set via innerHTML from these
// constants, never from data.

const svg = (d, { w = 24, h = 24, cls = "mi" } = {}) =>
  `<svg class="${cls}" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" aria-hidden="true" ` +
  `fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;

export const ICONS = {
  back: svg('<path d="M15 5l-7 7 7 7"/>'),
  chev: svg('<path d="M1.5 1.5l5 5-5 5"/>', { w: 8, h: 13, cls: "mi chev" }),
  down: svg('<path d="M6 9l6 6 6-6"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  x: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
  more: svg('<circle cx="5" cy="12" r="1.3" fill="currentColor"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/><circle cx="19" cy="12" r="1.3" fill="currentColor"/>'),
  search: svg('<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5L20 20"/>'),
  server: svg('<rect x="4" y="4" width="16" height="7" rx="2"/><rect x="4" y="13" width="16" height="7" rx="2"/><path d="M8 7.5h.01M8 16.5h.01"/>'),
  term: svg('<rect x="3" y="4.5" width="18" height="15" rx="3"/><path d="M7 9.5l3 2.5-3 2.5M12.5 15h4.5"/>'),
  folder: svg('<path d="M3.5 7.5a2 2 0 012-2h4l2 2h7a2 2 0 012 2v7.5a2 2 0 01-2 2h-13a2 2 0 01-2-2z"/>'),
  doc: svg('<path d="M7 3.5h7l4 4v12a1.5 1.5 0 01-1.5 1.5h-9.5a1.5 1.5 0 01-1.5-1.5v-14.5a1.5 1.5 0 011.5-1.5z"/><path d="M9 12h6M9 15.5h6"/>'),
  key: svg('<circle cx="8" cy="12" r="4"/><path d="M12 12h9M17 12v3.5M20 12v2.5"/>'),
  share: svg('<path d="M12 15V3.5M8 7.5l4-4 4 4M6 11v8.5h12V11"/>'),
  copy: svg('<rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 00-2-2H6a2 2 0 00-2 2v8a2 2 0 002 2h2"/>'),
  kbd: svg('<rect x="2.5" y="6" width="19" height="12" rx="2.5"/><path d="M6 10h.01M9.5 10h.01M13 10h.01M16.5 10h.01M7.5 14h9"/>'),
  kbdDown: svg('<rect x="2.5" y="3.5" width="19" height="11" rx="2.5"/><path d="M6 7.5h.01M9.5 7.5h.01M13 7.5h.01M16.5 7.5h.01M7.5 11h9M9 18l3 3 3-3"/>'),
  ret: svg('<path d="M19 5v6a3 3 0 01-3 3H6M9.5 10.5L6 14l3.5 3.5"/>'),
  pencil: svg('<path d="M15.5 4.5l4 4L9 19H5v-4z"/>'),
  trash: svg('<path d="M4 7h16M10 11v6M14 11v6M5 7l1 12a2 2 0 002 2h8a2 2 0 002-2l1-12M9 7V4h6v3"/>'),
  gear: svg('<path d="M19.875 6.27A2.23 2.23 0 0 1 21 8.218v7.284c0 .809-.443 1.555-1.158 1.948l-6.75 4.27a2.27 2.27 0 0 1-2.184 0l-6.75-4.27A2.23 2.23 0 0 1 3 15.502V8.217c0-.809.443-1.554 1.158-1.947l6.75-3.98a2.33 2.33 0 0 1 2.25 0l6.75 3.98z"/><path d="M9 12a3 3 0 1 0 6 0a3 3 0 1 0-6 0"/>'),
  branch: svg('<circle cx="7" cy="5.5" r="2"/><circle cx="7" cy="18.5" r="2"/><circle cx="17" cy="8" r="2"/><path d="M7 7.5v9M17 10c0 4-10 2-10 6.5"/>'),
  check: svg('<path d="M5 12l5 5l10 -10"/>'),
  minus: svg('<path d="M6 12h12"/>'),
  grip: svg('<path d="M5 8h14M5 12h14M5 16h14"/>'),
  sliders: svg('<path d="M4 6h8M16 6h4M14 4v4M4 12h2M10 12h10M8 10v4M4 18h11M19 18h1M17 16v4"/>'),
  undo: svg('<path d="M9 14l-4-4l4-4M5 10h11a4 4 0 1 1 0 8h-1"/>'),
  redo: svg('<path d="M15 14l4-4l-4-4M19 10h-11a4 4 0 1 0 0 8h1"/>'),
  shell: svg('<path d="M8 9l3 3l-3 3M13 15h3M3 6a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2z"/>'),
  code: svg('<path d="M7 8l-4 4l4 4M17 8l4 4l-4 4M14 4l-4 16"/>'),
  cmd: svg('<path d="M7 9a2 2 0 1 1 2 -2v10a2 2 0 1 1 -2 -2h10a2 2 0 1 1 -2 2v-10a2 2 0 1 1 2 2h-10"/>'),
  claude: '<svg class="mi" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 161" aria-hidden="true" fill="currentColor">' +
    '<path d="M223.979 63.79H256v33.087h-32v32.299h-15.861v31.157H192v-31.157h-15.861v31.157H160v-31.157H96v31.157H79.872v-31.157H64v31.157H47.861v-31.157H32v-32.31H0V63.8h32V.333h191.979zM64 63.79h15.872V33.42H64zm112.107 0H192V33.42h-15.893z"/></svg>',
  fileOpen: svg('<path d="M14 3v4a1 1 0 0 0 1 1h4M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2z"/>'),
};
