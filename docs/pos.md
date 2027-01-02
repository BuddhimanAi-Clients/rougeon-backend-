# ROGUEON — POS API: Routes & Folder Structure

Scope: `/api/v1/pos/*` — everything the POS app talks to. All routes under this base require `role: cashier` or `role: admin` (an admin can also operate the POS).

Note: staff login goes through `shared/auth/` (same Better Auth flow as everyone else). Product search (by SKU/name, used on the sale screen) goes through `shared/products/` — neither is POS-owned, since both are needed by more than one channel.

---

## 1. The POS Modules

Flat, same depth, same pattern as `admin/`.

| Module | Owns |
|---|---|
| `sales/` | create a sale (+ items, atomic), list own sales, get one sale's detail |
| `offline-sync/` | accept a batch of queued sales pushed after reconnect, commit in order |
| `receipts/` | generate/fetch receipt data for a completed sale (print or digital) |
| `customers/` | look up, list and register members at the counter; birthdays |
| `dashboards/` | store sales totals and low-stock list (reuses the Admin dashboard service) |
| `membership-tiers/` | read-only list of active tiers |
| `payment-qr/` | the active payment QR for the counter |

**Why sales/offline-sync/receipts are separate, not merged:**
- `offline-sync` handles a fundamentally different shape of input (a *batch* of sales, not one) and different failure handling — a live sale either succeeds or fails cleanly; a sync batch can partially succeed, with row-level locking and negative-stock flagging for staff review.
- `receipts` is read-only — formats existing sale data, no writes at all — distinct concern from creating a sale.

---

## 2. Routes

### Sales
```
POST /api/v1/pos/sales        create a sale — items + paymentMethod in the request body,
                                 pos_sales + pos_sale_items created together, atomically,
                                 stock decremented immediately in the same request
GET  /api/v1/pos/sales         paginated sales — scoped to the logged-in cashier's own staffId
GET  /api/v1/pos/sales/:id      get one sale's detail
```
### Split payment (part cash, part QR)

`paymentMethod` accepts `cash`, `qr` or `split`. A split sale also sends `"split": { "cashAmount": "2500.00", "qrAmount": "2000.00" }`. Both amounts must be above zero and add up to the server-calculated total, otherwise the sale is refused with `409 POS_SPLIT_TOTAL_MISMATCH` and nothing is saved. Every sale stores `cashAmount` and `qrAmount` (a cash-only sale has the whole total in `cashAmount`), and sale, receipt and Admin responses return both. An offline-synced split that does not add up keeps the QR amount, puts the remainder on cash and is flagged `needsReview`.

No `PATCH`/`DELETE` — intentional. A completed sale is a finalized, paid transaction; cashiers don't edit or delete history. Corrections (returns/refunds) are made by an Admin in the admin panel (`/api/v1/admin/returns`, see `admin.md`).

**Request shape** (no prices sent from frontend — server looks up real current price):
```json
POST /api/v1/pos/sales
{
  "items": [
    { "variantId": "v1", "qty": 2 },
    { "variantId": "v2", "qty": 1 }
  ],
  "paymentMethod": "cash"
}
```

### Offline sync
```
POST /api/v1/pos/sync         accept a batch of queued sales (recorded locally while offline),
                                 commit each through the same createSale logic, with row-level
                                 locking; flag (not reject) any resulting negative stock for review
```

Each queued sale supplies a stable client-generated UUID and its original occurrence time:

```json
{
  "sales": [
    {
      "clientSaleId": "20000000-0000-4000-8000-000000000001",
      "occurredAt": "2026-08-20T08:15:00.000Z",
      "items": [{ "variantId": "v1", "qty": 2 }],
      "paymentMethod": "cash"
    }
  ]
}
```

`clientSaleId` is unique per staff account. Retrying an identical queued sale returns the existing
sale without creating another inventory change. Reusing the ID for different sale data returns an
item-level conflict. Offline prices are never accepted from the client; synchronization uses the
current database price as the approved small-business policy. Negative stock is allowed for an
offline sale and persists `needsReview: true` for Admin reporting.

A queued sale may also carry `customerProfileId`, `applyMembershipDiscount` and `discountWaiverReason`, with
the same meaning as on a live sale: the member gets the tier discount they had at `occurredAt`, and the sale
counts towards their yearly spend. A customer registered offline is created first with
`POST /api/v1/pos/customers`. `GET /api/v1/pos` answers `offlineCustomers: true` when the server supports this;
the POS sells offline without a customer until it does. Manual discounts and PR giveaways stay online only.

### Receipts
```
GET /api/v1/pos/receipts/:saleId      fetch receipt data for a completed sale (print or digital)
```
Not a new record — a formatted read of immutable cashier, product, variant, and price snapshots stored with the sale. Regenerating the same receipt returns the same sale information even if staff or catalog records are edited later. Delivery (print vs. digital) is a frontend concern; the backend just returns one consistent shape.

