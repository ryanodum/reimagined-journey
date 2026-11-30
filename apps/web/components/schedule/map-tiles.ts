export interface MapViewport {
  cx: number;
  cy: number;
  scale: number;
}
export interface MapTile {
  url: string;
  left: number;
  top: number;
  size: number;
}
export interface StreetMap {
  attribution: string;
  tiles(view: MapViewport, width: number, height: number): MapTile[];
}

// The canvas and an XYZ tile service both use EPSG:3857 world coordinates.
export function xyzStreetMap(template: string, attribution: string): StreetMap {
  if (!attribution.trim() || !['{z}', '{x}', '{y}'].every((token) => template.includes(token)))
    throw new Error('Configure a tile attribution and {z}/{x}/{y} URL.');
  const origin = new URL(template);
  if (origin.protocol !== 'https:' || origin.username || origin.password)
    throw new Error('Map tiles require an HTTPS origin.');
  return {
    attribution,
    tiles(view, width, height) {
      const zoom = Math.max(0, Math.min(18, Math.floor(Math.log2(view.scale / 256))));
      const count = 2 ** zoom,
        tileSize = view.scale / count,
        left = view.cx * count - width / (2 * tileSize),
        top = view.cy * count - height / (2 * tileSize);
      const tiles: MapTile[] = [];
      for (
        let y = Math.max(0, Math.floor(top));
        y < Math.min(count, Math.ceil(top + height / tileSize));
        y++
      ) {
        for (let x = Math.floor(left); x < Math.ceil(left + width / tileSize); x++) {
          const wrapped = ((x % count) + count) % count;
          tiles.push({
            url: template
              .replaceAll('{z}', String(zoom))
              .replaceAll('{x}', String(wrapped))
              .replaceAll('{y}', String(y)),
            left: (x - left) * tileSize,
            top: (y - top) * tileSize,
            size: tileSize
          });
        }
      }
      return tiles;
    }
  };
}
