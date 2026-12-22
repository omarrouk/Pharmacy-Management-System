import mongoose from "mongoose";
import { DISCOUNT_TYPES } from "../../../constants/sales.js";
import { ROLES } from "../../../constants/roles.js";
import {
  LOCATION_TYPES,
  MOVEMENT_DIRECTIONS,
  MOVEMENT_TYPES,
} from "../../../constants/stockMovement.js";
import { PERMISSIONS } from "../../../constants/permissions.js";
import { dailyDocumentPrefix, initializeDocumentSequence, nextDocumentNumber } from "../../../utils/documentNumber.js";
import { allocateLineCents, lineTotalCents, moneyFromCents, percentageOfCents } from "../../../utils/money.js";
import { AppError } from "../../../utils/appError.js";
import { canAccessPharmacy } from "../../../utils/scope.js";
import { hasPermission } from "../../../constants/permissions.js";
import * as batchRepository from "../../batch/repositories/batch.repository.js";
import * as drugRepository from "../../drug/repositories/drug.repository.js";
import * as inventoryRepository from "../../inventory/repositories/inventory.repository.js";
import { assertActivePaymentMethod } from "../../paymentMethod/services/paymentMethod.service.js";
import * as pharmacyRepository from "../../pharmacy/repositories/pharmacy.repository.js";
import { applyStockMovement } from "../../stockMovement/services/stockMovement.service.js";
import { SalesInvoice } from "../models/salesInvoice.model.js";
import * as salesInvoiceRepository from "../repositories/salesInvoice.repository.js";
import { recordAuditLog } from "../../auditLog/services/auditLogRecorder.service.js";
import { AUDIT_ACTIONS } from "../../../constants/audit.js";
import { flushSmsAfterCommit } from "../../notification/services/notification.service.js";
import { checkLowStockAtLocation } from "../../notification/services/alert.service.js";

const toPublic = (doc) => doc.toJSON();

export const buildSalesInvoiceScopeFilter = (actor) => {
  if (actor.role === ROLES.SYSTEM_ADMIN) {
    return {};
  }

  if (!actor.pharmacyIds?.length) {
    return { _id: null };
  }

  return { pharmacyId: { $in: actor.pharmacyIds } };
};

const computeLineAmounts = (quantity, unitPrice, discountType, discountValue) => {
  const gross = lineTotalCents(quantity, unitPrice);
  if (!discountType || discountValue <= 0) return { gross, discount: 0n };

  const discount = discountType === DISCOUNT_TYPES.PERCENTAGE
    ? percentageOfCents(gross, discountValue)
    : lineTotalCents(1, discountValue);
  return { gross, discount: discount > gross ? gross : discount };
};

const assertDiscountPermission = (actor, discountType, discountValue) => {
  if (discountType && discountValue > 0) {
    if (!hasPermission(actor.role, PERMISSIONS.SALES_APPLY_DISCOUNT)) {
      throw new AppError(
        "You are not allowed to apply discounts.",
        403,
        "DISCOUNT_FORBIDDEN",
      );
    }
  }
};

const allocateFromBatch = async (pharmacyId, drugId, batchId, quantity) => {
  const batch = await batchRepository.findBatchById(batchId);

  if (!batch || !batch.isActive) {
    throw new AppError("Batch was not found or is inactive.", 400, "INVALID_BATCH");
  }

  if (String(batch.drugId) !== String(drugId)) {
    throw new AppError("Batch does not belong to this drug.", 400, "BATCH_DRUG_MISMATCH");
  }

  const rows = await inventoryRepository.listPharmacyInventoryFefo(pharmacyId, drugId);
  const row = rows.find((entry) => String(entry.batchId) === String(batchId));

  if (!row || row.quantity < quantity) {
    throw new AppError("Insufficient stock.", 400, "INSUFFICIENT_STOCK");
  }

  return [{ batchId, quantity }];
};

const allocateFefo = async (pharmacyId, drugId, quantity) => {
  const rows = await inventoryRepository.listPharmacyInventoryFefo(pharmacyId, drugId);
  let remaining = quantity;
  const allocations = [];

  for (const row of rows) {
    if (remaining <= 0) break;

    const take = Math.min(row.quantity, remaining);
    allocations.push({ batchId: row.batchId, quantity: take });
    remaining -= take;
  }

  if (remaining > 0) {
    throw new AppError("Insufficient stock.", 400, "INSUFFICIENT_STOCK");
  }

  return allocations;
};

const resolveLineAllocations = async (pharmacyId, item) => {
  if (item.batchId) {
    return allocateFromBatch(pharmacyId, item.drugId, item.batchId, item.quantity);
  }

  return allocateFefo(pharmacyId, item.drugId, item.quantity);
};

