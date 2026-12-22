import mongoose from "mongoose";
import { SHIPMENT_STATUSES } from "../../../constants/shipment.js";
import { LOCATION_TYPES, MOVEMENT_DIRECTIONS, MOVEMENT_TYPES } from "../../../constants/stockMovement.js";
import { SUPPLY_REQUEST_TYPES } from "../../../constants/supplyRequest.js";
import { ROLES } from "../../../constants/roles.js";
import { AppError } from "../../../utils/appError.js";
import { combineTransferItems, planTransferReceipt } from "../../../utils/transferReceipt.js";
import { canAccessLocation } from "../../../utils/scope.js";
import * as batchRepository from "../../batch/repositories/batch.repository.js";
import { applyStockMovement } from "../../stockMovement/services/stockMovement.service.js";
import { lockShipmentCapacity } from "../../supplyRequest/repositories/supplyRequest.repository.js";
import { assertApprovedSupplyRequest } from "../../supplyRequest/services/supplyRequest.service.js";
import * as shipmentRepository from "../repositories/shipment.repository.js";
import { recordAuditLog } from "../../auditLog/services/auditLogRecorder.service.js";
import { AUDIT_ACTIONS } from "../../../constants/audit.js";
import { notifyShipmentUpdate } from "../../notification/services/notification.service.js";
import { flushSmsAfterCommit } from "../../notification/services/notification.service.js";
import { checkLowStockAtLocation } from "../../notification/services/alert.service.js";

const toPublic = (doc) => doc.toJSON();

const canAccessShipment = (actor, shipment) => {
  if (actor.role === ROLES.SYSTEM_ADMIN) {
    return true;
  }

  return (
    canAccessLocation(actor, shipment.sourceType, String(shipment.sourceId)) ||
    canAccessLocation(
      actor,
      shipment.destinationType,
      String(shipment.destinationId),
    )
  );
};

export const buildShipmentScopeFilter = (actor) => {
  if (actor.role === ROLES.SYSTEM_ADMIN) {
    return {};
  }

  const or = [];

  if (actor.pharmacyIds?.length) {
    const pharmacyScope = { $in: actor.pharmacyIds };

    or.push(
      { sourceType: LOCATION_TYPES.PHARMACY, sourceId: pharmacyScope },
      { destinationType: LOCATION_TYPES.PHARMACY, destinationId: pharmacyScope },
    );
  }

  if (actor.warehouseIds?.length) {
    const warehouseScope = { $in: actor.warehouseIds };

    or.push(
      { sourceType: LOCATION_TYPES.WAREHOUSE, sourceId: warehouseScope },
      {
        destinationType: LOCATION_TYPES.WAREHOUSE,
        destinationId: warehouseScope,
      },
    );
  }

  if (!or.length) {
    return { _id: null };
  }

  return { $or: or };
};

const getShipmentOrThrow = async (id, session) => {
  const shipment = await shipmentRepository.findShipmentById(id, session);

  if (!shipment) {
    throw new AppError("Shipment was not found.", 404, "SHIPMENT_NOT_FOUND");
  }

  return shipment;
};

const getApprovedItemMap = (supplyRequest) => {
  const map = new Map();

  for (const item of supplyRequest.items) {
    if (item.approvedQuantity > 0) {
      map.set(String(item.drugId), item.approvedQuantity);
    }
  }

  return map;
};

const getCommittedMap = async (supplyRequestId, session) => {
  const rows =
    await shipmentRepository.sumCommittedQuantitiesBySupplyRequest(supplyRequestId, session);

  return new Map(rows.map((row) => [String(row._id), row.totalCommitted]));
};

const assertBatchForDrug = async (drugId, batchId, session) => {
  const batch = await batchRepository.findBatchById(batchId, session);

  if (!batch || !batch.isActive) {
    throw new AppError("Batch was not found or is inactive.", 400, "INVALID_BATCH");
  }

  if (String(batch.drugId) !== String(drugId)) {
    throw new AppError("Batch does not belong to this drug.", 400, "BATCH_DRUG_MISMATCH");
  }
};

const getSendMovementType = (supplyRequest) => {
  if (supplyRequest.requestType === SUPPLY_REQUEST_TYPES.PHARMACY_TO_WAREHOUSE) {
    return MOVEMENT_TYPES.SUPPLY_TO_PHARMACY;
  }

  return MOVEMENT_TYPES.SUPPLY_TO_WAREHOUSE;
};

