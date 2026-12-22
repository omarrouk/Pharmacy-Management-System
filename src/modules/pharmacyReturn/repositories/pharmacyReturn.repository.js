import { PharmacyReturn } from "../models/pharmacyReturn.model.js";

export const createPharmacyReturn = (data, session) => {
  if (session) {
    return PharmacyReturn.create([data], { session }).then(([doc]) => doc);
  }

  return PharmacyReturn.create(data);
};

export const findPharmacyReturnById = (id, session) => PharmacyReturn.findById(id, null, { session });

export const updatePharmacyReturnById = (id, data, session, expectedStatus) =>
  PharmacyReturn.findOneAndUpdate({ _id: id, status: expectedStatus }, data, {
    returnDocument: "after",
    runValidators: true,
    session,
  });

export const listPharmacyReturns = ({ filter = {}, skip = 0, limit = 20 } = {}) =>
  PharmacyReturn.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit);

export const countPharmacyReturns = (filter = {}) =>
  PharmacyReturn.countDocuments(filter);

export const countPharmacyReturnsWithPrefix = (prefix) =>
  PharmacyReturn.countDocuments({
    returnNumber: { $regex: `^${prefix}` },
  });
