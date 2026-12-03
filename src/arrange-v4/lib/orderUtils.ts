import type { TodoItem, TodoItemWithId } from '@/lib/store/types';

export type OrderField = 'matrixOrder' | 'scrumOrder';

const ORDER_STEP = 1024;

function nextInteger(value: number): number {
  const rounded = Math.ceil(value);
  if (rounded > value) return rounded;
  if (Number.isSafeInteger(rounded)) return rounded + 1;
  // Above the safe-integer range, advance one IEEE-754 value rather than add 1.
  const buffer = new DataView(new ArrayBuffer(8));
  buffer.setFloat64(0, rounded);
  const bits = buffer.getBigUint64(0);
  buffer.setBigUint64(0, rounded > 0 ? bits + BigInt(1) : bits - BigInt(1));
  return buffer.getFloat64(0);
}

export function sortByPersistedOrder(
  items: TodoItemWithId[],
  field: OrderField,
  fallbackCompare: (a: TodoItemWithId, b: TodoItemWithId) => number,
): TodoItemWithId[] {
  // Offset legacy fallback positions from the default whole-step saved ranks.
  const fallbackRank = new Map(
    items
      .filter(item => {
        const order = item[field];
        return typeof order !== 'number' || !Number.isFinite(order);
      })
      .sort(fallbackCompare)
      .map((item, index) => [item.id, (index + 1) * ORDER_STEP - ORDER_STEP / 2]),
  );

  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const aOrder = a.item[field];
      const bOrder = b.item[field];
      const aRank = typeof aOrder === 'number' && Number.isFinite(aOrder)
        ? aOrder
        : fallbackRank.get(a.item.id) ?? 0;
      const bRank = typeof bOrder === 'number' && Number.isFinite(bOrder)
        ? bOrder
        : fallbackRank.get(b.item.id) ?? 0;
      if (aRank !== bRank) return aRank - bRank;

      const fallback = fallbackCompare(a.item, b.item);
      return fallback !== 0 ? fallback : a.index - b.index;
    })
    .map(({ item }) => item);
}

export function reorderVisibleItems(
  fullItems: TodoItemWithId[],
  visibleIds: Set<string>,
  activeId: string,
  overId: string,
): TodoItemWithId[] {
  const visible = fullItems.filter(item => visibleIds.has(item.id));
  const oldIndex = visible.findIndex(item => item.id === activeId);
  const newIndex = visible.findIndex(item => item.id === overId);
  if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return fullItems;

  const reorderedVisible = [...visible];
  const [moved] = reorderedVisible.splice(oldIndex, 1);
  reorderedVisible.splice(newIndex, 0, moved);

  let visibleIndex = 0;
  return fullItems.map(item => (
    visibleIds.has(item.id) ? reorderedVisible[visibleIndex++] : item
  ));
}

export function moveBetweenContainers(
  sourceItems: TodoItemWithId[],
  destinationItems: TodoItemWithId[],
  activeId: string,
  overId?: string,
  insertAfter = false,
): { source: TodoItemWithId[]; destination: TodoItemWithId[] } {
  const source = [...sourceItems];
  const activeIndex = source.findIndex(item => item.id === activeId);
  if (activeIndex < 0) return { source: sourceItems, destination: destinationItems };

  const [moved] = source.splice(activeIndex, 1);
  const destination = [...destinationItems];
  const overIndex = overId ? destination.findIndex(item => item.id === overId) : -1;
  const insertionIndex = overIndex >= 0 ? overIndex + (insertAfter ? 1 : 0) : destination.length;
  destination.splice(insertionIndex, 0, moved);
  return { source, destination };
}

export function normalizeOrder(
  items: TodoItemWithId[],
  field: OrderField,
): { items: TodoItemWithId[]; changed: TodoItemWithId[] } {
  const changed: TodoItemWithId[] = [];
  const normalized = items.map((item, index) => {
    const order = (index + 1) * ORDER_STEP;
    if (item[field] === order) return item;
    const updated = { ...item, [field]: order };
    changed.push(updated);
    return updated;
  });
  return { items: normalized, changed };
}