**Response shape:**
```json
GET /api/v1/pos/receipts/sale_042

{
  "saleNumber": "SALE-0042",
  "cashierName": "Riya",
  "createdAt": "2026-08-15T10:32:00Z",
  "items": [
    { "name": "Classic Tee, Size M, Black", "sku": "TEE-BLK-M", "qty": 2, "price": "1200.00", "lineTotal": "2400.00" },
    { "name": "Classic Tee, Size L, Black", "sku": "TEE-BLK-L", "qty": 1, "price": "1200.00", "lineTotal": "1200.00" }
  ],
  "subtotal": "3600.00",
  "total": "3600.00",
  "paymentMethod": "cash",
  "storeInfo": { "name": "ROGUEON", "address": "..." }
}
```
`items[].price` is the snapshotted price from `pos_sale_items`, not the variant's current live price — a receipt always reflects what was actually charged at sale time.

---

## 3. Folder Structure

Flat, one level deep, same 4-layer pattern (`routes → controller → service → repository`) as every other module.

```
pos/
├── pos.routes.ts                    # combining router — mounts all 3 modules, applies requireRole(["cashier","admin"]) once
│
├── sales/
│   ├── sales.routes.ts
│   ├── sales.controller.ts
│   ├── sales.service.ts             # createSale() — looks up real variant prices, computes subtotal/total,
│   │                                 # generates saleNumber, calls shared/inventory's decrementStock()
│   └── sales.repository.ts          # createSaleWithItems(), getByStaffId(), getById()
│
├── offline-sync/
│   ├── sync.routes.ts
│   ├── sync.controller.ts
│   ├── sync-queue.service.ts        # processes a batch, calls sales.service's createOfflineSale() per item,
│   │                                 # row-level locking, idempotency, and negative-stock review flags
│   └── sync.schemas.ts
│
└── receipts/
    ├── receipts.routes.ts
    ├── receipts.controller.ts
    ├── receipts.service.ts          # formats sale + items into receipt shape
    └── receipts.repository.ts       # reads pos_sales + pos_sale_items for a given saleId
```

---

## 4. Wiring — how the routers mount

```ts
// pos/pos.routes.ts
import { Router } from "express";
import { salesRouter } from "./sales/sales.routes";
import { syncRouter } from "./offline-sync/sync.routes";
import { receiptsRouter } from "./receipts/receipts.routes";
import { requireRole } from "../shared/auth/auth.middleware";

export const posRouter = Router();
posRouter.use(requireRole(["cashier", "admin"]));   // protects everything under /pos, in one place

posRouter.use("/sales", salesRouter);
posRouter.use("/sync", syncRouter);
posRouter.use("/receipts", receiptsRouter);
```

```ts
// app.ts
import { posRouter } from "./pos/pos.routes";

app.use("/api/v1/pos", posRouter);
```

Same pattern as admin — `app.ts` mounts `/api/v1/pos` once, `pos.routes.ts` composes the 3 sub-routers, each of which only knows its own slice of the path.

---

## 5. What POS deliberately does NOT own

| Concern | Actually lives in |
|---|---|
| Staff login | `shared/auth/` — same Better Auth flow as customer/admin login, `role: cashier` |
| Product/variant search by SKU or name | `shared/products/` — `GET /api/v1/products?search=...`; public/customer responses expose availability only, while authenticated cashier/admin responses also expose `stockQty` for offline POS state |
| Stock increment/decrement | `shared/inventory/` — `sales.service.ts` and `sync-queue.service.ts` both import `decrementStock()`, never write to `stockQty` directly |

---

## Additions (October 2026)

### Counter QR

```
GET /api/v1/pos/payment-qr      active administrator-managed payment QR
```

Returns `{ id, qrImageUrl, providerName, accountName, accountIdentifier, activatedAt }` for the QR
currently active under Admin > Payment QR (the same one Website checkout uses). Responds
`404 PAYMENT_QR_NOT_CONFIGURED` when none is active. The POS shows it when the cashier selects QR.

### Membership discount controls

- `POST /api/v1/pos/sales` accepts `applyMembershipDiscount` (boolean, default `true`) and
  `discountWaiverReason` (3-300 characters, required when `applyMembershipDiscount` is `false`).
- The discount is calculated by the server per line and only on products whose
  `membershipDiscountEligible` is `true`. Each `pos_sale_items` row snapshots
  `membershipDiscountEligible` and `discountAmount`.
- A cashier can only withhold a discount the customer qualifies for, never grant one. When a real
  discount is withheld the sale stores `membershipDiscountWaived`, `membershipDiscountWaivedPercent`,
  `membershipDiscountWaivedAmount` and `membershipDiscountWaivedReason`; the acting staff member and
  time are the sale's `staffId` and `createdAt`. The full amount paid still accrues membership spend.

### Sales and offers at the counter

- The POS reads the catalogue with `GET /api/v1/products?channel=pos`, which leaves out website-only sales.
- In an offer with a different discount per product, `sale.percent` on each product is its own discount, the same as on the website. Colours and sizes can differ too: use the `sale` of the variant (null = normal price).
- `POST /api/v1/pos/sales` accepts `expectedSubtotal`, the subtotal on the cashier's screen. If a sale started
  or ended in between, the server answers `409 PRICES_CHANGED` and records nothing; the POS then refreshes the ticket.
