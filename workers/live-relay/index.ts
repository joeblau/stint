import { circuits, trackHashes } from "@stint/replay-core/catalog";
import { sha256 } from "@stint/replay-core/hash";
import { encodeFix, type Fix } from "@stint/replay-core/live/timeline";
import type { Circuit, Track } from "@stint/replay-core/types";
import { authenticate, Denied, type Broker } from "./mqtt";
import { bootstrap, NoRace, type Session } from "./session";

interface Binding {
  fetch(request: Request): Promise<Response>;
}
export interface RelayEnv {
  LIVE_HUB: { idFromName(key: string): unknown; get(id: unknown): Binding };
  ASSETS: Binding;
  STINT_DATA_URL?: string;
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

async function trackFor(circuit: Circuit, env: RelayEnv) {
  const path = "/tracks/" + circuit.id + ".json";
  const response = env.STINT_DATA_URL?.startsWith("https://")
    ? await fetch(env.STINT_DATA_URL.replace(/\/+$/, "") + path, { redirect: "manual" })
    : await env.ASSETS.fetch(new Request("https://stint.invalid/stint/data" + path));
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!response.ok || (await sha256(bytes)) !== trackHashes[circuit.id]) throw Error("Circuit survey unavailable.");
  return JSON.parse(new TextDecoder().decode(bytes)) as Track;
}

type Frame = { seq: number; number: number; time: number; body: ArrayBuffer };
type Client = { send(body: string | ArrayBuffer, seq?: number): void; close(): void; busy(): boolean; ping(): void };
const bytes = new TextEncoder();
function base64(body: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(body)));
}

function upgrade() {
  const { 0: browser, 1: socket } = new WebSocketPair();
  return { socket, response: new Response(null, { status: 101, webSocket: browser } as ResponseInit) };
}

type Queued = { at: number; data: Frame | string };
type Outbox = { messages: Queued[]; coalescing: boolean };

export class Broadcast {
  private history: Frame[] = [];
  private pending = new Map<Client, Outbox>();
  constructor(private now = Date.now) {}

  private deliver(client: Client, data: Frame | string) {
    const box = this.pending.get(client);
    if (!box) return;
    if (!box.messages.length && !client.busy()) {
      if (typeof data === "string") client.send(data);
      else client.send(data.body, data.seq);
      return;
    }
    box.messages.push({ at: this.now(), data });
    this.flush(client);
  }