const getReceiveMovementType = (shipment) => {
  if (shipment.destinationType === LOCATION_TYPES.PHARMACY) {
    return MOVEMENT_TYPES.SUPPLY_RECEIVING;
  }

  return MOVEMENT_TYPES.SUPPLY_TO_WAREHOUSE;
};

export const createShipment = async (actor, payload) => {
  const session = await mongoose.startSession();

  try {
    let shipment;

    await session.withTransaction(async () => {
      const supplyRequest = await assertApprovedSupplyRequest(payload.supplyRequestId, session);

      if (!canAccessLocation(actor, supplyRequest.sourceType, String(supplyRequest.sourceId))) {
        throw new AppError("You cannot create shipments from this source.", 403, "FORBIDDEN");
      }

      const reservation = await lockShipmentCapacity(supplyRequest._id, supplyRequest.status, session);
      if (reservation.matchedCount !== 1) {
        throw new AppError("Supply request is no longer approved.", 409, "SUPPLY_REQUEST_NOT_APPROVED");
      }

      const approvedMap = getApprovedItemMap(supplyRequest);
      const committedMap = await getCommittedMap(String(supplyRequest._id), session);

      const newQtyByDrug = new Map();

      for (const item of payload.items) {
        const drugKey = String(item.drugId);

        if (!approvedMap.has(drugKey)) {
          throw new AppError(
            "Drug is not approved on this supply request.",
            400,
            "DRUG_NOT_APPROVED",
          );
        }

        await assertBatchForDrug(item.drugId, item.batchId, session);
        newQtyByDrug.set(drugKey, (newQtyByDrug.get(drugKey) ?? 0) + item.sentQuantity);
      }

      for (const [drugId, newQty] of newQtyByDrug) {
        const approved = approvedMap.get(drugId);
        const committed = committedMap.get(drugId) ?? 0;

        if (committed + newQty > approved) {
          throw new AppError(
            "Sent quantity exceeds remaining approved quantity for a drug.",
            409,
            "EXCEEDS_APPROVED_QUANTITY",
          );
        }
      }

      shipment = await shipmentRepository.createShipment({
        supplyRequestId: supplyRequest._id,
        status: SHIPMENT_STATUSES.PREPARED,
        sourceType: supplyRequest.sourceType,
        sourceId: supplyRequest.sourceId,
        destinationType: supplyRequest.destinationType,
        destinationId: supplyRequest.destinationId,
        items: combineTransferItems(payload.items),
        createdBy: actor._id,
      }, session);
    });

    return toPublic(shipment);
  } finally {
    await session.endSession();
  }
};

export const listShipments = async (
  actor,
  { page, limit, status, supplyRequestId },
) => {
  const filter = { ...buildShipmentScopeFilter(actor) };

  if (status) {
    filter.status = status;
  }

  if (supplyRequestId) {
    filter.supplyRequestId = supplyRequestId;
  }

  const skip = (page - 1) * limit;
  const [items, total] = await Promise.all([
    shipmentRepository.listShipments({ filter, skip, limit }),
    shipmentRepository.countShipments(filter),
  ]);

  return { items: items.map(toPublic), page, limit, total };
};

export const getShipmentById = async (actor, id) => {
  const shipment = await getShipmentOrThrow(id);

  if (!canAccessShipment(actor, shipment)) {
    throw new AppError("You cannot access this shipment.", 403, "FORBIDDEN");
  }

  return toPublic(shipment);
};

