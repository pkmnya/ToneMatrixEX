/**
 * ParallelGroups — partitions ordered compartments into sequential blocks.
 * Each block consists of a leading compartment followed by all consecutive
 * compartments marked `isParallel === true`.
 */

export interface ParallelBlock<T> {
  startIndex: number;
  items: T[];
}

export function groupParallelItems<T>(
  items: readonly T[],
  isParallel: (item: T) => boolean,
): ParallelBlock<T>[] {
  const blocks: ParallelBlock<T>[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (blocks.length === 0 || !isParallel(item)) {
      blocks.push({ startIndex: i, items: [item] });
    } else {
      blocks[blocks.length - 1].items.push(item);
    }
  }
  return blocks;
}

export function hasEffectiveParallelGroup<T>(
  items: readonly T[],
  isParallel: (item: T) => boolean,
): boolean {
  for (let i = 1; i < items.length; i++) {
    if (isParallel(items[i])) return true;
  }
  return false;
}
