/* kit trace client: pin comments on a page for an agent to act on (dev only; never deployed).
 * `kit trace` injects this into every HTML page it serves. C (or the Comment pill: a round
 * speech-bubble button at the top centre, faded until hovered, amber while on, its label and
 * counts in its title) turns commenting on: the element under the pointer is outlined and labelled with its path (section ›
 * block › element). Click it, write, ⌘↵ to save, Esc to cancel; while writing, ⌥↑ picks the
 * parent element and ⌥↓ goes back. Each comment carries the element (selector, tag, id, classes,
 * text, path, rect) so an agent can find it in the code. Pins are numbered: yellow
 * while open, ringed blue while an agent has claimed it, green once done (with the agent's note). Hover a pin to read it, mark it done,
 * reopen or delete it.
 *
 * A pin is stored per page (path + hash) and per view, at a fraction of the root element's box,
 * and is drawn on its element again while the element's selector still finds it.
 * A page with its own frames says which element and view the pins belong to:
 *   window.devkitTrace = { view: () => 'tv', root: () => document.querySelector('.screen'), page: () => '/x' }
 * Put [data-devkit-trace-pill] in a toolbar to host the pill there (just the circle, no fade)
 * instead of floating. Pages
 * reload themselves when a served file changes (unless a comment is being written).
 *
 * Same-origin frames get the client too (every served page does), so a pin can land inside
 * them, but only the top page shows the pill: a frame follows the top page's on/off, and C in
 * a frame toggles the whole page. */
