import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { join, toNamespacedPath } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { diagnosticFile } from './skill-diagnostics.mjs';

async function sourceFiles(root, profileId) {
  const parent = ['scopes', profileId, 'data'];
  const file = await diagnosticFile(root, [...parent, 'memos.db']);
  if (!file) return null;
  const wal = await diagnosticFile(root, [...parent, 'memos.db-wal']);
  if (await diagnosticFile(root, [...parent, 'memos.db-journal'])) {
    throw new Error('Recall database has a rollback journal');
  }
  return Promise.all((wal ? [file, wal] : [file]).map(async path => {
    const { dev, ino, size, mtimeNs, ctimeNs } = await lstat(toNamespacedPath(path), { bigint: true });
    return { path: toNamespacedPath(path), identity: [dev, ino, size, mtimeNs, ctimeNs].join(':') };
  }));
}

export async function withRecallSnapshot(root, profileId, signal, read) {
  signal.throwIfAborted();
  const sources = await sourceFiles(root, profileId);
  if (!sources) return null;
  const directory = await mkdtemp(toNamespacedPath(join(root, '.recall-')));
  const database = join(directory, 'memos.db');
  try {
    // Opening a WAL database through SQLite can create or update shared memory,
    // even in read-only mode. Give SQLite only the checked copy and let it
    // rebuild its own WAL index, retaining commits beyond the last checkpoint.
    for (const [index, source] of sources.entries()) {
      const hash = createHash('sha256');
      await pipeline(
        createReadStream(source.path),
        async function* (chunks) {
          for await (const chunk of chunks) {
            hash.update(chunk);
            yield chunk;
          }
        },
        createWriteStream(index === 0 ? database : database + '-wal', { flags: 'wx', mode: 0o600 }),
        { signal },
      );
      source.digest = hash.digest('hex');
    }
    // Check content as well as file identity. Windows can defer timestamp
    // updates while the writer holds an open handle.
    for (const source of sources) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(source.path, { signal })) hash.update(chunk);
      if (hash.digest('hex') !== source.digest) throw new Error('Recall database changed during snapshot');
    }
    const checked = await sourceFiles(root, profileId);
    if (checked?.length !== sources.length || sources.some((source, index) => source.identity !== checked[index].identity)) {
      throw new Error('Recall database changed during snapshot');
    }
    signal.throwIfAborted();
    return await read(database);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 2, retryDelay: 25 });
  }
}
