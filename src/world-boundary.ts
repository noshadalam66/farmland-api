export type BoundaryPoint = { east: number; north: number };

export const boundarySchema = { type: 'array', minItems: 3, maxItems: 24,
  items: { type: 'object', additionalProperties: false, required: ['east', 'north'],
    properties: { east: { type: 'integer', minimum: -1500, maximum: 1500 },
      north: { type: 'integer', minimum: -1500, maximum: 1500 } } } } as const;

function cross(a: BoundaryPoint, b: BoundaryPoint, c: BoundaryPoint) {
  return (b.east - a.east) * (c.north - a.north) - (b.north - a.north) * (c.east - a.east);
}

function intersects(a: BoundaryPoint, b: BoundaryPoint, c: BoundaryPoint, d: BoundaryPoint) {
  return Math.max(Math.min(a.east, b.east), Math.min(c.east, d.east)) <= Math.min(Math.max(a.east, b.east), Math.max(c.east, d.east)) &&
    Math.max(Math.min(a.north, b.north), Math.min(c.north, d.north)) <= Math.min(Math.max(a.north, b.north), Math.max(c.north, d.north)) &&
    cross(a, b, c) * cross(a, b, d) <= 0 && cross(c, d, a) * cross(c, d, b) <= 0;
}

export function validPolygon(points: BoundaryPoint[], side: number) {
  const next = (i: number) => points[(i + 1) % points.length];
  if (new Set(points.map(({ east, north }) => `${east},${north}`)).size !== points.length) return false;
  if (points.some(({ east, north }) => Math.abs(east) > side / 2 || Math.abs(north) > side / 2)) return false;
  let twiceArea = 0;
  for (let i = 0; i < points.length; i++) {
    twiceArea += points[i].east * next(i).north - points[i].north * next(i).east;
    if (cross(points[i], next(i), next(i + 1)) === 0) return false;
    for (let j = i + 2; j < points.length; j++) {
      if (i === 0 && j === points.length - 1) continue;
      if (intersects(points[i], next(i), points[j], next(j))) return false;
    }
  }
  return Math.abs(twiceArea) >= 125_000;
}

export function boundaryArguments(boundary?: BoundaryPoint[] | null) {
  return boundary ? ['--boundary-json', JSON.stringify(boundary)] : [];
}
