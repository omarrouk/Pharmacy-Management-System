import { sendSms } from "../../../adapters/sms/sms.adapter.js";
import { ROLES } from "../../../constants/roles.js";
import {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_STATUSES,
  NOTIFICATION_TYPES,
} from "../../../constants/notifications.js";
import { logger } from "../../../utils/logger.js";
import { AppError } from "../../../utils/appError.js";
import * as userRepository from "../../user/repositories/user.repository.js";
import * as notificationRepository from "../repositories/notification.repository.js";

const toPublic = (doc) => doc.toJSON();

const managerRolesForSms = new Set([
  ROLES.PHARMACY_MANAGER,
  ROLES.WAREHOUSE_MANAGER,
  ROLES.PHARMACY_ADMIN,
  ROLES.SYSTEM_ADMIN,
]);

export const notifyUser = async ({
  user,
  type,
  title,
  message,
  dedupeKey = "",
  metadata = {},
  sendSmsAlert = false,
}, { session, pendingSms } = {}) => {
  if (!user?.isActive) {
    return null;
  }

  if (dedupeKey) {
    const existing = await notificationRepository.findUnreadByUserAndDedupeKey(
      user._id,
      dedupeKey,
      session,
    );

    if (existing) {
      return toPublic(existing);
    }
  }

  const notification = await notificationRepository.createNotification({
    userId: user._id,
    type,
    title,
    message,
    status: NOTIFICATION_STATUSES.UNREAD,
    channel: NOTIFICATION_CHANNELS.IN_APP,
    dedupeKey,
    metadata,
  }, session);

  if (sendSmsAlert && managerRolesForSms.has(user.role)) {
    const sms = { to: user.email, message: `${title}: ${message}` };
    if (session) {
      pendingSms.push(sms);
    } else {
      await sendSms(sms);
    }

    await notificationRepository.createNotification({
      userId: user._id,
      type,
      title,
      message,
      status: NOTIFICATION_STATUSES.UNREAD,
      channel: NOTIFICATION_CHANNELS.SMS,
      dedupeKey: dedupeKey ? `${dedupeKey}:sms` : "",
      metadata,
    }, session);
  }

  return toPublic(notification);
};

export const flushSmsAfterCommit = async (messages) => {
  for (const message of messages) {
    try {
      await sendSms(message);
    } catch (error) {
      logger.error("Post-commit SMS adapter failed.", { error: error.message });
    }
  }
};

export const notifyUsers = async (users, payload, options) => {
  const results = [];

  for (const user of users) {
    const notification = await notifyUser({ user, ...payload }, options);
    if (notification) {
      results.push(notification);
    }
  }

  return results;
};

export const listNotifications = async (actor, { page, limit, status, type }) => {
  const filter = { userId: actor._id };

  if (status) filter.status = status;
  if (type) filter.type = type;

  const skip = (page - 1) * limit;
  const [items, total, unreadTotal] = await Promise.all([
    notificationRepository.listNotifications({ filter, skip, limit }),
    notificationRepository.countNotifications(filter),
    notificationRepository.countNotifications({
      userId: actor._id,
      status: NOTIFICATION_STATUSES.UNREAD,
    }),
  ]);

  return {
    items: items.map(toPublic),
    page,
    limit,
    total,
    unreadTotal,
  };
};

export const getUnreadCount = async (actor) => {
  const unreadTotal = await notificationRepository.countNotifications({
    userId: actor._id,
    status: NOTIFICATION_STATUSES.UNREAD,
  });

  return { unreadTotal };
};

export const markAsRead = async (actor, id) => {
  const updated = await notificationRepository.markNotificationRead(id, actor._id);

  if (!updated) {
    throw new AppError("Notification was not found.", 404, "NOTIFICATION_NOT_FOUND");
  }

  return toPublic(updated);
};

export const markAllAsRead = async (actor) => {
  await notificationRepository.markAllNotificationsRead(actor._id);
  return { marked: true };
};

