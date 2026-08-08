// Regenerates catppuccin-mocha.itermcolors from the official hex palette —
// run with `bun ui/test/fixtures/gen-itermcolors.js` if the fixture ever
// needs rebuilding. Kept so the fixture is reproducibly "real format".
const colors = {
  "Ansi 0 Color": "45475a", "Ansi 1 Color": "f38ba8", "Ansi 2 Color": "a6e3a1",
  "Ansi 3 Color": "f9e2af", "Ansi 4 Color": "89b4fa", "Ansi 5 Color": "f5c2e7",
  "Ansi 6 Color": "94e2d5", "Ansi 7 Color": "bac2de", "Ansi 8 Color": "585b70",
  "Ansi 9 Color": "f38ba8", "Ansi 10 Color": "a6e3a1", "Ansi 11 Color": "f9e2af",
  "Ansi 12 Color": "89b4fa", "Ansi 13 Color": "f5c2e7", "Ansi 14 Color": "94e2d5",
  "Ansi 15 Color": "a6adc8",
  "Background Color": "1e1e2e", "Foreground Color": "cdd6f4",
  "Cursor Color": "f5e0dc", "Cursor Text Color": "1e1e2e",
  "Selection Color": "585b70", "Selected Text Color": "cdd6f4",
};

const comp = (hex, i) => (parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(17);
let body = "";
for (const [name, hex] of Object.entries(colors)) {
  body += `\t<key>${name}</key>
\t<dict>
\t\t<key>Alpha Component</key>
\t\t<real>1</real>
\t\t<key>Blue Component</key>
\t\t<real>${comp(hex, 4)}</real>
\t\t<key>Color Space</key>
\t\t<string>sRGB</string>
\t\t<key>Green Component</key>
\t\t<real>${comp(hex, 2)}</real>
\t\t<key>Red Component</key>
\t\t<real>${comp(hex, 0)}</real>
\t</dict>
`;
}

const doc = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${body}</dict>
</plist>
`;

await Bun.write(new URL("catppuccin-mocha.itermcolors", import.meta.url).pathname, doc);
console.log("wrote catppuccin-mocha.itermcolors");