- `POST /api/v1/pos/sales` accepts `requestId`, a UUID per attempt. Browsers resend a request by themselves when a
  connection drops; the same `requestId` returns the sale already recorded instead of charging and reducing stock twice.
- Offline sales are priced with the sales that were live at `occurredAt`, not at sync time.
- On a sale that does not combine with membership, a member pays the sale price or their tier price,
  whichever is lower. `discountAmount` holds only what the tier takes off beyond the sale price.

### Receipt shape

`GET /api/v1/pos/receipts/:saleId` additionally returns `itemCount`, `discount { amount, percent,
tierName, waived }`, `customer { name, phone } | null`, `footerNote`, and per item `productName`,
`size`, `color`, `originalPrice`, `saleName`, `membershipDiscountEligible`, `discountAmount`. `storeInfo` gains `phone` and `pan`
only when `STORE_PHONE` / `STORE_PAN` are configured. The POS renders it as an 80 mm (or 58 mm)
thermal receipt.

### Customers, dashboard and tiers at the counter

```
GET  /api/v1/pos/customers?search=&sort=          member directory (same query as Admin)
POST /api/v1/pos/customers                        register a member (name, phone/email, birthday in AD or BS)
GET  /api/v1/pos/customers/:id                    one member, with current tier
GET  /api/v1/pos/customers/birthdays?mode=today|upcoming
GET  /api/v1/pos/dashboard/sales?range=today|week|month   same shape as the Admin dashboard
GET  /api/v1/pos/dashboard/low-stock?threshold=10
GET  /api/v1/pos/membership-tiers                 active tiers
```

A sale can carry `customerProfileId`; the server then applies that member's tier discount (see above) and adds the sale to their yearly spend.

## Manual discounts and PR giveaways (December 2026)

`POST /api/v1/pos/sales` takes an optional `manualDiscount` (live sales only; offline sales cannot carry one):

```json
{ "kind": "discount", "percent": "15", "reason": "Loyal customer" }
{ "kind": "discount", "amount": "500.00", "reason": "Small stain" }
{ "kind": "pr", "recipient": "@everest.styles", "reason": "Influencer seeding" }
```

- `discount`: exactly one of `percent` (0–100) or `amount`. It comes off what is left after the member discount;
  an amount larger than that answers `422 POS_DISCOUNT_TOO_LARGE`. Membership accrues on the paid total.
- `pr`: the ticket is free (100%). `recipient` is required, a customer is optional, `split` is refused, the payment
  is stored as cash 0. No member discount, no membership accrual, no receipt email. Stock leaves with
  inventory reason `pr_giveaway`, and the admin overview reports it apart from sales.
- `reason` (3–300 characters) is always required and is kept with the sale and the cashier's name.
- Sales and receipts return `manualDiscountKind`, `manualDiscountPercent`, `manualDiscountAmount`,
  `manualDiscountReason`, `prRecipient`; the receipt has `manualDiscount {kind, percent, amount, recipient}`.

### Sending a PR giveaway by courier

A `pr` discount takes an optional `delivery` when the receiver is not in the store:

```json
{ "kind": "pr", "recipient": "@everest.styles", "reason": "Influencer seeding",
  "delivery": { "name": "Asha Rai", "phone": "9812345678", "address": "Near the stupa gate, ward 6",
                "branch": "CHABAHIL", "deliveryType": "Door2Door" } }
```

- `branch` is a name from `GET /shipping/branches`; `deliveryType` is `Door2Door` (home) or `Door2Branch` (collect at the branch).
- The sale and a linked order (`PR-YYYYMMDD-…`, status `confirmed`) are created together. The stock leaves once, with
  the sale. The receiver pays nothing and the courier collects nothing; the order keeps the courier fee the store pays.
- The Admin packs it and books Nepal Can Move from the same order pages as a website order (see `admin.md`).
- Sale detail, the sales list and the receipt return `delivery` (order number, status, tracking number, address).
- `GET /api/v1/pos/sales/pr-receivers?search=` lists people PR was sent to before, for filling the form in one tap.

## Sales without customer details (December 2026)

- `POST /api/v1/pos/sales` accepts `walkIn: true` for a customer who gives no details, with an optional `walkInName`
  and `walkInPhone`. Without `walkIn` a sale still needs `customerProfileId`; the two cannot be combined.
- Offline sales already need no customer; they may carry `walkInName` and `walkInPhone` too.
- `GET /api/v1/pos` answers `walkInSales: true` when the server supports this; the POS offers it only then.
- `GET /api/v1/pos/sales?customer=unknown` lists sales without a customer. A cashier sees their own, an admin every cashier's.
  An admin can also open any sale and receipt by id.
- `PATCH /api/v1/pos/sales/:id/customer` (**admin only**) adds the customer afterwards: `{ "customerProfileId": "..." }`, or
  `{ "walkInName": "...", "walkInPhone": "..." }` to only note a name. The amount paid never changes and no discount is
  given; the total counts towards membership spend in the year of the sale. Once a profile is linked it cannot be
  replaced (`409 POS_SALE_HAS_CUSTOMER`). PR giveaways are refused (`422 POS_SALE_IS_PR`).
