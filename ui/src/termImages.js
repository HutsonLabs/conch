// Inline images in the terminal — the pure half. terminals.js loads
// @xterm/addon-image (vendor/xterm/addon-image.js) into every pane with these
// options, and sends ptyPixels() with each pty_resize; the numbers are pinned
// in ui/test/termImages.test.js.
//
// What the addon speaks: sixel (DCS q — chafa, timg, img2sixel, matplotlib's
// sixel backends, yazi) and iTerm2's inline images (OSC 1337 File= — imgcat
// and the tools that copied it). Not the Kitty graphics protocol: the addon
// has no parser for it.
//
// Through tmux (term.hut's persistent shells), sixel is the protocol that
// works properly: tmux ≥ 3.4 built with sixel (Homebrew's is) learns from our
// DA1 reply that the outer terminal draws sixel, keeps the image in the pane
// and redraws it on a reattach. That only holds while the PTY reports its
// pixel size — see ptyPixels. OSC 1337 crosses tmux only wrapped in its
// passthrough (ESC P tmux; …), which imgcat does on its own; tmux then knows
// nothing about the image, so it is gone on the next redraw and text that
// tmux puts after it can land on top of it.

/// Largest single image the decoders will build, in pixels: 2^23, a 4096 x
/// 2048 canvas, which is a full-resolution 16" Retina screenshot (3456 x
/// 2234) with room to spare. Anything bigger is dropped whole, no cursor
/// move, no placeholder — the addon's own rule. The addon default is 2^24.
export const IMAGE_PIXEL_LIMIT = 2 ** 23;

/// Image memory per terminal, in MB (the addon stores RGBA, 4 bytes a pixel).
/// The oldest image is evicted first and leaves a placeholder in the
/// scrollback. Set to exactly one largest-allowed image, so whatever the
/// decoder accepts can be kept, while a dozen shells that each `cat` a big
/// PNG cost the webview at most a dozen of these — not the default 128 MB
/// apiece.
export const IMAGE_STORAGE_MB = (IMAGE_PIXEL_LIMIT * 4) / 2 ** 20;

/// Options for `new ImageAddon(...)`. The protocol limits beyond the two caps
/// are the addon's defaults, spelled out so a re-vendor can't move them
/// silently. enableSizeReports turns on xterm's answers to CSI 14/16/18 t
/// (window and cell size in pixels), which is how an image tool sizes its
/// output when it can't read them off the PTY.
export function imageAddonOptions() {
  return {
    enableSizeReports: true,
    pixelLimit: IMAGE_PIXEL_LIMIT,
    storageLimit: IMAGE_STORAGE_MB,
    showPlaceholder: true,
    sixelSupport: true,
    sixelScrolling: true,
    sixelPaletteLimit: 256,
    sixelSizeLimit: 25_000_000,
    iipSupport: true,
    iipSizeLimit: 20_000_000,
  };
}

/// The PTY's pixel size (ws_xpixel / ws_ypixel) for a grid of cols x rows
/// cells of `cell` CSS px — the same numbers xterm answers CSI 14 t with, so
/// a program that reads one and asks for the other gets one story.
///
/// It matters most under tmux. A tmux client whose PTY says 0 x 0 assumes
/// 16 x 32 px cells, so it rescales every sixel from that guess to the real
/// cell size (a 64 px wide image arrives 36 px wide at 9 px cells). And it
/// reads the size once, as it attaches — a later resize that leaves the
/// cells alone doesn't correct it — so pty_spawn carries this as well as
/// pty_resize. (Probed against tmux 3.7c, term.hut's own attach sequence.)
///
/// An unknown or nonsensical cell size gives 0 x 0, which is what the PTY
/// said before anyone asked — never a wrong number. Clamped to the winsize's
/// u16 fields.
export function ptyPixels(cols, rows, cell) {
  const w = Number(cell?.width);
  const h = Number(cell?.height);
  if (!(w > 0 && h > 0 && cols > 0 && rows > 0)) return { pxWidth: 0, pxHeight: 0 };
  const clamp = (n) => Math.min(0xffff, Math.round(n));
  return { pxWidth: clamp(cols * w), pxHeight: clamp(rows * h) };
}
