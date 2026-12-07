'use client';
import { useWebLocale } from './WebLocale';
import {xyzStreetMap} from './schedule/map-tiles';
import { useOffice } from './workspace/OfficeContext';
import Link from 'next/link';
import ReportClientFilter from './ReportClientFilter';
import { useEffect, useRef, useState } from 'react';
import { graph, message, titleCase } from '../lib/staff';
import { Alert, Feedback } from './ui';
import './workforce/workforce.css';
type Money = { currency: string; revenueMinor: string; taxMinor: string; issuedInvoices: number };
type Bucket = {
  postal: string;
  country: string;
  currency: string;
  revenueMinor: string;
  invoices: number;
  latitude: number | null;
  longitude: number | null;
  boundary: { type: 'Polygon' | 'MultiPolygon'; coordinates: number[][][] | number[][][][] } | null;
};
type Stats = {
  financial: Money[];
  cash: { currency: string; principalMinor: string; tipMinor: string; feeMinor: string }[];
  activity: Record<string, number>;
};
type Goal = { year: number; currency: string; targetMinor: string; achievedMinor: string };
const fmt = (value: string) => {
  const v = BigInt(value),
    n = v < 0n ? -v : v;
  return (v < 0n ? '-' : '') + (n / 100n).toLocaleString() + '.' + String(n % 100n).padStart(2, '0');
};
function RevenueMap({ buckets }: { buckets: Bucket[] }) {
  const { t } = useWebLocale();
  const canvas = useRef<HTMLCanvasElement>(null);
  const images = useRef(new Map<string, HTMLImageElement>()),
    [revision, redraw] = useState(0);
  useEffect(
    () => () => {
      for (const img of images.current.values()) {
        img.onload = null;
        img.onerror = null;
      }
      images.current.clear();
    },
    [],
  );
  useEffect(() => {
    const ctx = canvas.current?.getContext('2d');
    if (!ctx) return;
    const valid = buckets.filter((b) => b.longitude != null && b.latitude != null);
    ctx.clearRect(0, 0, 700, 310);
    if (!valid.length) return;
    const points: number[][] = [];
    for (const b of valid) {
      points.push([b.longitude!, b.latitude!]);
      if (b.boundary) {
        const polygons =
          b.boundary.type === 'Polygon'
            ? [b.boundary.coordinates as number[][][]]
            : (b.boundary.coordinates as number[][][][]);
        for (const poly of polygons) for (const ring of poly) points.push(...ring);
      }
    }
    const mercator = (lat: number) => {
      const rad = (Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI) / 180;
      return (1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2;
    };
    const anchor = points[0][0] / 360 + 0.5,
      worldX = (lon: number) => {
        const x = lon / 360 + 0.5;
        return x - Math.round(x - anchor);
      };
    const xs = points.map((p) => worldX(p[0])),
      ys = points.map((p) => mercator(p[1]));
    const minX = Math.min(...xs),
      maxX = Math.max(...xs),
      minY = Math.min(...ys),
      maxY = Math.max(...ys);
    const view = {
      cx: (minX + maxX) / 2,
      cy: (minY + maxY) / 2,
      scale: Math.max(
        256,
        Math.min(500000, 600 / Math.max(0.00001, maxX - minX), 230 / Math.max(0.00001, maxY - minY)),
      ),
    };
    const x = (lon: number) => 350 + (worldX(lon) - view.cx) * view.scale,
      y = (lat: number) => 155 + (mercator(lat) - view.cy) * view.scale;
    const tileUrl = process.env.NEXT_PUBLIC_FSM_MAP_TILE_URL;
    const streets = tileUrl && xyzStreetMap(
      tileUrl,
      process.env.NEXT_PUBLIC_FSM_MAP_ATTRIBUTION ?? '© OpenStreetMap contributors',
    );
    for (const tile of (streets ? streets.tiles(view, 700, 310) : [])) {
      let img = images.current.get(tile.url);
      if (!img) {
        img = new Image();
        img.referrerPolicy = 'strict-origin-when-cross-origin';
        img.onload = () => redraw((v) => v + 1);
        images.current.set(tile.url, img);
        img.src = tile.url;
      }
      if (img.complete && img.naturalWidth)
        ctx.drawImage(img, tile.left, tile.top, tile.size + 0.4, tile.size + 0.4);
    }
    const peak = Math.max(1, ...valid.map((b) => Math.abs(Number(b.revenueMinor))));
    ctx.font = '14px system-ui';
    ctx.textAlign = 'center';
    for (const b of valid) {
      const weight = Math.abs(Number(b.revenueMinor)) / peak;
      ctx.fillStyle = 'rgba(31,79,184,' + (0.2 + 0.6 * weight) + ')';
      ctx.strokeStyle = '#1F4FB8';
      if (b.boundary) {
        const polys =
          b.boundary.type === 'Polygon'
            ? [b.boundary.coordinates as number[][][]]
            : (b.boundary.coordinates as number[][][][]);
        for (const poly of polys) {
          ctx.beginPath();
          for (const ring of poly) {
            ring.forEach(([lon, lat], i) => (i ? ctx.lineTo(x(lon), y(lat)) : ctx.moveTo(x(lon), y(lat))));
            ctx.closePath();
          }
          ctx.fill('evenodd');
          ctx.stroke();
        }
      } else {
        ctx.beginPath();
        ctx.arc(x(b.longitude!), y(b.latitude!), 6 + 18 * Math.sqrt(weight), 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.fillStyle = '#1A1915';
      ctx.fillText(b.postal, x(b.longitude!), y(b.latitude!) - 24);
    }
  }, [buckets,revision]);
  return (
    buckets.some((b) => b.longitude != null) && (
      <figure>
        <canvas
          ref={canvas}
          width={700}
          height={310}
          style={{ width: '100%', maxWidth: 700, background: 'var(--fw-paper)' }}
          aria-label={t("Postal revenue map. Revenue amounts are in the table below.")}
        />
        <figcaption>
          {process.env.NEXT_PUBLIC_FSM_MAP_TILE_URL && (process.env.NEXT_PUBLIC_FSM_MAP_ATTRIBUTION ?? '© OpenStreetMap contributors')}
        </figcaption>
      </figure>
    )
  );
}
export default function BusinessInsights({ geography = false }: { geography?: boolean }) {
  const { t } = useWebLocale();
  const tools = useOffice().card?.reportTools;
  const [year, setYear] = useState(new Date().getFullYear()),
    [from, setFrom] = useState(''),
    [to, setTo] = useState(''),
    [client, setClient] = useState(''),
    [stats, setStats] = useState<Stats>(),
    [goal, setGoal] = useState<Goal | null>(),
    [buckets, setBuckets] = useState<Bucket[]>([]),
    [target, setTarget] = useState(''),
    [error, setError] = useState(''),
    [check, setCheck] = useState('');
  const requestVersion = useRef(0);
  const editVersion = useRef(0);
  async function load() {
    const requested = ++requestVersion.current;
    const edited = editVersion.current;
    setError('');
    try {
      const f = { from: from || null, to: to || null, clientId: client || null };
      if (geography) {
        const r = await graph<{ revenueHeatmap: Bucket[] }>(
          'query($f:ReportFilters!){revenueHeatmap(input:$f)}',
          { f }
        );
        if (requested === requestVersion.current) setBuckets(r.revenueHeatmap);
      } else {
        const r = await graph<{ businessInsights: Stats; annualRevenueGoal: Goal | null }>(
          'query($f:ReportFilters!,$y:Int!){businessInsights(input:$f) annualRevenueGoal(year:$y)}',
          { f, y: year }
        );
        if (requested !== requestVersion.current) return;
        setStats(r.businessInsights);
        setGoal(r.annualRevenueGoal);
        if (edited === editVersion.current) setTarget(r.annualRevenueGoal ? fmt(r.annualRevenueGoal.targetMinor).replaceAll(',', '') : '');
      }
    } catch (e) {
      setError(message(e));
    }
  }
  useEffect(() => {
    void load();
  }, [geography, year]);
  async function save() {
    setError('');
    setCheck('');
    try {
      if (!/^\d+(\.\d{1,2})?$/.test(target)) throw Error('Enter a positive amount with up to two decimals.');
      const [whole, frac = ''] = target.split('.');
      const m = (BigInt(whole) * 100n + BigInt(frac.padEnd(2, '0'))).toString();
      await graph('mutation($y:Int!,$m:String!){setAnnualRevenueGoal(year:$y,targetMinor:$m)}', {
        y: year,
        m
      });
      await load();
      setCheck(t("Annual goal saved."));
    } catch (e) {
      setError(message(e));
    }
  }
  return (
    <section className="wf-page">
      <header>
        <h1>{geography ? t("Revenue by postal area") : t("Business insights")}</h1>
        <nav className="wf-tabs">
          <Link href="/reports">{t("Report catalog")}</Link>
          {(geography ? tools?.insights : tools?.geography) && <Link href={geography ? '/reports/insights' : '/reports/geography'}>
            {geography ? t("Business insights") : t("Revenue by postal area")}
          </Link>}
        </nav>
      </header>
      <Alert>{error}</Alert>
      <Feedback>{check}</Feedback>
      <form
        className="wf-card"
        onSubmit={(e) => {
          e.preventDefault();
          void load();
        }}
      >
        <label>
          {t("From")}
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label>
          {t("Through")}
          <input type="date" min={from} value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
        <ReportClientFilter value={client} onChange={setClient}/>
        <button>{t("Apply filters")}</button>
      </form>
      {geography ? (
        <section className="wf-card">
          <RevenueMap buckets={buckets} />
          <table>
            <thead>
              <tr>
                <th>{t("Postal area")}</th>
                <th>{t("Invoices")}</th>
                <th>{t("Pre-tax revenue")}</th>
              </tr>
            </thead>
            <tbody>
              {buckets.map((b) => (
                <tr key={b.country + b.postal + b.currency}>
                  <td>
                    {b.country} {b.postal}
                  </td>
                  <td>{b.invoices}</td>
                  <td>
                    {b.currency} {fmt(b.revenueMinor)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : (
        stats && (
          <>
            <section className="wf-card">
              <h2>{t("Issued invoices")}</h2>
              {stats.financial.length ? (
                stats.financial.map((m) => (
                  <p key={m.currency}>
                    {m.issuedInvoices} {t("invoices ·")} {m.currency} {fmt(m.revenueMinor)} {t("pre-tax revenue ·")}{' '}
                    {fmt(m.taxMinor)} {t("tax")}
                  </p>
                ))
              ) : (
                <p>{t("No invoices in this period.")}</p>
              )}
              <h2>{t("Cash received")}</h2>
              {stats.cash.length ? (
                stats.cash.map((m) => (
                  <p key={m.currency}>
                    {m.currency} {fmt(m.principalMinor)} {t("principal ·")} {fmt(m.tipMinor)} {t("tips ·")}{' '}
                    {fmt(m.feeMinor)} {t("fees")}
                  </p>
                ))
              ) : (
                <p>{t("No receipts in this period.")}</p>
              )}
              <h2>{t("Work activity")}</h2>
              <dl>
                {Object.entries(stats.activity).map(([k, n]) => (
                  <div key={k}>
                    <dt>{t(titleCase(k.replaceAll('-', ' ')))}</dt>
                    <dd>{n}</dd>
                  </div>
                ))}
              </dl>
            </section>
            <form
              className="wf-card"
              onSubmit={(e) => {
                e.preventDefault();
                void save();
              }}
            >
              <h2>{t("Annual revenue goal")}</h2>
              <label>
                {t("Year")}
                <input
                  type="number"
                  value={year}
                  min={1900}
                  max={9999}
                  onChange={(e) => {
                    requestVersion.current++;
                    editVersion.current++;
                    setCheck(''); setGoal(null); setTarget('');
                    setYear(Number(e.target.value));
                  }}
                />
              </label>
              <label>
                {t("Target amount")}
                <input
                  required
                  value={target}
                  onChange={(e) => { editVersion.current++; setCheck(''); setTarget(e.target.value); }}
                  inputMode="decimal"
                />
              </label>
              <button>{t("Save goal")}</button>
              {goal && (
                <p>
                  {goal.currency} {fmt(goal.achievedMinor)} {t("of")} {fmt(goal.targetMinor)}
                </p>
              )}
            </form>
          </>
        )
      )}
    </section>
  );
}
