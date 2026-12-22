import mongoose from "mongoose";
import { LOCATION_TYPES } from "../../../constants/stockMovement.js";

const locationSchema = new mongoose.Schema({
  type: { type: String, enum: Object.values(LOCATION_TYPES), required: true },
  id: { type: mongoose.Schema.Types.ObjectId, required: true },
}, { _id: false });

const auditLogSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    action: {
      type: String,
      required: true,
      trim: true,
    },
    entityType: {
      type: String,
      trim: true,
      default: "",
    },
    entityId: {
      type: String,
      trim: true,
      default: "",
    },
    locations: { type: [locationSchema], default: undefined },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
  },
  { timestamps: true },
);

auditLogSchema.index({ "locations.type": 1, "locations.id": 1, createdAt: -1 });
auditLogSchema.index({ userId: 1, createdAt: -1 });
auditLogSchema.index({ action: 1, createdAt: -1 });
auditLogSchema.index({ entityType: 1, entityId: 1, createdAt: -1 });
auditLogSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: 90 * 24 * 60 * 60 },
);

auditLogSchema.set("toJSON", {
  transform: (_doc, ret) => {
    ret.id = String(ret._id);
    ret.userId = String(ret.userId);
    delete ret._id;
    delete ret.__v;
    delete ret.locations;
    return ret;
  },
});

export const AuditLog = mongoose.model("AuditLog", auditLogSchema);
