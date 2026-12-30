import canonicalize from 'canonicalize';
import { openDB, type IDBPDatabase } from 'idb';
import type {
  Gate,
  LoanCreatedDto,
  OfflineEventDto,
  OfflineManifestDto,
  OfflineSyncResponseDto,
  ScanResult,
} from '../shared/contract.ts';
import { parseCanonicalQr } from '../shared/validation.ts';
import { ApiClientError, apiFetch, newIdempotencyKey } from './api.ts';

const DB_NAME = 'vivera-custody-v1';
const DB_VERSION = 2;
const appVersion = import.meta.env.PUBLIC_VIVERA_BUILD ?? 'dev';
const bootId = crypto.randomUUID();

export interface Setup {
  gate: Gate;
  key: string;
  privateKey: CryptoKey;
  publicJwk: JsonWebKey;
  salt: string;
  pinHashHex: string;
  loanId?: string;
  dispatched?: boolean;
}

export interface CustodyMeta {
  salt?: string;
  failures?: number;
  retryMs?: number;
  handedOff?: boolean;
  admitted?: number;
  members?: number;
  conflicts?: number;
  loanId: string;
  gate: Gate;
  endMs: number;
  issuedMs: number;
  offsetMs: number;
  seq: number;
  ack: number;
  sealed: boolean;
  lastWallMs: number;
  bootId: string;
  pinHashHex: string;
  privateKey: CryptoKey;
  publicJwk: JsonWebKey;
  appVersion: string;
}

interface MemberRecord {
  digest: string;
  ticketId: string;
  seat: string;
}

interface UsedRecord {
  ticketId: string;
  eid: string;
  seq: number;
  wallMs: number;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256Base64Url(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return bytesToBase64Url(new Uint8Array(hash));
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

let connection: Promise<IDBPDatabase> | undefined;
async function openCustodyDb(): Promise<IDBPDatabase> {
  return (connection ??= openDB(DB_NAME, DB_VERSION, {
    upgrade(db) {
      if (!db.objectStoreNames.contains('setup')) db.createObjectStore('setup');

      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'loanId' });
      }
      if (!db.objectStoreNames.contains('members')) {
        db.createObjectStore('members', { keyPath: 'digest' });
      }
      if (!db.objectStoreNames.contains('used')) {
        db.createObjectStore('used', { keyPath: 'ticketId' });
      }
      if (!db.objectStoreNames.contains('outbox')) {
        db.createObjectStore('outbox', { keyPath: 'seq' });
      }
    },
  }));
}

async function signTuple(privateKey: CryptoKey, tuple: unknown[]): Promise<string> {
  const canon = canonicalize(tuple);
  if (typeof canon !== 'string') throw new Error('CANONICALIZE_FAILED');
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    new TextEncoder().encode(canon),
  );
  return bytesToBase64Url(new Uint8Array(sig));
}

// A supervisor PIN is a device screen lock. Online admin checks and signed
// commands remain mandatory for enrollment, reconciliation and return.
async function pinVerifier(pin: string, salt: string) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: 600_000 },
    key,
    256,
  );
  return bytesToBase64Url(new Uint8Array(bits));
}

async function prepareShell() {
  if (
    !window.isSecureContext ||
    !navigator.mediaDevices?.getUserMedia ||
    !navigator.locks ||
    !navigator.serviceWorker ||
    !navigator.storage?.persist ||
    !navigator.storage.persisted
  )
    throw new Error(
      'Use a dedicated device with HTTPS, camera, persistent storage and browser locks.',
    );
  if (!(await navigator.storage.persist()))
    throw new Error('Allow persistent storage on this device before assigning a gate.');
  const camera = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: 'environment' } },
    audio: false,
  });
  camera.getTracks().forEach((t) => t.stop());
  const registration = await navigator.serviceWorker.register('/scan-sw.js', {
    scope: '/scan',
    updateViaCache: 'none',
  });
  const worker = registration.installing ?? registration.active;
  if (!worker) throw new Error('Scanner cache unavailable. Reconnect and retry.');
  if (worker.state !== 'activated') {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(false), 20000);
      function finish(ok: boolean) {
        clearTimeout(timer);
        worker?.removeEventListener('statechange', check);
        if (ok) resolve();
        else
          reject(
            new Error(
              'Could not install the offline scanner. Close other scanner tabs and reload.',
            ),
          );
      }
      function check() {
        if (worker?.state === 'activated') finish(true);
        else if (worker?.state === 'redundant') finish(false);
      }
      worker.addEventListener('statechange', check);
      check();
    });
  }
  if (!(await caches.has('vivera-scan-' + appVersion)))
    throw new Error('Scanner version changed. Reload before assigning this gate.');
}

