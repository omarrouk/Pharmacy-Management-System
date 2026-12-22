import Joi from "joi";
import { isExactCentAmount, lineTotalCents } from "./money.js";

const validateMoney = (value, helpers) => {
  if (!isExactCentAmount(value)) return helpers.error("number.moneyPrecision");
  if (lineTotalCents(1, value) > BigInt(Number.MAX_SAFE_INTEGER)) {
    return helpers.error("number.moneyRange");
  }
  return value;
};

const messages = {
  "number.moneyPrecision": "{{#label}} must have at most two decimal places",
  "number.moneyRange": "{{#label}} is outside the supported two-decimal range",
};

export const moneyAmountSchema = Joi.number().min(0).custom(validateMoney).messages(messages);
