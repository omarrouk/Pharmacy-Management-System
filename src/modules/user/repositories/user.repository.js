import { ROLES } from "../../../constants/roles.js";
import { User } from "../models/user.model.js";

export const findUserByEmail = (email, { includePassword = false, session } = {}) => {
  const query = User.findOne({ email: email.toLowerCase() }, null, { session });
  return includePassword ? query.select("+passwordHash") : query;
};

export const findUserById = (id, { includePassword = false, session } = {}) => {
  const query = User.findById(id, null, { session });
  return includePassword ? query.select("+passwordHash") : query;
};

export const createUser = (data) => User.create(data);

export const listUsers = ({ filter = {}, skip = 0, limit = 20 } = {}) =>
  User.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit);

export const countUsers = (filter = {}) => User.countDocuments(filter);

export const updateUserById = (id, data, session) =>
  User.findByIdAndUpdate(id, data, {
    returnDocument: "after",
    runValidators: true,
    session,
  });

export const countAdmins = (session) =>
  User.countDocuments({ role: ROLES.SYSTEM_ADMIN, isActive: true }).session(session);

export const findActiveSystemAdmins = (session) =>
  User.find({ role: ROLES.SYSTEM_ADMIN, isActive: true }, null, { session });

export const findActiveUsersByRolesAndPharmacy = (roles, pharmacyId, session) =>
  User.find({
    role: { $in: roles },
    isActive: true,
    pharmacyIds: pharmacyId,
  }, null, { session });

export const findActiveUsersByRolesAndWarehouse = (roles, warehouseId, session) =>
  User.find({
    role: { $in: roles },
    isActive: true,
    warehouseIds: warehouseId,
  }, null, { session });
