'use client';
/**
 * Horizontal grouped bars: one row per case, one bar per oracle (AegisFi with
 * the confirmation window / AegisFi without it (D1) / no adapter). Thin marks, value at each bar tip (the orange series is below
 * 3:1 contrast on white, so values are always labelled), hover title per bar.
 */
import { useL } from '../lib/i18n.tsx';

export type SeriesKey = 'aegis' | 'aegis-d1' | 'raw';

export const SERIES: Record<SeriesKey, { label: string; cls: string }> = {
  aegis: { label: 'AegisFi adapter', cls: 'bar-aegis' },
  'aegis-d1': { label: 'AegisFi, no confirmation window', cls: 'bar-d1' },
  raw: { label: 'No adapter', cls: 'bar-raw' },
};

const SERIES_TR: Record<SeriesKey, string> = { aegis: 'AegisFi adaptörü', 'aegis-d1': 'AegisFi, onay penceresiz', raw: 'Adaptörsüz' };

export interface BarRow {
  label: string;
  values: Partial<Record<SeriesKey, number | null>>;
  /** Shown instead of a value, e.g. "None: borrowing halted". */
  notes?: Partial<Record<SeriesKey, string>>;
}

export function Legend({ series }: { series: SeriesKey[] }) {
  const L = useL();
  return (
    <div className="legend" aria-hidden="true">
      {series.map((s) => (
        <span key={s} className="legend-item">
          <span className={`swatch ${SERIES[s].cls}`} />
          {L(SERIES[s].label, SERIES_TR[s])}
        </span>
      ))}
    </div>
  );
}

export function BarChart({ title, rows, format, max }: { title: string; rows: BarRow[]; format: (v: number) => string; max?: number }) {
  const L = useL();
  const all = rows.flatMap((r) => Object.values(r.values).filter((v): v is number => typeof v === 'number'));
  const positive = all.filter((v) => v > 0);
  const peak = Math.max(1e-9, ...all);
  const top = max ?? peak;
  // Values that span three orders of magnitude (100× pumps next to $0) get a
  // log scale, or the small bars vanish; bars past `max` are clipped. Both are said.
  const log = max === undefined && positive.length > 1 && peak / Math.min(...positive) >= 1_000;
  const floor = log ? Math.min(...positive) / 10 : 0;
  const width = (v: number) => {
    if (log) return v <= 0 ? 0 : Math.max(0, Math.min(1, Math.log10(v / floor) / Math.log10(top / floor)));
    return Math.max(0, Math.min(1, v / top));
  };
  const clipped = max !== undefined && all.some((v) => v > max);
  const note = log ? L('Log scale: bar lengths are not proportional to the values; read the labels.', 'Logaritmik ölçek: çubuk uzunlukları değerlerle orantılı değil; etiketleri oku.') : clipped ? L('Bars past the axis are clipped: not to scale; read the labels.', 'Eksenin ötesindeki çubuklar kırpıldı: ölçekli değil; etiketleri oku.') : null;
  return (
    <figure className="chart">
      <figcaption>{title}</figcaption>
      {note && <p className="chart-note">{note}</p>}
      {rows.map((r) => (
        <div className="chart-row" key={r.label} role="group" aria-label={r.label}>
          <div className="chart-label">{r.label}</div>
          {(Object.keys(r.values) as SeriesKey[]).map((s) => {
            const v = r.values[s];
            const n = r.notes?.[s];
            const w = typeof v === 'number' ? width(v) : 0;
            const text = typeof v === 'number' ? format(v) : (n ?? '–');
            return (
              <div className="bar-line" key={s} title={`${r.label} · ${L(SERIES[s].label, SERIES_TR[s])}: ${text}`}>
                <div className="bar-track">
                  <div className={`bar ${SERIES[s].cls}`} style={{ width: `${w * 100}%` }} aria-hidden="true" />
                  {/* The legend is hidden from screen readers, so each value names its series. */}
                  <span className="sr-only">{L(SERIES[s].label, SERIES_TR[s])}: </span>
                  <span className="bar-value">{text}</span>
                </div>
              </div>
            );
          })}
        </div>
      ))}
    </figure>
  );
}
