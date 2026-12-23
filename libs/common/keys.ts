/** Redis keys that more than one service touches. */
export const gateKey = (storeId: string, productId: string) => `gate:${storeId}:${productId}`;
