import { strict as assert } from 'node:assert';
import test from 'node:test';
// Relative import: the test build does not rewrite the "@/" path alias.
import { keepStoredOrder, matrixOrderUpdates, nextOrder, normalizeOrder, planDragOrder, planOrder, reorderVisibleItems, sortByPersistedOrder } from './orderUtils';
import type { TodoItemWithId } from './store/types';
import { updateItemWithOrder } from './store/updateItemWithOrder';

function item(id: string, extra: Partial<TodoItemWithId> = {}): TodoItemWithId {
  return {
    id,
    subject: id,
    status: 'new',
    urgent: false,
    important: false,
    ...extra,
  } as TodoItemWithId;
}

const bySubject = (a: TodoItemWithId, b: TodoItemWithId) => a.subject.localeCompare(b.subject);

test('drag planning protects untouched native peers without making them permanently unmanaged', () => {
  for (const field of ['matrixOrder', 'scrumOrder'] as const) {
    const native = item('Alpha', { dataNative: true });
    const active = item('Bravo', { [field]: 2048 });
    const planned = planDragOrder([active, native], field, bySubject, active.id);
    assert.ok(planned);
    assert.deepEqual(planned.changed.map(peer => peer.id), [active.id]);
    assert.equal(planned.items.find(peer => peer.id === native.id), native);
    assert.deepEqual(sortByPersistedOrder(planned.items, field, bySubject).map(peer => peer.id), [active.id, native.id]);
  }
});

test('an intentionally dragged native item can receive a rank while its native peers stay untouched', () => {
  for (const field of ['matrixOrder', 'scrumOrder'] as const) {
    const active = item('Zulu', { dataNative: true });
    const peer = item('Alpha', { dataNative: true });
    const planned = planDragOrder([active, peer], field, bySubject, active.id);
    assert.ok(planned);
    assert.deepEqual(planned.changed.map(item => item.id), [active.id]);
    assert.equal(planned.items.find(item => item.id === peer.id), peer);
  }
});

test('places an item with no saved order without tying one that has it', () => {
  const unordered = item('u');
  const saved = item('a', { matrixOrder: 1024 });
  const later = item('b', { matrixOrder: 2048 });

  const oneWay = sortByPersistedOrder([saved, unordered, later], 'matrixOrder', bySubject);
  const otherWay = sortByPersistedOrder([later, unordered, saved], 'matrixOrder', bySubject);

  assert.deepEqual(oneWay.map(i => i.id), ['u', 'a', 'b']);
  assert.deepEqual(otherWay.map(i => i.id), oneWay.map(i => i.id));
});

test('keeps items with no saved order in their fallback sequence', () => {
  const sorted = sortByPersistedOrder(
    [item('c'), item('a'), item('b')],
    'scrumOrder',
    bySubject,
  );
  assert.deepEqual(sorted.map(i => i.id), ['a', 'b', 'c']);
});

test('shows an unwritable item at its saved position, not its dragged one', () => {
  const stored = [item('u', { dataUnreadable: true }), item('a', { matrixOrder: 1024 })];
  const { items: normalized } = normalizeOrder([stored[1], stored[0]], 'matrixOrder');

  const shown = keepStoredOrder(normalized, stored, 'matrixOrder');

  assert.equal(shown.find(i => i.id === 'u')?.matrixOrder, undefined);
  assert.equal(shown.find(i => i.id === 'a')?.matrixOrder, 1024);
});

test('leaves readable items at their new position', () => {
  const stored = [item('a', { matrixOrder: 1024 }), item('b', { matrixOrder: 2048 })];
  const { items: normalized } = normalizeOrder([stored[1], stored[0]], 'matrixOrder');

  const shown = keepStoredOrder(normalized, stored, 'matrixOrder');

  assert.deepEqual(
    shown.map(i => [i.id, i.matrixOrder]),
    [['b', 1024], ['a', 2048]],
  );
});

test('finishing moves a Matrix item below all quadrant peers and survives a reload', () => {
  const active = item('active', { matrixOrder: 1024 });
  const peers = [
    active,
    item('hidden', { matrixOrder: 8192 }),
    item('already-finished', { status: 'finished', matrixOrder: 4096 }),
    item('legacy'),
    item('other-quadrant', { urgent: true, matrixOrder: 16384 }),
  ];
  const patches = matrixOrderUpdates(active, { status: 'finished' }, peers, bySubject);
  const reloaded = JSON.parse(JSON.stringify(peers.map(peer =>
    ({ ...peer, ...patches.get(peer.id), ...(peer.id === active.id ? { status: 'finished' } : {}) })
  ))) as TodoItemWithId[];
  const sorted = sortByPersistedOrder(
    reloaded.filter(peer => !peer.urgent),
    'matrixOrder',
    bySubject,
  );
  assert.equal(sorted.at(-1)?.id, active.id);
  assert.equal(patches.has('other-quadrant'), false);
});

