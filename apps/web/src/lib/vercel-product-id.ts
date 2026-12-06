export function vercelProductSku(id: string): string {
  if (!id.startsWith('sku/')) return id;
  const sku = id.slice('sku/'.length);
  try {
    return decodeURIComponent(sku);
  } catch {
    return sku;
  }
}
