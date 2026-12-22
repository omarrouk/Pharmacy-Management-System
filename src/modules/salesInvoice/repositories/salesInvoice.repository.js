import { SalesInvoice } from "../models/salesInvoice.model.js";

export const createSalesInvoice = (data, session) => {
  if (session) {
    return SalesInvoice.create([data], { session }).then(([doc]) => doc);
  }

  return SalesInvoice.create(data);
};

export const findSalesInvoiceById = (id, session) => SalesInvoice.findById(id, null, { session });

export const lockReturnCapacity = (id, session) =>
  SalesInvoice.updateOne({ _id: id }, { $inc: { returnRevision: 1 } }, { session, timestamps: false });

export const findSalesInvoiceByNumber = (invoiceNumber) =>
  SalesInvoice.findOne({ invoiceNumber });

export const listSalesInvoices = ({
  filter = {},
  skip = 0,
  limit = 20,
} = {}) =>
  SalesInvoice.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit);

export const countSalesInvoices = (filter = {}) =>
  SalesInvoice.countDocuments(filter);

export const countSalesInvoicesWithPrefix = (prefix) =>
  SalesInvoice.countDocuments({
    invoiceNumber: { $regex: `^${prefix}` },
  });