(() => {
  if (window.__devkitTraceLoaded) return;
  window.__devkitTraceLoaded = true;
  const API = '/__trace';
  const cfg = () => window.devkitTrace || {};
  const view = () => String(cfg().view?.() ?? '');
  const page = () => String(cfg().page?.() ?? location.pathname + location.hash);
  const rootEl = () => cfg().root?.() || document.documentElement;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // SF Symbols-style glyphs (speech bubble, checkmark), never emoji.
  const BUBBLE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v9a1.5 1.5 0 0 1-1.5 1.5H10l-4.5 4v-4h0A1.5 1.5 0 0 1 4 14.5z"/></svg>';
  const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" d="M5 12.8l4.4 4.4L19 7.4"/></svg>';

  // The top page when this is a same-origin frame that runs the client too, else null.
  const top_ = (() => { try { return window !== top && top.__devkitTraceLoaded && top; } catch { return null; } })() || null;
  let on = !!top_?.__devkitTraceOn?.(), comments = [], ver = null;
  window.__devkitTraceOn = () => on;
  window.__devkitTraceSet = (state) => toggle(state, true);
  const layer = document.createElement('div');
  layer.id = 'devkit-trace';
  const pill = document.createElement('button');
  pill.className = 'dkt-pill';
  pill.type = 'button';
  pill.innerHTML = BUBBLE;
  pill.title = 'Comment (C)';
  pill.setAttribute('aria-label', pill.title);
  // The element under the pointer (dashed) or being commented on (solid), and its path.
  const hoverBox = document.createElement('div');
  hoverBox.className = 'dkt-hover';
  const hoverLabel = document.createElement('div');
  hoverLabel.className = 'dkt-label';
  hoverBox.hidden = hoverLabel.hidden = true;
  layer.append(hoverBox, hoverLabel);
  let hovered = null, picked = null;

  function mount() {
    document.body.appendChild(layer);
    document.documentElement.classList.toggle('dkt-on', on);
    if (top_) return draw();
    const host = document.querySelector('[data-devkit-trace-pill]');
    pill.classList.toggle('dkt-docked', !!host);
    (host || layer).appendChild(pill);
    pill.onclick = (e) => { e.stopPropagation(); toggle(); };
    draw();
  }

  // From a frame, the top page decides (and tells every frame); a page passes it down its frames.
  function toggle(state = !on, fromParent = false) {
    if (top_ && !fromParent && top_.__devkitTraceSet) return top_.__devkitTraceSet(state);
    on = state;
    for (const f of document.querySelectorAll('iframe, frame')) { try { f.contentWindow?.__devkitTraceSet?.(on); } catch {} }
    document.documentElement.classList.toggle('dkt-on', on);
    if (!on) closeCompose();
    draw();
  }
  const closeCompose = () => { layer.querySelector('.dkt-compose')?.remove(); picked = null; clearHover(); };

  // ---- the element: what it is, a selector that finds it again, and its path ----
  const isOurs = (el) => !!el.closest?.('#devkit-trace, .dkt-pill');
  const inRoot = (el) => { const root = rootEl(); return root === document.documentElement || root.contains(el); };
  const textOf = (el) => (el.textContent || '').replace(/\s+/g, ' ').trim();
  const classesOf = (el) => (typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean) : []);
  // Up to the nearest id, then tag:nth-of-type steps.
  function selectorOf(el) {
    const steps = [];
    for (let n = el; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
      if (n.id) { steps.unshift('#' + CSS.escape(n.id)); return steps.join(' > '); }
      let i = 1;
      for (let s = n.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === n.tagName) i++;
      steps.unshift(`${n.tagName.toLowerCase()}:nth-of-type(${i})`);
    }
    return [el === document.documentElement ? 'html' : 'body', ...steps].join(' > ');
  }
  const SECTION = 'dialog, [role="dialog"], main, nav, header, aside, footer, section, article, form, [role="region"], [id]';
  const BLOCK = '[class], [data-c], [data-trace], [data-trace-name], [role]';
  // The nearest section, up to two named ancestors inside it, then the element.
  function chainOf(el) {
    const out = [];
    const section = el.parentElement?.closest(SECTION);
    if (section && section !== document.body && section !== document.documentElement) out.push(section);
    const blocks = [];
    for (let n = el.parentElement; n && n !== section && n !== document.body && n !== document.documentElement; n = n.parentElement) if (n.matches(BLOCK)) blocks.unshift(n);
    out.push(...blocks.slice(-2), el);
    return out;
  }
  function nameOf(n, last) {
    const tag = n.tagName.toLowerCase(), cls = classesOf(n)[0];
    const base = n.id ? (last ? tag : '') + '#' + n.id : last ? tag + (cls ? '.' + cls : '') : cls ? '.' + cls : tag;
    let name = n.dataset?.c || n.dataset?.trace || n.dataset?.traceName || n.getAttribute('aria-label') || n.getAttribute('title') || '';
    if (!name && last) { const t = textOf(n); if (t.length <= 40) name = t; }
    name = name.replace(/\s+/g, ' ').trim();
    return name ? `${base} "${name.slice(0, 40)}"` : base;
  }
  const pathOf = (el) => { const c = chainOf(el); return c.map((n, i) => nameOf(n, i === c.length - 1)); };
  function describe(el, cx, cy) {
    const r = el.getBoundingClientRect();
    return {
      selector: selectorOf(el), tag: el.tagName.toLowerCase(), id: el.id || null, classes: classesOf(el),
      text: textOf(el).slice(0, 80), path: pathOf(el),
      rect: { x: Math.round(r.left + scrollX), y: Math.round(r.top + scrollY), w: Math.round(r.width), h: Math.round(r.height) },
      // Where in the element the click was (fractions), so the pin lands on it again.
      offset: { x: r.width ? +((cx - r.left) / r.width).toFixed(4) : 0, y: r.height ? +((cy - r.top) / r.height).toFixed(4) : 0 },
    };
  }

  // ---- the outline ----
  function placeBox(node) {
    const r = node.getBoundingClientRect();
    Object.assign(hoverBox.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    hoverBox.hidden = hoverLabel.hidden = false;
    const h = hoverLabel.offsetHeight, above = r.top - h - 4 >= 0;
    hoverLabel.style.top = (above ? r.top - h - 4 : Math.min(r.bottom + 4, innerHeight - h)) + 'px';
    hoverLabel.style.left = Math.max(4, Math.min(r.left, innerWidth - hoverLabel.offsetWidth - 4)) + 'px';
  }
  function showBox(node, isPicked) {
    hoverBox.classList.toggle('dkt-picked', isPicked);
    hoverLabel.classList.toggle('dkt-picked', isPicked);
    hoverLabel.textContent = pathOf(node).join(' › ');
    placeBox(node);
  }
  function clearHover() { hovered = null; if (!picked) hoverBox.hidden = hoverLabel.hidden = true; }
  function showHover(el) {
    if (!on || picked) return;
    if (!(el instanceof Element) || isOurs(el) || !inRoot(el)) return clearHover();
    hovered = el;
    showBox(el, false);
  }
  const reposition = () => { const n = picked || hovered; if (n?.isConnected) placeBox(n); };
  document.addEventListener('mouseover', (e) => showHover(e.target), true);
  document.addEventListener('mouseout', (e) => { if (on && !e.relatedTarget) clearHover(); }, true);

  // The pin's element, if its selector still finds one of the same tag that is showing.
  function onElement(c) {
    const e = c.element;
    if (!e?.selector) return null;
    let el;
    try { el = document.querySelector(e.selector); } catch { return null; }
    if (!el || el.tagName.toLowerCase() !== e.tag || !inRoot(el)) return null;
    const b = el.getBoundingClientRect();
    if (!b.width && !b.height) return null;
    const o = e.offset || {}, f = (v) => Math.min(1, Math.max(0, Number(v) || 0));
    return { x: b.left + f(o.x) * b.width, y: b.top + f(o.y) * b.height };
  }

  function draw() {
    if (!top_ && !pill.isConnected && document.body) { const host = document.querySelector('[data-devkit-trace-pill]'); if (host) { pill.classList.add('dkt-docked'); host.appendChild(pill); } }
    layer.querySelectorAll('.dkt-pin').forEach((p) => p.remove());
    const r = rootEl().getBoundingClientRect();
    const here = comments.filter((c) => c.page === page() && (c.view || '') === view());
    for (const c of here) {
      const p = document.createElement('div');
      const held = c.state !== 'done' && c.claimed_at && Date.now() - Date.parse(c.claimed_at) < 2 * 3600e3;
      p.className = 'dkt-pin' + (c.state === 'done' ? ' dkt-done' : held ? ' dkt-claimed' : '');
      const at = onElement(c);
      p.style.left = (at ? at.x : r.left + c.x * r.width) + 'px';
      p.style.top = (at ? at.y : r.top + c.y * r.height) + 'px';
      p.innerHTML = `<span>${comments.indexOf(c) + 1}</span><div class="dkt-tip">
        <div class="dkt-text">${esc(c.text)}</div>
        ${c.note ? `<div class="dkt-note">${c.state === 'done' ? CHECK : ''}${esc(c.note)}</div>` : ''}
        <div class="dkt-meta">${esc(c.element?.path?.join(' › ') || c.target)} · ${esc(new Date(c.at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))}</div>
        ${held ? `<div class="dkt-meta dkt-held">In progress · ${esc(c.claimed_by)}</div>` : ''}
        <div class="dkt-acts"><button data-a="${c.state === 'done' ? 'reopen' : 'done'}">${c.state === 'done' ? 'Reopen' : 'Done'}</button><button data-a="rm">Delete</button></div></div>`;
      p.querySelectorAll('button').forEach((b) => (b.onclick = (e) => { e.stopPropagation(); act(c.id, b.dataset.a); }));
      layer.appendChild(p);
    }
    const open = comments.filter((c) => c.state !== 'done').length;
    pill.classList.toggle('dkt-active', on);
    pill.title = (on ? 'Click to pin · Esc' : 'Comment (C)') + (comments.length ? ` · ${here.length} here · ${open} open` : '');
    pill.setAttribute('aria-label', pill.title);
    pill.setAttribute('aria-pressed', String(on));
  }

  async function act(id, a) {
    const opt = a === 'rm' ? { method: 'DELETE' } : { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ state: a === 'done' ? 'done' : 'open' }) };
    await fetch(`${API}/comments/${id}`, opt);
    load();
  }

  function label(el) {
    const t = el.closest('[data-c], [data-trace], [aria-label], [title], [id]');
    return (t && (t.dataset.c || t.dataset.trace || t.getAttribute('aria-label') || t.title || '#' + t.id)) || el.textContent.trim().replace(/\s+/g, ' ').slice(0, 60) || el.tagName.toLowerCase();
  }

  document.addEventListener('click', (e) => {
    if (!on || !(e.target instanceof Element) || isOurs(e.target) || !inRoot(e.target)) return;
    e.preventDefault(); e.stopPropagation();
    closeCompose();
    const r = rootEl().getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
    const cx = e.clientX, cy = e.clientY;
    const box = document.createElement('div');
    box.className = 'dkt-compose';
    box.style.left = Math.min(e.clientX, innerWidth - 320) + 'px';
    box.style.top = Math.min(e.clientY + 12, innerHeight - 150) + 'px';
    box.innerHTML = `<textarea></textarea><div class="dkt-row"><span>⌘↵ save · Esc cancel · ⌥↑ parent</span><button>Save</button></div>`;
    layer.appendChild(box);
    const ta = box.querySelector('textarea');
    // The element being commented on: ⌥↑ walks up to its parent, ⌥↓ back down.
    let target;
    const trail = [e.target];
    const pick = (el) => { picked = el; target = label(el); ta.placeholder = `What should change? (on: ${target})`; showBox(el, true); };
    pick(e.target);
    ta.focus();
    // One save per box: a held ⌘↵ repeats, and a click can land while the POST is in flight.
    let saving = false;
    const save = async () => {
      if (saving) return;
      if (!ta.value.trim()) return closeCompose();
      saving = true;
      const element = describe(picked, cx, cy), text = ta.value;
      closeCompose();
      const res = await fetch(`${API}/comments`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page: page(), view: view(), x, y, target, text, element }) });
      comments.push(await res.json());
      draw();
    };
    box.querySelector('button').onclick = save;
    ta.onkeydown = (ev) => {
      ev.stopPropagation();
      if (ev.altKey && ev.key === 'ArrowUp') {
        ev.preventDefault();
        const up = picked.parentElement;
        if (up && up !== document.documentElement && inRoot(up)) { trail.push(up); pick(up); }
        return;
      }
      if (ev.altKey && ev.key === 'ArrowDown') { ev.preventDefault(); if (trail.length > 1) { trail.pop(); pick(trail[trail.length - 1]); } return; }
      if (ev.repeat) return;
      if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) save();
      if (ev.key === 'Escape') closeCompose();
    };
  }, true);

  document.addEventListener('keydown', (e) => {
    const t = e.target;
    if (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName)) return;
    if ((e.key === 'c' || e.key === 'C') && !e.metaKey && !e.ctrlKey && !e.altKey) { toggle(); e.stopImmediatePropagation(); }
    else if (e.altKey && e.shiftKey && e.code === 'KeyT') toggle();
    else if (e.key === 'Escape' && on) { if (layer.querySelector('.dkt-compose')) closeCompose(); else toggle(false); }
  }, true);

  // Pins and the outline follow the page: redraw on scroll, resize, navigation and DOM changes (one per frame).
  let queued = false;
  const later = () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; draw(); reposition(); }); } };
  addEventListener('scroll', later, true);
  addEventListener('resize', later);
  addEventListener('hashchange', later);
  new MutationObserver((ms) => { if (ms.some((m) => !layer.contains(m.target) && m.target !== layer && !pill.contains(m.target))) later(); })
    .observe(document.documentElement, { childList: true, subtree: true });

  async function load() { try { comments = await (await fetch(`${API}/comments`)).json(); draw(); } catch {} }
  setInterval(async () => {
    try {
      const { v } = await (await fetch(`${API}/version`)).json();
      if (v !== null && ver !== null && v !== ver && !layer.querySelector('.dkt-compose')) location.reload();
      ver = v;
      load();
    } catch {}
  }, 1500);

  window.devkitTraceToggle = toggle;
  if (document.body) mount(); else addEventListener('DOMContentLoaded', mount);
  load();
})();
