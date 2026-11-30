'use client';

import { useEffect, useRef } from 'react';

export type SignaturePoint = { x: number; y: number };
export type SignatureStrokes = SignaturePoint[][];

/** Coordinates are independent of the signature pad's display size and device pixel ratio. */
export default function QuoteSignature({
  strokes,
  onChange,
  disabled
}: {
  strokes: SignatureStrokes;
  onChange: (value: SignatureStrokes) => void;
  disabled: boolean;
}) {
  const pad = useRef<HTMLCanvasElement>(null);
  const active = useRef<number | null>(null);
  const current = useRef<SignatureStrokes>(strokes);
  current.current = strokes;
  useEffect(() => {
    const canvas = pad.current;
    if (!canvas) return;
    function render() {
      if (!canvas) return;
      const width = canvas.clientWidth,
        height = canvas.clientHeight;
      const scale = Math.min(window.devicePixelRatio || 1, 3);
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.scale(scale, scale);
      ctx.strokeStyle = '#17392e';
      ctx.lineWidth = 2.5;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      for (const stroke of current.current) {
        ctx.beginPath();
        stroke.forEach((p, i) => {
          if (i === 0) ctx.moveTo(p.x * width, p.y * height);
          else ctx.lineTo(p.x * width, p.y * height);
        });
        ctx.stroke();
      }
    }
    render();
    const observer = new ResizeObserver(render);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [strokes]);
  function point(event: React.PointerEvent<HTMLCanvasElement>): SignaturePoint {
    const bounds = event.currentTarget.getBoundingClientRect();
    const normalize = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 10000) / 10000;
    return {
      x: normalize((event.clientX - bounds.left) / bounds.width),
      y: normalize((event.clientY - bounds.top) / bounds.height)
    };
  }
  function publish(next: SignatureStrokes) {
    current.current = next;
    onChange(next);
  }
  function finish(event: React.PointerEvent<HTMLCanvasElement>) {
    if (active.current !== event.pointerId) return;
    active.current = null;
    const strokes = current.current;
    if (strokes.at(-1)?.length === 1) publish(strokes.slice(0, -1));
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  }
  return (
    <div className="qp-signature">
      <canvas
        ref={pad}
        aria-label="Draw your signature"
        onPointerDown={(e) => {
          if (
            disabled ||
            active.current !== null ||
            current.current.length >= 200 ||
            current.current.reduce((n, s) => n + s.length, 0) >= 4999 ||
            e.button !== 0
          )
            return;
          e.currentTarget.setPointerCapture(e.pointerId);
          active.current = e.pointerId;
          publish([...current.current, [point(e)]]);
        }}
        onPointerMove={(e) => {
          if (active.current !== e.pointerId || disabled) return;
          const latest = current.current,
            stroke = latest.at(-1);
          if (!stroke || latest.reduce((n, s) => n + s.length, 0) >= 5000) return;
          const p = point(e),
            previous = stroke.at(-1)!;
          if (p.x === previous.x && p.y === previous.y) return;
          publish([...latest.slice(0, -1), [...stroke, p]]);
        }}
        onPointerUp={finish}
        onPointerCancel={finish}
        onLostPointerCapture={() => {
          active.current = null;
        }}
      />
      <button type="button" disabled={disabled || !strokes.length} onClick={() => publish([])}>
        Clear signature
      </button>
    </div>
  );
}
