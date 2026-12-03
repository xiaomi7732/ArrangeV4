import type { StoreOperationOptions, TodoItem, TodoItemWithId, TodoStore } from './types';

export async function updateItemWithOrder(
  store: Pick<TodoStore, 'updateItem' | 'updateItems'>,
  bookId: string,
  itemId: string,
  updates: Partial<TodoItem>,
  orderUpdates: ReadonlyMap<string, Partial<TodoItem>>,
  options?: StoreOperationOptions,
): Promise<{ items: TodoItemWithId[]; repairError?: unknown }> {
  const saved = await store.updateItem(bookId, itemId, updates, options);
  const peers = Array.from(orderUpdates, ([peerId, fields]) => ({ itemId: peerId, updates: fields }))
    .filter(peer => peer.itemId !== itemId);
  if (peers.length === 0) return { items: [saved] };
  try {
    return { items: [saved, ...await store.updateItems(bookId, peers, options)] };
  } catch (repairError) {
    return { items: [saved], repairError };
  }
}
