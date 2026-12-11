'use client';
import { useState, type PointerEvent } from 'react';

type Point = { latitude: number; longitude: number };
function project(p: Point) {
  const lat = (Math.max(-85.0511, Math.min(85.0511, p.latitude)) * Math.PI) / 180;
  return { x: (p.longitude + 180) / 360, y: (1 - Math.asinh(Math.tan(lat)) / Math.PI) / 2 };
}
export function LocationMap({
  destination,
  technician,
  route = [],
  onPick,
}: {
  destination: Point;
  technician?: Point;
  route?: Point[];
  onPick?: (p: Point) => void;
}) {
  const dest = project(destination),
    tech = technician && project(technician);
  const dx = tech ? ((tech.x - dest.x + 1.5) % 1) - 0.5 : 0,
    dy = tech ? tech.y - dest.y : 0;
  const fit = Math.floor(
    Math.log2(1 / Math.max((Math.abs(dx) * 256) / 540, (Math.abs(dy) * 256) / 230, 1 / 32768)),
  );
  const [offset, setOffset] = useState(0);
  const zoom = Math.max(1, Math.min(19, (tech ? fit : 15) + offset)),
    count = 2 ** zoom,
    scale = count * 256;
  const left = (dest.x + dx / 2) * scale - 320,
    top = (dest.y + dy / 2) * scale - 150;
  const x = dest.x * scale - left,
    y = dest.y * scale - top;
  const configured = process.env.NEXT_PUBLIC_FSM_MAP_TILE_URL;
  const template = configured || (process.env.NODE_ENV !== 'production' ? 'https://tile.openstreetmap.org/{z}/{x}/{y}.png' : '');
  const attribution = process.env.NEXT_PUBLIC_FSM_MAP_ATTRIBUTION;
  const tiles = [];
  for (let i = Math.floor(left / 256); template && i <= Math.floor((left + 640) / 256); i++)
    for (
      let j = Math.max(0, Math.floor(top / 256));
      j <= Math.min(count - 1, Math.floor((top + 300) / 256));
      j++
    )
      tiles.push(
        <image
          key={i + '/' + j}
          x={i * 256 - left}
          y={j * 256 - top}
          width="256"
          height="256"
          href={template.replaceAll('{z}',String(zoom)).replaceAll('{x}',String(((i % count) + count) % count)).replaceAll('{y}',String(j))}
        />,
      );
  function pick(e: PointerEvent<SVGSVGElement>) {
    if (!onPick) return;
    const svg = e.currentTarget,
      matrix = svg.getScreenCTM();
    if (!matrix) return;
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
    onPick({
      longitude: ((((left + p.x) / scale) * 360 + 360) % 360) - 180,
      latitude: (Math.atan(Math.sinh(Math.PI * (1 - (2 * (top + p.y)) / scale))) * 180) / Math.PI,
    });
  }
  return (
    <figure style={{ margin: 0, maxWidth: 640 }}>
      <svg
        viewBox="0 0 640 300"
        width="100%"
        onPointerUp={pick}
        role="img"
        aria-label={tech ? 'Technician and service address' : 'Choose property pin on map'}
        style={{ touchAction: 'none' }}
      >
        <rect width="640" height="300" fill="#edf1ed" />
        {tiles}
        {tech && (
          <>
            <polyline
              points={route.map((point) => {
                const p = project(point);
                const delta = p.x - dest.x;
                return [x + (delta - Math.round(delta)) * scale, y + (p.y - dest.y) * scale].join(',');
              }).join(' ')}
              stroke="#13637a"
              strokeWidth="4"
              fill="none"
              strokeLinejoin="round"
            />
            <circle
              cx={x + dx * scale}
              cy={y + dy * scale}
              r="9"
              stroke="white"
              strokeWidth="3"
              fill="#006b67"
            >
              <title>Technician</title>
            </circle>
          </>
        )}
        <rect x={x - 7} y={y - 7} width="14" height="14" stroke="white" strokeWidth="2" fill="#763626">
          <title>Service address</title>
        </rect>
      </svg>
      <button type="button" aria-label="Zoom in" disabled={zoom >= 19} onClick={() => setOffset(offset + 1)}>
        +
      </button>
      <button type="button" aria-label="Zoom out" disabled={zoom <= 1} onClick={() => setOffset(offset - 1)}>
        −
      </button>
      <figcaption>
        {tech ? '● Technician · ■ Service address · ' : ''}
        {attribution || (!configured && template && <a href="https://www.openstreetmap.org/copyright" rel="noreferrer">
          © OpenStreetMap contributors
        </a>)}
      </figcaption>
    </figure>
  );
}
