import type { SqlExec } from '../../worker/db.ts';

export interface InvariantReport {
  ok: boolean;
  seedSeats: number;
  foreignKeyViolations: number;
  dupSeats: number;
  dupUsers: number;
  confirmedWithoutTicket: number;
  invalidActiveTickets: number;
  badAdmissions: number;
  grossPaise: number;
  ticketsCount: number;
  occupiedCount: number;
  waitingCount: number;
}

export function checkSqlInvariants(sql: SqlExec): InvariantReport {
  const seedSeats = sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM seats').one().c;
  const fk = sql.exec('PRAGMA foreign_key_check').toArray().length;

  const dupSeats = sql
    .exec<{ seat: number }>(
      `SELECT seat FROM claims WHERE state IN ('HELD','CHECKING','CONFIRMED')
       GROUP BY seat HAVING COUNT(*) > 1`,
    )
    .toArray().length;

  const dupUsers = sql
    .exec<{ uid: string }>(
      `SELECT uid FROM claims WHERE state IN ('WAITING','HELD','CHECKING','CONFIRMED')
       GROUP BY uid HAVING COUNT(*) > 1`,
    )
    .toArray().length;

  const confirmedWithoutTicket = sql
    .exec<{ id: string }>(
      `SELECT c.id FROM claims c LEFT JOIN tickets t ON t.claim = c.id
       WHERE c.state = 'CONFIRMED' AND t.id IS NULL`,
    )
    .toArray().length;

  const invalidActiveTickets = sql
    .exec<{ id: string }>(
      `SELECT t.id FROM tickets t JOIN payments p ON p.pid = t.pid JOIN claims c ON c.id = t.claim
       WHERE t.revoked_ms IS NULL AND
         (c.state <> 'CONFIRMED' OR p.status <> 'captured' OR p.captured_ms IS NULL
          OR p.amount <> 19900 OR p.currency <> 'INR' OR p.refunded >= p.amount)`,
    )
    .toArray().length;

  const badAdmissions = sql
    .exec<{ ticket: string }>(
      `SELECT a.ticket FROM admissions a JOIN scans s ON s.eid = a.eid
       WHERE a.ticket <> s.ticket OR s.ticket IS NULL OR s.decision <> 'ADMIT'`,
    )
    .toArray().length;

  const grossPaise =
    sql
      .exec<{ g: number | null }>(
        'SELECT SUM(CASE WHEN captured_ms IS NOT NULL THEN amount ELSE 0 END) AS g FROM payments',
      )
      .one().g ?? 0;

  const ticketsCount = sql
    .exec<{ c: number }>('SELECT COUNT(*) AS c FROM tickets WHERE revoked_ms IS NULL')
    .one().c;

  const occupiedCount = sql
    .exec<{ c: number }>(
      "SELECT COUNT(*) AS c FROM claims WHERE state IN ('HELD','CHECKING','CONFIRMED')",
    )
    .one().c;

  const waitingCount = sql
    .exec<{ c: number }>("SELECT COUNT(*) AS c FROM claims WHERE state = 'WAITING'")
    .one().c;

  const ok =
    seedSeats === 100 &&
    fk === 0 &&
    dupSeats === 0 &&
    dupUsers === 0 &&
    confirmedWithoutTicket === 0 &&
    invalidActiveTickets === 0 &&
    badAdmissions === 0;

  return {
    ok,
    seedSeats,
    foreignKeyViolations: fk,
    dupSeats,
    dupUsers,
    confirmedWithoutTicket,
    invalidActiveTickets,
    badAdmissions,
    grossPaise,
    ticketsCount,
    occupiedCount,
    waitingCount,
  };
}
