import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { TerrainJobConfig } from './terrain-job.js';

export type PreviewArea = { latitude: number; longitude: number; areaKm2: 1 | 4 | 9; sideMeters?: number };
export type PreviewConfig = Omit<TerrainJobConfig, 'root'>;

const run = promisify(execFile);

export function createTerrainPreview(config: PreviewConfig) {
  let active = 0;
  const players = new Set<string>();

  return async (uid: string, area: PreviewArea) => {
    if (active >= 2 || players.has(uid)) return { status: 429, code: 'preview_busy' } as const;
    active++;
    players.add(uid);
    try {
      const { stdout } = await run(config.python, [
        config.exporter, config.source, '--preview', '--source-id', config.sourceId,
        '--latitude', String(area.latitude), '--longitude', String(area.longitude),
        '--area-km2', String(area.areaKm2),
        ...(area.sideMeters === undefined ? [] : ['--side-meters', String(area.sideMeters)]),
        ...(config.water ? ['--water-source', config.water.source, '--water-source-id', config.water.sourceId] : []),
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
