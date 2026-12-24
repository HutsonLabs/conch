"""Writes the Conch app icons as Icon Composer documents.

Glyph: the outline path (path7-1) of design/conch.svg with its group transform
baked in, centred on a 1024pt canvas. Each variant (the Repos app's colour set,
VARIANTS): a gradient background, the glyph as a flat layer (as Repos': no
glass, specular, translucency or shadow), a Dark appearance with a near-black ground and the
glyph in the variant's dark ink, and a white glyph for Clear and Tinted.
  python3 -I scripts/conch-icons.py   # writes src-tauri/icons/conch

Also the flat drawings of the default (Midnight) for everywhere Icon Composer
doesn't reach, in src-tauri/icons/conch/masters/ (scripts/render-app-icons.sh
turns them into PNGs): the tile on Apple's grid (Linux, Windows), the ground
alone and the glyph alone (Android's adaptive layers), and the full-bleed
square (maskable web icons); and the web UI's ui/favicon.svg and
ui/icons/icon-full.svg.
"""
import json, re, sys, os, shutil

D = ("m 26.755954,5.4709432 c 0.316512,3.021141 2.72543,5.8382498 5.799865,6.2334898 6.385372,0.173861 7.085873,-6.7791178 4.515542,-9.0893581 C 43.858569,-6.8994718 25.467524,-5.24291 26.755954,5.4709432 Z m 8.975513,-3.3203984 c -1.774433,-1.1105909 -5.611733,-0.4389729 -5.531789,3.1705714 -0.03534,1.741659 1.402976,3.357385 3.146306,3.491282 1.77294,0.212351 3.557248,-1.136085 3.805277,-2.911478 0.109272,0.181677 0.06929,1.230246 -0.158756,1.72063 -0.727502,1.8490031 -2.926897,3.0694448 -4.869472,2.4728848 -2.603081,-0.7657008 -4.277682,-3.6298718 -3.895432,-6.2809798 0.947792,-7.4531179 12.558872,-7.1525877 7.503866,-1.6629104 z m -1.306005,1.3444414 c 1.143639,0.40224 1.623915,1.93348 0.9257,2.921576 -0.641141,1.06747 -2.298525,1.188822 -3.108806,0.253616 -0.899013,-0.902833 -0.572242,-2.595594 0.584293,-3.116703 0.493198,-0.245562 1.088656,-0.264696 1.598813,-0.058489 z")
TX, TY = -20.63545, 7.9645055
CANVAS, SHARE = 1024, 0.60   # glyph's longer side as a share of the canvas

def subpaths(d):
    """Absolute cubic segments of the path: [[(p0,c1,c2,p3), ...], ...]."""
    toks = re.findall(r"[MmCcZz]|-?[\d.]+(?:e-?\d+)?", d)
    i, cmd, cur, start, out = 0, None, (0, 0), (0, 0), []
    while i < len(toks):
        t = toks[i]
        if t in "MmCcZz":
            cmd = t; i += 1
            if t in "Zz":
                cur = start; continue
        n = lambda k: float(toks[i + k])
        if cmd in "Mm":
            x, y = n(0), n(1); i += 2
            cur = (cur[0] + x, cur[1] + y) if cmd == "m" else (x, y)
            start = cur; out.append([])
            cmd = "c" if cmd == "m" else "C"   # implicit continuation
        else:
            pts = [(n(0), n(1)), (n(2), n(3)), (n(4), n(5))]; i += 6
            if cmd == "c":
                pts = [(cur[0] + a, cur[1] + b) for a, b in pts]
            out[-1].append((cur, *pts)); cur = pts[2]
    return out

def bbox(segs):
    xs, ys = [], []
    for sp in segs:
        for p0, c1, c2, p3 in sp:
            for k in range(41):
                t = k / 40; u = 1 - t
                xs.append(u**3*p0[0] + 3*u*u*t*c1[0] + 3*u*t*t*c2[0] + t**3*p3[0])
                ys.append(u**3*p0[1] + 3*u*u*t*c1[1] + 3*u*t*t*c2[1] + t**3*p3[1])
    return min(xs), min(ys), max(xs), max(ys)

