import { HEX_64_RE } from '../src/shared/validation.ts';
import type {
  PaymentGatewayAdapter,
  ProviderOrder,
  ProviderPayment,
  ProviderRefund,
} from './db.ts';
import { hexToBytes } from './limits.ts';

const RAZORPAY_API_BASE = 'https://api.razorpay.com/v1';

export class RazorpayHttpError extends Error {
  readonly status: number;
  readonly ambiguous: boolean;

  constructor(status: number, message: string, ambiguous: boolean) {
    super(message);
    this.name = 'RazorpayHttpError';
    this.status = status;
    this.ambiguous = ambiguous;
  }
}

export function assertTestModeKey(
  keyId: string | undefined,
  keySecret: string | undefined,
): {
  keyId: string;
  keySecret: string;
} {
  if (!keyId || !keySecret) {
    throw new Error('RAZORPAY_NOT_CONFIGURED');
  }
  if (!keyId.startsWith('rzp_test_')) {
    throw new Error('RAZORPAY_LIVE_KEY_REFUSED');
  }
  return { keyId, keySecret };
}

export async function verifyHmacSha256Hex(
  secret: string,
  payload: string | Uint8Array,
  signatureHex: string,
): Promise<boolean> {
  if (!secret || !HEX_64_RE.test(signatureHex)) return false;
  const sigBytes = hexToBytes(signatureHex);
  if (!sigBytes || sigBytes.byteLength !== 32) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret) as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const data = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
  return crypto.subtle.verify('HMAC', key, sigBytes as BufferSource, data as BufferSource);
}

export async function verifyCheckoutSignature(
  apiSecret: string,
  storedOrderId: string,
  paymentId: string,
  signatureHex: string,
): Promise<boolean> {
  return verifyHmacSha256Hex(apiSecret, `${storedOrderId}|${paymentId}`, signatureHex);
}

export async function verifyWebhookSignature(
  webhookSecret: string,
  rawBody: Uint8Array,
  signatureHex: string,
): Promise<boolean> {
  return verifyHmacSha256Hex(webhookSecret, rawBody, signatureHex);
}

export class RazorpayGateway implements PaymentGatewayAdapter {
  private readonly keyId: string;
  private readonly authHeader: string;

  constructor(keyId: string, keySecret: string) {
    assertTestModeKey(keyId, keySecret);
    this.keyId = keyId;
    this.authHeader = `Basic ${btoa(`${keyId}:${keySecret}`)}`;
  }

  getKeyId(): string {
    return this.keyId;
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    options?: { body?: unknown; headers?: Record<string, string> },
  ): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${RAZORPAY_API_BASE}${path}`, {
        method,
        headers: {
          Authorization: this.authHeader,
          ...(options?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...options?.headers,
        },
        body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw new RazorpayHttpError(0, 'Razorpay network timeout or abort', true);
    }

    if (!res.ok) {
      const ambiguous = res.status >= 500 || res.status === 408 || res.status === 409;
      let errText = `HTTP ${res.status}`;
      try {
        const j = (await res.json()) as { error?: { code?: string; description?: string } };
        if (j?.error?.description) errText = j.error.description.slice(0, 120);
      } catch {
        // Ignore parse failure
      }
      throw new RazorpayHttpError(res.status, errText, ambiguous);
    }

    return (await res.json()) as T;
  }

  async createOrder(params: {
    amount: 19900;
    currency: 'INR';
    receipt: string;
    eventSlug: string;
  }): Promise<ProviderOrder> {
    return this.request<ProviderOrder>('POST', '/orders', {
      body: {
        amount: params.amount,
        currency: params.currency,
        receipt: params.receipt,
        partial_payment: false,
        notes: { event: params.eventSlug },
      },
    });
  }

  async fetchOrdersByReceipt(receipt: string): Promise<ProviderOrder[]> {
    const res = await this.request<{ items?: ProviderOrder[] }>(
      'GET',
      `/orders?receipt=${encodeURIComponent(receipt)}&count=10`,
    );
    return Array.isArray(res.items) ? res.items : [];
  }

  async fetchOrder(orderId: string): Promise<ProviderOrder> {
    return this.request<ProviderOrder>('GET', `/orders/${encodeURIComponent(orderId)}`);
  }

  async fetchOrderPayments(orderId: string): Promise<ProviderPayment[]> {
    const res = await this.request<{ items?: ProviderPayment[] }>(
      'GET',
      `/orders/${encodeURIComponent(orderId)}/payments`,
    );
    return Array.isArray(res.items) ? res.items : [];
  }

  async fetchPayment(paymentId: string): Promise<ProviderPayment> {
    return this.request<ProviderPayment>('GET', `/payments/${encodeURIComponent(paymentId)}`);
  }

  async createRefund(params: {
    paymentId: string;
    amount: number;
    receipt: string;
    idempotencyKey: string;
  }): Promise<ProviderRefund> {
    return this.request<ProviderRefund>(
      'POST',
      `/payments/${encodeURIComponent(params.paymentId)}/refund`,
      {
        headers: {
          'X-Refund-Idempotency': params.idempotencyKey,
        },
        body: {
          amount: params.amount,
          speed: 'normal',
          receipt: params.receipt,
        },
      },
    );
  }

  async fetchPaymentRefunds(paymentId: string): Promise<ProviderRefund[]> {
    const res = await this.request<{ items?: ProviderRefund[] }>(
      'GET',
      `/payments/${encodeURIComponent(paymentId)}/refunds`,
    );
    return Array.isArray(res.items) ? res.items : [];
  }
}
