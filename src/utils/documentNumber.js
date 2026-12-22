import mongoose from "mongoose";

const counters = () => mongoose.connection.db.collection("documentSequences");

export const dailyDocumentPrefix = (type) =>
  `${type}-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-`;

export const initializeDocumentSequence = async (model, field, prefix) => {
  const collection = counters();
  if (await collection.findOne({ _id: prefix }, { projection: { _id: 1 } })) return;

  const [existing] = await model.aggregate([
    { $match: { [field]: { $regex: `^${prefix}[0-9]+$` } } },
    { $project: { suffix: { $toLong: { $substrBytes: [`$${field}`, prefix.length, -1] } } } },
    { $group: { _id: null, max: { $max: "$suffix" } } },
  ]);
  const value = Number(existing?.max ?? 0);
  if (!Number.isSafeInteger(value)) throw new Error("Document sequence is too large.");

  try {
    await collection.updateOne({ _id: prefix }, { $setOnInsert: { value } }, { upsert: true });
  } catch (error) {
    if (error.code !== 11000 || !(await collection.findOne({ _id: prefix }))) throw error;
  }
};

export const nextDocumentNumber = async (prefix, width, session) => {
  const doc = await counters().findOneAndUpdate(
    { _id: prefix }, { $inc: { value: 1 } }, { returnDocument: "after", session },
  );
  if (!Number.isSafeInteger(doc?.value)) throw new Error("Invalid document sequence.");
  return `${prefix}${String(doc.value).padStart(width, "0")}`;
};
