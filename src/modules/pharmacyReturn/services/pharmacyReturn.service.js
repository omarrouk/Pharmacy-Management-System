import mongoose from "mongoose";
import { PHARMACY_RETURN_STATUSES } from "../../../constants/pharmacyReturn.js";
import { ROLES } from "../../../constants/roles.js";
import {
  LOCATION_TYPES,
  MOVEMENT_DIRECTIONS,
  MOVEMENT_TYPES,
} from "../../../constants/stockMovement.js";
import { dailyDocumentPrefix, initializeDocumentSequence, nextDocumentNumber } from "../../../utils/documentNumber.js";
import { AppError } from "../../../utils/appError.js";
import { combineTransferItems, planTransferReceipt } from "../../../utils/transferReceipt.js";
import { canAccessPharmacy, canAccessWarehouse } from "../../../utils/scope.js";
import * as batchRepository from "../../batch/repositories/batch.repository.js";
import * as drugRepository from "../../drug/repositories/drug.repository.js";
import * as pharmacyRepository from "../../pharmacy/repositories/pharmacy.repository.js";
import { applyStockMovement } from "../../stockMovement/services/stockMovement.service.js";
import * as stockMovementRepository from "../../stockMovement/repositories/stockMovement.repository.js";
import { PharmacyReturn } from "../models/pharmacyReturn.model.js";
import * as pharmacyReturnRepository from "../repositories/pharmacyReturn.repository.js";

const toPublic = (doc) => doc.toJSON();

const canAccessPharmacyReturn = (actor, pharmacyReturn) => {
  if (actor.role === ROLES.SYSTEM_ADMIN) {
    return true;
  }

  return (
    canAccessPharmacy(actor, String(pharmacyReturn.pharmacyId)) ||
    canAccessWarehouse(actor, String(pharmacyReturn.warehouseId))
  );
};

export const buildPharmacyReturnScopeFilter = (actor) => {
  if (actor.role === ROLES.SYSTEM_ADMIN) {
    return {};
  }

  const or = [];

  if (actor.pharmacyIds?.length) {
    or.push({ pharmacyId: { $in: actor.pharmacyIds } });
  }

  if (actor.warehouseIds?.length) {
    or.push({ warehouseId: { $in: actor.warehouseIds } });
  }

  if (!or.length) {
    return { _id: null };
  }

  return { $or: or };
};

const getPharmacyReturnOrThrow = async (id, session) => {
  const pharmacyReturn = await pharmacyReturnRepository.findPharmacyReturnById(id, session);

  if (!pharmacyReturn) {
    throw new AppError("Pharmacy return was not found.", 404, "PHARMACY_RETURN_NOT_FOUND");
  }

  return pharmacyReturn;
};

const assertBatchForDrug = async (drugId, batchId) => {
  const batch = await batchRepository.findBatchById(batchId);

  if (!batch || !batch.isActive) {
    throw new AppError("Batch was not found or is inactive.", 400, "INVALID_BATCH");
  }

  if (String(batch.drugId) !== String(drugId)) {
    throw new AppError("Batch does not belong to this drug.", 400, "BATCH_DRUG_MISMATCH");
  }
};

const assertReceivedFromPrimaryWarehouse = async (
  pharmacyId,
  warehouseId,
  drugId,
  batchId,
) => {
  const received = await stockMovementRepository.hasSupplyReceivingFromWarehouse(
    pharmacyId,
    warehouseId,
    drugId,
    batchId,
  );

  if (!received) {
    throw new AppError(
      "Batch was not received from the primary warehouse.",
      400,
      "BATCH_NOT_FROM_WAREHOUSE",
    );
  }
};

export const createPharmacyReturn = async (actor, payload) => {
  if (!canAccessPharmacy(actor, payload.pharmacyId)) {
    throw new AppError("You cannot create returns for this pharmacy.", 403, "FORBIDDEN");
  }

  const pharmacy = await pharmacyRepository.findPharmacyById(payload.pharmacyId);

  if (!pharmacy || !pharmacy.isActive) {
    throw new AppError("Pharmacy was not found or is inactive.", 400, "INVALID_PHARMACY");
  }

  const warehouseId = String(pharmacy.primaryWarehouseId);

  for (const item of payload.items) {
    const drug = await drugRepository.findDrugById(item.drugId);

    if (!drug || !drug.isActive) {
      throw new AppError("Drug was not found or is inactive.", 400, "INVALID_DRUG");
    }

    await assertBatchForDrug(item.drugId, item.batchId);
    await assertReceivedFromPrimaryWarehouse(
      payload.pharmacyId,
      warehouseId,
      item.drugId,
      item.batchId,
    );
  }

  const prefix = dailyDocumentPrefix("PRET");
  await initializeDocumentSequence(PharmacyReturn, "returnNumber", prefix);
  const session = await mongoose.startSession();

  try {
    let pharmacyReturn;
    await session.withTransaction(async () => {
      const returnNumber = await nextDocumentNumber(prefix, 4, session);
      pharmacyReturn = await pharmacyReturnRepository.createPharmacyReturn({
        returnNumber,
        pharmacyId: payload.pharmacyId,
        warehouseId,
        status: PHARMACY_RETURN_STATUSES.PREPARED,
        reason: payload.reason,
        items: combineTransferItems(payload.items),
        createdBy: actor._id,
      }, session);
    });

    return toPublic(pharmacyReturn);
  } finally {
    await session.endSession();
  }
};

