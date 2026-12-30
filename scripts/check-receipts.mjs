// Owner-side, GET-only cross-check of isolated Test Mode orders.
// Never emit full IDs, payer details, signatures, pass references or keys.
import fs from 'node:fs';
import { RazorpayGateway } from '../worker/razorpay.ts';
import { isMatchingProviderOrder, claimReceipt } from '../worker/payments.ts';
import { UUID_V4_RE } from '../src/shared/validation.ts';

const read = (file) => JSON.parse(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'));
function check(condition, message) {
  if (!condition) throw new Error(message);
}
async function verify() {
  const { RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET } = read('.secrets.local.json');
  const gateway = new RazorpayGateway(RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET);
  const records = read('.secrets.rehearsal.json');
  check(
    Array.isArray(records) && records.length > 0 && records.length <= 10,
    'Expected one to ten rehearsal receipts',
  );
  const seen = new Set();
  for (const { seat, orderId, claimId } of records) {
    check(
      typeof seat === 'string' &&
        /^[A-J](0[1-9]|10)$/.test(seat) &&
        typeof orderId === 'string' &&
        /^order_[a-zA-Z0-9]{7,}$/.test(orderId) &&
        typeof claimId === 'string' &&
        UUID_V4_RE.test(claimId) &&
        !seen.has(orderId),
      'Invalid or repeated rehearsal record',
    );
    seen.add(orderId);
    const order = await gateway.fetchOrder(orderId);
    check(
      order.id === orderId &&
        isMatchingProviderOrder(order, claimReceipt(claimId)) &&
        order.status === 'paid' &&
        order.amount_paid === 19900,
      'Order, event, amount or receipt mismatch',
    );
    const payments = await gateway.fetchOrderPayments(orderId);
    const captured = payments.filter((p) => p.captured);
    check(
      payments.every((p) => p.order_id === orderId && p.amount === 19900 && p.currency === 'INR') &&
        captured.length === 1 &&
        payments.length === order.attempts,
      'Unexpected payment attempts',
    );
    const payment = captured[0];
    check(/^pay_[a-zA-Z0-9]{7,}$/.test(payment.id), 'Invalid payment identifier');
    const refunds = await gateway.fetchPaymentRefunds(payment.id);
    const sum = refunds.reduce((total, r) => total + r.amount, 0);
    check(
      refunds.every(
        (r) => r.payment_id === payment.id && r.status === 'processed' && r.currency === 'INR',
      ) &&
        sum === payment.amount_refunded &&
        sum <= payment.amount,
      'Refunds pending or inconsistent',
    );
    console.log(
      `${seat} · order …${orderId.slice(-6)} · payment …${payment.id.slice(-6)} · ${payments.filter((p) => p.status === 'failed').length} failed · 1 capture ₹199 · ${refunds.length} refunds ₹${sum / 100} · receipt matched`,
    );
  }
}
verify().catch((error) => {
  console.error(
    error.code === 'ENOENT'
      ? 'Owner check requires ignored .secrets.local.json and .secrets.rehearsal.json.'
      : error.name === 'RazorpayHttpError'
        ? 'Provider lookup failed. Check Test Mode access and retry.'
        : error.name === 'SyntaxError'
          ? 'Invalid local receipt configuration.'
          : error.message,
  );
  process.exitCode = 1;
});
