import * as Location from 'expo-location';
import { graph, enforceSessionExpiry } from '../transport';

export async function reportArrivalFix(visitId: string, position: Location.LocationObject) {
  const { latitude, longitude, speed, heading, accuracy } = position.coords;
  const result = await graph<{ reportTechnicianLocation: boolean }>(
    'mutation($i:TechnicianLocationInput!){reportTechnicianLocation(input:$i)}',
    {
      i: {
        visitId,
        latitude,
        longitude,
        speedMps: speed != null && speed >= 0 ? speed : undefined,
        headingDeg: heading != null && heading >= 0 && heading < 360 ? heading : undefined,
        accuracyMeters: accuracy,
        observedAt: new Date(position.timestamp).toISOString(),
      },
    },
  );
  return result.reportTechnicianLocation;
}

export const arrivalOptions = { accuracy: Location.Accuracy.High, distanceInterval: 10, timeInterval: 15000 };
export async function watchArrival(visitId: string, ended: () => void, failed: (error: unknown) => void) {
  const sub = await Location.watchPositionAsync(arrivalOptions, async (position) => {
    try {
      if (enforceSessionExpiry()) return;
      if (!(await reportArrivalFix(visitId, position))) {
        sub.remove();
        ended();
      }
    } catch (e) {
      if ((e as {code?:string}).code==='FORBIDDEN') {sub.remove();ended();}
      failed(e);
    }
  });
  return () => sub.remove();
}
