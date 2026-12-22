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
import { User } from "../src/modules/user/models/user.model.js";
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

  ok(await receipt((await order(400)).id, "SEED-400", 400));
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

  await t.test("different customer return records cannot exceed the same sales line", async () => {
    const invoice = await create("/sales-invoices", {
      pharmacyId: pharmacy.id, paymentMethodId: payment.id, items: [{ ...at, quantity: 4 }],
    });
    const before = await stock("pharmacy", pharmacy.id);
    const body = { salesInvoiceId: invoice.id, items: [{ ...at, quantity: 4 }] };
    assert.deepEqual(statuses(await Promise.all([
      post("/customer-returns", body), post("/customer-returns", body),
    ])), [201, 409]);
    assert.equal(await stock("pharmacy", pharmacy.id), before + 4);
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
});
