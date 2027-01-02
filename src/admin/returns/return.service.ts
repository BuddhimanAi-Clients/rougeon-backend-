import { randomBytes } from 'node:crypto';
import { InventoryReason, InventorySource, OrderPaymentStatus, OrderSource, OrderStatus, PaymentStatus, Prisma, ProductStatus, ShipmentBookingStatus, WebPaymentMethod } from '@prisma/client';
import { logger } from '../../configs/logger.config.js';
import { mobileOrNull } from '../../shared/customers/order-customer.service.js';
import { AppError } from '../../shared/errors/app-error.js';
import { paginatedResult } from '../../shared/http/pagination.js';
import { changeInventory } from '../../shared/inventory/inventory.service.js';
import { lineNets } from '../../shared/orders/line-net.js';
import { rootOf, shiftMembership } from '../../shared/orders/returns.js';
import { priceVariant } from '../../shared/promotions/sale-pricing.js';
import { getActiveSales } from '../../shared/promotions/sale.service.js';
import { SELF_PICKUP } from '../../shared/shipping/delivery-types.js';
import { quoteDelivery } from '../../shared/shipping/rates.service.js';
import { bookingInProgress } from '../../shared/shipping/shipping.service.js';
import * as repository from './return.repository.js';
import type { ListReturnsQuery, Place, PlaceItemBody, ReturnBody, ReturnPreviewBody, ReturnSourceQuery, SettleReturnBody } from './return.schemas.js';

type Tx = Prisma.TransactionClient;
type Actor = { id: string; name: string };
const zero = new Prisma.Decimal(0);

function documentNumber(prefix: string) {
  return `${prefix}-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${randomBytes(5).toString('hex').toUpperCase()}`;
}

/* ---------- What was bought ---------- */

/** The order or counter sale items are returned from, in one shape. */
async function loadSource(db: Tx, query: ReturnSourceQuery) {
  if (query.orderId) {
    const order = await repository.findOrderSource(db, query.orderId);
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
    const problem = order.posSaleId ? 'A PR giveaway was free, so there is nothing to refund or replace.'
      : order.status === OrderStatus.cancelled || order.refundStatus ? 'This order was cancelled.'
      : order.paymentStatus !== OrderPaymentStatus.paid || order.status !== OrderStatus.delivered ? 'The customer does not have this order yet. Items can be returned after it is delivered.' : null;
    return {
      bill: order, problem, saleChannel: 'web' as const, number: order.orderNumber,
      ids: { orderId: order.id, posSaleId: null },
      root: { rootOrderId: order.replacementFor ? order.replacementFor.rootOrderId : order.id, rootPosSaleId: order.replacementFor?.rootPosSaleId ?? null },
      // The new order belongs to the same person, who can follow it on the website.
      owner: { userId: order.userId, customerProfileId: order.customerProfileId, guestSessionId: order.guestSessionId, guestEmail: order.guestEmail, source: order.source, sourceHandle: order.sourceHandle },
      customer: { name: order.guestName, phone: order.guestPhone, address: order.guestFullAddress, branch: order.shippingBranch },
    };
  }
  const sale = await repository.findPosSaleSource(db, query.posSaleId!);
  if (!sale) throw new AppError(404, 'POS_SALE_NOT_FOUND', 'POS sale was not found');
  return {
    bill: sale, problem: sale.manualDiscountKind === 'pr' ? 'A PR giveaway was free, so there is nothing to refund or replace.' : null, saleChannel: 'pos' as const, number: sale.saleNumber,
    ids: { orderId: null, posSaleId: sale.id },
    root: { rootOrderId: null, rootPosSaleId: sale.id },
    owner: { userId: null, customerProfileId: sale.customerProfileId, guestSessionId: null, guestEmail: sale.customerProfile?.normalizedEmail ?? null, source: OrderSource.other, sourceHandle: null },
    customer: { name: sale.customerProfile?.fullName ?? sale.walkInName, phone: sale.customerProfile?.normalizedPhone ?? sale.walkInPhone, address: null, branch: null },
  };
}
type Source = Awaited<ReturnType<typeof loadSource>>;

