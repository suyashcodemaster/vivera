export type SalesState = 'PREVIEW' | 'OPEN' | 'PAUSED' | 'FINAL';
export type Role = 'ATTENDEE' | 'GATE' | 'ADMIN';
export type StoredRole = 'ATTENDEE' | 'GATE';
export type Gate = 1 | 2;
export type ClaimState =
  'WAITING' | 'HELD' | 'CHECKING' | 'CONFIRMED' | 'EXPIRED' | 'LEFT' | 'VOID';
export type OrderState = 'CREATING' | 'UNKNOWN' | 'READY' | 'REVIEW';
export type PaymentStatus = 'created' | 'authorized' | 'captured' | 'failed' | 'refunded';
export type RefundState = 'PENDING' | 'SENT' | 'PROCESSED' | 'REVIEW';
type RecoveryAction = 'PAY' | 'WAIT' | 'VIEW_PASS' | 'REFUND_PENDING' | 'REFUNDED' | 'CONTACT_DESK';

export type ScanResult =
  | 'ADMIT'
  | 'WRONG_GATE'
  | 'ALREADY'
  | 'INVALID'
  | 'REVOKED'
  | 'REVIEW'
  | 'CLOSED'
  | 'GATE_LOCKED'
  | 'NO_CONNECTION';

export type AdminTab = 'overview' | 'transactions' | 'attendees' | 'settings' | 'audit';
export type AdminSearchView = 'transactions' | 'attendees' | 'audit' | 'cases';

export type ErrorCode =
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'EMAIL_UNVERIFIED'
  | 'DOMAIN_BLOCKED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'KEY_REUSED'
  | 'SEAT_TAKEN'
  | 'ACTIVE_CLAIM'
  | 'QUEUE_FIRST'
  | 'SOLD_OUT'
  | 'PICK_AVAILABLE'
  | 'PROMOTED'
  | 'COOLDOWN'
  | 'SALES_CLOSED'
  | 'SALES_PAUSED'
  | 'STALE_CONFIG'
  | 'POLICY_FROZEN'
  | 'FINAL_BLOCKED'
  | 'OFFLINE_DISABLED'
  | 'GATE_LOCKED'
  | 'LOAN_CONFLICT'
  | 'HOLD_EXPIRED'
  | 'TOO_LARGE'
  | 'UNSUPPORTED_MEDIA'
  | 'UNPROCESSABLE'
  | 'RATE_LIMITED'
  | 'RETRY_SHORT'
  | 'SERVICE_UNAVAILABLE';

export interface ApiOk<T> {
  data: T;
  nowMs: number;
  rev: number;
}

export interface ApiErr {
  error: {
    code: ErrorCode;
    message: string;
    retryAfterMs?: number;
    fields?: Record<string, string>;
  };
  nowMs: number;
  requestId: string;
  rev?: number;
}

export interface SessionDto {
  uid: string;
  role: Role;
  gate: Gate | null;
  eligible: boolean;
  expiresMs: number;
}

export interface AvailabilityDto {
  sales: SalesState;
  doors: boolean;
  domain: string | null;
  free: number;
  held: number;
  confirmed: number;
  map: string;
  queueOpen: boolean;
  asOfMs: number;
}

export interface ClaimDto {
  id: string;
  state: ClaimState;
  seat: string | null;
  heldMs: number | null;
  untilMs: number | null;
  reason: string | null;
}

export interface RecoveryDto {
  claimId: string;
  state:
    ClaimState | OrderState | PaymentStatus | RefundState | 'LATE_REFUND' | 'REFUNDED' | 'REVIEW';
  amount: number;
  updatedMs: number;
  action: RecoveryAction;
  message: string;
  oidSuffix: string | null;
  pidSuffix: string | null;
  orderReady: boolean;
  canRetry: boolean;
}

export interface HistoryItemDto {
  claimId: string;
  seat: string | null;
  state: ClaimState;
  amount: number;
  oidSuffix: string | null;
  pidSuffix: string | null;
  paymentStatus: PaymentStatus | null;
  refundState: RefundState | null;
  reason: string | null;
  updatedMs: number;
}

export interface MeDto {
  uid: string;
  name: string;
  email: string;
  role: Role;
  gate: Gate | null;
  eligible: boolean;
  domain: string | null;
  sales: SalesState;
  doors: boolean;
  claim: ClaimDto | null;
  position: number | null;
  ticketRef: string | null;
  recovery: RecoveryDto | null;
  history: HistoryItemDto[];
}

