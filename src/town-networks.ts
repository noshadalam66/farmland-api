export const townDistricts = ['west', 'east'] as const;
export const townNetworkKinds = ['road', 'water', 'power', 'wastewater'] as const;
export type TownDistrict = typeof townDistricts[number];
export type TownNetworkKind = typeof townNetworkKinds[number];
export type TownNetworkKey = `${TownDistrict}:${TownNetworkKind}`;
export type TownNetworks = Partial<Record<TownNetworkKey, boolean>>;
type Utility = Exclude<TownNetworkKind, 'road'>;
type Service = 'education' | 'health' | 'jobs';
type Coverage = { demand: number; residents: number };

const utilityKinds = ['water', 'power', 'wastewater'] as const;
const serviceKinds = ['education', 'health', 'jobs'] as const;

export function roadAccess(settings: TownNetworks, district: TownDistrict, road: boolean, bridge: boolean) {
  return road && settings['west:road'] !== false &&
    (district === 'west' || bridge && settings['east:road'] !== false);
}

export function townNetworkState(settings: TownNetworks, road: boolean, bridge: boolean,
  coverage: Record<TownDistrict, Coverage>, capacity: Record<Utility | Service, number>,
  geographicSupply?: Record<TownDistrict, Record<Service, number>>) {
  const remaining = { ...capacity };
  const access = (district: TownDistrict, network: TownNetworkKind) => settings[`${district}:${network}`] !== false;
  const view = (district: TownDistrict) => {
    const ready = road && (district === 'west' || bridge);
    const connected = roadAccess(settings, district, road, bridge);
    const { demand, residents } = coverage[district];
    const utilities = Object.fromEntries(utilityKinds.map((kind) => {
      const enabled = access(district, kind);
      const supplied = enabled && connected ? Math.min(remaining[kind], demand) : 0;
      remaining[kind] -= supplied;
      return [kind, { enabled, connected: enabled && connected, demand, supplied, shortfall: demand - supplied }];
    })) as Record<Utility, { enabled: boolean; connected: boolean; demand: number; supplied: number; shortfall: number }>;
    const services = Object.fromEntries(serviceKinds.map((kind) => {
      const supplied = geographicSupply?.[district][kind] ?? (connected ? Math.min(remaining[kind], residents) : 0);
      remaining[kind] -= supplied;
      return [kind, { demand: residents, supplied, shortfall: residents - supplied }];
    })) as Record<Service, { demand: number; supplied: number; shortfall: number }>;
    return { district, road: { enabled: access(district, 'road'), connected, ready }, utilities, services };
  };
  return { settings, districts: [view('west'), view('east')],
    deliveryConnected: Object.keys(settings).length === 0 || roadAccess(settings, 'west', road, bridge) };
}
