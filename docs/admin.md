# ROGUEON — Admin API: Routes & Folder Structure

Scope: `/api/v1/admin/*` — everything the admin panel talks to. All routes under this base require `role: admin` (enforced once, at the top-level `adminRouter`).

---

## 1. The Admin Modules

Flat, all siblings, same depth — consistent with how `web/` and `pos/` are structured. No nesting.

| Module | Owns |
|---|---|
| `staffs/` | staff account CRUD |
| `categories/` | product category tree (create/edit/delete, nesting via `parentId`) and category photos |
| `products/` | product CRUD (name, description, photos by colour, category, status, member-discount switch) |
| `variants/` | variant CRUD (size, color, SKU, price) — created under a product, edited/deleted standalone |
| `stock/` | restock, manual adjustment, inventory audit log |
| `orders/` | website order management, manual payment verification, refunds |
| `returns/` | refund or replacement of some items of a delivered order or counter sale |
| `pos-sales/` | read-only view of POS sales log, offline-review resolution |
| `dashboards/` | sales insight + low-stock alerts |
| `courier-cash/` | cash on delivery money the courier has collected and the store is waiting for |
| `payment-settings/` | payment QR images; exactly one active at a time |
| `customers/` | customer directory, membership details, birthdays |
| `membership-tiers/` | tier CRUD with version history |
| `promotions/` | sales and offers (called Offers in the admin panel) |
| `imports/` | bulk product import from an Excel file and photo folders |

Courier booking (`POST /api/v1/admin/orders/:id/shipment/ncm`) is admin-only but lives in `src/shared/shipping/`, because checkout also uses that module.

---|---|
| `staffs/` | staff account CRUD |
| `categories/` | product category tree (create/edit/delete, supports nesting via `parentId`) |
| `products/` | product CRUD (name, description, images, category, status) |
| `variants/` | variant CRUD (size, color, SKU, price) — created under a product, edited/deleted standalone |
| `stock/` | restock, manual adjustment, inventory audit log |
| `orders/` | website order management + manual payment verification |
| `pos-sales/` | read-only view of POS sales log |
| `dashboards/` | sales insight + low-stock alerts |

---

## 2. Routes

### Staff management
```
POST   /api/v1/admin/staffs              create staff (name, email, initial password, role)
GET    /api/v1/admin/staffs              list all staff
GET    /api/v1/admin/staffs/:id          get one staff's detail
PATCH  /api/v1/admin/staffs/:id          update (name, role, etc.)
DELETE /api/v1/admin/staffs/:id          deactivate/remove
PATCH  /api/v1/admin/staffs/:id/reactivate reactivate a deactivated staff account
```

### Categories
```
POST   /api/v1/admin/categories          create category (optional parentId)
GET    /api/v1/admin/categories          list categories (tree)
PATCH  /api/v1/admin/categories/:id       edit
DELETE /api/v1/admin/categories/:id       delete
POST   /api/v1/admin/categories/:id/image  set/replace category photo (PNG)
DELETE /api/v1/admin/categories/:id/image  remove category photo
```

### Notifications

An alert is made for a new order, a payment screenshot, a PR parcel, and when Nepal Can Move delivers a parcel, brings it
back or cancels its booking. Each is written once, in the same transaction as the change, and then pushed to every device
with alerts on.

```
GET    /api/v1/admin/notifications              { unread, items[] }: one row per order, newest activity first
POST   /api/v1/admin/notifications/read         { orderId? } mark one order, or everything, read for this Admin
GET    /api/v1/admin/notifications/push         { publicKey } for the browser's push subscription
PUT    /api/v1/admin/notifications/push         { endpoint, keys: { p256dh, auth } } alerts on for this device
DELETE /api/v1/admin/notifications/push         { endpoint } alerts off for this device
POST   /api/v1/admin/notifications/push/test    { endpoint } send this device a test alert
```

An alert is made in the same transaction as what caused it: a Website order, a payment screenshot to check, or a PR
parcel to pack. It is pushed right after the commit to every device of every active Admin at once; a sweep picks up
anything missed by a restart. Each item's `state` (`waiting_payment`, `check_payment`, `to_pack`, `done`,
`cancelled`) is read from the order, so it is always current. No server settings are needed: the push key pair is made
on first use and kept in `push_keys`. Only Google, Mozilla, Apple and Microsoft push addresses are accepted, and the
server must be able to reach them over HTTPS. Cashiers have no access.

### Products
```
POST   /api/v1/admin/products                    create product
GET    /api/v1/admin/products?categoryId=c2        list, filterable by category (also: status, search)
       search: every word must match (any order) the name, slug, category, a live variant's colour, SKU or size;
       words of one or two letters ("L", "XL") match the size only. The Admin app searches as the admin types.
       sort=newest (default) | name (A to Z). Each row carries its live variants (id, color, size, stockQty, price),
       and sameNameCount: how many other non-archived products in the same category share its name (any case or
       spacing; the same name in another category is a different product). archived=hide leaves archived products
       out when no status is given. The Admin Products page groups variants by colour inside each product, hides
       archived products unless asked, and flags a name used twice in one category.
GET    /api/v1/admin/products/order                  live products in Website order: id, name, category, image, stock, lowest price, position (null = not placed yet)
PUT    /api/v1/admin/products/order                  { ids[] } first to last; unknown ids are skipped, products not listed keep their place
GET    /api/v1/admin/products/options                standard sizes + colours in use
GET    /api/v1/admin/products/:id                    get one
PATCH  /api/v1/admin/products/:id                     edit
PATCH  /api/v1/admin/products/status                  bulk { ids[], status: active|draft }; skips archived, missing and variant-less products and products missing photos, and lists live products with no stock (`liveWithoutPhotos` is always empty, kept for older apps)
DELETE /api/v1/admin/products/:id                      delete/archive
```
The Website's default sort follows `products.position`: products with no position come first (newest first), so a new
product is on top until the Admin places it. Sold-out products always show last. The same order applies inside a category.