export async function getActiveLoanMeta(): Promise<CustodyMeta | null> {
  const db = await openCustodyDb();
  const all = (await db.getAll('meta')) as CustodyMeta[];
  return all[0] ?? null;
}

export async function getSetup(): Promise<Setup | undefined> {
  return (await openCustodyDb()).get('setup', 'pending');
}

async function updateMeta(loanId: string, update: (record: CustodyMeta) => void) {
  const db = await openCustodyDb();
  const tx = db.transaction('meta', 'readwrite', { durability: 'strict' });
  const current = (await tx.store.get(loanId)) as CustodyMeta | undefined;
  if (!current)
    throw new Error('Missing local gate list. Stop scanning and contact the organizer.');
  update(current);
  await tx.store.put(current);
  await tx.done;
  return current;
}
export async function setHandoff(id: string, handedOff: boolean) {
  return updateMeta(id, (m) => {
    m.handedOff = handedOff;
  });
}
export function scanBlock(meta: CustodyMeta) {
  if (meta.sealed) return 'This gate list is sealed. Finish returning it online.';
  if (meta.appVersion !== appVersion)
    return 'Scanner version changed. Stop scanning and return the gate online.';
  if (!meta.privateKey) return 'Device key missing. Stop scanning and call the supervisor.';
  if (Date.now() + meta.offsetMs >= meta.endMs)
    return 'Shift expired. Sync and return this gate online.';
  if (Date.now() < meta.lastWallMs - 10_000)
    return 'Device clock moved backwards. Contact the supervisor.';
  return '';
}
export async function unlockScanner(meta: CustodyMeta, pin: string): Promise<CustodyMeta> {
  const blocked = scanBlock(meta);
  if (blocked) throw new Error(blocked);
  const wait = (meta.retryMs ?? 0) - Date.now();
  if (wait > 0) throw new Error('Try again in ' + Math.ceil(wait / 1000) + ' seconds.');
  const candidate = meta.salt
    ? await pinVerifier(pin, meta.salt)
    : await sha256Hex(meta.loanId + '|' + pin);
  const correct = candidate === meta.pinHashHex;
  const result = await updateMeta(meta.loanId, (current) => {
    if (!current.handedOff || current.sealed)
      throw new Error('Sign out of the organizer account before unlocking.');
    current.failures = correct ? 0 : (current.failures ?? 0) + 1;
    current.retryMs = correct ? 0 : Date.now() + Math.min(60, 2 ** (current.failures - 1)) * 1000;
  });
  if (!correct) throw new Error('Incorrect PIN. Wait before retrying.');
  return result;
}

