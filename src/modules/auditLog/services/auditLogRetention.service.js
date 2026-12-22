import { AUDIT_LOG_RETENTION_SECONDS } from "../../../constants/notifications.js";
import { logger } from "../../../utils/logger.js";
import { AuditLog } from "../models/auditLog.model.js";

export const ensureAuditLogRetention = async (seconds = AUDIT_LOG_RETENTION_SECONDS) => {
  let indexes;
  try {
    indexes = await AuditLog.collection.indexes();
  } catch (error) {
    if (error.code !== 26) throw error;
    indexes = [];
  }

  const previous = indexes.find(({ key }) => key.createdAt === 1 && Object.keys(key).length === 1);
  if (previous) {
    if (previous.expireAfterSeconds !== seconds) {
      logger.warn("Audit log index left unchanged; retention changes need a reviewed migration.", {
        requestedSeconds: seconds,
        indexSeconds: previous.expireAfterSeconds,
      });
    }
    return;
  }

  if (await AuditLog.exists({})) {
    logger.warn("Audit log retention not installed on a collection with existing records.");
    return;
  }

  await AuditLog.collection.createIndex({ createdAt: 1 }, { expireAfterSeconds: seconds });
};
