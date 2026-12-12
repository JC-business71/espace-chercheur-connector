// Découpage de l'import en lots bornés (nombre et taille), sous les limites
// du serveur : 25 opérations et 4 Mo par requête.

export const MAX_OPERATIONS_PER_BATCH = 25;
export const MAX_BATCH_BYTES = 2_500_000;

export function batches<T>(items: readonly T[], sizeOf: (item: T) => number): T[][] {
  const result: T[][] = [];
  let current: T[] = [];
  let bytes = 0;
  for (const item of items) {
    const size = sizeOf(item);
    if (current.length > 0 && (current.length >= MAX_OPERATIONS_PER_BATCH || bytes + size > MAX_BATCH_BYTES)) {
      result.push(current);
      current = [];
      bytes = 0;
    }
    current.push(item);
    bytes += size;
  }
  if (current.length > 0) result.push(current);
  return result;
}
