import { builtinPreview } from './terrain-builtin.js';
import { boundaryArguments, type BoundaryPoint } from './world-boundary.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { geographyArguments, selectTerrainSource, type TerrainSourceConfig } from './terrain-sources.js';

export type PreviewArea = { latitude: number; longitude: number; areaKm2: 1 | 4 | 9; sideMeters?: number; boundary?: BoundaryPoint[] };


const run = promisify(execFile);

export function createTerrainPreview(config: TerrainSourceConfig) {
  let active = 0;
  const players = new Set<string>();

  return async (uid: string, area: PreviewArea) => {
    const source = selectTerrainSource(config, area.latitude, area.longitude);
    if (!source) return { status: 422, code: 'terrain_outside_coverage' } as const;
    if (active >= 2 || players.has(uid)) return { status: 429, code: 'preview_busy' } as const;
    active++;
    players.add(uid);
    try {
      const { stdout } = await run(config.python, [
        config.exporter, source.source, '--preview', '--source-id', source.sourceId,
        '--latitude', String(area.latitude), '--longitude', String(area.longitude),
        '--area-km2', String(area.areaKm2),
        ...(area.sideMeters === undefined ? [] : ['--side-meters', String(area.sideMeters)]),
        ...geographyArguments(source),
        ...boundaryArguments(area.boundary),
        ...(source.water ? ['--water-source', source.water.source, '--water-source-id', source.water.sourceId] : []),
      ], { timeout: 8000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 });
      return { status: 200, preview: { ...JSON.parse(stdout), ...area } } as const;
    } catch (error) {
      if ((error as { code?: string | number }).code === 3)
        return { status: 422, code: 'terrain_outside_coverage' } as const;
      return { status: 503, code: 'preview_unavailable' } as const;
    } finally {
      active--;
      players.delete(uid);
    }
  };
}

/** Previews from the built-in generator, which covers every place and needs no worker. */
export function createBuiltinTerrainPreview() {
  return async (_uid: string, area: PreviewArea) =>
    ({ status: 200, preview: { ...builtinPreview(area), ...area } } as const);
}
