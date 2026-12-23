import { access, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

type DatasetDetails = { attribution: string; license: string; resolutionMeters?: number };
type TerrainGeography = {
  regionId: string;
  label: string;
  biome?: string;
  elevation: DatasetDetails;
  water?: DatasetDetails;
  roads?: DatasetDetails;
  landCover?: DatasetDetails;
  climate?: {
    sourceId: string; station: string; period: string;
    annualMeanCelsius: number; annualPrecipitationMm: number;
  };
  soil?: { sourceId: string; description: string; referenceLatitude: number; referenceLongitude: number };
};

export type TerrainSource = {
  source: string;
  sourceId: string;
  water?: { source: string; sourceId: string };
  roads?: { source: string; sourceId: string };
  landCover?: { source: string; sourceId: string };
  parcelSoil?: { source: string; sourceId: string };
  geography?: TerrainGeography;
};
type Bounds = { south: number; west: number; north: number; east: number };
type RegionCenter = { latitude: number; longitude: number };
export type TerrainRegion = TerrainSource & { id: string; bounds: Bounds; center: RegionCenter };
export type TerrainSourceConfig = { python: string; exporter: string } &
  (TerrainSource | { regions: TerrainRegion[] });

export type RegionOption = { id: string; label: string; center: RegionCenter; biome?: string };
export function terrainRegionOptions(config: TerrainSourceConfig): RegionOption[] {
  if (!('regions' in config)) return [];
  return config.regions
    .filter((region) => selectTerrainSource(config, region.center.latitude, region.center.longitude) === region)
    .map(({ id, center, geography }) => ({ id, center, label: geography?.label ?? id,
      // The app opens new players on a coastal region, near the sea and its ships.
      ...(geography?.biome ? { biome: geography.biome } : {}) }));
}

export function selectTerrainSource(config: TerrainSourceConfig, latitude: number, longitude: number) {
  if (!('regions' in config)) return config;
  return config.regions.find(({ bounds }) =>
    latitude >= bounds.south && latitude <= bounds.north &&
    longitude >= bounds.west && longitude < bounds.east,
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`Invalid terrain catalog ${label}.`);
  return value.trim();
}

function coordinate(value: unknown, limit: number, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > limit)
    throw new Error(`Invalid terrain catalog ${label}.`);
  return value;
}

function datasetDetails(value: unknown): DatasetDetails {
  if (!isObject(value)) throw new Error('Invalid terrain dataset metadata.');
  const resolutionMeters = value.resolutionMeters;
  if (resolutionMeters !== undefined &&
      (typeof resolutionMeters !== 'number' || !Number.isFinite(resolutionMeters) || resolutionMeters <= 0))
    throw new Error('Terrain resolution must be a positive number.');
  return {
    attribution: text(value.attribution, 'attribution'),
    license: text(value.license, 'license'),
    resolutionMeters,
  };
}

function climateProfile(value: unknown): TerrainGeography['climate'] {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error('Invalid climate profile.');
  const precipitation = coordinate(value.annualPrecipitationMm, 20000, 'annualPrecipitationMm');
  if (precipitation < 0) throw new Error('Annual precipitation must be nonnegative.');
  return {
    sourceId: text(value.sourceId, 'climate.sourceId'),
    station: text(value.station, 'climate.station'),
    period: text(value.period, 'climate.period'),
    annualMeanCelsius: coordinate(value.annualMeanCelsius, 100, 'annualMeanCelsius'),
    annualPrecipitationMm: precipitation,
  };
}

function soilProfile(value: unknown): TerrainGeography['soil'] {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error('Invalid soil profile.');
  return {
    sourceId: text(value.sourceId, 'soil.sourceId'),
    description: text(value.description, 'soil.description'),
    referenceLatitude: coordinate(value.referenceLatitude, 90, 'soil.referenceLatitude'),
    referenceLongitude: coordinate(value.referenceLongitude, 180, 'soil.referenceLongitude'),
  };
}

export function geographyArguments(source: TerrainSource): string[] {
  return [
    ...(source.geography ? ['--geography-json', JSON.stringify(source.geography)] : []),
    ...(source.landCover ? ['--land-cover-source', source.landCover.source, '--land-cover-source-id', source.landCover.sourceId] : []),
    ...(source.parcelSoil ? ['--parcel-soil-source', source.parcelSoil.source, '--parcel-soil-source-id', source.parcelSoil.sourceId] : []),
    ...(source.roads ? ['--road-source', source.roads.source, '--road-source-id', source.roads.sourceId] : []),
  ];
}

