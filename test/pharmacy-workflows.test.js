import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import ExcelJS from "exceljs";
import mongoose from "mongoose";
import { createApp } from "../src/app.js";
import { AUDIT_ACTIONS } from "../src/constants/audit.js";
import { ROLES } from "../src/constants/roles.js";
import { AuditLog } from "../src/modules/auditLog/models/auditLog.model.js";
import { Drug } from "../src/modules/drug/models/drug.model.js";
import { Notification } from "../src/modules/notification/models/notification.model.js";
import { PurchaseOrder } from "../src/modules/purchaseOrder/models/purchaseOrder.model.js";
import { SalesInvoice } from "../src/modules/salesInvoice/models/salesInvoice.model.js";
import { ensureAuditLogRetention } from "../src/modules/auditLog/services/auditLogRetention.service.js";
import { User } from "../src/modules/user/models/user.model.js";
import { logger } from "../src/utils/logger.js";
import { hashPassword } from "../src/utils/password.js";

const testUri = process.env.PHARMACY_TEST_MONGO_URI;

const ok = (response, status = 201) => {
  assert.equal(response.status, status, JSON.stringify(response.body));
  return response.body.data;
};

const statuses = (responses) => responses.map(({ status }) => status).sort((a, b) => a - b);

test("pharmacy workflows on an isolated MongoDB replica set", {
  skip: !testUri && "Set PHARMACY_TEST_MONGO_URI to a local replica-set URI.",
}, async (t) => {
  const uri = new URL(testUri);
  assert.equal(uri.protocol, "mongodb:");
  assert.equal(uri.hostname, "127.0.0.1");
  assert.equal(uri.pathname, "/");
  assert.ok(uri.searchParams.has("replicaSet"));
  assert.equal(uri.username, "");
  assert.equal(uri.password, "");
  const params = new URLSearchParams({ replicaSet: uri.searchParams.get("replicaSet") });
  const dbName = `pharmacy_test_${randomUUID().replaceAll("-", "")}`;
  await mongoose.connect(`mongodb://127.0.0.1:${uri.port || "27017"}/?${params}`, {
    dbName,
    directConnection: true,
    maxPoolSize: 8,
    serverSelectionTimeoutMS: 5000,
  });

  t.after(async () => {
    try {
      assert.equal(mongoose.connection.name, dbName);
      await mongoose.connection.dropDatabase();
    } finally {
      await mongoose.disconnect();
    }
  });

  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
  process.env.JWT_ACCESS_SECRET = randomUUID();
  process.env.JWT_REFRESH_SECRET = randomUUID();
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;

  const session = async (role, name, { pharmacyIds = [], warehouseIds = [] } = {}) => {
    const email = `${name}@example.com`;
    const password = randomUUID();
    const user = await User.create({
      firstName: "Local", lastName: name, email, passwordHash: await hashPassword(password),
      role, pharmacyIds, warehouseIds,
    });
    let cookies = "";

    const request = async (method, path, payload) => {
      const response = await fetch(base + path, {
        method,
        headers: { "content-type": "application/json", cookie: cookies },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
      return {
        status: response.status,
        body: (response.headers.get("content-type") ?? "").includes("spreadsheet")
          ? Buffer.from(await response.arrayBuffer()) : await response.json(),
        cookies: response.headers.getSetCookie(),
      };
    };

    const result = await request("POST", "/auth/login", { email, password });
    ok(result, 200);
    cookies = result.cookies.map((row) => row.split(";")[0]).join("; ");
    return { id: String(user._id), request };
  };

  await t.test("readiness succeeds with the replica set and checks do not throttle each other", async () => {
    for (const path of ["/health", "/ready"]) {
      const response = await fetch(base + path);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).data.database.connected, true);
    }
  });

  await t.test("fresh TTL respects configuration and an existing index is never shortened", async () => {
    await ensureAuditLogRetention(17 * 86400);
    await ensureAuditLogRetention(2 * 86400);
    const ttl = (await AuditLog.collection.indexes()).find((index) => index.key.createdAt === 1);
    assert.equal(ttl.expireAfterSeconds, 17 * 86400);
  });

  const admin = await session(ROLES.SYSTEM_ADMIN, "admin");
  const post = (path, body) => admin.request("POST", path, body);
  const create = async (path, body) => ok(await post(path, body));
  const get = async (path) => ok(await admin.request("GET", path), 200);
  const warehouse = await create("/warehouses", { name: "Warehouse A", code: "WHA" });
  const otherWarehouse = await create("/warehouses", { name: "Warehouse B", code: "WHB" });
  const pharmacy = await create("/pharmacies", {
    name: "Pharmacy A", code: "PHA", primaryWarehouseId: warehouse.id,
  });
  const catalog = await create("/categories", { name: "Analgesics" });
  const manufacturer = await create("/manufacturers", { name: "Test Maker" });
  const ingredient = await create("/active-ingredients", { name: "Test Ingredient" });
  const drug = await create("/drugs", {
    name: "Test Product", categoryId: catalog.id, manufacturerId: manufacturer.id,
    activeIngredientIds: [ingredient.id], dosageForm: "Tablet", concentration: "500mg",
    barcode: "TEST0001", sellingPrice: 2, minimumStockThreshold: 0,
  });
  const batch = await create("/batches", {
    drugId: drug.id, batchNumber: "LOCAL01", expiryDate: "2030-12-31",
  });
  const supplier = await create("/suppliers", { name: "Test Supplier", code: "LOCAL01" });
  const payment = await create("/payment-methods", { name: "Cash", code: "CASH" });
  const at = { drugId: drug.id, batchId: batch.id };
  const order = async (quantity, warehouseId = warehouse.id) => (await create("/purchase-requests", {
    warehouseId, supplierId: supplier.id, items: [{ drugId: drug.id, requestedQuantity: quantity, unitCost: 1 }],
  })).purchaseOrder;
  const receipt = (purchaseOrderId, invoiceNumber, quantity) => post("/purchase-receipts", {
    purchaseOrderId, invoiceNumber, items: [{ ...at, quantity, unitCost: 1 }],
  });
  const stock = async (locationType, locationId) => {
    const data = await get(`/inventory?locationType=${locationType}&locationId=${locationId}`);
    return data.items.find((item) => item.batchId === batch.id)?.quantity ?? 0;
  };
  const supply = async (quantity) => {
    const req = await create("/supply-requests/pharmacy", {
      pharmacyId: pharmacy.id, items: [{ drugId: drug.id, requestedQuantity: quantity }],
    });
    ok(await post(`/supply-requests/${req.id}/approve`, {
      items: [{ drugId: drug.id, approvedQuantity: quantity }],
    }), 200);
    return req;
  };
  const prepare = (supplyRequestId, sentQuantity) => post("/shipments", {
    supplyRequestId, items: [{ ...at, sentQuantity }],
  });
  const receive = (path, id, quantity) => post(`/${path}/${id}/receive`, {
    items: [{ ...at, receivedQuantity: quantity }],
  });

  const initialOrder = await order(400);
  await t.test("concurrent first use continues from the highest existing PO suffix, not the count", async () => {
    await PurchaseOrder.updateOne({ _id: initialOrder.id }, { orderNumber: "PO-999999" });
    await mongoose.connection.db.collection("documentSequences").deleteOne({ _id: "PO-" });
    const orders = await Promise.all([order(1), order(1), order(1)]);
    assert.deepEqual(orders.map(({ orderNumber }) => orderNumber).sort(), ["PO-1000000", "PO-1000001", "PO-1000002"]);
  });
  ok(await receipt(initialOrder.id, "SEED-400", 400));
  const dailyShipment = ok(await prepare((await supply(100)).id, 100));
  ok(await post(`/shipments/${dailyShipment.id}/send`), 200);

  await t.test("shipment installments post only new units and accumulate the receipt", async () => {
    const first = ok(await receive("shipments", dailyShipment.id, 60), 200);
    assert.equal(first.status, "PARTIALLY_RECEIVED");
    assert.equal(first.items[0].receivedQuantity, 60);
    assert.equal(await stock("pharmacy", pharmacy.id), 60);
    const second = ok(await receive("shipments", dailyShipment.id, 20), 200);
    assert.equal(second.items[0].receivedQuantity, 80);
    assert.equal(second.items[0].shortageQuantity, 20);
    assert.equal(await stock("pharmacy", pharmacy.id), 80);
    assert.equal((await receive("shipments", dailyShipment.id, 21)).status, 409);
    const closes = ok(await receive("shipments", dailyShipment.id, 20), 200);
    assert.equal(closes.status, "RECEIVED");
    assert.equal(closes.items[0].shortageQuantity, 0);
    assert.equal(await stock("pharmacy", pharmacy.id), 100);
  });

  await t.test("pharmacy return installments stay within sent units during concurrent confirmation", async () => {
    const returned = await create("/pharmacy-returns", {
      pharmacyId: pharmacy.id, reason: "Test delivery", items: [{ ...at, sentQuantity: 20 }],
    });
    assert.deepEqual(statuses(await Promise.all([
      post(`/pharmacy-returns/${returned.id}/send`), post(`/pharmacy-returns/${returned.id}/send`),
    ])), [200, 409]);
    assert.equal(await stock("pharmacy", pharmacy.id), 80);
    const start = await stock("warehouse", warehouse.id);
    const first = ok(await receive("pharmacy-returns", returned.id, 6), 200);
    assert.equal(first.items[0].receivedQuantity, 6);
    const second = ok(await receive("pharmacy-returns", returned.id, 4), 200);
    assert.equal(second.items[0].receivedQuantity, 10);
    assert.equal(second.items[0].shortageQuantity, 10);
    assert.deepEqual(statuses(await Promise.all([
      receive("pharmacy-returns", returned.id, 10), receive("pharmacy-returns", returned.id, 10),
    ])), [200, 409]);
    assert.equal(await stock("warehouse", warehouse.id), start + 20);
  });

  await t.test("both audit endpoints and Excel scope the same records during concurrent reads", async () => {
    const sender = await session(ROLES.WAREHOUSE_MANAGER, "sender", { warehouseIds: [warehouse.id] });
    const recipient = await session(ROLES.PHARMACY_MANAGER, "recipient", { pharmacyIds: [pharmacy.id] });
    const outsider = await session(ROLES.PHARMACY_ADMIN, "other", { warehouseIds: [otherWarehouse.id] });
    const generic = await AuditLog.create({
      userId: admin.id, action: "test.scope", entityType: "Test", metadata: { label: "unlocated" },
    });
    const legacy = await AuditLog.create({
      userId: admin.id, action: AUDIT_ACTIONS.STOCK_MOVEMENT, entityType: "StockMovement",
      metadata: { locationType: "warehouse", locationId: warehouse.id },
    });
    const mismatch = await AuditLog.create({
      userId: admin.id, action: "test.scope", entityType: "Test",
      locations: [{ type: "warehouse", id: pharmacy.id }, { type: "pharmacy", id: otherWarehouse.id }],
    });
    const path = `/audit-logs?entityId=${dailyShipment.id}`;
    const sets = await Promise.all([sender, recipient, outsider, admin].map((who) => who.request("GET", path)));
    const [outbound, inbound, other, full] = sets.map((result) => ok(result, 200));
    assert.ok(full.total >= 2);
    assert.equal(outbound.total, full.total);
    assert.equal(inbound.total, full.total);
    assert.equal(other.total, 0);
    const id = full.items[0].id;
    assert.equal((await recipient.request("GET", `/audit-logs/${id}`)).status, 200);
    assert.equal((await outsider.request("GET", `/audit-logs/${id}`)).status, 404);
    const transfer = await AuditLog.findOne({
      action: AUDIT_ACTIONS.STOCK_MOVEMENT,
      "metadata.reference": `shipment:${dailyShipment.id}`,
    });
    assert.ok(transfer);
    for (const who of [sender, recipient]) {
      assert.equal((await who.request("GET", `/audit-logs/${transfer._id}`)).status, 200);
    }
    assert.equal((await outsider.request("GET", `/audit-logs/${transfer._id}`)).status, 404);
    assert.equal((await sender.request("GET", `/audit-logs/${legacy._id}`)).status, 200);
    assert.equal((await recipient.request("GET", `/audit-logs/${legacy._id}`)).status, 404);
    assert.equal((await recipient.request("GET", `/audit-logs/${mismatch._id}`)).status, 404);
    assert.equal((await sender.request("GET", `/audit-logs/${generic._id}`)).status, 404);
    assert.equal((await admin.request("GET", `/audit-logs/${generic._id}`)).status, 200);
    for (const [who, rows] of [[sender, full.total], [recipient, full.total], [outsider, 0]]) {
      const file = await who.request("GET", `/audit-logs/export?entityId=${dailyShipment.id}`);
      assert.equal(file.status, 200);
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(file.body);
      assert.equal(workbook.getWorksheet("Audit Logs").actualRowCount, rows + 1);
    }
  });

  await t.test("shipment preparation and dispatch serialize shared approved quantities", async () => {
    const req = await supply(20);
    const candidates = await Promise.all([prepare(req.id, 12), prepare(req.id, 12)]);
    assert.deepEqual(statuses(candidates), [201, 409]);
    const shipment = ok(candidates.find(({ status }) => status === 201));
    const warehouseBefore = await stock("warehouse", warehouse.id);
    assert.deepEqual(statuses(await Promise.all([
      post(`/shipments/${shipment.id}/send`), post(`/shipments/${shipment.id}/send`),
    ])), [200, 409]);
    assert.equal(await stock("warehouse", warehouse.id), warehouseBefore - 12);
    const pharmacyBefore = await stock("pharmacy", pharmacy.id);
    assert.deepEqual(statuses(await Promise.all([
      receive("shipments", shipment.id, 6), receive("shipments", shipment.id, 6),
    ])), [200, 200]);
    assert.equal((await get(`/shipments/${shipment.id}`)).items[0].receivedQuantity, 12);
    assert.equal(await stock("pharmacy", pharmacy.id), pharmacyBefore + 12);
    assert.equal((await receive("shipments", shipment.id, 6)).status, 409);
  });

  await t.test("purchase receipts recheck remainder and reject a duplicate invoice reference", async () => {
    const po = await order(20);
    const before = await stock("warehouse", warehouse.id);
    assert.deepEqual(statuses(await Promise.all([
      receipt(po.id, "PARTIAL-A", 5), receipt(po.id, "PARTIAL-B", 5),
    ])), [201, 201]);
    assert.equal((await get(`/purchase-orders/${po.id}`)).items[0].receivedQuantity, 10);
    assert.deepEqual(statuses(await Promise.all([
      receipt(po.id, "FINAL-A", 10), receipt(po.id, "FINAL-B", 10),
    ])), [201, 409]);
    const updated = await get(`/purchase-orders/${po.id}`);
    assert.equal(updated.status, "RECEIVED");
    assert.equal(updated.items[0].receivedQuantity, 20);
    const another = await order(10);
    const refs = await Promise.all([
      receipt(another.id, "ONE-REFERENCE", 3), receipt(another.id, "ONE-REFERENCE", 3),
    ]);
    assert.deepEqual(statuses(refs), [201, 409]);
    assert.equal(refs.find(({ status }) => status === 409).body.data.code, "INVOICE_IN_USE");
    assert.equal(await stock("warehouse", warehouse.id), before + 23);

    const separateOrder = await order(10, otherWarehouse.id);
    const separateRefs = await Promise.all([
      receipt(another.id, "SHARED-REFERENCE", 2), receipt(separateOrder.id, "SHARED-REFERENCE", 2),
    ]);
    assert.deepEqual(statuses(separateRefs), [201, 409]);
    assert.equal(separateRefs.find(({ status }) => status === 409).body.data.code, "INVOICE_IN_USE");
    assert.equal(await stock("warehouse", warehouse.id) + await stock("warehouse", otherWarehouse.id), before + 25);
  });

  await t.test("repeated invoice lines can be returned, and concurrent returns share the summed cap", async () => {
    const newInvoice = () => create("/sales-invoices", {
      pharmacyId: pharmacy.id, paymentMethodId: payment.id,
      items: [{ ...at, quantity: 2 }, { ...at, quantity: 3 }],
    });
    const invoice = await newInvoice();
    assert.deepEqual(invoice.items.map(({ quantity }) => quantity), [2, 3]);
    const before = await stock("pharmacy", pharmacy.id);
    ok(await post("/customer-returns", { salesInvoiceId: invoice.id, items: [{ ...at, quantity: 5 }] }));
    assert.equal(await stock("pharmacy", pharmacy.id), before + 5);

    const other = await newInvoice();
    const body = { salesInvoiceId: other.id, items: [{ ...at, quantity: 4 }] };
    assert.deepEqual(statuses(await Promise.all([
      post("/customer-returns", body), post("/customer-returns", body),
    ])), [201, 409]);
    ok(await post("/customer-returns", { salesInvoiceId: other.id, items: [{ ...at, quantity: 1 }] }));
    assert.equal(await stock("pharmacy", pharmacy.id), before + 5);
  });

  await t.test("audit-log failure rolls back invoice, inventory and allocated sequence", async (t) => {
    const before = await stock("pharmacy", pharmacy.id);
    const invoices = await SalesInvoice.countDocuments();
    const counters = mongoose.connection.db.collection("documentSequences");
    const counter = await counters.findOne({ _id: /^SALE-/ });
    const createAudit = AuditLog.create.bind(AuditLog);
    const mock = t.mock.method(AuditLog, "create", async (...args) => {
      const result = await createAudit(...args);
      const data = [args[0]].flat()[0];
      if (data.action === AUDIT_ACTIONS.SALES_INVOICE_CREATE) throw new Error("Test audit write failure");
      return result;
    });
    const sale = { pharmacyId: pharmacy.id, paymentMethodId: payment.id, items: [{ ...at, quantity: 1 }] };
    const auditBefore = await AuditLog.countDocuments({ action: AUDIT_ACTIONS.SALES_INVOICE_CREATE });
    try {
      assert.equal((await post("/sales-invoices", sale)).status, 500);
    } finally {
      mock.mock.restore();
    }
    assert.equal(await stock("pharmacy", pharmacy.id), before);
    assert.equal(await SalesInvoice.countDocuments(), invoices);
    assert.equal(await AuditLog.countDocuments({ action: AUDIT_ACTIONS.SALES_INVOICE_CREATE }), auditBefore);
    assert.equal((await counters.findOne({ _id: counter._id })).value, counter.value);
    assert.equal((await create("/sales-invoices", sale)).invoiceNumber,
      `${counter._id}${String(counter.value + 1).padStart(4, "0")}`);
  });

  await t.test("notification failure rolls back approval, audit and the notification itself", async (t) => {
    const req = await create("/supply-requests/pharmacy", {
      pharmacyId: pharmacy.id, items: [{ drugId: drug.id, requestedQuantity: 1 }],
    });
    const filter = { "metadata.supplyRequestId": req.id };
    const createNotification = Notification.create.bind(Notification);
    const mock = t.mock.method(Notification, "create", async (...args) => {
      await createNotification(...args);
      throw new Error("Test notification write failure");
    });
    const approve = () => post(`/supply-requests/${req.id}/approve`, {
      items: [{ drugId: drug.id, approvedQuantity: 1 }],
    });
    try {
      assert.equal((await approve()).status, 500);
    } finally {
      mock.mock.restore();
    }
    assert.equal((await get(`/supply-requests/${req.id}`)).status, "PENDING_APPROVAL");
    assert.equal(await AuditLog.countDocuments({ entityId: req.id }), 0);
    assert.equal(await Notification.countDocuments(filter), 0);
    ok(await approve(), 200);
    assert.equal(await AuditLog.countDocuments({ entityId: req.id }), 1);
    assert.ok(await Notification.countDocuments(filter) > 0);
  });

  await t.test("low-stock rows see new stock and mock SMS only runs after commit", async (t) => {
    const initial = await stock("pharmacy", pharmacy.id);
    await Drug.updateOne({ _id: drug.id }, { minimumStockThreshold: initial - 1 });
    t.after(() => Drug.updateOne({ _id: drug.id }, { minimumStockThreshold: 0 }));
    const filter = { type: "LOW_STOCK", "metadata.drugId": drug.id, "metadata.locationId": pharmacy.id };
    const createRow = Notification.create.bind(Notification);
    const mockRow = t.mock.method(Notification, "create", async (...args) => {
      const row = await createRow(...args);
      if ([args[0]].flat()[0].channel === "SMS") throw new Error("Test SMS record failure");
      return row;
    });
    const sms = [];
    const info = logger.info;
    t.mock.method(logger, "info", (message, data) => {
      if (message === "SMS notification (console provider)") sms.push(data);
      else info(message, data);
    });
    const sale = () => post("/sales-invoices", {
      pharmacyId: pharmacy.id, paymentMethodId: payment.id, items: [{ ...at, quantity: 1 }],
    });
    try {
      assert.equal((await sale()).status, 500);
    } finally {
      mockRow.mock.restore();
    }
    assert.equal(await stock("pharmacy", pharmacy.id), initial);
    assert.equal(await Notification.countDocuments(filter), 0);
    assert.equal(sms.length, 0);

    assert.deepEqual(statuses(await Promise.all([sale(), sale()])), [201, 201]);
    assert.equal(await stock("pharmacy", pharmacy.id), initial - 2);
    const adminAlerts = await Notification.find({ ...filter, userId: admin.id });
    assert.deepEqual(adminAlerts.map(({ channel }) => channel).sort(), ["IN_APP", "SMS"]);
    assert.ok(adminAlerts.every(({ metadata }) => metadata.currentQty === initial - 1));
    assert.equal(sms.filter(({ to }) => to === "admin@example.com").length, 1);
  });

  await t.test("approval and cancellation cannot both change a pending request", async () => {
    const req = await create("/supply-requests/pharmacy", {
      pharmacyId: pharmacy.id, items: [{ drugId: drug.id, requestedQuantity: 1 }],
    });
    assert.deepEqual(statuses(await Promise.all([
      post(`/supply-requests/${req.id}/approve`, { items: [{ drugId: drug.id, approvedQuantity: 1 }] }),
      post(`/supply-requests/${req.id}/cancel`),
    ])), [200, 409]);
    const created = await create("/purchase-requests", {
      warehouseId: warehouse.id, supplierId: supplier.id,
      items: [{ drugId: drug.id, requestedQuantity: 1 }],
    });
    assert.equal(created.purchaseOrder, null);
    assert.deepEqual(statuses(await Promise.all([
      post(`/purchase-requests/${created.request.id}/approve`, {
        items: [{ drugId: drug.id, approvedQuantity: 1, unitCost: 1 }],
      }),
      post(`/purchase-requests/${created.request.id}/cancel`),
    ])), [200, 409]);
  });

  await t.test("two decimals for new prices, exact purchase lines and a conserved FEFO sale discount", async (t) => {
    const product = {
      name: "Money Test", categoryId: catalog.id, manufacturerId: manufacturer.id,
      activeIngredientIds: [ingredient.id], dosageForm: "Tablet", concentration: "250mg", barcode: "MONEY001",
    };
    const invalidMoney = (result) => {
      assert.equal(result.status, 400);
      assert.equal(result.body.data.code, "VALIDATION_ERROR");
      assert.match(JSON.stringify(result.body), /two decimal places/);
    };
    invalidMoney(await post("/drugs", { ...product, sellingPrice: 0.335 }));
    const moneyDrug = await create("/drugs", { ...product, sellingPrice: 0.33 });
    invalidMoney(await admin.request("PATCH", `/drugs/${moneyDrug.id}/selling-price`, { sellingPrice: 0.335 }));
    const requestBody = {
      warehouseId: warehouse.id, supplierId: supplier.id,
      items: [{ drugId: moneyDrug.id, requestedQuantity: 9 }],
    };
    invalidMoney(await post("/purchase-requests", { ...requestBody,
      items: [{ ...requestBody.items[0], unitCost: 0.101 }],
    }));
    const pending = (await create("/purchase-requests", requestBody)).request;
    const approvePath = `/purchase-requests/${pending.id}/approve`;
    const approve = (unitCost) => post(approvePath, {
      items: [{ drugId: moneyDrug.id, approvedQuantity: 9, unitCost }],
    });
    invalidMoney(await approve(0.101));
    const po = ok(await approve(0.10), 200).purchaseOrder;
    const incoming = [1, 1, 7].map((quantity, i) => ({
      drugId: moneyDrug.id, quantity, unitCost: 0.10,
      batchNumber: `MONEY-0${i + 1}`, expiryDate: `2030-0${i + 1}-01`,
    }));
    const receiptPayload = { purchaseOrderId: po.id, invoiceNumber: "MONEY-RECEIPT", items: incoming };
    invalidMoney(await post("/purchase-receipts", { ...receiptPayload,
      items: [{ ...incoming[0], unitCost: 0.101 }],
    }));
    const overflowReceipt = await post("/purchase-receipts", {
      ...receiptPayload, items: [{ ...incoming[2], unitCost: 90_000_000_000_000 }],
    });
    assert.equal(overflowReceipt.status, 400);
    assert.equal(overflowReceipt.body.data.code, "MONEY_OUT_OF_RANGE");
    const result = await create("/purchase-receipts", receiptPayload);
    for (const row of [result.receipt, result.invoice]) {
      assert.equal(row.totalAmount, 0.9);
      assert.deepEqual(row.items.map(({ lineTotal }) => lineTotal), [0.1, 0.1, 0.7]);
    }
    const req = await create("/supply-requests/pharmacy", {
      pharmacyId: pharmacy.id, items: [{ drugId: moneyDrug.id, requestedQuantity: 9 }],
    });
    ok(await post(`/supply-requests/${req.id}/approve`, {
      items: [{ drugId: moneyDrug.id, approvedQuantity: 9 }],
    }), 200);
    const received = result.receipt.items;
    const shipment = await create("/shipments", {
      supplyRequestId: req.id,
      items: received.map(({ drugId, batchId, quantity }) => ({ drugId, batchId, sentQuantity: quantity })),
    });
    ok(await post(`/shipments/${shipment.id}/send`), 200);
    ok(await post(`/shipments/${shipment.id}/receive`, {
      items: received.map(({ drugId, batchId, quantity }) => ({ drugId, batchId, receivedQuantity: quantity })),
    }), 200);
    const sales = (discountType, discountValue, quantity = 3) => ({
      pharmacyId: pharmacy.id, paymentMethodId: payment.id,
      items: [{ drugId: moneyDrug.id, quantity, discountType, discountValue }],
    });
    invalidMoney(await post("/sales-invoices", sales("FIXED", 0.051)));
    await Drug.updateOne({ _id: moneyDrug.id }, { sellingPrice: 90_000_000_000_000 });
    const overflowSale = await post("/sales-invoices", sales("FIXED", 0.05));
    assert.equal(overflowSale.status, 400);
    assert.equal(overflowSale.body.data.code, "MONEY_OUT_OF_RANGE");
    await Drug.updateOne({ _id: moneyDrug.id }, { sellingPrice: 0.33 });
    const sold = await create("/sales-invoices", sales("FIXED", 0.05));
    assert.equal(sold.subtotal, 0.99);
    assert.equal(sold.discountTotal, 0.05);
    assert.equal(sold.totalAmount, 0.94);
    assert.deepEqual(sold.items.map(({ discountAmount }) => discountAmount), [0.02, 0.01, 0.02]);
    assert.deepEqual(sold.items.map(({ lineTotal }) => lineTotal), [0.31, 0.32, 0.31]);

    await t.test("sales report counts a discount once without changing the invoice", async () => {
      const reportPath = `/reports/sales?pharmacyId=${pharmacy.id}&drugId=${moneyDrug.id}`;
      const [report, otherReport] = await Promise.all([
        get(reportPath),
        get(`/reports/sales?drugId=${moneyDrug.id}&userId=${moneyDrug.id}`),
      ]);
      assert.deepEqual(report.totals, {
        quantitySold: 3, grossAmount: 0.99, discountAmount: 0.05, netAmount: 0.94,
      });
      assert.equal(report.items.length, 1);
      assert.equal(report.items[0].grossAmount, 0.99);
      assert.equal(report.items[0].discountAmount, 0.05);
      assert.equal(report.items[0].invoiceCount, 1);
      assert.deepEqual(otherReport.items, []);
      assert.deepEqual(otherReport.totals, {
        quantitySold: 0, grossAmount: 0, discountAmount: 0, netAmount: 0,
      });
      const stored = await SalesInvoice.findById(sold.id);
      assert.deepEqual([stored.subtotal, stored.discountTotal, stored.totalAmount], [0.99, 0.05, 0.94]);
    });

    await Drug.updateOne({ _id: moneyDrug.id }, { sellingPrice: 0.335 });
    const concurrent = await Promise.all([
      create("/sales-invoices", sales("PERCENTAGE", 0.125)),
      create("/sales-invoices", sales("PERCENTAGE", 0.125)),
    ]);
    assert.notEqual(concurrent[0].invoiceNumber, concurrent[1].invoiceNumber);
    for (const invoice of concurrent) {
      assert.equal(invoice.subtotal, 1.01);
      assert.equal(invoice.totalAmount, 1.01);
      assert.equal(invoice.items[0].unitPrice, 0.335);
    }
    const combined = await get(`/reports/sales?pharmacyId=${pharmacy.id}&drugId=${moneyDrug.id}`);
    assert.deepEqual(combined.totals, {
      quantitySold: 9, grossAmount: 3.01, discountAmount: 0.05, netAmount: 2.96,
    });
    assert.equal(combined.items[0].invoiceCount, 3);
    assert.equal((await Drug.findById(moneyDrug.id)).sellingPrice, 0.335);
    assert.equal((await SalesInvoice.findById(sold.id)).totalAmount, 0.94);
  });

  await t.test("last active System Admin cannot be removed across concurrent edit and deactivate", async () => {
    const admin2 = await session(ROLES.SYSTEM_ADMIN, "admin2");
    const downgrade = { role: ROLES.PHARMACY_ADMIN, pharmacyIds: [pharmacy.id] };
    assert.equal((await admin.request("POST", `/users/${admin.id}/deactivate`)).status, 400);
    const outcomes = await Promise.all([
      admin.request("PATCH", `/users/${admin.id}`, downgrade),
      admin.request("POST", `/users/${admin2.id}/deactivate`),
    ]);
    assert.equal(outcomes.filter(({ status }) => status === 200).length, 1);
    const active = await User.find({ role: ROLES.SYSTEM_ADMIN, isActive: true });
    assert.equal(active.length, 1);
    const remaining = String(active[0]._id) === admin.id ? admin : admin2;
    for (const body of [downgrade, { isActive: false }]) {
      const denied = await remaining.request("PATCH", `/users/${remaining.id}`, body);
      assert.equal(denied.status, 400, JSON.stringify(denied.body));
      assert.equal(denied.body.data.code, "LAST_ADMIN");
    }
    ok(await remaining.request("PATCH", `/users/${remaining.id}`, { firstName: "Updated" }), 200);
  });
});
