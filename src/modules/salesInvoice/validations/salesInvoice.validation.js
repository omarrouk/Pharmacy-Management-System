import Joi from "joi";
import { moneyAmountSchema } from "../../../utils/moneyValidation.js";
import { DISCOUNT_TYPES, DISCOUNT_TYPE_VALUES } from "../../../constants/sales.js";

const objectId = Joi.string().hex().length(24);

const saleItemSchema = Joi.object({
  drugId: objectId.required(),
  quantity: Joi.number().integer().min(1).required(),
  batchId: objectId,
  discountType: Joi.string().valid(...DISCOUNT_TYPE_VALUES),
  discountValue: Joi.number().min(0).default(0).when("discountType", {
    is: Joi.valid(DISCOUNT_TYPES.FIXED).required(),
    then: moneyAmountSchema,
  }),
}).when(Joi.object({ discountValue: Joi.number().greater(0).required() }).unknown(), {
  then: Joi.object({ discountType: Joi.required() }),
});

export const createSalesInvoiceSchema = Joi.object({
  pharmacyId: objectId.required(),
  paymentMethodId: objectId.required(),
  customer: Joi.object({
    name: Joi.string().trim().max(120).allow(""),
    nationalId: Joi.string().trim().max(50).allow(""),
  }).default({}),
  items: Joi.array().items(saleItemSchema).min(1).required(),
});

export const listSalesInvoicesQuerySchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
  pharmacyId: objectId,
});

export const salesInvoiceIdParamSchema = Joi.object({
  id: objectId.required(),
});