async function parseRegion(value: unknown, folder: string): Promise<TerrainRegion> {
  if (!isObject(value) || !isObject(value.bounds)) throw new Error('A terrain region needs a bounds object.');
  const bounds = {
    south: coordinate(value.bounds.south, 80, 'south'),
    north: coordinate(value.bounds.north, 80, 'north'),
    west: coordinate(value.bounds.west, 180, 'west'),
    east: coordinate(value.bounds.east, 180, 'east'),
  };
  if (bounds.south >= bounds.north || bounds.west >= bounds.east)
    throw new Error('Terrain region bounds must be ordered and may not cross the antimeridian.');

  if (value.water !== undefined && !isObject(value.water))
    throw new Error('Terrain region water must provide a dataset path and identifier.');
  const water = value.water ? {
    source: resolve(folder, text(value.water.source, 'water.source')),
    sourceId: text(value.water.sourceId, 'water.sourceId'),
  } : undefined;
  if (value.roads !== undefined && !isObject(value.roads))
    throw new Error('Terrain region roads must provide a dataset path and identifier.');
  const roads = value.roads ? {
    source: resolve(folder, text(value.roads.source, 'roads.source')),
    sourceId: text(value.roads.sourceId, 'roads.sourceId'),
  } : undefined;
  if (value.landCover !== undefined && !isObject(value.landCover))
    throw new Error('Terrain region land cover must provide a dataset path and identifier.');
  const landCover = value.landCover ? {
    source: resolve(folder, text(value.landCover.source, 'landCover.source')),
    sourceId: text(value.landCover.sourceId, 'landCover.sourceId'),
  } : undefined;
  if (value.parcelSoil !== undefined && !isObject(value.parcelSoil))
    throw new Error('Parcel soil must provide a dataset path and identifier.');
  const parcelSoil = value.parcelSoil ? {
    source: resolve(folder, text(value.parcelSoil.source, 'parcelSoil.source')),
    sourceId: text(value.parcelSoil.sourceId, 'parcelSoil.sourceId'),
  } : undefined;
  const source = resolve(folder, text(value.source, 'source'));
  await access(source);
  if (water) await access(water.source);
  if (roads) await access(roads.source);
  if (landCover) await access(landCover.source);
  if (parcelSoil) await access(parcelSoil.source);
  const id = text(value.id, 'id');
  if (value.center !== undefined && !isObject(value.center))
    throw new Error('A terrain region center must provide latitude and longitude.');
  const center = value.center ? {
    latitude: coordinate(value.center.latitude, 80, 'center.latitude'),
    longitude: coordinate(value.center.longitude, 180, 'center.longitude'),
  } : {
    latitude: (bounds.south + bounds.north) / 2,
    longitude: (bounds.west + bounds.east) / 2,
  };
  if (center.latitude < bounds.south || center.latitude > bounds.north ||
      center.longitude < bounds.west || center.longitude >= bounds.east)
    throw new Error('The terrain region center must lie inside its bounds.');
  const metadata = value.geography;
  let geography: TerrainGeography | undefined;
  if (metadata !== undefined) {
    if (!isObject(metadata) || (metadata.water !== undefined && !water) || (metadata.roads !== undefined && !roads) ||
        (metadata.landCover !== undefined && !landCover))
      throw new Error('Terrain geography metadata must describe configured datasets.');
    geography = {
      regionId: id,
      label: text(metadata.label, 'label'),
      biome: metadata.biome === undefined ? undefined : text(metadata.biome, 'biome'),
      climate: climateProfile(metadata.climate),
      soil: soilProfile(metadata.soil),
      elevation: datasetDetails(metadata.elevation),
      water: metadata.water === undefined ? undefined : datasetDetails(metadata.water),
      roads: metadata.roads === undefined ? undefined : datasetDetails(metadata.roads),
      landCover: metadata.landCover === undefined ? undefined : datasetDetails(metadata.landCover),
    };
  }
  return { id, bounds, center, source, sourceId: text(value.sourceId, 'sourceId'), water, roads, landCover, parcelSoil, geography };
}

export async function readTerrainSourceConfig(env: NodeJS.ProcessEnv): Promise<TerrainSourceConfig | undefined> {
  const { TERRAIN_REGION_CATALOG, TERRAIN_SOURCE, TERRAIN_SOURCE_ID, TERRAIN_WATER_SOURCE,
    TERRAIN_WATER_SOURCE_ID, TERRAIN_PYTHON } = env;
  const engine = {
    python: TERRAIN_PYTHON ?? 'python3',
    exporter: fileURLToPath(new URL('../workers/terrain/export.py', import.meta.url)),
  };
  if (TERRAIN_REGION_CATALOG) {
    const path = resolve(TERRAIN_REGION_CATALOG);
    const catalog: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!isObject(catalog) || catalog.version !== 1 || !Array.isArray(catalog.regions) || !catalog.regions.length)
      throw new Error('Supply a version 1 terrain catalog with at least one region.');
    const regions = await Promise.all(catalog.regions.map((region) => parseRegion(region, dirname(path))));
    if (new Set(regions.map(({ id }) => id)).size !== regions.length)
      throw new Error('Terrain region IDs must be unique.');
    return { ...engine, regions };
  }

  if (Boolean(TERRAIN_SOURCE) !== Boolean(TERRAIN_SOURCE_ID) ||
      Boolean(TERRAIN_WATER_SOURCE) !== Boolean(TERRAIN_WATER_SOURCE_ID) ||
      (TERRAIN_WATER_SOURCE && !TERRAIN_SOURCE)) throw new Error('Set terrain source paths and identifiers in pairs.');
  if (!TERRAIN_SOURCE || !TERRAIN_SOURCE_ID) return undefined;
  const source = resolve(TERRAIN_SOURCE);
  const water = TERRAIN_WATER_SOURCE && TERRAIN_WATER_SOURCE_ID
    ? { source: resolve(TERRAIN_WATER_SOURCE), sourceId: TERRAIN_WATER_SOURCE_ID } : undefined;
  await access(source);
  if (water) await access(water.source);
  return { ...engine, source, sourceId: TERRAIN_SOURCE_ID, water };
}
