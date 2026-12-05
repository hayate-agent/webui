// Charts for dashboards: plain SVG drawn with d3-scale / d3-shape (no runtime styles, so the CSP stays as it is).
// Colours: every series/slice may name ANY CSS colour; without one the palette below is used, and the palette
// follows the selected colour scheme through `--chart-1..10` (falling back to fixed hues that work on light and dark).
import { useLayoutEffect, useMemo, useRef } from 'react';
import { scaleLinear, scalePoint, scaleBand } from 'd3-scale';
import { line as d3line, area as d3area, arc as d3arc, pie as d3pie, curveMonotoneX, curveLinear } from 'd3-shape';

export const PALETTE = ['#4e79a7', '#f28e2b', '#59a14f', '#e15759', '#b07aa1', '#76b7b2', '#edc949', '#ff9da7', '#9c755f', '#bab0ac'];
export const paletteColor = index => `var(--chart-${(index % PALETTE.length) + 1}, ${PALETTE[index % PALETTE.length]})`;

/** Accepts the colour forms a model realistically writes; anything that could carry more than a colour is dropped. */
export function cleanColor(value) {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || text.length > 80) return undefined;
  if (/^#[0-9a-f]{3,8}$/i.test(text)) return text;
  if (/^[a-z]{3,24}$/i.test(text)) return text;
  if (/^(rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color-mix)\([#a-z0-9 ,.%/+-]*(\([#a-z0-9 ,.%/+-]*\)[#a-z0-9 ,.%/+-]*)*\)$/i.test(text)) return text;
  if (/^var\(--[a-z0-9-]{1,40}(, ?#[0-9a-f]{3,8})?\)$/i.test(text)) return text;
  return undefined;
}

/** Sets a colour as a custom property from JS (CSSOM is allowed by the CSP, an inline style attribute is not). */
export function Colored({ as: Tag = 'span', color, name = '--c', className, children, ...rest }) {
  const ref = useRef(null);
  useLayoutEffect(() => { const element = ref.current; if (!element) return; const clean = cleanColor(color); if (clean) element.style.setProperty(name, clean); else element.style.removeProperty(name); }, [color, name]);
  return <Tag ref={ref} className={className} {...rest}>{children}</Tag>;
}

const number = value => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const format = value => { const abs = Math.abs(value); if (abs >= 1e9) return `${+(value / 1e9).toFixed(1)}G`; if (abs >= 1e6) return `${+(value / 1e6).toFixed(1)}M`; if (abs >= 1e4) return `${+(value / 1e3).toFixed(1)}k`; return `${+value.toFixed(2)}`; };
const W = 640;

function Legend({ items }) {
  if (items.length < 2) return null;
  return <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">{items.map(item => <Colored key={item.name} className="inline-flex items-center gap-1.5" color={item.color}><span className="inline-block size-2.5 rounded-full bg-[var(--c)]" />{item.name}</Colored>)}</div>;
}
function Frame({ title, children, legend }) {
  return <figure className="m-0 flex min-w-0 flex-col gap-2 rounded-xl border bg-card p-3">{title ? <figcaption className="text-sm font-medium">{title}</figcaption> : null}{children}<Legend items={legend} /></figure>;
}
const series = (raw, count) => (raw ?? []).filter(item => item && Array.isArray(item.values)).map((item, index) => ({ name: String(item.name ?? `Series ${index + 1}`), values: Array.from({ length: count }, (_, i) => number(item.values[i])), color: cleanColor(item.color) ?? paletteColor(index) }));

export function LineChart({ title, labels = [], series: raw = [], area = false, smooth = true, height = 220 }) {
  const H = Math.min(Math.max(number(height) || 220, 120), 480), pad = { l: 44, r: 12, t: 10, b: 26 };
  const data = useMemo(() => series(raw, labels.length), [raw, labels.length]);
  if (!labels.length || !data.length) return null;
  const all = data.flatMap(item => item.values), min = Math.min(0, ...all), max = Math.max(...all, min + 1);
  const x = scalePoint().domain(labels.map((_, i) => i)).range([pad.l, W - pad.r]).padding(0.1);
  const y = scaleLinear().domain([min, max]).nice().range([H - pad.b, pad.t]);
  const curve = smooth ? curveMonotoneX : curveLinear;
  const path = d3line().x((_, i) => x(i)).y(value => y(value)).curve(curve);
  const fill = d3area().x((_, i) => x(i)).y0(y(Math.max(0, y.domain()[0]))).y1(value => y(value)).curve(curve);
  const step = Math.ceil(labels.length / 8);
  return (
    <Frame title={title} legend={data}>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={title ?? 'Line chart'} className="h-auto w-full text-muted-foreground">
        {y.ticks(4).map(tick => <g key={tick}><line x1={pad.l} x2={W - pad.r} y1={y(tick)} y2={y(tick)} stroke="currentColor" strokeOpacity=".2" /><text x={pad.l - 6} y={y(tick)} textAnchor="end" dominantBaseline="middle" fontSize="11" fill="currentColor">{format(tick)}</text></g>)}
        {labels.map((label, i) => i % step === 0 ? <text key={i} x={x(i)} y={H - 8} textAnchor="middle" fontSize="11" fill="currentColor">{String(label)}</text> : null)}
        {data.map(item => <g key={item.name}>
          {area ? <path d={fill(item.values)} fill={item.color} fillOpacity=".18" /> : null}
          <path d={path(item.values)} fill="none" stroke={item.color} strokeWidth="2.2" strokeLinejoin="round" strokeLinecap="round" />
          {labels.length <= 40 ? item.values.map((value, i) => <circle key={i} cx={x(i)} cy={y(value)} r="3" fill={item.color}><title>{`${item.name} · ${labels[i]}: ${format(value)}`}</title></circle>) : null}
        </g>)}
      </svg>
    </Frame>
  );
}

export function BarChart({ title, labels = [], series: raw = [], stacked = false, horizontal = false, height = 220 }) {
  const data = useMemo(() => series(raw, labels.length), [raw, labels.length]);
  if (!labels.length || !data.length) return null;
  const rowHeight = 30, H = horizontal ? Math.max(120, labels.length * rowHeight * (stacked ? 1 : Math.max(1, data.length * 0.6)) + 30) : Math.min(Math.max(number(height) || 220, 120), 480);
  const pad = horizontal ? { l: 96, r: 16, t: 8, b: 22 } : { l: 44, r: 12, t: 10, b: 26 };
  const totals = labels.map((_, i) => data.reduce((sum, item) => sum + Math.max(0, item.values[i]), 0));
  const top = stacked ? Math.max(...totals, 1) : Math.max(...data.flatMap(item => item.values), 1);
  const bottom = Math.min(0, ...data.flatMap(item => item.values));
  const value = scaleLinear().domain([bottom, top]).nice().range(horizontal ? [pad.l, W - pad.r] : [H - pad.b, pad.t]);
  const band = scaleBand().domain(labels.map((_, i) => i)).range(horizontal ? [pad.t, H - pad.b] : [pad.l, W - pad.r]).paddingInner(0.25).paddingOuter(0.1);
  const inner = scaleBand().domain(data.map((_, i) => i)).range([0, band.bandwidth()]).padding(0.08);
  const step = Math.ceil(labels.length / 10);
  const bars = [];
  labels.forEach((label, i) => {
    let run = 0;
    data.forEach((item, s) => {
      const v = item.values[i];
      const from = stacked ? run : 0, to = stacked ? run + v : v; if (stacked) run = to;
      const a = value(from), b = value(to), lo = Math.min(a, b), size = Math.abs(a - b);
      const pos = stacked ? band(i) : band(i) + inner(s), thick = stacked ? band.bandwidth() : inner.bandwidth();
      bars.push(<rect key={`${i}-${s}`} x={horizontal ? lo : pos} y={horizontal ? pos : lo} width={horizontal ? size : thick} height={horizontal ? thick : size} rx="2" fill={item.color}><title>{`${item.name} · ${label}: ${format(v)}`}</title></rect>);
    });
  });
  return (
    <Frame title={title} legend={data}>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={title ?? 'Bar chart'} className="h-auto w-full text-muted-foreground">
        {value.ticks(4).map(tick => horizontal
          ? <g key={tick}><line y1={pad.t} y2={H - pad.b} x1={value(tick)} x2={value(tick)} stroke="currentColor" strokeOpacity=".2" /><text x={value(tick)} y={H - 6} textAnchor="middle" fontSize="11" fill="currentColor">{format(tick)}</text></g>
          : <g key={tick}><line x1={pad.l} x2={W - pad.r} y1={value(tick)} y2={value(tick)} stroke="currentColor" strokeOpacity=".2" /><text x={pad.l - 6} y={value(tick)} textAnchor="end" dominantBaseline="middle" fontSize="11" fill="currentColor">{format(tick)}</text></g>)}
        {bars}
        {labels.map((label, i) => horizontal
          ? <text key={i} x={pad.l - 6} y={band(i) + band.bandwidth() / 2} textAnchor="end" dominantBaseline="middle" fontSize="11" fill="currentColor">{String(label).slice(0, 16)}</text>
          : i % step === 0 ? <text key={i} x={band(i) + band.bandwidth() / 2} y={H - 8} textAnchor="middle" fontSize="11" fill="currentColor">{String(label).slice(0, 12)}</text> : null)}
      </svg>
    </Frame>
  );
}

export function PieChart({ title, labels = [], values = [], colors = [], donut = true, centerLabel }) {
  const items = labels.map((label, i) => ({ name: String(label), value: Math.max(0, number(values[i])), color: cleanColor(colors?.[i]) ?? paletteColor(i) })).filter(item => item.value > 0);
  if (!items.length) return null;
  const total = items.reduce((sum, item) => sum + item.value, 0), R = 90;
  const slices = d3pie().sort(null).value(item => item.value).padAngle(items.length > 1 ? 0.02 : 0)(items);
  const arc = d3arc().innerRadius(donut ? R * 0.62 : 0).outerRadius(R).cornerRadius(3);
  return (
    <Frame title={title} legend={items}>
      <svg viewBox="-110 -105 220 210" role="img" aria-label={title ?? 'Pie chart'} className="mx-auto h-auto w-full max-w-[260px] text-foreground">
        {slices.map((slice, i) => <path key={i} d={arc(slice)} fill={slice.data.color}><title>{`${slice.data.name}: ${format(slice.data.value)} (${Math.round(slice.data.value / total * 100)} %)`}</title></path>)}
        {donut ? <><text textAnchor="middle" y={centerLabel ? -2 : 6} fontSize="22" fontWeight="600" fill="currentColor">{format(total)}</text>{centerLabel ? <text textAnchor="middle" y="16" fontSize="11" fill="currentColor" fillOpacity=".65">{String(centerLabel)}</text> : null}</> : null}
      </svg>
    </Frame>
  );
}

export function Sparkline({ values = [], color, area = true }) {
  const list = values.map(number);
  if (list.length < 2) return null;
  const w = 120, h = 32, x = scaleLinear().domain([0, list.length - 1]).range([2, w - 2]), y = scaleLinear().domain([Math.min(...list), Math.max(...list, Math.min(...list) + 1)]).range([h - 3, 3]);
  const stroke = cleanColor(color) ?? paletteColor(0);
  return <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label="Trend" className="h-8 w-28">{area ? <path d={d3area().x((_, i) => x(i)).y0(h).y1(value => y(value)).curve(curveMonotoneX)(list)} fill={stroke} fillOpacity=".15" /> : null}<path d={d3line().x((_, i) => x(i)).y(value => y(value)).curve(curveMonotoneX)(list)} fill="none" stroke={stroke} strokeWidth="2" strokeLinecap="round" /></svg>;
}

/** Horizontal progress bar; the fill width is a CSS custom property set from JS. */
export function Progress({ label, value, max = 100, color, text }) {
  const ref = useRef(null), ratio = Math.min(1, Math.max(0, number(value) / (number(max) || 100)));
  useLayoutEffect(() => { const bar = ref.current; if (!bar) return; bar.style.setProperty('--w', `${Math.round(ratio * 1000) / 10}%`); const clean = cleanColor(color); if (clean) bar.style.setProperty('--c', clean); else bar.style.removeProperty('--c'); }, [ratio, color]);
  return (
    <div className="flex min-w-40 flex-col gap-1">
      <div className="flex items-baseline justify-between gap-3 text-sm"><span>{label}</span><span className="tabular-nums text-muted-foreground">{text ?? `${Math.round(ratio * 100)} %`}</span></div>
      <div role="progressbar" aria-label={label} aria-valuenow={Math.round(ratio * 100)} aria-valuemin={0} aria-valuemax={100} className="h-2 overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--line)_70%,var(--bg))]"><div ref={ref} className="h-full w-[var(--w)] rounded-full bg-[var(--c,var(--accent))] transition-[width] duration-300" /></div>
    </div>
  );
}

/** Colour-scaled grid: rows x columns of numbers. */
export function Heatmap({ title, rows = [], columns = [], values = [], color }) {
  const flat = values.flat().map(number); if (!rows.length || !columns.length || !flat.length) return null;
  const low = Math.min(...flat), high = Math.max(...flat, low + 1), base = cleanColor(color) ?? 'var(--accent)';
  return (
    <Frame title={title} legend={[]}>
      <div className="overflow-x-auto"><table className="border-separate border-spacing-1 text-xs"><thead><tr><th />{columns.map(name => <th key={name} className="px-1 font-normal text-muted-foreground">{name}</th>)}</tr></thead>
        <tbody>{rows.map((name, r) => <tr key={name}><th className="pr-2 text-right font-normal text-muted-foreground">{name}</th>{columns.map((column, c) => { const v = number(values[r]?.[c]); return <HeatCell key={column} base={base} ratio={(v - low) / (high - low)} title={`${name} · ${column}: ${format(v)}`}>{format(v)}</HeatCell>; })}</tr>)}</tbody></table></div>
    </Frame>
  );
}
function HeatCell({ base, ratio, title, children }) {
  const ref = useRef(null);
  useLayoutEffect(() => { ref.current?.style.setProperty('--mix', `${Math.round(8 + ratio * 82)}%`); ref.current?.style.setProperty('--c', base); }, [ratio, base]);
  return <td ref={ref} title={title} className="min-w-9 rounded px-2 py-1 text-center tabular-nums bg-[color-mix(in_srgb,var(--c)_var(--mix),var(--bg))]">{children}</td>;
}
