'use client';
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { Alert, graph, message, src, command, type Mark, type Parent, type Asset } from './shared';
export function PhotoMarkup({
  parent,
  asset,
  purpose
}: {
  parent: Parent;
  asset: Asset;
  purpose: 'note' | 'checklist';
}) {
  const [drawing, setDrawing] = useState<Mark[]>([]),
    [rev, setRev] = useState(0),
    [rendered, setRendered] = useState<string | null>(null),
    [open, setOpen] = useState(false),
    [mode, setMode] = useState<Mark['kind']>('stroke'),
    [color, setColor] = useState('#c73033'),
    [text, setText] = useState(''),
    [width, setWidth] = useState(0.009),
    [busy, setBusy] = useState(false),
    [err, setErr] = useState('');
  const active = useRef<number | null>(null),
    p = { kind: parent.kind, id: parent.id };
  useEffect(() => {
    let live = true;
    graph<{ fieldAnnotation: { revision: number; renderedId: string | null; drawing: Mark[] } }>(
      'query($p:WorkParent!,$a:ID!){fieldAnnotation(parent:$p,assetId:$a){revision renderedId drawing{kind color width text points{x y}}}}',
      { p: { kind: parent.kind, id: parent.id }, a: asset.id }
    )
      .then((x) => {
        if (live) {
          setDrawing(x.fieldAnnotation.drawing);
          setRev(x.fieldAnnotation.revision);
          setRendered(x.fieldAnnotation.renderedId);
        }
      })
      .catch((e) => live && setErr(message(e)));
    return () => {
      live = false;
    };
  }, [parent.kind, parent.id, asset.id]);
  function point(e: PointerEvent<SVGSVGElement>) {
    const r = e.currentTarget.getBoundingClientRect(),
      clamp = (x: number) => Math.max(0, Math.min(1, x));
    return { x: clamp((e.clientX - r.x) / r.width), y: clamp((e.clientY - r.y) / r.height) };
  }
  function start(e: PointerEvent<SVGSVGElement>) {
    if (!open || busy || active.current !== null || (mode === 'text' && !text.trim())) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const pt = point(e);
    setDrawing((d) => [
      ...d,
      {
        kind: mode,
        color,
        width,
        points: mode === 'text' ? [pt] : [pt, pt],
        ...(mode === 'text' ? { text } : {})
      }
    ]);
    active.current = e.pointerId;
  }
  function move(e: PointerEvent<SVGSVGElement>) {
    if (active.current !== e.pointerId || mode === 'text') return;
    const pt = point(e);
    setDrawing((d) => {
      const copy = d.slice(),
        last = copy.at(-1);
      if (!last) return d;
      copy[copy.length - 1] = {
        ...last,
        points: last.kind === 'stroke' ? [...last.points, pt] : [last.points[0], pt]
      };
      return copy;
    });
  }
  async function save() {
    setBusy(true);
    setErr('');
    try {
      const r = await graph<{ annotateFieldPhoto: { revision: number; renderedId: string } }>(
        'mutation($i:FieldPhotoMarkupInput!){annotateFieldPhoto(input:$i){revision renderedId}}',
        { i: { commandId: command(), parent: p, assetId: asset.id, expectedRevision: rev, drawing, purpose } }
      );
      setRev(r.annotateFieldPhoto.revision);
      setRendered(r.annotateFieldPhoto.renderedId);
      setOpen(false);
    } catch (e) {
      setErr(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="fr-photo">
      <a href={src(p, asset.id)} download={asset.name}>
        {asset.name} · Original
      </a>
      {rendered && (
        <a href={src(p, rendered)} download>
          Marked copy
        </a>
      )}
      <button type="button" onClick={() => setOpen((v) => !v)}>
        {open ? 'Close drawing' : 'Mark up photo'}
      </button>
      {open && (
        <>
          <div className="fr-tools">
            <label>
              Tool
              <select
                aria-label="Tool"
                value={mode}
                onChange={(e) => setMode(e.target.value as Mark['kind'])}
              >
                {['stroke', 'rectangle', 'ellipse', 'text'].map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </select>
            </label>
            <label>
              Color
              <input type="color" value={color} onChange={(e) => setColor(e.target.value)} />
            </label>
            <label>
              Width
              <input
                type="range"
                min="0.002"
                max="0.045"
                step="0.001"
                value={width}
                onChange={(e) => setWidth(Number(e.target.value))}
              />
            </label>
            {mode === 'text' && (
              <label>
                Text
                <input value={text} maxLength={250} onChange={(e) => setText(e.target.value)} />
              </label>
            )}
          </div>
          <div className="fr-drawing">
            <img src={src(p, asset.id) + '/preview'} alt={asset.name} />
            <svg
              viewBox="0 0 1000 1000"
              preserveAspectRatio="none"
              aria-label="Draw on original photo"
              onPointerDown={start}
              onPointerMove={move}
              onPointerUp={() => {
                active.current = null;
              }}
              onPointerCancel={() => {
                active.current = null;
              }}
            >
              {drawing.map((m, i) => {
                const a = m.points[0],
                  b = m.points.at(-1)!,
                  style = { stroke: m.color, strokeWidth: m.width * 1000, fill: 'none' };
                if (m.kind === 'stroke')
                  return (
                    <polyline
                      key={i}
                      {...style}
                      points={m.points.map((p) => [p.x * 1000, p.y * 1000].join(',')).join(' ')}
                    />
                  );
                if (m.kind === 'text')
                  return (
                    <text key={i} fill={m.color} fontSize={m.width * 4000} x={a.x * 1000} y={a.y * 1000}>
                      {m.text}
                    </text>
                  );
                if (m.kind === 'rectangle')
                  return (
                    <rect
                      key={i}
                      {...style}
                      x={Math.min(a.x, b.x) * 1000}
                      y={Math.min(a.y, b.y) * 1000}
                      width={Math.abs(a.x - b.x) * 1000}
                      height={Math.abs(a.y - b.y) * 1000}
                    />
                  );
                return (
                  <ellipse
                    key={i}
                    {...style}
                    cx={(a.x + b.x) * 500}
                    cy={(a.y + b.y) * 500}
                    rx={Math.abs(a.x - b.x) * 500}
                    ry={Math.abs(a.y - b.y) * 500}
                  />
                );
              })}
            </svg>
          </div>
          <div className="actions">
            <button
              type="button"
              disabled={busy || !drawing.length}
              onClick={() => setDrawing((d) => d.slice(0, -1))}
            >
              Undo
            </button>
            <button type="button" disabled={busy || !drawing.length} onClick={save}>
              Save marked photo
            </button>
          </div>
        </>
      )}
      <Alert>{err}</Alert>
    </div>
  );
}
