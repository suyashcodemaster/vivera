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
import { apiFetch, newIdempotencyKey } from './api.ts';

const DB_NAME = 'vivera-custody-v1';
const DB_VERSION = 1;

interface CustodyMeta {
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

async function openCustodyDb(): Promise<IDBPDatabase> {
  return openDB(DB_NAME, DB_VERSION, {
    upgrade(db) {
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
  });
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

export async function isOfflineCustodyReady(): Promise<{
  ok: boolean;
  reasons: string[];
}> {
  const reasons: string[] = [];
  if (!window.isSecureContext) reasons.push('HTTPS secure context required.');
  if (!navigator.mediaDevices?.getUserMedia) reasons.push('Camera API unavailable.');
  if (!('indexedDB' in window)) reasons.push('IndexedDB unavailable.');
  if (!('locks' in navigator)) reasons.push('Web Locks API unavailable.');
  if ('storage' in navigator && typeof navigator.storage.persist === 'function') {
    const persisted = await navigator.storage.persist();
    if (!persisted) reasons.push('Persistent storage grant was denied.');
  }
  return { ok: reasons.length === 0, reasons };
}

export async function getActiveLoanMeta(): Promise<CustodyMeta | null> {
  const db = await openCustodyDb();
  const all = (await db.getAll('meta')) as CustodyMeta[];
  return all[0] ?? null;
}

export async function verifySupervisorPin(meta: CustodyMeta, pin: string): Promise<boolean> {
  const candidate = await sha256Hex(`${meta.loanId}|${pin}`);
  return candidate === meta.pinHashHex;
}

export async function enrollOfflineLoan(gate: Gate, supervisorPin: string): Promise<CustodyMeta> {
  if (supervisorPin.trim().length < 4) {
    throw new Error('Supervisor PIN must be at least 4 characters.');
  }
  const readiness = await isOfflineCustodyReady();
  if (!readiness.ok) {
    throw new Error(readiness.reasons.join(' '));
  }

  // Generate non-extractable ECDSA P-256 private key on-device
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ]);
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const cleanPubJwk: JsonWebKey = {
    kty: publicJwk.kty,
    crv: publicJwk.crv,
    x: publicJwk.x,
    y: publicJwk.y,
  };

  // 1. Checkout gate loan
  const loanRes = await apiFetch<LoanCreatedDto>('/api/admin/loans', {
    method: 'POST',
    body: { gate, deviceKey: cleanPubJwk },
    idempotencyKey: newIdempotencyKey(),
  });
  const loan = loanRes.data;

  // 2. Request frozen manifest with signed proof
  const nonce = crypto.randomUUID();
  const sendMs = Date.now();
  const manifestSig = await signTuple(pair.privateKey, [1, 'manifest', loan.loanId, nonce, sendMs]);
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
  const pinHashHex = await sha256Hex(`${loan.loanId}|${supervisorPin}`);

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
    bootId: crypto.randomUUID(),
    pinHashHex,
    privateKey: pair.privateKey,
    publicJwk: cleanPubJwk,
    appVersion: import.meta.env.PUBLIC_VIVERA_BUILD ?? 'dev',
  };

  const db = await openCustodyDb();
  const tx = db.transaction(['meta', 'members', 'used', 'outbox'], 'readwrite', {
    durability: 'strict',
  });
  await tx.objectStore('meta').clear();
  await tx.objectStore('members').clear();
  await tx.objectStore('used').clear();
  await tx.objectStore('outbox').clear();
  await tx.objectStore('meta').put(meta);
  for (const item of manifestRes.data.items) {
    const rec: MemberRecord = { digest: item.digest, ticketId: item.ticketId, seat: item.seat };
    await tx.objectStore('members').put(rec);
  }
  await tx.done;

  // Register dedicated scanner service worker scoped to /scan
  if ('serviceWorker' in navigator) {
    await navigator.serviceWorker.register('/scan-sw.js', { scope: '/scan' });
  }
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
    tx.abort();
    throw new Error('NOT_ENROLLED');
  }
  const estServerMs = wallMs + meta.offsetMs;
  if (meta.sealed || estServerMs >= meta.endMs || wallMs < meta.lastWallMs - 10_000) {
    await tx.done;
    throw new Error(
      meta.sealed
        ? 'LOAN_SEALED'
        : wallMs < meta.lastWallMs - 10_000
          ? 'CLOCK_REGRESSED'
          : 'LOAN_EXPIRED',
    );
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
      await tx.objectStore('used').put(usedRec);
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
    bootId: meta.bootId,
  };
  await tx.objectStore('outbox').put(ev);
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
    const allOutbox = (await db.getAll('outbox')) as OfflineEventDto[];
    const unsent = allOutbox
      .filter((e) => e.seq > meta.ack)
      .sort((a, b) => a.seq - b.seq)
      .slice(0, 25);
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
    meta.ack = res.data.ack;
    await db.put('meta', meta);
    if (res.data.ack < unsent[unsent.length - 1].seq) {
      const remaining = allOutbox.filter((e) => e.seq > meta.ack).length;
      return { ack: meta.ack, conflicts: totalConflicts, pending: remaining };
    }
  }
}

export async function sealAndReturnLoan(): Promise<{ returnedMs: number; ack: number }> {
  const db = await openCustodyDb();
  const meta = await getActiveLoanMeta();
  if (!meta) throw new Error('NOT_ENROLLED');

  // Irreversibly seal local scanning first
  if (!meta.sealed) {
    meta.sealed = true;
    await db.put('meta', meta);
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

  // Clear local scanner lists only after verified server return
  const tx = db.transaction(['meta', 'members', 'used', 'outbox'], 'readwrite', {
    durability: 'strict',
  });
  await tx.objectStore('meta').clear();
  await tx.objectStore('members').clear();
  await tx.objectStore('used').clear();
  await tx.objectStore('outbox').clear();
  await tx.done;

  return { returnedMs: res.data.returnedMs, ack: res.data.ack };
}
