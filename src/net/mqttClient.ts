import type { Side } from '../engine/types';

export interface MqttBrokerEndpoint {
  url: string;
  label: string;
}

export const DEFAULT_MQTT_BROKER_ENDPOINTS: readonly MqttBrokerEndpoint[] = [
  { url: 'wss://broker-cn.emqx.io:8084/mqtt', label: 'EMQX 国内' },
  { url: 'wss://broker.mqttgo.io:8084/mqtt', label: 'MQTTGo' },
  { url: 'wss://broker.emqx.io:8084/mqtt', label: 'EMQX 全球' },
  { url: 'wss://mqtt.eclipseprojects.io:443/mqtt', label: 'Eclipse' },
  { url: 'wss://broker.hivemq.com:8884/mqtt', label: 'HiveMQ' },
  { url: 'wss://test.mosquitto.org:8081', label: 'Mosquitto' },
];

export const DEFAULT_MQTT_BROKERS: readonly string[] =
  DEFAULT_MQTT_BROKER_ENDPOINTS.map((item) => item.url);

export function getBrokerDisplayLabel(url: string): string {
  const matched = DEFAULT_MQTT_BROKER_ENDPOINTS.find((item) => item.url === url);
  if (matched) return matched.label;
  try {
    return new URL(url).hostname || url;
  } catch {
    return url;
  }
}

const ROOM_TOPIC_PREFIX = 'jieqi-rk-p2p/v1/room/';
const ROOM_CODE_ALPHABET_RE = /^[A-Za-z0-9]{4,12}$/;
const PING_INTERVAL_MS = 20000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10000;
const DEFAULT_PROBE_TIMEOUT_MS = 7000;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

function encodeUtf8String(text: string): Uint8Array {
  const strBytes = utf8Encoder.encode(text);
  const out = new Uint8Array(2 + strBytes.length);
  out[0] = (strBytes.length >> 8) & 0xff;
  out[1] = strBytes.length & 0xff;
  out.set(strBytes, 2);
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) {
    total += p.length;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    merged.set(p, offset);
    offset += p.length;
  }
  return merged;
}

export function encodeRemainingLength(len: number): Uint8Array {
  if (!Number.isInteger(len) || len < 0 || len > 268435455) {
    throw new Error(`Invalid MQTT remaining length: ${len}`);
  }
  const bytes: number[] = [];
  let x = len;
  do {
    let encodedByte = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) {
      encodedByte |= 128;
    }
    bytes.push(encodedByte);
  } while (x > 0);
  return new Uint8Array(bytes);
}

export function decodeRemainingLength(
  buf: Uint8Array,
  offset: number
): { value: number; bytesRead: number } | null {
  let multiplier = 1;
  let value = 0;
  let bytesRead = 0;

  while (true) {
    if (offset + bytesRead >= buf.length) {
      return null;
    }
    const encodedByte = buf[offset + bytesRead];
    bytesRead += 1;
    value += (encodedByte & 127) * multiplier;
    if ((encodedByte & 128) === 0) {
      return { value, bytesRead };
    }
    if (bytesRead >= 4) {
      throw new Error('Malformed MQTT remaining length (exceeds 4 bytes)');
    }
    multiplier *= 128;
  }
}

export function encodeConnectPacket(clientId: string, keepAliveSec = 30): Uint8Array {
  const protocolName = encodeUtf8String('MQTT');
  const protocolLevel = new Uint8Array([0x04]); // MQTT 3.1.1
  const connectFlags = new Uint8Array([0x02]); // Clean Session
  const keepAlive = new Uint8Array([(keepAliveSec >> 8) & 0xff, keepAliveSec & 0xff]);
  const payloadClientId = encodeUtf8String(clientId);

  const body = concatBytes([protocolName, protocolLevel, connectFlags, keepAlive, payloadClientId]);
  const remLen = encodeRemainingLength(body.length);
  return concatBytes([new Uint8Array([0x10]), remLen, body]);
}