Products filtered by category use a query param (`?categoryId=`), not a nested `/categories/:id/products` route — one consistent way to fetch/filter products, matching the pattern the website's public product listing also uses.

### Variants
```
POST   /api/v1/admin/products/:id/variants     create variant (+ initial stock, via incrementStock) — nested under product for creation
PATCH  /api/v1/admin/variants/:variantId         edit (price, size, color, etc.) — flat for edit/delete
DELETE /api/v1/admin/variants/:variantId          remove: hides it if it has stock or history, deletes it if it has neither
POST   /api/v1/admin/variants/:variantId/restore   bring a removed variant back
```

A removed variant has `archivedAt` set. It is left out of the Website and POS catalogue, carts, wishlists, checkout, live POS sales and low-stock alerts. Its stock, orders, sales and inventory log are untouched, and an offline POS sale rung up before it was removed still syncs. `DELETE` answers `data.result` = `archived` or `deleted`. Adding the same colour and size again answers `409 VARIANT_REMOVED`; restore it instead.

`costPrice` (optional, rupees, or `null` to clear) is what one piece costs the brand. Reports use it for profit only when no factory delivery for that variant is recorded in Purchasing; a recorded delivery's landed cost always wins.

### Stock actions
```
PATCH /api/v1/admin/stock/:variantId/restock     increment stock (reason: restock)
PATCH /api/v1/admin/stock/:variantId/adjust        manual correction, +/- (reason: adjustment)
GET   /api/v1/admin/stock/logs                       view inventory_logs audit trail
```

### Orders (website and social) — includes payment verification
```
POST  /api/v1/admin/orders/preview                 price a social order: lines, stock problems, delivery, amount to pay now
POST  /api/v1/admin/orders                         create a social order (see "Social orders")
GET   /api/v1/admin/orders                        list/filter orders (kind=web|social|pr, source=instagram|facebook|tiktok|whatsapp|phone|other)
GET   /api/v1/admin/orders/:id                       order detail (includes screenshot)
PATCH /api/v1/admin/orders/:id/status                  update status, add tracking ref
PATCH /api/v1/admin/orders/:id/delivery                correct a PR parcel's receiver before it is booked
GET   /api/v1/admin/orders/pending-payments               filtered: payments.status = pending_verification
POST  /api/v1/admin/orders/:id/discount/preview              what another discount would change; saves nothing
PATCH /api/v1/admin/orders/:id/discount                      add, change or remove the discount of a saved order (see "Changing a saved discount")
PATCH /api/v1/admin/orders/:id/verify-payment                confirm or reject a payment
GET   /api/v1/admin/orders/:id/payments/:paymentId/proof     stream the private payment screenshot
PATCH /api/v1/admin/orders/:id/refund                         { action: request | complete, reason?, reference? }
POST  /api/v1/admin/orders/:id/shipment/ncm                   book the parcel with Nepal Can Move (see below)
POST  /api/v1/admin/orders/:id/shipment/ncm/sync              refresh its courier status
GET   /api/v1/admin/orders/:id/shipment/ncm/comments          comments on the parcel in the NCM portal, newest first: { text, by, at }
POST  /api/v1/admin/orders/:id/shipment/ncm/comments          { comment } write one for NCM's staff
POST  /api/v1/admin/orders/:id/shipment/ncm/link              { carrierOrderId } a parcel booked by hand in the NCM portal (see below)
```

#### Social orders
An order agreed on Instagram, Facebook, TikTok, WhatsApp or by phone, typed in by an Admin (Orders → New social order).
It is an `orders` row with `source` other than `website` and a number starting with `SOC-`. After creation it is packed,
booked, tracked and reported like a website order.

- Body: `requestId` (UUID; the same id never makes a second order), `source`, `sourceHandle?`, `items[{ variantId, qty }]`,
  `customer { name, phone, address, email?, birthday? { dobCalendar: AD | BS, dob { year, month, day } } }`, `branch`, `deliveryType`, `paymentMethod` (`cod` or `qr`),
  `paymentReceived: true`, `amountReceived?`, `discount?`, `staffNote?`, `expectedTotal`, `bookNow`.
- Prices, running offers, delivery fee and the cash on delivery advance are the website's (`splitPayment` in `src/shared/orders/`).
  `409 PRICES_CHANGED` when the total differs from `expectedTotal`. No membership discount, but the order counts
  towards the membership of the phone number (see "Orders and membership" in `flow.md`). `birthday` is stored when the profile has none.
- `discount { percent | amount, reason }` is a discount the Admin gives by hand, like at the till: after any running offer, off the
  products only, never the delivery fee. The reason is required, for the team only. The preview takes it without the reason and
  answers `discount { percent, amount, problem }`. `expectedTotal`, the advance, the courier's cash, membership, reports and emails all
  use the lower price. `422 DISCOUNT_TOO_LARGE` above the price of the products. It can be changed later (see "Changing a saved discount").
- `amountReceived` is what the customer really paid; the courier collects the rest. Any amount above 0 is accepted for cash on
  delivery, also below the usual advance. The whole total makes it a full payment. `422 PAYMENT_TOO_HIGH` above the total,
  `422 PAYMENT_INCOMPLETE` for a full payment that is short. Left out, it is the website's amount.
- The Admin confirms the money arrived, so the order starts as `confirmed` and stock leaves in the same transaction.
  An email address gets the normal confirmation email.
- `deliveryType: SelfPickup` is for a customer who collects at the store or sends their own rider (Pathao, inDrive) and pays that
  rider. No `branch` or `address`, no delivery fee, `paymentMethod` must be `qr` (paid in full), `bookNow` is refused. It goes from
  `confirmed` or `packed` straight to `delivered` (handed over), and booking or linking NCM answers `409 ORDER_IS_PICKUP`.
  The website never offers it.
