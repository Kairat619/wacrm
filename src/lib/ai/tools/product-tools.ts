import { catalogBaseUrl } from '@/lib/sharapat/catalog';
import { searchProductsForAgent } from '@/lib/sharapat/product-search';
import {
  StoreNotFoundError,
  fetchSalesStock,
  fetchStoreProduct,
  isProductId,
  stockIsLive,
  storeProductUrl,
  type SalesStock,
} from '@/lib/sharapat/store-live';
import { needsConfirmation } from './photo-confirm';
import {
  toolError,
  toolOk,
  type AgentTool,
  type QuoteRecord,
  type ToolResult,
} from './types';

const PRODUCT_ID = {
  type: 'string',
  description: 'Product id exactly as returned by search_products.',
  minLength: 36,
  maxLength: 36,
} as const;

const STORE_DOWN =
  'The product system is not reachable right now. Do not state a price or availability; tell the customer a sales rep will confirm.';

/**
 * Customers are told how many are left only from this number down; above it
 * the model gets just "in stock", so it can't pass the count on.
 */
export const LOW_STOCK_MAX = 5;

function badProductId(): ToolResult {
  return toolError(
    'invalid_input',
    'product_id must be an id returned by search_products.'
  );
}

function notFound(): ToolResult {
  return toolError(
    'not_found',
    'No product with that id. Search again with search_products.'
  );
}

export const searchProducts: AgentTool = {
  name: 'search_products',
  kind: 'read',
  description:
    'Search the store catalog by product name, SKU or keywords (Kazakh or Russian). Search for the product word plus size if known, e.g. "сақина 18". When the customer gives a budget, set max_price ("10 мыңға дейін" = 10000). Returns up to 12 candidates with their ids, and total_matches in the store: when that is large, ask one question to narrow it down (size, budget, style). Does not return prices or stock: call get_stock_and_price before quoting.',
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Search text, e.g. "қазан 32" or a SKU.',
        minLength: 2,
        maxLength: 80,
      },
      min_price: {
        type: ['integer', 'null'],
        description: 'Lowest price in KZT the customer asked for, or null.',
        minimum: 0,
        maximum: 100000000,
      },
      max_price: {
        type: ['integer', 'null'],
        description: "The customer's budget in KZT, or null.",
        minimum: 1,
        maximum: 100000000,
      },
    },
    required: ['query', 'min_price', 'max_price'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    // Without this, a missing setting looks to the model like "we don't sell
    // that", which is what it would then tell the customer.
    if (!catalogBaseUrl()) {
      console.error(
        '[ai agent] SHARAPAT_CATALOG_URL is not set on this service — product search is off.'
      );
      return toolError('live_data_unavailable', STORE_DOWN);
    }
    try {
      const { products, total } = await searchProductsForAgent(
        String(input.query),
        {
          minPrice: (input.min_price as number | null | undefined) ?? null,
          maxPrice: (input.max_price as number | null | undefined) ?? null,
        },
        ctx.fetchImpl
      );
      return toolOk({
        count: products.length,
        total_matches: total,
        products: products.map((p) => ({
          product_id: p.id,
          sku: p.sku,
          name: p.name,
        })),
      });
    } catch {
      return toolError('live_data_unavailable', STORE_DOWN);
    }
  },
};

