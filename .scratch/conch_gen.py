import math, sys

def spiral(cx, cy, a, b, t0, t1, n=160, rot=0):
    pts = []
    for i in range(n + 1):
        t = t0 + (t1 - t0) * i / n
        r = a * math.exp(b * t)
        pts.append((cx + r * math.cos(t + rot), cy + r * math.sin(t + rot)))
    return "M" + " L".join(f"{x:.1f} {y:.1f}" for x, y in pts)

def sp(cx, cy, a, b, t):
    r = a * math.exp(b * t)
    return cx + r * math.cos(t), cy + r * math.sin(t)

SIL = "M38 10 C30 20 20 32 20 45 C20 61 36 77 50 91 C54 85 58 79 64 73 C76 63 87 51 83 40 C79 34 71 32 63 30 C55 22 46 14 38 10 Z"
WH = '<path d="M30 21 C37 24 44 22 49 18"/><path d="M24 32 C35 36 48 33 58 28"/><path d="M21 44 C36 49 54 45 70 36"/>'
K = 'fill="none" stroke-linecap="round" stroke-linejoin="round"'
S = K + ' stroke="currentColor"'

septa = ""
for i in range(6):
    t = 2 * math.pi + i * 1.05
    x1, y1 = sp(50, 50, 3.6, 0.19, t - 2 * math.pi)
    x2, y2 = sp(50, 50, 3.6, 0.19, t)
    septa += f'<path d="M{x1:.1f} {y1:.1f} L{x2:.1f} {y2:.1f}" {S} stroke-width="3.5"/>'

icons = [
    ("Whorl", "One heavy logarithmic spiral, the conch's growth curve. Simplest; reads at 16 px.",
     f'<path d="{spiral(50, 50, 2.4, 0.21, 0, 4.3 * math.pi)}" {S} stroke-width="9"/>'),
    ("Silhouette", "Filled queen-conch profile with the spire whorls cut out. The literal mark.",
     f'<path d="{SIL}" fill="currentColor"/><g {K} stroke="var(--bg)" stroke-width="5">{WH}</g>'),
    ("Prompt shell", "Outlined conch with a >_ prompt in the body. Says 'terminal' outright.",
     f'<path d="{SIL}" {S} stroke-width="5"/><path d="M36 50 L46 58 L36 66" {S} stroke-width="5.5"/><path d="M51 68 L62 68" {S} stroke-width="5.5"/>'),
    ("Spire stack", "Prompt chevrons stacked and shrinking into a spire. Shell and command at once.",
     "".join(f'<path d="M{50 - w} {y + w * 0.45:.1f} L50 {y} L{50 + w} {y + w * 0.45:.1f}" {S} stroke-width="7"/>'
             for w, y in [(34, 62), (26, 46), (18, 32), (10, 20)]) + '<circle cx="50" cy="11" r="4" fill="currentColor"/>'),
    ("Call", "The conch blown as a horn, with sound arcs. The shell that summons agents.",
     f'<g transform="translate(-4 6) rotate(-58 50 50) scale(.8) translate(12 12)"><path d="{SIL}" fill="currentColor"/><g {K} stroke="var(--bg)" stroke-width="6">{WH}</g></g>'
     f'<g {S} stroke-width="5"><path d="M76 38 Q84 50 76 62"/><path d="M85 29 Q97 50 85 71"/></g>'),
    ("Chambers", "A cut section: spiral wall plus septa, like held sessions growing outward.",
     f'<path d="{spiral(50, 50, 3.6, 0.19, 0, 4 * math.pi)}" {S} stroke-width="5"/>' + septa),
    ("C-coil", "A letter C whose inner end curls into a whorl. A monogram.",
     f'<path d="M76 30 A32 32 0 1 0 76 70" {S} stroke-width="9"/><path d="{spiral(50, 50, 3, 0.24, 0, 2.6 * math.pi, rot=math.pi * 0.15)}" {S} stroke-width="7"/>'),
    ("Lip", "Abstract flared aperture: one sweeping lip and the slit. Quiet, premium.",
     f'<path d="M30 12 Q88 16 82 58 Q78 86 44 90 Q58 58 30 12 Z" fill="currentColor"/><path d="M42 30 Q62 52 54 80" {K} stroke="var(--bg)" stroke-width="6"/>'),
    ("Tiers", "Rounded bars tapering upward, each nudged left: panes stacked into a shell.",
     "".join(f'<rect x="{50 - w / 2 - o}" y="{y}" width="{w}" height="10" rx="5" fill="currentColor"/>'
             for w, y, o in [(64, 72, 0), (50, 58, 3), (36, 44, 6), (22, 30, 9)]) + '<circle cx="38" cy="21" r="4.5" fill="currentColor"/>'),
    ("Caret curl", "A > prompt whose lower arm curls into a whorl, plus the cursor. Motion and typing.",
     f'<path d="M30 20 L58 44 L34 66 C26 74 30 86 42 84 C52 82 52 70 44 70" {S} stroke-width="9"/><path d="M64 76 L80 76" {S} stroke-width="9"/>'),
]

def svg(g, sz):
    return (f'<svg viewBox="0 0 100 100" width="{sz}" height="{sz}"><rect width="100" height="100" rx="22.4" fill="var(--bg)"/>'
            f'<g transform="translate(14 14) scale(.72)">{g}</g></svg>')

cards = []
for i, (name, desc, g) in enumerate(icons, 1):
    rows = "".join(f'<div class="v {t}">' + "".join(svg(g, s) for s in (160, 64, 32, 16)) + "</div>" for t in ("dk", "lt", "tn"))
    cards.append(f"<div class=card><h3>{i}. {name}</h3><p>{desc}</p>{rows}</div>")

html = f"""<!doctype html><meta charset=utf-8><title>Conch: monotone app icon options</title><style>
body{{font:14px -apple-system,system-ui,sans-serif;margin:28px;background:#ececee;color:#18181b}}
.grid{{display:grid;grid-template-columns:repeat(auto-fill,minmax(420px,1fr));gap:14px}}
.card{{background:#fff;border-radius:12px;padding:14px}}h3{{margin:0}}p{{margin:4px 0 10px;color:#52525b}}
.v{{display:flex;align-items:flex-end;gap:10px;margin-top:8px}}
.dk{{--bg:#111113;color:#f4f4f5}}.lt{{--bg:#fafafa;color:#111113}}.tn{{--bg:#1c3d5a;color:#e8f1f8}}
.lt svg{{filter:drop-shadow(0 0 1px #0004)}}</style>
<h1>Conch: 10 monotone app icon options</h1><p>One ink color per tile. Rows: dark, light, tinted. Sizes 160 / 64 / 32 / 16 px.</p>
<div class=grid>{"".join(cards)}</div>"""
open(sys.argv[1], "w").write(html)

if len(sys.argv) > 2:
    tiles = "".join(f'<div class=dk style="display:inline-block;margin:6px;text-align:center">{svg(g,220)}<br>{svg(g,16)} {svg(g,32)}<br>{i}</div>' for i,(n,d,g) in enumerate(icons,1))
    open(sys.argv[2], "w").write(f"<style>.dk{{--bg:#111113;color:#f4f4f5}}body{{background:#888;margin:4px;font:14px sans-serif}}</style>{tiles}")