export const notifySupplyRequestUpdate = async ({ supplyRequest, title, message }, session) => {
  const pharmacyId =
    supplyRequest.destinationType === "pharmacy"
      ? supplyRequest.destinationId
      : supplyRequest.sourceType === "pharmacy"
        ? supplyRequest.sourceId
        : null;
  const warehouseId =
    supplyRequest.sourceType === "warehouse"
      ? supplyRequest.sourceId
      : supplyRequest.destinationType === "warehouse"
        ? supplyRequest.destinationId
        : null;

  const users = [];

  if (pharmacyId) {
    users.push(
      ...(await userRepository.findActiveUsersByRolesAndPharmacy(
        [ROLES.PHARMACY_MANAGER, ROLES.PHARMACY_ADMIN],
        pharmacyId,
        session,
      )),
    );
  }

  if (warehouseId) {
    users.push(
      ...(await userRepository.findActiveUsersByRolesAndWarehouse(
        [ROLES.WAREHOUSE_MANAGER],
        warehouseId,
        session,
      )),
    );
  }

  users.push(...(await userRepository.findActiveSystemAdmins(session)));

  const uniqueUsers = [...new Map(users.map((u) => [String(u._id), u])).values()];

  return notifyUsers(uniqueUsers, {
    type: NOTIFICATION_TYPES.SUPPLY_REQUEST,
    title,
    message,
    dedupeKey: `supply-request:${supplyRequest._id}:${title}`,
    metadata: { supplyRequestId: String(supplyRequest._id) },
  }, { session });
};

export const notifyShipmentUpdate = async ({ shipment, title, message }, session) => {
  const users = [];
  const pharmacyId =
    shipment.destinationType === "pharmacy"
      ? shipment.destinationId
      : shipment.sourceType === "pharmacy"
        ? shipment.sourceId
        : null;
  const warehouseId =
    shipment.sourceType === "warehouse"
      ? shipment.sourceId
      : shipment.destinationType === "warehouse"
        ? shipment.destinationId
        : null;

  if (pharmacyId) {
    users.push(
      ...(await userRepository.findActiveUsersByRolesAndPharmacy(
        [ROLES.PHARMACY_MANAGER, ROLES.PHARMACY_EMPLOYEE, ROLES.PHARMACIST],
        pharmacyId,
        session,
      )),
    );
  }

  if (warehouseId) {
    users.push(
      ...(await userRepository.findActiveUsersByRolesAndWarehouse(
        [ROLES.WAREHOUSE_MANAGER, ROLES.WAREHOUSE_EMPLOYEE],
        warehouseId,
        session,
      )),
    );
  }

  const uniqueUsers = [...new Map(users.map((u) => [String(u._id), u])).values()];

  return notifyUsers(uniqueUsers, {
    type: NOTIFICATION_TYPES.SHIPMENT,
    title,
    message,
    dedupeKey: `shipment:${shipment._id}:${title}`,
    metadata: { shipmentId: String(shipment._id) },
  }, { session });
};

export const notifyPurchaseRequestUpdate = async ({
  purchaseRequest,
  title,
  message,
}, session) => {
  const warehouseId = purchaseRequest.warehouseId;
  const requestId = String(purchaseRequest._id ?? purchaseRequest.id);

  const users = await userRepository.findActiveUsersByRolesAndWarehouse(
    [ROLES.WAREHOUSE_MANAGER],
    warehouseId,
    session,
  );

  users.push(...(await userRepository.findActiveSystemAdmins(session)));

  const uniqueUsers = [...new Map(users.map((u) => [String(u._id), u])).values()];

  return notifyUsers(uniqueUsers, {
    type: NOTIFICATION_TYPES.PURCHASE_REQUEST,
    title,
    message,
    dedupeKey: `purchase-request:${requestId}:${title}`,
    metadata: { purchaseRequestId: requestId },
  }, { session });
};
