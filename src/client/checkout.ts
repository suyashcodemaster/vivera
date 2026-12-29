import type { OrderDto } from '../shared/contract.ts';

declare global {
  interface Window {
    Razorpay?: new (options: RazorpayCheckoutOptions) => RazorpayInstance;
  }
}

interface RazorpayCheckoutOptions {
  key: string;
  order_id: string;
  amount: number;
  currency: string;
  name: string;
  description: string;
  timeout?: number;
  retry?: { enabled: boolean };
  theme?: { color: string };
  modal?: {
    ondismiss?: () => void;
    escape?: boolean;
    backdropclose?: boolean;
  };
  handler: (response: {
    razorpay_order_id: string;
    razorpay_payment_id: string;
    razorpay_signature: string;
  }) => void;
}

interface RazorpayInstance {
  open(): void;
  on(event: string, handler: (res: unknown) => void): void;
}

const CHECKOUT_SCRIPT_SRC = 'https://checkout.razorpay.com/v1/checkout.js';
let scriptLoadPromise: Promise<void> | null = null;
let checkoutOpen = false;

export function loadRazorpayScript(): Promise<void> {
  if (typeof window === 'undefined') return Promise.reject(new Error('NO_WINDOW'));
  if (window.Razorpay) return Promise.resolve();
  if (scriptLoadPromise) return scriptLoadPromise;
  scriptLoadPromise = new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${CHECKOUT_SCRIPT_SRC}"]`,
    );
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('RAZORPAY_SCRIPT_FAILED')), {
        once: true,
      });
      return;
    }
    const script = document.createElement('script');
    script.src = CHECKOUT_SCRIPT_SRC;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      scriptLoadPromise = null;
      reject(new Error('RAZORPAY_SCRIPT_FAILED'));
    };
    document.head.appendChild(script);
  });
  return scriptLoadPromise;
}

export function broadcastCheckoutState(open: boolean, claimId: string): void {
  try {
    const bc = new BroadcastChannel('vivera-checkout');
    bc.postMessage({ type: open ? 'open' : 'close', claimId, atMs: Date.now() });
    bc.close();
  } catch {
    // Ignore
  }
}

export function subscribeCheckoutState(
  onMessage: (state: { open: boolean; claimId: string }) => void,
): () => void {
  try {
    const bc = new BroadcastChannel('vivera-checkout');
    bc.onmessage = (ev) => {
      if (ev.data?.claimId && (ev.data.type === 'open' || ev.data.type === 'close')) {
        onMessage({ open: ev.data.type === 'open', claimId: String(ev.data.claimId) });
      }
    };
    return () => bc.close();
  } catch {
    return () => {};
  }
}

export async function openRazorpayCheckout(
  order: OrderDto,
  remainingMs: number,
  callbacks: {
    onSuccess: (payload: {
      razorpay_order_id: string;
      razorpay_payment_id: string;
      razorpay_signature: string;
    }) => void;
    onDismiss: () => void;
    onPaymentFailed: () => void;
  },
): Promise<boolean> {
  if (checkoutOpen) return false;
  await loadRazorpayScript();
  if (!window.Razorpay) {
    throw new Error('RAZORPAY_UNAVAILABLE');
  }
  const timeoutSec = Math.floor(remainingMs / 1000);
  if (timeoutSec < 1) {
    callbacks.onDismiss();
    return false;
  }

  checkoutOpen = true;
  broadcastCheckoutState(true, order.claimId);

  const instance = new window.Razorpay({
    key: order.keyId,
    order_id: order.orderId,
    amount: order.amount,
    currency: order.currency,
    name: 'Vivera',
    description: `Seat ${order.seat} · Gate ${order.gate} (Test Mode)`,
    timeout: timeoutSec,
    retry: { enabled: false },
    theme: { color: '#111412' },
    modal: {
      backdropclose: false,
      escape: true,
      ondismiss: () => {
        checkoutOpen = false;
        broadcastCheckoutState(false, order.claimId);
        callbacks.onDismiss();
      },
    },
    handler: (resp) => {
      checkoutOpen = false;
      broadcastCheckoutState(false, order.claimId);
      callbacks.onSuccess(resp);
    },
  });

  instance.on('payment.failed', () => {
    checkoutOpen = false;
    broadcastCheckoutState(false, order.claimId);
    callbacks.onPaymentFailed();
  });

  instance.open();
  return true;
}

export function resetCheckoutOpenGuard(): void {
  checkoutOpen = false;
}