/** Each line with what one piece really cost the customer and how many can still be returned. */
async function sourceLines(db: Tx, source: Source) {
  const nets = lineNets(source.bill);
  const returned = await repository.returnedQty(db, source.bill.items.map((item) => item.id));
  return source.bill.items.map((item, index) => ({
    item,
    // Rounded down to the paisa, so never more than was paid.
    unitValue: new Prisma.Decimal(Math.floor(nets[index]!.net / item.qty)).div(100),
    left: item.qty - (returned.get(item.id) ?? 0),
  }));
}

/** What the form starts with. */
export async function getSource(query: ReturnSourceQuery) {
  const source = await loadSource(repository.db, query);
  const lines = await sourceLines(repository.db, source);
  return {
    number: source.number, ...source.ids, customer: source.customer,
    problem: source.problem ?? (lines.every((line) => line.left <= 0) ? 'Everything in this purchase was already returned or replaced.' : null),
    items: lines.map(({ item, unitValue, left }) => ({
      id: item.id, variantId: item.variantId, productName: item.productName, productImageUrl: item.productImageUrl, variantSize: item.variantSize, variantColor: item.variantColor,
      qty: item.qty, left, price: item.price.toFixed(2), unitValue: unitValue.toFixed(2),
    })),
  };
}

/* ---------- The calculation ---------- */

async function quoteFor(input: ReturnPreviewBody) {
  if (!input.newItems.length || input.deliveryType === SELF_PICKUP || input.deliveryType === 'HandedOver') return { branch: null, deliveryType: SELF_PICKUP, total: zero, pickupFee: zero, deliveryFee: zero };
  return input.branch ? quoteDelivery(input.branch, input.deliveryType) : null;
}

