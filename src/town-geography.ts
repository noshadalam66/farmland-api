import { townState } from './town.js';

export type TownPoint = { east: number; north: number };
export type TerrainParcel = {
  code: string; westMeters: number; northMeters: number; sideMeters: number;
  eligible: boolean; owned: boolean;
};
export type TownRoute = {
  kind: 'road' | 'water' | 'power' | 'wastewater';
  points: TownPoint[];
  revision: number;
};

function pointInParcel(point: TownPoint, parcel: TerrainParcel) {
  return point.east >= parcel.westMeters && point.east <= parcel.westMeters + parcel.sideMeters &&
    point.north <= parcel.northMeters && point.north >= parcel.northMeters - parcel.sideMeters;
}

export function mappedTownSites(parcels: TerrainParcel[]) {
  const ordered = [...parcels].sort((a, b) => b.northMeters - a.northMeters || a.westMeters - b.westMeters);
  const sites = townState([], new Date(0)).sites;
  return (['west', 'east'] as const).flatMap((district) => {
    const districtParcels = ordered.filter((parcel) =>
      (parcel.westMeters + parcel.sideMeters / 2 < 0 ? 'west' : 'east') === district);
    if (!districtParcels.length) return [];
    return sites.filter((site) => site.district === district).map(({ site }, index) => {
      // Interleave the sites across parcels so ownership never changes a site's location.
      const parcel = districtParcels[index % districtParcels.length];
      const slot = Math.floor(index / districtParcels.length);
      const cell = parcel.sideMeters / 6;
      const west = parcel.westMeters + (slot % 6) * cell + cell * 0.15;
      const north = parcel.northMeters - Math.floor(slot / 6) * cell - cell * 0.15;
      const east = west + cell * 0.7, south = north - cell * 0.7;
      const points = [
        { east: west, north }, { east, north },
        { east, north: south }, { east: west, north: south },
      ];
      return { site, points, buildable: site === 'infrastructure:8' || parcel.eligible && parcel.owned, parcelCode: parcel.code };
    }).filter((site) => site.points.every((point) =>
      pointInParcel(point, districtParcels.find((parcel) => parcel.code === site.parcelCode)!)));
  });
}

export function townSitePositions(parcels: TerrainParcel[]) {
  const sites = mappedTownSites(parcels);
  if (!sites.length) return undefined;
  return new Map(sites.map(({ site, points }) => [site, {
    east: (points[0].east + points[2].east) / 2,
    north: (points[0].north + points[2].north) / 2,
  }]));
}

// A segment may cross an owned parcel boundary, but the entire line must be
// covered by terrain flagged eligible in the generated parcel manifest.
export function routeFitsTerrain(points: TownPoint[], parcels: TerrainParcel[]) {
  if (!points.length) return true;
  if (points.length < 2 || points.length > 24 ||
      points.some(({ east, north }) => !Number.isFinite(east) || !Number.isFinite(north))) return false;
  const eligible = parcels.filter((parcel) => parcel.eligible && parcel.owned);
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    const east = b.east - a.east, north = b.north - a.north;
    if (!east && !north) return false;
    const intervals: [number, number][] = [];
    for (const parcel of eligible) {
      let from = 0, to = 1;
      for (const [value, delta, low, high] of [
        [a.east, east, parcel.westMeters, parcel.westMeters + parcel.sideMeters],
        [a.north, north, parcel.northMeters - parcel.sideMeters, parcel.northMeters],
      ]) {
        if (!delta) {
          if (value < low || value > high) { from = 1; to = 0; }
          continue;
        }
        const first = (low - value) / delta, last = (high - value) / delta;
        from = Math.max(from, Math.min(first, last));
        to = Math.min(to, Math.max(first, last));
      }
      if (from <= to) intervals.push([from, to]);
    }
    intervals.sort(([a], [b]) => a - b);
    let covered = 0;
    for (const [from, to] of intervals) {
      if (from > covered + 1e-9) break;
      covered = Math.max(covered, to);
    }
    if (covered < 1 - 1e-9) return false;
  }
  return true;
}