test('finishing orders below legacy peers with missing or invalid saved positions', () => {
  const active = item('active');
  const peers = [
    active,
    item('a'),
    item('b', { matrixOrder: NaN }),
    item('c', { matrixOrder: Infinity }),
  ];
  const patches = matrixOrderUpdates(active, { status: 'finished' }, peers, bySubject);
  const sorted = sortByPersistedOrder(
    peers.map(peer => ({ ...peer, ...patches.get(peer.id) })),
    'matrixOrder',
    bySubject,
  );
  assert.equal(sorted.at(-1)?.id, active.id);
});

test('finishing while changing quadrant uses the destination quadrant order', () => {
  const active = item('active', { urgent: true, important: true, matrixOrder: 32768 });
  const peers = [
    active,
    item('source', { urgent: true, important: true, matrixOrder: 16384 }),
    item('destination', { important: true, matrixOrder: 8192 }),
  ];
  assert.deepEqual(
    matrixOrderUpdates(active, { status: 'finished', urgent: false }, peers, bySubject),
    new Map([
      ['active', { matrixOrder: 9216 }],
    ]),
  );
});

test('other status changes and edits to finished items preserve Matrix order', () => {
  const active = item('active', { matrixOrder: 1024 });
  for (const status of ['new', 'inProgress', 'blocked', 'cancelled'] as const) {
    assert.equal(matrixOrderUpdates(active, { status }, [active], bySubject).size, 0);
  }
  const finished = { ...active, status: 'finished' as const };
  assert.equal(matrixOrderUpdates(finished, { status: 'new' }, [finished], bySubject).size, 0);
  assert.equal(matrixOrderUpdates(finished, { status: 'finished' }, [finished], bySubject).size, 0);
  assert.equal(matrixOrderUpdates(finished, { subject: 'renamed' }, [finished], bySubject).size, 0);
});

test('quadrant changes still append without requiring a status change', () => {
  const active = item('active');
  assert.deepEqual(
    matrixOrderUpdates(active, { urgent: true }, [active, item('destination', { urgent: true })], bySubject),
    new Map([['active', { matrixOrder: 3072 }]]),
  );
});

test('finishing a legacy item preserves the relative order of its neighbors', () => {
  const active = item('a');
  const peers = [active, item('b', { matrixOrder: 1024 }), item('c')];
  assert.deepEqual(
    sortByPersistedOrder(peers, 'matrixOrder', bySubject).map(peer => peer.id),
    ['a', 'b', 'c'],
  );
  const patches = matrixOrderUpdates(active, { status: 'finished' }, peers, bySubject);
  const sorted = sortByPersistedOrder(
    peers.map(peer => ({ ...peer, ...patches.get(peer.id) })),
    'matrixOrder',
    bySubject,
  );
  assert.deepEqual(sorted.map(peer => peer.id), ['b', 'c', 'a']);
});

test('completion never queues order writes against unreadable peers', () => {
  const active = item('a');
  const patches = matrixOrderUpdates(
    active,
    { status: 'finished' },
    [active, item('damaged', { dataUnreadable: true, matrixOrder: 8192 })],
    bySubject,
  );
  assert.equal(patches.has('damaged'), false);
  assert.ok(patches.get(active.id)!.matrixOrder! > 8192);
});

test('finishing and moving a legacy card preserves its original source peer order', () => {
  const active = item('a');
  const peers = [active, item('b', { matrixOrder: 1024 }), item('c')];
  const updates = { status: 'finished' as const, urgent: true };
  const patches = matrixOrderUpdates(active, updates, peers, bySubject);
  const remaining = peers.filter(peer => peer.id !== active.id)
    .map(peer => ({ ...peer, ...patches.get(peer.id) }));
  assert.deepEqual(
    sortByPersistedOrder(remaining, 'matrixOrder', bySubject).map(peer => peer.id),
    ['b', 'c'],
  );
});

test('finishing preserves neighbors around an unreadable legacy card', () => {
  const active = item('a');
  const peers = [
    active,
    item('b', { matrixOrder: 1024 }),
    item('c', { dataUnreadable: true }),
  ];
  const patches = matrixOrderUpdates(active, { status: 'finished' }, peers, bySubject);
  assert.equal(patches.has('c'), false);
  assert.deepEqual(
    sortByPersistedOrder(
      peers.map(peer => ({ ...peer, ...patches.get(peer.id) })),
      'matrixOrder',
      bySubject,
    ).map(peer => peer.id),
    ['b', 'c', 'a'],
  );
});