/** Everything the return comes to. The preview shows it and saving uses it, so they never differ. */
async function plan(db: Tx, input: ReturnPreviewBody, quote: Awaited<ReturnType<typeof quoteFor>>) {
  const source = await loadSource(db, input);
  if (source.problem) throw new AppError(409, 'RETURN_NOT_ALLOWED', source.problem);
  const lines = await sourceLines(db, source);
  const returned = input.items.map((entry) => {
    const line = lines.find(({ item }) => item.id === entry.itemId);
    if (!line) throw new AppError(404, 'RETURN_ITEM_NOT_FOUND', 'That item is not part of this purchase');
    if (entry.qty > line.left) throw new AppError(409, 'RETURN_QTY_TOO_HIGH', line.left > 0 ? `Only ${line.left} of ${line.item.productName} can still be returned` : `${line.item.productName} was already returned`);
    return { ...line, qty: entry.qty, place: entry.place };
  });
  const credit = returned.reduce((sum, line) => sum.plus(line.unitValue.mul(line.qty)), zero);

  const variants = new Map((await repository.findVariants(db, [...input.newItems.map((item) => item.variantId), ...returned.map((line) => line.item.variantId)])).map((variant) => [variant.id, variant]));
  const sales = input.newItems.length ? await getActiveSales(source.saleChannel, { client: db }) : [];
  // Another size or colour of a returned product costs what the old one did, whatever its price is today.
  const swaps = returned.map((line) => ({ productId: variants.get(line.item.variantId)?.productId, unitValue: line.unitValue, left: line.qty }));
  const problems: string[] = [];
  let rounding = zero;
  const goods = input.newItems.map(({ variantId, qty }) => {
    const variant = variants.get(variantId);
    if (!variant) throw new AppError(404, 'VARIANT_NOT_FOUND', 'A new product was not found');
    // Each returned piece covers one new piece; any more cost today's price.
    let rest = qty;
    let cost = zero;
    for (const swap of swaps.filter((entry) => entry.productId === variant.productId)) {
      const taken = Math.min(swap.left, rest);
      swap.left -= taken;
      rest -= taken;
      cost = cost.plus(swap.unitValue.mul(taken));
    }
    const today = priceVariant(sales, variant);
    if (rest > 0 && (variant.archivedAt || variant.product.status !== ProductStatus.active)) throw new AppError(409, 'PRODUCT_NOT_SELLABLE', `${variant.product.name} is no longer for sale. Choose something else.`);
    cost = cost.plus(today.price.mul(rest));
    // An order holds each size once, so mixed prices become one. Paisa that do not divide go into the discount.
    const price = cost.div(qty).toDecimalPlaces(2, Prisma.Decimal.ROUND_UP);
    rounding = rounding.plus(price.mul(qty).minus(cost));
    // Good pieces that are back already can go out again.
    const back = returned.filter((line) => line.place === 'good' && line.item.variantId === variantId).reduce((sum, line) => sum + line.qty, 0);
    const stock = variant.stockQty + back;
    if (stock < qty) problems.push(`${variant.product.name} ${variant.size} / ${variant.color}: ${stock > 0 ? `only ${stock} in stock` : 'none left in stock'}`);
    const plain = rest === qty;
    // Every piece swaps one of the same product, so it costs nothing extra.
    return { variant, qty, stock, sameProduct: rest === 0, price, originalPrice: plain ? today.originalPrice : null, saleName: plain ? today.sale?.name ?? null : null };
  });
  const subtotal = goods.reduce((sum, line) => sum.plus(line.price.mul(line.qty)), zero);
  const discount = rounding.plus(goods.length ? input.discount ?? 0 : 0);
  if (discount.gt(subtotal)) throw new AppError(422, 'DISCOUNT_TOO_LARGE', `The discount is more than the new products cost (Rs ${subtotal.toFixed(2)})`);
  const goodsAmount = subtotal.minus(discount);
  const deliveryCost = quote?.total ?? zero;
  const deliveryCharge = input.deliveryPaidBy === 'customer' ? deliveryCost : zero;
  const courierRefund = new Prisma.Decimal(input.courierRefund ?? 0);
  return { source, returned, goods, problems, credit, subtotal, discount, goodsAmount, deliveryCost, deliveryCharge, courierRefund, balance: goodsAmount.plus(deliveryCharge).minus(credit).minus(courierRefund) };
}

export async function previewReturn(input: ReturnPreviewBody) {
  const quote = await quoteFor(input);
  const result = await plan(repository.db, input, quote);
  return {
    credit: result.credit.toFixed(2), subtotal: result.subtotal.toFixed(2), discount: result.discount.toFixed(2), goodsAmount: result.goodsAmount.toFixed(2),
    // False while the delivery area is still missing; the fee is then not in the result.
    deliveryKnown: quote !== null,
    deliveryCost: result.deliveryCost.toFixed(2), deliveryCharge: result.deliveryCharge.toFixed(2), courierRefund: result.courierRefund.toFixed(2),
    balance: result.balance.toFixed(2),
    newItems: result.goods.map((line) => ({ variantId: line.variant.id, lineTotal: line.price.mul(line.qty).toFixed(2), sameProduct: line.sameProduct, saleName: line.saleName, stockQty: line.stock })),
    problems: result.problems,
  };
}

/* ---------- Saving ---------- */

const firstImage = (images: Prisma.JsonValue) => (Array.isArray(images) ? images.find((image): image is string => typeof image === 'string') ?? null : null);
const places = (place: Place, qty: number) => ({ awaitingQty: place === 'awaiting' ? qty : 0, goodQty: place === 'good' ? qty : 0, damagedQty: place === 'damaged' ? qty : 0, missingQty: place === 'missing' ? qty : 0 });

async function lockRoot(tx: Tx, root: { rootOrderId: string | null; rootPosSaleId: string | null }) {
  if (root.rootOrderId) await repository.lockOrder(tx, root.rootOrderId); else await repository.lockPosSale(tx, root.rootPosSaleId!);
}

