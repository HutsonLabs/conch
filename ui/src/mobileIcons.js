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

// ---- The redesign's glyphs (F3) ---------------------------------------------
//
// Every `.i-*` icon design/iphone/kit.css defines (and so every one a mockup
// page uses: ui/test/mobileIcons.test.js), keyed by its kit name ("dpad",
// "chevron-right"), drawn as kit.css draws it: 24 × 24, stroke 2, round caps,
// in currentColor. The kit's filled circles (add, remove, clear) cut their
// mark out with a mask whose id is the icon's own.

const kit = (d, name) =>
  `<svg class="mi ki ki-${name}" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true" ` +
  `fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const kitSolid = (d, name) =>
  `<svg class="mi ki ki-${name}" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true" ` +
  `fill="currentColor">${d}</svg>`;

export const KIT_ICONS = {
  "now": kit('<path d="M4 13.5 6.6 5.6A2 2 0 0 1 8.5 4.2h7a2 2 0 0 1 1.9 1.4L20 13.5V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/><path d="M4 13.5h4.5l1.2 2.5h4.6l1.2-2.5H20"/>', "now"),
  "projects": kit('<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2.2h7.5A2.5 2.5 0 0 1 21 9.7v7.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/>', "projects"),
  "settings": kit('<path d="M19.52 9.92L21.92 10.71L21.92 13.29L19.52 14.08L18.79 15.84L19.93 18.10L18.10 19.93L15.84 18.79L14.08 19.52L13.29 21.92L10.71 21.92L9.92 19.52L8.16 18.79L5.90 19.93L4.07 18.10L5.21 15.84L4.48 14.08L2.08 13.29L2.08 10.71L4.48 9.92L5.21 8.16L4.07 5.90L5.90 4.07L8.16 5.21L9.92 4.48L10.71 2.08L13.29 2.08L14.08 4.48L15.84 5.21L18.10 4.07L19.93 5.90L18.79 8.16Z"/><circle cx="12" cy="12" r="3"/>', "settings"),
  "search": kit('<g stroke-width="2.4"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m20 20-4.8-4.8"/></g>', "search"),
  "chevron-right": kit('<g stroke-width="2.6"><path d="m9 5 7 7-7 7"/></g>', "chevron-right"),
  "chevron-left": kit('<g stroke-width="2.6"><path d="m15 5-7 7 7 7"/></g>', "chevron-left"),
  "chevron-down": kit('<g stroke-width="2.6"><path d="m5 9 7 7 7-7"/></g>', "chevron-down"),
  "ellipsis": kit('<circle cx="5" cy="12" r="1.9" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.9" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.9" fill="currentColor" stroke="none"/>', "ellipsis"),
  "plus": kit('<g stroke-width="2.4"><path d="M12 5v14M5 12h14"/></g>', "plus"),
  "xmark": kit('<g stroke-width="2.4"><path d="M6 6l12 12M18 6 6 18"/></g>', "xmark"),
  "check": kit('<g stroke-width="2.6"><path d="m5 12.5 4.5 4.5L19 7"/></g>', "check"),
  "terminal": kit('<rect x="2.5" y="4" width="19" height="16" rx="3.5"/><path d="m7 9.5 3 2.5-3 2.5M12.5 15H17"/>', "terminal"),
  "server": kit('<rect x="3" y="3.5" width="18" height="7.5" rx="2.5"/><rect x="3" y="13" width="18" height="7.5" rx="2.5"/><path d="M7 7.25h.01M7 16.75h.01"/>', "server"),
  "branch": kit('<circle cx="6" cy="18" r="2.5"/><circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="7" r="2.5"/><path d="M6 8.5v7M18 9.5a7 7 0 0 1-7 7H8.5"/>', "branch"),
  "sparkle": kit('<path d="M12 3.5 13.9 9 19.5 11 13.9 13 12 18.5 10.1 13 4.5 11 10.1 9z" fill="currentColor"/><path d="M19 3v3.5M17.25 4.75h3.5" />', "sparkle"),
  "filter": kit('<path d="M4 7h16M7 12h10M10 17h4"/>', "filter"),
  "arrow-up": kit('<g stroke-width="2.4"><path d="M12 19V5M6 11l6-6 6 6"/></g>', "arrow-up"),
  "doc": kit('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>', "doc"),
  "diff": kit('<path d="M12 4v8M8 8h8M8 18h8"/>', "diff"),
  "play": kit('<path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/>', "play"),
  "keyboard": kit('<rect x="2.5" y="6" width="19" height="12" rx="2.5"/><path d="M6.5 10h.01M10 10h.01M13.5 10h.01M17 10h.01M8 14h8"/>', "keyboard"),
  "mic": kit('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>', "mic"),
  "refresh": kit('<path d="M20 11a8 8 0 0 0-14.3-4.3L4 9M4 4.5V9h4.5M4 13a8 8 0 0 0 14.3 4.3L20 15M20 19.5V15h-4.5"/>', "refresh"),
  "globe": kit('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>', "globe"),
  "lock": kit('<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>', "lock"),
  "bolt": kit('<path d="M13 2.5 4.5 13.5H11L10 21.5 19.5 10H13z" fill="currentColor"/>', "bolt"),
  "commit": kit('<circle cx="12" cy="12" r="3.6"/><path d="M3 12h5.4M15.6 12H21"/>', "commit"),
  "bubble": kit('<path d="M5.5 4h13A2.5 2.5 0 0 1 21 6.5v8a2.5 2.5 0 0 1-2.5 2.5H11l-5 4v-4h-.5A2.5 2.5 0 0 1 3 14.5v-8A2.5 2.5 0 0 1 5.5 4z"/><path d="M8 9h8M8 12.5h5"/>', "bubble"),
  "chevron-up": kit('<g stroke-width="2.6"><path d="m5 15 7-7 7 7"/></g>', "chevron-up"),
  "clock": kit('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>', "clock"),
  "key": kit('<circle cx="8" cy="15" r="4.5"/><path d="m11.2 11.8 8.3-8.3M16.5 6.5l2.5 2.5M14 9l2 2"/>', "key"),
  "clear": kitSolid('<mask id="m-clear"><rect width="24" height="24" fill="white"/><path d="m8.5 8.5 7 7m0-7-7 7" stroke="black" stroke-width="2.2" stroke-linecap="round"/></mask><circle cx="12" cy="12" r="10" mask="url(#m-clear)"/>', "clear"),
  "info": kit('<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.6h.01"/>', "info"),
  "palette": kit('<path d="M12 3a9 9 0 0 0 0 18c1.4 0 2-.9 2-1.8 0-1.3-1.1-1.6-1.1-2.8 0-1 .8-1.6 1.8-1.6H17a4 4 0 0 0 4-4C21 6.6 17 3 12 3z"/><circle cx="7.5" cy="11.5" r="1.2" fill="currentColor"/><circle cx="10.5" cy="7.5" r="1.2" fill="currentColor"/><circle cx="15.5" cy="8" r="1.2" fill="currentColor"/>', "palette"),
  "textsize": kit('<path d="M3 18 7.5 7 12 18M4.6 14.2h5.8M13.5 18l3.25-8 3.25 8M14.6 15.5h4.3"/>', "textsize"),
  "grip": kit('<path d="M4 8h16M4 12h16M4 16h16"/>', "grip"),
  "remove": kitSolid('<mask id="m-remove"><rect width="24" height="24" fill="white"/><path d="M7 12h10" stroke="black" stroke-width="2.4" stroke-linecap="round"/></mask><circle cx="12" cy="12" r="10" mask="url(#m-remove)"/>', "remove"),
  "add": kitSolid('<mask id="m-add"><rect width="24" height="24" fill="white"/><path d="M7 12h10M12 7v10" stroke="black" stroke-width="2.4" stroke-linecap="round"/></mask><circle cx="12" cy="12" r="10" mask="url(#m-add)"/>', "add"),
  "copy": kit('<rect x="8.5" y="8.5" width="12" height="12" rx="2.5"/><path d="M15.5 8.5V6a2.5 2.5 0 0 0-2.5-2.5H6A2.5 2.5 0 0 0 3.5 6v7A2.5 2.5 0 0 0 6 15.5h2.5"/>', "copy"),
  "share": kit('<path d="M12 14V3.5M8 7l4-4 4 4M8 10.5H6.5a2 2 0 0 0-2 2V19a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-6.5a2 2 0 0 0-2-2H16"/>', "share"),
  "shield": kit('<path d="M12 3 4.5 6v5.5c0 4.6 3.2 8.2 7.5 9.5 4.3-1.3 7.5-4.9 7.5-9.5V6z"/>', "shield"),
  "smile": kit('<circle cx="12" cy="12" r="9"/><path d="M8.5 14.5a4.5 4.5 0 0 0 7 0M9 9.5h.01M15 9.5h.01"/>', "smile"),
  "delete-left": kit('<path d="M9 5h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6-7z"/><path d="m11.5 9.5 5 5m0-5-5 5"/>', "delete-left"),
  "shift": kit('<path d="M12 4 4 12.5h4.5V20h7v-7.5H20z"/>', "shift"),
  "kbd-down": kit('<rect x="2.5" y="3.5" width="19" height="11" rx="2.5"/><path d="M6 7.5h.01M9.5 7.5h.01M13 7.5h.01M16.5 7.5h.01M7.5 11h9M9 18l3 3 3-3"/>', "kbd-down"),
  "return": kit('<path d="M19 5v6a3 3 0 0 1-3 3H6M9.5 10.5 6 14l3.5 3.5"/>', "return"),
  "sliders": kit('<path d="M4 6h8M16 6h4M14 4v4M4 12h2M10 12h10M8 10v4M4 18h11M19 18h1M17 16v4"/>', "sliders"),
  "pencil": kit('<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>', "pencil"),
  "text-cursor": kit('<path d="M9 4h1.5A1.5 1.5 0 0 1 12 5.5v13a1.5 1.5 0 0 1-1.5 1.5H9M15 4h-1.5A1.5 1.5 0 0 0 12 5.5v13a1.5 1.5 0 0 0 1.5 1.5H15M9.5 12h5"/>', "text-cursor"),
  "xmark-circle": kit('<circle cx="12" cy="12" r="9"/><path d="m9 9 6 6M15 9l-6 6"/>', "xmark-circle"),
  "record": kit('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4.5" fill="currentColor" stroke="none"/>', "record"),
  "dpad": kit('<path d="M9.5 3h5v6.5H21v5h-6.5V21h-5v-6.5H3v-5h6.5z"/><circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none"/>', "dpad"),
};

/// A kit glyph by its mockup name (`dpad` or `i-dpad`); "" for a name it
/// doesn't know, so data never reaches innerHTML.
export const kitIcon = (name) => {
  const k = String(name ?? "").replace(/^i-/, "");
  return Object.hasOwn(KIT_ICONS, k) ? KIT_ICONS[k] : "";
};