test('finishing in a ranked quadrant writes only the finished card', () => {
  const peers = Array.from({ length: 100 }, (_, index) =>
    item(String(index), { matrixOrder: (index + 1) * 1024 }));
  const patches = matrixOrderUpdates(peers[0], { status: 'finished' }, peers, bySubject);
  assert.deepEqual([...patches.keys()], [peers[0].id]);
});

test('finishing never rewrites an unrelated Outlook event to preserve peer order', () => {
  const active = item('a');
  const peers = [
    active,
    item('b', { matrixOrder: 1024 }),
    item('outlook-meeting', { dataUnmanaged: true }),
  ];
  const patches = matrixOrderUpdates(active, { status: 'finished' }, peers, bySubject);
  assert.equal(patches.has('outlook-meeting'), false);
  assert.deepEqual(
    sortByPersistedOrder(
      peers.map(peer => ({ ...peer, ...patches.get(peer.id) })),
      'matrixOrder',
      bySubject,
    ).map(peer => peer.id),
    ['b', 'outlook-meeting', 'a'],
  );
});

test('repairing a legacy rank shift leaves already ordered saved peers untouched', () => {
  const active = item('a');
  const peers = [
    active,
    item('b', { matrixOrder: 1024 }),
    item('c'),
    ...Array.from({ length: 100 }, (_, index) =>
      item(`ranked-${index}`, { matrixOrder: (index + 4) * 1024 })),
  ];
  const patches = matrixOrderUpdates(active, { status: 'finished' }, peers, bySubject);
  assert.equal(patches.size, 2);
  assert.equal([...patches.keys()].some(id => id.startsWith('ranked-')), false);
  const expected = sortByPersistedOrder(peers, 'matrixOrder', bySubject)
    .filter(peer => peer.id !== active.id).map(peer => peer.id).concat(active.id);
  assert.deepEqual(
    sortByPersistedOrder(
      peers.map(peer => ({ ...peer, ...patches.get(peer.id) })),
      'matrixOrder',
      bySubject,
    ).map(peer => peer.id),
    expected,
  );
});

test('repair retains unaffected legacy ranks that keep protected peers ordered', () => {
  const active = item('b');
  const peers = [
    item('a'), active, item('c'),
    item('d', { dataUnreadable: true }),
    item('f', { dataUnreadable: true, matrixOrder: 1024 }),
    item('r', { matrixOrder: 2048 }),
  ];
  const before = sortByPersistedOrder(peers, 'matrixOrder', bySubject);
  const patches = matrixOrderUpdates(active, { status: 'finished' }, peers, bySubject);
  assert.equal(patches.has('d'), false);
  assert.equal(patches.has('f'), false);
  assert.deepEqual(
    sortByPersistedOrder(
      peers.map(peer => ({ ...peer, ...patches.get(peer.id) })),
      'matrixOrder',
      bySubject,
    ).map(peer => peer.id),
    before.filter(peer => peer.id !== active.id).map(peer => peer.id).concat(active.id),
  );
});

test('repair releases legacy anchors when saving another peer shifts their fallback rank', () => {
  const active = item('b');
  const peers = [item('a', { dataUnreadable: true, matrixOrder: 1024 }), active, item('c'), item('d')];
  const patches = matrixOrderUpdates(active, { status: 'finished' }, peers, bySubject);
  assert.deepEqual(
    sortByPersistedOrder(
      peers.map(peer => ({ ...peer, ...patches.get(peer.id) })),
      'matrixOrder',
      bySubject,
    ).map(peer => peer.id),
    ['a', 'c', 'd', 'b'],
  );
});

test('drag planning can place a writable card before an unranked external card', () => {
  for (const field of ['matrixOrder', 'scrumOrder'] as const) {
    const desired = [item('managed', { [field]: 2048 }), item('outlook', { dataUnmanaged: true })];
    const plan = planOrder(desired, field, bySubject);
    assert.ok(plan);
    assert.deepEqual(sortByPersistedOrder(plan.items, field, bySubject).map(peer => peer.id), ['managed', 'outlook']);
    assert.deepEqual(plan.changed.map(peer => peer.id), ['managed']);
  }
});

test('dragged positions remain stable when a legacy neighbor later leaves', () => {
  const desired = [item('a'), item('x', { matrixOrder: 3072 }), item('b')];
  const plan = planOrder(desired, 'matrixOrder', bySubject);
  assert.ok(plan);
  assert.deepEqual(
    sortByPersistedOrder(plan.items.filter(peer => peer.id !== 'a'), 'matrixOrder', bySubject)
      .map(peer => peer.id),
    ['x', 'b'],
  );
});