export const getProductDetails: AgentTool = {
  name: 'get_product_details',
  kind: 'read',
  description:
    'Confirmed attributes of one product: description, category, unit, variants, specifications. Use only these facts when describing a product. Not for price or stock.',
  inputSchema: {
    type: 'object',
    properties: { product_id: PRODUCT_ID },
    required: ['product_id'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const id = String(input.product_id);
    if (!isProductId(id)) return badProductId();
    try {
      const p = await fetchStoreProduct(id, ctx.fetchImpl);
      return toolOk({
        product_id: p.id,
        sku: p.sku,
        name: p.name,
        unit: p.unit,
        category: p.category,
        description: p.shortDescription ?? p.description,
        highlights: p.highlights,
        specifications: p.specifications,
        materials: p.materials,
        size_info: p.sizeInfo,
        color_info: p.colorInfo,
        variants: p.variants.map((v) => ({
          variant_id: v.id,
          name: v.name,
          sku: v.sku,
        })),
      });
    } catch (err) {
      if (err instanceof StoreNotFoundError) return notFound();
      return toolError('live_data_unavailable', STORE_DOWN);
    }
  },
};

export const getStockAndPrice: AgentTool = {
  name: 'get_stock_and_price',
  kind: 'read',
  description:
    'Fetch the current price and stock for one product (and variant) right now. Required before telling the customer any price or availability. Only quote fields this tool marks as quotable.',
  inputSchema: {
    type: 'object',
    properties: {
      product_id: PRODUCT_ID,
      variant_id: {
        type: ['string', 'null'],
        description: 'Variant id from get_product_details, or null.',
        maxLength: 64,
      },
      quantity: {
        type: ['integer', 'null'],
        description: 'How many the customer wants, or null if unknown.',
        minimum: 1,
        maximum: 10000,
      },
    },
    required: ['product_id', 'variant_id', 'quantity'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const id = String(input.product_id);
    if (!isProductId(id)) return badProductId();
    const variantId = (input.variant_id as string | null) ?? null;
    const quantity = (input.quantity as number | null) ?? null;

    // Price from the store; stock from SharapatSKLAD (Сату қойма + Орталық
    // СКЛАД) when live stock is switched on. The store's own stock figure
    // counts only the empty online location, so it is never quoted.
    const live = stockIsLive();
    let product;
    let stock: SalesStock | null = null;
    try {
      const [p, s] = await Promise.all([
        fetchStoreProduct(id, ctx.fetchImpl),
        live
          ? fetchSalesStock(id, ctx.fetchImpl).catch((err) => {
              // Price can still be quoted; availability falls back to
              // "a rep will confirm".
              console.warn('[ai agent] live stock unavailable:', err);
              return null;
            })
          : Promise.resolve(null),
      ]);
      product = p;
      stock = s;
    } catch (err) {
      if (err instanceof StoreNotFoundError) return notFound();
      return toolError('live_data_unavailable', STORE_DOWN);
    }

    if (await needsConfirmation(ctx.customerTurn, product, ctx.fetchImpl)) {
      // No quote is recorded, so a price in the reply would also fail the
      // price check.
      return toolOk({
        product_id: id,
        sku: product.sku,
        name: product.name,
        price_quotable: false,
        stock_quotable: false,
        needs_customer_confirmation: true,
        note: 'The customer pointed at a picture, so this match is a guess. Do not state a price or availability yet. Ask them to confirm, giving the name and SKU (up to three options if several fit). This is not a reason to hand off.',
      });
    }

    let price = product.price;
    let sku = product.sku;
    let inStock = stock?.inStock ?? null;
    let available = stock?.availableQuantity ?? null;
    if (variantId) {
      const variant = product.variants.find((v) => v.id === variantId);
      if (!variant) {
        return toolError(
          'not_found',
          'That variant does not belong to this product. Use a variant_id from get_product_details.'
        );
      }
      price = variant.price ?? price;
      sku = variant.sku || sku;
      // SharapatSKLAD stock is per product, not per variant: never
      // attribute it to one variant.
      inStock = null;
      available = null;
    }

    const asOf = ctx.now().toISOString();
    const quote: QuoteRecord = {
      productId: id,
      variantId,
      sku,
      price,
      currency: product.currency,
      inStock,
      availableQuantity: available,
      stockQuotable: live && stock !== null && inStock !== null,
      asOf,
      source: stock ? 'sharapatsklad' : 'store-bff',
    };
    ctx.state.quotes.push(quote);

    const data: Record<string, unknown> = {
      product_id: id,
      variant_id: variantId,
      sku,
      name: product.name,
      unit: product.unit,
      price,
      currency: product.currency,
      price_quotable: price !== null,
      stock_quotable: quote.stockQuotable,
      as_of: asOf,
    };
    if (price === null) {
      data.price_note =
        'No price is set for this item. Do not state a price; a rep will confirm.';
    }
    if (quote.stockQuotable) {
      data.in_stock = inStock;
      if (quantity !== null && available !== null) {
        data.enough_for_quantity = available >= quantity;
      }
      const few =
        available !== null && available > 0 && available <= LOW_STOCK_MAX;
      if (few) data.only_left = available;
      data.stock_note =
        'Live warehouse stock: state it plainly. No need to say a rep will confirm availability. ' +
        (few
          ? 'Few are left: you may say how many.'
          : 'Say only whether it is in stock, never a number. If enough_for_quantity is false, say a rep will confirm that quantity.');
    } else {
      data.stock_note =
        'Availability is not confirmed live. Do not say whether it is in stock or how many are left; mention that a sales rep will confirm availability and keep helping. This alone is not a reason to hand off.';
    }
    return toolOk(data);
  },
};

export const getStoreLink: AgentTool = {
  name: 'get_store_link',
  kind: 'read',
  description:
    'The verified public store page for a product. Never write a store URL yourself; only send links returned here.',
  inputSchema: {
    type: 'object',
    properties: { product_id: PRODUCT_ID },
    required: ['product_id'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const id = String(input.product_id);
    if (!isProductId(id)) return badProductId();
    if (!process.env.SHARAPAT_STORE_PRODUCT_URL) {
      return toolError(
        'not_configured',
        'Store links are not available. Do not send a link.'
      );
    }
    try {
      const p = await fetchStoreProduct(id, ctx.fetchImpl);
      const url = storeProductUrl(p.slug);
      if (!url) {
        return toolError(
          'not_configured',
          'This product has no store page link. Do not send a link.'
        );
      }
      return toolOk({ product_id: id, url });
    } catch (err) {
      if (err instanceof StoreNotFoundError) return notFound();
      return toolError('live_data_unavailable', STORE_DOWN);
    }
  },
};

export const PRODUCT_TOOLS: readonly AgentTool[] = [
  searchProducts,
  getProductDetails,
  getStockAndPrice,
  getStoreLink,
];
