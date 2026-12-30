// Runs in the webview. Keep strings from the language server in text nodes,
// never HTML, selector strings or executable attributes.
export const graphControls = String.raw`
const vscode = acquireVsCodeApi();
const $ = id => document.getElementById(id);
const filterFile = $('filter-file'),
  filterPackage = $('filter-package'),
  search = $('search-box');
const inspector = $('inspector'),
  traceBanner = $('trace-banner'),
  viewport = $('viewport');
let selectedPackage = '',
  selectedFile = '',
  currentLayout = innerWidth < 650 ? 'vertical' : 'horizontal';
const narrow = matchMedia('(max-width:575px)'),
  outline = $('outline');
let listMode = narrow.matches;
const rows = new Map();
let visible = [],
  links = [],
  byId = new Map(),
  orphans = new Set(),
  matches = [],
  matchIndex = -1;
let inspected = '',
  focused = '',
  contextId = '',
  menu = null,
  trigger = null;
let pathMode = false,
  pathSource = '',
  pathTarget = '',
  route = [],
  routeEdges = new Set();
const pressed = id => $(id).getAttribute('aria-pressed') === 'true';
const setPressed = (id, value) => $(id).setAttribute('aria-pressed', String(value));
const fullName = n => n.fullName || n.id;
const sourceLabels = new Map(),
  sharedLabels = new Set();
function identifySymbols(nodes) {
  sourceLabels.clear();
  sharedLabels.clear();
  const names = new Set(), copies = new Map();
  for (const n of nodes) {
    if (names.has(n.label)) sharedLabels.add(n.label);
    names.add(n.label);
    const name = fullName(n);
    if (!copies.has(name)) copies.set(name, []);
    copies.get(name).push(n);
  }
  // Show just enough of each path to distinguish copies in different roots.
  for (const group of copies.values()) {
    if (group.length < 2) continue;
    const paths = group.map(n => n.file.split(/[\\/]/));
    const counts = new Map();
    for (const parts of paths) {
      for (let i = 0; i < parts.length; i++) {
        const suffix = parts.slice(i).join('/');
        counts.set(suffix, (counts.get(suffix) || 0) + 1);
      }
    }
    group.forEach((n, i) => {
      const parts = paths[i];
      let start = parts.length - 1;
      while (start && counts.get(parts.slice(start).join('/')) > 1) start--;
      const path = parts.slice(start).join('/');
      sourceLabels.set(n.id, counts.get(path) > 1 ? n.uri || path : path);
    });
  }
}
const qualifiedLabel = n => [fullName(n), sourceLabels.get(n.id)].filter(Boolean).join(' · ');
const symbolLabel = n => sharedLabels.has(n.label) ? qualifiedLabel(n) : n.label;
const ownerLabel = n => [sourceLabels.get(n.id), fullName(n).split('.').slice(0, -1).join('.')].filter(Boolean).join(' · ');
const count = (n, label) => n + ' ' + label + (n === 1 ? '' : 's');
const tag = (parent, name, className, value) => {
  const item = document.createElement(name);
  if (className) item.className = className;
  if (value !== undefined) item.textContent = value;
  parent.appendChild(item);
  return item;
};
function setStatus(text, error = false) {
  $('status').textContent = text;
  $('status').title = text;
  $('status').classList.toggle('error', error);
}
function summary() {
  const unreferenced = visible.filter(n => orphans.has(n.id)).length;
  setStatus(
    count(visible.length, 'symbol') + '  ·  ' + count(links.length, 'link') + '  ·  ' + unreferenced + ' unreferenced'
  );
}
function populateFilters(data) {
  const packages = [...new Set(data.nodes.map(n => n.package || '@'))].sort();
  const sources = new Set();
  for (const n of data.nodes) {
    if (n.file) sources.add(n.file);
    for (const field of n.fields || []) {
      if (field.file) sources.add(field.file);
    }
  }
  const files = [...sources].sort();
  const parts = files.map(file => file.split(/[\\/]/));
  const names = new Map();
  parts.forEach(path => names.set(path.at(-1), (names.get(path.at(-1)) || 0) + 1));
  filterPackage.replaceChildren(
    new Option('All Packages', ''),
    ...packages.map(p => new Option(p === '@' ? 'No package' : p, p))
  );
  filterFile.replaceChildren(
    new Option('All Files', ''),
    ...files.map((file, i) => {
      const base = parts[i].at(-1);
      // Keep distinct full paths as values even for repeated basenames.
      return new Option(names.get(base) > 1 ? file : base, file);
    })
  );
  if (!packages.includes(selectedPackage)) selectedPackage = '';
  if (!files.includes(selectedFile)) selectedFile = '';
  filterPackage.value = selectedPackage;
  filterFile.value = selectedFile;
}
function symbolsInFile(nodes, file) {
  if (!file) return nodes;
  const result = [];
  for (const node of nodes) {
    const fields = node.fields || [];
    if (!fields.some(f => f.file)) {
      if (node.file === file) result.push(node);
      continue;
    }
    // Extension rows live on their target card, which can be declared in a
    // different file. Preserve the index the extension host needs to navigate.
    const included = [];
    fields.forEach((f, index) => {
      if ((f.file || node.file) === file) included.push({ ...f, sourceIndex: index });
    });
    if (included.length || node.file === file) result.push({ ...node, fields: included });
  }
  return result;
}
function getOrphanIds(nodes, edges) {
  const incoming = new Set(edges.filter(e => e.kind !== 'nested' && e.from !== e.to).map(e => e.to));
  return new Set(nodes.filter(n => n.kind !== 'service' && !incoming.has(n.id)).map(n => n.id));
}
function findPath(start, end, edges, selectedEdges = new Set()) {
  if (!start || !end) return [];
  const adjacency = new Map();
  for (const edge of edges) {
    if (!adjacency.has(edge.from)) adjacency.set(edge.from, new Map());
    const destinations = adjacency.get(edge.from);
    // Trace a single link for each step, preferring a typed reference over
    // containment when a field uses a nested declaration.
    if (!destinations.has(edge.to) || destinations.get(edge.to).kind === 'nested') {
      destinations.set(edge.to, edge);
    }
  }
  const queue = [start],
    parent = new Map([[start, null]]);
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i];
    if (id === end) {
      const result = [];
      for (let step = id; step !== null; step = parent.get(step)) {
        result.push(step);
        const from = parent.get(step);
        if (from !== null) selectedEdges.add(adjacency.get(from).get(step));
      }
      return result.reverse();
    }
    for (const to of adjacency.get(id)?.keys() || []) {
      if (!parent.has(to)) {
        parent.set(to, id);
        queue.push(to);
      }
    }
  }
  return [];
}

function setPath(active, from = '', to = '') {
  if (!byId.has(from)) from = '';
  if (!byId.has(to)) to = '';
  pathMode = active;
  pathSource = from;
  pathTarget = to;
  if (active) {
    inspected = '';
    inspector.hidden = true;
  }
  routeEdges = new Set();
  route = findPath(from, to, links, routeEdges);
  traceBanner.hidden = !active;
  outline.classList.toggle('tracing', active);
  setPressed('path-mode', active);
  const a = from && symbolLabel(byId.get(from)),
    b = to && symbolLabel(byId.get(to));
  const message =
    !from && !to
      ? 'Choose a starting symbol'
      : !from
        ? 'Choose a start for ' + b
        : !to
          ? 'From ' + a + ' · Choose a destination'
          : !route.length
            ? 'No directed path from ' + a + ' to ' + b
            : route.map(id => symbolLabel(byId.get(id))).join(' → ') + '  ·  ' + count(route.length - 1, 'link');
  traceBanner.querySelector('span').textContent = message;
  traceBanner.title = message;
  if (active) setStatus(message);
  else summary();
  paintState();
}
function choose(id) {
  if (!byId.has(id)) return;
  focused = id;
  if (pathMode) {
    if (pathSource && pathTarget) setPath(true, id);
    else if (!pathSource) setPath(true, id, pathTarget);
    else setPath(true, pathSource, id);
  } else {
    inspect(id);
  }
}
function navigate(id, field) {
  const node = byId.get(id);
  if (node) vscode.postMessage({ type: 'navigate', id, field: node.fields?.[field]?.sourceIndex ?? field });
}
function labelOf(edge) {
  if (edge.kind === 'rpcRequest') return edge.label + ' · Request';
  if (edge.kind === 'rpcResponse') return edge.label + ' · Response';
  if (edge.kind === 'nested') return 'Nested type';
  if (edge.kind === 'extend') return edge.label + ' · Extension';
  return edge.label;
}
function inspect(id) {
  const node = byId.get(id);
  inspected = node ? id : '';
  inspector.hidden = !node;
  if (!node) {
    paintState();
    return;
  }
  const content = $('detail-content');
  content.replaceChildren();
  content.className = node.kind;
  content.scrollTop = 0;
  const heading = tag(content, 'h2');
  tag(heading, 'span', 'kind', node.kind[0].toUpperCase());
  tag(heading, 'span', '', node.label);
  tag(content, 'p', '', fullName(node));
  const file = sourceLabels.get(id) || String(node.file || '')
    .split(/[\\/]/)
    .at(-1);
  tag(content, 'p', 'location', file + (node.nameRange ? '  ·  Line ' + (node.nameRange.start.line + 1) : '')).title =
    node.file;
  const fields = node.fields || [];
  if (fields.length) {
    const heading = node.kind === 'service' ? 'Methods' : node.kind === 'enum' ? 'Values' : 'Fields';
    tag(content, 'h3', 'detail-title', heading + '  ·  ' + fields.length);
    fields.forEach((f, i) => {
      const row = tag(content, 'button', 'member');
      row.title = 'Open ' + f.name + ' in the editor';
      if (f.number !== undefined) tag(row, 'span', 'number', f.number);
      const label = tag(row, 'span', 'label', f.name);
      if (f.kind === 'rpc') {
        tag(label, 'span', 'description', f.type);
      } else {
        const modifier = f.optional ? 'optional ' : f.repeated ? 'repeated ' : f.required ? 'required ' : '';
        tag(row, 'span', 'value', modifier + f.type);
      }
      row.onclick = () => navigate(id, i);
    });
  }
  for (const [key, other, heading] of [
    ['from', 'to', 'References'],
    ['to', 'from', 'Referenced by'],
  ]) {
    const edges = links.filter(e => e[key] === id);
    if (!edges.length) continue;
    tag(content, 'h3', 'detail-title', heading + '  ·  ' + edges.length);
    edges.forEach(edge => {
      const next = byId.get(edge[other]);
      const row = tag(content, 'button', next.kind);
      row.title = qualifiedLabel(next);
      const label = tag(row, 'span', '', symbolLabel(next));
      tag(label, 'span', 'description', labelOf(edge));
      tag(row, 'span', 'kind', next.kind[0].toUpperCase());
      row.onclick = () => {
        inspect(next.id);
        centerNode(next.id, true);
      };
    });
  }
  paintState();
}
function searchMatches(reset = true) {
  const term = search.value.trim().toLowerCase();
  if (reset) matchIndex = -1;
  matches = term
    ? visible.filter(n =>
        [fullName(n), n.label, ...(n.fields || []).map(f => f.name)].some(v => v.toLowerCase().includes(term))
      )
    : [];
  $('search-actions').hidden = !term;
  $('search-key').hidden = !!term;
  $('previous').disabled = $('next').disabled = !matches.length;
  $('matches').textContent = !term
    ? ''
    : matchIndex >= 0
      ? matchIndex + 1 + ' / ' + matches.length
      : matches.length + ' of ' + visible.length;
  paintState();
}
function searchNext(delta) {
  if (!matches.length) return;
  matchIndex =
    matchIndex < 0 ? (delta === 1 ? 0 : matches.length - 1) : (matchIndex + delta + matches.length) % matches.length;
  const id = matches[matchIndex].id;
  searchMatches(false);
  if (inspected) inspect(id);
  centerNode(id, false);
}
function resetFilters() {
  filterPackage.value = filterFile.value = selectedPackage = selectedFile = '';
  $('toggle-enums').checked = true;
  $('toggle-orphans').checked = false;
  rebuild();
}
// At phone and split-pane widths a fitted diagram can shrink to a
// fraction of normal text size. Keep the same symbols and actions available
// without asking readers to pan across a large canvas.
function renderOutline() {
  const restore = outline.contains(document.activeElement);
  outline.hidden = !listMode || !visible.length;
  $('graph').inert = listMode;
  $('graph').setAttribute('aria-hidden', String(listMode));
  $('zoom').hidden = listMode;
  $('export').title = listMode ? 'Export the underlying diagram' : 'Export graph';
  setPressed('list-layout', listMode);
  rows.clear();
  const content = document.createDocumentFragment();
  if (listMode) {
    const grouped = pressed('toggle-group');
    let previous;
    for (const n of visible) {
      const pkg = n.package || 'No package';
      if (grouped && pkg !== previous) tag(content, 'h2', 'detail-title', pkg);
      previous = pkg;
      const row = tag(content, 'button', 'symbol ' + n.kind);
      row.dataset.id = n.id;
      row.tabIndex = focused === n.id ? 0 : -1;
      row.title = qualifiedLabel(n);
      row.setAttribute('aria-label', n.kind + ' ' + qualifiedLabel(n));
      tag(row, 'span', 'kind', n.kind[0].toUpperCase());
      const name = tag(row, 'span', '', n.label);
      const owner = ownerLabel(n);
      const source = String(n.file || '')
        .split(/[\\/]/)
        .at(-1);
      tag(name, 'span', 'source', owner && (!grouped || owner !== n.package) ? owner : source);
      tag(
        row,
        'span',
        'members',
        count(n.fields?.length || 0, n.kind === 'service' ? 'method' : n.kind === 'enum' ? 'value' : 'field')
      );
      row.onclick = () => choose(n.id);
      row.onfocus = () => {
        focused = n.id;
      };
      row.oncontextmenu = e => {
        e.preventDefault();
        contextFor(n.id, e.clientX, e.clientY);
      };
      rows.set(n.id, row);
    }
  }
  outline.replaceChildren(content);
  if (restore) focusNode(focused);
}
function rebuild(preserveView = false) {
  const showEnums = $('toggle-enums').checked,
    roots = $('toggle-orphans').checked;
  const applied = [selectedPackage, selectedFile, !showEnums, roots].filter(Boolean).length;
  $('filter-count').hidden = !applied;
  $('filter-count').textContent = String(applied);
  orphans = getOrphanIds(graphData.nodes, graphData.edges);
  visible = symbolsInFile(graphData.nodes, selectedFile).filter(
    n =>
      (showEnums || n.kind !== 'enum') &&
      (!selectedPackage || selectedPackage === (n.package || '@')) &&
      (!roots || orphans.has(n.id))
  );
  byId = new Map(visible.map(n => [n.id, n]));
  identifySymbols(visible);
  links = graphData.edges.filter(e =>
    byId.has(e.from) && byId.has(e.to) && (!selectedFile || (e.file || byId.get(e.from).file) === selectedFile)
  );
  for (const kind of ['message', 'enum', 'service']) {
    $(kind + 's').textContent = count(visible.filter(n => n.kind === kind).length, kind);
  }
  for (const layout of ['horizontal', 'vertical', 'compact']) setPressed(layout, !listMode && currentLayout === layout);
  if (listMode && pressed('toggle-group')) visible.sort((a, b) => (a.package || '').localeCompare(b.package || ''));
  if (!byId.has(focused)) focused = visible[0]?.id || '';
  renderOutline();
  if (inspected) inspect(inspected);
  if (pathMode) setPath(true, byId.has(pathSource) ? pathSource : '', byId.has(pathTarget) ? pathTarget : '');
  else summary();
  searchMatches();
  void render(preserveView);
}
function reconcileSelection(nodes) {
  // IDs are local to a graph. A refresh can give a previously selected ID to
  // a different file when a second copy of the same symbol appears or leaves.
  const remap = id => {
    const old = byId.get(id);
    if (!old) return '';
    return nodes.find(n => (n.uri || n.file) === (old.uri || old.file) && fullName(n) === fullName(old))?.id || '';
  };
  inspected = remap(inspected);
  focused = remap(focused);
  pathSource = remap(pathSource);
  pathTarget = remap(pathTarget);
  if (!inspected) inspector.hidden = true;
  if (menu === $('context-menu')) closeMenu();
}
function receiveGraph(data) {
  const unchanged = graphData.scope === data.scope && graphData.sourceUri === data.sourceUri;
  reconcileSelection(data.nodes);
  graphData = data;
  $('scope').value = data.scope || 'workspace';
  $('scope').querySelector('[value=file]').disabled = !data.sourceUri;
  $('refresh').disabled = false;
  $('scope').disabled = false;
  populateFilters(data);
  rebuild(unchanged && !!scene.firstChild);
}
function refresh() {
  if ($('refresh').disabled) return;
  setStatus('Refreshing schema…');
  $('refresh').disabled = true;
  $('export').disabled = true;
  $('scope').disabled = true;
  vscode.postMessage({ type: 'refresh', scope: $('scope').value });
}

function closeMenu(returnFocus = false) {
  if (!menu) return;
  menu.hidden = true;
  trigger?.setAttribute('aria-expanded', 'false');
  const button = trigger;
  menu = trigger = null;
  if (returnFocus) {
    if (button) button.focus({ preventScroll: true });
    else focusNode(contextId);
  }
}
function openMenu(box, button, x, y) {
  const closing = menu === box;
  closeMenu();
  if (closing && button) return;
  menu = box;
  trigger = button;
  if (button) {
    button.setAttribute('aria-expanded', 'true');
    const rect = button.getBoundingClientRect();
    x = rect.left;
    y = rect.bottom + 6;
  }
  box.hidden = false;
  if (button?.id === 'export') x = button.getBoundingClientRect().right - box.offsetWidth;
  box.style.left = Math.max(10, Math.min(x, innerWidth - box.offsetWidth - 10)) + 'px';
  box.style.top = Math.max(10, Math.min(y, innerHeight - box.offsetHeight - 10)) + 'px';
  box.querySelector('button,select')?.focus({ preventScroll: true });
}
function contextFor(id, x, y) {
  focused = contextId = id;
  openMenu($('context-menu'), null, x, y);
}
function bindMenus() {
  $('filters').onclick = () => openMenu($('filter-menu'), $('filters'));
  $('export').onclick = () => openMenu($('export-menu'), $('export'));
  $('context-menu').onclick = e => {
    const action = e.target.closest('button')?.dataset.action;
    if (!action) return;
    closeMenu(true);
    if (action === 'goto') navigate(contextId);
    if (action.startsWith('copy-')) vscode.postMessage({ type: 'copy', id: contextId, full: action === 'copy-full' });
    if (action === 'path-from') setPath(true, contextId);
    if (action === 'path-to') setPath(true, pathSource, contextId);
  };
  document.addEventListener('pointerdown', e => {
    if (menu && !menu.contains(e.target) && !trigger?.contains(e.target)) closeMenu();
  });
  document.addEventListener('focusin', e => {
    if (menu && !menu.contains(e.target) && e.target !== trigger) closeMenu();
  });
  window.addEventListener('resize', () => closeMenu());
}
function keyAction(event) {
  const { key, target } = event;
  const editing = target.matches('input,select');
  if (((event.ctrlKey || event.metaKey) && key.toLowerCase() === 'f') || (key === '/' && !editing)) {
    event.preventDefault();
    closeMenu();
    search.focus();
    search.select();
    return;
  }
  if (key === 'F5') {
    event.preventDefault();
    refresh();
    return;
  }
  if (key === 'Escape') {
    event.preventDefault();
    if (menu) {
      closeMenu(true);
      return;
    }
    search.value = '';
    searchMatches();
    setPath(false);
    inspect('');
    if (!editing) focusNode(focused);
    return;
  }
  if (target === search && key === 'Enter') {
    event.preventDefault();
    if ((event.metaKey || event.ctrlKey) && matches.length) {
      const match = matches[Math.max(0, matchIndex)];
      const term = search.value.trim().toLowerCase();
      const field = fullName(match).toLowerCase().includes(term)
        ? -1
        : (match.fields || []).findIndex(f => f.name.toLowerCase().includes(term));
      navigate(match.id, field < 0 ? undefined : field);
    } else searchNext(event.shiftKey ? -1 : 1);
    return;
  }
  if (editing || event.ctrlKey || event.metaKey || event.altKey || menu) return;
  if (!listMode && (key === '0' || key === '-' || key === '=' || key === '+')) {
    event.preventDefault();
    if (key === '0') fit();
    else zoomBy(key === '-' ? 0.8 : 1.25);
    return;
  }
  const current = target.closest('.node,.symbol');
  if (!current && target !== $('graph')) return;
  const id = current?.dataset.id || focused;
  if (!id || !byId.has(id)) return;
  if (key.startsWith('Arrow') || key === 'Home' || key === 'End') {
    event.preventDefault();
    const delta = key === 'ArrowLeft' || key === 'ArrowUp' ? -1 : 1;
    const index =
      key === 'Home'
        ? 0
        : key === 'End'
          ? visible.length - 1
          : (visible.findIndex(n => n.id === id) + delta + visible.length) % visible.length;
    centerNode(visible[index].id, true);
  } else if (key === 'Enter' || key === ' ') {
    event.preventDefault();
    if (pathMode) choose(id);
    else if (key === ' ') {
      choose(id);
      $('close-inspector').focus({ preventScroll: true });
    } else navigate(id);
  } else if (key === 'ContextMenu' || (key === 'F10' && event.shiftKey)) {
    event.preventDefault();
    const rect = (current || nodeElements.get(id)).getBoundingClientRect();
    contextFor(id, rect.left + 20, rect.top + 28);
  }
}

function start() {
  const scheme = matchMedia('(prefers-color-scheme:light)');
  const theme = () => document.documentElement.classList.toggle('light', scheme.matches);
  scheme.addEventListener('change', theme);
  theme();
  bindMenus();
  $('scope').onchange = $('refresh').onclick = refresh;
  $('previous').onclick = () => searchNext(-1);
  $('next').onclick = () => searchNext(1);
  $('clear-search').onclick = () => {
    search.value = '';
    searchMatches();
    search.focus();
  };
  search.oninput = () => {
    searchMatches();
    if (listMode && matches.length) rows.get(matches[0].id)?.scrollIntoView({ block: 'nearest' });
  };
  filterFile.onchange = () => {
    selectedFile = filterFile.value;
    rebuild();
  };
  filterPackage.onchange = () => {
    selectedPackage = filterPackage.value;
    rebuild();
  };
  $('toggle-enums').onchange = $('toggle-orphans').onchange = () => rebuild();
  $('reset-filters').onclick = $('reset').onclick = () => {
    closeMenu(true);
    resetFilters();
  };
  $('toggle-group').onclick = () => {
    setPressed('toggle-group', !pressed('toggle-group'));
    rebuild();
  };
  for (const id of ['horizontal', 'vertical', 'compact'])
    $(id).onclick = () => {
      currentLayout = id;
      listMode = false;
      rebuild();
    };
  $('list-layout').onclick = () => {
    listMode = true;
    rebuild(true);
  };
  narrow.addEventListener('change', () => {
    listMode = narrow.matches;
    rebuild(true);
  });
  $('path-mode').onclick = () => setPath(!pathMode);
  $('clear-path').onclick = () => setPath(false);
  $('open-definition').onclick = () => navigate(inspected);
  $('copy-id').onclick = () => vscode.postMessage({ type: 'copy', id: inspected, full: true });
  $('close-inspector').onclick = () => {
    inspect('');
    focusNode(focused);
  };
  $('zoom-out').onclick = () => zoomBy(0.8);
  $('zoom-in').onclick = () => zoomBy(1.25);
  $('zoom-level').onclick = () => zoomTo(1);
  $('fit').onclick = () => fit();
  for (const type of ['svg', 'png', 'pdf'])
    $('export-' + type).onclick = () => {
      closeMenu(true);
      void exportGraph(type);
    };
  document.addEventListener('keydown', keyAction);
  window.addEventListener('message', event => {
    const { type, payload, message } = event.data || {};
    if (type === 'graph-data' && payload) receiveGraph(payload);
    if (type === 'graph-error' || type === 'graph-notice') {
      setStatus(message, type === 'graph-error');
    }
  });
  receiveGraph(graphData);
}
`;