segs = subpaths(D)
x0, y0, x1, y1 = bbox(segs)
x0, x1, y0, y1 = x0 + TX, x1 + TX, y0 + TY, y1 + TY
s = CANVAS * SHARE / max(x1 - x0, y1 - y0)
ox = CANVAS / 2 - s * (x0 + x1) / 2
oy = CANVAS / 2 - s * (y0 + y1) / 2

def f(v): return f"{v:.3f}".rstrip("0").rstrip(".")
def lifted_d():
    """The path in canvas coordinates: transform baked in, all absolute."""
    parts = []
    for sp in segs:
        p = lambda q: f"{f(s*(q[0]+TX)+ox)},{f(s*(q[1]+TY)+oy)}"
        parts.append("M" + p(sp[0][0]) + "".join("C" + " ".join(p(q) for q in seg[1:]) for seg in sp) + "Z")
    return "".join(parts)
GLYPH_D = lifted_d()

def hexc(h):
    h = h.lstrip("#"); return [int(h[k:k+2], 16) / 255 for k in (0, 2, 4)]
def srgb(h): return "srgb:" + ",".join(f"{c:.5f}" for c in hexc(h)) + ",1.00000"

def glyph_svg(ink):
    if isinstance(ink, str):
        return f'<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024"><path fill="{ink}" d="{GLYPH_D}"/></svg>\n'
    stops = "".join(f'<stop offset="{k/(len(ink)-1):.3f}" stop-color="{c}"/>' for k, c in enumerate(ink))
    g = f'<linearGradient id="g" gradientUnits="userSpaceOnUse" x1="{f(ox+s*(x0))}" y1="{f(oy+s*y0)}" x2="{f(ox+s*x1)}" y2="{f(oy+s*y1)}">{stops}</linearGradient>'
    # bbox-relative corner to corner, in canvas units
    g = g.replace(f'x1="{f(ox+s*(x0))}"', f'x1="{f(s*(x0)+ox)}"')
    return f'<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024"><defs>{g}</defs><path fill="url(#g)" d="{GLYPH_D}"/></svg>\n'

def grad(stops, top=0.0, bottom=0.85):
    return {"linear-gradient": [srgb(c) for c in stops],
            "orientation": {"start": {"x": 0.5, "y": top}, "stop": {"x": 0.5, "y": bottom}}}

DARK_BG = grad(["#2a2a2e", "#0a0a0b"], 0.0, 0.9)