test('cross-quadrant planning releases a legacy card that shifts a protected fallback', () => {
  const desired = [
    item('b', { matrixOrder: 256 }), item('a'),
    item('c', { dataUnmanaged: true }),
    item('z', { dataUnreadable: true, matrixOrder: 1024 }),
  ];
  const plan = planOrder(desired, 'matrixOrder', bySubject);
  assert.ok(plan);
  assert.deepEqual(
    sortByPersistedOrder(plan.items, 'matrixOrder', bySubject).map(peer => peer.id),
    ['b', 'a', 'c', 'z'],
  );
  assert.equal(plan.changed.some(peer => peer.dataUnreadable || peer.dataUnmanaged), false);
});

test('repeated middle-card drags rebalance before rank precision is exhausted', () => {
  let peers = ['a', 'b', 'c', 'd'].map((id, index) => item(id, { matrixOrder: (index + 1) * 1024 }));
  for (let iteration = 0; iteration < 100; iteration += 1) {
    const desired = [peers[0], peers[2], peers[1], peers[3]];
    const plan = planOrder(desired, 'matrixOrder', bySubject);
    assert.ok(plan);
    assert.deepEqual(
      sortByPersistedOrder(plan.items, 'matrixOrder', bySubject).map(peer => peer.id),
      desired.map(peer => peer.id),
    );
    peers = plan.items;
  }
});

test('materializing a legacy rank preserves every remaining fallback anchor', () => {
  const desired = [
    item('a'),
    item('q', { dataUnreadable: true, matrixOrder: 1024 }),
    item('b'),
    item('p', { dataUnmanaged: true }),
    item('y', { matrixOrder: 5120 }),
    item('x', { matrixOrder: 4096 }),
  ];
  const plan = planOrder(desired, 'matrixOrder', bySubject);
  assert.ok(plan);
  assert.deepEqual(
    sortByPersistedOrder(plan.items, 'matrixOrder', bySubject).map(peer => peer.id),
    desired.map(peer => peer.id),
  );
  assert.equal(plan.changed.some(peer => peer.dataUnreadable || peer.dataUnmanaged), false);
});

test('completion releases a writable legacy anchor when tied ranks leave no usable slot', () => {
  const active = item('a');
  const peers = [
    active, item('b', { matrixOrder: 1024 }),
    item('c', { dataUnreadable: true, matrixOrder: 512 }), item('f'),
  ];
  const patches = matrixOrderUpdates(active, { status: 'finished' }, peers, bySubject);
  assert.deepEqual(
    sortByPersistedOrder(peers.map(peer => ({ ...peer, ...patches.get(peer.id) })), 'matrixOrder', bySubject)
      .map(peer => peer.id),
    ['c', 'b', 'f', 'a'],
  );
});

test('legacy materialization keeps room for cards between protected anchors', () => {
  const desired = [
    item('d', { dataUnreadable: true, matrixOrder: 512 }),
    item('e'), item('b', { matrixOrder: 2560 }),
    item('f', { dataUnmanaged: true }),
  ];
  const plan = planOrder(desired, 'matrixOrder', bySubject);
  assert.ok(plan);
  assert.deepEqual(
    sortByPersistedOrder(plan.items, 'matrixOrder', bySubject).map(peer => peer.id),
    ['d', 'e', 'b', 'f'],
  );
});

test('drag planning reconsiders which legacy anchor to retain before rejecting a feasible drop', () => {
  const desired = [
    item('echo'), item('alpha'), item('bravo'), item('charlie'),
    item('delta', { dataUnmanaged: true, matrixOrder: 3072 }),
    item('foxtrot', { dataUnreadable: true }),
  ];
  const plan = planOrder(desired, 'matrixOrder', bySubject);
  assert.ok(plan);
  assert.deepEqual(
    sortByPersistedOrder(plan.items, 'matrixOrder', bySubject).map(peer => peer.id),
    desired.map(peer => peer.id),
  );
  assert.equal(plan.changed.some(peer => peer.dataUnreadable || peer.dataUnmanaged), false);
});

test('completion repairs a shifted legacy rank instead of rewriting a hundred saved ranks', () => {
  const active = item('a');
  const peers = [
    active, item('b'),
    ...Array.from({ length: 100 }, (_, index) => item(`peer-${index}`, { matrixOrder: 600 + index * 5 })),
  ];
  const patches = matrixOrderUpdates(active, { status: 'finished' }, peers, bySubject);
  assert.deepEqual([...patches.keys()].sort(), ['a', 'b']);
  const before = sortByPersistedOrder(peers, 'matrixOrder', bySubject);
  assert.deepEqual(
    sortByPersistedOrder(peers.map(peer => ({ ...peer, ...patches.get(peer.id) })), 'matrixOrder', bySubject)
      .map(peer => peer.id),
    before.filter(peer => peer.id !== active.id).map(peer => peer.id).concat(active.id),
  );
});