export const sendShipment = async (actor, id) => {
  const session = await mongoose.startSession();

  try {
    let updated;

    const pendingSms = [];

    await session.withTransaction(async () => {
      pendingSms.length = 0;
      const shipment = await getShipmentOrThrow(id, session);

      if (!canAccessLocation(actor, shipment.sourceType, String(shipment.sourceId))) {
        throw new AppError("You cannot send this shipment.", 403, "FORBIDDEN");
      }

      if (shipment.status !== SHIPMENT_STATUSES.PREPARED) {
        throw new AppError("Only prepared shipments can be sent.", 409, "INVALID_STATUS");
      }

      const supplyRequest = await assertApprovedSupplyRequest(
        String(shipment.supplyRequestId),
        session,
      );
      const movementType = getSendMovementType(supplyRequest);
      const reference = `shipment:${String(shipment._id)}`;
      for (const item of shipment.items) {
        await applyStockMovement(
          {
            movementType,
            direction: MOVEMENT_DIRECTIONS.OUT,
            drugId: String(item.drugId),
            batchId: String(item.batchId),
            quantity: item.sentQuantity,
            locationType: shipment.sourceType,
            locationId: String(shipment.sourceId),
            counterpartyLocationType: shipment.destinationType,
            counterpartyLocationId: String(shipment.destinationId),
            reference,
          },
          actor,
          session,
          { scopedTransfer: true, insufficientStockStatus: 409 },
        );
      }

      updated = await shipmentRepository.updateShipmentById(
        id,
        {
          status: SHIPMENT_STATUSES.SENT,
          sentBy: actor._id,
          sentAt: new Date(),
        },
        session,
        shipment.status,
      );

      if (!updated) {
        throw new AppError("The record is no longer prepared.", 409, "INVALID_STATUS");
      }

      await recordAuditLog(actor, {
        action: AUDIT_ACTIONS.SHIPMENT_SEND,
        entityType: "Shipment",
        entityId: String(id),
        locations: [
          { type: updated.sourceType, id: updated.sourceId },
          { type: updated.destinationType, id: updated.destinationId },
        ],
      }, session);

      await notifyShipmentUpdate({
        shipment: updated,
        title: "Shipment sent",
        message: `Shipment ${id} was sent.`,
      }, session);

      for (const item of updated.items) {
        await checkLowStockAtLocation(
          updated.sourceType,
          String(updated.sourceId),
          String(item.drugId),
          { session, pendingSms },
        );
      }
    });

    await flushSmsAfterCommit(pendingSms);

    return toPublic(updated);
  } finally {
    await session.endSession();
  }
};

export const receiveShipment = async (actor, id, payload) => {
  const session = await mongoose.startSession();

  try {
    let updated;

    await session.withTransaction(async () => {
      const shipment = await getShipmentOrThrow(id, session);

      if (
        !canAccessLocation(
          actor,
          shipment.destinationType,
          String(shipment.destinationId),
        )
      ) {
        throw new AppError("You cannot receive this shipment.", 403, "FORBIDDEN");
      }

      if (
        shipment.status !== SHIPMENT_STATUSES.SENT &&
        shipment.status !== SHIPMENT_STATUSES.PARTIALLY_RECEIVED
      ) {
        throw new AppError(
          "Only sent or partially received shipments can be received.",
          409,
          "INVALID_STATUS",
        );
      }

      const movementType = getReceiveMovementType(shipment);
      const reference = `shipment:${String(shipment._id)}`;
      const receipt = planTransferReceipt(shipment.items, payload.items);

      for (const { item, quantity } of receipt) {
        if (quantity === 0) {
          continue;
        }

        await applyStockMovement(
          {
            movementType,
            direction: MOVEMENT_DIRECTIONS.IN,
            drugId: String(item.drugId),
            batchId: String(item.batchId),
            quantity,
            locationType: shipment.destinationType,
            locationId: String(shipment.destinationId),
            counterpartyLocationType: shipment.sourceType,
            counterpartyLocationId: String(shipment.sourceId),
            reference,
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

      updated = await shipmentRepository.updateShipmentById(
        id,
        {
          status: fullyReceived
            ? SHIPMENT_STATUSES.RECEIVED
            : SHIPMENT_STATUSES.PARTIALLY_RECEIVED,
          items: updatedItems,
          receivedBy: actor._id,
          receivedAt: new Date(),
        },
        session,
        shipment.status,
      );

      if (!updated) {
        throw new AppError("The record is no longer available for receipt.", 409, "INVALID_STATUS");
      }

      await recordAuditLog(actor, {
        action: AUDIT_ACTIONS.SHIPMENT_RECEIVE,
        entityType: "Shipment",
        entityId: String(id),
        locations: [
          { type: updated.sourceType, id: updated.sourceId },
          { type: updated.destinationType, id: updated.destinationId },
        ],
      }, session);

      await notifyShipmentUpdate({
        shipment: updated,
        title: "Shipment received",
        message: `Shipment ${id} was received.`,
      }, session);
    });

    return toPublic(updated);
  } finally {
    await session.endSession();
  }
};
