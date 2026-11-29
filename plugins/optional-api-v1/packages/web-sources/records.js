import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const writers = new Map();
const empty = { get: () => undefined, list: () => [] };
const pathFor = (host, legacy) => legacy
  ? resolve(host.context.storageRoot, '..', 'financial-research', 'execution.sqlite')
  : resolve(host.context.storageRoot, 'evidence.sqlite');

function reader(db) {
  const read = db.prepare('SELECT value FROM records WHERE collection=? AND id=?');
  const list = db.prepare('SELECT value FROM records WHERE collection=? ORDER BY id');
  return {
    get(collection, id) {
      const record = read.get(collection, id);
      return record && JSON.parse(record.value);
    },
    list(collection) { return list.all(collection).map(record => JSON.parse(record.value)); },
  };
}

function readOnly(file, fn) {
  // SQLite may create -wal / -shm even for a read-only connection to a closed WAL database.
  // immutable=1 is safe once checkpointed. With a live WAL, ordinary read-only locking sees the latest commits.
  const path = existsSync(file + '-wal') ? file : pathToFileURL(file).href + '?mode=ro&immutable=1';
  const db = new DatabaseSync(path, { readOnly: true });
  try { return fn(reader(db)); } finally { db.close(); }
}

export function readRecords(host, legacy, fn) {
  const file = pathFor(host, legacy);
  if (!legacy && writers.has(file)) return fn(writers.get(file));
  if (!existsSync(file)) return fn(empty);
  if (!existsSync(file + '-wal') || existsSync(file + '-shm')) return readOnly(file, fn);

  // An interrupted or copied WAL database may lack its transient index. Rebuild it only on a private copy.
  const temporary = mkdtempSync(join(tmpdir(), 'sesame-evidence-wal-'));
  const copy = join(temporary, 'snapshot.sqlite');
  try {
    copyFileSync(file, copy);
    copyFileSync(file + '-wal', copy + '-wal');
    return readOnly(copy, fn);
  } finally {
    for (const suffix of ['-shm', '-wal', '']) if (existsSync(copy + suffix)) unlinkSync(copy + suffix);
    rmdirSync(temporary);
  }
}

// Only a live query writes records. Its normalized and raw dataset indexes commit together.
export function records(host) {
  const file = pathFor(host, false);
  if (writers.has(file)) return writers.get(file);
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS records (collection TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(collection,id))');
    const insert = db.prepare('INSERT INTO records(collection,id,value) VALUES (?,?,?)');
    const update = db.prepare('INSERT INTO records(collection,id,value) VALUES (?,?,?) ON CONFLICT(collection,id) DO UPDATE SET value=excluded.value');
    const repository = {
      ...reader(db),
      add(collection, value) { insert.run(collection, value.id, JSON.stringify(value)); },
      access(value) { update.run('research_access', value.id, JSON.stringify(value)); },
      transaction(fn) {
        db.exec('BEGIN IMMEDIATE');
        try { fn(); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; }
      },
      close() { db.close(); writers.delete(file); },
    };
    writers.set(file, repository);
    return repository;
  } catch (error) { db.close(); throw error; }
}

export function closeRecords(host) { writers.get(pathFor(host, false))?.close(); }