export function encodeSubscribePacket(packetId: number, topic: string): Uint8Array {
  const pid = new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]);
  const topicBytes = encodeUtf8String(topic);
  const qos = new Uint8Array([0x00]);
  const body = concatBytes([pid, topicBytes, qos]);
  const remLen = encodeRemainingLength(body.length);
  // MQTT 3.1.1 规定 SUBSCRIBE 固定报头低 4 位必须为 0010 (0x82)
  return concatBytes([new Uint8Array([0x82]), remLen, body]);
}

export function encodePublishPacket(topic: string, payload: string): Uint8Array {
  const topicBytes = encodeUtf8String(topic);
  const payloadBytes = utf8Encoder.encode(payload);
  const body = concatBytes([topicBytes, payloadBytes]);
  const remLen = encodeRemainingLength(body.length);
  return concatBytes([new Uint8Array([0x30]), remLen, body]);
}

export function encodePingReqPacket(): Uint8Array {
  return new Uint8Array([0xc0, 0x00]);
}

export function encodeDisconnectPacket(): Uint8Array {
  return new Uint8Array([0xe0, 0x00]);
}

export type MqttDecodedPacket =
  | { type: 'connack'; sessionPresent: boolean; returnCode: number }
  | { type: 'suback'; packetId: number; returnCodes: number[] }
  | { type: 'publish'; topic: string; payload: string }
  | { type: 'pingresp' }
  | { type: 'other'; packetType: number };

export class MqttPacketParser {
  private buffer: Uint8Array = new Uint8Array(0);

  feed(chunk: Uint8Array): MqttDecodedPacket[] {
    if (chunk.length > 0) {
      this.buffer = concatBytes([this.buffer, chunk]);
    }
    const packets: MqttDecodedPacket[] = [];

    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const rem = decodeRemainingLength(this.buffer, 1);
      if (!rem) break;

      const headerLen = 1 + rem.bytesRead;
      const totalLen = headerLen + rem.value;
      if (this.buffer.length < totalLen) break;

      const body = this.buffer.subarray(headerLen, totalLen);
      this.buffer = this.buffer.subarray(totalLen);

      const packetType = b0 & 0xf0;
      if (packetType === 0x20 && body.length >= 2) {
        packets.push({
          type: 'connack',
          sessionPresent: (body[0] & 0x01) !== 0,
          returnCode: body[1],
        });
      } else if (packetType === 0x90 && body.length >= 2) {
        const packetId = (body[0] << 8) | body[1];
        const returnCodes = Array.from(body.subarray(2));
        packets.push({ type: 'suback', packetId, returnCodes });
      } else if (packetType === 0x30 && body.length >= 2) {
        const topicLen = (body[0] << 8) | body[1];
        let pos = 2 + topicLen;
        if (pos <= body.length) {
          const topic = utf8Decoder.decode(body.subarray(2, pos));
          const qos = (b0 >> 1) & 0x03;
          if (qos > 0) {
            pos += 2;
          }
          if (pos <= body.length) {
            const payload = utf8Decoder.decode(body.subarray(pos));
            packets.push({ type: 'publish', topic, payload });
          }
        }
      } else if (packetType === 0xd0) {
        packets.push({ type: 'pingresp' });
      } else {
        packets.push({ type: 'other', packetType });
      }
    }

    return packets;
  }
}

export function generateRoomCode(): string {
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const arr = new Uint32Array(1);
    globalThis.crypto.getRandomValues(arr);
    const num = 100000 + (arr[0] % 900000);
    return String(num);
  }
  const num = 100000 + Math.floor(Math.random() * 900000);
  return String(num);
}

