# ROGUEON — Database Schema

All tables live in one shared PostgreSQL database used by the Website, POS, and Admin. `stockQty` on `product_variants` is the single source of truth for stock. It changes only through the shared inventory functions in `src/shared/inventory/`, and every change is logged in `inventory_logs`.

`prisma/schema.prisma` is authoritative. This document explains it; when they disagree, the Prisma schema wins and this file should be updated. Money is `Decimal(12,2)` and percentages are `Decimal(5,2)` throughout.

This supersedes the original PRD schema in the ways noted in the last section. The main differences: `users` + `staff` merged into one Better Auth `User` table, guest orders store their delivery details inline, payments follow an Admin-managed QR + manual-verification flow, and there are customer-membership, courier, and email-outbox tables.

---

## Enums

| Enum | Values |
|---|---|
| `UserRole` | `customer`, `cashier`, `admin` |
| `ProductStatus` | `draft`, `active`, `archived` |
| `InventoryReason` | `web_order`, `pos_sale`, `restock`, `adjustment`, `initial_stock`, `purchase_receipt`, `supplier_return`, `pr_giveaway` |
| `PosManualDiscountKind` | `discount`, `pr` |
| `InventorySource` | `website`, `pos`, `admin` |
| `OrderStatus` | `pending`, `confirmed`, `packed`, `shipped`, `delivered`, `cancelled` |
| `WebPaymentMethod` | `qr`, `cod` |
| `OrderPaymentStatus` | `unpaid`, `paid`, `failed` |
| `PaymentStatus` | `awaiting_proof`, `pending_verification`, `success`, `failed` |
| `PosPaymentMethod` | `cash`, `qr`, `split` |
| `RefundStatus` | `pending`, `completed` (refunds are completed manually by staff) |
| `ReturnReason` | `wrong_size`, `other_product`, `not_wanted`, `damaged`, `wrong_item`, `missing_item`, `other` |
| `ReturnFault` | `customer`, `store` |
| `ReturnMoneyMethod` | `cash`, `qr` |
| `PaymentQrConfigurationEventType` | `activated`, `deactivated` |
| `PreferredCalendar` | `AD`, `BS` (Bikram Sambat, for birthdays) |
| `CustomerProfileState` | `active`, `legacy_unlinked`, `reconciliation_required` |
| `MembershipSignupStatus` | `pending_verification`, `linked`, `conflict` |
| `MembershipAccrualSource` | `pos_sale`, `web_order` |
| `EmailOutboxStatus` | `pending`, `queued`, `sending`, `sent`, `failed`, `expired` |
| `EmailKind` | `auth_verification`, `auth_password_reset`, `pos_receipt`, `web_order_confirmation`, `web_payment_receipt` (no longer sent), `web_delivery_receipt` |
| `ShipmentCarrier` | `nepal_can_move` |
| `ShipmentBookingStatus` | `pending`, `booked`, `failed` |
| `SaleScope` | `all`, `categories`, `products` |
| `SaleTheme` | `classic`, `midnight`, `festive`, `dashain` (website colours only) |

---

## Auth Tables (Better Auth)