/** Stock moves of one return, always in the same order of variants. */
async function moveStock(tx: Tx, moves: Array<{ variantId: string; changeQty: number; reason: InventoryReason }>, referenceId: string) {
  for (const move of moves.filter(({ changeQty }) => changeQty !== 0)) await changeInventory({ transaction: tx, ...move, source: InventorySource.admin, referenceId });
}

function recipient(input: ReturnBody, byCourier: boolean) {
  const name = input.customer.name ?? '', phone = input.customer.phone ?? '', address = input.customer.address ?? '';
  if (!byCourier) return { guestName: name || null, guestPhone: (phone && mobileOrNull(phone)) || phone || null, guestFullAddress: null };
  if (name.length < 2) throw new AppError(422, 'DELIVERY_DETAILS_MISSING', 'Enter the customer\'s name');
  const mobile = mobileOrNull(phone);
  if (!mobile) throw new AppError(422, 'DELIVERY_DETAILS_MISSING', 'Enter a valid mobile number');
  if (address.length < 5) throw new AppError(422, 'DELIVERY_DETAILS_MISSING', 'Enter the full address');
  return { guestName: name, guestPhone: mobile, guestFullAddress: address };
}

async function saveReturn(actor: Actor, input: ReturnBody) {
  // Asked before the transaction: a slow courier must not hold stock locks.
  const quote = await quoteFor(input);
  if (!quote) throw new AppError(422, 'DELIVERY_AREA_REQUIRED', 'Choose the delivery area');
  const replaces = input.newItems.length > 0;
  const handedOver = replaces && input.deliveryType === 'HandedOver';
  const byCourier = replaces && quote.deliveryType !== SELF_PICKUP;
  return repository.runTransaction(async (tx) => {
    if (input.orderId) await repository.lockOrder(tx, input.orderId); else await repository.lockPosSale(tx, input.posSaleId!);
    const { bill, root } = await loadSource(tx, input);
    await lockRoot(tx, root);
    await repository.lockVariants(tx, [...input.newItems.map((item) => item.variantId), ...bill.items.map((item) => item.variantId)]);
    const result = await plan(tx, input, quote);
    if (result.problems.length) throw new AppError(409, 'INSUFFICIENT_STOCK', result.problems.join('. '));
    const { balance } = result;
    if (!balance.equals(input.expectedBalance)) throw new AppError(409, 'PRICES_CHANGED', 'The price or delivery fee just changed. Check the new amount with the customer and try again.');

    const customerPays = balance.gt(0);
    const collectByCourier = customerPays && input.money === 'courier';
    if (input.money === 'courier' && (!customerPays || !byCourier)) throw new AppError(422, 'COURIER_CANNOT_COLLECT', 'Only Nepal Can Move can collect money, and only when the customer has to pay');
    if (handedOver && customerPays && input.money !== 'now') throw new AppError(422, 'PAYMENT_INCOMPLETE', `The customer pays Rs ${balance.toFixed(2)} before the new item is handed over`);
    const settled = !balance.isZero() && input.money === 'now';
    const now = new Date();

    let replacementOrderId: string | null = null;
    if (replaces) {
      const total = result.goodsAmount.plus(result.deliveryCharge);
      const collection = collectByCourier ? balance : zero;
      ({ id: replacementOrderId } = await repository.createOrder(tx, {
        ...result.source.owner, ...recipient(input, byCourier),
        orderNumber: documentNumber('RPL'),
        createdByStaffId: actor.id,
        status: handedOver ? OrderStatus.delivered : OrderStatus.confirmed,
        paymentStatus: OrderPaymentStatus.paid,
        paymentMethod: collectByCourier ? WebPaymentMethod.cod : WebPaymentMethod.qr,
        subtotal: result.subtotal,
        manualDiscountAmount: result.discount,
        manualDiscountPercent: result.subtotal.isZero() ? zero : result.discount.mul(100).div(result.subtotal).toDecimalPlaces(2),
        manualDiscountReason: result.discount.isZero() ? null : 'Given with the replacement',
        // Only what the customer pays. What the store pays is on the return.
        shippingFee: result.deliveryCharge,
        shippingDeliveryFee: result.deliveryCharge.isZero() ? zero : quote.deliveryFee,
        shippingPickupFee: result.deliveryCharge.isZero() ? zero : quote.pickupFee,
        shippingBranch: quote.branch,
        shippingDeliveryType: quote.deliveryType,
        total,
        // The value of the returned goods counts as paid.
        advancePaymentAmount: total.minus(collection),
        codCollectionAmount: collection,
        guestCity: quote.branch,
        items: { create: result.goods.map(({ variant, qty, price, originalPrice, saleName }) => ({
          variantId: variant.id, productName: variant.product.name, productImageUrl: firstImage(variant.product.images), variantSku: variant.sku, variantSize: variant.size, variantColor: variant.color,
          qty, price, originalPrice, saleName, membershipDiscountEligible: variant.product.membershipDiscountEligible,
        })) },
        // New money only, so nothing is counted as received twice.
        payments: { create: { method: WebPaymentMethod.qr, status: PaymentStatus.success, amount: settled && customerPays ? balance : zero, verifiedBy: actor.id, verifiedAt: now, paidAt: now } },
      }));
    }
    const { id } = await repository.createReturn(tx, {
      returnNumber: documentNumber('RET'), requestId: input.requestId, ...result.source.ids, ...result.source.root, replacementOrderId,
      reason: input.reason, fault: input.fault, note: input.note ?? null,
      creditAmount: result.credit, goodsAmount: result.goodsAmount, deliveryCost: result.deliveryCost, deliveryCharge: result.deliveryCharge, courierRefund: result.courierRefund, balance, collectByCourier,
      ...(settled ? { settledAt: now, settledMethod: input.method!, settledNote: input.moneyNote || null, settledByName: actor.name } : {}),
      createdById: actor.id, createdByName: actor.name, createdAt: now,
      items: { create: result.returned.map(({ item, unitValue, qty, place }) => ({
        sourceItemId: item.id, variantId: item.variantId, productName: item.productName, productImageUrl: item.productImageUrl, variantSku: item.variantSku, variantSize: item.variantSize, variantColor: item.variantColor,
        qty, price: item.price, unitValue, ...places(place, qty),
      })) },
    });
    // Back first, so a good piece that returned can go straight out again.
    await moveStock(tx, result.returned.map((line) => ({ variantId: line.item.variantId, changeQty: line.place === 'good' ? line.qty : 0, reason: InventoryReason.restock })), id);
    await moveStock(tx, result.goods.map((line) => ({ variantId: line.variant.id, changeQty: -line.qty, reason: InventoryReason.web_order })), replacementOrderId ?? id);
    await shiftMembership(tx, rootOf(result.source.root), result.goodsAmount.minus(result.credit));
    return id;
  });
}

