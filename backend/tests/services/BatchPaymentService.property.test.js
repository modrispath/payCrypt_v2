import { jest } from "@jest/globals";
import * as fc from "fast-check";

/**
 * Property-based tests for fee and batch-payment arithmetic (issue #1091).
 *
 * Covers:
 *  - FeeService.calculateFeeBreakdown (network/platform fee split)
 *  - PaymentService.calculateFee / parseAmountToStroops / formatStroops
 *    (the stroop arithmetic BatchPaymentService is built on)
 *  - BatchPaymentService.createBatchPayment total_amount aggregation
 *    (exercised through the >20-payment queue path, which records the
 *    batch total without processing payments inline)
 *
 * Infrastructure dependencies are mocked; the arithmetic under test is
 * the real service code. This file's name matches the existing
 * `services/BatchPaymentService` pattern in the backend `npm test`
 * script, so it runs in CI on every PR without a script change.
 */

jest.unstable_mockModule("../../config/redis.js", () => ({
  default: null,
  publish: jest.fn(),
}));

jest.unstable_mockModule("../../utils/logger.js", () => ({
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

jest.unstable_mockModule("../../config/database.js", () => ({
  default: {
    transaction: jest.fn(),
    fn: { now: jest.fn(() => new Date().toISOString()) },
  },
}));

jest.unstable_mockModule("../../models/BatchPayment.js", () => ({
  default: {
    create: jest.fn(),
    findById: jest.fn(),
    update: jest.fn(),
    getDetailedByIdForUser: jest.fn(),
  },
}));

jest.unstable_mockModule("../../models/Token.js", () => ({
  default: { findBySymbol: jest.fn() },
}));

jest.unstable_mockModule("../../models/Transaction.js", () => ({
  default: { findById: jest.fn(), update: jest.fn(), create: jest.fn() },
}));

jest.unstable_mockModule("../../models/User.js", () => ({
  default: { findById: jest.fn() },
}));

jest.unstable_mockModule("../../models/AuditLog.js", () => ({
  default: { create: jest.fn() },
}));

jest.unstable_mockModule("../../queues/batchPaymentQueue.js", () => ({
  default: { add: jest.fn() },
}));

jest.unstable_mockModule("../../services/KeyVaultService.js", () => ({
  default: { withUserSecrets: jest.fn() },
}));

jest.unstable_mockModule("../../services/TagService.js", () => ({
  default: { resolveTag: jest.fn() },
}));

jest.unstable_mockModule("../../services/NotificationService.js", () => ({
  default: { notify: jest.fn() },
}));

jest.unstable_mockModule("../../services/SocketService.js", () => ({
  default: { emit: jest.fn() },
}));

jest.unstable_mockModule("../../utils/merkle.js", () => ({
  buildMerkleTree: jest.fn(),
  getProof: jest.fn(),
  verifyLeaf: jest.fn(),
}));

jest.unstable_mockModule("@stellar/stellar-sdk", () => ({
  Horizon: { Server: class { loadAccount() { return Promise.resolve({ balances: [] }); } } },
  TransactionBuilder: class {},
  Networks: { PUBLIC: "Public Global Stellar Network ; September 2015" },
  Operation: {},
  Asset: class {},
  Keypair: {},
  Memo: {},
  Transaction: class {},
}));

const { default: FeeService } = await import("../../services/FeeService.js");
const { default: PaymentService } = await import("../../services/PaymentService.js");
const { default: BatchPaymentService } = await import("../../services/BatchPaymentService.js");
const { default: BatchPayment } = await import("../../models/BatchPayment.js");
const { default: batchPaymentQueue } = await import("../../queues/batchPaymentQueue.js");

const STROOPS_PER_XLM = 10000000n;

/** Amounts as stroop integers, including the zero edge. */
const stroopAmount = fc.oneof(
  fc.constant(0n),
  fc.bigInt({ min: 0n, max: 1000000n * STROOPS_PER_XLM }),
);

/** Fee rates in the range FeeService actually configures (0%..2.5%). */
const feeRate = fc.double({ min: 0, max: 0.025, noNaN: true });

const cents = (value) => Math.round(Number(value) * 100);

describe("FeeService.calculateFeeBreakdown (property-based)", () => {
  it("splits total fee into network + platform and conserves the amount", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1000000, noNaN: true }),
        feeRate,
        feeRate,
        (amount, networkFee, platformFee) => {
          const breakdown = FeeService.calculateFeeBreakdown(
            { networkFee, platformFee },
            amount,
          );
          // Each component is rounded to cents independently, so the
          // split can differ from the total by at most one cent.
          const splitCents =
            cents(breakdown.networkFee.amount) + cents(breakdown.platformFee.amount);
          expect(Math.abs(splitCents - cents(breakdown.totalFee.amount))).toBeLessThanOrEqual(1);
          // amountAfterFees + totalFee reconstructs the amount (to cents).
          const reconstructed =
            cents(breakdown.amountAfterFees) + cents(breakdown.totalFee.amount);
          expect(Math.abs(reconstructed - cents(amount))).toBeLessThanOrEqual(1);
          expect(Number(breakdown.amountAfterFees)).toBeLessThanOrEqual(amount + 0.01);
        },
      ),
      { numRuns: 500 },
    );
  });

  it("fee split commutes: swapping rates swaps components, total unchanged", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1000000, noNaN: true }),
        feeRate,
        feeRate,
        (amount, a, b) => {
          const ab = FeeService.calculateFeeBreakdown({ networkFee: a, platformFee: b }, amount);
          const ba = FeeService.calculateFeeBreakdown({ networkFee: b, platformFee: a }, amount);
          expect(ab.networkFee.amount).toBe(ba.platformFee.amount);
          expect(ab.platformFee.amount).toBe(ba.networkFee.amount);
          expect(ab.totalFee.amount).toBe(ba.totalFee.amount);
          expect(ab.amountAfterFees).toBe(ba.amountAfterFees);
        },
      ),
      { numRuns: 500 },
    );
  });

  it("total fee is monotonic in amount", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1000000, noNaN: true }),
        fc.double({ min: 0, max: 1000000, noNaN: true }),
        feeRate,
        feeRate,
        (x, y, networkFee, platformFee) => {
          const [lo, hi] = x <= y ? [x, y] : [y, x];
          const loFee = FeeService.calculateFeeBreakdown({ networkFee, platformFee }, lo);
          const hiFee = FeeService.calculateFeeBreakdown({ networkFee, platformFee }, hi);
          expect(cents(loFee.totalFee.amount)).toBeLessThanOrEqual(
            cents(hiFee.totalFee.amount),
          );
        },
      ),
      { numRuns: 500 },
    );
  });

  it("zero amount yields zero fees; getFeesAsync rejects zero", async () => {
    const breakdown = FeeService.calculateFeeBreakdown(
      { networkFee: 0.015, platformFee: 0.01 },
      0,
    );
    expect(breakdown.totalFee.amount).toBe("0.00");
    expect(breakdown.amountAfterFees).toBe("0.00");
    await expect(FeeService.getFeesAsync("bank", "xlm", "USDC", 0)).rejects.toThrow();
  });
});