# id, name, background stops, glyph ink, dark glyph ink: the Repos app's
# seventeen colour variants, in its order (~/code/repos/"design system"/
# tools/gomboc-appicons.py, which began as this set: Terminal and Mist dropped,
# Abyss recoloured as Lilac, Pearl renamed Rose, Ink's Default graphite on
# white, Driftwood's brown on amber, Lagoon's, Shallows', Pine's and Clay's
# Dark glyphs in their own ground's gradient, and Ember, Pine, Sky, Lemon,
# Clay, Bubble Gum and Polar new). A solid ground is two equal stops.
VARIANTS = [
    ("ink", "Ink", ["#f4f4f5", "#f4f4f5"], ["#2b2b30", "#0c0c0e"], "#f2f2f4"),
    ("midnight", "Midnight", ["#1e3a8a", "#0b1530"], "#ffb4a2", ["#ffd0bf", "#ff7a62"]),
    ("lagoon", "Lagoon", ["#14958a", "#053b3b"], "#f6e2bd", ["#14958a", "#053b3b"]),
    ("sunset", "Sunset", ["#ff9a62", "#c2346b"], "#ffffff", ["#ffb36b", "#ff6a5b", "#e0457e"]),
    ("shallows", "Shallows", ["#7fe3f2", "#1f8fc4"], "#ffffff", ["#7fe3f2", "#1f8fc4"]),
    ("lilac", "Lilac", ["#ece2ff", "#b7a2ee"], "#33135c", ["#ddd0ff", "#9479ec"]),
    ("rose", "Rose", ["#fffaf0", "#efe0c4"], "#8b0909", ["#ff6b5a", "#b3150f"]),
    ("coral", "Coral", ["#ffb19a", "#ff6f8a"], "#1b1f4a", ["#ffc2ae", "#ff6f8a"]),
    ("kelp", "Kelp", ["#c9f0a0", "#5fbf8f"], "#0f3b2b", ["#c9f0a0", "#5fbf8f"]),
    ("driftwood", "Driftwood", ["#ffbf5e", "#ffbf5e"], ["#5a3a22", "#24160d"], ["#ffe08a", "#ff9e3d"]),
    ("ember", "Ember", ["#c8323a", "#6e0f1f"], "#ffe3c4", ["#ffc46b", "#e83a2a"]),
    ("pine", "Pine", ["#1f5b3f", "#0b2a1d"], "#f2c94c", ["#1f5b3f", "#0b2a1d"]),
    ("sky", "Sky", ["#dff1ff", "#8fc4f2"], "#14325c", ["#bfe3ff", "#5aa6ec"]),
    ("lemon", "Lemon", ["#fff36b", "#f5d016"], "#26351a", ["#fff36b", "#f2c80c"]),
    ("clay", "Clay", ["#d77a50", "#8f3a1d"], "#fff3e6", ["#d77a50", "#8f3a1d"]),
    ("bubblegum", "Bubble Gum", ["#ff4fb0", "#c0127e"], "#ffffff", ["#ff8ccf", "#e0218f"]),
    ("polar", "Polar", ["#3b6dff", "#1534c2"], "#ffffff", ["#6f9bff", "#2a55f0"]),
]

DEFAULT = "midnight"
TILE, TILE_AT, TILE_R = 824, 100, 185   # Apple's grid: the tile, its inset, its corner

def flat_svg(bg, ink, *, tile=True, ground=True, glyph=True, glyph_scale=1.0, size=1024, inset=TILE_AT, radius=TILE_R):
    """A flat drawing on a 1024 canvas: the variant's gradient ground (as its
    .icon has it: top to 85% down) and its glyph, without Icon Composer's
    glass. tile: a rounded tile inset on the canvas; else full-bleed."""
    side = size - 2 * inset if tile else size
    at = inset if tile else 0
    stops = "".join(f'<stop offset="{k/(len(bg)-1):.3f}" stop-color="{c}"/>' for k, c in enumerate(bg))
    defs = f'<linearGradient id="bg" gradientUnits="userSpaceOnUse" x1="0" y1="{at}" x2="0" y2="{f(at + side*0.85)}">{stops}</linearGradient>'
    body = ""
    if ground:
        r = f' rx="{f(radius * side / TILE)}"' if tile else ""
        body += f'<rect x="{at}" y="{at}" width="{side}" height="{side}"{r} fill="url(#bg)"/>'
    if glyph:
        inner = re.search(r"<svg[^>]*>(.*)</svg>", glyph_svg(ink), re.S).group(1).replace('id="g"', 'id="ink"').replace("url(#g)", "url(#ink)")
        k = side / CANVAS * glyph_scale
        off = at + (side - CANVAS * k) / 2
        body += f'<g transform="translate({f(off)} {f(off)}) scale({f(k)})">{inner}</g>'
    return f'<svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{size}" viewBox="0 0 {size} {size}"><defs>{defs}</defs>{body}</svg>\n'

POS = {"scale": 1, "translation-in-points": [0, 0]}
MONO = "#ffffff"     # the one symbol every icon shows in Clear and Tinted (as Repos')
def layer(name, image, shown):
    """A flat layer shown only in the appearances named in shown (of
    "light", "dark", "tinted"; Clear is drawn from the tinted appearance).
    Tinted gets a plain white glyph: macOS makes the Clear and Tinted symbols
    from the brightness of that appearance's layers, so a coloured ink there
    (Lagoon's and Pine's dark teal and green, Rose's red) would give every
    icon a different grey, or none."""
    return {"name": name, "image-name": image, "glass": False, "position": POS,
            "hidden-specializations": [{"value": "light" not in shown},
                                       {"appearance": "dark", "value": "dark" not in shown},
                                       {"appearance": "tinted", "value": "tinted" not in shown}]}