export async function createReturn(actor: Actor, input: ReturnBody) {
  const earlier = await repository.findByRequestId(input.requestId);
  if (earlier) return getReturn(earlier.id);
  let id: string;
  try {
    id = await saveReturn(actor, input);
  } catch (error) {
    // The same request arrived twice at once; the other one made the return.
    const twin = await repository.findByRequestId(input.requestId);
    if (twin) return getReturn(twin.id);
    throw error;
  }
  logger.info('Return recorded by an admin', { returnId: id, staffId: actor.id });
  return getReturn(id);
}

/* ---------- Afterwards ---------- */

const atStore = (order: ReturnType<typeof replacementOf>) => Boolean(order
  && (order.status === OrderStatus.confirmed || order.status === OrderStatus.packed)
  && order.shipment?.bookingStatus !== ShipmentBookingStatus.booked && !bookingInProgress(order.shipment));
const replacementOf = (row: repository.ReturnRecord) => row.replacementOrder;

/** Where the return stands, and what an Admin can do with it now. */
function stateOf(row: repository.ReturnRecord) {
  const replacement = replacementOf(row);
  const cancelled = row.cancelledAt !== null;
  const cameBack = !cancelled && replacement?.status === OrderStatus.cancelled;
  const awaiting = row.items.reduce((sum, item) => sum + item.awaitingQty, 0);
  const money = row.balance.isZero() ? 'none'
    : row.collectByCourier ? replacement?.status === OrderStatus.delivered ? 'done' : 'courier'
    : row.settledAt ? 'done' : row.balance.gt(0) ? 'customer_pays' : 'store_pays';
  const waitsForMoney = money === 'customer_pays' || money === 'store_pays';
  const sent = replacement !== null && !atStore(replacement) && replacement.status !== OrderStatus.cancelled;
  return {
    cancelled, cameBack, awaiting, money, open: !cancelled && (awaiting > 0 || waitsForMoney || cameBack),
    // A customer may pay by QR after all, until the parcel is booked.
    canSettle: !cancelled && !cameBack && (waitsForMoney || (money === 'courier' && atStore(replacement))),
    canUnsettle: !cancelled && row.settledAt !== null && !(row.balance.gt(0) && sent),
    canCancel: !cancelled && row.settledAt === null && !sent,
    canPlace: !cancelled,
  };
}

