import { AppError } from "./appError.js";

const itemKey = (item) => `${String(item.drugId)}:${String(item.batchId)}`;

export const combineTransferItems = (items) => {
  const byBatch = new Map();

  for (const item of items) {
    const key = itemKey(item);
    const current = byBatch.get(key) ?? {
      drugId: item.drugId,
      batchId: item.batchId,
      sentQuantity: 0,
      receivedQuantity: 0,
      shortageQuantity: 0,
    };
    current.sentQuantity += item.sentQuantity;
    current.receivedQuantity += item.receivedQuantity ?? 0;
    current.shortageQuantity += item.shortageQuantity ?? 0;
    byBatch.set(key, current);
  }

  return [...byBatch.values()];
};

export const planTransferReceipt = (savedItems, incomingItems) => {
  const saved = combineTransferItems(savedItems);
  const incoming = new Map(incomingItems.map((item) => [itemKey(item), item.receivedQuantity]));

  if (incoming.size !== incomingItems.length || incoming.size !== saved.length ||
      saved.some((item) => !incoming.has(itemKey(item)))) {
    throw new AppError("Provide one received quantity for every drug and batch.", 400, "ITEM_MISMATCH");
  }

  return saved.map((item) => {
    const quantity = incoming.get(itemKey(item));
    const receivedQuantity = item.receivedQuantity + quantity;

    if (receivedQuantity > item.sentQuantity) {
      throw new AppError("Installment exceeds the remaining quantity.", 409, "INVALID_RECEIVED_QUANTITY");
    }

    return {
      item: { ...item, receivedQuantity, shortageQuantity: item.sentQuantity - receivedQuantity },
      quantity,
    };
  });
};
