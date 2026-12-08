import { createHmac } from 'node:crypto';
import { Storage } from '@google-cloud/storage';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { terrainLinkSeconds } from './terrain-links.js';

const terrainFilename = /^(manifest\.json|height-[0-2]-[0-2]\.f32|water-[0-2]-[0-2]\.u8)$/;

type CdnSigning = { origin: string; keyName: string; key: Buffer };
export function signTerrainCdnUrl(cdn: CdnSigning, objectPath: string, expires: number) {
  const url = cdn.origin + '/' + objectPath + `?Expires=${Math.floor(expires / 1000)}&KeyName=${cdn.keyName}`;
  const mac = createHmac('sha1', cdn.key).update(url).digest('base64').replace(/\+/g, '-').replace(/\//g, '_');
  return url + '&Signature=' + mac;
}

export function readTerrainCdn(env: NodeJS.ProcessEnv): CdnSigning | undefined {
  const { TERRAIN_CDN_ORIGIN, TERRAIN_CDN_KEY_NAME, TERRAIN_CDN_KEY } = env;
  if (!TERRAIN_CDN_ORIGIN && !TERRAIN_CDN_KEY_NAME && !TERRAIN_CDN_KEY) return undefined;
  const key = Buffer.from(TERRAIN_CDN_KEY ?? '', 'base64url');
  const origin = new URL(TERRAIN_CDN_ORIGIN ?? '');
  if (origin.protocol !== 'https:' || origin.origin !== TERRAIN_CDN_ORIGIN || key.length !== 16 ||
      !/^[A-Za-z0-9_-]{1,63}$/.test(TERRAIN_CDN_KEY_NAME ?? ''))
    throw new Error('Invalid Cloud CDN terrain signing configuration.');
  return { origin: origin.origin, keyName: TERRAIN_CDN_KEY_NAME!, key };
}

export function createTerrainStorage(bucketName: string, cdn?: CdnSigning,
  storage: Pick<Storage, 'bucket'> = new Storage({ retryOptions: { totalTimeout: 45, maxRetries: 2 } })) {
  const bucket = storage.bucket(bucketName);

  return {
    async publish(worldId: string, artifactId: string, directory: string) {
      const names = await readdir(directory);
      const chunks = names.filter((name) => terrainFilename.test(name) && name !== 'manifest.json');
      const upload = (name: string) => bucket.upload(join(directory, name), {
        destination: `terrain/${worldId}/${artifactId}/${name}`,
        resumable: false,
        preconditionOpts: { ifGenerationMatch: 0 },
        metadata: {
          cacheControl: 'private, no-store',
          contentType: name === 'manifest.json' ? 'application/json' : 'application/octet-stream',
        },
      });
      // The manifest is the publication marker and must arrive after all chunks.
      await Promise.all(chunks.map(upload));
      await upload('manifest.json');
    },

    async removeWorld(worldId: string) {
      await bucket.deleteFiles({ prefix: `terrain/${worldId}/` });
    },

    async links(worldId: string, artifactId: string, names: string[]) {
      const prefix = `terrain/${worldId}/${artifactId}/`;
      const [published] = await bucket.file(prefix + 'manifest.json').exists();
      if (!published) return null;
      const expires = Date.now() + terrainLinkSeconds * 1000;
      return Object.fromEntries(await Promise.all(names.filter((name) => terrainFilename.test(name)).map(async (name) => {
        if (cdn) return [name, signTerrainCdnUrl(cdn, prefix + name, expires)];
        const [url] = await bucket.file(prefix + name).getSignedUrl({ version: 'v4', action: 'read', expires });
        return [name, url];
      })));
    },
  };
}

export type TerrainStorage = ReturnType<typeof createTerrainStorage>;