/**
 * Puts back the saved order of any item the stores refuse to write.
 *
 * An item whose payload could not be read is left out of the write, so showing
 * it at its new position would be a lie the next read undoes. Keeping the saved
 * value means the board shows straight away what a refresh would show.
 */
export function keepStoredOrder(
  replacements: TodoItemWithId[],
  items: readonly TodoItemWithId[],
  field: OrderField,
): TodoItemWithId[] {
  const stored = new Map(items.map(item => [item.id, item]));
  return replacements.map(item => {
    const original = stored.get(item.id);
    if ((!original?.dataUnreadable && !original?.dataUnmanaged) || original[field] === item[field]) return item;
    return { ...item, [field]: original[field] };
  });
}

export function replaceItems(
  allItems: TodoItemWithId[],
  replacements: TodoItemWithId[],
): TodoItemWithId[] {
  const byId = new Map(replacements.map(item => [item.id, item]));
  return allItems.map(item => byId.get(item.id) ?? item);
}

export function nextOrder(items: TodoItemWithId[], field: OrderField): number {
  const maxPersisted = items.reduce((max, item) => {
    const order = item[field];
    return typeof order === 'number' && Number.isFinite(order) ? Math.max(max, order) : max;
  }, 0);
  const base = Math.max(maxPersisted, (items.length + 1) * ORDER_STEP);
  const preferred = Math.ceil(base + Math.max(ORDER_STEP, Math.abs(base) * Number.EPSILON));
  const order = Number.isFinite(preferred) ? preferred : nextInteger(base);
  if (!Number.isFinite(order) || order <= base) {
    throw new Error('The saved order is too large to move this item to the bottom safely.');
  }
  return order;
}

/** Best effort: null means no safe plan was found, not that none can exist. */
export function planOrder(
  items: TodoItemWithId[],
  field: OrderField,
  fallbackCompare: (a: TodoItemWithId, b: TodoItemWithId) => number,
  persistLegacy = true,
): ReturnType<typeof normalizeOrder> | null {
  const exhausted = Symbol('order planning budget');
  let remaining = 100000;
  const spend = (cost = 1) => {
    remaining -= cost;
    if (remaining < 0) throw exhausted;
  };
  try {
    return planOrderWithinBudget(items, field, (a, b) => {
      spend();
      return fallbackCompare(a, b);
    }, persistLegacy, spend);
  } catch (error) {
    if (error === exhausted) return null;
    throw error;
  }
}

