const skuVariantCache = new Map();

export class ShopifyClient {
    constructor({ domain, accessToken, clientId, clientSecret, apiVersion = '2025-10' }) {
        if (!domain) {
            throw new Error('Missing SHOPIFY_STORE_DOMAIN in .env');
        }
        if (!accessToken && (!clientId || !clientSecret)) {
            throw new Error('Provide either SHOPIFY_ADMIN_ACCESS_TOKEN or SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET in .env');
        }

        const cleanDomain = domain
            .trim()
            .replace(/^https?:\/\//i, '')
            .replace(/\/.*$/, '');

        this.domain = cleanDomain;
        this.endpoint = `https://${cleanDomain}/admin/api/${apiVersion}/graphql.json`;
        this.accessToken = accessToken ? accessToken.trim() : null;
        this.clientId = clientId ? clientId.trim() : null;
        this.clientSecret = clientSecret ? clientSecret.trim() : null;
        this.primaryLocationId = null;
    }

    async ensureAccessToken() {
        if (this.accessToken) return this.accessToken;

        const tokenUrl = `https://${this.domain}/admin/oauth/access_token`;
        const response = await fetch(tokenUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'client_credentials',
                client_id: this.clientId,
                client_secret: this.clientSecret
            })
        });

        if (!response.ok) {
            const text = await response.text();
            throw new Error(`OAuth token exchange failed (HTTP ${response.status}): ${text}`);
        }

        const data = await response.json();
        this.accessToken = data.access_token;
        return this.accessToken;
    }

    async graphql(query, variables = {}) {
        const token = await this.ensureAccessToken();

        let response;
        try {
            response = await fetch(this.endpoint, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Shopify-Access-Token': token
                },
                body: JSON.stringify({ query, variables })
            });
        } catch (err) {
            const reason = err.cause ? `${err.cause.code || ''} ${err.cause.message || ''}`.trim() : err.message;
            throw new Error(`Network request to ${this.endpoint} failed: ${reason}`);
        }

        if (!response.ok) {
            const text = await response.text();
            throw new Error(`HTTP ${response.status}: ${text}`);
        }

        const json = await response.json();
        if (json.errors) {
            throw new Error(`GraphQL Errors: ${JSON.stringify(json.errors)}`);
        }

        return json;
    }

    async getPrimaryLocationId() {
        if (this.primaryLocationId) return this.primaryLocationId;

        const query = `
      query GetPrimaryLocation {
        location {
          id
          name
        }
      }
    `;
        const res = await this.graphql(query);
        const locationId = res.data?.location?.id;
        if (!locationId) {
            throw new Error('Could not resolve primary Shopify locationId. Ensure read_locations scope is enabled.');
        }
        this.primaryLocationId = locationId;
        return locationId;
    }

    async findOrderByLegacyTag(legacyOrderId) {
        const query = `
      query FindOrderByTag($query: String!) {
        orders(first: 1, query: $query) {
          edges {
            node {
              id
              name
              closedAt
            }
          }
        }
      }
    `;
        const res = await this.graphql(query, { query: `tag:"legacy-order:${legacyOrderId}"` });
        return res.data?.orders?.edges?.[0]?.node || null;
    }

    async resolveVariantIdBySku(sku) {
        if (skuVariantCache.has(sku)) {
            return skuVariantCache.get(sku);
        }

        const query = `
      query LookupVariantBySku($query: String!) {
        productVariants(first: 1, query: $query) {
          edges {
            node {
              id
              sku
            }
          }
        }
      }
    `;

        const res = await this.graphql(query, { query: `sku:"${sku}"` });
        const variantId = res.data?.productVariants?.edges?.[0]?.node?.id || null;
        skuVariantCache.set(sku, variantId);
        return variantId;
    }

    async createOrder(orderData) {
        const lineItems = [];
        let totalDiscount = 0;

        for (const item of orderData.lineItems) {
            const variantId = await this.resolveVariantIdBySku(item.sku);
            totalDiscount += item.lineDiscount || 0;

            const lineItemInput = variantId
                ? {
                    variantId,
                    quantity: item.quantity,
                    priceSet: {
                        shopMoney: { amount: item.unitPrice.toFixed(2), currencyCode: orderData.currency }
                    }
                }
                : {
                    title: item.title,
                    sku: item.sku,
                    quantity: item.quantity,
                    requiresShipping: true,
                    priceSet: {
                        shopMoney: { amount: item.unitPrice.toFixed(2), currencyCode: orderData.currency }
                    }
                };

            lineItems.push(lineItemInput);
        }

        const orderInput = {
            name: orderData.legacyOrderId,
            email: orderData.email,
            processedAt: orderData.processedAt,
            currency: orderData.currency,
            financialStatus: 'PAID',
            fulfillmentStatus: 'FULFILLED',
            tags: ['migrated-legacy-order', `legacy-order:${orderData.legacyOrderId}`],
            note: `Imported legacy order ${orderData.legacyOrderId}`,
            shippingAddress: orderData.shippingAddress,
            billingAddress: orderData.billingAddress,
            lineItems,
            shippingLines: [
                {
                    title: orderData.shippingTitle,
                    priceSet: {
                        shopMoney: { amount: orderData.shippingPrice.toFixed(2), currencyCode: orderData.currency }
                    }
                }
            ]
        };

        if (totalDiscount > 0) {
            orderInput.discountCode = {
                itemFixedDiscountCode: {
                    code: 'LEGACY_DISCOUNT',
                    amountSet: {
                        shopMoney: { amount: totalDiscount.toFixed(2), currencyCode: orderData.currency }
                    }
                }
            };
        }

        if (orderData.taxTotal > 0) {
            orderInput.taxLines = [
                {
                    title: 'Sales Tax',
                    rate: 0,
                    priceSet: {
                        shopMoney: { amount: orderData.taxTotal.toFixed(2), currencyCode: orderData.currency }
                    }
                }
            ];
        }

        if (orderData.trackingNumber) {
            const locationId = await this.getPrimaryLocationId();
            orderInput.fulfillment = {
                locationId,
                trackingNumber: orderData.trackingNumber,
                trackingCompany: orderData.shippingCarrier || 'Other'
            };
        }

        const mutation = `
      mutation OrderCreate($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
        orderCreate(order: $order, options: $options) {
          order {
            id
            name
            legacyResourceId
          }
          userErrors {
            field
            message
          }
        }
      }
    `;

        const variables = {
            order: orderInput,
            options: {
                inventoryBehaviour: 'BYPASS',
                sendReceipt: false,
                sendFulfillmentReceipt: false
            }
        };

        let res = await this.graphql(mutation, variables);
        let { order, userErrors } = res.data.orderCreate;

        // Fallback: if a catalog variant isn't stocked at the primary location, retry without fulfillment object
        if (
            userErrors?.some((e) => e.message.includes('must be fulfillable at the given location')) &&
            orderInput.fulfillment
        ) {
            const trackingInfo = `${orderInput.fulfillment.trackingCompany}: ${orderInput.fulfillment.trackingNumber}`;
            delete orderInput.fulfillment;
            orderInput.note = `${orderInput.note} | Tracking: ${trackingInfo}`;

            res = await this.graphql(mutation, {
                order: orderInput,
                options: variables.options
            });
            ({ order, userErrors } = res.data.orderCreate);
        }

        if (userErrors && userErrors.length > 0) {
            throw new Error(`orderCreate userErrors: ${JSON.stringify(userErrors)}`);
        }

        return order;
    }

    async archiveOrder(orderGid) {
        const mutation = `
      mutation OrderClose($input: OrderCloseInput!) {
        orderClose(input: $input) {
          order {
            id
            name
            closedAt
          }
          userErrors {
            field
            message
          }
        }
      }
    `;

        const res = await this.graphql(mutation, { input: { id: orderGid } });
        const { order, userErrors } = res.data.orderClose;

        if (userErrors && userErrors.length > 0) {
            throw new Error(`orderClose userErrors: ${JSON.stringify(userErrors)}`);
        }

        return order;
    }
}