describe("PaymentService stroop arithmetic (property-based)", () => {
  it("parseAmountToStroops and formatStroops round-trip exactly", () => {
    fc.assert(
      fc.property(stroopAmount, (stroops) => {
        const formatted = PaymentService.formatStroops(stroops);
        expect(PaymentService.parseAmountToStroops(formatted)).toBe(stroops);
      }),
      { numRuns: 1000 },
    );
  });

  it("calculateFee is exact: ceil(amount/1000) base (min 1) + 100 network stroops", () => {
    fc.assert(
      fc.property(stroopAmount, (stroops) => {
        const amount = PaymentService.formatStroops(stroops);
        const fee = PaymentService.calculateFee(amount, "XLM");
        const expectedBase = stroops / 1000n + (stroops % 1000n === 0n ? 0n : 1n);
        const effectiveBase = expectedBase < 1n ? 1n : expectedBase;
        expect(BigInt(fee.baseFeeStroops)).toBe(effectiveBase);
        expect(BigInt(fee.networkFeeStroops)).toBe(100n);
        expect(BigInt(fee.feeStroops)).toBe(effectiveBase + 100n);
        // Total cost (amount + fee) is exact in stroops: no float drift
        // however large the amount, up to the 1,000,000 XLM cap.
        expect(stroops + BigInt(fee.feeStroops)).toBe(stroops + effectiveBase + 100n);
      }),
      { numRuns: 1000 },
    );
  });

  it("calculateFee is monotonic in amount and zero amount pays only the minimum", () => {
    fc.assert(
      fc.property(stroopAmount, stroopAmount, (x, y) => {
        const [lo, hi] = x <= y ? [x, y] : [y, x];
        const loFee = PaymentService.calculateFee(PaymentService.formatStroops(lo), "XLM");
        const hiFee = PaymentService.calculateFee(PaymentService.formatStroops(hi), "XLM");
        expect(BigInt(loFee.feeStroops)).toBeLessThanOrEqual(BigInt(hiFee.feeStroops));
      }),
      { numRuns: 500 },
    );
    const zeroFee = PaymentService.calculateFee("0", "XLM");
    expect(BigInt(zeroFee.feeStroops)).toBe(101n);
  });

  it("rejects amounts that are not exact 7-decimal values", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1000000 }),
        fc.integer({ min: 10000000, max: 99999999 }),
        (whole, fraction8) => {
          // Eight fractional digits cannot be represented in stroops.
          expect(() =>
            PaymentService.parseAmountToStroops(`${whole}.${fraction8}`),
          ).toThrow();
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("BatchPaymentService batch totals (property-based)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    BatchPayment.create.mockImplementation((data) =>
      Promise.resolve({ id: 1, reference: data.reference, status: "pending", ...data }),
    );
    batchPaymentQueue.add.mockResolvedValue(undefined);
  });

  it("total_amount is the exact stroop sum, independent of payment order", async () => {
    await fc.assert(
      fc.asyncProperty(
        // >20 payments takes the queue path, which records total_amount
        // on the batch row without processing payments inline.
        fc.array(stroopAmount, { minLength: 21, maxLength: 40 }),
        async (amounts) => {
          const toPayments = (list) =>
            list.map((stroops, i) => ({
              recipientTag: `user${i}`,
              amount: PaymentService.formatStroops(stroops),
            }));
          const expectedTotal = PaymentService.formatStroops(
            amounts.reduce((sum, stroops) => sum + stroops, 0n),
          );

          jest.clearAllMocks();
          BatchPayment.create.mockImplementation((data) =>
            Promise.resolve({ id: 1, reference: data.reference, status: "pending", ...data }),
          );
          batchPaymentQueue.add.mockResolvedValue(undefined);

          const forward = await BatchPaymentService.createBatchPayment({
            userId: 1,
            senderTag: "sender",
            payments: toPayments(amounts),
            atomic: true,
            asset: "XLM",
          });
          expect(forward.success).toBe(true);
          expect(BatchPayment.create).toHaveBeenCalledTimes(1);
          expect(BatchPayment.create.mock.calls[0][0].total_amount).toBe(expectedTotal);
          expect(BatchPayment.create.mock.calls[0][0].total_items).toBe(amounts.length);

          // Commutativity: reversed order, same total.
          jest.clearAllMocks();
          BatchPayment.create.mockImplementation((data) =>
            Promise.resolve({ id: 2, reference: data.reference, status: "pending", ...data }),
          );
          batchPaymentQueue.add.mockResolvedValue(undefined);

          const reversed = await BatchPaymentService.createBatchPayment({
            userId: 1,
            senderTag: "sender",
            payments: toPayments([...amounts].reverse()),
            atomic: true,
            asset: "XLM",
          });
          expect(reversed.success).toBe(true);
          expect(BatchPayment.create.mock.calls[0][0].total_amount).toBe(expectedTotal);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("an all-zero batch totals zero", async () => {
    const payments = Array.from({ length: 21 }, (_, i) => ({
      recipientTag: `user${i}`,
      amount: "0",
    }));
    const result = await BatchPaymentService.createBatchPayment({
      userId: 1,
      senderTag: "sender",
      payments,
      atomic: true,
      asset: "XLM",
    });
    expect(result.success).toBe(true);
    expect(BatchPayment.create.mock.calls[0][0].total_amount).toBe("0");
  });
});
