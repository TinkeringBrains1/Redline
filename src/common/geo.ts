export interface LatLng {
  lat: number;
  lng: number;
}

export const REDIS_KEYS = {
  ridersGeo: 'riders:geo',
  riderOnline: (riderId: string) => `rider:online:${riderId}`,
  riderMeta: (riderId: string) => `rider:meta:${riderId}`,
  riderActiveOrders: (riderId: string) => `rider:orders:${riderId}`,
} as const;

const EARTH_RADIUS_KM = 6371;
const ROAD_FACTOR = 1.35;
const DEFAULT_SPEED_KMH = 25;
const MIN_SPEED_KMH = 15;
const MAX_SPEED_KMH = 40;

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineKm(a: LatLng, b: LatLng): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function estimateEtaSeconds(
  status: string,
  riderPos: LatLng | null,
  pickup: LatLng,
  dropoff: LatLng,
  speedMps?: number | null,
): { eta_seconds: number | null; distance_remaining_km: number | null } {
  if (status === 'DELIVERED' || status === 'CANCELLED') {
    return { eta_seconds: 0, distance_remaining_km: 0 };
  }
  if (!riderPos) {
    return { eta_seconds: null, distance_remaining_km: null };
  }

  let straightKm = 0;
  if (status === 'PICKED_UP') {
    straightKm = haversineKm(riderPos, dropoff);
  } else {
    straightKm = haversineKm(riderPos, pickup) + haversineKm(pickup, dropoff);
  }

  const roadKm = straightKm * ROAD_FACTOR;
  let speedKmh = DEFAULT_SPEED_KMH;
  if (typeof speedMps === 'number' && Number.isFinite(speedMps) && speedMps > 0.5) {
    speedKmh = Math.min(MAX_SPEED_KMH, Math.max(MIN_SPEED_KMH, speedMps * 3.6));
  }

  const etaSeconds = Math.max(30, Math.round((roadKm / speedKmh) * 3600));
  return {
    eta_seconds: etaSeconds,
    distance_remaining_km: Math.round(roadKm * 1000) / 1000,
  };
}
