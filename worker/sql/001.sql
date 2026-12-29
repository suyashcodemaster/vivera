CREATE TABLE IF NOT EXISTS schema_version(v INTEGER PRIMARY KEY);
CREATE TABLE config(
  id INTEGER PRIMARY KEY CHECK(id=1),
  sales TEXT NOT NULL CHECK(sales IN ('PREVIEW','OPEN','PAUSED','FINAL')),
  doors INTEGER NOT NULL CHECK(doors IN (0,1)),
  domain TEXT, policy_rev INTEGER NOT NULL, rev INTEGER NOT NULL
);
INSERT INTO config VALUES(1,'PREVIEW',0,NULL,1,1);

CREATE TABLE users(
  uid TEXT PRIMARY KEY NOT NULL, email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'ATTENDEE'
    CHECK(role IN ('ATTENDEE','GATE')),
  gate INTEGER CHECK(gate IN (1,2)), created_ms INTEGER NOT NULL,
  CHECK((role='ATTENDEE' AND gate IS NULL) OR (role='GATE' AND gate IS NOT NULL))
);
CREATE TABLE seats(n INTEGER PRIMARY KEY CHECK(n BETWEEN 1 AND 100));
INSERT INTO seats(n)
  WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n<100)
  SELECT n FROM s;

CREATE TABLE claims(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
  uid TEXT NOT NULL REFERENCES users(uid), seat INTEGER REFERENCES seats(n),
  state TEXT NOT NULL CHECK(state IN
    ('WAITING','HELD','CHECKING','CONFIRMED','EXPIRED','LEFT','VOID')),
  created_ms INTEGER NOT NULL, held_ms INTEGER, until_ms INTEGER,
  policy_rev INTEGER NOT NULL, reason TEXT, changed_ms INTEGER NOT NULL,
  CHECK((seat IS NULL AND held_ms IS NULL AND until_ms IS NULL AND state IN ('WAITING','LEFT'))
     OR (seat IS NOT NULL AND held_ms IS NOT NULL AND until_ms IS NOT NULL
         AND until_ms=held_ms+300000 AND state NOT IN ('WAITING','LEFT')))
);
CREATE UNIQUE INDEX one_person ON claims(uid)
  WHERE state IN ('WAITING','HELD','CHECKING','CONFIRMED');
CREATE UNIQUE INDEX one_seat ON claims(seat)
  WHERE state IN ('HELD','CHECKING','CONFIRMED');
CREATE INDEX front ON claims(seq) WHERE state='WAITING';
CREATE INDEX due ON claims(state,until_ms);
CREATE INDEX history ON claims(uid,seq);

CREATE TABLE orders(
  claim TEXT PRIMARY KEY NOT NULL REFERENCES claims(id),
  receipt TEXT NOT NULL UNIQUE CHECK(length(receipt)<=40), oid TEXT UNIQUE,
  state TEXT NOT NULL CHECK(state IN ('CREATING','UNKNOWN','READY','REVIEW')),
  amount INTEGER NOT NULL CHECK(amount=19900), currency TEXT NOT NULL CHECK(currency='INR'),
  created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
  CHECK(state!='READY' OR oid IS NOT NULL)
);
CREATE TABLE payments(
  pid TEXT PRIMARY KEY NOT NULL, claim TEXT NOT NULL REFERENCES orders(claim),
  status TEXT NOT NULL CHECK(status IN
    ('created','authorized','captured','failed','refunded')),
  amount INTEGER NOT NULL, currency TEXT NOT NULL, created_s INTEGER NOT NULL,
  proof_ms INTEGER, proof_kind TEXT, seen_ms INTEGER NOT NULL,
  captured_ms INTEGER, refunded INTEGER NOT NULL DEFAULT 0 CHECK(refunded>=0),
  UNIQUE(pid,claim)
);
CREATE INDEX pay_claim ON payments(claim);
CREATE TABLE refunds(
  pid TEXT PRIMARY KEY NOT NULL REFERENCES payments(pid),
  idem TEXT NOT NULL UNIQUE, rid TEXT UNIQUE, reason TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK(amount>0), state TEXT NOT NULL
    CHECK(state IN ('PENDING','SENT','PROCESSED','REVIEW')),
  updated_ms INTEGER NOT NULL
);
CREATE TABLE tickets(
  id TEXT PRIMARY KEY NOT NULL, claim TEXT NOT NULL UNIQUE REFERENCES claims(id),
  pid TEXT NOT NULL UNIQUE, ref TEXT NOT NULL UNIQUE, issued_ms INTEGER NOT NULL,
  revoked_ms INTEGER, FOREIGN KEY(pid,claim) REFERENCES payments(pid,claim)
);
CREATE TABLE inbox(
  eid TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL, digest TEXT NOT NULL,
  oid TEXT, pid TEXT, rid TEXT, event_s INTEGER, received_ms INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('NEW','DONE','REVIEW'))
);
CREATE INDEX inbox_oid ON inbox(oid,state);
CREATE TABLE jobs(
  k TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL,
  run_ms INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  lease TEXT, lease_until_ms INTEGER
);
CREATE INDEX jobs_due ON jobs(run_ms);
CREATE TABLE commands(
  uid TEXT NOT NULL REFERENCES users(uid), idem TEXT NOT NULL,
  fingerprint TEXT NOT NULL, result TEXT NOT NULL, expires_ms INTEGER NOT NULL,
  PRIMARY KEY(uid,idem)
);
CREATE INDEX command_expiry ON commands(expires_ms);

CREATE TABLE loans(
  id TEXT PRIMARY KEY NOT NULL, gate INTEGER NOT NULL CHECK(gate IN (1,2)),
  uid TEXT NOT NULL REFERENCES users(uid), device_key TEXT NOT NULL,
  started_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, returned_ms INTEGER,
  ack INTEGER NOT NULL DEFAULT 0, snapshot TEXT NOT NULL
);
CREATE UNIQUE INDEX gate_lock ON loans(gate) WHERE returned_ms IS NULL;
CREATE TABLE scans(
  eid TEXT PRIMARY KEY NOT NULL, ticket TEXT REFERENCES tickets(id),
  uid TEXT NOT NULL REFERENCES users(uid), gate INTEGER NOT NULL CHECK(gate IN (1,2)),
  source TEXT NOT NULL CHECK(source IN ('QR','DESK','OFFLINE')),
  decision TEXT NOT NULL, observed_ms INTEGER NOT NULL, received_ms INTEGER NOT NULL,
  loan TEXT REFERENCES loans(id), seq INTEGER, offset_ms INTEGER, uptime_ms INTEGER,
  evidence TEXT NOT NULL, UNIQUE(loan,seq)
);
CREATE INDEX scans_ticket ON scans(ticket,received_ms);
CREATE TABLE admissions(
  ticket TEXT PRIMARY KEY NOT NULL REFERENCES tickets(id),
  eid TEXT NOT NULL UNIQUE REFERENCES scans(eid), accepted_ms INTEGER NOT NULL
);
CREATE TABLE audit(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, at_ms INTEGER NOT NULL,
  actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, detail TEXT NOT NULL
);
CREATE TABLE cases(
  k TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL,
  opened_ms INTEGER NOT NULL, closed_ms INTEGER, note TEXT
);
CREATE INDEX open_cases ON cases(closed_ms,opened_ms);
INSERT INTO schema_version VALUES(1);
