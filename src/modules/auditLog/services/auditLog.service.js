import { AUDIT_ACTIONS } from "../../../constants/audit.js";
import { LOCATION_TYPES } from "../../../constants/stockMovement.js";
import { ROLES } from "../../../constants/roles.js";
import { AppError } from "../../../utils/appError.js";
import * as auditLogRepository from "../repositories/auditLog.repository.js";

const toPublic = (doc) => doc.toJSON();

const managerRoles = new Set([
  ROLES.SYSTEM_ADMIN,
  ROLES.PHARMACY_ADMIN,
  ROLES.PHARMACY_MANAGER,
  ROLES.WAREHOUSE_MANAGER,
]);

const buildAuditLogScope = (actor) => {
  if (actor.role === ROLES.SYSTEM_ADMIN) return {};

  const filters = [];
  for (const [type, ids] of [
    [LOCATION_TYPES.PHARMACY, actor.pharmacyIds],
    [LOCATION_TYPES.WAREHOUSE, actor.warehouseIds],
  ]) {
    if (!ids?.length) continue;

    filters.push({ locations: { $elemMatch: { type, id: { $in: ids } } } });
    filters.push({
      locations: { $exists: false },
      action: AUDIT_ACTIONS.STOCK_MOVEMENT,
      entityType: "StockMovement",
      "metadata.locationType": type,
      "metadata.locationId": { $in: ids.map(String) },
    });
  }

  return filters.length ? { $or: filters } : { _id: null };
};

const buildAuditLogFilter = (actor, { action, userId, entityType, entityId }) => {
  const filter = buildAuditLogScope(actor);

  if (action) filter.action = action;
  if (userId) filter.userId = userId;
  if (entityType) filter.entityType = entityType;
  if (entityId) filter.entityId = entityId;

  return filter;
};

export const assertCanReadAuditLogs = (actor) => {
  if (!managerRoles.has(actor.role)) {
    throw new AppError("You cannot access audit logs.", 403, "FORBIDDEN");
  }
};

export const listAuditLogs = async (
  actor,
  { page, limit, action, userId, entityType, entityId },
) => {
  assertCanReadAuditLogs(actor);
  const filter = buildAuditLogFilter(actor, { action, userId, entityType, entityId });

  const skip = (page - 1) * limit;
  const [items, total] = await Promise.all([
    auditLogRepository.listAuditLogs({ filter, skip, limit }),
    auditLogRepository.countAuditLogs(filter),
  ]);

  return { items: items.map(toPublic), page, limit, total };
};

export const exportAuditLogs = async (actor, filters) => {
  assertCanReadAuditLogs(actor);

  const items = await auditLogRepository.exportAuditLogs(buildAuditLogFilter(actor, filters));
  return items.map(toPublic);
};

export const getAuditLogById = async (actor, id) => {
  assertCanReadAuditLogs(actor);

  const log = await auditLogRepository.findAuditLogById(id, buildAuditLogScope(actor));

  if (!log) {
    throw new AppError("Audit log was not found.", 404, "AUDIT_LOG_NOT_FOUND");
  }

  return toPublic(log);
};
