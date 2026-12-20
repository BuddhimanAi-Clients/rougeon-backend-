# ROGUEON — Plans

Planned work, not built yet. When a plan is built, remove it from here and
describe the feature in the other docs.

---

## Social orders (Instagram, Facebook, TikTok, WhatsApp, phone)

**Status:** approved idea, not started (2026-12-20)
**Branch when built:** `feature/social-orders` (backend + admin)

### Problem

Many customers order through Instagram comments and DMs. The owner gets their
name, phone and address in the DM, then has to go to the Nepal Can Move portal
and book the parcel by hand. Those orders never reach our system, so stock,
reports and tracking miss them.

### Idea

The admin types the customer's details into our Admin panel and creates the
order there. After that it goes through the same flow as a website order:
confirm → pack → book with Nepal Can Move → tracking → delivered.

### Where

**Admin panel only** for now (Orders page). Orders, payment checks and NCM
booking already live there. POS can get the same form later if cashiers need it.

### What the admin sees

Admin → Orders → **New social order**:

1. **Source:** Instagram / Facebook / TikTok / WhatsApp / Phone / Other, plus the
   customer's handle (optional).
2. **Products:** search, pick size and colour, qty. Shows stock and the current
   price (running sales included, same as the website).
3. **Customer:** name, phone, full address, city, NCM branch (dropdown), email
   (optional; if given, the confirmation email is sent).
4. **Delivery:** home delivery or branch pickup. Shipping fee is filled in
   automatically from NCM, same as website checkout.
5. **Payment:**
   - **Cash on delivery:** the courier collects it.
   - **Already paid:** the customer sent a QR/bank screenshot in the DM.
6. **Create order:** the order is created as `confirmed`, and stock is taken
   right away so the last piece can't be sold twice.
7. **Create and book now:** one click that creates the order, marks it packed and
   books it with NCM.

After that it's a normal order: NCM tracking and webhooks, cancel/refund,
reports. The Orders list shows an **Instagram** (etc.) label, with a filter.

### Reuse, don't rewrite

No new courier logic. Use what already works:

| Need | Existing code |
|---|---|
| Delivery fee | `quoteDelivery` (`src/shared/shipping/`), as in `src/web/checkout/checkout.service.ts` |
| Prices and sales | `getActiveSales` + `priceVariant`, as in checkout |
| Stock change | `changeInventory` (stock log reason: the social order number) |
| NCM booking, sync, release | `POST /api/v1/admin/orders/:id/shipment/ncm` logic in `src/shared/shipping/shipping.service.ts` |
| COD amounts | same advance / `codCollectionAmount` maths as checkout |

### Changes

**Database (`prisma/schema.prisma`)**
- `Order.source`: new enum `OrderSource` (`website` default, `instagram`,
  `facebook`, `tiktok`, `whatsapp`, `phone`, `other`)
- `Order.sourceHandle` (e.g. Instagram username), `Order.createdByStaffId`,
  `Order.staffNote`
- Migration; existing orders become `website`

**Backend**
- `POST /api/v1/admin/orders`: create a social order (admin only, zod-validated)
- Optional `bookNow: true`: after creating, mark packed and call the existing NCM
  booking. If booking fails, the order still exists and the error shows in
  `bookingError`, so it can be retried with the normal button.
- `GET /api/v1/admin/orders?source=instagram` filter
- Launch reset keeps working (orders are already wiped)
- Docs: `backend/docs/admin.md`, `flow.md`, `schema.md`

**Admin panel (`frontend/admin`)**
- **New social order** button + form page on Orders
- Source label + filter in the Orders list; source/handle on the order page

**Tests**
- Integration tests: creates order, prices match website, stock goes down,
  COD amounts, rejects out-of-stock, `bookNow` calls the existing booking
  function (NCM mocked, no real bookings).

### Later phases (optional)

- **Phase 2: Paste DM.** Paste the customer's message ("Ram, 98XXXXXXXX,
  Baneshwor Kathmandu"); the form fills name/phone/address for the admin to check.
- **Phase 3: Instagram connection.** A comment or DM creates a draft order
  automatically. Needs a Meta Business app and Meta's app review (weeks), so later.
- **POS form:** the same form in POS if cashiers need it.
