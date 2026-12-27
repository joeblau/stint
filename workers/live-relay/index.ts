import { isRemoteDataRoot, normalizeDataRoot } from "@stint/replay-core/assets";
import { circuits, trackHashes } from "@stint/replay-core/catalog";
import { sha256 } from "@stint/replay-core/hash";
import { encodeFix, type Fix } from "@stint/replay-core/live/timeline";
import type { Circuit, Track } from "@stint/replay-core/types";
import { authenticate, Denied, type Broker } from "./mqtt";
import { bootstrap, NoRace, readBoundedBytes, type Session } from "./session";

export const LIVE_TRACK_LIMIT = 10_000_000;
export const OUTBOX_COALESCE_BYTES = 512 * 1024;
export const OUTBOX_MAX_BYTES = 2 * 1024 * 1024;
const SEQ_BLOCK_SIZE = 100_000;

interface Binding {
  fetch(request: Request): Promise<Response>;
}
export interface RelayEnv {
  LIVE_HUB: { idFromName(key: string): unknown; get(id: unknown): Binding };
  ASSETS: Binding;
  STINT_DATA_URL?: string;
}
interface DurableStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
}
type EdgeSocket = WebSocket & { accept(): void };
declare const WebSocketPair: new () => { 0: EdgeSocket; 1: EdgeSocket };
const denied = (status: number) => new Response(null, { status, headers: { "Cache-Control": "no-store" } });
export async function routeLive(request: Request, env: RelayEnv) {
  const url = new URL(request.url),
    id = url.searchParams.get("circuit");
  if (
    request.headers.get("origin") !== url.origin ||
    (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname))
  )
    return denied(403);
  if (!id || !circuits.some((c) => c.id === id) || url.searchParams.size !== 1) return denied(400);
  if (
    request.method !== "POST" &&
    (request.method !== "GET" || request.headers.get("upgrade")?.toLowerCase() !== "websocket")
  )
    return denied(405);
  if (!env.LIVE_HUB) return denied(503);
  return env.LIVE_HUB.get(env.LIVE_HUB.idFromName(id)).fetch(request);
}

export async function trackFor(circuit: Circuit, env: RelayEnv, limit = LIVE_TRACK_LIMIT) {
  const path = "/tracks/" + circuit.id + ".json";
  const root = normalizeDataRoot(env.STINT_DATA_URL);
  const response = isRemoteDataRoot(root)
    ? await fetch(root + path, { redirect: "manual" })
    : await env.ASSETS.fetch(new Request("https://stint.invalid/stint/data" + path));
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw Error("Circuit survey unavailable.");
  }
  const bytes = await readBoundedBytes(response, limit);
  if ((await sha256(bytes)) !== trackHashes[circuit.id]) throw Error("Circuit survey unavailable.");
  return JSON.parse(new TextDecoder().decode(bytes)) as Track;
}

type Frame = { seq: number; number: number; time: number; body: ArrayBuffer };
type Client = {
  send(body: string | ArrayBuffer, seq?: number): void;
  close(): void;
  busy(): boolean;
  ping(): void;
  subscribed?: () => void;
};
const bytes = new TextEncoder();
function base64(body: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(body)));
}

function upgrade() {
  const { 0: browser, 1: socket } = new WebSocketPair();
  return { socket, response: new Response(null, { status: 101, webSocket: browser } as ResponseInit) };
}

function parseResume(rawId: string | number | null | undefined, rawEpoch?: string | null) {
  let epoch = typeof rawEpoch === "string" && rawEpoch.trim() ? rawEpoch.trim() : undefined;
  let after = 0;
  if (typeof rawId === "number") {
    after = Number.isSafeInteger(rawId) && rawId > 0 ? rawId : 0;
  } else if (typeof rawId === "string" && rawId.trim()) {
    const trimmed = rawId.trim();
    const sep = trimmed.lastIndexOf(":");
    if (sep > 0) {
      epoch ??= trimmed.slice(0, sep);
      const parsed = Number(trimmed.slice(sep + 1));
      after = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
    } else {
      const parsed = Number(trimmed);
      after = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
    }
  }
  return { after, epoch };
}