test('drag planning prunes releases that cannot preserve a protected fallback rank', () => {
  const legacy = Array.from({ length: 25 }, (_, index) => item(`legacy-${String(index).padStart(2, '0')}`));
  const desired = [
    ...legacy.slice(1), legacy[0],
    item('ranked', { dataUnreadable: true, matrixOrder: 25 * 1024 }),
    item('zz-protected', { dataUnmanaged: true }),
  ];
  assert.equal(planOrder(desired, 'matrixOrder', bySubject), null);
});

test('drag planning persists integer ranks so Sheets formatting cannot round away the order', () => {
  const desired = [item('a', { matrixOrder: 1024 }), item('z'), item('b', { matrixOrder: 1025 })];
  const plan = planOrder(desired, 'matrixOrder', bySubject);
  assert.ok(plan);
  assert.equal(plan.changed.every(peer => Number.isInteger(peer.matrixOrder)), true);
  const formatted = plan.items.map(peer => ({ ...peer, matrixOrder: Math.round(peer.matrixOrder!) }));
  assert.deepEqual(
    sortByPersistedOrder(formatted, 'matrixOrder', bySubject).map(peer => peer.id),
    ['a', 'z', 'b'],
  );
});

test('integer drag planning can share the right protected rank when the tie-break permits it', () => {
  const desired = [
    item('Zulu', { dataUnmanaged: true, matrixOrder: 512 }),
    item('Alpha'),
    item('Bravo', { dataUnreadable: true, matrixOrder: 513 }),
  ];
  const plan = planOrder(desired, 'matrixOrder', bySubject);
  assert.ok(plan);
  assert.equal(plan.changed.find(peer => peer.id === 'Alpha')?.matrixOrder, 513);
  assert.deepEqual(
    sortByPersistedOrder(plan.items, 'matrixOrder', bySubject).map(peer => peer.id),
    ['Zulu', 'Alpha', 'Bravo'],
  );
});

test('drag planning retries retained legacy anchors when promotion leaves no integer slot', () => {
  const desired = [
    item('Zulu', { dataUnmanaged: true, matrixOrder: 511 }),
    item('Bravo'),
    item('Alpha', { matrixOrder: 500 }),
    item('Mike', { dataUnreadable: true }),
  ];
  const plan = planOrder(desired, 'matrixOrder', bySubject);
  assert.ok(plan);
  assert.deepEqual(
    sortByPersistedOrder(plan.items, 'matrixOrder', bySubject).map(peer => peer.id),
    ['Zulu', 'Bravo', 'Alpha', 'Mike'],
  );
  assert.equal(plan.changed.some(peer => peer.dataUnreadable || peer.dataUnmanaged), false);
});

test('drag planning checks integer-slot feasibility while choosing legacy anchors', () => {
  const desired = [
    item('Zulu', { dataUnmanaged: true, matrixOrder: 511 }),
    item('Charlie'), item('Delta'),
    item('Yankee', { matrixOrder: 2000 }),
    item('Mike', { dataUnreadable: true }),
    item('Bob', { matrixOrder: 4000 }),
    item('Aaron', { dataUnreadable: true, matrixOrder: 2561 }),
  ];
  const plan = planOrder(desired, 'matrixOrder', bySubject);
  assert.ok(plan);
  assert.deepEqual(
    sortByPersistedOrder(plan.items, 'matrixOrder', bySubject).map(peer => peer.id),
    desired.map(peer => peer.id),
  );
  assert.equal(plan.changed.some(peer => peer.dataUnreadable || peer.dataUnmanaged), false);
});

test('filtered drag prunes when the longest retained legacy sequence cannot reach a protected rank', () => {
  const legacy = Array.from({ length: 44 }, (_, index) => item(`Card ${String(index).padStart(2, '0')}`));
  const original = sortByPersistedOrder([
    ...legacy,
    item('Yanked', { dataUnreadable: true, matrixOrder: 31231 }),
    item('Zulu', { dataUnmanaged: true }),
  ], 'matrixOrder', bySubject);
  const visible = new Set(legacy.filter((_, index) => index % 2 === 0).map(peer => peer.id));
  const desired = reorderVisibleItems(original, visible, 'Card 00', 'Card 42');
  assert.equal(planOrder(desired, 'matrixOrder', bySubject), null);
});

