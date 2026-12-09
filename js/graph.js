// Fig. 1: a small knowledge graph of the work, the themes it shares, and the tools it used.
// It folds out under the abstract's keywords: click a keyword to open the map traced from it.
// Hand-rolled force layout in SVG, no libraries. Hover or focus traces a node's links,
// a click on a piece of work jumps to its entry, dots can be dragged.
(function () {
  const panel = document.getElementById('map');
  const host = document.getElementById('kgraph');
  if (!panel || !host) return;

  // kind: work (filled dot, links to its entry), theme (large ring), tool (small open dot)
  const NODES = [
    // work
    { id: 'patron', label: 'PATRON Lab', kind: 'work', href: '#r-patron' },
    { id: 'f1', label: 'F1 lineup optimiser', kind: 'work', href: '#r-f1' },
    { id: 'suds', label: 'Household beliefs (SUDS)', kind: 'work', href: '#r-suds' },
    { id: 'ssc', label: 'Parkinsonism (SSC)', kind: 'work', href: '#r-ssc' },
    { id: 'selfeff', label: 'CS self-efficacy review', kind: 'work', href: '#r-selfeff' },
    { id: 'ta', label: 'Teaching assistant', kind: 'work', href: '#x-ta' },
    { id: 'utra', label: 'UTRA R&D', kind: 'work', href: '#x-utra' },
    { id: 'kiantara', label: 'Data analyst intern', kind: 'work', href: '#x-kiantara' },
    { id: 'permika', label: 'PERMIKA Toronto', kind: 'work', href: '#x-permika' },
    { id: 'rolemap', label: 'RoleMap', kind: 'work', href: '#p-rolemap' },
    { id: 'pathera', label: 'Pathera', kind: 'work', href: '#p-pathera' },
    { id: 'smartair', label: 'SmartAir', kind: 'work', href: '#p-smartair' },
    { id: 'music', label: 'Music genres', kind: 'work', href: '#p-music' },
    { id: 'ghg', label: 'Emissions in R', kind: 'work', href: '#p-ghg' },
    { id: 'olympiad', label: 'Informatics olympiad', kind: 'work', href: '#a-olympiad' },
    // themes
    { id: 'ml', label: 'machine learning', kind: 'theme' },
    { id: 'stats', label: 'statistics', kind: 'theme' },
    { id: 'econ', label: 'economics', kind: 'theme' },
    { id: 'social', label: 'social science', kind: 'theme' },
    { id: 'software', label: 'software', kind: 'theme' },
    { id: 'edu', label: 'CS education', kind: 'theme' },
    { id: 'algo', label: 'algorithms', kind: 'theme' },
    { id: 'community', label: 'community', kind: 'theme' },
    // tools and methods
    { id: 'python', label: 'Python', kind: 'tool' },
    { id: 'r', label: 'R', kind: 'tool' },
    { id: 'sql', label: 'SQL', kind: 'tool' },
    { id: 'sklearn', label: 'scikit-learn', kind: 'tool' },
    { id: 'lgbm', label: 'LightGBM', kind: 'tool' },
    { id: 'mc', label: 'Monte Carlo', kind: 'tool' },
    { id: 'panel', label: 'panel data', kind: 'tool' },
    { id: 'emb', label: 'word embeddings', kind: 'tool' },
    { id: 'react', label: 'React / Next.js', kind: 'tool' },
    { id: 'firebase', label: 'Firebase', kind: 'tool' },
    { id: 'android', label: 'Java / Android', kind: 'tool' },
    { id: 'cpp', label: 'C / C++', kind: 'tool' },
  ];

  const LINKS = {
    patron: ['social', 'emb', 'ml'],
    f1: ['ml', 'stats', 'python', 'lgbm', 'mc'],
    suds: ['econ', 'stats', 'social', 'python', 'panel'],
    ssc: ['ml', 'stats', 'python', 'sklearn'],
    selfeff: ['edu', 'social'],
    ta: ['edu', 'stats', 'algo', 'community'],
    utra: ['software'],
    kiantara: ['econ', 'python'],
    permika: ['community'],
    rolemap: ['software', 'econ', 'python', 'sql'],
    pathera: ['software', 'react', 'firebase'],
    smartair: ['software', 'android', 'firebase'],
    music: ['ml', 'python', 'sklearn'],
    ghg: ['stats', 'r'],
    olympiad: ['algo', 'cpp', 'community'],
  };

  const NS = 'http://www.w3.org/2000/svg';
  const R = { work: 7, theme: 11, tool: 4.5 };
  const byId = new Map(NODES.map((n) => [n.id, n]));
  const edges = [];
  Object.entries(LINKS).forEach(([a, bs]) => bs.forEach((b) => edges.push({ s: byId.get(a), t: byId.get(b) })));
  NODES.forEach((n) => (n.nbrs = new Set([n])));
  edges.forEach((e) => { e.s.nbrs.add(e.t); e.t.nbrs.add(e.s); });

  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const keywords = [...document.querySelectorAll('.kw[data-nodes]')];
  const toggle = document.getElementById('mapToggle');
  const hint = document.querySelector('.map-hint');

  let built = false, svg, W = 0, H = 0, alpha = 1, running = false, dragging = null;
  let pinned = [];   // the nodes the map is traced from when nothing is hovered
  let onPin = () => {};

  // ── tracing: the focus nodes, their neighbours, and the edges between them ──
  function trace(focus) {
    if (!svg) return;
    const on = new Set();
    focus.forEach((n) => n.nbrs.forEach((m) => on.add(m)));
    svg.classList.toggle('is-tracing', focus.length > 0);
    NODES.forEach((m) => {
      m.el.classList.toggle('on', on.has(m));
      m.el.classList.toggle('focus', focus.includes(m));
    });
    edges.forEach((e) => e.el.classList.toggle('on', focus.includes(e.s) || focus.includes(e.t)));
  }
  function pin(focus) { pinned = focus; trace(pinned); onPin(); }

  function build() {
    built = true;
    svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'kg-svg');
    svg.setAttribute('role', 'group');
    svg.setAttribute('aria-label', 'Graph linking each piece of work to its themes and tools');
    const gEdges = document.createElementNS(NS, 'g');
    const gNodes = document.createElementNS(NS, 'g');
    svg.append(gEdges, gNodes);
    host.appendChild(svg);

    edges.forEach((e) => {
      e.el = document.createElementNS(NS, 'line');
      e.el.setAttribute('class', 'kg-edge' + (e.t.kind === 'theme' ? ' to-theme' : ''));
      gEdges.appendChild(e.el);
    });

    NODES.forEach((n) => {
      const g = document.createElementNS(NS, 'g');
      g.setAttribute('class', 'kg-node ' + n.kind);
      g.setAttribute('tabindex', '0');
      const nb = [...n.nbrs].filter((m) => m !== n).map((m) => m.label).join(', ');
      g.setAttribute('role', n.href ? 'link' : 'button');
      g.setAttribute('aria-label', n.label + (n.href ? ' (jump to entry)' : '') + '. Linked to ' + nb);
      const hit = document.createElementNS(NS, 'circle');
      hit.setAttribute('class', 'kg-hit');
      hit.setAttribute('r', 18);
      const dot = document.createElementNS(NS, 'circle');
      dot.setAttribute('class', 'kg-dot');
      dot.setAttribute('r', R[n.kind]);
      const text = document.createElementNS(NS, 'text');
      text.setAttribute('class', 'kg-label');
      text.textContent = n.label;
      text.setAttribute('x', R[n.kind] + 7);
      text.setAttribute('y', 5);
      g.append(hit, dot, text);
      gNodes.appendChild(g);
      n.el = g; n.text = text;
    });

    // ── layout ──
    // seeded random, so the first layout is the same on every visit
    let seed = 7;
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

    function size() {
      const w = host.clientWidth;
      const h = w < 600 ? 640 : w < 900 ? 560 : 540;
      const sx = W ? w / W : 1;
      W = w; H = h;
      svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
      svg.setAttribute('width', W);
      svg.setAttribute('height', H);
      return sx;
    }
    size();

    NODES.forEach((n) => {
      n.w = n.text.getComputedTextLength() || n.label.length * 8;
      n.vx = n.vy = 0;
    });
    const themes = NODES.filter((n) => n.kind === 'theme');
    themes.forEach((n, i) => {
      const a = (i / themes.length) * Math.PI * 2;
      n.x = W / 2 + Math.cos(a) * W * 0.22; n.y = H / 2 + Math.sin(a) * H * 0.26;
    });
    NODES.forEach((n) => {
      if (n.kind === 'theme') return;
      const anchors = [...n.nbrs].filter((m) => m.kind === 'theme');
      const ax = anchors.length ? anchors.reduce((s, m) => s + m.x, 0) / anchors.length : W / 2;
      const ay = anchors.length ? anchors.reduce((s, m) => s + m.y, 0) / anchors.length : H / 2;
      n.x = ax + (rand() - 0.5) * 120; n.y = ay + (rand() - 0.5) * 120;
    });

    const clampX = (x, n) => Math.max(16, Math.min(W - n.w - 24, x));
    const clampY = (y) => Math.max(28, Math.min(H - 24, y));

    function tick() {
      const narrow = W < 600;
      const rep = W * (narrow ? 0.07 : 0.085);
      // long-range repulsion between every pair, wider for labels sitting to the right
      for (let i = 0; i < NODES.length; i++) {
        const a = NODES[i];
        for (let j = i + 1; j < NODES.length; j++) {
          const b = NODES[j];
          let dx = (b.x + b.w / 3) - (a.x + a.w / 3), dy = (b.y - a.y) * (narrow ? 0.7 : 1.6);
          let d2 = dx * dx + dy * dy;
          if (d2 < 1) { dx = rand() - 0.5; dy = rand() - 0.5; d2 = 1; }
          const d = Math.sqrt(d2);
          const f = (rep * alpha) / d;
          const fx = (dx / d) * f, fy = (dy / d) * f;
          a.vx -= fx; a.vy -= fy; b.vx += fx; b.vy += fy;
        }
      }
      // springs
      edges.forEach((e) => {
        const rest = e.t.kind === 'theme' ? (narrow ? 80 : 130) : (narrow ? 50 : 70);
        const dx = e.t.x - e.s.x, dy = e.t.y - e.s.y;
        const d = Math.sqrt(dx * dx + dy * dy) || 1;
        const f = ((d - rest) / d) * 0.1 * alpha;
        e.s.vx += dx * f; e.s.vy += dy * f; e.t.vx -= dx * f; e.t.vy -= dy * f;
      });
      // gravity toward the middle; the graph is wider than tall
      NODES.forEach((n) => {
        n.vx += (W / 2 - n.w / 2 - n.x) * 0.004 * alpha;
        n.vy += (H / 2 - n.y) * (narrow ? 0.003 : 0.008) * alpha;
      });
      // labels are boxes: push overlapping ones apart, mostly up and down
      for (let i = 0; i < NODES.length; i++) {
        const a = NODES[i];
        for (let j = i + 1; j < NODES.length; j++) {
          const b = NODES[j];
          const ax0 = a.x - R[a.kind] - 4, ax1 = a.x + R[a.kind] + 10 + a.w;
          const bx0 = b.x - R[b.kind] - 4, bx1 = b.x + R[b.kind] + 10 + b.w;
          const ox = Math.min(ax1, bx1) - Math.max(ax0, bx0);
          const oy = 26 - Math.abs(a.y - b.y);
          if (ox <= 0 || oy <= 0) continue;
          if (oy < ox) {
            const s = (a.y < b.y ? -1 : 1) * oy * 0.25;
            a.vy += s; b.vy -= s;
          } else {
            const s = ((ax0 + ax1) < (bx0 + bx1) ? -1 : 1) * ox * 0.25;
            a.vx += s; b.vx -= s;
          }
        }
      }
      NODES.forEach((n) => {
        if (n.fx != null) { n.x = n.fx; n.y = n.fy; n.vx = n.vy = 0; return; }
        n.vx *= 0.6; n.vy *= 0.6;
        n.x = clampX(n.x + n.vx, n); n.y = clampY(n.y + n.vy);
      });
      alpha *= 0.985;
    }

    function draw() {
      edges.forEach((e) => {
        e.el.setAttribute('x1', e.s.x); e.el.setAttribute('y1', e.s.y);
        e.el.setAttribute('x2', e.t.x); e.el.setAttribute('y2', e.t.y);
      });
      NODES.forEach((n) => n.el.setAttribute('transform', `translate(${n.x.toFixed(1)},${n.y.toFixed(1)})`));
    }

    function loop() {
      tick(); draw();
      if (alpha > 0.004) requestAnimationFrame(loop); else running = false;
    }
    function heat(a) {
      alpha = Math.max(alpha, a);
      if (reduced && !dragging) { while (alpha > 0.004) tick(); draw(); return; }
      if (!running) { running = true; requestAnimationFrame(loop); }
    }

    function jump(n) {
      const target = document.querySelector(n.href);
      if (!target) return;
      target.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
      target.classList.remove('kg-flash');
      void target.offsetWidth;
      target.classList.add('kg-flash');
    }

    function activate(n) {
      if (n.href) return jump(n);
      pin(pinned.length === 1 && pinned[0] === n ? [] : [n]);
    }

    // ── pointer: hover, drag, click ──
    let moved = false, start = null;
    const pt = (ev) => {
      const r = svg.getBoundingClientRect();
      return { x: (ev.clientX - r.left) * (W / r.width), y: (ev.clientY - r.top) * (H / r.height) };
    };

    NODES.forEach((n) => {
      const g = n.el;
      g.addEventListener('pointerenter', () => { if (!dragging) trace([n]); });
      g.addEventListener('pointerleave', () => { if (!dragging) trace(pinned); });
      g.addEventListener('focus', () => trace([n]));
      g.addEventListener('blur', () => trace(pinned));
      g.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); activate(n); }
      });
      g.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0) return;
        dragging = n; moved = false; start = pt(ev);
        g.setPointerCapture(ev.pointerId);
        n.fx = n.x; n.fy = n.y;
        trace([n]);
      });
      g.addEventListener('pointermove', (ev) => {
        if (dragging !== n) return;
        const p = pt(ev);
        if (!moved && Math.hypot(p.x - start.x, p.y - start.y) < 4) return;
        moved = true;
        svg.classList.add('is-dragging');
        n.fx = clampX(p.x, n);
        n.fy = clampY(p.y);
        heat(0.25);
        if (reduced) { tick(); draw(); }
      });
      const end = () => {
        if (dragging !== n) return;
        dragging = null;
        svg.classList.remove('is-dragging');
        n.fx = n.fy = null;
        if (!moved) activate(n);
        else trace(pinned);
      };
      g.addEventListener('pointerup', end);
      g.addEventListener('pointercancel', end);
    });

    svg.addEventListener('pointerdown', (ev) => {
      if (ev.target === svg && pinned.length) pin([]);
    });

    // ── resize: stretch the layout to the new width and let it settle again ──
    let rw = W;
    new ResizeObserver(() => {
      if (!host.clientWidth || Math.abs(host.clientWidth - rw) < 2) return;
      rw = host.clientWidth;
      const oldH = H;
      const sx = size();
      NODES.forEach((n) => { n.x *= sx; n.y *= H / oldH; });
      draw();
      heat(0.3);
    }).observe(host);

    draw();
    trace(pinned);
    heat(1); // settles in front of the reader as the panel unfolds
  }

  // ── the fold-out panel and its keywords ──
  const isOpen = () => panel.classList.contains('open');
  function setOpen(open) {
    panel.classList.toggle('open', open);
    panel.inert = !open;
    panel.setAttribute('aria-hidden', String(!open));
    toggle.setAttribute('aria-expanded', String(open));
    toggle.querySelector('.mt-label').textContent = open ? 'Close the map' : 'Explore the map';
    if (hint) hint.hidden = open;
    if (open && !built) build();
    if (!open) pin([]);
  }

  onPin = () => {
    const ids = pinned.map((n) => n.id).sort().join(' ');
    keywords.forEach((k) => k.setAttribute('aria-pressed', String(k.dataset.nodes.split(' ').sort().join(' ') === ids)));
  };

  keywords.forEach((k) => {
    k.addEventListener('click', () => {
      const focus = k.dataset.nodes.split(' ').map((id) => byId.get(id)).filter(Boolean);
      const already = k.getAttribute('aria-pressed') === 'true';
      if (!isOpen()) setOpen(true);
      pin(already ? [] : focus);
    });
  });
  toggle.addEventListener('click', () => setOpen(!isOpen()));

  // the masthead's "Map" link, or a #map link from elsewhere, opens the panel too
  function openFromHash() {
    if (location.hash !== '#map') return;
    if (!isOpen()) setOpen(true);
    requestAnimationFrame(() => document.querySelector('.keywords').scrollIntoView({ block: 'start' }));
  }
  document.querySelectorAll('a[href="#map"]').forEach((a) => a.addEventListener('click', (ev) => {
    ev.preventDefault();
    history.replaceState(null, '', '#map');
    openFromHash();
  }));

  toggle.closest('.map-cta').hidden = false;
  setOpen(false);
  openFromHash();
})();
