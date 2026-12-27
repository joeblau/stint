import { backoff, decodeFix, Jitter, LiveRing } from "@stint/replay-core/live/timeline";

const ring = new LiveRing(),
  jitter = new Jitter();
let seq = 0,
  attempt = 0,
  lastArrival = 0,
  stopped = false;
const send = (data: unknown) => self.postMessage(data);
function consume(data: ArrayBuffer | string) {
  if (typeof data === "string") {
    const msg = JSON.parse(data);
    if (msg.error) {
      stopped = true;
      send({ error: msg.error });
    } else if (msg.drivers || msg.extras || msg.delta || msg.strategies) send(msg);
    return msg.acknowledgements === true;
  }
  const fix = decodeFix(data);
  if (fix.seq <= seq || !ring.push(fix)) return;
  seq = fix.seq;
  lastArrival = performance.now();
  attempt = 0;
  jitter.record(fix.time, lastArrival / 1000);
  send({ fix, first: ring.first, delay: jitter.delay });
}

function websocket(url: URL, token: string) {
  return new Promise<void>((resolve, reject) => {
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    let acknowledged = false, received = 0;
    const openedAt = performance.now();
    const timer = setInterval(() => {
      if (performance.now() - Math.max(lastArrival, openedAt) > (lastArrival ? 10000 : 45000)) {
        socket.onopen = socket.onmessage = null;
        socket.close();
      }
    }, 1000);
    socket.onopen = () => {
      if (stopped || socket.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify({ token, lastEventId: seq, acknowledgements: true }));
      socket.onopen = null;
    };
    socket.onmessage = (event) => {
      if (stopped || socket.readyState !== WebSocket.OPEN) return;
      try {
        if (event.data === "ping") socket.send("pong");
        else {
          if (consume(event.data)) acknowledged = true;
          if (acknowledged && event.data instanceof ArrayBuffer && ++received % 8 === 0)
            socket.send("ack:" + seq);
        }
        if (stopped) socket.close();
      } catch {
        socket.close();
      }
    };
    socket.onclose = () => {
      socket.onopen = socket.onmessage = null;
      clearInterval(timer);
      if (stopped || (lastArrival >= openedAt && lastArrival > 0)) resolve();
      else reject(Error("WebSocket unavailable"));
    };
  });
}

async function stream(url: URL, token: string) {
  const controller = new AbortController(),
    openedAt = performance.now();
  const timer = setInterval(() => {
    if (performance.now() - Math.max(lastArrival, openedAt) > (lastArrival ? 10000 : 45000)) controller.abort();
  }, 1000);
  try {
    const response = await fetch(url, {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
      headers: { Authorization: "Bearer " + token, "Last-Event-ID": String(seq), Accept: "text/event-stream" },
    });
    if ([401, 403, 404, 409].includes(response.status) || (response.status === 503 && !lastArrival)) {
      stopped = true;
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
    while (!stopped) {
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
        if (data) consume(data.startsWith("{") ? data : Uint8Array.from(atob(data), (x) => x.charCodeAt(0)).buffer);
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
    if (lastArrival && performance.now() - lastArrival > 2500) send({ stalled: true });
  }, 500);
  while (!stopped) {
    try {
      await websocket(new URL(url), token);
    } catch {
      try {
        await stream(url, token);
      } catch {
        /* retry both transports */
      }
    }
    if (stopped) return;
    send({ stalled: true });
    await new Promise((resolve) => setTimeout(resolve, backoff(attempt++)));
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
  } else if (data.seek != null) send({ id: data.id, window: ring.window(data.seek), start: data.seek });
};
