import assert from "node:assert/strict";
import test from "node:test";
import { allocateLineCents, lineTotalCents, moneyFromCents, percentageOfCents } from "../src/utils/money.js";
import { moneyAmountSchema } from "../src/utils/moneyValidation.js";

test("money inputs reject excess precision instead of silently rounding", () => {
  for (const amount of [0, 1, 1.23, "1.230"]) assert.equal(moneyAmountSchema.validate(amount).error, undefined);
  for (const amount of [0.001, 1.005, "2.345", 1e-7]) {
    assert.match(moneyAmountSchema.validate(amount).error.message, /two decimal places/);
  }
});

test("invoice arithmetic rounds positive ties up and totals integer cents", () => {
  assert.equal(lineTotalCents(3, 0.335), 101n);
  assert.equal(lineTotalCents(1, 1.005), 101n);
  assert.equal(percentageOfCents(50n, 1), 1n);
  assert.equal(percentageOfCents(100000n, 0.125), 125n);
  assert.equal(moneyFromCents(3n * lineTotalCents(1, 0.10)), 0.30);
  assert.throws(() => moneyFromCents(9007199254740992n), { code: "MONEY_OUT_OF_RANGE" });
});

test("batch allocations exactly conserve gross, discount and net even on tiny lines", () => {
  const allocations = [{ quantity: 1 }, { quantity: 1 }, { quantity: 1 }];
  const amounts = allocateLineCents({ gross: 101n, discount: 5n, quantity: 3, allocations });
  assert.deepEqual(amounts, [{ gross: 34n, discount: 2n }, { gross: 33n, discount: 1n }, { gross: 34n, discount: 2n }]);
  for (let gross = 0n; gross < 40n; gross++) {
    for (let discount = 0n; discount <= gross; discount++) {
      const amounts = allocateLineCents({ gross, discount, quantity: 5,
        allocations: [{ quantity: 1 }, { quantity: 3 }, { quantity: 1 }] });
      assert.equal(amounts.reduce((sum, part) => sum + part.gross, 0n), gross);
      assert.equal(amounts.reduce((sum, part) => sum + part.discount, 0n), discount);
      assert.ok(amounts.every((part) => part.discount <= part.gross));
    }
  }
});
