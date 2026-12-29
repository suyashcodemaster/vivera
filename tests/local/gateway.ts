import type {
  PaymentGatewayAdapter,
  ProviderOrder,
  ProviderPayment,
  ProviderRefund,
} from '../../worker/db.ts';
import { RazorpayHttpError } from '../../worker/razorpay.ts';

export class LocalPaymentGateway implements PaymentGatewayAdapter {
  orders = new Map<string, ProviderOrder>();
  ordersByReceipt = new Map<string, string[]>();
  payments = new Map<string, ProviderPayment>();
  refunds = new Map<string, ProviderRefund[]>();
  refundByIdem = new Map<string, ProviderRefund>();
  seq = 1;

  failNextCreateOrder: 'none' | 'timeout-after-create' | '500' | '429' = 'none';
  failNextRefund: 'none' | 'timeout-after-create' | '409' = 'none';
  failFetchPayments = false;
  nowFn: () => number = () => Date.now();

  reset(): void {
    this.orders.clear();
    this.ordersByReceipt.clear();
    this.payments.clear();
    this.refunds.clear();
    this.refundByIdem.clear();
    this.seq = 1;
    this.failNextCreateOrder = 'none';
    this.failNextRefund = 'none';
    this.failFetchPayments = false;
  }

  private nextId(prefix: string): string {
    return `${prefix}_loc${String(this.seq++).padStart(6, '0')}`;
  }

  async createOrder(params: {
    amount: 19900;
    currency: 'INR';
    receipt: string;
    eventSlug: string;
  }): Promise<ProviderOrder> {
    if (this.failNextCreateOrder === '500') {
      this.failNextCreateOrder = 'none';
      throw new RazorpayHttpError(500, 'Simulated gateway 500', true);
    }
    if (this.failNextCreateOrder === '429') {
      this.failNextCreateOrder = 'none';
      throw new RazorpayHttpError(429, 'Simulated gateway 429', false);
    }
    const order: ProviderOrder = {
      id: this.nextId('order'),
      amount: params.amount,
      amount_paid: 0,
      amount_due: params.amount,
      currency: params.currency,
      receipt: params.receipt,
      status: 'created',
      created_at: Math.floor(this.nowFn() / 1000),
      notes: { event: params.eventSlug },
    };
    this.orders.set(order.id, order);
    const list = this.ordersByReceipt.get(params.receipt) ?? [];
    list.push(order.id);
    this.ordersByReceipt.set(params.receipt, list);

    if (this.failNextCreateOrder === 'timeout-after-create') {
      this.failNextCreateOrder = 'none';
      throw new RazorpayHttpError(0, 'Simulated timeout after order created', true);
    }
    return { ...order };
  }

  async fetchOrdersByReceipt(receipt: string): Promise<ProviderOrder[]> {
    const ids = this.ordersByReceipt.get(receipt) ?? [];
    return ids.map((id) => ({ ...this.orders.get(id)! })).filter(Boolean);
  }

  async fetchOrder(orderId: string): Promise<ProviderOrder> {
    if (this.failFetchPayments) throw new RazorpayHttpError(503, 'Simulated outage', true);
    const o = this.orders.get(orderId);
    if (!o) throw new RazorpayHttpError(404, 'Order not found', false);
    return { ...o };
  }

  async fetchOrderPayments(orderId: string): Promise<ProviderPayment[]> {
    if (this.failFetchPayments) throw new RazorpayHttpError(503, 'Simulated outage', true);
    const list: ProviderPayment[] = [];
    for (const p of this.payments.values()) {
      if (p.order_id === orderId) list.push({ ...p });
    }
    return list;
  }

  async fetchPayment(paymentId: string): Promise<ProviderPayment> {
    if (this.failFetchPayments) throw new RazorpayHttpError(503, 'Simulated outage', true);
    const p = this.payments.get(paymentId);
    if (!p) throw new RazorpayHttpError(404, 'Payment not found', false);
    return { ...p };
  }

  async createRefund(params: {
    paymentId: string;
    amount: number;
    receipt: string;
    idempotencyKey: string;
  }): Promise<ProviderRefund> {
    const existing = this.refundByIdem.get(params.idempotencyKey);
    if (existing) return { ...existing };

    const pay = this.payments.get(params.paymentId);
    if (!pay) throw new RazorpayHttpError(404, 'Payment not found', false);

    if (this.failNextRefund === '409') {
      this.failNextRefund = 'none';
      throw new RazorpayHttpError(409, 'Simulated refund conflict', true);
    }

    const ref: ProviderRefund = {
      id: this.nextId('rfnd'),
      payment_id: params.paymentId,
      amount: params.amount,
      currency: 'INR',
      receipt: params.receipt,
      status: 'processed',
      created_at: Math.floor(this.nowFn() / 1000),
    };
    this.refundByIdem.set(params.idempotencyKey, ref);
    const list = this.refunds.get(params.paymentId) ?? [];
    list.push(ref);
    this.refunds.set(params.paymentId, list);
    pay.amount_refunded += params.amount;
    if (pay.amount_refunded >= pay.amount) {
      pay.status = 'refunded';
      pay.refund_status = 'full';
    } else {
      pay.refund_status = 'partial';
    }

    if (this.failNextRefund === 'timeout-after-create') {
      this.failNextRefund = 'none';
      throw new RazorpayHttpError(0, 'Simulated timeout after refund created', true);
    }
    return { ...ref };
  }

  async fetchPaymentRefunds(paymentId: string): Promise<ProviderRefund[]> {
    return (this.refunds.get(paymentId) ?? []).map((r) => ({ ...r }));
  }

  // Test helpers to simulate provider events
  recordPayment(params: {
    orderId: string;
    status: 'created' | 'authorized' | 'captured' | 'failed';
    amount?: number;
    currency?: string;
    paymentId?: string;
  }): ProviderPayment {
    const order = this.orders.get(params.orderId);
    if (!order) throw new Error(`Unknown local order: ${params.orderId}`);
    const pid = params.paymentId ?? this.nextId('pay');
    const amount = params.amount ?? order.amount;
    const pay: ProviderPayment = {
      id: pid,
      order_id: params.orderId,
      amount,
      currency: params.currency ?? order.currency,
      status: params.status,
      captured: params.status === 'captured',
      amount_refunded: 0,
      refund_status: null,
      created_at: Math.floor(this.nowFn() / 1000),
    };
    this.payments.set(pid, pay);
    if (params.status === 'captured' && amount === order.amount && pay.currency === 'INR') {
      order.amount_paid = order.amount;
      order.amount_due = 0;
      order.status = 'paid';
    }
    return { ...pay };
  }
}

export async function signHmacHex(secret: string, message: string | Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret) as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const data = typeof message === 'string' ? new TextEncoder().encode(message) : message;
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, data as BufferSource));
  return Array.from(sig)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