const withState = (row: repository.ReturnRecord) => ({ ...row, state: stateOf(row) });

export async function getReturn(id: string) {
  const row = await repository.findReturnById(id);
  if (!row) throw new AppError(404, 'RETURN_NOT_FOUND', 'Return was not found');
  return withState(row);
}
export async function listReturns(query: ListReturnsQuery) {
  const [rows, total] = await repository.listReturns(query);
  return paginatedResult(rows.map(withState), total, query);
}
export const returnsOf = async (where: { orderId: string } | { posSaleId: string }) => (await repository.findFor(where)).map(withState);
export const summary = async () => ({ open: await repository.countOpen() });

/** Runs a change on a locked return. Its replacement is locked too, so a courier booking cannot slip in between. */
async function change(id: string, operation: (tx: Tx, row: repository.ReturnRecord, state: ReturnType<typeof stateOf>) => Promise<void>) {
  await repository.runTransaction(async (tx) => {
    await repository.lockReturn(tx, id);
    const found = await repository.findReturn(tx, id);
    if (!found) throw new AppError(404, 'RETURN_NOT_FOUND', 'Return was not found');
    if (found.replacementOrderId) await repository.lockOrder(tx, found.replacementOrderId);
    const row = (await repository.findReturn(tx, id))!;
    if (row.cancelledAt) throw new AppError(409, 'RETURN_CANCELLED', 'This return was cancelled');
    await operation(tx, row, stateOf(row));
  });
  return getReturn(id);
}

/** The Admin saw the customer's payment arrive, or gave the money back. */
export function settleReturn(id: string, actor: Actor, input: SettleReturnBody) {
  return change(id, async (tx, row, state) => {
    if (!state.canSettle) throw new AppError(409, 'RETURN_MONEY_STATE', state.cameBack ? 'The replacement came back. Cancel this return and choose again first.' : state.money === 'courier' ? 'The courier is already collecting this money' : 'There is no money left to settle');
    await repository.updateReturn(tx, id, { settledAt: new Date(), settledMethod: input.method, settledNote: input.note || null, settledByName: actor.name, collectByCourier: false });
    if (row.balance.lte(0) || !row.replacementOrderId) return;
    await repository.updateOrderPayment(tx, row.replacementOrderId, row.balance);
    // Nothing is left for the courier to collect.
    if (row.collectByCourier) await repository.updateOrder(tx, row.replacementOrderId, { paymentMethod: WebPaymentMethod.qr, codCollectionAmount: zero, advancePaymentAmount: row.goodsAmount.plus(row.deliveryCharge) });
  });
}