- `bookNow` marks it packed and books Nepal Can Move (500 g). If that fails the order stands and the answer carries `bookingError`;
  book it again with the normal route.
- `PATCH /:id/refund` works for both payment methods here: before the courier has it, or after a return, it cancels the order,
  restocks the items and opens a refund task. Website orders paid in full stay non-refundable.
- Reports count them as online sales, and `orderSources` splits online sales by where they were agreed.

### POS sales log (read-only)
```
GET /api/v1/admin/pos-sales           list POS sales, across staff/shifts; supports needsReview=true|false
GET /api/v1/admin/pos-sales/:id         one sale's detail
PATCH /api/v1/admin/pos-sales/:id/resolve-review   clear a reviewed offline negative-stock flag
```

### Dashboards
```
GET /api/v1/admin/dashboards/sales?range=today
GET /api/v1/admin/dashboards/sales?range=week
GET /api/v1/admin/dashboards/sales?range=month
GET /api/v1/admin/dashboards/sales?date=2026-08-10
GET /api/v1/admin/dashboards/sales?from=2026-08-01&to=2026-08-10
```

`webSales` is the value of online orders whose payment was confirmed in the period, goods after discounts, **delivery left
out**, without cancelled or returned ones. Delivery charges are the courier's money, not sales: `deliveryCharged { orders, amount }`
is what customers paid for delivery on those orders (NCM delivery fee plus the pickup fee, `orders.shippingFee`).
`webReceived` is the money customers have paid so far, delivery included (advance or full payment, plus the courier's
cash once delivered), and `webToCollect` the rest, so `webReceived + webToCollect = webSales + deliveryCharged.amount`.
`socialSales` and `socialOrderCount` are the part of `webSales` that came from social orders. A delivery moves the amount on the day of the sale, not of the delivery.

```
GET /api/v1/admin/dashboards/stock-value   (units on hand × selling price; live and draft split, archived left out)
GET /api/v1/admin/dashboards/low-stock?threshold=10 (?includeDrafts=true also lists draft products, used by the Stock page)
```

### Courier cash
```
GET   /api/v1/admin/courier-cash?view=due        delivered cash on delivery orders whose cash has not reached the store (view=received: those that have), 200 at most
GET   /api/v1/admin/courier-cash/summary         { due, onTheWay }, each { orders, amount }
PATCH /api/v1/admin/courier-cash                 { orderIds, received } tick orders off, or take that back
```
"Delivered" means Nepal Can Move has the cash; it pays the store separately. An Admin ticks an order off when the money
arrives. Only delivered orders can be ticked off. Amounts are what customers paid: NCM may keep its own charge.

### Ad visits

```txt
GET /api/v1/admin/visits?from=2026-12-15&to=2026-12-21   figures for the Ad visits page
GET /api/v1/admin/visits?from=…&to=…&audience=dm            the same for the Instagram DMs page
GET /api/v1/admin/visits?from=…&to=…&campaign=reign-catalog-dec   only one ad (its utm_campaign)
```

Same dates and limits as Reports. Returns visits per Nepal day (ads / everyone else), sources, how many ad visits viewed a product, added to bag, reached checkout and ordered, the products they viewed, and their orders. Orders belong to the day of the **visit**; cancelled orders are left out; values are goods after discount, without delivery. Code: `src/admin/visits/`.

`audience` is `ads` (default) or `dm`: visits whose campaign starts with `dm-`, which the Website gives to the links in our Instagram messages (`/sale`, `/new`). The chosen audience's figures are always under `ad`. A message visit is followed for that visit only, not for 7 days like an ad.

`campaign` narrows the followed visits, figures, products and orders to one `utm_campaign`; everyone else stays in `other` and the total. `campaigns` always lists every campaign of the audience in the period with its visits, steps, orders and order value (`campaign: null` is an ad visit whose ad is not known, from before the Website sent `adCampaign`). Give each ad its own `utm_campaign` so it can be told apart.

### Reports
```
GET /api/v1/admin/reports?from=2026-12-01&to=2026-12-21          figures for the Reports page (JSON)
GET /api/v1/admin/reports/export?from=2026-12-01&to=2026-12-21   the same period as an Excel file (.xlsx)
```
`from` and `to` are Nepal calendar days, `from <= to`, at most 1100 days. Code in `src/admin/reports/`: `report.data.ts` reads the period, `report.service.ts` works out the figures, `report.workbook.ts` writes the Excel file.

- **Sales** are counted the way the dashboard counts them (delivery left out), with one difference: a website order counts in full (goods after discounts, delivery left out) on the day its first payment was verified, so a COD order counts its whole value, not just the advance. Orders cancelled since are left out. POS sales count when rung up; PR giveaways are not sales and are listed apart, at cost.
- **Cost** of a piece is the average landed cost (factory price plus freight, duty and other costs, spread by value) of the non-voided deliveries received before the period ends; a delivery with no unit cost entered is skipped; without one, the variant's `costPrice`; without that, "missing". Missing-cost sales are left out of profit, and `summary.costCoverage` says what share of sales had a cost.
- **Comparison**: the JSON carries `previousPeriod` with its summary. A month from the 1st is compared with the same days of the month before, a year from 1 January with the same dates a year before, anything else with the same number of days just before.
- **Stock** at the start and end of the period is worked back from today's stock and the inventory log. Days of stock left = stock now ÷ pieces sold per day in the period; under 14 days is "running out"; the reorder hint is the pieces needed for 60 days at that pace.
- The chart series is per day up to 92 days, per month beyond.
- The Excel file has: Summary (with the period before), By day, By month, Weekdays and hours, Products, Categories, Stock and reorder (each colour and size), Sales lines, Website orders, POS sales, Payments, Staff, Customers, Factory deliveries, Supplier payments, PR giveaways, Stock log, Cancellations and refunds, and How to read this.