function planOrderWithinBudget(
  items: TodoItemWithId[],
  field: OrderField,
  fallbackCompare: (a: TodoItemWithId, b: TodoItemWithId) => number,
  persistLegacy: boolean,
  spend: (cost?: number) => void,
): ReturnType<typeof normalizeOrder> | null {
  const protectedItem = (item: TodoItemWithId) => item.dataUnreadable || item.dataUnmanaged;
  const indices = new Map(items.map((item, index) => [item.id, index]));
  const canFitBetween = (
    left: TodoItemWithId, right: TodoItemWithId, leftRank: number, rightRank: number,
  ) => {
    spend();
    let rank = leftRank;
    let previous = left;
    for (let index = indices.get(left.id)! + 1; index < indices.get(right.id)!; index += 1) {
      spend();
      const item = items[index];
      const saved = item[field];
      if (protectedItem(item) && typeof saved === 'number' && Number.isFinite(saved)) {
        if (saved < rank || (saved === rank && fallbackCompare(previous, item) > 0)) return false;
        rank = saved;
      } else {
        const next = Math.ceil(rank);
        rank = next === rank && (!protectedItem(previous) || fallbackCompare(previous, item) > 0) ? nextInteger(rank) : next;
      }
      previous = item;
    }
    return rank < rightRank || (rank === rightRank &&
      (protectedItem(previous) || protectedItem(right)) && fallbackCompare(previous, right) <= 0);
  };
  let missing = new Set(items.filter(item => !Number.isFinite(item[field])).map(item => item.id));
  if (persistLegacy && !items.some(protectedItem)) missing.clear();
  const rejected = new Set<string>();
  let searchWork = 20000;
  const solve = (retained: Set<string>): { missing: Set<string>; anchors: Map<string, number> } | null => {
    spend(items.length);
    // Reject pathological drops rather than exploring legacy subsets on the UI thread.
    searchWork -= Math.max(1, items.length);
    if (searchWork < 0) return null;
    const key = items.filter(item => retained.has(item.id)).map(item => indices.get(item.id)).join(',');
    if (rejected.has(key)) return null;
    const fallbacks = new Map(items.filter(item => retained.has(item.id)).sort(fallbackCompare)
      .map((item, index) => [item.id, (index + 1) * ORDER_STEP - ORDER_STEP / 2]));
    const anchors = new Map(items.filter(item => protectedItem(item) || retained.has(item.id))
      .map(item => [item.id, fallbacks.get(item.id) ?? item[field]!]));
    const fixed = items.filter(protectedItem);
    // A retained legacy card must follow fallback order. Its longest increasing
    // prefix bounds how high any remaining choice can place a protected card.
    const tails: number[] = [];
    const maximumRanks = new Map<string, number>();
    for (const item of items) {
      const rank = fallbacks.get(item.id);
      if (rank === undefined) continue;
      let low = 0;
      let high = tails.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (tails[middle] < rank) low = middle + 1;
        else high = middle;
      }
      tails[low] = rank;
      maximumRanks.set(item.id, (low + 1) * ORDER_STEP - ORDER_STEP / 2);
    }
    for (const [index, right] of fixed.entries()) {
      const maximumRank = maximumRanks.get(right.id);
      if (maximumRank === undefined) continue;
      if (fixed.slice(0, index).some(left => {
        spend();
        return !retained.has(left.id) &&
          !canFitBetween(left, right, anchors.get(left.id)!, maximumRank);
      })) {
        rejected.add(key);
        return null;
      }
    }
    for (let index = 1; index < fixed.length; index += 1) {
      const left = fixed[index - 1];
      const right = fixed[index];
      if (!canFitBetween(left, right, anchors.get(left.id)!, anchors.get(right.id)!) &&
          (!retained.has(left.id) || retained.has(right.id))) {
        rejected.add(key);
        return null;
      }
    }
    let previous: TodoItemWithId | undefined;
    for (const item of items) {
      if (!anchors.has(item.id)) continue;
      if (previous) {
        if (!canFitBetween(previous, item, anchors.get(previous.id)!, anchors.get(item.id)!)) {
          const candidates = [previous, item, ...items.filter(peer =>
            retained.has(previous!.id) &&
            (fallbacks.get(peer.id) ?? Infinity) < fallbacks.get(previous!.id)!)];
          for (const peer of candidates) {
            if (searchWork < 0) return null;
            if (!retained.has(peer.id) || protectedItem(peer)) continue;
            const next = new Set(retained);
            next.delete(peer.id);
            const solution = solve(next);
            if (solution) return solution;
          }
          rejected.add(key);
          return null;
        }
      }
      previous = item;
    }
    return { missing: retained, anchors };
  };
  const solution = solve(missing);
  if (!solution) return null;
  missing = solution.missing;
  let anchors = solution.anchors;
  const retainedAnchors = new Map(anchors);
  if (persistLegacy) {
    for (const candidate of items.filter(item => missing.has(item.id) && !protectedItem(item))) {
      searchWork -= Math.max(1, items.length);
      if (searchWork < 0) break;
      const tentative = new Set(missing);
      tentative.delete(candidate.id);
      const ranks = new Map(items.filter(item => tentative.has(item.id)).sort(fallbackCompare)
        .map((item, index) => [item.id, (index + 1) * ORDER_STEP - ORDER_STEP / 2]));
      const fixed = items.filter(item => protectedItem(item) || tentative.has(item.id));
      const consistent = fixed.every((item, index) => {
        if (index === 0) return true;
        const previous = fixed[index - 1];
        return canFitBetween(
          previous, item,
          ranks.get(previous.id) ?? previous[field]!,
          ranks.get(item.id) ?? item[field]!,
        );
      });
      if (consistent) missing.delete(candidate.id);
    }
    const ranks = new Map(items.filter(item => missing.has(item.id)).sort(fallbackCompare)
      .map((item, index) => [item.id, (index + 1) * ORDER_STEP - ORDER_STEP / 2]));
    anchors = new Map(items.filter(item => protectedItem(item) || missing.has(item.id))
      .map(item => [item.id, ranks.get(item.id) ?? item[field]!]));
  }
  const requiredAnchors = new Map(anchors);

  const rightBounds: number[] = [];
  let rightBound = Infinity;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    rightBounds[index] = rightBound;
    rightBound = anchors.get(items[index].id) ?? rightBound;
  }
  let previousRank = -Infinity;
  for (const [index, item] of items.entries()) {
    const saved = item[field];
    if (!anchors.has(item.id) && typeof saved === 'number' && Number.isFinite(saved) &&
        saved > previousRank && saved < rightBounds[index]) {
      anchors.set(item.id, saved);
    }
    previousRank = anchors.get(item.id) ?? previousRank;
  }
  const assign = (positions: Map<string, number>, dense = false, lowerPrefix = false) => {
    const changed: TodoItemWithId[] = [];
    const planned = [...items];
    const usedRanks = new Set(items.filter(item => !protectedItem(item) && positions.has(item.id))
      .map(item => positions.get(item.id)!));
    let leftRank: number | undefined;
    let start = 0;
    for (let end = 0; end <= items.length; end += 1) {
      const anchor = items[end];
      if (anchor && !positions.has(anchor.id)) continue;
      const rightRank = anchor ? positions.get(anchor.id) : undefined;
      const count = end - start;
      const step = leftRank !== undefined && rightRank !== undefined
        ? (rightRank - leftRank) / (count + 1)
        : ORDER_STEP;
      const base = leftRank ?? (rightRank !== undefined ? rightRank - (count + 1) * step : 0);
      let backward: Map<number, number> | undefined;
      if (dense && leftRank === undefined && rightRank !== undefined) {
        backward = new Map();
        let next = anchor;
        let nextOrder = rightRank;
        for (let index = end - 1; index >= start; index -= 1) {
          const item = items[index];
          let order = Math.floor(nextOrder);
          if (order === nextOrder && (lowerPrefix || (!protectedItem(item) && !protectedItem(next)) ||
              fallbackCompare(item, next) > 0)) order = -nextInteger(-nextOrder);
          while (usedRanks.has(order)) {
            spend();
            order = -nextInteger(-order);
          }
          if (!Number.isFinite(order)) return null;
          usedRanks.add(order);
          backward.set(index, order);
          next = item;
          nextOrder = order;
        }
      }
      for (let index = start; index < end; index += 1) {
        const item = items[index];
        let order = backward?.get(index) ?? Math.floor(base + (index - start + 1) * step);
        if (!Number.isFinite(step) && leftRank !== undefined && rightRank !== undefined) {
          const fraction = (index - start + 1) / (count + 1);
          order = Math.floor(leftRank * (1 - fraction) + rightRank * fraction);
        }
        if (dense && !backward && index > 0) {
          const previous = planned[index - 1];
          const previousOrder = positions.get(previous.id) ?? previous[field]!;
          order = Math.ceil(previousOrder);
          if (order === previousOrder && ((!protectedItem(previous) && !protectedItem(item)) ||
              fallbackCompare(previous, item) > 0)) order = nextInteger(previousOrder);
        }
        while (dense && !backward && usedRanks.has(order)) {
          spend();
          order = nextInteger(order);
        }
        if (!Number.isFinite(order)) return null;
        usedRanks.add(order);
        if (item[field] !== order) {
          planned[index] = { ...item, [field]: order };
          changed.push(planned[index]);
        }
      }
      leftRank = rightRank;
      start = end + 1;
    }
    const writableRanks = new Set<number>();
    for (const item of planned) {
      if (protectedItem(item) || !Number.isFinite(item[field])) continue;
      const rank = item[field]!;
      if (writableRanks.has(rank)) return null;
      writableRanks.add(rank);
    }
    const sorted = sortByPersistedOrder(planned, field, fallbackCompare);
    return sorted.every((item, index) => item.id === items[index].id)
      ? { items: planned, changed }
      : null;
  };
  return assign(anchors) ?? assign(requiredAnchors) ??
    assign(anchors, true) ?? assign(requiredAnchors, true) ??
    assign(retainedAnchors) ?? assign(retainedAnchors, true) ??
    assign(anchors, true, true) ?? assign(requiredAnchors, true, true) ??
    assign(retainedAnchors, true, true);
}