export async function enrollOfflineLoan(gate: Gate, supervisorPin: string): Promise<CustodyMeta> {
  if (await getActiveLoanMeta())
    throw new Error('Return the current gate before starting another.');
  const db = await openCustodyDb();
  let draft = await getSetup();
  if (!draft) {
    if (!/^\d{6,12}$/.test(supervisorPin)) throw new Error('Choose a 6–12 digit supervisor PIN.');
    for (const name of ['members', 'used', 'outbox']) {
      if (await db.count(name))
        throw new Error('Existing scan records found. Contact the supervisor.');
    }
    await prepareShell();
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'sign',
      'verify',
    ]);
    const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const salt = crypto.randomUUID();
    draft = {
      gate,
      key: newIdempotencyKey(),
      privateKey: pair.privateKey,
      publicJwk: { kty, crv, x, y },
      salt,
      pinHashHex: await pinVerifier(supervisorPin, salt),
    };
    // Persist the non-extractable key and the original command BEFORE taking
    // authority. Retrying after a lost response must never create another key.
    const tx = db.transaction('setup', 'readwrite', { durability: 'strict' });
    await tx.store.add(draft, 'pending');
    await tx.done;
  }
  if (!draft.loanId) {
    const uncertain = draft.dispatched;
    draft.dispatched = true;
    await db.put('setup', draft, 'pending');
    try {
      const res = await apiFetch<LoanCreatedDto>('/api/admin/loans', {
        method: 'POST',
        body: { gate: draft.gate, deviceKey: draft.publicJwk },
        idempotencyKey: draft.key,
      });
      draft.loanId = res.data.loanId;
      await db.put('setup', draft, 'pending');
    } catch (error) {
      if (
        !uncertain &&
        error instanceof ApiClientError &&
        error.status >= 400 &&
        error.status < 500
      )
        await db.delete('setup', 'pending');
      throw error;
    }
  }
  const loan = { loanId: draft.loanId };
  const nonce = crypto.randomUUID();
  const sendMs = Date.now();
  const manifestSig = await signTuple(draft.privateKey, [
    1,
    'manifest',
    loan.loanId,
    nonce,
    sendMs,
  ]);
  const manifestRes = await apiFetch<OfflineManifestDto>(
    `/api/admin/loans/${loan.loanId}/manifest`,
    {
      method: 'POST',
      body: { nonce, issuedMs: sendMs, signature: manifestSig },
    },
  );
  const recvMs = Date.now();
  const midpoint = Math.round((sendMs + recvMs) / 2);
  const offsetMs = manifestRes.data.serverMs - midpoint;
  const manifest = manifestRes.data;
  if (manifest.loanId !== loan.loanId || manifest.gate !== draft.gate || manifest.items.length > 50)
    throw new Error('Incorrect gate list. Keep the device locked.');

  const meta: CustodyMeta = {
    loanId: loan.loanId,
    gate: manifestRes.data.gate,
    endMs: manifestRes.data.endMs,
    issuedMs: manifestRes.data.issuedMs,
    offsetMs,
    seq: 0,
    ack: 0,
    sealed: false,
    lastWallMs: sendMs,
    bootId,
    salt: draft.salt,
    pinHashHex: draft.pinHashHex,
    privateKey: draft.privateKey,
    publicJwk: draft.publicJwk,
    appVersion,
    members: manifest.items.length,
    admitted: 0,
    handedOff: false,
  };

  const tx = db.transaction(['setup', 'meta', 'members', 'used', 'outbox'], 'readwrite', {
    durability: 'strict',
  });
  if (
    (await tx.objectStore('meta').count()) ||
    (await tx.objectStore('members').count()) ||
    (await tx.objectStore('used').count()) ||
    (await tx.objectStore('outbox').count())
  )
    throw new Error('Existing scan records found. Contact the supervisor.');
  await tx.objectStore('meta').add(meta);
  for (const item of manifest.items) await tx.objectStore('members').add(item);
  await tx.objectStore('setup').delete('pending');
  await tx.done;
  return meta;
}

export async function runWithSingleTabLock<T>(fn: () => Promise<T>): Promise<T> {
  if (!('locks' in navigator)) {
    throw new Error('WEB_LOCKS_UNAVAILABLE');
  }
  return navigator.locks.request('vivera-offline-scanner', { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error('ANOTHER_SCANNER_TAB_ACTIVE');
    return fn();
  });
}

export async function redeemOfflineQr(
  qr: string,
): Promise<{ result: ScanResult; seat?: string; gate?: Gate; seq: number }> {
  if (!(await navigator.storage?.persisted?.()))
    throw new Error('Persistent storage lost. Stop and contact the supervisor.');
  const digest = await sha256Base64Url(qr);
  const parsed = parseCanonicalQr(qr);
  const wallMs = Date.now();
  const uptimeMs = Math.floor(performance.now());
  const eid = crypto.randomUUID();
  const db = await openCustodyDb();

  const tx = db.transaction(['meta', 'members', 'used', 'outbox'], 'readwrite', {
    durability: 'strict',
  });
  const metas = (await tx.objectStore('meta').getAll()) as CustodyMeta[];
  const meta = metas[0];
  if (!meta) {
    await tx.done;
    throw new Error('NOT_ENROLLED');
  }
  const blocked = scanBlock(meta);
  if (
    blocked ||
    !meta.handedOff ||
    (await tx.objectStore('members').count()) !== meta.members ||
    (await tx.objectStore('used').count()) !== meta.admitted ||
    (await tx.objectStore('outbox').count()) !== meta.seq
  ) {
    await tx.done;
    throw new Error(blocked || 'Gate list incomplete. Stop and contact the supervisor.');
  }

  const member = (await tx.objectStore('members').get(digest)) as MemberRecord | undefined;
  let decision: ScanResult;
  let ticketId: string | null = null;
  let seat: string | undefined;
  let redirectGate: Gate | undefined;

  if (!member) {
    if (parsed && parsed.gate !== meta.gate) {
      decision = 'WRONG_GATE';
      redirectGate = parsed.gate;
    } else {
      decision = 'INVALID';
    }
  } else {
    ticketId = member.ticketId;
    seat = member.seat;
    const already = (await tx.objectStore('used').get(member.ticketId)) as UsedRecord | undefined;
    if (already) {
      decision = 'ALREADY';
    } else {
      decision = 'ADMIT';
      const usedRec: UsedRecord = {
        ticketId: member.ticketId,
        eid,
        seq: meta.seq + 1,
        wallMs,
      };
      await tx.objectStore('used').add(usedRec);
      meta.admitted = (meta.admitted ?? 0) + 1;
    }
  }

  const nextSeq = meta.seq + 1;
  const ev: OfflineEventDto = {
    eid,
    loanId: meta.loanId,
    seq: nextSeq,
    ticketId,
    gate: meta.gate,
    decision,
    wallMs,
    offsetMs: meta.offsetMs,
    uptimeMs,
    bootId,
  };
  await tx.objectStore('outbox').add(ev);
  meta.seq = nextSeq;
  meta.lastWallMs = wallMs;
  await tx.objectStore('meta').put(meta);
  await tx.done;

  return { result: decision, seat, gate: redirectGate ?? meta.gate, seq: nextSeq };
}