test('fallback release candidates include stable earlier peers with equal comparisons', () => {
  const desired = [
    item('writable', { subject: 'Same' }),
    item('protected', { subject: 'Same', dataUnreadable: true }),
    item('z', { subject: 'Zulu', dataUnmanaged: true, matrixOrder: 1024 }),
  ];
  const plan = planOrder(desired, 'matrixOrder', bySubject);
  assert.ok(plan);
  assert.deepEqual(
    sortByPersistedOrder(plan.items, 'matrixOrder', bySubject).map(peer => peer.id),
    desired.map(peer => peer.id),
  );
});

test('feasibility bounds preserve intermediate fractional ranks on protected cards', () => {
  const desired = [
    item('Zulu', { dataUnmanaged: true, matrixOrder: 511.5 }),
    item('Yankee', { dataUnreadable: true, matrixOrder: 511.75 }),
    item('Alpha', { matrixOrder: 2000 }),
    item('Bravo', { dataUnmanaged: true }),
  ];
  const plan = planOrder(desired, 'matrixOrder', bySubject);
  assert.ok(plan);
  assert.equal(plan.changed.find(peer => peer.id === 'Alpha')?.matrixOrder, 512);
  assert.deepEqual(
    sortByPersistedOrder(plan.items, 'matrixOrder', bySubject).map(peer => peer.id),
    desired.map(peer => peer.id),
  );
});

test('finishing a task never takes ownership of an empty native Outlook appointment', () => {
  const active = item('Alpha');
  const peers = [
    active,
    item('Bravo', { matrixOrder: 600 }),
    item('Charlie', { matrixOrder: 800 }),
    item('Delta', { matrixOrder: 1024 }),
    item('Outlook appointment', { dataNative: true }),
  ];
  const patches = matrixOrderUpdates(active, { status: 'finished' }, peers, bySubject);
  assert.equal(patches.has('Outlook appointment'), false);
  const before = sortByPersistedOrder(peers, 'matrixOrder', bySubject);
  assert.deepEqual(
    sortByPersistedOrder(peers.map(peer => ({ ...peer, ...patches.get(peer.id) })), 'matrixOrder', bySubject)
      .map(peer => peer.id),
    before.filter(peer => peer.id !== active.id).map(peer => peer.id).concat(active.id),
  );
});

test('completion still moves to the bottom when protected legacy peers cannot be stabilized', () => {
  const active = item('Alpha');
  const peers = [
    active,
    item('Bravo', { dataUnmanaged: true, matrixOrder: 1024 }),
    item('Charlie', { dataNative: true }),
  ];
  const patches = matrixOrderUpdates(active, { status: 'finished' }, peers, bySubject);
  assert.deepEqual([...patches.keys()], ['Alpha']);
  const sorted = sortByPersistedOrder(
    peers.map(peer => ({ ...peer, ...patches.get(peer.id) })), 'matrixOrder', bySubject,
  );
  assert.equal(sorted.at(-1)?.id, active.id);
});

test('bounds feasible filtered legacy searches instead of blocking the board', () => {
  const protectedIds = new Set(['02', '03', '08', '10', '13', '17', '26']);
  const saved = new Map([['02', 5632], ['08', 5632], ['13', 29182], ['17', 24064]]);
  const peers = Array.from({ length: 34 }, (_, index) => {
    const id = String(index).padStart(2, '0');
    return item(id, { dataUnmanaged: protectedIds.has(id), matrixOrder: saved.get(id) });
  });
  const visibleIds = new Set(['05', '06', '07', '12', '15', '19', '20', '21', '22', '23', '25', '28', '29', '31', '32']);
  const full = sortByPersistedOrder(peers, 'matrixOrder', bySubject);
  const desired = reorderVisibleItems(full, visibleIds, '05', '32');
  let comparisons = 0;
  const planned = planOrder(desired, 'matrixOrder', (a, b) => {
    comparisons++;
    return bySubject(a, b);
  });
  assert.ok(comparisons < 200000, `${comparisons} comparisons exceeded the search budget`);
  if (planned) {
    assert.deepEqual(sortByPersistedOrder(planned.items, 'matrixOrder', bySubject).map(peer => peer.id), desired.map(peer => peer.id));
    assert.ok(planned.changed.every(peer => !protectedIds.has(peer.id)));
  }
});

test('bounds optional legacy promotion on a large protected board', () => {
  const peers = Array.from({ length: 5000 }, (_, index) =>
    item(String(index).padStart(4, '0'), { dataUnmanaged: index === 4999 }));
  const desired = reorderVisibleItems(peers, new Set(['0000', '0001']), '0000', '0001');
  let comparisons = 0;
  const planned = planOrder(desired, 'matrixOrder', (a, b) => {
    comparisons++;
    return bySubject(a, b);
  });
  assert.ok(comparisons < 250000, `${comparisons} comparisons exceeded the promotion budget`);
  if (planned) {
    assert.deepEqual(sortByPersistedOrder(planned.items, 'matrixOrder', bySubject).map(peer => peer.id), desired.map(peer => peer.id));
  }
});