export const createSalesInvoice = async (actor, payload) => {
  if (!canAccessPharmacy(actor, payload.pharmacyId)) {
    throw new AppError("You cannot sell from this pharmacy.", 403, "FORBIDDEN");
  }

  const pharmacy = await pharmacyRepository.findPharmacyById(payload.pharmacyId);

  if (!pharmacy || !pharmacy.isActive) {
    throw new AppError("Pharmacy was not found or is inactive.", 400, "INVALID_PHARMACY");
  }

  await assertActivePaymentMethod(payload.paymentMethodId);

  const resolvedLines = [];
  let grossCents = 0n;
  let discountCents = 0n;

  for (const item of payload.items) {
    assertDiscountPermission(actor, item.discountType, item.discountValue ?? 0);

    const drug = await drugRepository.findDrugById(item.drugId);

    if (!drug || !drug.isActive) {
      throw new AppError("Drug was not found or is inactive.", 400, "INVALID_DRUG");
    }

    const allocations = await resolveLineAllocations(payload.pharmacyId, item);
    const itemAmounts = computeLineAmounts(
      item.quantity,
      drug.sellingPrice,
      item.discountType,
      item.discountValue ?? 0,
    );

    const batchAmounts = allocateLineCents({ ...itemAmounts, quantity: item.quantity, allocations });
    grossCents += itemAmounts.gross;
    discountCents += itemAmounts.discount;

    for (const [i, allocation] of allocations.entries()) {
      const { gross, discount } = batchAmounts[i];
      resolvedLines.push({
        drugId: drug._id,
        batchId: allocation.batchId,
        quantity: allocation.quantity,
        unitPrice: drug.sellingPrice,
        discountType: item.discountType ?? null,
        discountValue: item.discountValue ?? 0,
        discountAmount: moneyFromCents(discount),
        lineTotal: moneyFromCents(gross - discount),
      });
    }
  }

  const subtotal = moneyFromCents(grossCents);
  const discountTotal = moneyFromCents(discountCents);
  const totalAmount = moneyFromCents(grossCents - discountCents);

  const prefix = dailyDocumentPrefix("SALE");
  await initializeDocumentSequence(SalesInvoice, "invoiceNumber", prefix);
  const session = await mongoose.startSession();

  try {
    let invoice;

    const pendingSms = [];

    await session.withTransaction(async () => {
      pendingSms.length = 0;
      const invoiceNumber = await nextDocumentNumber(prefix, 4, session);

      for (const line of resolvedLines) {
        await applyStockMovement(
          {
            movementType: MOVEMENT_TYPES.SALE,
            direction: MOVEMENT_DIRECTIONS.OUT,
            drugId: String(line.drugId),
            batchId: String(line.batchId),
            quantity: line.quantity,
            locationType: LOCATION_TYPES.PHARMACY,
            locationId: String(payload.pharmacyId),
            reference: invoiceNumber,
          },
          actor,
          session,
        );
      }

      invoice = await salesInvoiceRepository.createSalesInvoice(
        {
          invoiceNumber,
          pharmacyId: payload.pharmacyId,
          paymentMethodId: payload.paymentMethodId,
          customer: payload.customer ?? {},
          items: resolvedLines,
          subtotal,
          discountTotal,
          totalAmount,
          createdBy: actor._id,
        },
        session,
      );

      await recordAuditLog(actor, {
        action: AUDIT_ACTIONS.SALES_INVOICE_CREATE,
        entityType: "SalesInvoice",
        entityId: String(invoice._id),
        locations: [{ type: LOCATION_TYPES.PHARMACY, id: invoice.pharmacyId }],
        metadata: { invoiceNumber: invoice.invoiceNumber },
      }, session);

      const drugIds = [...new Set(resolvedLines.map((line) => String(line.drugId)))];

      for (const drugId of drugIds) {
        await checkLowStockAtLocation(
          LOCATION_TYPES.PHARMACY,
          String(payload.pharmacyId),
          drugId,
          { session, pendingSms },
        );
      }
    });

    await flushSmsAfterCommit(pendingSms);

    return toPublic(invoice);
  } finally {
    await session.endSession();
  }
};

export const listSalesInvoices = async (actor, { page, limit, pharmacyId }) => {
  const filter = { ...buildSalesInvoiceScopeFilter(actor) };

  if (pharmacyId) {
    if (!canAccessPharmacy(actor, pharmacyId)) {
      throw new AppError("You cannot access this pharmacy.", 403, "FORBIDDEN");
    }

    filter.pharmacyId = pharmacyId;
  }

  const skip = (page - 1) * limit;
  const [items, total] = await Promise.all([
    salesInvoiceRepository.listSalesInvoices({ filter, skip, limit }),
    salesInvoiceRepository.countSalesInvoices(filter),
  ]);

  return { items: items.map(toPublic), page, limit, total };
};

export const getSalesInvoiceById = async (actor, id) => {
  const invoice = await salesInvoiceRepository.findSalesInvoiceById(id);

  if (!invoice) {
    throw new AppError("Sales invoice was not found.", 404, "SALES_INVOICE_NOT_FOUND");
  }

  if (!canAccessPharmacy(actor, String(invoice.pharmacyId))) {
    throw new AppError("You cannot access this sales invoice.", 403, "FORBIDDEN");
  }

  return toPublic(invoice);
};