export const listPharmacyReturns = async (
  actor,
  { page, limit, status, pharmacyId, warehouseId },
) => {
  const filter = { ...buildPharmacyReturnScopeFilter(actor) };

  if (status) filter.status = status;
  if (pharmacyId) filter.pharmacyId = pharmacyId;
  if (warehouseId) filter.warehouseId = warehouseId;

  const skip = (page - 1) * limit;
  const [items, total] = await Promise.all([
    pharmacyReturnRepository.listPharmacyReturns({ filter, skip, limit }),
    pharmacyReturnRepository.countPharmacyReturns(filter),
  ]);

  return { items: items.map(toPublic), page, limit, total };
};

export const getPharmacyReturnById = async (actor, id) => {
  const pharmacyReturn = await getPharmacyReturnOrThrow(id);

  if (!canAccessPharmacyReturn(actor, pharmacyReturn)) {
    throw new AppError("You cannot access this pharmacy return.", 403, "FORBIDDEN");
  }

  return toPublic(pharmacyReturn);
};

export const sendPharmacyReturn = async (actor, id) => {
  const session = await mongoose.startSession();

  try {
    let updated;

    await session.withTransaction(async () => {
      const pharmacyReturn = await getPharmacyReturnOrThrow(id, session);

      if (!canAccessPharmacy(actor, String(pharmacyReturn.pharmacyId))) {
        throw new AppError("You cannot send this pharmacy return.", 403, "FORBIDDEN");
      }

      if (pharmacyReturn.status !== PHARMACY_RETURN_STATUSES.PREPARED) {
        throw new AppError("Only prepared returns can be sent.", 409, "INVALID_STATUS");
      }

      const reference = `pharmacyReturn:${String(pharmacyReturn._id)}`;
      for (const item of pharmacyReturn.items) {
        await applyStockMovement(
          {
            movementType: MOVEMENT_TYPES.RETURN_TO_WAREHOUSE,
            direction: MOVEMENT_DIRECTIONS.OUT,
            drugId: String(item.drugId),
            batchId: String(item.batchId),
            quantity: item.sentQuantity,
            locationType: LOCATION_TYPES.PHARMACY,
            locationId: String(pharmacyReturn.pharmacyId),
            counterpartyLocationType: LOCATION_TYPES.WAREHOUSE,
            counterpartyLocationId: String(pharmacyReturn.warehouseId),
            reference,
            reason: pharmacyReturn.reason,
          },
          actor,
          session,
          { scopedTransfer: true, insufficientStockStatus: 409 },
        );
      }

      updated = await pharmacyReturnRepository.updatePharmacyReturnById(
        id,
        {
          status: PHARMACY_RETURN_STATUSES.SENT,
          sentBy: actor._id,
          sentAt: new Date(),
        },
        session,
        pharmacyReturn.status,
      );

      if (!updated) {
        throw new AppError("The record is no longer prepared.", 409, "INVALID_STATUS");
      }
    });

    return toPublic(updated);
  } finally {
    await session.endSession();
  }
};

export const receivePharmacyReturn = async (actor, id, payload) => {
  const session = await mongoose.startSession();

  try {
    let updated;

    await session.withTransaction(async () => {
      const pharmacyReturn = await getPharmacyReturnOrThrow(id, session);

      if (!canAccessWarehouse(actor, String(pharmacyReturn.warehouseId))) {
        throw new AppError("You cannot receive this pharmacy return.", 403, "FORBIDDEN");
      }

      if (
        pharmacyReturn.status !== PHARMACY_RETURN_STATUSES.SENT &&
        pharmacyReturn.status !== PHARMACY_RETURN_STATUSES.PARTIALLY_RECEIVED
      ) {
        throw new AppError(
          "Only sent or partially received returns can be received.",
          409,
          "INVALID_STATUS",
        );
      }

      const reference = `pharmacyReturn:${String(pharmacyReturn._id)}`;
      const receipt = planTransferReceipt(pharmacyReturn.items, payload.items);

      for (const { item, quantity } of receipt) {
        if (quantity === 0) {
          continue;
        }

        await applyStockMovement(
          {
            movementType: MOVEMENT_TYPES.RETURN_FROM_PHARMACY,
            direction: MOVEMENT_DIRECTIONS.IN,
            drugId: String(item.drugId),
            batchId: String(item.batchId),
            quantity,
            locationType: LOCATION_TYPES.WAREHOUSE,
            locationId: String(pharmacyReturn.warehouseId),
            counterpartyLocationType: LOCATION_TYPES.PHARMACY,
            counterpartyLocationId: String(pharmacyReturn.pharmacyId),
            reference,
            reason: pharmacyReturn.reason,
          },
          actor,
          session,
          { scopedTransfer: true },
        );
      }

      const updatedItems = receipt.map(({ item }) => item);
      const fullyReceived = updatedItems.every(
        (item) => item.receivedQuantity === item.sentQuantity,
      );

      updated = await pharmacyReturnRepository.updatePharmacyReturnById(
        id,
        {
          status: fullyReceived
            ? PHARMACY_RETURN_STATUSES.RECEIVED
            : PHARMACY_RETURN_STATUSES.PARTIALLY_RECEIVED,
          items: updatedItems,
          receivedBy: actor._id,
          receivedAt: new Date(),
        },
        session,
        pharmacyReturn.status,
      );

      if (!updated) {
        throw new AppError("The record is no longer available for receipt.", 409, "INVALID_STATUS");
      }
    });

    return toPublic(updated);
  } finally {
    await session.endSession();
  }
};