def document(bg, ink, dark_ink):
    return {
        "fill-specializations": [{"value": grad(bg)}, {"appearance": "dark", "value": DARK_BG}],
        "groups": [{
            "layers": [layer("glyph", "glyph.svg", {"light"}), layer("glyph-dark", "glyph-dark.svg", {"dark"}),
                       layer("glyph-mono", "glyph-mono.svg", {"tinted"})],
            "position": POS,
            "shadow": {"kind": "none", "opacity": 0},
            "translucency": {"enabled": False, "value": 0},
            "specular": False,
        }],
        "supported-platforms": {"circles": ["watchOS"], "squares": "shared"},
    }

if __name__ == "__main__":
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src-tauri", "icons", "conch")
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, "conch-outline.svg"), "w") as fh:
        fh.write(glyph_svg("#000"))
    ids = {v[0] for v in VARIANTS}
    for name in os.listdir(out):   # documents of icons no longer offered
        if name.endswith(".icon") and name[:-5] not in ids:
            shutil.rmtree(os.path.join(out, name))
    meta = []
    for k, (vid, name, bg, ink, dark) in enumerate(VARIANTS):
        doc = os.path.join(out, f"{vid}.icon")
        shutil.rmtree(doc, ignore_errors=True)
        os.makedirs(os.path.join(doc, "Assets"))
        with open(os.path.join(doc, "Assets", "glyph.svg"), "w") as fh: fh.write(glyph_svg(ink))
        with open(os.path.join(doc, "Assets", "glyph-dark.svg"), "w") as fh: fh.write(glyph_svg(dark))
        with open(os.path.join(doc, "Assets", "glyph-mono.svg"), "w") as fh: fh.write(glyph_svg(MONO))
        with open(os.path.join(doc, "icon.json"), "w") as fh: json.dump(document(bg, ink, dark), fh, indent=2)
        meta.append({"id": vid, "name": name, "ground": bg, "ink": ink})
    with open(os.path.join(out, "variants.json"), "w") as fh: json.dump(meta, fh, indent=2)
    # The default's flat drawings (see the docstring).
    root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
    _, _, bg, ink, _ = next(v for v in VARIANTS if v[0] == DEFAULT)
    masters = os.path.join(out, "masters")
    os.makedirs(masters, exist_ok=True)
    flats = {
        os.path.join(masters, f"{DEFAULT}-flat.svg"): flat_svg(bg, ink),
        os.path.join(masters, f"{DEFAULT}-ground.svg"): flat_svg(bg, ink, tile=False, glyph=False),
        # Android's foreground layer: the glyph inside the adaptive icon's
        # safe circle (66 of 108).
        os.path.join(masters, f"{DEFAULT}-glyph.svg"): flat_svg(bg, ink, tile=False, ground=False, glyph_scale=0.8),
        # Maskable: full-bleed, the glyph inside the safe circle (80%).
        os.path.join(root, "ui", "icons", "icon-full.svg"): flat_svg(bg, ink, tile=False, glyph_scale=0.8, size=512),
        # The browser tab's icon: the tile nearly to the edge, so it reads at 16px.
        os.path.join(root, "ui", "favicon.svg"): flat_svg(bg, ink, size=64, inset=2, radius=TILE_R * 1.1),
    }
    for path, svg in flats.items():
        if os.path.isdir(os.path.dirname(path)):
            with open(path, "w") as fh: fh.write(svg)
    print(f"bbox {x0:.3f},{y0:.3f} {x1-x0:.3f}x{y1-y0:.3f}; {len(VARIANTS)} documents in {out}")