export function unsettleReturn(id: string) {
  return change(id, async (tx, row, state) => {
    if (!state.canUnsettle) throw new AppError(409, 'RETURN_MONEY_STATE', row.settledAt ? 'The replacement was already sent, so its payment stays' : 'This money was not marked yet');
    await repository.updateReturn(tx, id, { settledAt: null, settledMethod: null, settledNote: null, settledByName: null });
    if (row.balance.gt(0) && row.replacementOrderId) await repository.updateOrderPayment(tx, row.replacementOrderId, zero);
  });
}

/** An old item arrived, or never will. Putting it back to "awaiting" corrects a mistake. */
export function placeItem(id: string, itemId: string, input: PlaceItemBody) {
  return change(id, async (tx, row) => {
    const item = row.items.find((entry) => entry.id === itemId);
    if (!item) throw new AppError(404, 'RETURN_ITEM_NOT_FOUND', 'That item is not part of this return');
    if (input.place === 'awaiting') {
      if (item.awaitingQty === item.qty) throw new AppError(409, 'RETURN_ITEM_STATE', 'This item is still awaited');
      await takeOutOfStock(tx, row, [item]);
      await repository.updateItem(tx, itemId, places('awaiting', item.qty));
      return;
    }
    const qty = input.qty ?? item.awaitingQty;
    if (qty < 1 || qty > item.awaitingQty) throw new AppError(409, 'RETURN_ITEM_STATE', item.awaitingQty ? `Only ${item.awaitingQty} are still awaited` : 'This item was already checked in');
    await repository.updateItem(tx, itemId, { awaitingQty: { decrement: qty }, [`${input.place}Qty`]: { increment: qty } });
    if (input.place === 'good') await moveStock(tx, [{ variantId: item.variantId, changeQty: qty, reason: InventoryReason.restock }], id);
  });
}

/** Undoes "back in stock". Stops when the piece was sold again. */
async function takeOutOfStock(tx: Tx, row: repository.ReturnRecord, items: repository.ReturnRecord['items']) {
  try {
    await moveStock(tx, items.map((item) => ({ variantId: item.variantId, changeQty: -item.goodQty, reason: InventoryReason.adjustment })), row.id);
  } catch (error) {
    if (error instanceof AppError && error.code === 'INSUFFICIENT_STOCK') throw new AppError(409, 'RETURNED_ITEM_SOLD', 'The returned item went back into stock and was sold again, so this can no longer be undone');
    throw error;
  }
}

/** Takes the whole return back: a mistake, or a replacement the customer refused. */
export function cancelReturn(id: string, actor: Actor) {
  return change(id, async (tx, row, state) => {
    if (row.settledAt) throw new AppError(409, 'RETURN_MONEY_STATE', `Rs ${row.balance.abs().toFixed(2)} is marked as ${row.balance.gt(0) ? 'received. Give it back to the customer' : 'paid back. Get it back from the customer'} and undo that first.`);
    if (!state.canCancel) throw new AppError(409, 'REPLACEMENT_ALREADY_SENT', 'The replacement has already left the store. If the customer does not want it, return it from its own order page after delivery.');
    await lockRoot(tx, row);
    const replacement = replacementOf(row);
    // A refused parcel was put back into stock when it returned.
    const restock = replacement && !state.cameBack ? replacement.items.map((item) => ({ variantId: item.variantId, changeQty: item.qty, reason: InventoryReason.restock })) : [];
    await repository.lockVariants(tx, [...restock.map((move) => move.variantId), ...row.items.map((item) => item.variantId)]);
    await moveStock(tx, restock, replacement?.id ?? id);
    await takeOutOfStock(tx, row, row.items);
    if (replacement && !state.cameBack) await repository.updateOrder(tx, replacement.id, { status: OrderStatus.cancelled });
    await shiftMembership(tx, rootOf(row), row.creditAmount.minus(row.goodsAmount));
    await repository.updateReturn(tx, id, { cancelledAt: new Date(), cancelledByName: actor.name });
  });
}
