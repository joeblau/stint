import { backoff, decodeFix, Jitter, LiveRing } from "@stint/replay-core/live/timeline";

export class LiveWorkerState {
  ring = new LiveRing();
  jitter = new Jitter();
  seq = 0;
  attempt = 0;
  lastArrival = 0;
  stopped = false;
  sessionKey?: number;
  epoch?: string;
  constructor(
    private send: (data: unknown) => void,
    private now = () => performance.now(),
  ) {}

  consume(data: ArrayBuffer | string): boolean {
    if (typeof data === "string") {
      const msg = JSON.parse(data);
      if (msg.error) {
        this.stopped = true;
        this.send({ error: msg.error });
        return false;
      }
      if (msg.drivers) {
        const nextSession = typeof msg.session === "number" ? msg.session : undefined;
        const nextEpoch = typeof msg.epoch === "string" ? msg.epoch : undefined;
        const sessionChanged =
          this.sessionKey !== undefined && nextSession !== undefined && nextSession !== this.sessionKey;
        const epochChanged =
          this.epoch !== undefined && nextEpoch !== undefined && nextEpoch !== this.epoch;
        const shouldReset = sessionChanged || epochChanged;
        if (shouldReset) {
          this.ring = new LiveRing();
          this.jitter = new Jitter();
          this.seq = 0;
        }
        if (nextSession !== undefined) this.sessionKey = nextSession;
        if (nextEpoch !== undefined) this.epoch = nextEpoch;
        this.send(shouldReset ? { ...msg, reset: true } : msg);
      } else if (msg.extras || msg.delta || msg.strategies) {
        this.send(msg);
      }
      return msg.acknowledgements === true;
    }
    const fix = decodeFix(data);
    if (fix.seq <= this.seq || !this.ring.push(fix)) return false;
    this.seq = fix.seq;
    this.lastArrival = this.now();
    this.attempt = 0;
    this.jitter.record(fix.time, this.lastArrival / 1000);
    this.send({
      fix,
      first: this.ring.first,
      delay: this.jitter.delay,
      session: this.sessionKey,
      epoch: this.epoch,
    });
    return false;
  }

  handshake(token: string) {
    return JSON.stringify({
      token,
      lastEventId: this.seq,
      ...(this.epoch ? { epoch: this.epoch } : {}),
      acknowledgements: true,
    });
  }

  sseHeaders(token: string): Record<string, string> {
    return {
      Authorization: "Bearer " + token,
      "Last-Event-ID": String(this.seq),
      ...(this.epoch ? { "X-Stint-Epoch": this.epoch } : {}),
      Accept: "text/event-stream",
    };
  }

  seek(id: number, time: number) {
    this.send({
      id,
      window: this.ring.window(time),
      start: time,
      session: this.sessionKey,
      epoch: this.epoch,
    });
  }
}

const send = (data: unknown) => self.postMessage(data);
const state = new LiveWorkerState(send);

function websocket(url: URL, token: string) {
  return new Promise<void>((resolve, reject) => {
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    let acknowledged = false,
      received = 0;
    const openedAt = performance.now();
    const timer = setInterval(() => {
      if (performance.now() - Math.max(state.lastArrival, openedAt) > (state.lastArrival ? 10000 : 45000)) {
        socket.onopen = socket.onmessage = null;
        socket.close();
      }
    }, 1000);
    socket.onopen = () => {
      if (state.stopped || socket.readyState !== WebSocket.OPEN) return;
      socket.send(state.handshake(token));
      socket.onopen = null;
    };
    socket.onmessage = (event) => {
      if (state.stopped || socket.readyState !== WebSocket.OPEN) return;
      try {
        if (event.data === "ping") socket.send("pong");
        else {
          if (state.consume(event.data)) acknowledged = true;
          if (acknowledged && event.data instanceof ArrayBuffer && ++received % 8 === 0)
            socket.send("ack:" + state.seq);
        }
        if (state.stopped) socket.close();
      } catch {
        socket.close();
      }
    };
    socket.onclose = () => {
      socket.onopen = socket.onmessage = null;
      clearInterval(timer);
      if (state.stopped || (state.lastArrival >= openedAt && state.lastArrival > 0)) resolve();
      else reject(Error("WebSocket unavailable"));
    };
  });
}

async function stream(url: URL, token: string) {
  const controller = new AbortController(),
    openedAt = performance.now();
  const timer = setInterval(() => {
    if (performance.now() - Math.max(state.lastArrival, openedAt) > (state.lastArrival ? 10000 : 45000))
      controller.abort();
  }, 1000);
  try {
    const response = await fetch(url, {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
      headers: state.sseHeaders(token),
    });
    if ([401, 403, 404, 409].includes(response.status) || (response.status === 503 && !state.lastArrival)) {
      state.stopped = true;
      send({
        error:
          response.status === 409
            ? "No active OpenF1 race at this circuit."
            : response.status === 401 || response.status === 403
              ? "OpenF1 live access denied. Check your subscription and token."
              : "Live timing is unavailable on this server.",
      });
      return;
    }
    if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("text/event-stream"))
      throw Error();
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    while (!state.stopped) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += chunk.value;
      const events = text.split("\n\n");
      text = events.pop()!;
      for (const event of events) {
        const data = event
          .split("\n")
          .find((line) => line.startsWith("data:"))
          ?.slice(5)
          .trim();
        if (data)
          state.consume(data.startsWith("{") ? data : Uint8Array.from(atob(data), (x) => x.charCodeAt(0)).buffer);
      }
    }
  } finally {
    clearInterval(timer);
    controller.abort();
  }
}
async function connect(circuit: string, token: string) {
  const url = new URL("/stint/api/live/v1/stream", location.origin);
  url.searchParams.set("circuit", circuit);
  setInterval(() => {
    if (state.lastArrival && performance.now() - state.lastArrival > 2500) send({ stalled: true });
  }, 500);
  while (!state.stopped) {
    try {
      await websocket(new URL(url), token);
    } catch {
      try {
        await stream(url, token);
      } catch {
        /* retry both transports */
      }
    }
    if (state.stopped) return;
    send({ stalled: true });
    await new Promise((resolve) => setTimeout(resolve, backoff(state.attempt++)));
  }
}

// A dedicated worker is provisioned before track loading. Establish a
// connection only once the player is listening, then keep the credential
// inside the reconnect loop until disposal.
let pending = "";
let started = false;
self.onmessage = ({ data }) => {
  if (!started && data.token && !pending) pending = data.token;
  else if (!started && data.circuit && pending) {
    started = true;
    void connect(data.circuit, pending);
    pending = "";
  } else if (data.seek != null) state.seek(data.id, data.seek);
};
