// Optional styles and progressively enhanced series in the sandbox. Every value is readable even
// when the HTML is saved without the helper. The same markup works for forecasts, scores and prices.
export const CARD_STYLES = `
.aux-card {
  box-sizing: border-box;
  max-width: 100%;
  padding: clamp(14px, 4vw, 24px);
  background: var(--surface-primary);
  border: 1px solid var(--border);
  border-radius: 16px;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
  container-type: inline-size;
}
.aux-card h2 { margin: 0; font-size: 16px; line-height: 1.35; font-weight: 600; }
.aux-card small, .aux-card summary { color: var(--muted-foreground); font-size: 13px; }
.aux-card summary { cursor: pointer; margin-block-start: 14px; }
.aux-card .aux-value { font-size: clamp(24px, 6cqi, 32px); line-height: 1.25; font-weight: 600; margin-block: 8px 2px; }
.aux-card ol { padding: 0; margin: 12px 0 0; list-style: none; }
.aux-card li { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 12px; padding: 7px 0; }
.aux-card li small { grid-column: 1 / -1; }
.aux-card li data, .aux-card li b { font-weight: 600; text-align: end; }
.aux-card li:hover { background: var(--muted); }
@container (min-width: 440px) {
  .aux-card li:has(small) { grid-template-columns: 7em minmax(0, 1fr) auto; align-items: baseline; }
  .aux-card li small { grid-row: 1; grid-column: 2; }
}
.aux-trend-plot { margin-top: 14px; outline-offset: 4px; cursor: crosshair; }
.aux-trend-plot:focus-visible { outline: 2px solid var(--ring); }
.aux-trend-plot svg { display: block; width: 100%; height: clamp(110px, 32cqi, 176px); }
.aux-trend-plot output { font-size: 13px; font-weight: 500; }
.aux-trend-plot footer { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; color: var(--muted-foreground); }
`;

// Serialized into the sandboxed visual. Keep all dependencies local to this function.
export function drawTrends() {
  for (const list of document.querySelectorAll<HTMLOListElement>('.aux-card details > ol.aux-trend')) {
    const points = Array.from(list.children, row => {
      const data = row.querySelector('data');
      const label = row.querySelector('time')?.textContent?.trim();
      const value = data?.textContent?.trim();
      const number = data?.value.trim() ? Number(data.value) : NaN;
      return {label, value, number};
    });
    if (points.length < 2 || points.some(p => !p.label || !p.value || !Number.isFinite(p.number))) continue;
    const minimum = points.reduce((min, p) => p.number < min.number ? p : min);
    const maximum = points.reduce((max, p) => p.number > max.number ? p : max);
    const low = minimum.number, high = maximum.number;
    if (!Number.isFinite(high - low)) continue;
    const last = points.length - 1;
    const x = (i: number) => 100 * i / last;
    const y = (i: number) => high === low ? 50 : 92 - 84 * (points[i]!.number - low) / (high - low);
    const plot = document.createElement('div');
    plot.className = 'aux-trend-plot';
    plot.tabIndex = 0;
    plot.setAttribute('role', 'slider');
    plot.setAttribute('aria-label', list.closest('details')!.querySelector('summary')?.textContent || document.title);
    plot.setAttribute('aria-valuemin', '1');
    plot.setAttribute('aria-valuemax', String(points.length));
    const output = document.createElement('output');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('aria-hidden', 'true');
    const trace = document.createElementNS(svg.namespaceURI, 'svg');
    trace.setAttribute('viewBox', '0 0 100 100');
    trace.setAttribute('preserveAspectRatio', 'none');
    const line = document.createElementNS(svg.namespaceURI, 'polyline');
    line.setAttribute('fill', 'none');
    line.setAttribute('stroke', 'var(--chart-1, currentColor)');
    line.setAttribute('stroke-width', '2.5');
    line.setAttribute('stroke-linejoin', 'round');
    line.setAttribute('vector-effect', 'non-scaling-stroke');
    line.setAttribute('points', points.map((_, i) => x(i) + ',' + y(i)).join(' '));
    trace.append(line);
    const guide = document.createElementNS(svg.namespaceURI, 'line');
    guide.setAttribute('stroke', 'var(--muted-foreground)');
    guide.setAttribute('stroke-dasharray', '2 3');
    guide.setAttribute('y2', '100%');
    const dot = document.createElementNS(svg.namespaceURI, 'circle');
    dot.setAttribute('r', '4');
    dot.setAttribute('fill', 'var(--chart-1, currentColor)');
    dot.setAttribute('stroke', 'var(--background)');
    dot.setAttribute('stroke-width', '2');
    svg.style.overflow = 'visible';
    svg.append(trace, guide, dot);
    const footer = document.createElement('footer');
    for (const label of [points[0]!.label!, low === high ? minimum.value! : minimum.value + ' – ' + maximum.value, points[last]!.label!]) {
      const span = document.createElement('span');
      span.textContent = label;
      footer.append(span);
    }
    plot.append(output, svg, footer);
    let selected = -1;
    const show = (index: number) => {
      const i = Math.max(0, Math.min(last, index));
      if (i === selected) return;
      selected = i;
      const point = points[i]!;
      output.textContent = point.label + ' · ' + point.value;
      plot.setAttribute('aria-valuenow', String(i + 1));
      plot.setAttribute('aria-valuetext', output.textContent);
      dot.setAttribute('cx', x(i) + '%');
      dot.setAttribute('cy', y(i) + '%');
      guide.setAttribute('x1', x(i) + '%');
      guide.setAttribute('x2', x(i) + '%');
    };
    show(last);
    const inspect = (event: PointerEvent) => {
      const {left, width} = svg.getBoundingClientRect();
      if (width) show(Math.round(last * (event.clientX - left) / width));
    };
    plot.addEventListener('pointerdown', inspect);
    plot.addEventListener('pointermove', inspect);
    plot.addEventListener('pointerleave', () => { if (document.activeElement !== plot) show(last); });
    plot.addEventListener('keydown', event => {
      switch (event.key) {
        case 'ArrowRight': case 'ArrowUp': show(selected + 1); break;
        case 'ArrowLeft': case 'ArrowDown': show(selected - 1); break;
        case 'Home': show(0); break;
        case 'End': show(last); break;
        default: return;
      }
      event.preventDefault();
    });
    list.parentElement!.before(plot);
  }
}
