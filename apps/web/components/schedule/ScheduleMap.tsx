'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import {useFleetMarkers} from './useFleetMarkers';
import { xyzStreetMap, type StreetMap } from './map-tiles';
import type { Item, Route } from './model';

type Point = [number, number];
type Basemap = { land: Point[][]; water: Point[][]; roads: Point[][] };
function project(lng: number, lat: number): Point {
  const radians = (Math.min(85.0511, Math.max(-85.0511, lat)) * Math.PI) / 180;
  return [(lng + 180) / 360, (1 - Math.log(Math.tan(radians) + 1 / Math.cos(radians)) / Math.PI) / 2];
}
function wrap(distance: number) {
  return distance - Math.round(distance);
}
export function ScheduleMap({
  items,
  routes,
  open
}: {
  items: Item[];
  routes: Route[];
  open: (item: Item) => void;
}) {
  const vehicles=useFleetMarkers();
  const canvas = useRef<HTMLCanvasElement>(null),
    holder = useRef<HTMLDivElement>(null),
    drag = useRef<{ x: number; y: number; cx: number; cy: number } | null>(null);
  const [size, setSize] = useState({ w: 600, h: 460 }),
    [base, setBase] = useState<Basemap | null>(null),
    [mapError, setMapError] = useState(''),
    [focus, setFocus] = useState<string | null>(null);
  const tileCache = useRef(new Map<string, HTMLImageElement>()),
    [tileEpoch, setTileEpoch] = useState(0);
  const [streetMap, setStreetMap] = useState<StreetMap | null>(null);
  useEffect(() => {
    const url = process.env.NEXT_PUBLIC_FSM_MAP_TILE_URL;
    if (url) {
      try {
        setStreetMap(xyzStreetMap(url, process.env.NEXT_PUBLIC_FSM_MAP_ATTRIBUTION ?? ''));
      } catch {
        setMapError('Street map configuration is unavailable.');
      }
    }
    return () => {
      for (const img of tileCache.current.values()) {
        img.onload = null;
        img.onerror = null;
      }
      tileCache.current.clear();
    };
  }, []);
  const located = useMemo(
    () =>
      items
        .filter((i) => Number.isFinite(i.longitude) && Number.isFinite(i.latitude))
        .map((i) => ({ item: i, pt: project(i.longitude!, i.latitude!) })),
    [items]
  );
  const [manual, setManual] = useState<{ cx: number; cy: number; scale: number } | null>(null);
  useEffect(() => {
    setManual(null);
    setFocus(null);
  }, [items]);
  useEffect(() => {
    const node = holder.current;
    if (!node) return;
    const observer = new ResizeObserver(([e]) =>
      setSize({ w: e.contentRect.width, h: e.contentRect.height })
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const ctl = new AbortController();
    fetch('/maps/basemap.json', { signal: ctl.signal })
      .then((r) => {
        if (!r.ok) throw new Error();
        return r.json();
      })
      .then(setBase)
      .catch(() => {
        if (!ctl.signal.aborted)
          setMapError('The background map is unavailable. Property markers are still shown.');
      });
    return () => ctl.abort();
  }, []);
  const view = useMemo(() => {
    if (manual) return manual;
    const tracks=[...located.map(p=>p.pt),...vehicles.map(v=>project(v.longitude,v.latitude))];
    if (!tracks.length) return { cx: 0.28, cy: 0.34, scale: 640 };
    const anchor=tracks[0][0],xs=tracks.map(p=>anchor+wrap(p[0]-anchor)),ys=tracks.map(p=>p[1]);
    const x0 = Math.min(...xs),
      x1 = Math.max(...xs),
      y0 = Math.min(...ys),
      y1 = Math.max(...ys);
    return {
      cx: (x0 + x1) / 2,
      cy: (y0 + y1) / 2,
      scale: Math.max(
        256,
        Math.min(
          1_500_000,
          (size.w - 80) / Math.max(0.00025, x1 - x0),
          (size.h - 80) / Math.max(0.00025, y1 - y0)
        )
      )
    };
  }, [manual, located, size,vehicles]);
  const order = useMemo(
    () => new Map(routes.flatMap((r) => r.stops.map((s) => [s.itemId, s.position] as const))),
    [routes]
  );
  const pos = (p: Point): Point => [
    size.w / 2 + wrap(p[0] - view.cx) * view.scale,
    size.h / 2 + (p[1] - view.cy) * view.scale
  ];
  useEffect(() => {
    const el = canvas.current,
      ctx = el?.getContext('2d');
    if (!ctx || !el) return;
    const ratio = window.devicePixelRatio || 1;
    el.width = size.w * ratio;
    el.height = size.h * ratio;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.fillStyle = '#d3e5e7';
    ctx.fillRect(0, 0, size.w, size.h);
    function line(points: Point[], fill: boolean) {
      if (!ctx || !points.length) return;
      ctx.beginPath();
      let last = 0;
      points.forEach((p, index) => {
        const [x, y] = pos(project(p[0], p[1]));
        if (index === 0 || Math.abs(x - last) > view.scale / 2) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
        last = x;
      });
      if (fill) {
        ctx.closePath();
        ctx.fill();
      } else ctx.stroke();
    }
    if (base) {
      ctx.fillStyle = '#eef0df';
      for (const p of base.land) line(p, true);
      ctx.fillStyle = '#c8e0e2';
      for (const p of base.water) line(p, true);
      ctx.strokeStyle = '#c7c8b2';
      ctx.lineWidth = 3;
      for (const p of base.roads) line(p, false);
      ctx.strokeStyle = '#fffcf0';
      ctx.lineWidth = 1.8;
      for (const p of base.roads) line(p, false);
    }
    if (streetMap) {
      const cache = tileCache.current;
      for (const tile of streetMap.tiles(view, size.w, size.h)) {
        let img = cache.get(tile.url);
        if (!img) {
          img = new Image();
          img.referrerPolicy = 'no-referrer';
          img.onload = () => setTileEpoch((n) => n + 1);
          img.onerror = () => setMapError('Street detail is unavailable. Property locations remain visible.');
          cache.set(tile.url, img);
          img.src = tile.url;
        }
        if (img.complete && img.naturalWidth > 0)
          ctx.drawImage(img, tile.left, tile.top, tile.size + 0.4, tile.size + 0.4);
      }
      while (cache.size > 128) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        const img = cache.get(oldest)!;
        img.onload = null;
        img.onerror = null;
        cache.delete(oldest);
      }
    }
    const byId = new Map(located.map((p) => [p.item.id, p.pt]));
    const colors = ['#38664d', '#885b39', '#2d668b', '#815887'];
    routes.forEach((r, index) => {
      const points = r.stops
        .map((s) => byId.get(s.itemId))
        .filter((p): p is Point => !!p)
        .map(pos);
      ctx.strokeStyle = colors[index % colors.length];
      ctx.lineWidth = 2.5;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.stroke();
      ctx.setLineDash([]);
      points.slice(1).forEach(([x, y], i) => {
        const [a, b] = points[i],
          dx = x - a,
          dy = y - b;
        if (Math.hypot(dx, dy) < 35) return;
        ctx.save();
        ctx.translate((x + a) / 2, (y + b) / 2);
        ctx.rotate(Math.atan2(dy, dx));
        ctx.beginPath();
        ctx.moveTo(-4, -3);
        ctx.lineTo(2, 0);
        ctx.lineTo(-4, 3);
        ctx.stroke();
        ctx.restore();
      });
    });
  }, [tileEpoch, streetMap, base, view, size, located, routes]);
  function zoom(factor: number) {
    setManual({ ...view, scale: Math.max(256, Math.min(12_000_000, view.scale * factor)) });
  }
  return (
    <div className="dc-map-layout">
      <div
        className="dc-map-canvas"
        ref={holder}
        aria-label="Property map"
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest('button')) return;
          drag.current = { x: e.clientX, y: e.clientY, cx: view.cx, cy: view.cy };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (drag.current)
            setManual({
              cx: drag.current.cx - (e.clientX - drag.current.x) / view.scale,
              cy: Math.min(1, Math.max(0, drag.current.cy - (e.clientY - drag.current.y) / view.scale)),
              scale: view.scale,
            });
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
      >
        <canvas ref={canvas} aria-hidden="true" />
        {vehicles.map((v) => {
          const [x, y] = pos(project(v.longitude, v.latitude));
          return (
            <button
              type="button"
              className="dc-pin"
              style={{ left: x, top: y, backgroundColor: '#815118' }}
              key={v.id}
              aria-label={v.vehicle + ' · ' + v.motion}
              title={
                v.provider + ' · ' + v.vehicle + ' · ' + v.motion + ' · ' + (v.assignedName ?? 'Unassigned')
              }
              onClick={() => {
                setFocus(v.id);
                document.getElementById('fleet-' + v.id)?.scrollIntoView({ block: 'nearest' });
              }}
            >
              {v.provider === 'Phone GPS' ? 'T' : v.provider === 'GPS waypoint' ? '•' : 'V'}
            </button>
          );
        })}
        {located.map(({ item, pt }, i) => {
          const [x, y] = pos(pt);
          return (
            <button
              key={item.id}
              className={'dc-pin' + (focus === item.id ? ' dc-pin-focus' : '')}
              aria-label={'Locate ' + item.title}
              title={item.title}
              style={{ left: x, top: y }}
              onFocus={() => setFocus(item.id)}
              onClick={() => {
                setFocus(item.id);
                document.getElementById('map-item-' + item.id)?.scrollIntoView({ block: 'nearest' });
              }}
            >
              {order.get(item.id) ?? i + 1}
            </button>
          );
        })}
        <div className="dc-map-buttons">
          <button aria-label="Zoom in" onClick={() => zoom(1.6)}>
            +
          </button>
          <button aria-label="Zoom out" onClick={() => zoom(1 / 1.6)}>
            −
          </button>
          <button onClick={() => setManual(null)}>Fit stops</button>
        </div>
        <small className="dc-map-credit">Map data · {streetMap?.attribution ?? 'Natural Earth'}</small>
      </div>
      <section className="dc-map-list">
        <h3>Stops on the map</h3>
        {mapError && <p role="status">{mapError}</p>}
        {!items.length && <p>No work matches these filters.</p>}
        {vehicles.map((v) => (
          <div id={'fleet-' + v.id} key={v.id}>
            <button
              type="button"
              onClick={() => {
                const p = project(v.longitude, v.latitude);
                setManual({ ...view, cx: p[0], cy: p[1] });
                setFocus(v.id);
              }}
            >
              <span>
                <strong>{v.vehicle}</strong>
                <small>
                  {v.provider} · {v.assignedName ?? 'Unassigned'} · {v.motion} ·{' '}
                  {new Date(v.observedAt).toLocaleTimeString()}
                </small>
              </span>
            </button>
          </div>
        ))}
        {items.map((i, index) => (
          <div id={'map-item-' + i.id} className={i.id === focus ? 'dc-map-focus' : ''} key={i.id}>
            <button
              className="dc-map-select"
              onClick={() => {
                setFocus(i.id);
                const p = located.find((x) => x.item.id === i.id);
                if (p) setManual({ ...view, cx: p.pt[0], cy: p.pt[1] });
              }}
            >
              <b>
                {order.get(i.id) ??
                  (located.some((p) => p.item.id === i.id)
                    ? located.findIndex((p) => p.item.id === i.id) + 1
                    : '–')}
              </b>
              <span>
                <strong>{i.title}</strong>
                <small>
                  {i.address || (i.latitude == null ? 'Location unavailable' : 'Property location')}
                </small>
              </span>
            </button>
            <button
              className="dc-link"
              aria-label={'Open ' + i.title}
              data-open-schedule-item={i.id}
              onClick={() => open(i)}
            >
              Open
            </button>
          </div>
        ))}
      </section>
    </div>
  );
}