type Queued = { at: number; bytes: number; data: Frame | string };
type Outbox = { messages: Queued[]; bytes: number; coalescing: boolean };
export interface BroadcastLimits {
  coalesceBytes?: number;
  maxBytes?: number;
}

export class Broadcast {
  private history: Frame[] = [];
  private watermark = -Infinity;
  private minHistoryTime = Infinity;
  private pending = new Map<Client, Outbox>();
  private readonly coalesceBytes: number;
  private readonly maxBytes: number;
  constructor(private now = Date.now, limits: BroadcastLimits = {}) {
    this.coalesceBytes = limits.coalesceBytes ?? OUTBOX_COALESCE_BYTES;
    this.maxBytes = limits.maxBytes ?? OUTBOX_MAX_BYTES;
  }

  private deliver(client: Client, data: Frame | string) {
    const box = this.pending.get(client);
    if (!box) return;
    if (!box.messages.length && !client.busy()) {
      if (typeof data === "string") client.send(data);
      else client.send(data.body, data.seq);
      return;
    }
    const size = typeof data === "string" ? bytes.encode(data).byteLength : data.body.byteLength;
    box.messages.push({ at: this.now(), bytes: size, data });
    box.bytes += size;
    this.flush(client);
  }

  /** Queue age measures actual transport delay, not race time. A fast
   * Last-Event-ID replay can cover sixty seconds in a few milliseconds. */
  flush(client: Client) {
    const box = this.pending.get(client);
    if (!box?.messages.length) return;
    if (
      box.coalescing ||
      this.now() - box.messages[0].at > 5000 ||
      box.messages.length > 10000 ||
      box.bytes > this.coalesceBytes
    ) {
      // Preserve every flag, result and other causal event. For poses retain
      // only the newest for each driver, in increasing sequence order.
      box.coalescing = true;
      const drivers = new Set<number>();
      const keep: Queued[] = [];
      let keptBytes = 0;
      for (let i = box.messages.length - 1; i >= 0; i--) {
        const message = box.messages[i];
        if (typeof message.data !== "string") {
          if (drivers.has(message.data.number)) continue;
          drivers.add(message.data.number);
        }
        keep.push(message);
        keptBytes += message.bytes;
      }
      box.messages = keep.reverse();
      box.bytes = keptBytes;
      // A stalled client must reconnect for a fresh snapshot once even the
      // non-droppable event backlog exceeds the message or byte cap.
      if (box.messages.length > 256 || box.bytes > this.maxBytes) {
        this.pending.delete(client);
        client.close();
        return;
      }
    }
    while (box.messages.length && !client.busy()) {
      const item = box.messages.shift()!;
      box.bytes -= item.bytes;
      if (typeof item.data === "string") client.send(item.data);
      else client.send(item.data.body, item.data.seq);
    }
    if (!box.messages.length) {
      box.bytes = 0;
      box.coalescing = false;
    }
  }
  get count() {
    return this.pending.size;
  }
  get historySize() {
    return this.history.length;
  }
  subscribe(client: Client, after: number) {
    this.pending.set(client, { messages: [], bytes: 0, coalescing: false });
    const earliest = after ? -Infinity : Number.isFinite(this.watermark) ? this.watermark - 3 : -Infinity;
    for (const frame of this.history) {
      if (frame.seq > after && frame.time >= earliest) this.deliver(client, frame);
    }
  }
  remove(client: Client) {
    this.pending.delete(client);
  }
  event(delta: string) {
    this.each((c) => this.deliver(c, delta));
  }
  private recomputeMinTime() {
    let min = Infinity;
    for (const frame of this.history) {
      if (frame.time < min) min = frame.time;
    }
    this.minHistoryTime = min;
  }
  push(fix: Fix) {
    const body = encodeFix(fix);
    const frame: Frame = { seq: fix.seq, number: fix.number, time: fix.time, body };
    if (fix.time > this.watermark) this.watermark = fix.time;
    const cutoff = this.watermark - 60;
    // Client keeps the full rewind ring. The edge only needs to bridge reconnects
    // within 60 seconds of the global cross-driver race-time watermark.
    if (frame.time >= cutoff) {
      this.history.push(frame);
      if (frame.time < this.minHistoryTime) this.minHistoryTime = frame.time;
    }
    if (this.minHistoryTime < cutoff) {
      this.history = this.history.filter((f) => f.time >= cutoff);
      this.recomputeMinTime();
    }
    if (this.history.length > 10000) {
      this.history.splice(0, this.history.length - 10000);
      this.recomputeMinTime();
    }
    this.each((c) => this.deliver(c, frame));
  }
  each(action: (c: Client) => void) {
    for (const c of [...this.pending.keys()])
      try {
        action(c);
      } catch {
        this.remove(c);
        c.close();
      }
  }
  close() {
    this.each((c) => c.close());
    this.pending.clear();
  }
}

