/* Click and comment trace for the mockups site and the clickable app. Not part of the app.
 * Ported from Spaces' "design system/tools/trace/trace.js" (itself from qflow-design-system).
 * docs/mockups/serve.ts injects it into every page it serves, answers /__trace, logs each
 * event to docs/mockups/trace/events.jsonl and prints every comment in its terminal.
 *
 * Toggle: the floating "Comment" button (bottom right) or Alt+Shift+T. In a frame (the
 * device views, /view/phone and /view/ipad) the framing page's own button drives it by
 * postMessage, and the frame reports back; the index's thumbnails never trace. While on, the element
 * under the pointer or focus is outlined and labeled with its section › block › element
 * path; a click (or Enter/Space) selects it instead of activating it and opens a comment
 * panel. The comment is assigned to the agent (it fixes it: scripts/trace-wait.sh hands it
 * over) or to you (a note). Alt+click passes the click through and still logs it. Esc clears
 * the selection; Esc again (or with nothing selected) turns it off. `#trace=<id>` in the URL
 * outlines a comment's element again (the Comments page's "Show"). */

(() => {
  if (window.__mockupsTrace) return;
  window.__mockupsTrace = true;
  const root = document.documentElement;
  const script = document.currentScript;
  const endpoint = new URL(script?.dataset.traceEndpoint || '/__trace', location.href).href;
  const STORAGE = 'mockups-trace';
  const ASSIGNEE = 'mockups-trace-assignee';
  let on = false;
  let available = false;
  let hovered = null;
  let selected = null;
  let chain = [];

  const RESTART =
    script?.dataset.traceHint ||
    'Serve the site with "bun docs/mockups/serve.ts" (it answers /__trace); a page opened from disk or another server cannot log.';
  // A section is a landmark, a dialog, or any ancestor with an id (term.hut's regions are
  // id'd: #titlebar, #sidebar, #tree-root, #panels…).
  const SECTION = 'dialog, [role="dialog"], main, nav, header, aside, footer, [role="region"], [id]:not(svg *)';
  // Blocks: term.hut's recurring components.
  const BLOCK = [
    'tree-item', 'tab', 'tabs', 'panel', 'pane', 'menu', 'menu-item', 'popover', 'modal', 'sheet', 'card', 'row', 'chip',
    'toolbar', 'crumb', 'btn', 'seg', 'field', 'list', 'item', 'palette', 'toast', 'xterm', 'cm-editor', 'cm-line',
    'm-app', 'm-card', 'm-tab', 'm-sheet', 'm-row', 'm-bar',
  ];
  const BLOCK_SEL = BLOCK.map(c => `.${c}`).join(', ');
  const layout = () => (root.classList.contains('mobile') ? 'phone' : root.classList.contains('ipad') ? 'ipad' : root.classList.contains('mac') ? 'desktop-mac' : 'desktop');

  /* ---- transport ---- */
  const send = event =>
    fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      keepalive: true,
      body: JSON.stringify({
        at: new Date().toISOString(),
        page: location.pathname + location.search,
        url: location.pathname + location.search + location.hash.replace(/#trace=[^&]*/, ''),
        layout: layout(),
        theme: root.dataset.theme || root.getAttribute('data-theme') || null,
        viewport: { w: innerWidth, h: innerHeight },
        scroll: { x: Math.round(scrollX), y: Math.round(scrollY) },
        ...event,
      }),
    })
      // A comment comes back with its id ({ id: "C3" }); anything else, as {}.
      .then(async res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        available = true;
        warning.hidden = true;
        return res.status === 200 ? res.json() : {};
      })
      .catch(err => {
        available = false;
        warn(`Not logged (${err.message}). ${RESTART}`);
        return null;
      });

  /* ---- describing a target ---- */
  const isOurs = el => Boolean(el.closest?.('.site-trace, [data-toggle-trace]'));
  const textOf = el => (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);

  // A selector that finds the element again on the same page: the nearest id, then
  // tag:nth-of-type steps.
  const selectorOf = el => {
    const steps = [];
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      if (n.id && document.querySelectorAll(`#${CSS.escape(n.id)}`).length === 1) {
        steps.unshift(`#${CSS.escape(n.id)}`);
        return steps.join(' > ');
      }
      const same = n.parentElement ? [...n.parentElement.children].filter(c => c.tagName === n.tagName) : [];
      const tag = n.tagName.toLowerCase();
      steps.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(n) + 1})` : tag);
    }
    return steps.join(' > ');
  };

  const describe = el => {
    const axes = {};
    for (const { name, value } of el.attributes) {
      if (name.startsWith('data-') && name !== 'data-i') axes[name.slice(5)] = value;
    }
    const r = el.getBoundingClientRect();
    return {
      id: el.id || null,
      tag: el.tagName.toLowerCase(),
      classes: [...el.classList],
      icon: el.getAttribute('data-i') || el.querySelector?.(':scope > svg[data-i]')?.getAttribute('data-i') || null,
      axes,
      text: textOf(el),
      selector: selectorOf(el),
      rect: { x: Math.round(r.left + scrollX), y: Math.round(r.top + scrollY), w: Math.round(r.width), h: Math.round(r.height) },
    };
  };

  const chainOf = el => {
    const out = [];
    const push = (kind, node) => {
      if (node && !out.some(c => c.node === node)) out.push({ kind, node });
    };
    const section = el.parentElement?.closest(SECTION) ?? null;
    push('section', section && section !== document.body ? section : null);
    let block = null;
    for (let n = el; n && n !== section && n !== document.body; n = n.parentElement) {
      if (n.matches(BLOCK_SEL)) block = n;
    }
    push('block', block);
    push('element', el);
    return out;
  };

  const nameOf = ({ node }) => {
    if (node.id) return `#${node.id}`;
    const cls = [...node.classList].find(c => BLOCK.includes(c)) || node.classList[0];
    const base = cls ? `.${cls}` : node.tagName.toLowerCase();
    const label = (node.getAttribute("aria-label") || node.getAttribute("title") || "").replace(/\s+/g, " ").trim();
    return label ? `${base} "${label.slice(0, 40)}"` : base;
  };

  const pathOf = el => chainOf(el).map(c => ({ kind: c.kind, name: nameOf(c) }));

  const mouseOf = (e, el) => {
    if (typeof e.clientX !== 'number') return null;
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(e.clientX + scrollX),
      y: Math.round(e.clientY + scrollY),
      inTarget: {
        x: r.width ? Math.round(((e.clientX - r.left) / r.width) * 100) : null,
        y: r.height ? Math.round(((e.clientY - r.top) / r.height) * 100) : null,
      },
    };
  };

  /* ---- overlays ---- */
  const make = (cls, tag = 'div') => {
    const el = document.createElement(tag);
    el.className = `site-trace ${cls}`;
    el.hidden = true;
    return el;
  };
  const hoverBox = make('site-trace__hover');
  const hoverLabel = make('site-trace__label');
  const selectBox = make('site-trace__selected');
  const panel = make('site-trace__panel', 'form');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Trace comment');
  panel.innerHTML = `
    <nav class="site-trace__path" aria-label="Selected element path"></nav>
    <label class="site-trace__field">
      <span>Comment on the selected element</span>
      <textarea rows="3" placeholder="What should change here? Ctrl+Enter sends."></textarea>
    </label>
    <div class="site-trace__assign" role="radiogroup" aria-label="Assign to">
      <span>Assign to</span>
      <label><input type="radio" name="site-trace-assignee" value="agent"> Agent <small>fixes it</small></label>
      <label><input type="radio" name="site-trace-assignee" value="me"> Me <small>a note</small></label>
    </div>
    <div class="site-trace__actions">
      <span class="site-trace__status" role="status"></span>
      <a class="site-trace__btn site-trace__link" href="/comments" target="_blank">All comments</a>
      <button type="button" class="site-trace__btn" data-trace-cancel>Cancel</button>
      <button type="submit" class="site-trace__btn site-trace__btn--pri">Send</button>
    </div>`;
  const path = panel.querySelector('.site-trace__path');
  const textarea = panel.querySelector('textarea');
  const status = panel.querySelector('.site-trace__status');
  const pref = (k, d) => {
    try {
      return localStorage.getItem(k) ?? d;
    } catch {
      return d;
    }
  };
  const setPref = (k, v) => {
    try {
      localStorage.setItem(k, v);
    } catch {}
  };
  const assignee = () => panel.querySelector('input[name="site-trace-assignee"]:checked')?.value ?? 'agent';
  for (const r of panel.querySelectorAll('input[name="site-trace-assignee"]')) {
    r.checked = r.value === pref(ASSIGNEE, 'agent');
    r.addEventListener('change', () => setPref(ASSIGNEE, assignee()));
  }

  const warning = make('site-trace__warning');
  warning.setAttribute('role', 'alert');
  warning.innerHTML = `
    <span class="site-trace__warning-text"></span>
    <button type="button" class="site-trace__btn" data-trace-dismiss>Dismiss</button>`;
  const warn = message => {
    warning.querySelector('.site-trace__warning-text').textContent = message;
    warning.hidden = false;
  };
  warning.addEventListener('click', e => {
    if (e.target.closest('[data-trace-dismiss]')) warning.hidden = true;
  });

  const place = (box, node) => {
    const r = node.getBoundingClientRect();
    Object.assign(box.style, { top: `${r.top}px`, left: `${r.left}px`, width: `${r.width}px`, height: `${r.height}px` });
    box.hidden = false;
  };
  const placeLabel = node => {
    const r = node.getBoundingClientRect();
    hoverLabel.hidden = false;
    const above = r.top - hoverLabel.offsetHeight - 4 >= 0;
    hoverLabel.style.top = `${above ? r.top - hoverLabel.offsetHeight - 4 : r.bottom + 4}px`;
    hoverLabel.style.left = `${Math.max(4, Math.min(r.left, innerWidth - hoverLabel.offsetWidth - 4))}px`;
  };
  const placePanel = node => {
    const r = node.getBoundingClientRect();
    panel.hidden = false;
    const below = r.bottom + 8 + panel.offsetHeight <= innerHeight;
    panel.style.top = `${below ? r.bottom + 8 : Math.max(8, r.top - panel.offsetHeight - 8)}px`;
    panel.style.left = `${Math.max(8, Math.min(r.left, innerWidth - panel.offsetWidth - 8))}px`;
  };

  /* ---- hover ---- */
  const clearHover = () => {
    hovered = null;
    hoverBox.hidden = true;
    hoverLabel.hidden = true;
  };
  const showHover = node => {
    if (!(node instanceof Element) || isOurs(node)) return clearHover();
    hovered = node;
    place(hoverBox, node);
    hoverLabel.textContent = chainOf(node).map(nameOf).join(' › ');
    placeLabel(node);
  };

  /* ---- selection + comment panel ---- */
  const clearSelection = () => {
    selected = null;
    chain = [];
    selectBox.hidden = true;
    panel.hidden = true;
    status.textContent = '';
  };
  const renderPath = () => {
    path.replaceChildren(
      ...chain.map((c, i) => {
        const crumb = document.createElement('button');
        crumb.type = 'button';
        crumb.className = 'site-trace__crumb';
        crumb.dataset.index = String(i);
        crumb.textContent = nameOf(c);
        crumb.title = `${c.kind}: retarget the comment here`;
        crumb.setAttribute('aria-current', c.node === selected ? 'true' : 'false');
        return crumb;
      })
    );
  };
  const select = node => {
    selected = node;
    chain = chainOf(node);
    place(selectBox, node);
    renderPath();
    placePanel(node);
    textarea.focus({ preventScroll: true });
  };
  const retarget = node => {
    selected = node;
    place(selectBox, node);
    renderPath();
    placePanel(node);
  };

  const logSelect = (e, node, via) =>
    send({ type: 'click', via, through: false, target: describe(node), path: pathOf(node), mouse: mouseOf(e, node) });

  panel.addEventListener('click', e => {
    const crumb = e.target.closest('.site-trace__crumb');
    if (crumb) return retarget(chain[Number(crumb.dataset.index)].node);
    if (e.target.closest('[data-trace-cancel]')) clearSelection();
  });
  panel.addEventListener('submit', e => {
    e.preventDefault();
    const text = textarea.value.trim();
    if (!text || !selected) return;
    status.textContent = 'Sending…';
    const who = assignee();
    send({ type: 'comment', text, assignee: who, target: describe(selected), path: pathOf(selected) }).then(res => {
      if (res) textarea.value = '';
      status.textContent = res ? `${res.id ?? 'Comment'} logged · ${who === 'agent' ? 'assigned to the agent' : 'assigned to you'}` : 'Not logged: see the warning';
    });
  });
  textarea.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      panel.dispatchEvent(new Event('submit', { cancelable: true }));
    }
  });

  /* ---- global listeners ---- */
  document.addEventListener(
    'click',
    e => {
      if (!on || !e.isTrusted || !(e.target instanceof Element) || isOurs(e.target)) return;
      if (e.altKey) {
        send({ type: 'click', via: 'pointer', through: true, target: describe(e.target), path: pathOf(e.target), mouse: mouseOf(e, e.target) });
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      logSelect(e, e.target, 'pointer');
      select(e.target);
    },
    true
  );

  // The app opens menus and starts drags on pointerdown/mousedown, before any click:
  // while tracing, those never reach it either (Alt passes them through).
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'dblclick', 'contextmenu']) {
    document.addEventListener(
      type,
      e => {
        if (!on || !e.isTrusted || e.altKey || !(e.target instanceof Element) || isOurs(e.target)) return;
        e.preventDefault();
        e.stopPropagation();
      },
      true
    );
  }

  document.addEventListener(
    'keydown',
    e => {
      if (e.altKey && e.shiftKey && e.code === 'KeyT') {
        e.preventDefault();
        e.stopPropagation();
        return setOn(!on);
      }
      if (!on || !e.isTrusted) return;
      if (e.key === 'Escape') {
        // The first Esc drops the selection; with nothing selected, Esc turns the trace off.
        e.stopPropagation();
        if (selected) clearSelection();
        else setOn(false);
        return;
      }
      const activates = e.key === 'Enter' || e.key === ' ';
      const target = e.target;
      if (!activates || e.altKey || !(target instanceof Element) || isOurs(target) || target === document.body) return;
      e.preventDefault();
      e.stopPropagation();
      logSelect(e, target, 'keyboard');
      select(target);
    },
    true
  );

  document.addEventListener('mouseover', e => {
    if (on) showHover(e.target);
  });
  document.addEventListener('mouseout', e => {
    if (on && !e.relatedTarget) clearHover();
  });
  document.addEventListener('focusin', e => {
    if (on) showHover(e.target);
  });

  const reposition = () => {
    if (selected) {
      place(selectBox, selected);
      if (!panel.hidden) placePanel(selected);
    }
    if (hovered) {
      place(hoverBox, hovered);
      placeLabel(hovered);
    }
  };
  addEventListener('scroll', reposition, { passive: true, capture: true });
  addEventListener('resize', reposition);

  /* ---- a comment's element, shown again (#trace=<id>) ---- */
  const showComment = async id => {
    let comment = null;
    try {
      comment = (await (await fetch(`${endpoint}/comments`)).json()).find(c => c.id === id);
    } catch {}
    if (!comment) return warn(`Comment ${id} is not in the log.`);
    // The app renders after load: look for the element for a few seconds.
    for (let i = 0; i < 20; i++) {
      let node = null;
      try {
        node = comment.target?.selector ? document.querySelector(comment.target.selector) : null;
      } catch {}
      if (node) {
        node.scrollIntoView({ block: 'center', inline: 'nearest' });
        selected = node;
        place(selectBox, node);
        hoverLabel.textContent = `${comment.id} · ${comment.status} · “${comment.text.slice(0, 80)}”`;
        placeLabel(node);
        return;
      }
      await new Promise(r => setTimeout(r, 250));
    }
    // Comments from before selectors were logged have none to look for.
    warn(`${comment.id}: its element (${comment.target?.selector ?? 'no selector'}) is not on this page any more.`);
  };

  /* ---- toggle ---- */
  const framed = window !== window.top;
  const LABEL_OFF = '💬 Comment';
  const LABEL_ON = '💬 Commenting · click anything · Esc';
  const setOn = (next, { restored = false, silent = false } = {}) => {
    if (next && !available) return;
    on = next;
    root.toggleAttribute('data-trace', on);
    document.querySelectorAll('[data-toggle-trace]').forEach(b => {
      b.setAttribute('aria-pressed', String(on));
      if (b.classList.contains('site-trace__toggle')) b.textContent = on ? LABEL_ON : LABEL_OFF;
    });
    if (framed) parent.postMessage({ mockupsTraceState: on }, location.origin);
    else setPref(STORAGE, on ? 'on' : 'off');
    if (!on) {
      clearHover();
      clearSelection();
      warning.hidden = true;
    }
    if (!silent) send({ type: on ? 'trace-on' : 'trace-off', restored });
  };
  document.addEventListener('click', e => {
    if (e.target.closest?.('[data-toggle-trace]')) setOn(!on, { silent: !e.isTrusted });
  });

  // The framing page's button (serve.ts viewPage).
  addEventListener('message', e => {
    if (e.origin === location.origin && typeof e.data?.mockupsTrace === 'boolean') setOn(e.data.mockupsTrace);
  });

  const init = async () => {
    // The pages have no banner of their own to hold the toggle: a floating button,
    // except in a frame, whose framing page has one.
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'site-trace site-trace__toggle';
    pill.setAttribute('data-toggle-trace', '');
    pill.setAttribute('aria-pressed', 'false');
    pill.textContent = LABEL_OFF;
    pill.hidden = framed;
    document.body.append(hoverBox, hoverLabel, selectBox, panel, warning, pill);
    try {
      available = location.protocol.startsWith('http') && (await fetch(endpoint, { method: 'HEAD' })).ok;
    } catch {}
    document.querySelectorAll('[data-toggle-trace]').forEach(b => {
      b.disabled = !available;
      b.title = available ? 'Trace clicks and comment on any element (Alt+Shift+T)' : `Click tracing needs the trace endpoint. ${RESTART}`;
    });
    if (!available || framed) return;
    const shown = /#trace=([\w-]+)/.exec(location.hash)?.[1];
    if (shown) return showComment(shown);
    if (pref(STORAGE, 'off') === 'on') setOn(true, { restored: true });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
