import { expect, it, vi } from 'vitest';
import { openRazorpayCheckout, subscribeCheckoutState } from '../../src/client/checkout.ts';

it('only warns other checkout documents about an open Razorpay window', async () => {
  const received = vi.fn();
  const subscriber = subscribeCheckoutState(received);
  const remote = new BroadcastChannel('vivera-checkout');
  const remoteEvents: string[] = [];
  remote.onmessage = ({ data }) => remoteEvents.push(data.type);
  let dismiss: () => void = () => {};
  class Checkout {
    constructor(options: { modal: { ondismiss: () => void } }) {
      dismiss = options.modal.ondismiss;
    }
    open() {}
    on() {}
  }
  vi.stubGlobal('window', {
    Razorpay: Checkout,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  try {
    const order = {
      claimId: 'test',
      orderId: 'order_example',
      keyId: 'rzp_test_example',
      amount: 19900,
      currency: 'INR',
      seat: 'F04',
      gate: 2,
      name: 'Example',
      untilMs: Date.now() + 60000,
    } as const;
    const callbacks = { onSuccess: vi.fn(), onDismiss: vi.fn(), onPaymentFailed: vi.fn() };
    expect(await openRazorpayCheckout(order, 60000, callbacks)).toBe(true);
    expect(await openRazorpayCheckout(order, 60000, callbacks)).toBe(false);
    await vi.waitFor(() => expect(remoteEvents).toEqual(['open']));
    dismiss();
    await vi.waitFor(() => expect(remoteEvents).toEqual(['open', 'close']));
    remote.postMessage({ type: 'open', claimId: 'test', documentId: 'another-document' });
    await vi.waitFor(() => expect(received).toHaveBeenCalledWith({ open: true, claimId: 'test' }));
    expect(received).toHaveBeenCalledTimes(1);
    expect(callbacks.onDismiss).toHaveBeenCalledTimes(1);
  } finally {
    dismiss();
    subscriber();
    remote.close();
    vi.unstubAllGlobals();
  }
});
