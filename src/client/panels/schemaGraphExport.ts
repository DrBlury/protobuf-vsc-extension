// Exports use the full scene bounds, never the transient pan/zoom matrix.
// Resolve the host theme before handing the result to an offline image viewer.
export const graphExport = String.raw`
function standaloneGraph() {
  const box = scene.getBBox();
  const width = Math.ceil(box.width) + 64,
    height = Math.ceil(box.height) + 64;
  const output = document.createElementNS(NS, 'svg');
  output.setAttribute('width', width);
  output.setAttribute('height', height);
  output.setAttribute('viewBox', [box.x - 32, box.y - 32, width, height].join(' '));
  shape(output, 'title', {}, 'Protobuf schema graph');
  shape(output, 'rect', {
    x: box.x - 32,
    y: box.y - 32,
    width,
    height,
    fill: getComputedStyle(viewport).backgroundColor,
  });
  const art = scene.cloneNode(true);
  art.removeAttribute('transform');
  art.removeAttribute('id');
  const originals = scene.querySelectorAll('*');
  const attributes = [
    'fill',
    'fill-opacity',
    'stroke',
    'stroke-width',
    'stroke-dasharray',
    'stroke-linecap',
    'stroke-linejoin',
    'opacity',
  ];
  const type = ['font-family', 'font-size', 'font-weight', 'text-anchor'];
  art.querySelectorAll('*').forEach((el, i) => {
    const original = originals[i],
      style = getComputedStyle(original);
    if (el.tagName === 'g') el.removeAttribute('font-family');
    if (el.tagName !== 'title') {
      for (const attr of el.tagName === 'text' ? attributes.concat(type) : attributes) {
        const value = style.getPropertyValue(attr);
        if (value) el.setAttribute(attr, value);
      }
    }
    for (const attr of ['class', 'tabindex', 'aria-label', 'role', 'aria-pressed', 'data-kind', 'data-id'])
      el.removeAttribute(attr);
  });
  art.querySelectorAll('title').forEach(el => el.remove());
  output.appendChild(art);
  return { width, height, data: new XMLSerializer().serializeToString(output) };
}

async function exportGraph(format) {
  if (!bounds || $('export').disabled) return;
  const version = renderVersion;
  $('export').disabled = true;
  setStatus('Preparing ' + format.toUpperCase() + '…');
  try {
    const { width, height, data } = standaloneGraph();
    if (data.length > 32 * 1024 * 1024) throw Error('Narrow the graph before exporting.');
    if (format === 'svg') {
      vscode.postMessage({ type: 'export', format, data });
      return;
    }
    const scale = Math.min(2, 8192 / Math.max(width, height), Math.sqrt(16000000 / (width * height)));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(width * scale));
    canvas.height = Math.max(1, Math.floor(height * scale));
    const image = new Image();
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(data);
    await image.decode();
    // The user can change filters, layout or scope during rasterization.
    if (version !== renderVersion || $('refresh').disabled) return;
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    let output = canvas.toDataURL('image/png');
    if (format === 'pdf') {
      const w = canvas.width / 2,
        h = canvas.height / 2;
      const pdf = new window.jspdf.jsPDF({
        orientation: w >= h ? 'landscape' : 'portrait',
        unit: 'pt',
        format: [w, h],
        compress: true,
      });
      pdf.addImage(output, 'PNG', 0, 0, w, h, undefined, 'FAST');
      output = pdf.output('datauristring');
    }
    const bytes = output.split(',')[1];
    if (!bytes) throw Error('Image conversion failed.');
    vscode.postMessage({ type: 'export', format, data: bytes });
  } catch {
    if (version === renderVersion) setStatus('Could not export. Try a smaller graph or switch to SVG.', true);
  } finally {
    if (version === renderVersion) $('export').disabled = !bounds || $('refresh').disabled;
  }
}
`;