export function extractRoomCode(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const urlMatch = trimmed.match(/[?&]room=([A-Za-z0-9]{4,12})/i);
  if (urlMatch) {
    return urlMatch[1].toUpperCase();
  }

  const labelMatch = trimmed.match(/房间号[:：\s#-]*([A-Za-z0-9]{4,12})/);
  if (labelMatch) {
    return labelMatch[1].toUpperCase();
  }

  const compact = trimmed.replace(/[\s-]+/g, '');
  if (ROOM_CODE_ALPHABET_RE.test(compact)) {
    return compact.toUpperCase();
  }

  const standaloneDigits = trimmed.match(/\b(\d{6})\b/);
  if (standaloneDigits) {
    return standaloneDigits[1];
  }

  return null;
}

export function formatRoomCodeDisplay(code: string): string {
  const normalized = code.trim().toUpperCase();
  if (/^\d{6}$/.test(normalized)) {
    return `${normalized.slice(0, 3)} ${normalized.slice(3)}`;
  }
  return normalized;
}

export function buildRoomTopic(roomCode: string): string {
  return `${ROOM_TOPIC_PREFIX}${roomCode.trim().toUpperCase()}`;
}

export type RoomSignalMessage =
  | { v: 1; kind: 'join'; from: string; reqId: string }
  | { v: 1; kind: 'offer'; from: string; to: string; reqId: string; hostSide: Side; sdp: string }
  | { v: 1; kind: 'answer'; from: string; to: string; reqId: string; sdp: string }
  | { v: 1; kind: 'ice'; from: string; to: string; reqId: string; candidate: RTCIceCandidateInit }
  | { v: 1; kind: 'busy'; from: string; to: string; reqId: string };

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.length > 0;
}

function isSide(val: unknown): val is Side {
  return val === 'red' || val === 'black';
}

function parseIceCandidateInit(val: unknown): RTCIceCandidateInit | null {
  if (!val || typeof val !== 'object') return null;
  const obj = val as Record<string, unknown>;
  if (typeof obj.candidate !== 'string') return null;
  const out: RTCIceCandidateInit = { candidate: obj.candidate };
  if (obj.sdpMid === null || typeof obj.sdpMid === 'string') {
    out.sdpMid = obj.sdpMid;
  } else if (obj.sdpMid !== undefined) {
    return null;
  }
  if (obj.sdpMLineIndex === null || (typeof obj.sdpMLineIndex === 'number' && Number.isInteger(obj.sdpMLineIndex))) {
    out.sdpMLineIndex = obj.sdpMLineIndex;
  } else if (obj.sdpMLineIndex !== undefined) {
    return null;
  }
  if (obj.usernameFragment === null || typeof obj.usernameFragment === 'string') {
    out.usernameFragment = obj.usernameFragment;
  } else if (obj.usernameFragment !== undefined) {
    return null;
  }
  return out;
}

export function parseRoomSignalMessage(raw: string): RoomSignalMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.v !== 1 || !isNonEmptyString(obj.from) || !isNonEmptyString(obj.reqId)) {
    return null;
  }

  switch (obj.kind) {
    case 'join':
      return { v: 1, kind: 'join', from: obj.from, reqId: obj.reqId };

    case 'offer':
      if (!isNonEmptyString(obj.to) || !isSide(obj.hostSide) || !isNonEmptyString(obj.sdp)) {
        return null;
      }
      return {
        v: 1,
        kind: 'offer',
        from: obj.from,
        to: obj.to,
        reqId: obj.reqId,
        hostSide: obj.hostSide,
        sdp: obj.sdp,
      };

    case 'answer':
      if (!isNonEmptyString(obj.to) || !isNonEmptyString(obj.sdp)) {
        return null;
      }
      return {
        v: 1,
        kind: 'answer',
        from: obj.from,
        to: obj.to,
        reqId: obj.reqId,
        sdp: obj.sdp,
      };

    case 'ice': {
      if (!isNonEmptyString(obj.to)) return null;
      const candidate = parseIceCandidateInit(obj.candidate);
      if (!candidate) return null;
      return {
        v: 1,
        kind: 'ice',
        from: obj.from,
        to: obj.to,
        reqId: obj.reqId,
        candidate,
      };
    }

    case 'busy':
      if (!isNonEmptyString(obj.to)) return null;
      return {
        v: 1,
        kind: 'busy',
        from: obj.from,
        to: obj.to,
        reqId: obj.reqId,
      };

    default:
      return null;
  }
}

export interface WebSocketLike {
  binaryType: string;
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  send(data: Uint8Array | ArrayBuffer | string): void;
  close(): void;
}

export interface MultiBrokerMqttOptions {
  topic: string;
  clientPrefix?: string;
  brokers?: readonly string[];
  connectTimeoutMs?: number;
  webSocketFactory?: (url: string) => WebSocketLike;
  onBrokerReady: (brokerIndex: number, readyCount: number) => void;
  onMessage: (payload: string, brokerIndex: number) => void;
  onAllFailed: () => void;
}