export interface OrderDto {
  claimId: string;
  orderId: string;
  keyId: string;
  amount: 19900;
  currency: 'INR';
  untilMs: number;
  seat: string;
  gate: Gate;
  name: string;
}

export interface OrderPendingDto {
  claimId: string;
  status: 'CREATING' | 'UNKNOWN';
  untilMs: number;
}

export interface VerifyResultDto {
  claimId: string;
  status: 'CONFIRMED' | 'CHECKING';
  ticketRef?: string;
}

export interface TicketDto {
  ref: string;
  seat: string;
  seatNumber: number;
  gate: Gate;
  issuedMs: number;
  qr: string | null;
  usedMs: number | null;
  revoked: boolean;
  review: boolean;
  orderStatus: string;
  amount: number;
  oidSuffix: string | null;
  pidSuffix: string | null;
}

export interface ScanResponseDto {
  eid: string;
  result: ScanResult;
  replay?: boolean;
  ref?: string;
  seat?: string;
  firstMs?: number;
  gate?: Gate;
  message?: string;
}

export interface LoanSummaryDto {
  id: string;
  gate: Gate;
  uid: string;
  startedMs: number;
  endMs: number;
  returnedMs: number | null;
  ack: number;
}

export interface AdminOverviewDto {
  offlineEnabled?: boolean;
  sales: SalesState;
  doors: boolean;
  domain: string | null;
  policyRev: number;
  free: number;
  held: number;
  checking: number;
  waiting: number;
  confirmed: number;
  blockedResale: number;
  admitted: number;
  reportedPassages?: number;
  gross: number;
  refunded: number;
  net: number;
  pendingRefunds: number;
  unallocatedCaptures: number;
  partialRefunds: number;
  openCases: number;
  loans: LoanSummaryDto[];
  lastSyncMs: number;
}

export interface ReviewOperationsDto {
  overview: AdminOverviewDto;
  bookings: Array<{
    seat: string;
    gate: Gate;
    mine: boolean;
    issued: number;
    amount: number;
    refunded: number;
    used: number | null;
  }>;
  scans: Array<{ seat: string | null; gate: Gate; result: ScanResult; time: number }>;
}

export interface AdminTxRow {
  claimId: string;
  ref: string | null;
  maskedEmail: string;
  seat: string | null;
  state: string;
  amount: number;
  oidSuffix: string | null;
  pidSuffix: string | null;
  refund: string | null;
  changedMs: number;
}

export interface AdminAttendeeRow {
  uid: string;
  ref: string | null;
  name: string;
  maskedEmail: string;
  role: StoredRole;
  staffGate: Gate | null;
  seat: string | null;
  gate: Gate | null;
  acceptedMs: number | null;
}

export interface AdminAuditRow {
  seq: number;
  atMs: number;
  actor: string;
  action: string;
  target: string;
  detail: string;
}

export interface AdminCaseRow {
  key: string;
  kind: string;
  target: string;
  openedMs: number;
  closedMs: number | null;
  note: string | null;
}

export interface AdminDetailTimelineItem {
  atMs: number;
  kind: string;
  summary: string;
}

export interface AdminDetailDto {
  id: string;
  email: string;
  timeline: AdminDetailTimelineItem[];
}

export interface AdminSearchResponse<
  T = AdminTxRow | AdminAttendeeRow | AdminAuditRow | AdminCaseRow,
> {
  rows: T[];
  next: string | null;
  detail?: AdminDetailDto;
}

export interface SettingsUpdateResponse {
  sales: SalesState;
  doors: boolean;
  domain: string | null;
  policyRev: number;
}

export type ServerPushEvent =
  | { type: 'snapshot'; rev: number; nowMs: number; data: AvailabilityDto }
  | { type: 'refreshMe'; rev: number; nowMs: number }
  | { type: 'authExpired'; nowMs: number };

export interface OfflineManifestItem {
  ticketId: string;
  seat: string;
  digest: string;
}

export interface OfflineManifestDto {
  loanId: string;
  gate: Gate;
  issuedMs: number;
  endMs: number;
  serverMs: number;
  items: OfflineManifestItem[];
}

export interface OfflineEventDto {
  eid: string;
  loanId: string;
  seq: number;
  ticketId: string | null;
  gate: Gate;
  decision: ScanResult;
  wallMs: number;
  offsetMs: number;
  uptimeMs: number;
  bootId: string;
}

export interface OfflineSyncResponseDto {
  ack: number;
  conflicts: number;
}

export interface LoanCreatedDto {
  loanId: string;
  gate: Gate;
  endMs: number;
  startedMs: number;
}
