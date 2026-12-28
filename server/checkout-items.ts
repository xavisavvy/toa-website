import type Stripe from 'stripe';

export const MAX_CHECKOUT_ITEMS = 20;
export const MAX_ITEM_QUANTITY = 10;

export interface CheckoutItem {
  productId: string;
  variantId: string;
  productName: string;
  price: number; // Retail price per unit, in cents
  quantity: number;
  imageUrl?: string;
}

/** What was paid for. Name and price are only known for multi-item orders. */
export interface PaidItem {
  productId: string;
  variantId: string;
  quantity: number;
  name?: string;
  price?: number; // Per unit, in cents
}

const MAX_METADATA_VALUE = 500; // Stripe's limit per metadata value
const PAID_ITEM_PATTERN = /^(\d{1,20}):(\d{1,20}):(\d{1,2}):(\d{1,9}):([\s\S]*)$/;

/**
 * Session metadata describing what to ship. It is the source of truth when the
 * order is fulfilled: Stripe only expands the first few line items, and they
 * don't carry the Printful IDs. One item keeps the original keys; several are
 * stored one per key.
 */
export function checkoutItemMetadata(items: CheckoutItem[]): Record<string, string> {
  const [first] = items;
  if (first && items.length === 1) {
    return {
      printful_product_id: first.productId,
      printful_variant_id: first.variantId,
      quantity: first.quantity.toString(),
    };
  }
  return Object.fromEntries([
    ['item_count', items.length.toString()],
    ...items.map((item, index) => [
      `item_${index + 1}`,
      `${item.productId}:${item.variantId}:${item.quantity}:${item.price}:${item.productName}`.slice(0, MAX_METADATA_VALUE),
    ]),
  ]);
}

/**
 * How many units the customer actually paid for: the product line item's
 * quantity when line_items is expanded, otherwise the quantity the server
 * stored in session metadata at checkout. Bounded to the checkout limits.
 */
export function getPaidQuantity(session: Stripe.Checkout.Session): number {
  const fromLineItem = session.line_items?.data[0]?.quantity;
  const fromMetadata = parseInt(session.metadata?.quantity ?? '', 10);
  const quantity = fromLineItem ?? (Number.isFinite(fromMetadata) ? fromMetadata : 1);
  return Math.min(Math.max(Math.trunc(quantity), 1), MAX_ITEM_QUANTITY);
}

/**
 * The items a paid session has to ship. Returns an empty list when any record
 * is missing or unreadable, so an order is never partly fulfilled.
 */
export function getPaidItems(session: Stripe.Checkout.Session): PaidItem[] {
  const metadata = session.metadata ?? {};

  if (metadata.item_count === undefined) {
    return metadata.printful_variant_id
      ? [{
          productId: metadata.printful_product_id ?? '',
          variantId: metadata.printful_variant_id,
          quantity: getPaidQuantity(session),
        }]
      : [];
  }

  const count = Number(metadata.item_count);
  if (!Number.isInteger(count) || count < 1 || count > MAX_CHECKOUT_ITEMS) {
    return [];
  }

  const items: PaidItem[] = [];
  for (let n = 1; n <= count; n++) {
    const match = PAID_ITEM_PATTERN.exec(metadata[`item_${n}`] ?? '');
    if (!match) {
      return [];
    }
    const [, productId = '', variantId = '', quantityText, priceText, name] = match;
    const quantity = Number(quantityText);
    const price = Number(priceText);
    if (quantity < 1 || quantity > MAX_ITEM_QUANTITY || price < 1) {
      return [];
    }
    items.push({ productId, variantId, quantity, price, name });
  }
  return items;
}