interface BrokerSlot {
  index: number;
  ws: WebSocketLike | null;
  parser: MqttPacketParser;
  ready: boolean;
  failed: boolean;
  pingTimer: ReturnType<typeof setInterval> | null;
}

const WS_OPEN = 1;

function randomShortSuffix(): string {
  return Math.random().toString(36).slice(2, 10).padEnd(8, '0').slice(0, 8);
}

function toUint8(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

export class MultiBrokerMqttChannel {
  private readonly topic: string;
  private readonly clientPrefix: string;
  private readonly callbacks: MultiBrokerMqttOptions;
  private readonly slots: BrokerSlot[] = [];
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private everReady = false;
  private failedNotified = false;

  constructor(options: MultiBrokerMqttOptions) {
    this.topic = options.topic;
    const rawPrefix = (options.clientPrefix ?? 'jq').replace(/[^A-Za-z0-9_]/g, '').slice(0, 8) || 'jq';
    this.clientPrefix = `${rawPrefix}_${randomShortSuffix()}`;
    this.callbacks = options;

    const brokers = options.brokers ?? DEFAULT_MQTT_BROKERS;
    const factory =
      options.webSocketFactory ?? ((url: string) => new WebSocket(url, 'mqtt') as unknown as WebSocketLike);
    const timeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

    if (brokers.length === 0) {
      this.notifyAllFailed();
      return;
    }

    this.connectTimer = globalThis.setTimeout(() => {
      this.connectTimer = null;
      if (this.closed || this.everReady) return;
      this.notifyAllFailed();
    }, timeoutMs);

    brokers.forEach((url, index) => {
      const slot: BrokerSlot = {
        index,
        ws: null,
        parser: new MqttPacketParser(),
        ready: false,
        failed: false,
        pingTimer: null,
      };
      this.slots.push(slot);
      this.openSlot(slot, url, factory);
    });
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== null) {
      globalThis.clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private getReadyCount(): number {
    let count = 0;
    for (const s of this.slots) {
      if (s.ready) count += 1;
    }
    return count;
  }

  private notifyAllFailed(): void {
    if (this.closed || this.failedNotified || this.everReady) return;
    this.failedNotified = true;
    this.clearConnectTimer();
    this.callbacks.onAllFailed();
  }

  private markSlotFailed(slot: BrokerSlot): void {
    if (slot.pingTimer !== null) {
      globalThis.clearInterval(slot.pingTimer);
      slot.pingTimer = null;
    }
    slot.ready = false;
    slot.failed = true;
    if (slot.ws) {
      slot.ws.onopen = null;
      slot.ws.onmessage = null;
      slot.ws.onerror = null;
      slot.ws.onclose = null;
      try {
        slot.ws.close();
      } catch {
        // ignore close errors
      }
      slot.ws = null;
    }

    if (!this.closed && !this.everReady && this.slots.every((s) => s.failed)) {
      this.notifyAllFailed();
    }
  }

  private openSlot(
    slot: BrokerSlot,
    url: string,
    factory: (url: string) => WebSocketLike
  ): void {
    let ws: WebSocketLike;
    try {
      ws = factory(url);
      ws.binaryType = 'arraybuffer';
    } catch {
      this.markSlotFailed(slot);
      return;
    }

    slot.ws = ws;
    const clientId = `${this.clientPrefix}_${slot.index}`.slice(0, 23);

    ws.onopen = () => {
      if (this.closed || slot.ws !== ws) return;
      try {
        ws.send(encodeConnectPacket(clientId, 30));
      } catch {
        this.markSlotFailed(slot);
      }
    };

    ws.onmessage = (ev) => {
      if (this.closed || slot.ws !== ws) return;
      const bytes = toUint8(ev.data);
      if (!bytes) return;

      let packets: MqttDecodedPacket[];
      try {
        packets = slot.parser.feed(bytes);
      } catch {
        this.markSlotFailed(slot);
        return;
      }

      for (const pkt of packets) {
        if (this.closed) return;
        if (pkt.type === 'connack') {
          if (pkt.returnCode !== 0) {
            this.markSlotFailed(slot);
            return;
          }
          try {
            ws.send(encodeSubscribePacket(1, this.topic));
          } catch {
            this.markSlotFailed(slot);
            return;
          }
        } else if (pkt.type === 'suback') {
          if (pkt.returnCodes.length === 0 || pkt.returnCodes[0] === 0x80) {
            this.markSlotFailed(slot);
            return;
          }
          if (!slot.ready) {
            slot.ready = true;
            this.everReady = true;
            this.clearConnectTimer();
            slot.pingTimer = globalThis.setInterval(() => {
              if (this.closed || !slot.ready || !slot.ws || slot.ws.readyState !== WS_OPEN) return;
              try {
                slot.ws.send(encodePingReqPacket());
              } catch {
                this.markSlotFailed(slot);
              }
            }, PING_INTERVAL_MS);
            this.callbacks.onBrokerReady(slot.index, this.getReadyCount());
          }
        } else if (pkt.type === 'publish') {
          this.callbacks.onMessage(pkt.payload, slot.index);
        }
      }
    };

    ws.onerror = () => {
      if (this.closed || slot.ws !== ws) return;
      this.markSlotFailed(slot);
    };

    ws.onclose = () => {
      if (this.closed || slot.ws !== ws) return;
      this.markSlotFailed(slot);
    };
  }

  publish(payload: string, brokerIndex?: number): number {
    if (this.closed) return 0;
    const packet = encodePublishPacket(this.topic, payload);
    let sent = 0;

    for (const slot of this.slots) {
      if (brokerIndex !== undefined && slot.index !== brokerIndex) continue;
      if (!slot.ready || !slot.ws || slot.ws.readyState !== WS_OPEN) continue;
      try {
        slot.ws.send(packet);
        sent += 1;
      } catch {
        this.markSlotFailed(slot);
      }
    }

    return sent;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearConnectTimer();

    for (const slot of this.slots) {
      if (slot.pingTimer !== null) {
        globalThis.clearInterval(slot.pingTimer);
        slot.pingTimer = null;
      }
      slot.ready = false;
      if (slot.ws) {
        const ws = slot.ws;
        slot.ws = null;
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          if (ws.readyState === WS_OPEN) {
            ws.send(encodeDisconnectPacket());
          }
        } catch {
          // ignore disconnect send errors
        }
        try {
          ws.close();
        } catch {
          // ignore close errors
        }
      }
    }
  }
}

export type BrokerProbeItemStatus = 'checking' | 'ok' | 'failed';

export interface BrokerProbeItem {
  url: string;
  label: string;
  status: BrokerProbeItemStatus;
  latencyMs: number | null;
}

export interface BrokerProbeSnapshot {
  items: BrokerProbeItem[];
  totalCount: number;
  readyCount: number;
  failedCount: number;
  checkingCount: number;
  done: boolean;
  bestLatencyMs: number | null;
}

export interface BrokerProbeHandle {
  cancel: () => void;
}

export interface ProbeMqttBrokersOptions {
  brokers?: readonly string[];
  timeoutMs?: number;
  webSocketFactory?: (url: string) => WebSocketLike;
  now?: () => number;
  onUpdate: (snapshot: BrokerProbeSnapshot) => void;
}

function buildProbeSnapshot(items: readonly BrokerProbeItem[]): BrokerProbeSnapshot {
  let readyCount = 0;
  let failedCount = 0;
  let checkingCount = 0;
  let bestLatencyMs: number | null = null;

  for (const item of items) {
    if (item.status === 'ok') {
      readyCount += 1;
      if (item.latencyMs !== null && (bestLatencyMs === null || item.latencyMs < bestLatencyMs)) {
        bestLatencyMs = item.latencyMs;
      }
    } else if (item.status === 'failed') {
      failedCount += 1;
    } else {
      checkingCount += 1;
    }
  }

  return {
    items: items.map((item) => ({ ...item })),
    totalCount: items.length,
    readyCount,
    failedCount,
    checkingCount,
    done: checkingCount === 0,
    bestLatencyMs,
  };
}

/**
 * 并发探测公共 MQTT 节点连通性（完成 WebSocket 握手 + MQTT CONNECT/CONNACK），
 * 每次节点状态更新时回调 onUpdate，探测完成后立即断开，不保持长连接。
 */
export function probeMqttBrokers(options: ProbeMqttBrokersOptions): BrokerProbeHandle {
  const brokers = options.brokers ?? DEFAULT_MQTT_BROKERS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const factory =
    options.webSocketFactory ?? ((url: string) => new WebSocket(url, 'mqtt') as unknown as WebSocketLike);
  const now = options.now ?? (() => Date.now());
  const prefix = `jqp_${randomShortSuffix()}`;

  let cancelled = false;
  const items: BrokerProbeItem[] = brokers.map((url) => ({
    url,
    label: getBrokerDisplayLabel(url),
    status: 'checking',
    latencyMs: null,
  }));

  interface ProbeSlotCleanup {
    ws: WebSocketLike | null;
    timer: ReturnType<typeof setTimeout> | null;
    settled: boolean;
  }

  const cleanups: ProbeSlotCleanup[] = [];

  const emit = (): void => {
    if (cancelled) return;
    options.onUpdate(buildProbeSnapshot(items));
  };

  const closeSlotSocket = (slot: ProbeSlotCleanup, sendDisconnect: boolean): void => {
    if (slot.timer !== null) {
      globalThis.clearTimeout(slot.timer);
      slot.timer = null;
    }
    const ws = slot.ws;
    if (!ws) return;
    slot.ws = null;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    if (sendDisconnect) {
      try {
        if (ws.readyState === WS_OPEN) {
          ws.send(encodeDisconnectPacket());
        }
      } catch {
        // ignore disconnect send errors
      }
    }
    try {
      ws.close();
    } catch {
      // ignore close errors
    }
  };

  emit();

  if (brokers.length === 0) {
    return {
      cancel: () => {
        cancelled = true;
      },
    };
  }

  brokers.forEach((url, index) => {
    const slot: ProbeSlotCleanup = {
      ws: null,
      timer: null,
      settled: false,
    };
    cleanups.push(slot);

    const settle = (status: 'ok' | 'failed', latencyMs: number | null): void => {
      if (slot.settled) return;
      slot.settled = true;
      closeSlotSocket(slot, status === 'ok');
      if (cancelled) return;
      items[index].status = status;
      items[index].latencyMs = latencyMs;
      emit();
    };

    const startedAt = now();
    let ws: WebSocketLike;
    try {
      ws = factory(url);
      ws.binaryType = 'arraybuffer';
    } catch {
      settle('failed', null);
      return;
    }

    slot.ws = ws;
    const parser = new MqttPacketParser();
    const clientId = `${prefix}_${index}`.slice(0, 23);

    slot.timer = globalThis.setTimeout(() => {
      slot.timer = null;
      settle('failed', null);
    }, timeoutMs);

    ws.onopen = () => {
      if (cancelled || slot.settled || slot.ws !== ws) return;
      try {
        ws.send(encodeConnectPacket(clientId, 15));
      } catch {
        settle('failed', null);
      }
    };

    ws.onmessage = (ev) => {
      if (cancelled || slot.settled || slot.ws !== ws) return;
      const bytes = toUint8(ev.data);
      if (!bytes) return;

      let packets: MqttDecodedPacket[];
      try {
        packets = parser.feed(bytes);
      } catch {
        settle('failed', null);
        return;
      }

      for (const pkt of packets) {
        if (pkt.type === 'connack') {
          if (pkt.returnCode === 0) {
            const elapsed = Math.max(1, Math.round(now() - startedAt));
            settle('ok', elapsed);
          } else {
            settle('failed', null);
          }
          return;
        }
      }
    };

    ws.onerror = () => {
      if (cancelled || slot.settled || slot.ws !== ws) return;
      settle('failed', null);
    };

    ws.onclose = () => {
      if (cancelled || slot.settled || slot.ws !== ws) return;
      settle('failed', null);
    };
  });

  return {
    cancel: () => {
      if (cancelled) return;
      cancelled = true;
      for (const slot of cleanups) {
        slot.settled = true;
        closeSlotSocket(slot, false);
      }
    },
  };
}
