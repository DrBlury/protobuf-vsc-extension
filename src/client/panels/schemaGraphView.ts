import type { SchemaGraph } from '../../shared/schemaGraph';
import { graphStyles } from './schemaGraphStyles';
import { graphControls } from './schemaGraphControls';
import { graphCanvas } from './schemaGraphCanvas';
import { graphExport } from './schemaGraphExport';

const icons = {
  search: '<circle cx="10" cy="10" r="6.5"/><path d="m15 15 5 5"/>',
  refresh: '<path d="M20 5v6h-6M4 19v-6h6M5 8a8 8 0 0 1 14 0l1 3M4 13l1 3a8 8 0 0 0 14 0"/>',
  download: '<path d="M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5"/>',
  horizontal:
    '<rect x="3" y="8" width="6" height="8" rx="1"/><rect x="15" y="3" width="6" height="7" rx="1"/><rect x="15" y="14" width="6" height="7" rx="1"/><path d="M9 12h3M15 6h-3v12h3"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h1M3 12h1M3 18h1"/>',
  compact:
    '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  filters:
    '<path d="M3 7h3m5 0h10M3 17h10m5 0h3"/><circle cx="8.5" cy="7" r="2.5"/><circle cx="15.5" cy="17" r="2.5"/>',
  group: '<rect x="3" y="3" width="18" height="18" rx="3" stroke-dasharray="3 3"/><path d="M7 8h10v3H7zm0 6h7v2H7z"/>',
  trace:
    '<circle cx="5" cy="17" r="3"/><circle cx="19" cy="7" r="3"/><path d="M8 17h10a2.5 2.5 0 0 0 0-5H6a2.5 2.5 0 0 1 0-5h10"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  plus: '<path d="M4 12h16M12 4v16"/>',
  minus: '<path d="M4 12h16"/>',
  fit: '<path d="M8 4H4v4m12-4h4v4M4 16v4h4m8 0h4v-4"/><rect x="8" y="9" width="8" height="6" rx="1"/>',
  back: '<path d="m15 5-7 7 7 7"/>',
  next: '<path d="m9 5 7 7-7 7"/>',
  external: '<path d="M13 4h7v7m0-7L10 14m-1-9H4v15h15v-5"/>',
  copy: '<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 5V3H4v12h1"/>',
};
const icon = (id: keyof typeof icons) =>
  '<svg class="icon" aria-hidden="true" viewBox="0 0 24 24">' + icons[id] + '</svg>';
const button = (id: string, title: string, image: keyof typeof icons, attrs = '') =>
  '<button id="' + id + '" title="' + title + '" aria-label="' + title + '" ' + attrs + '>' + icon(image) + '</button>';