Sales response breaks out web vs. POS separately, not just a combined total:
```json
{
  "range": "today",
  "totalSales": 15400,
  "webSales": 9200,
  "posSales": 6200,
  "deliveryCharged": { "orders": 11, "amount": 1925 },
  "orderCount": 12,
  "saleCount": 8
}
```

---

## 3. Folder Structure

Flat, one level deep, same as `web/` and `pos/`. Every module follows the standard 4-layer pattern (`routes → controller → service → repository`) — no exceptions, no nesting.

```
admin/
├── admin.routes.ts               # combining router — mounts all 8 modules, applies requireRole(["admin"]) once
│
├── staffs/
│   ├── staff.routes.ts
│   ├── staff.controller.ts
│   ├── staff.service.ts
│   └── staff.repository.ts
│
├── categories/
│   ├── category.routes.ts
│   ├── category.controller.ts
│   ├── category.service.ts
│   └── category.repository.ts
│
├── products/
│   ├── product.routes.ts
│   ├── product.controller.ts
│   ├── product.service.ts
│   └── product.repository.ts
│
├── variants/
│   ├── variant.routes.ts
│   ├── variant.controller.ts
│   ├── variant.service.ts
│   └── variant.repository.ts
│
├── stock/
│   ├── stock.routes.ts
│   ├── stock.controller.ts
│   ├── stock.service.ts          # calls shared/inventory's incrementStock()
│   └── stock.repository.ts
│
├── orders/
│   ├── orders-admin.routes.ts
│   ├── orders-admin.controller.ts
│   ├── orders-admin.service.ts   # manual payment verification lives here
│   └── orders-admin.repository.ts
│
├── pos-sales/
│   ├── pos-sales-log.routes.ts
│   ├── pos-sales-log.controller.ts
│   ├── pos-sales-log.service.ts
│   └── pos-sales-log.repository.ts
│
└── dashboards/
    ├── dashboard.routes.ts
    ├── dashboard.controller.ts
    ├── dashboard.service.ts      # pulls from both web orders + pos sales
    └── dashboard.repository.ts
```

---

## 4. Wiring — how the routers mount

```ts
// admin/admin.routes.ts
import { Router } from "express";
import { staffRouter } from "./staffs/staff.routes";
import { categoryRouter } from "./categories/category.routes";
import { productRouter } from "./products/product.routes";
import { variantRouter } from "./variants/variant.routes";
import { stockRouter } from "./stock/stock.routes";
import { ordersAdminRouter } from "./orders/orders-admin.routes";
import { posSalesLogRouter } from "./pos-sales/pos-sales-log.routes";
import { dashboardRouter } from "./dashboards/dashboard.routes";
import { requireRole } from "../shared/auth/auth.middleware";

export const adminRouter = Router();
adminRouter.use(requireRole(["admin"]));   // protects everything under /admin, in one place

adminRouter.use("/staffs", staffRouter);
adminRouter.use("/categories", categoryRouter);
adminRouter.use("/products", productRouter);
adminRouter.use("/variants", variantRouter);
adminRouter.use("/stock", stockRouter);
adminRouter.use("/orders", ordersAdminRouter);
adminRouter.use("/pos-sales", posSalesLogRouter);
adminRouter.use("/dashboards", dashboardRouter);
```

```ts
// app.ts
import { adminRouter } from "./admin/admin.routes";

app.use("/api/v1/admin", adminRouter);
```

`app.ts` only ever mounts `/api/v1/admin` once. Everything else — `/staffs`, `/products`, `/variants/:id`, `/stock/:variantId/restock`, etc. — is composed by each module's own router knowing only its own slice of the path. Express concatenates the prefixes automatically as a request flows down through the nested `.use()` calls. One flat layer, no intermediate combining router needed beyond `admin.routes.ts` itself.

---

## Additions (October 2026)

- **Product membership discount switch.** `POST /api/v1/admin/products` and
  `PATCH /api/v1/admin/products/:id` accept `membershipDiscountEligible` (boolean, default `true`).
  When `false`, membership tier discounts never apply to that product on the Website or at the POS.
  Sales of the product still count toward membership spend.
- **POS discount audit.** `GET /api/v1/admin/pos-sales` and `/:id` expose `membershipDiscountWaived`,
  `membershipDiscountWaivedPercent`, `membershipDiscountWaivedAmount`,
  `membershipDiscountWaivedReason` and, on the detail, `customerProfile`.
- **Order emails.** Confirming a Website payment now sends one branded email containing both the
  confirmation and the itemised receipt (`web_order_confirmation`). The separate
  `web_payment_receipt` email is no longer sent. Templates live in
  `src/shared/email/email-templates.ts`.

- **Category image.** `POST /api/v1/admin/categories/:id/image` (multipart field `image`; PNG only,
  up to 8 MB) sets or replaces the storefront image for a category;
  `DELETE /api/v1/admin/categories/:id/image` removes it. The public `GET /api/v1/categories`
  returns `imageUrl` (null when none is set).


## Catalogue helpers and bulk import

- **Slugs:** `POST /admin/categories` and `POST /admin/products` accept a missing `slug`; it is generated from the name (lowercase, hyphens) with a number added when taken.
- **Same product name in different categories** is allowed. When a product's slug (sent or generated) is taken, `POST /admin/products` uses the slug plus the category slug (`classic-tee-kids`), then adds a number. The bulk import identifies a product by name **and** category, and gives it the same kind of slug; a photo folder for a shared name is named `Product name (Category)`.
- **Variants:** `sku` may be omitted and is then built from product, colour and size (`PROJECT-REQUIEM-ZIPUP-GRY-M`). Sizes are stored in capitals and colours in Title Case; common spellings map to one value (`Medium` -> `M`, `Gray` -> `Grey`). A second variant with the same colour and size on a product is refused with `409 VARIANT_ALREADY_EXISTS`.
- **Photos by colour:** `POST /admin/products/:id/images` accepts a `color` form field (must be a colour the product has) and `skipExisting=true` (skips files already imported for that colour, by file name). `PATCH /admin/products/:id/images/:imageId` with `{ "color": "Grey" | null }` relabels a photo. The public product response adds `media: [{ url, color }]`; `color: null` means a general photo.
- **Rename a colour:** `PATCH /admin/products/:id/colors` with `{ "from": "Gery", "to": "Grey" }` moves that product's variants and photos together.
- **Options:** `GET /admin/products/options` returns the standard size list and the colours already in use.

