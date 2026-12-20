import type { TownDistrict } from './town-networks.js';
import type { TownPoint } from './town-geography.js';

export const geographicServiceKinds = ['education', 'health', 'jobs'] as const;
export type GeographicService = typeof geographicServiceKinds[number];

export const serviceRadii = {
  clinic: 450, pharmacy: 350, hospital: 1000,
  school: 650, college: 1200, workshop: 550, logistics_yard: 950,
} as const;

export type ServiceHome = {
  site?: string | null; district: TownDistrict; residents: number; connected: boolean; point?: TownPoint;
};
export type ServiceProvider = {
  kind: GeographicService; capacity: number; radius: number; point?: TownPoint;
};

export function allocateTownServices(homes: ServiceHome[], providers: ServiceProvider[]) {
  const orderedHomes = [...homes].sort((a, b) =>
    (a.district === b.district ? 0 : a.district === 'west' ? -1 : 1) ||
    (a.site ?? '').localeCompare(b.site ?? ''));
  const assignments = geographicServiceKinds.map((kind) => {
    const eligible = providers.filter((provider) => provider.kind === kind);
    const allocated = eligible.map(() => [] as number[]);
    const distance = (home: ServiceHome, provider: ServiceProvider) =>
      home.point && provider.point ? Math.hypot(home.point.east - provider.point.east,
        home.point.north - provider.point.north) : 0;
    const options = orderedHomes.map((home) => !home.connected ? [] : eligible
      .map((provider, index) => ({ index, distance: distance(home, provider) }))
      .filter((option) => option.distance <= eligible[option.index].radius)
      .sort((a, b) => a.distance - b.distance).map(({ index }) => index));

    // Move an existing assignment only when its resident can keep service.
    // This preserves west-first admission without wasting overlapping capacity.
    function assign(home: number, visited: Set<number>): boolean {
      for (const index of options[home]) {
        if (visited.has(index)) continue;
        visited.add(index);
        const residents = allocated[index];
        if (residents.length < eligible[index].capacity) {
          residents.push(home);
          return true;
        }
        for (const [slot, previous] of residents.entries()) {
          if (assign(previous, visited)) {
            residents[slot] = home;
            return true;
          }
        }
      }
      return false;
    }

    for (const [index, home] of orderedHomes.entries()) {
      for (let resident = 0; resident < home.residents; resident++) {
        if (!assign(index, new Set())) break;
      }
    }
    const supplied = orderedHomes.map(() => 0);
    for (const residents of allocated) {
      for (const home of residents) supplied[home]++;
    }
    return { kind, supplied };
  });

  const districts = { west: { education: 0, health: 0, jobs: 0 }, east: { education: 0, health: 0, jobs: 0 } };
  const coverage = assignments.flatMap(({ kind, supplied }) => orderedHomes.flatMap((home, index) => {
    districts[home.district][kind] += supplied[index];
    return home.site && home.point ? [{ kind, site: home.site, supplied: supplied[index], demand: home.residents }] : [];
  }));
  return { districts, coverage };
}
