import { timingSafeEqual } from 'node:crypto';
import type { BackupManifestKeyringEntryV15 } from './backup-manifest-keyring.js';
import type { RecoveryBootstrap } from './recovery-bootstrap.js';
import { unwrapStoredKey, type KeyStore } from '../crypto/keystore.js';
import { keyFingerprintOf } from '../crypto/key-file.js';
import type { KeyringRepository } from '../db/keyring-repository.js';

/** Numeric ids are device-local handles. Imported material stays held and
 * never inherits the sender's nonce allocator or active sealing authority. */
export function receiveCloudKeys(options: {
  readonly bootstrap: RecoveryBootstrap;
  readonly registry: readonly BackupManifestKeyringEntryV15[];
  readonly keys: KeyStore;
  readonly repo: KeyringRepository;
  readonly now: string;
}): ReadonlyMap<number, number> {
  const { bootstrap, registry, keys, repo, now } = options;
  const mapping = new Map<number, number>();
  const factsById = new Map(registry.map((entry) => [entry.keyId, entry]));
  const held = keys.listKeys();
  const registered = repo.list();
  const byRef = new Map(registered.map((entry) => [`${entry.keyRef}:${String(entry.version)}`, entry]));
  const custodyByRef = new Map(held.map((entry) => [`${entry.keyRef ?? ''}:${String(entry.version ?? 1)}`, entry]));
  let nextId = [...registered, ...held].reduce((highest, entry) => Math.max(highest, entry.id), 0) + 1;
  const master = keys.masterKeyBytes();
  try {
    const references = new Set<string>();
    for (const record of bootstrap.keys) {
      const facts = factsById.get(record.id);
      const keyRef = facts?.keyRef ?? record.keyRef;
      const version = facts?.version ?? record.version ?? 1;
      if (keyRef === undefined) throw new Error('Cloud sync requires stable key references. Refresh this backup with an updated writer.');
      const reference = `${keyRef}:${String(version)}`;
      if (references.has(reference)) throw new Error('Cloud wrapped keys repeat an identity.');
      references.add(reference);
      if (record.keyRef !== undefined && (record.keyRef !== keyRef || (record.version ?? 1) !== version))
        throw new Error('Cloud wrapped key identity disagrees with its registry.');
      const bytes = unwrapStoredKey(master, record.id, record.wrappedKey);
      try {
        const local = byRef.get(reference);
        const custody = custodyByRef.get(reference);
        const id = local?.id ?? custody?.id ?? nextId++;
        const existing = keys.keyBytes(id);
        try {
          if (existing !== undefined && !timingSafeEqual(existing, bytes))
            throw new Error('Cloud key reference names different held material.');
        } finally {
          existing?.fill(0);
        }
        const kind = facts?.kind ?? record.kind ?? 'library';
        if ((local !== undefined && local.kind !== kind) || (custody?.kind !== undefined && custody.kind !== kind))
          throw new Error('Cloud key domain changed.');
        const fingerprint = keyFingerprintOf(bytes);
        if (facts?.fingerprint != null && facts.fingerprint !== fingerprint) throw new Error('Cloud key fingerprint is invalid.');
        if (local !== undefined && repo.wasRemoved(id)) {
          mapping.set(record.id, id);
          continue;
        }
        if (keys.importKey(id, bytes, { keyRef, version, kind, origin: 'received' }) === 'mismatch')
          throw new Error('Cloud key import would replace held material.');
        if (local === undefined || !local.present)
          repo.register([
            {
              id,
              keyRef,
              version,
              kind,
              origin: local?.origin ?? 'received',
              fingerprint,
              createdAt: local?.createdAt ?? record.createdAt,
              retiredAt: local?.active === true ? null : now,
              present: true,
            },
          ]);
        if (local === undefined) repo.setLabel(id, facts?.label ?? null);
        mapping.set(record.id, id);
      } finally {
        bytes.fill(0);
      }
    }
    for (const entry of registry) {
      if (mapping.has(entry.keyId)) continue;
      const local = byRef.get(`${entry.keyRef}:${String(entry.version)}`);
      const id = local?.id ?? nextId++;
      if (local === undefined)
        repo.register([
          {
            id,
            keyRef: entry.keyRef,
            version: entry.version,
            kind: entry.kind,
            origin: 'received',
            fingerprint: entry.fingerprint,
            createdAt: now,
            retiredAt: now,
            present: false,
          },
        ]);
      if (local === undefined) repo.setLabel(id, entry.label);
      mapping.set(entry.keyId, id);
    }
    return mapping;
  } finally {
    master.fill(0);
  }
}