### Bulk import

The Admin app reads the Excel file and photo folders in the browser and sends rows as JSON.

```http
POST /api/v1/admin/imports/products/check     report only, saves nothing
POST /api/v1/admin/imports/products/apply     creates categories, products, variants in one transaction
POST /api/v1/admin/imports/products/:id/complete   records the photo upload result
GET  /api/v1/admin/imports/products           latest 20 runs
```

Body: `{ rows: [{ row, category, productName, description, colour, size, price, stock, status?, memberDiscount?, parentCategory?, sku? }], photos: [{ path, product, colour, file }], confirmedNew: ["colour:teal"] }`. The check response lists `errors` (block the import), `suggestions` (likely typos that must be answered), `warnings` and a `summary`. `apply` re-plans inside the transaction and refuses with `422 IMPORT_NOT_READY` while errors or unanswered suggestions remain. Existing products and variants are matched by name and by colour + size, so re-running never duplicates; an existing variant only has its price updated and its stock is never overwritten. Photos are then uploaded per product through the images endpoint with `skipExisting=true`. New products are always created as drafts, because their photos arrive after the transaction; each product in the `apply` reply carries `makeLive: true` when the file asked for `active`, and the Admin app sends those ids to `PATCH /admin/products/status` once the photos are in.

### Photos before going live

A product goes live only when it has a photo for every colour it is sold in: a photo of that colour, or a general ("All colours") photo. Products with only old URL photos (`images`, no photo rows) count those as general photos. Creating a product as `active`, or changing its status to `active`, without them returns `422 PRODUCT_PHOTOS_REQUIRED` naming the colours missing; bulk Make live skips it with the reason (`has no photos`, `has no photo for Red`). While a product is live, removing or recolouring a photo that would leave a colour without one returns `409 PRODUCT_PHOTOS_REQUIRED`; upload the new photo first, or move the product to draft. Adding a variant in a new colour to a live product is still allowed, so its photo can then be uploaded.


### PNG-only catalogue photos

Product photos (`POST /admin/products/:id/images`) and category photos (`POST /admin/categories/:id/image`) accept PNG only. The check is on the file's real contents, so a renamed JPEG is refused with `400 PNG_REQUIRED`. The bulk import check reports every non-PNG picture in the photos folder as an error. Payment QR images and customer payment proofs still accept JPEG, PNG and WebP. Photos stored before this rule are left as they are.


### Payment settings (QR)

```
GET   /api/v1/admin/payment-settings/qr-configurations               list QR images and history
POST  /api/v1/admin/payment-settings/qr-configurations               upload a QR (multipart field `qr`, JPEG/PNG/WebP, up to 4 MB)
POST  /api/v1/admin/payment-settings/qr-configurations/:id/activate  make this the one active QR
PATCH /api/v1/admin/payment-settings/qr-configurations/:id           edit provider/account details and the COD advance %
```

The active configuration is what Website checkout and the POS counter show. Each Website payment attempt snapshots the configuration it used, and COD orders snapshot its `codMerchandiseAdvancePercent`.

### Customers and birthdays

```
GET   /api/v1/admin/customers?search=&sort=&membershipTierId=|membershipStatus=none   directory with current-year spend
GET   /api/v1/admin/customers/birthdays?mode=today|upcoming                           AD and BS birthdays
GET   /api/v1/admin/customers/:id                                                     profile, membership years, history
PATCH /api/v1/admin/customers/:id                                                     correct profile details
```

Customer profiles are shared by the Website and POS (see `schema.md`, `customer_profiles`).

### Membership tiers

```
GET   /api/v1/admin/membership-tiers              list tiers
POST  /api/v1/admin/membership-tiers              create a tier
PATCH /api/v1/admin/membership-tiers/:id          edit; every change writes a new version and an audit row
GET   /api/v1/admin/membership-tiers/:id/history  versions and audit trail
```

### Sale campaigns (Offers)

```
GET    /api/v1/admin/sale-campaigns              all campaigns with status live|scheduled|paused|ended
POST   /api/v1/admin/sale-campaigns              create
PATCH  /api/v1/admin/sale-campaigns/:id          replace (send the full body)
POST   /api/v1/admin/sale-campaigns/:id/pause    prices go back to normal until resumed
POST   /api/v1/admin/sale-campaigns/:id/resume
POST   /api/v1/admin/sale-campaigns/:id/end      end now
DELETE /api/v1/admin/sale-campaigns/:id
PUT    /api/v1/admin/sale-campaigns/:id/banner   upload the banner photo (multipart `image`); sets `bannerStyle` to photo
DELETE /api/v1/admin/sale-campaigns/:id/banner
GET    /api/v1/admin/sale-campaigns/settings     { offersFirst }
PUT    /api/v1/admin/sale-campaigns/settings     { offersFirst }
```

Body: `name`, `headline` (or null), `percent` (1-90), `scope` (`all`, `categories`, `products`),
`productIds`, `categoryIds`, `startsAt`, `endsAt` (or null), `theme`, `showCountdown`, `appliesInStore`,
`stackWithMembership`. With scope `products`, `productIds` are the products on sale; with the other scopes
they are the products left out. For an "up to 70%" offer send scope `products` with `productPercents`
(`[{ productId, percent }]`, exactly one per chosen product); `percent` is then the limit no product may
pass. Leave `productPercents` out or empty to give every product `percent`.

- `variantPercents` (`[{ variantId, percent }]`, only together with `productPercents`) gives a colour or size
  another discount than its product; 0 keeps its normal price. A size added later follows its colour.