interface Epoch {
  readonly id: string;
  readonly session: Session;
  readonly broker: Broker;
  readonly broadcast: Broadcast;
  readonly timer: ReturnType<typeof setInterval>;
  readonly pending: (Fix | string)[];
  draining: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
}

export interface RelayDependencies {
  authenticate: typeof authenticate;
  bootstrap: (token: string, circuit: Circuit, track: Track) => Promise<Session>;
  trackFor: (circuit: Circuit, env: RelayEnv) => Promise<Track>;
  upgrade: typeof upgrade;
  now?: () => number;
  seqBlockSize?: number;
}

/** One in-memory hub per circuit. Each viewer must independently pass OpenF1
 * authentication and primary-topic authorization. Only one broker per epoch
 * stays open for live publications. */
export class LiveRaceHub {
  private active?: Epoch;
  private loading?: { owner: symbol; promise: Promise<Session> };
  private highWaterSeq = 0;
  private persistedSeq = 0;
  private seqLoaded = false;
  private seqLoading?: Promise<void>;
  private seqExtending?: Promise<void>;
  private readonly storage?: DurableStorage;
  private readonly now: () => number;
  private readonly seqBlockSize: number;

  constructor(
    state: unknown,
    private env: RelayEnv,
    private dependencies: RelayDependencies = { authenticate, bootstrap, trackFor, upgrade },
  ) {
    const candidate = (state as { storage?: Partial<DurableStorage> } | null)?.storage;
    if (candidate && typeof candidate.get === "function" && typeof candidate.put === "function") {
      this.storage = candidate as DurableStorage;
    }
    this.now = dependencies.now ?? Date.now;
    this.seqBlockSize =
      dependencies.seqBlockSize != null &&
      Number.isSafeInteger(dependencies.seqBlockSize) &&
      dependencies.seqBlockSize > 0
        ? dependencies.seqBlockSize
        : SEQ_BLOCK_SIZE;
  }

  private persistNextBlock(minSeq = 0): Promise<void> {
    if (!this.storage) return Promise.resolve();
    if (!this.seqExtending) {
      const target = Math.max(this.highWaterSeq, this.persistedSeq, minSeq) + this.seqBlockSize;
      this.seqExtending = this.storage
        .put("seq", target)
        .then(() => {
          if (target > this.persistedSeq) this.persistedSeq = target;
        })
        .finally(() => {
          this.seqExtending = undefined;
        });
    }
    return this.seqExtending;
  }

