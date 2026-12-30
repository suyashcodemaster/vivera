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
    const script = document.createElement('script');
    const timeout = window.setTimeout(failed, 12_000);
    function failed() {
      window.clearTimeout(timeout);
      script.remove();
      scriptLoadPromise = null;
      reject(new Error('RAZORPAY_SCRIPT_FAILED'));
    }
    script.src = CHECKOUT_SCRIPT_SRC;
    script.async = true;
    script.onload = () => {
      window.clearTimeout(timeout);
      if (window.Razorpay) resolve();
      else failed();
    };
    script.onerror = failed;
    document.head.appendChild(script);
  });
  return scriptLoadPromise;
}

// Separate BroadcastChannel instances in the same document also hear each
// other. Identify the document so the checkout never warns about itself.
let documentId: string | undefined;

function broadcastCheckoutState(open: boolean, claimId: string): void {
  try {
    const bc = new BroadcastChannel('vivera-checkout');
    documentId ??= crypto.randomUUID();
    bc.postMessage({ type: open ? 'open' : 'close', claimId, atMs: Date.now(), documentId });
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
      if (documentId && documentId === ev.data?.documentId) return;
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
  const started = performance.now();
  await loadRazorpayScript();
  if (checkoutOpen) return false;
  if (!window.Razorpay) {
    throw new Error('RAZORPAY_UNAVAILABLE');
  }
  const timeoutSec = Math.floor((remainingMs - (performance.now() - started)) / 1000);
  if (timeoutSec < 1) {
    callbacks.onDismiss();
    return false;
  }

  checkoutOpen = true;
  broadcastCheckoutState(true, order.claimId);

  let settled = false;
  function release() {
    if (settled) return false;
    settled = true;
    checkoutOpen = false;
    window.removeEventListener('pagehide', release);
    broadcastCheckoutState(false, order.claimId);
    return true;
  }
  window.addEventListener('pagehide', release);
  try {
    const instance = new window.Razorpay({
      key: order.keyId,
      order_id: order.orderId,
      amount: order.amount,
      currency: order.currency,
      name: 'Vivera',
      description: `Seat ${order.seat} · Gate ${order.gate} (Test Mode)`,
      timeout: timeoutSec,
      retry: { enabled: false },
      theme: { color: '#1D31A4' },
      modal: {
        backdropclose: false,
        escape: true,
        ondismiss: () => {
          if (release()) callbacks.onDismiss();
        },
      },
      handler: (resp) => {
        if (release()) callbacks.onSuccess(resp);
      },
    });

    instance.on('payment.failed', () => {
      if (release()) callbacks.onPaymentFailed();
    });

    instance.open();
    return true;
  } catch (error) {
    release();
    throw error;
  }
}