- `colors` (`{ background, accent }` as `#rrggbb`, or null) replaces the colours of `theme` on the banner.
- `bannerStyle` is `products` (the offer's products swipe past) or `photo`. `copyBannerFrom` (create only) is
  the id of an offer whose banner photo the new one takes over.
- `offersFirst` (on by default): while an offer runs, the website's `featured` order lists the biggest
  discounts first. The shop's own order is not changed and returns when the offer ends.

Orders and receipts keep their own copy of the price and sale name, so
changing or deleting a campaign never changes past sales.

### Courier booking (Nepal Can Move)

```
POST /api/v1/admin/orders/:id/shipment/ncm
```

Body (all optional): `pickupBranch`, `destinationBranch`, `deliveryType` (`Door2Door`, `Branch2Door`, `Branch2Branch`, `Door2Branch`), `packageDescription`, `weightGrams`, `collectionAmount`. Defaults come from the order: the destination is the order's `shippingBranch` and the delivery type is the one the customer picked at checkout (`shippingDeliveryType`, home delivery or branch collection). For COD orders the collection amount is always the order's `codCollectionAmount`. Requires `NCM_API_TOKEN`. The order must be `packed`, or `shipped` without a booking (marked by hand). NCM's vendor reference is the last part of the order number (`86CC97D9F1`), because NCM rejects longer ones. An order has one shipment row: a `failed` booking can be retried with the same call, and the reason is in `bookingError`.

```
POST /api/v1/admin/orders/:id/shipment/ncm/sync        read the parcel's status from NCM now
POST /api/v1/admin/orders/:id/shipment/ncm/release     the parcel was cancelled at NCM: back to packed
POST /api/v1/admin/orders/:id/shipment/ncm/link        { carrierOrderId } the parcel was booked by hand in the NCM portal
```

**Booked by hand in the NCM portal.** `link` takes the NCM order ID (numbers only) of a parcel staff booked in the
portal instead of here. The backend reads that order from NCM first (`GET /api/v1/order`), so a mistyped ID is refused
with `422 NCM_ORDER_NOT_FOUND`, and an ID already on another order with `409 NCM_ORDER_ALREADY_LINKED`. Confirmed,
packed and shipped-by-hand orders can be linked; the order becomes `shipped` and the shipment `booked` with
`linkedByHand: true`. From then on it is tracked like a booking made here: webhooks, the 30-minute check, delivered,
returned, courier cash and alerts. `collectionAmount` and `carrierCharge` are what NCM's order says; when NCM's cash
to collect differs from what the order expects, the answer carries a `warning` next to `data`. Removing the booking
(`release`) and booking from here afterwards clears `linkedByHand`.

NCM calls `POST /api/v1/integrations/ncm/webhook/<NCM_WEBHOOK_SECRET>` on status changes. The webhook only triggers a check: the backend then reads the parcel's full history from NCM, because NCM reports "Delivered" both for a delivery and for a return that reached the store. Parcels still travelling are also checked every 30 minutes, since NCM does not retry failed webhooks. `shipment_events` mirrors NCM's history. Outcomes:

| NCM history | Order |
|---|---|
| `Delivered` after a delivery attempt | `delivered`, customer emailed, cash on delivery counted as received |
| `Returned to Warehouse` | no change: a failed attempt, NCM tries again |
| `Sent to Vendor` / `RETURN <branch>`, then `Delivered` | `cancelled`, stock restored, COD refund allowed |
| `Cancelled`, in the history or on NCM's order details | back to `packed`; can be booked again or refunded |

NCM can cancel a parcel without adding it to the history, so each check also reads the order details (`GET /api/v1/order`). If NCM's API says nothing at all, an Admin uses `release` after checking the NCM portal. It changes only our side and cancels nothing at NCM.

### PR parcels

A PR giveaway sent by courier from the POS is an order with `posSale` set. It uses the same packing, booking, tracking and
return steps as a website order, with these differences:

- It is free: no payment row, never counted as a sale, and the courier always collects Rs 0.
- No customer emails are sent. The Admin panel offers a ready message with the tracking number instead.
- `PATCH /admin/orders/:id/delivery` (`name, phone, address, branch, deliveryType`) corrects the receiver until the parcel
  is booked; afterwards it answers `409 PR_PARCEL_ALREADY_SENT`. A website order answers `NOT_A_PR_ORDER`.
- Status `cancelled` is allowed from `confirmed` or `packed` and puts the stock back.

### Delivery prices

Since December 2026 NCM's rate calculator answers 401 without the vendor token, so `NCM_API_TOKEN` is needed for
delivery prices at checkout too, not only for booking. A failed price is logged as `NCM delivery rate failed`.

## Website photos

The storefront's fixed photos (lookbook, story, Instagram grid, sale banners,
sign-in photo, video stills, link preview). Slots are listed in
`src/shared/site-images/site-image.service.ts`.

* `GET /api/v1/admin/site-images` — replaced photos as `{ slot: url }`
* `PUT /api/v1/admin/site-images/:slot` — multipart `image` (JPEG, PNG or WebP, up to 8 MB)
* `DELETE /api/v1/admin/site-images/:slot` — back to the built-in photo

## Website text

The wording an Admin can change on the storefront (top bar, opening banner,
delivery strip, section headings, paragraphs, footer). The list, with where each
text shows, its original wording and its limits, is in
`src/shared/site-text/site-text.catalog.ts`. The website keeps its own copy of the
original wording (`frontend/web/src/lib/site-text.ts`) and shows it when nothing
was changed, so change both together. Changed texts are stored in `site_settings`
under `text:<key>`; no migration.

* `GET /api/v1/admin/site-texts` — every text: `key`, `group`, `label`, `where`, `fallback`, `maxLength`, `maxLines`, `value` (`null` when unchanged)
* `PUT /api/v1/admin/site-texts/:key` — `{ "value": "..." }`; tidied and checked against the limits. Saving the original wording removes the change
* `DELETE /api/v1/admin/site-texts/:key` — back to the original wording