  /** Queue age measures actual transport delay, not race time. A fast
   * Last-Event-ID replay can cover sixty seconds in a few milliseconds. */
  flush(client: Client) {
    const box = this.pending.get(client);
    if (!box?.messages.length) return;
    if (box.coalescing || this.now() - box.messages[0].at > 5000 || box.messages.length > 10000) {
      // Preserve every flag, result and other causal event. For poses retain
      // only the newest for each driver, in increasing sequence order.
      box.coalescing = true;
      const drivers = new Set<number>();
      const keep: Queued[] = [];
      for (let i = box.messages.length - 1; i >= 0; i--) {
        const message = box.messages[i];
        if (typeof message.data !== "string") {
          if (drivers.has(message.data.number)) continue;
          drivers.add(message.data.number);
        }
        keep.push(message);
      }
      box.messages = keep.reverse();
      // A stalled client must reconnect for a fresh snapshot once even the
      // non-droppable event backlog exceeds a bounded queue.
      if (box.messages.length > 256) return client.close();
    }
    while (box.messages.length && !client.busy()) {
      const { data } = box.messages.shift()!;
      if (typeof data === "string") client.send(data);
      else client.send(data.body, data.seq);
    }
    if (!box.messages.length) box.coalescing = false;
  }
  get count() {
    return this.pending.size;
  }
  subscribe(client: Client, after: number) {
    this.pending.set(client, { messages: [], coalescing: false });
    const earliest = after ? -Infinity : (this.history.at(-1)?.time ?? 0) - 3;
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
  push(fix: Fix) {
    const body = encodeFix(fix);
    this.history.push({ seq: fix.seq, number: fix.number, time: fix.time, body });
    // Client keeps the full rewind ring. The edge only needs to bridge reconnects.
    while (this.history.length > 10000 || this.history[0].time < fix.time - 60) this.history.shift();
    this.each((c) => this.deliver(c, this.history.at(-1)!));
  }
  each(action: (c: Client) => void) {
    for (const c of this.pending.keys())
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

/** One in-memory hub per circuit. Each viewer must successfully authenticate
 * with OpenF1. Only the first broker connection subscribes to race topics. */
export class LiveRaceHub {
  private session?: Session;
  private loading?: Promise<Session>;
  private broker?: Broker;
  private broadcast = new Broadcast();
  private timer?: ReturnType<typeof setInterval>;
  private epoch = 0;

  constructor(
    _state: unknown,
    private env: RelayEnv,
    private dependencies = { authenticate, bootstrap, trackFor, upgrade },
  ) {}
  private stop() {
    this.epoch++;
    clearInterval(this.timer);
    const old = this.broker;
    this.broker = undefined;
    const clients = this.broadcast;
    this.broadcast = new Broadcast();
    this.session = undefined;
    clients.close();
    old?.close();
  }
  private remove(client: Client) {
    this.broadcast.remove(client);
    if (!this.broadcast.count && this.broker) {
      const epoch = ++this.epoch;
      setTimeout(() => {
        if (this.epoch === epoch && !this.broadcast.count) this.stop();
      }, 30000);
    }
  }
  private async join(client: Client, circuit: Circuit, token: string, after: number, closed: () => boolean) {
    if (typeof token !== "string" || !token) throw new Denied();
    const broker = await this.dependencies.authenticate(token);
    try {
      if (closed()) return;
      if (!this.session || Date.now() / 1000 > this.session.race.dateEnd + 3600) {
        this.loading ??= this.dependencies
          .trackFor(circuit, this.env)
          .then((track) => this.dependencies.bootstrap(token, circuit, track))
          .finally(() => {
            this.loading = undefined;
          });
        const loaded = await this.loading;
        if (closed()) return;
        this.session = loaded;
      }
      if (closed()) return;
      const session = this.session;
      client.send(session.metadata);
      client.send(session.eventFrame);
      this.broadcast.subscribe(client, Number.isSafeInteger(after) && after > 0 ? after : 0);
      if (!this.broker) {
        this.broker = broker;
        this.timer = setInterval(() => this.broadcast.each((c) => c.ping()), 30000);
        broker.subscribe(
          (topic, data) => {
            if (this.broker !== broker || this.session !== session) return;
            const delta = session.ingest(topic, data);
            if (typeof delta === "string") this.broadcast.event(delta);
            else if (delta) this.broadcast.push(delta);
          },
          () => {
            if (this.broker === broker) this.stop();
          },
        );
      }
    } finally {
      // Broker subscriptions can outlive this viewer. Drop the bootstrap
      // credential once bootstrap has completed.
      token = "";
      if (broker !== this.broker) broker.close();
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
      acknowledge = false,
      closed = false,
      pong = true;
    const timer = setTimeout(() => socket.close(1008, "Authentication required"), 10000);
    const client: Client = {
      send: (data, seq) => {
        if (acknowledge && seq != null) outstanding.push(seq);
        socket.send(data);
      },
      close: () => {
        cleanup();
        socket.close();
      },
      busy: () => acknowledge ? outstanding.length >= 32 : socket.bufferedAmount > 60000,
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
      this.remove(client);
    };
    socket.addEventListener("close", cleanup);
    socket.addEventListener("error", cleanup);
    socket.addEventListener("message", async (event) => {
      if (closed) return;
      if (event.data === "pong") {
        pong = true;
        return;
      }
      if (acknowledge && typeof event.data === "string" && /^ack:\d{1,16}$/.test(event.data)) {
        const index = outstanding.indexOf(Number(event.data.slice(4)));
        if (index >= 0) {
          outstanding.splice(0, index + 1);
          try { this.broadcast.flush(client); } catch { client.close(); }
        }
        return;
      }
      if (started || typeof event.data !== "string" || event.data.length > 5000) return socket.close(1008);
      started = true;
      clearTimeout(timer);
      try {
        const { token, lastEventId, acknowledgements } = JSON.parse(event.data);
        acknowledge = acknowledgements === true;
        await this.join(client, circuit, token, lastEventId, () => closed);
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
      closed = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          sink = controller;
        },
        pull: () => {
          if (!closed) this.broadcast.flush(client);
        },
        cancel: () => {
          closed = true;
          this.remove(client);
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
        this.remove(client);
        sink.close();
      },
      send: (body, seq) =>
        sink.enqueue(
          bytes.encode(
            (seq ? "id: " + seq + "\n" : "") + "data: " + (typeof body === "string" ? body : base64(body)) + "\n\n",
          ),
        ),
    };
    try {
      await this.join(
        client,
        circuit,
        token,
        Number(request.headers.get("last-event-id")),
        () => closed || request.signal.aborted,
      );
      if (request.signal.aborted) {
        this.remove(client);
        return denied(499);
      }
    } catch (error) {
      this.remove(client);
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
