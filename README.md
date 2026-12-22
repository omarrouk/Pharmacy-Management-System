# Pharmacy Management System

A REST API for the staff who run a network of pharmacies and warehouses. It tracks medicine by batch and location, from the supplier's delivery to a warehouse through transfer, sale, and return. This repository contains the backend only. It does not include a browser interface or a customer portal.

## How stock moves

1. **Purchase into a warehouse.** A purchase request becomes a purchase order after approval. The warehouse can receive the order in installments. Each receipt records the batches and quantities received that time and adds only those quantities to stock.
2. **Transfer between locations.** A pharmacy requests stock from its primary warehouse; warehouses can also request stock from other warehouses. Once a request is approved, the source prepares and sends a shipment, and the destination records what it receives. Receipts can be partial.
3. **Sell from a pharmacy.** A sale creates an invoice and deducts stock. Staff can select a batch, or let the system allocate stock in first-expiring, first-out (FEFO) order. A customer return refers to the original invoice and cannot exceed the quantity sold for that drug and batch, minus prior returns.
4. **Track what changes.** Stock movements record receipts, transfers, sales, returns, adjustments, and destruction. Staff with the right permissions can view reports on sales, purchases, stock, and expiry, and review audit logs for the locations they can access.

## Backend at a glance

- **Catalog and inventory:** Drugs, active ingredients, manufacturers, categories, batch numbers, expiry dates, and quantities at each location.
- **Access and oversight:** A system administrator oversees the network. Pharmacy admins can supervise multiple locations; managers, pharmacists, and other staff work within their assigned locations and permissions. The API uses HttpOnly login cookies. Authorized staff can export audit logs to Excel.
- **Alerts:** In-app alerts cover low stock and expiry. The expiry scan runs on demand; there is no built-in scheduler. SMS is simulated in the server log rather than sent to a phone.
- **Stack:** Node.js, Express, and MongoDB with Mongoose. Features live in [`src/modules/`](src/modules/), with routes, controllers, services, and data access organized by feature.

## Run locally

Use **Node.js 22** and **MongoDB 8 running as a replica set**. MongoDB transactions are needed for stock workflows. If a local replica set is already running, skip the Docker example and use its connection string.

### 1. Start MongoDB

The following example starts a single-node replica set bound to the local machine. It requires Docker and a free port `27017`.

```sh
docker run -d --name pharmacy-mongo \
  -p 127.0.0.1:27017:27017 mongo:8.0 --replSet rs0 --bind_ip_all
```

Once MongoDB is accepting connections, initialize the set. Wait for the last command to print `true` before continuing.

```sh
docker exec pharmacy-mongo mongosh --quiet --eval \
  'rs.initiate({_id:"rs0",members:[{_id:0,host:"127.0.0.1:27017"}]})'
docker exec pharmacy-mongo mongosh --quiet --eval 'db.hello().isWritablePrimary'
```

### 2. Configure and start the API

From the repository root:

```sh
npm ci
cp .env.example .env
```

Set these values in `.env`:

- `MONGO_URI=mongodb://127.0.0.1:27017/pharmacy-management?replicaSet=rs0`
- `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET` to two different, randomly generated values.
- `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD` to the first administrator's local login. Use a password of at least eight characters. Do not reuse the template password or commit `.env`.

```sh
npm run seed:admin
npm run dev
```

### 3. Try the API

```sh
curl --fail http://localhost:3000/api/v1/health
curl --fail http://localhost:3000/api/v1/ready
```

`/health` checks that the HTTP server responds. `/ready` checks the MongoDB connection and returns `200` when it is ready. In Postman, send `POST http://localhost:3000/api/v1/auth/login` with `email` and `password` as JSON fields. Keep Postman's cookie jar enabled, then send `GET /api/v1/auth/me` on the same host to verify the session. The [API guide](api.md#master-end-to-end-test-flow) walks through creating a location and catalog, receiving stock, shipping it, and recording a sale.

## Tests

```sh
npm test
PHARMACY_TEST_MONGO_URI='mongodb://127.0.0.1:27017/?replicaSet=rs0' npm test
```

Without `PHARMACY_TEST_MONGO_URI`, the workflow integration suite is skipped. Use a disposable loopback replica set and leave the database name out of the test URI. The suite creates and drops its own temporary database. [CI](.github/workflows/tests.yml) runs the tests in both development and production modes.

## Documentation

- [API guide](api.md): Postman setup, request examples, and endpoint reference.
- [Software requirements](pharmacy-management-srs.md): roles, business rules, and workflows.