test('finishes without quadratic peer repairs on a large native calendar', () => {
  const active = item('0000');
  const peers = [
    active,
    item('0001', { matrixOrder: 600 }),
    ...Array.from({ length: 4998 }, (_, index) =>
      item(String(index + 2).padStart(4, '0'), { dataNative: true })),
  ];
  const patches = matrixOrderUpdates(active, { status: 'finished' }, peers, bySubject);
  assert.deepEqual([...patches.keys()], [active.id]);
  assert.equal(sortByPersistedOrder(
    peers.map(peer => ({ ...peer, ...patches.get(peer.id) })), 'matrixOrder', bySubject,
  ).at(-1)?.id, active.id);
});

test('repeated drags keep writable ranks distinct across later title edits', () => {
  let current = normalizeOrder(['Alpha', 'Bravo', 'Charlie', 'Delta'].map(id => item(id)), 'matrixOrder').items;
  for (let index = 0; index < 40; index++) {
    const desired = reorderVisibleItems(current, new Set(['Bravo', 'Charlie']), 'Bravo', 'Charlie');
    const planned = planOrder(desired, 'matrixOrder', bySubject);
    assert.ok(planned);
    current = planned.items;
    assert.equal(new Set(current.map(peer => peer.matrixOrder)).size, current.length);
    const renamed = current.map(peer => peer.id === 'Charlie' ? { ...peer, subject: 'Aardvark' } : peer);
    assert.deepEqual(sortByPersistedOrder(renamed, 'matrixOrder', bySubject).map(peer => peer.id), current.map(peer => peer.id));
  }
});

test('allocates distinct writable ranks across protected boundary ties', () => {
  const desired = [
    item('Z', { matrixOrder: 1, dataUnmanaged: true }),
    item('A', { matrixOrder: 0 }),
    item('B', { matrixOrder: 2, dataUnmanaged: true }),
    item('C', { matrixOrder: 3 }),
    item('D', { matrixOrder: 3, dataUnmanaged: true }),
  ];
  const planned = planOrder(desired, 'matrixOrder', bySubject);
  assert.ok(planned);
  assert.deepEqual(sortByPersistedOrder(planned.items, 'matrixOrder', bySubject).map(peer => peer.id), desired.map(peer => peer.id));
  assert.equal(new Set(planned.items.filter(peer => !peer.dataUnmanaged).map(peer => peer.matrixOrder)).size, 2);
  assert.ok(planned.changed.every(peer => !peer.dataUnmanaged));
});

test('reserves an exact protected gap by lowering a writable prefix', () => {
  const desired = [
    item('a', { matrixOrder: 1024 }),
    item('b', { matrixOrder: 1024, dataUnmanaged: true }),
    item('c', { matrixOrder: 3000 }),
    item('d', { matrixOrder: 1024, dataUnmanaged: true }),
    item('f', { matrixOrder: 2000, dataUnmanaged: true }),
    item('e', { matrixOrder: 2001 }),
    item('g', { matrixOrder: 2001, dataUnmanaged: true }),
  ];
  const planned = planOrder(desired, 'matrixOrder', bySubject);
  assert.ok(planned);
  assert.deepEqual(sortByPersistedOrder(planned.items, 'matrixOrder', bySubject).map(peer => peer.id), desired.map(peer => peer.id));
  assert.ok(planned.items.find(peer => peer.id === 'a')!.matrixOrder! < 1024);
  assert.equal(planned.items.find(peer => peer.id === 'c')!.matrixOrder, 1024);
  assert.ok(planned.changed.every(peer => !peer.dataUnmanaged));
});

test('a failed primary save never writes optional peer repairs', async () => {
  const calls: string[] = [];
  await assert.rejects(updateItemWithOrder({
    async updateItem() { calls.push('primary'); throw new Error('Save failed'); },
    async updateItems() { calls.push('peers'); return []; },
  }, 'cal:book', 'a', { status: 'finished' }, new Map([['b', { matrixOrder: -512 }]])), /Save failed/);
  assert.deepEqual(calls, ['primary']);
});

test('a successful finish remains successful when optional peer repairs fail', async () => {
  const calls: string[] = [];
  const failure = new Error('Peer write failed');
  const saved = item('a', { status: 'finished', matrixOrder: 4096 });
  const result = await updateItemWithOrder({
    async updateItem() { calls.push('primary'); return saved; },
    async updateItems() { calls.push('peers'); throw failure; },
  }, 'cal:book', 'a', { status: 'finished' }, new Map([['b', { matrixOrder: -512 }]]));
  assert.deepEqual(calls, ['primary', 'peers']);
  assert.deepEqual(result.items, [saved]);
  assert.equal(result.repairError, failure);
});