export function planDragOrder(
  items: TodoItemWithId[],
  field: OrderField,
  fallbackCompare: (a: TodoItemWithId, b: TodoItemWithId) => number,
  activeId: string,
): ReturnType<typeof planOrder> {
  const protectedPeers = new Map(items.filter(item => item.id !== activeId && item.dataNative)
    .map(item => [item.id, item]));
  const planned = planOrder(items.map(item => protectedPeers.has(item.id)
    ? { ...item, dataUnmanaged: true } : item), field, fallbackCompare);
  return planned && {
    items: planned.items.map(item => protectedPeers.get(item.id) ?? item),
    changed: planned.changed,
  };
}

export function matrixOrderUpdates(
  item: TodoItemWithId,
  updates: Partial<TodoItem>,
  items: TodoItemWithId[],
  fallbackCompare: (a: TodoItemWithId, b: TodoItemWithId) => number,
): Map<string, Partial<TodoItem>> {
  const urgent = updates.urgent ?? Boolean(item.urgent);
  const important = updates.important ?? Boolean(item.important);
  const changedQuadrant = urgent !== Boolean(item.urgent) || important !== Boolean(item.important);
  const justFinished = updates.status === 'finished' && item.status !== 'finished';
  const patches = new Map<string, Partial<TodoItem>>();
  if (!changedQuadrant && !justFinished) return patches;
  const protectedItems = items.map(peer => peer.id !== item.id && peer.dataNative
    ? { ...peer, dataUnmanaged: true }
    : peer);

  const peers = items.filter(peer =>
    peer.id !== item.id &&
    Boolean(peer.urgent) === urgent &&
    Boolean(peer.important) === important
  );
  if (!justFinished) {
    patches.set(item.id, { matrixOrder: nextOrder(peers, 'matrixOrder') });
    return patches;
  }

  const destination = sortByPersistedOrder(
    protectedItems.filter(peer =>
      Boolean(peer.urgent) === urgent &&
      Boolean(peer.important) === important
    ),
    'matrixOrder',
    fallbackCompare,
  ).filter(peer => peer.id !== item.id);
  const groups = [destination];
  if (changedQuadrant) {
    groups.push(sortByPersistedOrder(
      protectedItems.filter(peer =>
        Boolean(peer.urgent) === Boolean(item.urgent) &&
        Boolean(peer.important) === Boolean(item.important)
      ),
      'matrixOrder',
      fallbackCompare,
    ).filter(peer => peer.id !== item.id));
  }
  for (const group of groups) {
    const after = sortByPersistedOrder(group, 'matrixOrder', fallbackCompare);
    if (after.every((peer, index) => peer.id === group[index].id)) continue;
    const minimal = planOrder(group, 'matrixOrder', fallbackCompare, false);
    const stabilized = planOrder(group, 'matrixOrder', fallbackCompare);
    const planned = minimal && (!stabilized || minimal.changed.length <= stabilized.changed.length)
      ? minimal : stabilized;
    // A vanished legacy slot can invert two protected peers. Completing the
    // selected task must not require writing either peer to repair that order.
    for (const peer of planned?.changed ?? []) {
      patches.set(peer.id, { matrixOrder: peer.matrixOrder });
    }
  }
  if (!item.dataUnreadable) {
    const matrixOrder = Math.max(
      nextOrder(peers, 'matrixOrder'),
      nextOrder(peers.map(peer => ({ ...peer, ...patches.get(peer.id) })), 'matrixOrder'),
    );
    if (!Number.isFinite(matrixOrder)) {
      throw new Error('The saved order is too large to move this item to the bottom safely.');
    }
    patches.set(item.id, { matrixOrder });
  }
  return patches;
}
