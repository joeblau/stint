// OpenF1 documents MQTT over TLS at https://openf1.org/auth.html.
// Only clean-session MQTT 3.1.1, QoS 0, inbound JSON publications are needed.
import type { Endpoint } from "../lib/sync/schema";
const primary: Endpoint[] = [
  "location",
  "car_data",
  "position",
  "intervals",
  "laps",
  "weather",
  "race_control",
  "overtakes",
  "team_radio",
];
// Some subscriptions do not publish every supplementary topic. A refusal
// on one of those leaves position and telemetry usable.
const topics: Endpoint[] = [...primary, "starting_grid", "stints", "pit", "session_result"];
const utf8 = new TextEncoder();
const decoder = new TextDecoder();

function field(text: string) {
  const bytes = utf8.encode(text);
  return [bytes.length >> 8, bytes.length & 255, ...bytes];
}
function packet(code: number, body: number[]) {
  let left = body.length;
  const header = [code];
  do {
    const low = left % 128;
    left = Math.floor(left / 128);
    header.push(left ? low | 128 : low);
  } while (left);
  return Uint8Array.from([...header, ...body]);
}
export function login(token: string) {
  return packet(0x10, [
    ...field("MQTT"),
    4,
    0xc2,
    0,
    60,
    ...field(crypto.randomUUID().slice(0, 20)),
    ...field("stint"),
    ...field(token),
  ]);
}

/** TLS reads are not framed. Preserve a split packet and consume any number of
 * complete publications coalesced in the same read. */
export class PacketReader {
  private pending = new Uint8Array();
  read(chunk: Uint8Array, consume: (code: number, body: Uint8Array) => void) {
    const data = new Uint8Array(this.pending.length + chunk.length);
    data.set(this.pending);
    data.set(chunk, this.pending.length);
    let start = 0;
    while (start < data.length) {
      let i = start + 1,
        length = 0,
        scale = 1;
      while (i < data.length) {
        const digit = data[i++];
        length += (digit & 127) * scale;
        if (!(digit & 128)) break;
        if ((scale *= 128) > 128 ** 3) throw Error("Invalid MQTT length.");
      }
      if (length > 1_000_000) throw Error("MQTT publication too large.");
      if (start + 1 === i || data[i - 1] & 128 || i + length > data.length) break;
      consume(data[start], data.subarray(i, i + length));
      start = i + length;
    }
    this.pending = data.slice(start);
  }
}
export class Denied extends Error {}
export type Publication = (endpoint: Endpoint, data: unknown) => void;
export type Broker = { subscribe(handler: Publication, onClose: () => void): void; close(): void };
export async function authenticate(token: string): Promise<Broker> {
  if (!/^[A-Za-z0-9._~+/=-]{10,4096}$/.test(token)) throw new Denied();
  // @ts-ignore Cloudflare supplies this built-in only in workerd.
  const { connect } = await import("cloudflare:sockets");
  const socket = connect({ hostname: "mqtt.openf1.org", port: 8883 }, { secureTransport: "on" }) as {
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
    close(): Promise<void>;
    closed: Promise<void>;
  };
  const reader = socket.readable.getReader(),
    writer = socket.writable.getWriter();
  let handler: Publication | undefined, disconnected: (() => void) | undefined;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    clearTimeout(timeout);
    void socket.close().catch(() => {});
    disconnected?.();
  };
  const timer = setInterval(() => void writer.write(Uint8Array.of(0xc0, 0)).catch(close), 30000);
  const timeout = setTimeout(close, 10000);
  void socket.closed.catch(close);
  const broker: Broker = {
    close,
    subscribe(next, onClose) {
      if (closed) return onClose();
      handler = next;
      disconnected = onClose;
      void writer
        .write(packet(0x82, [0, 1, ...topics.flatMap((topic) => [...field("v1/" + topic), 0])]))
        .catch(close);
    },
  };
  return new Promise((resolve, reject) => {
    const parser = new PacketReader();
    const read = async () => {
      await writer.write(login(token));
      token = "";
      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.read(value, (code, body) => {
          if (code === 0x20) {
            if (body.length !== 2 || body[1] !== 0) throw new Denied();
            clearTimeout(timeout);
            resolve(broker);
          } else if (code === 0x90 && body.subarray(2, 2 + primary.length).some((v) => v === 128)) throw new Denied();
          else if ((code & 0xf6) === 0x30 && handler) {
            const length = body[0] * 256 + body[1];
            const topic = decoder.decode(body.subarray(2, 2 + length)).slice(3) as Endpoint;
            if (topics.includes(topic)) handler(topic, JSON.parse(decoder.decode(body.subarray(length + 2))));
          }
        });
      }
      throw Error("Live feed ended.");
    };
    void read().catch((error) => {
      reject(error);
      close();
    });
  });
}
