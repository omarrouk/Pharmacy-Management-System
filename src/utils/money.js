import { AppError } from "./appError.js";

const decimalParts = (value) => {
  const [mantissa, exponent = "0"] = String(value).toLowerCase().split("e");
  const [whole, decimals = ""] = mantissa.split(".");
  const scale = decimals.length - Number(exponent);
  const coefficient = BigInt(`${whole}${decimals}`);
  return scale < 0
    ? [coefficient * 10n ** BigInt(-scale), 1n]
    : [coefficient, 10n ** BigInt(scale)];
};

const roundedRatio = (numerator, denominator) =>
  (numerator * 2n + denominator) / (denominator * 2n);

export const lineTotalCents = (quantity, unitPrice) => {
  const [value, scale] = decimalParts(unitPrice);
  return roundedRatio(BigInt(quantity) * value * 100n, scale);
};

export const moneyFromCents = (cents) => {
  if (cents <= BigInt(Number.MAX_SAFE_INTEGER)) {
    const amount = Number(cents) / 100;
    if (lineTotalCents(1, amount) === cents) return amount;
  }
  throw new AppError("Amount is outside the supported two-decimal range.", 400, "MONEY_OUT_OF_RANGE");
};

export const isExactCentAmount = (value) => {
  const [coefficient, scale] = decimalParts(value);
  return (coefficient * 100n) % scale === 0n;
};

export const percentageOfCents = (cents, percent) => {
  const [value, scale] = decimalParts(percent);
  return roundedRatio(cents * value, scale * 100n);
};

export const allocateLineCents = ({ gross, discount, quantity, allocations }) => {
  let count = 0n;
  let grossAssigned = 0n;
  let discountAssigned = 0n;
  return allocations.map((allocation) => {
    count += BigInt(allocation.quantity);
    const grossThroughBatch = roundedRatio(gross * count, BigInt(quantity));
    const discountThroughBatch = gross === 0n ? 0n : roundedRatio(discount * grossThroughBatch, gross);
    const amounts = {
      gross: grossThroughBatch - grossAssigned,
      discount: discountThroughBatch - discountAssigned,
    };
    grossAssigned = grossThroughBatch;
    discountAssigned = discountThroughBatch;
    return amounts;
  });
};
