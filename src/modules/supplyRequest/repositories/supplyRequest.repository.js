import { SupplyRequest } from "../models/supplyRequest.model.js";

export const createSupplyRequest = (data) => SupplyRequest.create(data);

export const findSupplyRequestById = (id, session) => SupplyRequest.findById(id, null, { session });

export const lockShipmentCapacity = (id, expectedStatus, session) =>
  SupplyRequest.updateOne({ _id: id, status: expectedStatus }, { $inc: { shipmentRevision: 1 } }, { session, timestamps: false });

export const listSupplyRequests = ({
  filter = {},
  skip = 0,
  limit = 20,
  sort = { createdAt: -1 },
} = {}) => SupplyRequest.find(filter).sort(sort).skip(skip).limit(limit);

export const countSupplyRequests = (filter = {}) =>
  SupplyRequest.countDocuments(filter);

export const updateSupplyRequestById = (id, data, expectedStatus, session) =>
  SupplyRequest.findOneAndUpdate({ _id: id, status: expectedStatus }, data, {
    returnDocument: "after",
    runValidators: true,
    session,
  });
