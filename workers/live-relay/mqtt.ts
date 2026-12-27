// OpenF1 documents MQTT over TLS at https://openf1.org/auth.html.
// Only clean-session MQTT 3.1.1, QoS 0, inbound JSON publications are needed.
import type { Endpoint } from "../lib/sync/schema";
export const primaryTopics: readonly Endpoint[] = [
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
const supplementaryTopics: readonly Endpoint[] = ["starting_grid", "stints", "pit", "session_result"];
const topics: readonly Endpoint[] = [...primaryTopics, ...supplementaryTopics];
const utf8 = new TextEncoder();
const decoder = new TextDecoder();
const PRIMARY_PACKET_ID = 1;
const SUPPLEMENTARY_PACKET_ID = 2;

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
function subscribePacket(packetId: number, list: readonly Endpoint[]) {
  return packet(0x82, [
    (packetId >> 8) & 0xff,
    packetId & 0xff,
    ...list.flatMap((topic) => [...field("v1/" + topic), 0]),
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
export type BrokerMetrics = { malformedJson: number; handlerErrors: number };
export type Broker = {
  /** Optional explicit primary-topic authorization probe (already completed by authenticate()). */
  authorize?(): Promise<void>;
  subscribe(handler: Publication, onClose: () => void): void;
  close(): void;
  readonly metrics?: Readonly<BrokerMetrics>;
};
export interface MqttSocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): Promise<void>;
  closed: Promise<void>;
}
export interface MqttOptions {
  authTimeoutMs?: number;
  pingIntervalMs?: number;
  onDroppedPublication?: (topic: Endpoint, reason: "json" | "handler", error: unknown) => void;
}

/** Authenticate with MQTT CONNECT and independently verify primary-topic
 * authorization via SUBSCRIBE + SUBACK before resolving the broker. */
export async function connectMqtt(token: string, socket: MqttSocket, options: MqttOptions = {}): Promise<Broker> {
  if (!/^[A-Za-z0-9._~+/=-]{10,4096}$/.test(token)) {
    void socket.close().catch(() => {});
    throw new Denied();
  }
  const reader = socket.readable.getReader(),
    writer = socket.writable.getWriter();
  let handler: Publication | undefined, disconnected: (() => void) | undefined;
  let closed = false;
  let settled = false;
  let phase: "connect" | "probe" | "ready" = "connect";
  const metrics: BrokerMetrics = { malformedJson: 0, handlerErrors: 0 };
  let rejectAuth: ((error: unknown) => void) | undefined;

  const close = (reason?: unknown) => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    clearTimeout(timeout);
    if (!settled) {
      settled = true;
      rejectAuth?.(reason ?? Error("Live feed ended."));
    }
    void socket.close().catch(() => {});
    disconnected?.();
  };
  const timer = setInterval(
    () => void writer.write(Uint8Array.of(0xc0, 0)).catch((error) => close(error)),
    options.pingIntervalMs ?? 30000,
  );
  const timeout = setTimeout(() => close(Error("MQTT authorization timed out.")), options.authTimeoutMs ?? 10000);
  void socket.closed.catch((error) => close(error));

  const broker: Broker = {
    metrics,
    authorize: () => Promise.resolve(),
    close: () => close(),
    subscribe(next, onClose) {
      if (closed) return onClose();
      handler = next;
      disconnected = onClose;
      if (supplementaryTopics.length) {
        void writer.write(subscribePacket(SUPPLEMENTARY_PACKET_ID, supplementaryTopics)).catch((error) => close(error));
      }
    },
  };

  return new Promise((resolve, reject) => {
    rejectAuth = reject;
    const parser = new PacketReader();
    const read = async () => {
      await writer.write(login(token));
      token = "";
      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        let pendingWrite: Promise<void> | undefined;
        parser.read(value, (code, body) => {
          if (code === 0x20) {
            if (phase !== "connect") throw Error("Unexpected MQTT CONNACK.");
            if (body.length !== 2 || body[1] !== 0) throw new Denied();
            phase = "probe";
            // Every connecting viewer must pass primary-topic SUBACK authorization
            // before receiving metadata or attaching to the shared broadcast.
            pendingWrite = writer.write(subscribePacket(PRIMARY_PACKET_ID, primaryTopics));
          } else if (code === 0x90) {
            if (phase === "connect") throw Error("Unexpected MQTT SUBACK.");
            if (body.length < 2) throw Error("Invalid MQTT SUBACK.");
            const packetId = (body[0] << 8) | body[1];
            const codes = body.subarray(2);
            if (packetId === PRIMARY_PACKET_ID) {
              if (
                codes.length !== primaryTopics.length ||
                codes.some((v) => v !== 0 && v !== 1 && v !== 2)
              ) {
                throw new Denied();
              }
              if (phase === "probe") {
                phase = "ready";
                clearTimeout(timeout);
                if (!settled) {
                  settled = true;
                  resolve(broker);
                }
              }
            }
          } else if ((code & 0xf6) === 0x30) {
            if (body.length < 2) throw Error("Invalid MQTT publish.");
            const length = (body[0] << 8) | body[1];
            if (2 + length > body.length) throw Error("Invalid MQTT publish.");
            if (!handler || phase !== "ready") return;
            const rawTopic = decoder.decode(body.subarray(2, 2 + length));
            if (!rawTopic.startsWith("v1/")) return;
            const topic = rawTopic.slice(3) as Endpoint;
            if (!topics.includes(topic)) return;
            let payload: unknown;
            try {
              payload = JSON.parse(decoder.decode(body.subarray(2 + length)));
            } catch (error) {
              metrics.malformedJson++;
              options.onDroppedPublication?.(topic, "json", error);
              return;
            }
            try {
              handler(topic, payload);
            } catch (error) {
              metrics.handlerErrors++;
              options.onDroppedPublication?.(topic, "handler", error);
            }
          }
        });
        if (pendingWrite) await pendingWrite;
      }
      throw Error("Live feed ended.");
    };
    void read().catch((error) => {
      close(error);
    });
  });
}

export async function authenticate(token: string): Promise<Broker> {
  if (!/^[A-Za-z0-9._~+/=-]{10,4096}$/.test(token)) throw new Denied();
  // @ts-ignore Cloudflare supplies this built-in only in workerd.
  const { connect } = await import("cloudflare:sockets");
  const socket = connect({ hostname: "mqtt.openf1.org", port: 8883 }, { secureTransport: "on" }) as MqttSocket;
  return connectMqtt(token, socket);
}