  private async ensureSequenceFloor() {
    if (!this.storage) return;
    if (!this.seqLoaded) {
      if (!this.seqLoading) {
        this.seqLoading = (async () => {
          const saved = await this.storage!.get<number>("seq");
          if (typeof saved === "number" && Number.isSafeInteger(saved) && saved > this.highWaterSeq) {
            this.highWaterSeq = saved;
            this.active?.session.raiseSequenceFloor(this.highWaterSeq);
          }
          const nextBlock = Math.max(this.highWaterSeq, this.persistedSeq) + this.seqBlockSize;
          await this.storage!.put("seq", nextBlock);
          this.persistedSeq = nextBlock;
          this.seqLoaded = true;
        })().finally(() => {
          this.seqLoading = undefined;
        });
      }
      await this.seqLoading;
      return;
    }
    if (this.highWaterSeq >= this.persistedSeq) {
      await this.persistNextBlock(this.highWaterSeq);
    }
  }

  private recordSeq(seq: number) {
    if (seq > this.highWaterSeq) this.highWaterSeq = seq;
    const prefetchMargin = Math.max(1, Math.floor(this.seqBlockSize / 2));
    if (this.storage && this.persistedSeq - this.highWaterSeq <= prefetchMargin) {
      void this.persistNextBlock(this.highWaterSeq).catch(() => {});
    }
  }

  private async drainPending(epoch: Epoch) {
    if (epoch.draining) return;
    epoch.draining = true;
    try {
      while (epoch.pending.length) {
        if (epoch.closed || this.active !== epoch) return;
        const next = epoch.pending[0];
        if (typeof next !== "string" && this.storage) {
          while (next.seq > this.persistedSeq) {
            await this.persistNextBlock(next.seq);
            if (epoch.closed || this.active !== epoch) return;
          }
        }
        epoch.pending.shift();
        if (typeof next === "string") epoch.broadcast.event(next);
        else {
          this.recordSeq(next.seq);
          epoch.broadcast.push(next);
        }
      }
    } catch {
      if (this.active === epoch) this.teardown(epoch);
    } finally {
      epoch.draining = false;
    }
  }

  private isExpired(epoch: Epoch) {
    return this.now() / 1000 > epoch.session.race.dateEnd + 3600;
  }

  private teardown(target = this.active) {
    if (!target || target.closed) return;
    target.closed = true;
    target.pending.length = 0;
    if (this.active === target) this.active = undefined;
    clearInterval(target.timer);
    if (target.idleTimer) clearTimeout(target.idleTimer);
    target.broadcast.close();
    target.broker.close();
  }

  private activate(session: Session, broker: Broker): Epoch {
    const previous = this.active;
    if (this.highWaterSeq > 0) session.raiseSequenceFloor(this.highWaterSeq);
    const broadcast = new Broadcast(this.now);
    const epoch: Epoch = {
      id: session.epoch,
      session,
      broker,
      broadcast,
      timer: setInterval(() => broadcast.each((c) => c.ping()), 30000),
      pending: [],
      draining: false,
      closed: false,
    };
    // Rotate session, broker, broadcast, timer, and callbacks together as one
    // epoch before tearing down the previous epoch or publishing new metadata.
    this.active = epoch;
    if (previous) this.teardown(previous);
    broker.subscribe(
      (topic, data) => {
        if (epoch.closed || this.active !== epoch) return;
        const delta = session.ingest(topic, data);
        if (!delta) return;
        if (
          epoch.pending.length > 0 ||
          (typeof delta !== "string" && this.storage && delta.seq > this.persistedSeq)
        ) {
          if (typeof delta !== "string" && delta.seq > this.highWaterSeq) this.highWaterSeq = delta.seq;
          epoch.pending.push(delta);
          void this.drainPending(epoch);
          return;
        }
        if (typeof delta === "string") broadcast.event(delta);
        else {
          this.recordSeq(delta.seq);
          broadcast.push(delta);
        }
      },
      () => {
        if (this.active === epoch) this.teardown(epoch);
      },
    );
    return epoch;
  }

  private remove(epoch: Epoch | undefined, client: Client) {
    if (!epoch || epoch.closed) return;
    epoch.broadcast.remove(client);
    if (!epoch.broadcast.count && this.active === epoch) {
      if (epoch.idleTimer) clearTimeout(epoch.idleTimer);
      epoch.idleTimer = setTimeout(() => {
        if (this.active === epoch && !epoch.broadcast.count) this.teardown(epoch);
      }, 30000);
    }
  }

