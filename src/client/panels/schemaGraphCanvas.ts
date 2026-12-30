// ELK owns layout. D3 handles only the viewport, so typing in search never
// restarts a layout or creates a background force simulation.
export const graphCanvas = String.raw`
const NS = 'http://www.w3.org/2000/svg';
function shape(parent, kind, attrs, text) {
  const shape = document.createElementNS(NS, kind);
  for (const [key, value] of Object.entries(attrs || {})) shape.setAttribute(key, value);
  if (text !== undefined) shape.textContent = text;
  parent.appendChild(shape);
  return shape;
}
const svg = d3.select('#graph'),
  scene = shape(svg.node(), 'g', { id: 'scene' });
const elk = new ELK();
const measure = document.createElement('canvas').getContext('2d');
const mono = 'var(--mono)',
  sans = 'var(--font)';
const fonts = getComputedStyle(document.body);
const rowHeight = 26,
  rpcHeight = 71,
  headerHeight = 57,
  maxRows = 8;
let nodeElements = new Map(),
  edgeElements = [],
  positions = new Map(),
  bounds = null,
  renderVersion = 0;
let manuallyPositioned = false,
  fitTimer;
const zoom = d3
  .zoom()
  .scaleExtent([0.001, 5])
  .on('zoom', event => {
    if (event.sourceEvent) manuallyPositioned = true;
    scene.setAttribute('transform', event.transform.toString());
    $('zoom-level').textContent = Math.round(event.transform.k * 100) + '%';
  });
svg.call(zoom).on('dblclick.zoom', null);
svg.on('click', event => {
  if (event.target.closest('.node')) return;
  closeMenu();
  inspect('');
  if (pathMode) setPath(false);
});
svg.on('dblclick', event => {
  if (!event.target.closest('.node')) fit();
});
new ResizeObserver(() => {
  clearTimeout(fitTimer);
  fitTimer = setTimeout(() => {
    if (!manuallyPositioned) fit();
  }, 280);
}).observe(viewport);
function fit() {
  if (!bounds) return;
  const w = viewport.clientWidth,
    h = viewport.clientHeight;
  const gap = w < 600 ? 16 : 30;
  const top = pathMode ? 54 : gap,
    bottom = 60;
  const k = Math.max(0.001, Math.min(1.35, (w - gap * 2) / bounds.width, (h - top - bottom) / bounds.height));
  manuallyPositioned = false;
  svg.call(
    zoom.transform,
    d3.zoomIdentity.translate((w - k * bounds.width) / 2, (h - top - bottom - k * bounds.height) / 2 + top).scale(k)
  );
}
function zoomBy(factor) {
  manuallyPositioned = true;
  svg.call(zoom.scaleBy, factor);
}
function zoomTo(k) {
  manuallyPositioned = true;
  svg.call(zoom.scaleTo, k);
}
function focusNode(id) {
  const items = listMode ? rows : nodeElements;
  if (!items.has(id)) return;
  focused = id;
  for (const [key, node] of items) node.setAttribute('tabindex', key === id ? '0' : '-1');
  items.get(id).focus({ preventScroll: true });
}
function centerNode(id, focus) {
  if (listMode) {
    const row = rows.get(id);
    if (!row) return;
    row.scrollIntoView({ block: 'center' });
    focused = id;
    if (focus) focusNode(id);
    paintState();
    return;
  }
  const p = positions.get(id);
  if (!p) return;
  const w = viewport.clientWidth,
    h = viewport.clientHeight;
  const k = Math.max(0.2, Math.min(Math.max(1.07, d3.zoomTransform(svg.node()).k), (w - 35) / p.w, (h - 40) / p.h));
  manuallyPositioned = true;
  svg.call(
    zoom.transform,
    d3.zoomIdentity.translate(w / 2 - k * (p.x + p.w / 2), h / 2 - k * (p.y + p.h / 2)).scale(k)
  );
  focused = id;
  if (focus) focusNode(id);
  paintState();
}
function textWidth(text, size = 12, bold = false) {
  measure.font =
    (bold ? '600 ' : '') +
    size +
    'px ' +
    (fonts.getPropertyValue(bold ? '--font' : '--mono') ||
      (bold ? 'system-ui, sans-serif' : 'Menlo, Consolas, monospace'));
  return measure.measureText(String(text)).width;
}
function shorten(value, width, size = 12, bold = false) {
  const text = String(value);
  if (textWidth(text, size, bold) <= width) return text;
  let low = 0,
    high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (textWidth(text.slice(0, mid) + '…', size, bold) <= width) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low) + '…';
}
function typeLabel(f) {
  return f.type + (f.repeated ? '[]' : f.optional ? '?' : f.required ? '!' : '');
}
function sizeOf(node, index) {
  const fields = node.fields || [],
    compact = currentLayout === 'compact',
    shown = compact ? [] : fields.slice(0, maxRows);
  const title = textWidth(node.label, 15, true) + 74;
  const rpc = node.kind === 'service';
  const w = Math.min(
    338,
    Math.ceil(
      Math.max(
        compact ? 183 : 250,
        title,
        ...shown.map(f =>
          rpc
            ? Math.max(textWidth(f.requestType), textWidth(f.responseType)) + 106
            : textWidth(f.name) + textWidth(typeLabel(f)) + 83
        )
      )
    )
  );
  const extra = fields.length - shown.length;
  const h = headerHeight + (rpc ? rpcHeight : rowHeight) * shown.length + (extra ? 26 : 0) + 10;
  return { node, w, h, id: 'n' + index, shown, extra, ports: new Map() };
}
function endpoint(box, edge) {
  if (!edge || currentLayout === 'compact') return box.h / 2;
  const index = box.shown.findIndex(f => f.name === edge.label);
  if (edge.kind === 'nested') return 29;
  if (index < 0) return box.extra ? box.h - 22 : 29;
  if (edge.kind === 'rpcRequest' || edge.kind === 'rpcResponse') {
    return headerHeight + index * rpcHeight + (edge.kind === 'rpcRequest' ? 37 : 55);
  }
  return headerHeight + index * rowHeight + rowHeight / 2 + 4;
}
function layoutGraph(boxes, edges) {
  const down = currentLayout === 'vertical';
  const groups = pressed('toggle-group');
  const ids = new Map(Array.from(boxes.values(), b => [b.id, b]));
  const packages = new Map(),
    children = [];
  function port(box, edge) {
    const row = endpoint(box, edge);
    const key = (edge ? 'out' : 'in') + row;
    if (!box.ports.has(key)) {
      const side = down ? (edge ? 'SOUTH' : 'NORTH') : edge ? 'EAST' : 'WEST';
      box.ports.set(key, {
        id: box.id + '-' + key,
        width: 0,
        height: 0,
        x: down ? (edge ? 20 + ((box.w - 40) * row) / box.h : box.w / 2) : edge ? box.w : 0,
        y: down ? (edge ? box.h : 0) : row,
        layoutOptions: { 'elk.port.side': side },
      });
    }
    return box.ports.get(key).id;
  }
  const linkSpecs = edges.map((e, i) => ({
    id: 'e' + i,
    sources: [port(boxes.get(e.from), e)],
    targets: [port(boxes.get(e.to))],
  }));
  for (const box of boxes.values()) {
    const child = {
      id: box.id,
      width: box.w,
      height: box.h,
      ports: Array.from(box.ports.values()),
      layoutOptions: { 'elk.portConstraints': 'FIXED_POS' },
    };
    if (groups) {
      const label = box.node.package || 'No package';
      if (!packages.has(label)) {
        const group = {
          id: 'p' + packages.size,
          children: [],
          layoutOptions: { 'elk.padding': '[top=39,left=19,bottom=19,right=19]' },
        };
        packages.set(label, group);
        children.push(group);
      }
      packages.get(label).children.push(child);
    } else children.push(child);
  }
  const groupNames = new Map(Array.from(packages, ([label, entry]) => [entry.id, label]));
  const compact = currentLayout === 'compact';
  const options = {
    'elk.algorithm': 'layered',
    'elk.layered.nodePlacement.bk.fixedAlignment': 'BALANCED',
    'elk.direction': down ? 'DOWN' : 'RIGHT',
    'elk.edgeRouting': 'ORTHOGONAL',
    'elk.hierarchyHandling': groups ? 'INCLUDE_CHILDREN' : 'SEPARATE_CHILDREN',
    'elk.layered.spacing.nodeNodeBetweenLayers': compact ? '55' : down ? '67' : '91',
    'elk.spacing.nodeNode': compact ? '21' : '34',
    'elk.spacing.edgeNode': '19',
    'elk.spacing.edgeEdge': '12',
    'elk.layered.spacing.edgeNodeBetweenLayers': '23',
    'elk.aspectRatio': String(Math.max(0.45, Math.min(2.4, viewport.clientWidth / Math.max(1, viewport.clientHeight)))),
  };
  for (const entry of packages.values()) entry.layoutOptions = { ...options, ...entry.layoutOptions };
  const graph = {
    id: 'root',
    layoutOptions: { ...options, 'elk.padding': '[top=10,left=10,bottom=10,right=10]' },
    children,
    edges: linkSpecs,
  };
  return { graph, ids, groupNames };
}

function fallbackPoints(a, b, edge) {
  const y = a.y + endpoint(a, edge);
  const x = a.x + a.w;
  const end = b.y + b.h / 2;
  if (a === b)
    return [
      [x, y],
      [x + 16, y],
      [x + 16, a.y - 15],
      [a.x - 16, a.y - 15],
      [a.x - 16, end],
      [a.x, end],
    ];
  if (currentLayout === 'vertical') {
    const middle = (a.y + a.h + b.y) / 2;
    return [
      [a.x + a.w / 2, a.y + a.h],
      [a.x + a.w / 2, middle],
      [b.x + b.w / 2, middle],
      [b.x + b.w / 2, b.y],
    ];
  }
  if (b.x > x)
    return [
      [x, y],
      [(x + b.x) / 2, y],
      [(x + b.x) / 2, end],
      [b.x, end],
    ];
  const between = a.y > b.y ? a.y - 13 : a.y + a.h + 13;
  return [
    [x, y],
    [x + 13, y],
    [x + 13, between],
    [b.x - 13, between],
    [b.x - 13, end],
    [b.x, end],
  ];
}
function roundedPath(points) {
  const line = d3.path();
  line.moveTo(...points[0]);
  for (let i = 1; i < points.length - 1; i++) {
    const [x, y] = points[i],
      [nx, ny] = points[i + 1],
      [px, py] = points[i - 1];
    const radius = Math.min(8, Math.hypot(x - px, y - py) / 2, Math.hypot(x - nx, y - ny) / 2);
    line.arcTo(x, y, nx, ny, radius);
  }
  line.lineTo(...points.at(-1));
  return line.toString();
}
function drawEdge(layer, edge, points) {
  const end = points.at(-1);
  const prev = points
    .slice()
    .reverse()
    .find(p => p[0] !== end[0] || p[1] !== end[1]);
  if (!prev) return;
  const angle = (Math.atan2(end[1] - prev[1], end[0] - prev[0]) * 180) / Math.PI;
  const group = shape(layer, 'g', { class: 'edge', 'data-kind': edge.kind });
  const path = shape(group, 'path', {
    d: roundedPath(points),
    fill: 'none',
    'stroke-width': 1.65,
    'stroke-linejoin': 'round',
  });
  shape(
    group,
    'title',
    {},
    qualifiedLabel(byId.get(edge.from)) + ' → ' + qualifiedLabel(byId.get(edge.to)) + ' · ' + labelOf(edge)
  );
  shape(group, 'path', {
    d: 'M -10 -4 L -1 0 L -10 4 Z',
    stroke: 'none',
    transform: 'translate(' + end.join(' ') + ') rotate(' + angle + ')',
  });
  shape(group, 'circle', { cx: points[0][0], cy: points[0][1], r: 3.1, stroke: 'none' });
  edgeElements.push({ group, path, edge });
}
function drawNode(layer, box) {
  const { node: n, w, h, shown, extra } = box;
  const color = 'var(--' + n.kind + ')';
  const g = shape(layer, 'g', {
    class: 'node ' + n.kind,
    transform: 'translate(' + box.x + ' ' + box.y + ')',
    'data-id': n.id,
    'data-kind': n.kind,
    role: 'button',
    'aria-label':
      n.kind + ' ' + qualifiedLabel(n) + ', ' + count((n.fields || []).length, n.kind === 'service' ? 'method' : 'member'),
    tabindex: n.id === focused ? 0 : -1,
  });
  shape(g, 'title', {}, qualifiedLabel(n) + ' · Double-click or press Enter to open');
  shape(g, 'rect', {
    class: 'halo',
    x: -3,
    y: -3,
    width: w + 6,
    height: h + 6,
    rx: 13,
    fill: 'none',
    stroke: color,
    'stroke-width': 5,
    opacity: 0,
  });
  shape(g, 'rect', {
    class: 'outline',
    width: w,
    height: h,
    rx: 10,
    fill: 'var(--card)',
    stroke: 'var(--border)',
    'stroke-width': 1.3,
  });
  shape(g, 'path', {
    d: 'M10 0H' + (w - 10) + 'Q' + w + ' 0 ' + w + ' 10V56H0V10Q0 0 10 0Z',
    fill: color,
    opacity: 0.08,
  });
  shape(g, 'rect', { x: 14, y: 14, width: 28, height: 28, rx: 7, fill: color, opacity: 0.17 });
  shape(
    g,
    'text',
    { x: 28, y: 33, fill: color, 'font-size': 14, 'font-family': mono, 'font-weight': 700, 'text-anchor': 'middle' },
    n.kind[0].toUpperCase()
  );
  shape(
    g,
    'text',
    { x: 53, y: 25, fill: 'var(--text)', 'font-family': sans, 'font-size': 15, 'font-weight': 650 },
    shorten(n.label, w - 63, 15, true)
  );
  const owner = ownerLabel(n) || 'No package';
  shape(
    g,
    'text',
    { x: 53, y: 42, fill: 'var(--muted)', 'font-family': mono, 'font-size': 11 },
    shorten(owner, w - 65, 11)
  );
  shape(g, 'path', { d: 'M0 56H' + w, stroke: 'var(--border)' });
  shown.forEach((f, i) => {
    const row = shape(g, 'g', { class: 'field-row', 'font-size': 12, 'font-family': mono });
    shape(row, 'title', {}, f.name + ' · ' + typeLabel(f));
    if (f.kind === 'rpc') {
      const y = headerHeight + i * rpcHeight;
      if (i) shape(row, 'path', { d: 'M14 ' + (y + 2) + 'H' + (w - 14), stroke: 'var(--soft)' });
      shape(row, 'text', { x: 14, y: y + 21, 'font-weight': 600, fill: 'var(--text)' }, shorten(f.name, w - 30));
      for (const [j, label, type, stream] of [
        [0, 'IN', f.requestType, f.requestStreaming],
        [1, 'OUT', f.responseType, f.responseStreaming],
      ]) {
        const line = y + 41 + j * 18;
        shape(row, 'text', { x: 14, y: line, fill: color, 'font-size': 10, 'font-weight': 600 }, label);
        shape(
          row,
          'text',
          { x: 49, y: line, fill: 'var(--muted)', 'font-size': 11.5 },
          shorten((stream ? 'stream ' : '') + type, w - 64, 11.5)
        );
      }
    } else {
      const y = headerHeight + i * rowHeight + 4;
      if (i % 2) shape(row, 'rect', { x: 1, y, width: w - 2, height: rowHeight, fill: 'var(--text)', opacity: 0.027 });
      let left = 14;
      if (f.number !== undefined) {
        shape(row, 'text', { x: left, y: y + 17, 'font-size': 11, fill: 'var(--subtle)' }, String(f.number));
        left += Math.max(22, textWidth(f.number, 11) + 9);
      }
      const remaining = w - left - 30;
      const typeWidth = textWidth(typeLabel(f), 11.5) + 3;
      const rightWidth = Math.min(typeWidth, Math.max(remaining * 0.51, remaining - textWidth(f.name) - 2));
      shape(row, 'text', { x: left, y: y + 17, fill: 'var(--text)' }, shorten(f.name, remaining - rightWidth));
      shape(
        row,
        'text',
        { x: w - 14, y: y + 17, 'font-size': 11.5, fill: color, 'text-anchor': 'end' },
        shorten(typeLabel(f), rightWidth, 11.5)
      );
    }
  });
  if (extra)
    shape(
      g,
      'text',
      { x: 14, y: h - 13, 'font-size': 11, fill: color, 'font-family': sans },
      currentLayout === 'compact'
        ? count(extra, n.kind === 'service' ? 'method' : n.kind === 'enum' ? 'value' : 'field')
        : '+ ' + extra + ' more · Inspect to view all'
    );
  g.addEventListener('click', e => {
    e.stopPropagation();
    if (e.detail !== 2) choose(n.id);
  });
  g.addEventListener('dblclick', e => {
    e.stopPropagation();
    if (!pathMode) navigate(n.id);
  });
  g.addEventListener('contextmenu', e => {
    e.preventDefault();
    contextFor(n.id, e.clientX, e.clientY);
  });
  g.addEventListener('focus', () => {
    focused = n.id;
  });
  nodeElements.set(n.id, g);
}

function paintState() {
  const selected = new Set(matches.map(n => n.id));
  const term = !!search.value.trim();
  const active = matches[matchIndex]?.id;
  const traced = new Set(route);
  for (const [id, row] of rows) {
    const marked = pathSource === id || pathTarget === id || traced.has(id);
    row.classList.toggle('traced', marked);
    row.classList.toggle('marked', inspected === id || selected.has(id));
    row.classList.toggle('current', active === id);
    row.tabIndex = id === focused ? 0 : -1;
    row.setAttribute('aria-pressed', String(inspected === id || marked));
  }
  for (const [id, g] of nodeElements) {
    const marked = pathSource === id || pathTarget === id || traced.has(id);
    const highlighted = marked || inspected === id || selected.has(id);
    const stroke = marked ? 'var(--path)' : highlighted ? 'var(--kind)' : 'var(--border)';
    const dim = (term && !selected.has(id) && !marked) || (route.length && !marked);
    g.setAttribute('opacity', dim ? 0.28 : 1);
    g.setAttribute('tabindex', id === focused ? '0' : '-1');
    g.setAttribute('aria-pressed', String(inspected === id || marked));
    g.querySelector('.outline').setAttribute('stroke', stroke);
    g.querySelector('.outline').setAttribute('stroke-width', highlighted ? 2.2 : 1.35);
    const halo = g.querySelector('.halo');
    halo.setAttribute('opacity', marked || inspected === id || active === id ? 0.24 : 0);
    halo.setAttribute('stroke', stroke);
  }
  for (const { group, path, edge } of edgeElements) {
    const active = routeEdges.has(edge);
    const related = inspected && (inspected === edge.from || inspected === edge.to);
    const accent = edge.kind.startsWith('rpc') ? 'var(--service)' : 'var(--message)';
    const stroke = active ? 'var(--path)' : related || edge.kind.startsWith('rpc') ? accent : 'var(--edge)';
    group.setAttribute('fill', stroke);
    group.setAttribute('stroke', stroke);
    path.setAttribute('stroke-dasharray', edge.kind === 'nested' ? '4 5' : 'none');
    group.setAttribute('opacity', active || related ? 1 : route.length || term ? 0.28 : inspected ? 0.58 : 0.88);
    path.setAttribute('stroke-width', active ? 2.8 : related ? 2.25 : 1.6);
    path.classList.toggle('link-active', active);
  }
}

async function render(preserveView) {
  const version = ++renderVersion;
  const hadFocus = document.activeElement?.classList.contains('node');
  const empty = $('empty');
  empty.hidden = visible.length > 0;
  $('export').disabled = true;
  if (!visible.length) {
    $('graph').setAttribute('aria-busy', 'false');
    scene.replaceChildren();
    positions.clear();
    nodeElements.clear();
    edgeElements = [];
    bounds = null;
    const filtered = graphData.nodes.length > 0;
    empty.querySelector('h2').textContent = filtered ? 'No matching symbols' : 'No symbols in this scope';
    empty.querySelector('p').textContent = filtered
      ? 'Try a different file or package.'
      : 'Open a .proto file and refresh the graph.';
    $('reset').hidden = !filtered;
    return;
  }
  const boxes = new Map(visible.map((node, index) => [node.id, sizeOf(node, index)]));
  const params = layoutGraph(boxes, links);
  $('graph').setAttribute('aria-busy', 'true');
  $('graph').inert = true;
  try {
    const layout = await elk.layout(params.graph);
    if (version !== renderVersion) return;
    const frames = [],
      points = new Map(),
      origins = new Map();
    function visit(parent, left, top) {
      origins.set(parent.id, { left, top });
      for (const child of parent.children || []) {
        const x = left + child.x,
          y = top + child.y;
        const box = params.ids.get(child.id);
        if (box) {
          box.x = x;
          box.y = y;
        } else {
          frames.push({ x, y, width: child.width, height: child.height, label: params.groupNames.get(child.id) });
          visit(child, x, y);
        }
      }
      for (const edge of parent.edges || []) {
        const section = edge.sections?.[0];
        // The root owns edge records even when ELK routes their points in
        // a child container's coordinate system.
        const origin = origins.get(edge.container) || { left, top };
        if (section)
          points.set(
            edge.id,
            [section.startPoint, ...(section.bendPoints || []), section.endPoint].map(p => [
              p.x + origin.left,
              p.y + origin.top,
            ])
          );
      }
    }
    visit(layout, 0, 0);
    const layer = shape(document.createDocumentFragment(), 'g');
    nodeElements = new Map();
    edgeElements = [];
    positions = boxes;
    for (const frame of frames) {
      const g = shape(layer, 'g', { class: 'frame', transform: 'translate(' + frame.x + ' ' + frame.y + ')' });
      shape(g, 'rect', {
        width: frame.width,
        height: frame.height,
        rx: 14,
        fill: 'var(--raised)',
        'fill-opacity': 0.4,
        stroke: 'var(--border)',
        'stroke-dasharray': '5 5',
      });
      shape(
        g,
        'text',
        { x: 16, y: 24, fill: 'var(--muted)', 'font-family': mono, 'font-size': 12 },
        shorten(frame.label, frame.width - 32)
      );
    }
    links.forEach((edge, i) =>
      drawEdge(layer, edge, points.get('e' + i) || fallbackPoints(boxes.get(edge.from), boxes.get(edge.to), edge))
    );
    for (const box of boxes.values()) drawNode(layer, box);
    const changed = !bounds || bounds.width !== layout.width || bounds.height !== layout.height;
    bounds = { width: layout.width, height: layout.height };
    scene.replaceChildren(layer);
    $('graph').setAttribute('tabindex', '-1');
    $('graph').inert = listMode;
    $('export').disabled = $('refresh').disabled;
    paintState();
    if (!preserveView || changed) fit();
    if (hadFocus) focusNode(focused);
  } catch (error) {
    if (version === renderVersion) {
      // Never leave stale cards interactive after a failed layout.
      scene.replaceChildren();
      positions.clear();
      nodeElements.clear();
      edgeElements = [];
      bounds = null;
      empty.hidden = listMode;
      empty.querySelector('h2').textContent = 'Could not draw this diagram';
      empty.querySelector('p').textContent = 'Choose a different layout or narrow the view with filters.';
      $('reset').hidden = true;
      setStatus('Layout failed. Choose another layout or narrow the graph.', true);
      console.error(error);
    }
  } finally {
    if (version === renderVersion) $('graph').setAttribute('aria-busy', 'false');
  }
}
`;
