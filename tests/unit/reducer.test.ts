import { describe, expect, it } from 'vitest';
import {
  claimReceipt,
  isMatchingProviderOrder,
  isValidPaymentForOrder,
  refundReceipt,
} from '../../worker/payments.ts';
import { verifyCheckoutSignature } from '../../worker/razorpay.ts';
import { signHmacHex } from '../local/gateway.ts';

describe('payment proof and receipt helpers', () => {
  it('builds bounded Razorpay receipts <= 40 chars', () => {
    const claimId = '123e4567-e89b-42d3-a456-426614174000';
    const r = claimReceipt(claimId);
    expect(r.length).toBeLessThanOrEqual(40);
    expect(r.startsWith('vv_')).toBe(true);
    expect(refundReceipt(claimId).startsWith('vr_')).toBe(true);
  });

  it('validates exact provider order and payment binding', () => {
    const receipt = 'vv_abc';
    expect(
      isMatchingProviderOrder(
        {
          id: 'order_1',
          amount: 19900,
          amount_paid: 0,
          amount_due: 19900,
          currency: 'INR',
          receipt,
          status: 'created',
          created_at: 1000,
          notes: { event: 'vivera-v1' },
        },
        receipt,
      ),
    ).toBe(true);

    expect(
      isMatchingProviderOrder(
        {
          id: 'order_1',
          amount: 19800,
          amount_paid: 0,
          amount_due: 19800,
          currency: 'INR',
          receipt,
          status: 'created',
          created_at: 1000,
          notes: { event: 'vivera-v1' },
        },
        receipt,
      ),
    ).toBe(false);

    expect(
      isValidPaymentForOrder(
        {
          id: 'pay_1',
          order_id: 'order_1',
          amount: 19900,
          currency: 'INR',
          status: 'captured',
          captured: true,
          amount_refunded: 0,
          refund_status: null,
          created_at: 1000,
        },
        'order_1',
      ).ok,
    ).toBe(true);

    expect(
      isValidPaymentForOrder(
        {
          id: 'pay_1',
          order_id: 'order_OTHER',
          amount: 19900,
          currency: 'INR',
          status: 'captured',
          captured: true,
          amount_refunded: 0,
          refund_status: null,
          created_at: 1000,
        },
        'order_1',
      ).ok,
    ).toBe(false);
  });

  it('verifies checkout HMAC signatures in constant-time via Web Crypto', async () => {
    const secret = 'test-secret-1234';
    const sig = await signHmacHex(secret, 'order_abc|pay_xyz');
    expect(await verifyCheckoutSignature(secret, 'order_abc', 'pay_xyz', sig)).toBe(true);
    expect(await verifyCheckoutSignature(secret, 'order_abc', 'pay_wrong', sig)).toBe(false);
    expect(await verifyCheckoutSignature(secret, 'order_abc', 'pay_xyz', 'not-hex')).toBe(false);
  });
});