  private async join(
    client: Client,
    circuit: Circuit,
    token: string,
    after: number,
    clientEpoch: string | undefined,
    closed: () => boolean,
  ): Promise<Epoch | undefined> {
    if (typeof token !== "string" || !token) throw new Denied();
    // Every connecting viewer independently authenticates and completes a
    // primary-topic SUBACK probe before receiving metadata or joining broadcast.
    const broker = await this.dependencies.authenticate(token);
    try {
      if (closed()) return;
      await broker.authorize?.();
      if (closed()) return;
      await this.ensureSequenceFloor();
      if (closed()) return;

      const viewer = Symbol("viewer");
      let epoch = this.active;
      while (!epoch || this.isExpired(epoch) || epoch.closed) {
        if (closed()) return;
        let load = this.loading;
        const isOwner = !load;
        if (!load) {
          const promise = this.dependencies
            .trackFor(circuit, this.env)
            .then((track) => this.dependencies.bootstrap(token, circuit, track))
            .finally(() => {
              if (this.loading?.owner === viewer) this.loading = undefined;
            });
          load = this.loading = { owner: viewer, promise };
        }
        let loaded: Session;
        try {
          loaded = await load.promise;
        } catch (error) {
          if (closed()) return;
          // Do not inherit another viewer's REST credential denial; retry with
          // this viewer's own authenticated token before failing.
          if (!isOwner && error instanceof Denied) {
            if (this.loading === load) this.loading = undefined;
            epoch = this.active;
            continue;
          }
          throw error;
        }
        if (closed()) return;
        if (this.active && !this.active.closed && !this.isExpired(this.active) && this.active.session === loaded) {
          epoch = this.active;
        } else {
          epoch = this.activate(loaded, broker);
          if (epoch.closed) throw Error("Live feed ended.");
        }
      }

      if (closed() || epoch.closed) return;
      if (epoch.idleTimer) {
        clearTimeout(epoch.idleTimer);
        epoch.idleTimer = undefined;
      }
      // If the viewer resumed from an earlier hub/session epoch, ignore the old
      // cursor so frames in the new epoch are never skipped.
      const effectiveAfter =
        clientEpoch && clientEpoch !== epoch.id
          ? 0
          : Number.isSafeInteger(after) && after > 0
            ? after
            : 0;
      client.send(epoch.session.metadata);
      client.send(epoch.session.eventFrame);
      client.subscribed?.();
      epoch.broadcast.subscribe(client, effectiveAfter);
      return epoch;
    } finally {
      // Broker subscriptions can outlive this viewer. Drop the bootstrap
      // credential once bootstrap has completed and keep only the retained broker.
      token = "";
      if (this.active?.broker !== broker) broker.close();
    }
  }