export function renderSchemaGraph(
  graph: SchemaGraph,
  source: string,
  nonce: string,
  asset: (name: string) => string
): string {
  const csp = [
    "default-src 'none'",
    `img-src ${source} data:`,
    `style-src ${source} 'unsafe-inline'`,
    `font-src ${source}`,
    `script-src 'nonce-${nonce}' ${source}`,
  ].join('; ');
  const initialData = JSON.stringify(graph).replace(/</g, '\\u003c');
  const libraries = ['d3.min.js', 'elk.bundled.js', 'jspdf.umd.min.js']
    .map(file => `<script nonce="${nonce}" src="${asset(file)}"></script>`)
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Protobuf Schema Graph</title>
  <style>${graphStyles}</style>
</head>
<body>
  <header>
    <div class="brand">
      <svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true">
        <path d="M9 16h7V8h7M16 16v8h7" fill="none" stroke="var(--message)" stroke-width="2.5" stroke-linejoin="round"/>
        <rect x="1" y="10" width="12" height="12" rx="3" fill="var(--message)"/>
        <rect x="21" y="3" width="10" height="10" rx="3" fill="var(--service)"/>
        <rect x="21" y="19" width="10" height="10" rx="3" fill="var(--enum)"/>
      </svg>
      <h1>Schema graph</h1>
    </div>
    <div class="find" role="search">
      ${icon('search')}
      <input id="search-box" type="search" aria-label="Find a type, field or RPC" placeholder="Find a type, field or RPC" title="Enter cycles matches · Ctrl/Cmd+Enter opens the match" autocomplete="off" spellcheck="false">
      <kbd id="search-key">/</kbd>
      <span id="matches" aria-live="polite"></span>
      <div id="search-actions" hidden>
        ${button('previous', 'Previous match (Shift+Enter)', 'back')}
        ${button('next', 'Next match (Enter)', 'next')}
        ${button('clear-search', 'Clear search', 'close')}
      </div>
    </div>
    <div class="actions">
      <select aria-label="Graph scope" id="scope" title="Choose graph scope">
        <option value="workspace">Workspace</option><option value="file">File + imports</option>
      </select>
      ${button('refresh', 'Refresh graph (F5)', 'refresh')}
      <button id="export" class="primary" aria-label="Export graph" aria-controls="export-menu" aria-expanded="false">${icon('download')}<span>Export</span></button>
    </div>
  </header>
  <nav aria-label="Graph controls">
    <div class="segment" role="group" aria-label="Layout">
      ${button('horizontal', 'Horizontal layout', 'horizontal', 'aria-pressed="true"')}
      ${button('vertical', 'Vertical layout', 'horizontal', 'aria-pressed="false"')}
      ${button('compact', 'Compact layout', 'compact', 'aria-pressed="false"')}
      ${button('list-layout', 'Symbol list', 'list', 'aria-pressed="false"')}
    </div>
    <button id="filters" aria-label="Filter types" title="Filter types" aria-controls="filter-menu" aria-expanded="false">${icon('filters')}<span>Filters</span><strong id="filter-count" hidden></strong></button>
    <button id="toggle-group" aria-label="Group by package" title="Group by package" aria-pressed="false">${icon('group')}<span>Group by package</span></button>
    <button id="path-mode" aria-label="Trace path" title="Trace a directed path" aria-pressed="false">${icon('trace')}<span>Trace path</span></button>
    <div class="legend" aria-label="Visible types">
      <span class="service"><b>S</b><span id="services"></span></span>
      <span class="message"><b>M</b><span id="messages"></span></span>
      <span class="enum"><b>E</b><span id="enums"></span></span>
    </div>
  </nav>

  <main>
    <div id="viewport">
      <svg id="graph" role="group" aria-label="Schema diagram" aria-describedby="graph-hint" tabindex="0"></svg>
      <div id="outline" aria-label="Schema symbols" role="group" hidden></div>
      <div id="empty" hidden><h2></h2><p></p><button id="reset">Reset filters</button></div>
      <div id="trace-banner" hidden><span></span>${button('clear-path', 'Clear trace', 'close')}</div>
      <div id="zoom" role="group" aria-label="Zoom controls">
        ${button('zoom-out', 'Zoom out (-)', 'minus')}
        <button id="zoom-level" title="Actual size" aria-label="Actual size">100%</button>
        ${button('zoom-in', 'Zoom in (+)', 'plus')}
        ${button('fit', 'Fit graph (0)', 'fit')}
      </div>
    </div>
    <aside id="inspector" hidden aria-label="Symbol details">
      <div class="inspector-head"><span class="eyebrow">Definition</span>${button('close-inspector', 'Close details', 'close')}</div>
      <div id="detail-content"></div>
      <div class="inspector-controls">
        <button id="open-definition" class="primary">${icon('external')}Open definition</button>
        ${button('copy-id', 'Copy full name', 'copy')}
      </div>
    </aside>
  </main>

  <footer>
    <span id="status" role="status">Laying out schema…</span>
    <span id="graph-hint">Space inspects · Enter opens · 0 fits the graph</span>
  </footer>

  <section id="filter-menu" class="popup" aria-label="Filters" hidden>
    <div class="inspector-head"><strong>Filters</strong><button id="reset-filters">Reset</button></div>
    <label>Package<select id="filter-package"></select></label>
    <label>File<select id="filter-file"></select></label>
    <label class="check"><input type="checkbox" id="toggle-enums" checked>Show enums</label>
    <label class="check"><input type="checkbox" id="toggle-orphans">Only unreferenced types</label>
  </section>
  <section id="export-menu" class="popup" aria-label="Export graph" hidden>
    <button id="export-svg">SVG<span>Vector</span></button>
    <button id="export-png">PNG<span>Image</span></button>
    <button id="export-pdf">PDF<span>Document</span></button>
  </section>
  <section id="context-menu" class="popup" aria-label="Symbol actions" hidden>
    <button data-action="goto">Go to definition</button>
    <button data-action="copy-name">Copy name</button>
    <button data-action="copy-full">Copy full name</button>
    <button data-action="path-from">Trace from here</button>
    <button data-action="path-to">Trace to here</button>
  </section>
  ${libraries}
  <script nonce="${nonce}">
  'use strict';
  let graphData = ${initialData};
  ${graphControls}
  ${graphCanvas}
  ${graphExport}
  start();
  </script>
</body>
</html>`;
}