### User (`users`)
*(merges the original PRD's `users` + `staff` tables)*
Every person who can log in — customer, cashier, or admin — differentiated by `role`.

| Field | Type | Notes |
|---|---|---|
| id | PK (cuid) | |
| name | string | |
| email | string, unique | login identifier for everyone |
| emailVerified | boolean | Better Auth field |
| image | string, nullable | Better Auth profile-image field |
| phone | string, nullable | mainly relevant for customers |
| pendingMembershipProfile | string, nullable | membership details captured at sign-up, applied after email verification |
| role | enum `UserRole` | defaults to `customer`; never accepted from the client |
| isActive | boolean | account access state, defaults to `true` |
| createdAt / updatedAt | datetime | |

### Account (`accounts`)
Holds the password hash, separate from `User` so other login methods could be added later. Unique on `(providerId, accountId)`.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| userId | FK → User.id | cascade delete |
| accountId | string | user ID for credential accounts |
| providerId | string | `"credential"` for email/password |
| password | string, nullable | hashed |
| accessToken, refreshToken, idToken, accessTokenExpiresAt, refreshTokenExpiresAt, scope | nullable | reserved for future providers |
| createdAt / updatedAt | datetime | |

### Session (`sessions`)

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| userId | FK → User.id | cascade delete |
| token | string, unique | |
| expiresAt | datetime | |
| ipAddress, userAgent | string, nullable | |
| createdAt / updatedAt | datetime | |

### Verification (`verifications`)
Temporary tokens for email verification and password reset.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| identifier | string, indexed | typically the email |
| value | text | the token |
| expiresAt | datetime | |
| createdAt / updatedAt | datetime | |

---

## Customer and Membership Tables

### addresses
Saved delivery addresses — **logged-in users only**. Guests never get a row here; their delivery details are stored on the order.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| userId | FK → User.id | required, cascade delete |
| label | string | e.g. Home, Office |
| fullAddress | text | |
| city | string | |
| ncmBranch | string, nullable | Nepal Can Move delivery area; must match a branch name |
| phone | string | contact number for delivery |
| isDefault | boolean | |

### customer_profiles
One profile per real customer, shared by the Website and POS. A POS walk-in can have a profile without a `User`; a Website account links to at most one profile. Phone and email are stored normalized and are each unique.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| userId | FK → User.id, nullable, unique | linked Website account, if any |
| fullName | string | |
| normalizedPhone | string, nullable, unique | |
| normalizedEmail | string, nullable, unique | |
| birthDate | date, nullable | |
| preferredCalendar | enum `PreferredCalendar`, nullable | how the customer gave their birthday |
| bsBirthMonth, bsBirthDay | int, nullable | BS birthday, used by the birthday lists |
| state | enum `CustomerProfileState` | defaults to `active` |
| createdAt / updatedAt | datetime | |

### membership_signup_claims
Membership details submitted by a Website user before their email is verified. On verification the claim is linked to a `customer_profiles` row, or marked `conflict` when the phone/email already belongs to another profile.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| userId | FK → User.id, unique | |
| fullName, normalizedPhone, normalizedEmail | string | |
| birthDate | date | |
| preferredCalendar | enum | |
| bsBirthMonth, bsBirthDay | int, nullable | |
| status | enum `MembershipSignupStatus` | defaults to `pending_verification` |
| conflictReason | string, nullable | |
| createdAt / updatedAt | datetime | |

### membership_tiers
Admin-managed tiers. A customer's tier for a year is decided by eligible net spend reaching `threshold`.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| name | string, unique | |
| threshold | decimal | yearly spend needed |
| discountPercent | decimal(5,2) | applied per line on discount-eligible products |
| benefits | text | |
| birthdayGiftDescription | text | |
| rank | int, unique | ordering of tiers |
| isActive | boolean | |
| createdAt / updatedAt | datetime | |

### membership_tier_versions
Immutable snapshot taken on every tier change, so a customer's year keeps the terms they qualified under. Unique on `(tierId, version)`. Same fields as `membership_tiers` plus `tierId` and `version`.

### membership_tier_audits
Who changed a tier and how: `tierId`, `actorId` (nullable FK → User), `action`, `before` / `after` JSON, `createdAt`.

### customer_membership_years
One row per customer per year. Unique on `(customerProfileId, year)`.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| customerProfileId | FK → customer_profiles.id | |
| year | int | |
| eligibleNetSpend | decimal | running total for the year |
| activeTierId | string, nullable | |
| activeTierVersionId | FK → membership_tier_versions.id, nullable | |
| activatedAt | datetime, nullable | |
| createdAt / updatedAt | datetime | |

### membership_accruals
One row per sale or order that added to a customer's yearly spend. `posSaleId` and `orderId` are each unique, so a sale can never accrue twice.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| customerProfileId | FK | |
| membershipYearId | FK → customer_membership_years.id | |
| source | enum `MembershipAccrualSource` | |
| posSaleId | FK → pos_sales.id, nullable, unique | |
| orderId | FK → orders.id, nullable, unique | |
| netMerchandiseAmount | decimal | |
| tierBeforeSnapshot, tierAfterSnapshot | JSON, nullable | |
| createdAt | datetime | |

---

## Catalog Tables

### categories
Nested product categories, self-referencing.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| name | string | |
| slug | string, unique | generated from the name when not supplied |
| parentId | FK → categories.id, nullable | set null when the parent is deleted |
| imageUrl | string, nullable | storefront category photo (PNG), managed by Admin |
| imageObjectKey | string, nullable, unique | R2 object key for that photo |

### products
One row per product concept — price and stock live on variants.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| categoryId | FK → categories.id | restrict delete |
| name | string | |
| slug | string, unique | generated from the name when not supplied |
| description | text | |
| images | JSON | legacy list of image URLs; new photos live in `product_images` |
| status | enum `ProductStatus` | |
| membershipDiscountEligible | boolean | default `true`; when `false`, tier discounts never apply (Website and POS) |
| createdAt | datetime | |

### product_images
Product photos stored in Cloudflare R2. Unique on `(productId, sortOrder)`.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| productId | FK → products.id | cascade delete |
| objectKey | string, nullable, unique | R2 object key |
| publicUrl | string | |
| detectedMimeType | string, nullable | checked from file contents; new uploads must be PNG |
| byteSize | int, nullable | |
| sortOrder | int | |
| color | string, nullable | variant colour the photo shows; null = suits every colour |
| sourceName | string, nullable | original file name, so a re-run import skips it |
| isLegacy | boolean | migrated from `products.images` |
| createdAt | datetime | |

### product_imports
Audit trail of bulk imports run from Admin: `actorId` (nullable FK → User), `summary` JSON, `createdAt`, `completedAt` (set once photo uploads finish).

### product_variants

`archivedAt` (nullable timestamp): set when Admin removes the variant. Removed variants are not sellable or listed, but keep their stock and history.

The sellable unit — one row per size/colour combination of a product.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| productId | FK → products.id | cascade delete |
| sku | string, unique | generated from product, colour and size when not supplied |
| size | string | stored in capitals (`M`, `XL`) |
| color | string | stored in Title Case (`Grey`) |
| price | decimal | |
| stockQty | integer | single source of truth for stock |

### inventory_logs
Insert-only audit trail of every stock change.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| variantId | FK → product_variants.id | |
| changeQty | integer | positive (stock in) or negative (stock out) |
| reason | enum `InventoryReason` | |
| source | enum `InventorySource` | |
| referenceId | string, indexed | related order, sale or admin action |
| createdAt | datetime | |

---

### sale_campaigns
One row per sale (Black Friday, Christmas, ...). `product_variants.price` is never edited by a sale: the
sale price is worked out on every read from the campaigns that are live at that moment, so prices go back
by themselves when a sale ends or is paused.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| name | string | shown to customers |
| headline | string, nullable | short message on the website banner |
| percent | integer | 1 to 90; the limit when the products have their own percentages |
| scope | `SaleScope` | what is on sale |
| startsAt | datetime | |
| endsAt | datetime, nullable | null = until ended by an admin |
| isPaused | boolean | |
| appliesInStore | boolean | default `true`; `false` = website only |
| stackWithMembership | boolean | default `false`; `true` adds the member discount on top of the sale price |
| showCountdown | boolean | default `true` |
| theme | `SaleTheme` | |
| bannerColor, bannerAccent | string, nullable | the admin's own banner colours; null = those of the theme |
| bannerStyle | `SaleBannerStyle` | `products` (default) or `photo` |
| bannerImageUrl, bannerImageKey | string, nullable | uploaded banner photo; null = the theme's photo |
| categories | many-to-many | for scope `categories`; subcategories are included |
| products | many-to-many | scope `products`: the products on sale; other scopes: the products left out |
| productPercents | `sale_campaign_percents` | scope `products` only: one row per product (`campaignId`, `productId`, `percent`) when discounts differ; empty = all get `percent` |
| variantPercents | `sale_campaign_variant_percents` | a colour or size with another discount than its product (`campaignId`, `variantId`, `percent`); 0 = normal price |
| createdAt, updatedAt | datetime | |

Rules: sale prices are whole rupees, rounded down; when several sales cover a product the biggest
percentage wins and they never add up. The price in the bag is always that of the biggest sale. A member
whose tier would pay less through another sale that covers the item (for example a smaller sale that combines
with membership against a bigger one that does not) gets the difference as extra member discount at checkout
and at the till; the bag subtotal does not change.

---

## Cart & Wishlist Tables (website)

### carts
Exactly one owner: a logged-in user **or** a guest session, never both or neither. `userId` and `sessionId` are each unique.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| userId | FK → User.id, nullable, unique | |
| sessionId | string, nullable, unique | hash of the guest-session cookie |
| createdAt | datetime | |

### cart_items
Unique on `(cartId, variantId)`.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| cartId | FK → carts.id | cascade delete |
| variantId | FK → product_variants.id | |
| qty | integer | |

### wishlist_items
Logged-in only. Unique on `(userId, variantId)`.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| userId | FK → User.id | |
| variantId | FK → product_variants.id | |
| createdAt | datetime | |

---

## Order Tables (website)

### orders
Website orders — guest or logged-in — social orders typed in by an Admin, and PR giveaways sent by courier. Delivery details, prices, discounts and fees are snapshotted at checkout.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| orderNumber | string, unique | shown to the customer |
| userId | FK → User.id, nullable | null for guest orders |
| customerProfileId | FK → customer_profiles.id, nullable | used for membership discount and accrual |
| guestSessionId | string, nullable, indexed | guest-cookie hash; lets the same browser view the order and upload proof |
| status | enum `OrderStatus` | |
| subtotal | decimal | |
| shippingFee | decimal | total delivery charged (`shippingDeliveryFee + shippingPickupFee`) |
| shippingDeliveryFee | decimal | courier rate part |
| shippingPickupFee | decimal | store collection charge part (`NCM_PICKUP_FEE`) |
| shippingBranch | string, nullable | NCM delivery area chosen at checkout |
| shippingDeliveryType | string | `Door2Door` (home delivery, default) `Door2Branch` (customer collects from the courier branch) or `SelfPickup` (social orders: collected at the store, no courier or fee) |
| total | decimal | |
| advancePaymentAmount | decimal | amount paid by QR up front (whole total for QR orders, the advance for COD) |
| codCollectionAmount | decimal | amount the courier collects on delivery (COD) |
| codMerchandiseAdvancePercent | decimal(5,2) | COD advance % snapshotted from the active QR configuration |
| merchandiseDiscount | decimal | membership discount applied |
| membershipDiscountPercent | decimal(5,2) | |
| membershipTierSnapshot | JSON, nullable | tier terms used |
| manualDiscountPercent, manualDiscountAmount | decimal | given by hand by an Admin, with a social order or later on any online order; off the products after offers and member discount; 0 otherwise |
| manualDiscountReason | text, nullable | why; for the team only |
| paymentMethod | enum `WebPaymentMethod` | `qr` or `cod` |
| paymentStatus | enum `OrderPaymentStatus` | summary kept in sync with the latest `payments` row |
| refundStatus, refundAmount, refundReason, refundRequestedAt, refundCompletedAt, refundReference | nullable | manual refund tracking |
| shippingAddressId | FK → addresses.id, nullable | saved address chosen by a logged-in user |
| guestName, guestEmail, guestPhone, guestFullAddress, guestCity | nullable | delivery snapshot (filled for both guest and logged-in checkout) |
| trackingRef | string, nullable | courier tracking reference |
| posSaleId | FK → pos_sales.id, nullable, unique | set on a PR giveaway sent by courier; the stock left with that sale, and the order is free |
| source | enum `OrderSource`, indexed | `website` (default), `instagram`, `facebook`, `tiktok`, `whatsapp`, `phone`, `other` |
| sourceHandle | string, nullable | the customer's username where a social order was agreed |
| staffNote | text, nullable | note for the team on a social order |
| createdByStaffId | FK → User.id, nullable | Admin who typed in a social order |
| requestId | string, nullable, unique | sent by the Admin form so a repeated request makes one order |
| codReceivedAt | datetime, nullable | when the courier's cash reached the store; empty while the courier has it |
| codReceivedByStaffId | FK → User.id, nullable | Admin who ticked it off |
| createdAt | datetime | |

### order_items
Product display details and price are snapshotted. Unique on `(orderId, variantId)`.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| orderId | FK → orders.id | cascade delete |
| variantId | FK → product_variants.id | |
| productName, productImageUrl, variantSku, variantSize, variantColor | snapshot | |
| qty | integer | |
| price | decimal | unit price at checkout (the sale price when on sale) |
| originalPrice | decimal, nullable | normal unit price, set only when the item was on sale |
| saleName | string, nullable | name of the sale at the time |
| membershipDiscountEligible | boolean | snapshot of the product flag |
| discountAmount | decimal | membership discount on this line |

### payments
One row per payment **attempt** on an order — a rejected screenshot followed by a retry creates a second row.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| orderId | FK → orders.id | |
| method | enum `WebPaymentMethod` | |
| screenshotUrl, screenshotObjectKey (unique), screenshotMimeType, screenshotSize | nullable | private payment proof in R2 (JPEG/PNG/WebP, ≤ 8 MB) |
| qrConfigurationId | FK → payment_qr_configurations.id, nullable | QR shown for this attempt |
| status | enum `PaymentStatus` | starts at `awaiting_proof` |
| amount | decimal | |
| verifiedBy | FK → User.id, nullable | Admin who verified |
| verifiedAt, paidAt | datetime, nullable | |
| createdAt / updatedAt | datetime | |

### payment_qr_configurations
Payment QR images uploaded in Admin > Payment settings. Exactly one is active at a time; Website checkout and the POS both show the active one.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| objectKey (unique), publicUrl, detectedMimeType, byteSize | | the QR image in R2 |
| providerName, accountName, accountIdentifier, instructions | string, nullable | shown next to the QR |
| codMerchandiseAdvancePercent | decimal(5,2) | share of merchandise a COD customer pays up front by QR |
| isActive | boolean | |
| uploadedById | FK → User.id | |
| activatedById | FK → User.id, nullable | |
| createdAt, activatedAt | datetime | |

### payment_qr_configuration_events
History of activations/deactivations: `configurationId`, `actorId`, `type` (`activated` / `deactivated`), `createdAt`.

### shipments
Nepal Can Move booking for an order (at most one per order).

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| orderId | FK → orders.id, unique | |
| carrier | enum `ShipmentCarrier` | `nepal_can_move` |
| carrierOrderId | string, nullable, unique | NCM's order id |
| bookingStatus | enum `ShipmentBookingStatus` | |
| pickupBranch, destinationBranch | string | |
| deliveryType | string | defaults to the order's `shippingDeliveryType` |
| packageDescription | text, nullable | |
| weightGrams | int, nullable | |
| carrierCharge | decimal, nullable | |
| collectionAmount | decimal | COD amount NCM collects |
| carrierStatus, carrierStatusAt | nullable | latest status from the webhook |
| bookingError | text, nullable | |
| createdAt / updatedAt | datetime | |

### shipment_events
The parcel's NCM status history, replaced on every status check (a webhook event is kept until the next check), unique on `(shipmentId, payloadHash)`: `event`, `status`, `occurredAt`, `receivedAt`, `payloadHash`, `rawPayload` JSON, `isTest`.

---

## POS Tables

### pos_sales
In-store sales, created with their items in one transaction. Unique on `(staffId, clientSaleId)`.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| saleNumber | string, unique | e.g. `SALE-0001` |
| staffId | FK → User.id | cashier or admin who made the sale |
| customerProfileId | FK → customer_profiles.id, nullable | member at the counter |
| clientSaleId | string, nullable | client-generated idempotency key for offline sales |
| cashierName | string | snapshot for immutable receipts |
| subtotal | decimal | computed server-side from real variant prices |
| merchandiseDiscount | decimal | membership discount applied |
| membershipDiscountPercent | decimal(5,2) | |
| membershipTierSnapshot | JSON, nullable | |
| membershipDiscountWaived | boolean | cashier withheld a discount the customer qualified for |
| membershipDiscountWaivedPercent, membershipDiscountWaivedAmount | decimal | |
| membershipDiscountWaivedReason | text, nullable | required when waived |
| manualDiscountKind | enum `PosManualDiscountKind`, nullable, indexed | `discount` (cashier discount) or `pr` (free PR giveaway) |
| manualDiscountPercent, manualDiscountAmount | decimal | taken off after the member discount; PR is 100% of the subtotal |
| manualDiscountReason | text, nullable | required with a manual discount |
| prRecipient | string, nullable | who got a PR giveaway |
| total | decimal | |
| paymentMethod | enum `PosPaymentMethod` | `cash`, `qr` or `split` |
| cashAmount, qrAmount | decimal | always add up to `total` |
| needsReview | boolean | offline sale that produced negative stock or an inconsistent split |
| createdAt | datetime | |

### order_returns
Some items of a delivered order or counter sale that came back, and what was given instead.

| Field | Type | Notes |
|---|---|---|
| id, returnNumber, requestId | PK, unique | `requestId` comes from the form, so a repeat makes one return |
| orderId, posSaleId | FK, nullable | exactly one: where the items were bought |
| rootOrderId, rootPosSaleId | string, nullable | the first purchase, when a replacement is returned again; membership counts there |
| replacementOrderId | FK → Order, unique, nullable | the new order; null for a refund |
| reason, fault, note | enums, text | |
| creditAmount, goodsAmount | decimal | paid for the old items, price of the new ones |
| deliveryCost, deliveryCharge, courierRefund | decimal | courier fee, the part the customer pays, courier money given back |
| balance | decimal | above 0 the customer pays, below 0 the store returns it |
| collectByCourier | boolean | the courier collects the balance |
| settledAt, settledMethod, settledNote, settledByName | nullable | when an Admin marked the money |
| createdById, createdByName, createdAt, cancelledAt, cancelledByName | | |

### order_return_items
| Field | Type | Notes |
|---|---|---|
| id, returnId | PK, FK | |
| sourceItemId, variantId | string | the line of the order or sale, and its variant |
| productName, productImageUrl, variantSku, variantSize, variantColor | string | copied |
| qty, price, unitValue | | pieces, price on the bill, what was really paid for one |
| awaitingQty, goodQty, damagedQty, missingQty | int | always add up to `qty`; only good ones are in stock |

### discount_changes
One row each time an Admin adds, changes or removes the discount of a saved order or counter sale.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| orderId, posSaleId | FK, nullable | one of the two; cascade delete |
| changedById, changedByName | FK → User.id (set null), string | who did it |
| reason | text | why |
| beforePercent, beforeAmount, beforeReason, afterPercent, afterAmount | | the discount before and after |
| totalBefore, totalAfter | decimal | |
| paidBefore, paidAfter | decimal | orders: paid to the store; counter sales: the cash part |
| createdAt | datetime | |

### pos_sale_items
Unique on `(saleId, variantId)`.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| saleId | FK → pos_sales.id | cascade delete |
| variantId | FK → product_variants.id | |
| productName, productImageUrl, variantSku, variantSize, variantColor | snapshot | |
| qty | integer | |
| price | decimal | snapshot (the sale price when on sale) |
| originalPrice | decimal, nullable | normal unit price, set only when the item was on sale |
| saleName | string, nullable | name of the sale at the time |
| membershipDiscountEligible | boolean | snapshot |
| discountAmount | decimal | |

---

## Email Table

### email_outbox
Durable queue for transactional email. Each email is written here first; Redis/BullMQ jobs carry only the outbox id (the worker recovers rows that never reached the queue) and the email worker (`npm run worker:email`) sends via Resend.

| Field | Type | Notes |
|---|---|---|
| id | PK | |
| kind | enum `EmailKind` | |
| recipientEmail | string | |
| deduplicationKey | string, unique | prevents duplicate sends |
| payload | JSON, nullable | template data |
| encryptedPayload | text, nullable | Better Auth action links, encrypted with `EMAIL_OUTBOX_ENCRYPTION_KEY` and removed after delivery |
| status | enum `EmailOutboxStatus` | |
| attempts | int | |
| providerMessageId, lastErrorCode | string, nullable | |
| availableAt, sentAt, expiresAt | datetime | |
| createdAt / updatedAt | datetime | |

---

## Structural Changes vs. the Original PRD Schema

| Change | Reason |
|---|---|
| `users` + `staff` merged into one `User` table (+ Better Auth's `Account`, `Session`, `Verification`) | One role-based login system for customer, cashier, and admin |
| `orders` gains guest delivery fields; `orders.shippingAddressId` becomes nullable | Guests have no `User` row to own a saved address |
| Payment gateway (eSewa/Khalti) dropped; `payments.gatewayTxnId` removed | Payment is by QR with a screenshot, verified manually by Admin |
| `payments.screenshotUrl`, `verifiedBy`, `verifiedAt` added | Manual verification needs proof and accountability |
| QR moved from environment variables to `payment_qr_configurations` | Admin can upload and switch the QR without a redeploy |
| `cod` payment method with a QR advance | Courier collects the rest on delivery |
| `shipments`, `shipment_events`, delivery-fee and delivery-type fields on `orders` | Live Nepal Can Move pricing, booking and tracking |
| `customer_profiles` and membership tables; discount fields on orders and sales | Shared Website/POS membership with yearly tiers |
| `product_images`, `product_imports`, category images | Photos by colour, bulk import |
| `pos_sales.cashAmount`, `qrAmount`, `split` method | Part-cash, part-QR sales |
| `email_outbox` | Reliable email delivery through a worker |
| `pos_sales.staffId` FK → `User.id` | Staff table merged away |

## Notifications (`admin_notifications`, `admin_notification_reads`, `push_subscriptions`, `push_keys`)

- `admin_notifications`: `kind` (`order_placed`, `payment_submitted`, `pr_parcel`, `parcel_delivered`, `parcel_returned`, `booking_cancelled`), the order (deleted with it), title, body, and `pushedAt` (null until handed to the push sender).
- `admin_notification_reads`: which Admin has read which notification.
- `push_subscriptions`: one browser or installed app with alerts on; `endpoint` is unique, so a shared device belongs to whoever turned it on last. Removed when the push service says the device is gone.
- `push_keys`: the server's own key pair, one row. Losing it silences every device until it is opened again.

`products.position` (int, nullable) is the Admin's Website order; null comes first, newest first.

## SiteImage (`site_images`)

A photo an Admin has put in place of one of the storefront's built-in photos.
`slot` (primary key, one of `SITE_IMAGE_SLOTS`), `url`, `objectKey` (R2 key),
`updatedAt`. No row for a slot means the storefront shows its built-in photo.

## SiteSetting (`site_settings`)

Storefront-wide settings an Admin controls, as `key` / `value`. The only key
today is `theme` (the seasonal look). No row means the default: no theme.

## Purchasing (`suppliers`, `purchase_orders`, `goods_receipts`, `supplier_returns`, `supplier_payments`)

Tracks stock bought from factories. Stock still lives only on `product_variants.stockQty` and changes only through the shared inventory service.

| Table | Purpose |
|---|---|
| `suppliers` | Factories and wholesalers. `isActive=false` keeps history but blocks new orders. |
| `purchase_orders` | `poNumber` (`PO-0001`), supplier, `status` (`draft`, `ordered`, `partially_received`, `received`, `closed`, `cancelled`), order/expected dates, `freightCost`, `dutyCost`, `otherCost`, factory reference. |
| `purchase_order_items` | One per variant per order: `orderedQty`, `unitCost` (null until entered; not the same as 0). Unique `(purchaseOrderId, variantId)`. |
| `goods_receipts` / `goods_receipt_items` | One delivery (`GRN-0001`). Per line `acceptedQty` (added to stock, inventory reason `purchase_receipt`) and `rejectedQty` (held aside, never in stock). `voidedAt` marks a delivery entered by mistake; its accepted units are taken back out. |
| `supplier_returns` / `supplier_return_items` | Units sent back (`RTV-0001`). `source=rejected` (held units, no stock change) or `source=stock` (taken out of stock, reason `supplier_return`). `resolution`: `pending`, `replacement`, `credit`, `written_off`. `cancelledAt` puts stock back. |
| `supplier_payments` | `kind` `payment` (we paid) or `refund` (they paid back), method, date, optional order. |

Derived figures (not stored): per line, outstanding = ordered − (accepted − stock returns that are pending or being replaced); billed = (accepted − stock returns replaced or credited) × unit cost, plus extra costs once anything has arrived; supplier balance = billed − payments + refunds. Lines with no unit cost add nothing to these totals, and `costMissing` marks an order or supplier whose balance is therefore incomplete. Order status moves between `ordered`, `partially_received` and `received` from these figures; `draft`, `closed` and `cancelled` are set by the admin.

---

## Visit Tables (website)

### site_visits
One website visit, without personal details. `id` (UUID made by the browser), `source` (`meta_ad`, `instagram`, `facebook`, `google`, `direct`, `other`), `campaign`, `fromAd`, `landingPath`, `createdAt`.

### site_visit_events
What happened in a visit. `visitId`, `type` (`product_view`, `add_to_cart`, `checkout`, `order`), `productId` or `orderId`, `createdAt`. A product counts once per visit and type; an order counts once. Deleted with its visit, product or order. Both tables are emptied by the launch reset.

## Past and unknown-customer sales (`pos_sales`, December 2026)

`walkInName`, `walkInPhone`: noted for a customer without a profile. `customerAddedAt`, `customerAddedByName`: when an admin
added the customer later. `recordedAt`, `recordedById`, `recordedByName`, `recordedNote`: set when an admin entered the sale
after it happened (`createdAt` is then the time of the sale). `stockReduced`: false when such a sale left stock unchanged.