## Seasonal theme

* `GET /api/v1/admin/site-theme` — `{ theme }`, `null` when none is on
* `PUT /api/v1/admin/site-theme` — `{ "theme": "winter" | "christmas" | "dashain" | "tihar" | "holi" | "new-year" | null }`
Storefront videos (slots `home-hero-video`, `home-film-preview-video`,
`home-film-video`) accept MOV, MP4 or WebM up to 500 MB. They are uploaded in
pieces, then converted in the background to muted H.264 MP4 (HDR is tone-mapped
to SDR) with the `ffmpeg-static` binary, or `FFMPEG_PATH` if set:

* `POST /api/v1/admin/site-images/:slot/video-uploads` — `{ size }`, returns `{ id, chunkSize }`
* `PUT /api/v1/admin/site-images/video-uploads/:id/chunks/:index` — `application/octet-stream`, in order from 0
* `POST /api/v1/admin/site-images/video-uploads/:id/finish` — starts the conversion
* `GET /api/v1/admin/site-images/video-uploads/:id` — `{ status: uploading | processing | done | failed, error?, url? }`

Upload state is held in memory, so it assumes one API instance. `PUT /:slot`
still accepts an MP4 or WebM up to 50 MB as-is.

### Smaller photo copies

Every product, category and website photo stored in R2 gets WebP copies 160,
640 and 1400px wide, named `<original-name>.w<width>.webp` beside the original.
They are made in the background after an upload, and on server start for any
photo that does not have them yet. The frontends derive these URLs themselves
and fall back to the original. Payment QR codes and payment proofs are excluded.

`GET /api/v1/admin/products?photos=missing` lists only products with no photos.

## Purchasing (warehouse)

`src/admin/purchasing/`, mounted at `/api/v1/admin/purchasing`. Admin only. Stock changes go through `shared/inventory` inside one transaction with the record that causes them.

```
GET    /overview                      year's purchases by month, on order, owed, late orders, supplier scorecard
GET    /catalog?search=               products with their live variants and last unit cost paid (order picker)
GET    /suppliers                     with orders, billed, paid, balance
POST   /suppliers  PUT|DELETE /suppliers/:id   (delete only without history; otherwise set isActive=false)
GET    /suppliers/:id
GET    /orders?status=open|draft|…&supplierId=&search=&page=&limit=
POST   /orders                        { supplierId, orderDate, expectedDate?, freightCost, dutyCost, otherCost, items[{variantId, orderedQty, unitCost?}], place? }  unitCost left out or null = not known yet
GET    /orders/:id   PUT /orders/:id  (not when closed/cancelled; lines with deliveries cannot be removed)
DELETE /orders/:id                    untouched drafts only
POST   /orders/:id/place | /close {reason} | /reopen | /cancel (cancel only with no deliveries)
POST   /orders/:id/receipts           { receivedAt?, deliveryReference?, lines[{purchaseOrderItemId, acceptedQty, rejectedQty, rejectReason?}], allowOverReceipt? }
POST   /receipts/:id/void {reason}    409 if the units were sold or its rejects were already returned
GET    /returns?resolution=&supplierId=
POST   /returns                       { supplierId, purchaseOrderId?, source: rejected|stock, reason, lines[{purchaseOrderItemId | variantId, qty, unitCost?}] }
PATCH  /returns/:id/resolution        { resolution, resolutionNote? }
POST   /returns/:id/cancel            pending returns only; stock returns go back into stock
GET    /payments?supplierId=   POST /payments   DELETE /payments/:id
```

Accepting more than the supplier still owes returns `422 OVER_RECEIPT` unless `allowOverReceipt` is true.

## PR giveaways and manual discounts (December 2026)

- `GET /admin/dashboards/sales` leaves PR giveaways out of `totalSales`, `saleCount`, `unitsSold` and best sellers, and adds
  `prGiveaways {sales, units, value, parcels, deliveryFee}` (value at selling price; cancelled parcels are left out) and `discounts {manualSales, manualOrders, manual, member}`.
  `manual` is POS sales and social orders together; `manualSales` and `manualOrders` say how many of each.
- `GET /admin/dashboards/stock-value` answers `{value, units, live:{units,value,variants}, draft:{...}}`.
- `GET /admin/pos-sales?kind=pr|discount` lists PR giveaways or sales with a manual discount.
- Stock taken out by a giveaway is logged with reason `pr_giveaway`.

### Changing a saved discount (January 2027)

For a discount that was forgotten or wrong, on any online order (website or social) or counter sale, also an old one:

```
POST  /api/v1/admin/orders/:id/discount/preview      { discount, paid? }
PATCH /api/v1/admin/orders/:id/discount              { discount, paid?, reason, expectedTotal, moneyConfirmed? }
POST  /api/v1/admin/pos-sales/:id/discount/preview   the same for a counter sale
PATCH /api/v1/admin/pos-sales/:id/discount
```

- `discount` is `{ percent }` or `{ amount }`, or `null` to remove it. It replaces the old one and comes off the products after any
  offer and member discount, never off delivery. `422 DISCOUNT_TOO_LARGE` above the price of the products.
- The preview answers `goods`, `before` and `after` (`percent, amount, total, paid, rest`), `canSplit`, `needsConfirmation`, `courierTold`.
  For an order `paid` is what the customer paid the store and `rest` what the courier collects; for a counter sale they are cash and QR.
- Cash on delivery: the money already paid stays and the courier collects the difference. Paid in full by QR: the payment follows the new
  total. Split counter sale: cash changes first. `paid` overrides this. Whatever an undelivered order still lacks is collected by the
  courier (it becomes `cod`); a delivered or pickup order paid by QR must be paid in full (`422 PAYMENT_INCOMPLETE`).
