const SNAPSHOTS_URL = 'https://btcnodes.io/api/v1/snapshots/';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function readSnapshot(body, now) {
  if (!Array.isArray(body?.results)) throw Error('Missing reachable-node snapshots');

  const points = new Map();
  for (const point of body.results) {
    if (!Number.isSafeInteger(point?.timestamp)) continue;
    const time = point.timestamp * 1000;
    const count = point.total_nodes;
    if (Number.isSafeInteger(time) && time > 0 && time <= now + MINUTE &&
        Number.isSafeInteger(count) && count > 0) {
      points.set(time, count);
    }
  }
  const sorted = [...points].sort(([left], [right]) => left - right);
  if (!sorted.length) throw Error('Missing dated node snapshot');

  const [snapshotAt, count] = sorted.at(-1);
  const target = snapshotAt - 24 * HOUR;
  const previous = sorted.slice(0, -1).reduce((closest, point) => {
    const distance = Math.abs(point[0] - target);
    return distance <= 2 * HOUR && (!closest || distance < Math.abs(closest[0] - target))
      ? point : closest;
  }, null);

  return { snapshotAt, count, comparison: previous && { snapshotAt: previous[0], count: previous[1] } };
}

async function readNodeAddresses(fetcher, snapshot, signal) {
  const timestamp = snapshot.snapshotAt / 1000;
  const response = await fetcher(`${SNAPSHOTS_URL}${timestamp}/`, { signal });
  if (!response.ok) throw Error('Node address snapshot unavailable');
  const body = await response.json();
  if (body?.timestamp !== timestamp || body.total_nodes !== snapshot.count ||
      !body.nodes || typeof body.nodes !== 'object' || Array.isArray(body.nodes)) {
    throw Error('Invalid node address snapshot');
  }

  const addresses = Object.keys(body.nodes);
  if (addresses.length !== snapshot.count) throw Error('Incomplete node address snapshot');
  return new Set(addresses);
}

async function compareNodeAddresses(fetcher, snapshot, signal) {
  const [current, previous] = await Promise.all([
    readNodeAddresses(fetcher, snapshot, signal),
    readNodeAddresses(fetcher, snapshot.comparison, signal),
  ]);

  let appeared = 0;
  for (const address of current) {
    if (!previous.has(address)) appeared++;
  }
  return { appeared, disappeared: previous.size - (current.size - appeared) };
}

export function createBitcoinNetworkService({ fetcher = fetch, clock = Date.now } = {}) {
  let snapshot = null;
  let pending;
  let retryAt = 0;
  let unavailable = false;

  return async function getBitcoinNetwork() {
    if (clock() >= retryAt && !pending) {
      pending = (async () => {
        try {
          const response = await fetcher(SNAPSHOTS_URL + '?limit=48', { signal: AbortSignal.timeout(8_000) });
          if (!response.ok) throw Error('Node provider unavailable');
          const next = readSnapshot(await response.json(), clock());
          if (snapshot && next.snapshotAt < snapshot.snapshotAt) throw Error('Older node snapshot');
          if (next.comparison) {
            const samePair = snapshot?.snapshotAt === next.snapshotAt && snapshot.count === next.count &&
              snapshot.comparison?.snapshotAt === next.comparison.snapshotAt &&
              snapshot.comparison.count === next.comparison.count;
            if (samePair && snapshot.nodeTotals) {
              next.nodeTotals = snapshot.nodeTotals;
            } else {
              try {
                next.nodeTotals = await compareNodeAddresses(fetcher, next, AbortSignal.timeout(16_000));
              } catch {
                next.nodeTotals = null;
              }
            }
          }
          snapshot = next;
          unavailable = false;
        } catch {
          unavailable = true;
        }
        retryAt = clock() + (unavailable ? MINUTE : 5 * MINUTE);
      })().finally(() => { pending = null; });
    }
    if (pending) await pending;
    const status = !snapshot ? 'unavailable' : unavailable || clock() - snapshot.snapshotAt > 3 * HOUR
      ? 'stale' : 'ready';
    return { status, snapshot };
  };
}

export function bitcoinNetworkPlugin() {
  function attach(server) {
    const getBitcoinNetwork = createBitcoinNetworkService();
    server.middlewares.use('/api/bitcoin-network', async (request, response) => {
      response.setHeader('Content-Type', 'application/json');
      response.setHeader('Cache-Control', 'no-store');
      if (request.method !== 'GET') {
        response.statusCode = 405;
        response.setHeader('Allow', 'GET');
        response.end(JSON.stringify({ error: 'Method not allowed' }));
        return;
      }
      response.end(JSON.stringify(await getBitcoinNetwork()));
    });
  }
  return { name: 'bitcoin-network-health', configureServer: attach, configurePreviewServer: attach };
}