test('successful order repairs follow the primary save and exclude its id', async () => {
  const saved = item('a', { status: 'finished' });
  const peer = item('b', { matrixOrder: -512 });
  const result = await updateItemWithOrder({
    async updateItem() { return saved; },
    async updateItems(_bookId, patches) {
      assert.deepEqual(patches, [{ itemId: 'b', updates: { matrixOrder: -512 } }]);
      return [peer];
    },
  }, 'cal:book', 'a', { status: 'finished' }, new Map([
    ['a', { matrixOrder: 4096 }], ['b', { matrixOrder: -512 }],
  ]));
  assert.deepEqual(result.items, [saved, peer]);
  assert.equal('repairError' in result, false);
});

test('completion append remains strictly below very large finite peer ranks', () => {
  const active = item('Alpha');
  const peers = [active, item('Bravo', { matrixOrder: 1e20 })];
  const patches = matrixOrderUpdates(active, { status: 'finished' }, peers, bySubject);
  assert.ok(patches.get(active.id)!.matrixOrder! > 1e20);
  assert.equal(
    sortByPersistedOrder(peers.map(peer => ({ ...peer, ...patches.get(peer.id) })), 'matrixOrder', bySubject)
      .at(-1)?.id,
    active.id,
  );
});

test('completion refuses an unrepresentable append rather than claiming the task moved', () => {
  const active = item('Alpha');
  const peers = [active, item('Bravo', { dataUnmanaged: true, matrixOrder: Number.MAX_VALUE })];
  assert.throws(() => matrixOrderUpdates(active, { status: 'finished' }, peers, bySubject), /too large/);
});

test('all append callers reject an unrepresentable rank instead of serializing Infinity', () => {
  for (const field of ['matrixOrder', 'scrumOrder'] as const) {
    assert.throws(() => nextOrder([item('peer', { [field]: Number.MAX_VALUE })], field), /too large/);
  }
});

test('drag interpolation remains finite across extreme opposite-sign saved ranks', () => {
  const desired = [
    item('L', { matrixOrder: -Number.MAX_VALUE }),
    item('Z', { matrixOrder: Number.MAX_VALUE }),
    item('A', { dataUnmanaged: true, matrixOrder: Number.MAX_VALUE }),
  ];
  const plan = planOrder(desired, 'matrixOrder', bySubject);
  assert.ok(plan);
  assert.equal(plan.changed.every(peer => Number.isFinite(peer.matrixOrder)), true);
  assert.deepEqual(
    sortByPersistedOrder(plan.items, 'matrixOrder', bySubject).map(peer => peer.id),
    ['L', 'Z', 'A'],
  );
});

test('dense rank planning advances by a representable integer above the safe-integer boundary', () => {
  const lower = 2 ** 53;
  const desired = [
    item('A', { dataUnmanaged: true, matrixOrder: lower }),
    item('Z', { matrixOrder: lower + 2 }),
    item('Y', { matrixOrder: lower + 2 }),
    item('B', { dataUnreadable: true, matrixOrder: lower + 4 }),
  ];
  const plan = planOrder(desired, 'matrixOrder', bySubject);
  assert.ok(plan);
  assert.deepEqual(
    sortByPersistedOrder(plan.items, 'matrixOrder', bySubject).map(peer => peer.id),
    ['A', 'Z', 'Y', 'B'],
  );
  assert.equal(plan.changed.every(peer => Number.isFinite(peer.matrixOrder)), true);
});

test('append can use the last finite rank when preferred spacing would overflow', () => {
  const almostMaximum = Number.MAX_VALUE - 2 ** 971;
  const rank = nextOrder([item('peer', { matrixOrder: almostMaximum })], 'matrixOrder');
  assert.equal(rank, Number.MAX_VALUE);
  assert.ok(rank > almostMaximum);
});

test('drag planning can allocate before a large negative protected rank', () => {
  const protectedRank = -(2 ** 65);
  const desired = [
    item('Zulu', { matrixOrder: 1024 }),
    item('Bravo', { dataUnmanaged: true, matrixOrder: protectedRank }),
  ];
  const plan = planOrder(desired, 'matrixOrder', bySubject);
  assert.ok(plan);
  assert.ok(plan.items[0].matrixOrder! < protectedRank);
  assert.deepEqual(
    sortByPersistedOrder(plan.items, 'matrixOrder', bySubject).map(peer => peer.id),
    ['Zulu', 'Bravo'],
  );
});