export async function syncOfflineOutbox(): Promise<{
  ack: number;
  conflicts: number;
  pending: number;
}> {
  const db = await openCustodyDb();
  const meta = await getActiveLoanMeta();
  if (!meta) throw new Error('NOT_ENROLLED');

  let totalConflicts = 0;
  while (true) {
    const unsent = (await db.getAll(
      'outbox',
      IDBKeyRange.lowerBound(meta.ack + 1),
      25,
    )) as OfflineEventDto[];
    if (
      unsent.some((event, i) => event.seq !== meta.ack + 1 + i || event.loanId !== meta.loanId) ||
      (!unsent.length && meta.ack !== meta.seq)
    )
      throw new Error('Scan history has a gap. Stop and contact the supervisor.');
    if (unsent.length === 0) {
      return { ack: meta.ack, conflicts: totalConflicts, pending: 0 };
    }
    const from = unsent[0].seq;
    const sig = await signTuple(meta.privateKey, [1, 'sync', meta.loanId, from, unsent]);
    const res = await apiFetch<OfflineSyncResponseDto>(`/api/admin/loans/${meta.loanId}/sync`, {
      method: 'POST',
      body: { from, events: unsent, signature: sig },
    });
    totalConflicts += res.data.conflicts;
    const last = unsent[unsent.length - 1].seq;
    if (!Number.isInteger(res.data.ack) || res.data.ack < meta.ack || res.data.ack > last)
      throw new Error('Unexpected server response. Keep this scanner locked.');
    meta.ack = res.data.ack;
    await updateMeta(meta.loanId, (m) => {
      m.ack = Math.max(m.ack, meta.ack);
      m.conflicts = (m.conflicts ?? 0) + res.data.conflicts;
    });
    if (meta.ack < last)
      throw new Error(
        'Server stopped at scan ' + meta.ack + '. Resolve the conflict with the supervisor.',
      );
  }
}

export async function sealAndReturnLoan(): Promise<{ returnedMs: number; ack: number }> {
  const db = await openCustodyDb();
  const meta = await getActiveLoanMeta();
  if (!meta) throw new Error('NOT_ENROLLED');

  // Irreversibly seal local scanning first
  if (!meta.sealed) {
    await updateMeta(meta.loanId, (m) => {
      m.sealed = true;
    });
  }

  const syncRes = await syncOfflineOutbox();
  if (syncRes.pending > 0 || syncRes.ack !== meta.seq) {
    throw new Error('Cannot return loan until every offline event is acknowledged.');
  }

  const sig = await signTuple(meta.privateKey, [1, 'return', meta.loanId, meta.seq]);
  const res = await apiFetch<{ loanId: string; returnedMs: number; ack: number }>(
    `/api/admin/loans/${meta.loanId}/return`,
    {
      method: 'POST',
      body: { finalSeq: meta.seq, signature: sig },
    },
  );

  if (res.data.loanId !== meta.loanId || res.data.ack !== meta.seq)
    throw new Error('Return unconfirmed. Retry on this device.');
  // Clear local scanner lists only after verified server return
  const tx = db.transaction(['meta', 'members', 'used', 'outbox'], 'readwrite', {
    durability: 'strict',
  });
  await tx.objectStore('meta').clear();
  await tx.objectStore('members').clear();
  await tx.objectStore('used').clear();
  await tx.objectStore('outbox').clear();
  await tx.done;

  const registration = await navigator.serviceWorker.getRegistration('/scan');
  if (registration && new URL(registration.scope).pathname === '/scan')
    await registration.unregister();
  return { returnedMs: res.data.returnedMs, ack: res.data.ack };
}
