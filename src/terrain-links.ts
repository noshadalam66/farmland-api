import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const asset = 'manifest\\.json|height-[0-2]-[0-2]\\.f32|water-[0-2]-[0-2]\\.u8';
const claimsPattern = new RegExp(`^(${uuid})/(${uuid})/(${asset})/([0-9]{1,12})$`);

export const terrainLinkSeconds = 120;

export function createTerrainLinks(secret: Buffer, now = Date.now) {
  if (secret.length < 32) throw new Error('Terrain signing requires at least 32 random bytes.');
  const signature = (payload: string) => createHmac('sha256', secret).update(payload).digest();
  return {
    issue(worldId: string, artifactId: string, filename: string) {
      const claims = `${worldId}/${artifactId}/${filename}/${Math.floor(now() / 1000) + terrainLinkSeconds}`;
      if (!claimsPattern.test(claims)) throw new Error('Invalid terrain link claims.');
      const payload = Buffer.from(claims).toString('base64url');
      return `/v1/terrain-download/${payload}.${signature(payload).toString('base64url')}`;
    },
    verify(ticket: string) {
      if (!/^[A-Za-z0-9_-]{1,160}\.[A-Za-z0-9_-]{43}$/.test(ticket)) return null;
      const [payload, mac] = ticket.split('.');
      const supplied = Buffer.from(mac, 'base64url');
      if (supplied.toString('base64url') !== mac || !timingSafeEqual(signature(payload), supplied)) return null;
      const match = claimsPattern.exec(Buffer.from(payload, 'base64url').toString('utf8'));
      if (!match || Number(match[4]) <= Math.floor(now() / 1000)) return null;
      return { worldId: match[1], artifactId: match[2], filename: match[3] };
    },
  };
}

export type TerrainLinks = ReturnType<typeof createTerrainLinks>;

export async function sendTerrainFile(reply: FastifyReply, root: string,
  artifact: { worldId: string; artifactId: string }, filename: string) {
  try {
    const contents = await readFile(join(root, artifact.worldId, artifact.artifactId, filename));
    return reply.type(filename === 'manifest.json' ? 'application/json' : 'application/octet-stream').send(contents);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (filename.startsWith('water-')) return reply.code(404).send({ code: 'terrain_not_found' });
    return reply.code(503).send({ code: 'terrain_unavailable' });
  }
}

export function registerTerrainDownload(api: FastifyInstance, root: string, links: TerrainLinks) {
  api.get<{ Params: { ticket: string } }>('/v1/terrain-download/:ticket', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const claims = links.verify(request.params.ticket);
    if (!claims) return reply.code(404).send({ code: 'terrain_not_found' });
    return sendTerrainFile(reply, root, claims, claims.filename);
  });
}