  async fetch(request: Request) {
    const id = new URL(request.url).searchParams.get("circuit"),
      circuit = circuits.find((c) => c.id === id);
    if (!circuit) return denied(400);
    if (request.method === "POST") return this.sse(request, circuit);
    const { socket, response } = this.dependencies.upgrade();
    socket.accept();
    // Some edge runtimes do not expose a usable bufferedAmount. Negotiate
    // cumulative acknowledgements with the browser Worker in those runtimes too.
    const outstanding: number[] = [];
    let started = false,
      subscribed = false,
      acknowledge = false,
      closed = false,
      pong = true,
      unackedEventBytes = 0;
    let joinedEpoch: Epoch | undefined;
    const timer = setTimeout(() => socket.close(1008, "Authentication required"), 10000);
    const client: Client = {
      subscribed: () => {
        subscribed = true;
      },
      send: (data, seq) => {
        if (acknowledge) {
          if (seq != null) outstanding.push(seq);
          else if (subscribed && typeof data === "string") unackedEventBytes += bytes.encode(data).byteLength;
        }
        socket.send(data);
      },
      close: () => {
        cleanup();
        socket.close();
      },
      busy: () =>
        (socket.bufferedAmount ?? 0) > 60000 ||
        (acknowledge && (outstanding.length >= 32 || unackedEventBytes >= OUTBOX_COALESCE_BYTES)),
      ping: () => {
        if (!pong) return socket.close();
        pong = false;
        socket.send("ping");
      },
    };
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      this.remove(joinedEpoch, client);
    };
    socket.addEventListener("close", cleanup);
    socket.addEventListener("error", cleanup);
    socket.addEventListener("message", async (event) => {
      if (closed) return;
      if (event.data === "pong") {
        if (!pong) {
          pong = true;
          unackedEventBytes = 0;
          try {
            joinedEpoch?.broadcast.flush(client);
          } catch {
            client.close();
          }
        }
        return;
      }
      if (acknowledge && typeof event.data === "string" && /^ack:\d{1,16}$/.test(event.data)) {
        const index = outstanding.indexOf(Number(event.data.slice(4)));
        if (index >= 0) {
          outstanding.splice(0, index + 1);
          unackedEventBytes = 0;
          try {
            joinedEpoch?.broadcast.flush(client);
          } catch {
            client.close();
          }
        }
        return;
      }
      if (started || typeof event.data !== "string" || event.data.length > 5000) return socket.close(1008);
      started = true;
      clearTimeout(timer);
      try {
        const { token, lastEventId, epoch, acknowledgements } = JSON.parse(event.data);
        acknowledge = acknowledgements === true;
        const resume = parseResume(lastEventId, typeof epoch === "string" ? epoch : undefined);
        joinedEpoch = await this.join(client, circuit, token, resume.after, resume.epoch, () => closed);
      } catch (error) {
        if (closed) return;
        if (error instanceof Denied || error instanceof NoRace)
          socket.send(
            JSON.stringify({
              error:
                error instanceof Denied
                  ? "OpenF1 live access denied. Check your subscription and token."
                  : "No active OpenF1 race at this circuit.",
            }),
          );
        socket.close(1011);
      }
    });
    return response;
  }

  private async sse(request: Request, circuit: Circuit) {
    const token = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
    if (!token) return denied(401);
    let sink!: ReadableStreamDefaultController<Uint8Array>,
      closed = false,
      joinedEpoch: Epoch | undefined;
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          sink = controller;
        },
        pull: () => {
          if (!closed) joinedEpoch?.broadcast.flush(client);
        },
        cancel: () => {
          closed = true;
          this.remove(joinedEpoch, client);
        },
      },
      { highWaterMark: 16 },
    );
    const client: Client = {
      busy: () => !sink.desiredSize || sink.desiredSize < 0,
      ping: () => sink.enqueue(bytes.encode(": ping\n\n")),
      close: () => {
        if (closed) return;
        closed = true;
        this.remove(joinedEpoch, client);
        try {
          sink.close();
        } catch {
          /* Stream already closed. */
        }
      },
      send: (body, seq) =>
        sink.enqueue(
          bytes.encode(
            (seq ? "id: " + seq + "\n" : "") + "data: " + (typeof body === "string" ? body : base64(body)) + "\n\n",
          ),
        ),
    };
    const resume = parseResume(request.headers.get("last-event-id"), request.headers.get("x-stint-epoch"));
    try {
      joinedEpoch = await this.join(
        client,
        circuit,
        token,
        resume.after,
        resume.epoch,
        () => closed || request.signal.aborted,
      );
      if (request.signal.aborted) {
        this.remove(joinedEpoch, client);
        return denied(499);
      }
    } catch (error) {
      this.remove(joinedEpoch, client);
      return denied(error instanceof Denied ? 401 : error instanceof NoRace ? 409 : 503);
    }
    request.signal.addEventListener(
      "abort",
      () => {
        if (!closed) client.close();
      },
      { once: true },
    );
    return new Response(stream, {
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" },
    });
  }
}
