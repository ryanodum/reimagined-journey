'use client';
import {useEffect,useState} from 'react';
import {graph} from '../../lib/staff';
type Marker={id:string;vehicle:string;provider:string;assignedName:string|null;latitude:number;longitude:number;motion:string;observedAt:string};
export function useFleetMarkers() {
  const [rows, setRows] = useState<Marker[]>([]);
  useEffect(() => {
    let active = true;
    async function update() {
      try {
        const data = await graph<{ fleetMapMarkers: Marker[] }>('{fleetMapMarkers}');
        if (active) setRows(data.fleetMapMarkers);
      } catch {
        if (active) setRows([]);
      }
    }
    void update();
    const timer = setInterval(update, 30_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);
  return rows;
}