- When money that already changed hands is recorded differently, `moneyConfirmed: true` is needed (`409 MONEY_NOT_CONFIRMED`): the
  customer really paid that, or got the difference back. No refund task is made.
- An unpaid website order asks for the new amount. With a screenshot waiting, review it first (`409 PAYMENT_AWAITING_REVIEW`).
- A parcel already booked: NCM has no call to change its cash, so `courierTold` says what NCM was told. Change it in the NCM portal, or ask NCM's staff in a comment (the order page opens a ready-written one); every
  courier status check, by hand or periodic, reads the new amount back into `shipment.collectionAmount`. When the parcel was delivered with the
  old amount, the order page says so, and the discount dialog records what was given back (`paid`).
- Refused (`409 DISCOUNT_NOT_ALLOWED`): cancelled orders and PR giveaways. `409 PRICES_CHANGED` when the total is not `expectedTotal`.
- Membership spend and tier of the year it counted in are corrected. Dashboards and reports of the original day change too. Stock does
  not move and no email is sent. Every change is kept in `discount_changes` and returned as `discountChanges` on the detail.

## Past sales and unknown customers (December 2026)

```
POST  /api/v1/admin/pos-sales/past/preview   total, stock effect, problems and warnings; saves nothing
POST  /api/v1/admin/pos-sales/past           record an in-store sale of an earlier time
PATCH /api/v1/admin/pos-sales/:id/customer   add the customer to a sale made without one (see pos.md)
POST  /api/v1/admin/customers                register a customer
GET   /api/v1/admin/pos-sales?customer=unknown&entry=past
```

Body of a past sale: `date` (YYYY-MM-DD) and `time` (HH:mm) on the shop's clock, `items` (`variantId`, `qty`, optional
`price` really charged per unit), `paymentMethod` + `split`, `requestId`, `expectedTotal`, and optionally `customerProfileId`
(or `walkInName` / `walkInPhone`), `applyMembershipDiscount`, `soldById`, `reduceStock` (default true), `note`, `confirmed`.

- `createdAt` is the time of the sale, so dashboards and reports count it on that day. `recordedAt`, `recordedByName` and
  `recordedNote` say when and by whom it was entered.
- Prices are those of offers live at that time. A typed `price` is final (no member discount on it) and needs a `note`.
- Stock is taken now and never goes below zero (`409 INSUFFICIENT_STOCK`). With `reduceStock: false` only the sale is
  recorded, for items already taken out by a hand correction.
- Refused: a future time, a sale over five years old, a split that does not add up, a total other than `expectedTotal`.
- Warnings must be sent back in `confirmed`, or the answer is `409 PAST_SALE_NEEDS_CONFIRMATION`: `STOCK_COUNTED_LATER`
  (stock corrected or first entered after the sale), `POSSIBLE_DUPLICATE` (same items already sold that day), `OLD_DATE`
  (over 30 days).
- The same `requestId` returns the sale already saved. No receipt email is sent.

## Returns and replacements (January 2027)

An Admin refunds or replaces some items of a delivered order or a counter sale. Code in `src/admin/returns/`, rules shared
with orders in `src/shared/orders/returns.ts`.

```
GET  /api/v1/admin/returns?view=open|all            open: money or an item is still awaited, or the replacement came back
GET  /api/v1/admin/returns/summary                  { open }
GET  /api/v1/admin/returns/source?orderId=|posSaleId=   the items that can still be returned, and what was paid for each
POST /api/v1/admin/returns/preview                  who pays how much; saves nothing
POST /api/v1/admin/returns                          save it (requestId makes a repeat safe, expectedBalance stops a changed price)
GET  /api/v1/admin/returns/:id
POST /api/v1/admin/returns/:id/settle               { method: cash|qr, note? } the customer paid, or got the money back
POST /api/v1/admin/returns/:id/unsettle             take that back
POST /api/v1/admin/returns/:id/items/:itemId/place  { place: good|damaged|missing|awaiting, qty? } where the old item is
POST /api/v1/admin/returns/:id/cancel               undo it, until the replacement leaves the store
```

- `balance` = new items + delivery the customer pays - what was paid for the old items - `courierRefund`. Above 0 the
  customer pays it, below 0 the store returns it. What was paid for an item is after every discount.
- Another size or colour of a returned product costs what the old piece did, whatever its price is today.
- A replacement is a new order (`RPL-...`), packed and sent like any other: Nepal Can Move, self pickup / own rider, or
  handed over at once (`HandedOver`). Nepal Can Move's own exchange service is not used. The original bill never changes.
- The customer pays first (`409 REPLACEMENT_NOT_PAID` on booking, shipping and handing over), unless the courier collects it.
- Money changes hands outside the system; an Admin marks it. Nobody is messaged.
- Only `good` pieces go back into stock. For a wrong or missing item, the billed item is the one returned.
- A replacement the customer refuses comes back into stock through the courier's return. The Admin then cancels the return
  and chooses again. A replacement the customer has is returned from its own order.
- Free PR items, undelivered orders and orders with a refund cannot be returned. There is no time limit.
- After a return the discount of that purchase can no longer change, and a replacement is cancelled only through its return.
- Sales, reports and the yearly membership spend go down by the old items and up by the new ones. Sales count this on the day
  the return was made, membership in the year of the first purchase. A replacement is never counted as an extra order.
  Delivery the store pays is listed in the report but not taken off the profit.

## Order status rules

`GET /orders/:id` returns `nextStatuses`: the moves staff can make right now (`src/shared/orders/order-state.ts`).

- `409 PAYMENT_AWAITING_REVIEW`: an order cannot be cancelled while a payment screenshot waits for review.
- `409 COURIER_CONFIRMS_DELIVERY`: a parcel booked with NCM is marked delivered only by NCM, so that a return still restocks.
- `403 ORIGIN_NOT_ALLOWED`: a write sent by a browser from a site that is not in `CORS_ORIGINS`.
