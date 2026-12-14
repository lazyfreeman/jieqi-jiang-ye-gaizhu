import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildRoomTopic,
  decodeRemainingLength,
  encodeConnectPacket,
  encodeDisconnectPacket,
  encodePingReqPacket,
  encodePublishPacket,
  encodeRemainingLength,
  encodeSubscribePacket,
  extractRoomCode,
  formatRoomCodeDisplay,
  generateRoomCode,
  getBrokerDisplayLabel,
  MqttPacketParser,
  parseRoomSignalMessage,
  probeMqttBrokers,
  type BrokerProbeSnapshot,
  type WebSocketLike,
} from './mqttClient';

function buildRawPublish(topic: string, payload: string, qos: 0 | 1 = 0, packetId = 1): Uint8Array {
  const enc = new TextEncoder();
  const topicBytes = enc.encode(topic);
  const payloadBytes = enc.encode(payload);
  const bodyLen = 2 + topicBytes.length + (qos > 0 ? 2 : 0) + payloadBytes.length;
  const remLen = encodeRemainingLength(bodyLen);
  const out = new Uint8Array(1 + remLen.length + bodyLen);
  let pos = 0;
  out[pos++] = qos === 1 ? 0x32 : 0x30;
  out.set(remLen, pos);
  pos += remLen.length;
  out[pos++] = (topicBytes.length >> 8) & 0xff;
  out[pos++] = topicBytes.length & 0xff;
  out.set(topicBytes, pos);
  pos += topicBytes.length;
  if (qos > 0) {
    out[pos++] = (packetId >> 8) & 0xff;
    out[pos++] = packetId & 0xff;
  }
  out.set(payloadBytes, pos);
  return out;
}

describe('mqttClient wire codec & parser', () => {
  it('encodes and decodes 1-byte, 2-byte, and 3-byte remaining lengths', () => {
    for (const val of [0, 1, 127, 128, 16383, 16384, 65535]) {
      const encoded = encodeRemainingLength(val);
      const decoded = decodeRemainingLength(encoded, 0);
      expect(decoded).toEqual({ value: val, bytesRead: encoded.length });
    }

    expect(decodeRemainingLength(new Uint8Array([0x80]), 0)).toBeNull();
    expect(() => decodeRemainingLength(new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x01]), 0)).toThrow(
      'Malformed MQTT remaining length'
    );
  });

  it('encodes CONNECT, SUBSCRIBE (0x82), PUBLISH, PINGREQ, DISCONNECT accurately', () => {
    const conn = encodeConnectPacket('jq_test_0', 30);
    expect(conn[0]).toBe(0x10);
    expect(new TextDecoder().decode(conn.subarray(4, 8))).toBe('MQTT');
    expect(conn[8]).toBe(0x04);
    expect(conn[9]).toBe(0x02);

    const sub = encodeSubscribePacket(1, 'jieqi-rk-p2p/v1/room/482916');
    // MQTT 3.1.1 要求 SUBSCRIBE 固定报头首字节必须为 0x82
    expect(sub[0]).toBe(0x82);
    expect(sub[sub.length - 1]).toBe(0x00);

    const pub = encodePublishPacket('a/b', 'hello');
    expect(pub[0]).toBe(0x30);

    expect(Array.from(encodePingReqPacket())).toEqual([0xc0, 0x00]);
    expect(Array.from(encodeDisconnectPacket())).toEqual([0xe0, 0x00]);
  });

  it('parses fragmented, coalesced, QoS 0/1, and large (>2 KB) MQTT packets', () => {
    const parser = new MqttPacketParser();
    const connack = new Uint8Array([0x20, 0x02, 0x00, 0x00]);
    const suback = new Uint8Array([0x90, 0x03, 0x00, 0x01, 0x00]);
    const pingresp = new Uint8Array([0xd0, 0x00]);
    const pubQos0 = buildRawPublish('topic/1', '{"hello":"world"}', 0);
    const pubQos1 = buildRawPublish('topic/1', 'qos1-msg', 1, 42);
    const largePayload = 'X'.repeat(2500);
    const pubLarge = buildRawPublish('topic/large', largePayload, 0);

    const combined = new Uint8Array(
      connack.length +
        suback.length +
        pingresp.length +
        pubQos0.length +
        pubQos1.length +
        pubLarge.length
    );
    let offset = 0;
    for (const part of [connack, suback, pingresp, pubQos0, pubQos1, pubLarge]) {
      combined.set(part, offset);
      offset += part.length;
    }

    // 故意按奇异分片喂入，测试粘包与半包重组
    const allPackets = [];
    for (let i = 0; i < combined.length; i += 7) {
      allPackets.push(...parser.feed(combined.subarray(i, i + 7)));
    }

    expect(allPackets).toEqual([
      { type: 'connack', sessionPresent: false, returnCode: 0 },
      { type: 'suback', packetId: 1, returnCodes: [0] },
      { type: 'pingresp' },
      { type: 'publish', topic: 'topic/1', payload: '{"hello":"world"}' },
      { type: 'publish', topic: 'topic/1', payload: 'qos1-msg' },
      { type: 'publish', topic: 'topic/large', payload: largePayload },
    ]);
  });
});

describe('room code helpers & RoomSignalMessage validation', () => {
  it('generates 6-digit numeric room codes and formats them for display', () => {
    for (let i = 0; i < 20; i++) {
      const code = generateRoomCode();
      expect(code).toMatch(/^\d{6}$/);
      expect(formatRoomCodeDisplay(code)).toBe(`${code.slice(0, 3)} ${code.slice(3)}`);
    }
    expect(buildRoomTopic('ab12cd')).toBe('jieqi-rk-p2p/v1/room/AB12CD');
  });

  it('extracts room codes from digits, spaced input, URLs, and chat text', () => {
    expect(extractRoomCode('482916')).toBe('482916');
    expect(extractRoomCode('482 916')).toBe('482916');
    expect(extractRoomCode('482-916')).toBe('482916');
    expect(extractRoomCode('https://example.com/jieqi/?foo=1&room=ab89cd#top')).toBe('AB89CD');
    expect(extractRoomCode('来下「动态九宫揭棋」！房间号：739204\n点击加入')).toBe('739204');
    expect(extractRoomCode('我建好房了 915382 快进来')).toBe('915382');
    expect(extractRoomCode('   ')).toBeNull();
    expect(extractRoomCode('123')).toBeNull();
    expect(extractRoomCode('这里没有房间信息')).toBeNull();
  });

  it('validates all RoomSignalMessage variants and rejects malformed payloads', () => {
    const valid: unknown[] = [
      { v: 1, kind: 'join', from: 'g_1', reqId: 'r_1' },
      { v: 1, kind: 'offer', from: 'h_1', to: 'g_1', reqId: 'r_1', hostSide: 'red', sdp: 'v=0...' },
      { v: 1, kind: 'answer', from: 'g_1', to: 'h_1', reqId: 'r_1', sdp: 'v=0...' },
      {
        v: 1,
        kind: 'ice',
        from: 'h_1',
        to: 'g_1',
        reqId: 'r_1',
        candidate: { candidate: 'candidate:1 1 UDP 2122260223 192.168.1.2 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 },
      },
      { v: 1, kind: 'busy', from: 'h_1', to: 'g_2', reqId: 'r_2' },
    ];

    for (const msg of valid) {
      expect(parseRoomSignalMessage(JSON.stringify(msg))).toEqual(msg);
    }

    expect(parseRoomSignalMessage('invalid json')).toBeNull();
    expect(parseRoomSignalMessage(JSON.stringify({ v: 2, kind: 'join', from: 'g', reqId: 'r' }))).toBeNull();
    expect(
      parseRoomSignalMessage(
        JSON.stringify({ v: 1, kind: 'offer', from: 'h', to: 'g', reqId: 'r', hostSide: 'green', sdp: 'x' })
      )
    ).toBeNull();
    expect(
      parseRoomSignalMessage(
        JSON.stringify({ v: 1, kind: 'ice', from: 'h', to: 'g', reqId: 'r', candidate: { candidate: 123 } })
      )
    ).toBeNull();
    expect(
      parseRoomSignalMessage(JSON.stringify({ v: 1, kind: 'busy', from: 'h', reqId: 'r' }))
    ).toBeNull();
  });
});

class FakeProbeWebSocket implements WebSocketLike {
  binaryType = 'arraybuffer';
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  readonly sent: Uint8Array[] = [];
  closed = false;

  send(data: Uint8Array | ArrayBuffer | string): void {
    if (data instanceof Uint8Array) {
      this.sent.push(data);
    } else if (data instanceof ArrayBuffer) {
      this.sent.push(new Uint8Array(data));
    }
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  triggerOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  triggerMessage(bytes: Uint8Array): void {
    this.onmessage?.({ data: bytes });
  }

  triggerError(): void {
    this.onerror?.({});
  }
}

describe('probeMqttBrokers', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves display labels for default and custom broker URLs', () => {
    expect(getBrokerDisplayLabel('wss://broker.emqx.io:8084/mqtt')).toBe('EMQX 全球');
    expect(getBrokerDisplayLabel('wss://broker-cn.emqx.io:8084/mqtt')).toBe('EMQX 国内');
    expect(getBrokerDisplayLabel('wss://custom.example.com:8443/mqtt')).toBe('custom.example.com');
  });

  it('tracks incremental broker readiness, latency, errors, and timeouts', () => {
    vi.useFakeTimers();
    let clock = 1000;
    const sockets = new Map<string, FakeProbeWebSocket>();
    const snapshots: BrokerProbeSnapshot[] = [];

    probeMqttBrokers({
      brokers: [
        'wss://broker.emqx.io:8084/mqtt',
        'wss://down.test:8084/mqtt',
        'wss://slow.test:8084/mqtt',
      ],
      timeoutMs: 5000,
      now: () => clock,
      webSocketFactory: (url) => {
        const ws = new FakeProbeWebSocket();
        sockets.set(url, ws);
        return ws;
      },
      onUpdate: (snap) => snapshots.push(snap),
    });

    // 初始快照：全部检测中
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({
      totalCount: 3,
      readyCount: 0,
      failedCount: 0,
      checkingCount: 3,
      done: false,
      bestLatencyMs: null,
    });

    // 第一个节点完成 MQTT CONNACK(0)
    const okWs = sockets.get('wss://broker.emqx.io:8084/mqtt')!;
    okWs.triggerOpen();
    expect(okWs.sent[0]?.[0]).toBe(0x10); // CONNECT
    clock = 1420;
    okWs.triggerMessage(new Uint8Array([0x20, 0x02, 0x00, 0x00])); // CONNACK returnCode=0

    expect(okWs.sent[1]?.[0]).toBe(0xe0); // DISCONNECT
    expect(okWs.closed).toBe(true);
    expect(snapshots[snapshots.length - 1]).toMatchObject({
      readyCount: 1,
      failedCount: 0,
      checkingCount: 2,
      done: false,
      bestLatencyMs: 420,
    });

    // 第二个节点立即报错失败
    const downWs = sockets.get('wss://down.test:8084/mqtt')!;
    downWs.triggerError();
    expect(snapshots[snapshots.length - 1]).toMatchObject({
      readyCount: 1,
      failedCount: 1,
      checkingCount: 1,
      done: false,
    });

    // 第三个节点超时失败
    vi.advanceTimersByTime(5000);
    const finalSnap = snapshots[snapshots.length - 1];
    expect(finalSnap).toMatchObject({
      totalCount: 3,
      readyCount: 1,
      failedCount: 2,
      checkingCount: 0,
      done: true,
      bestLatencyMs: 420,
    });
    expect(finalSnap.items.map((item) => [item.label, item.status, item.latencyMs])).toEqual([
      ['EMQX 全球', 'ok', 420],
      ['down.test', 'failed', null],
      ['slow.test', 'failed', null],
    ]);
  });

  it('reports all failed when CONNACK rejects or sockets error', () => {
    const sockets = new Map<string, FakeProbeWebSocket>();
    const snapshots: BrokerProbeSnapshot[] = [];

    probeMqttBrokers({
      brokers: ['wss://reject.test/mqtt', 'wss://broken.test/mqtt'],
      webSocketFactory: (url) => {
        const ws = new FakeProbeWebSocket();
        sockets.set(url, ws);
        return ws;
      },
      onUpdate: (snap) => snapshots.push(snap),
    });

    const rejectWs = sockets.get('wss://reject.test/mqtt')!;
    rejectWs.triggerOpen();
    rejectWs.triggerMessage(new Uint8Array([0x20, 0x02, 0x00, 0x05])); // CONNACK not authorized

    const brokenWs = sockets.get('wss://broken.test/mqtt')!;
    brokenWs.triggerError();

    const finalSnap = snapshots[snapshots.length - 1];
    expect(finalSnap).toMatchObject({
      totalCount: 2,
      readyCount: 0,
      failedCount: 2,
      checkingCount: 0,
      done: true,
      bestLatencyMs: null,
    });
  });

  it('cancels in-flight probes cleanly without further updates', () => {
    vi.useFakeTimers();
    const sockets: FakeProbeWebSocket[] = [];
    const snapshots: BrokerProbeSnapshot[] = [];

    const handle = probeMqttBrokers({
      brokers: ['wss://a.test/mqtt', 'wss://b.test/mqtt'],
      timeoutMs: 3000,
      webSocketFactory: () => {
        const ws = new FakeProbeWebSocket();
        sockets.push(ws);
        return ws;
      },
      onUpdate: (snap) => snapshots.push(snap),
    });

    expect(snapshots).toHaveLength(1);
    handle.cancel();
    expect(sockets.every((ws) => ws.closed)).toBe(true);

    sockets[0].triggerOpen();
    sockets[0].triggerMessage(new Uint8Array([0x20, 0x02, 0x00, 0x00]));
    vi.advanceTimersByTime(5000);
    expect(snapshots).toHaveLength(1);
  });

  it('handles empty broker lists gracefully', () => {
    const snapshots: BrokerProbeSnapshot[] = [];
    const handle = probeMqttBrokers({
      brokers: [],
      onUpdate: (snap) => snapshots.push(snap),
    });
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({
      totalCount: 0,
      readyCount: 0,
      failedCount: 0,
      checkingCount: 0,
      done: true,
      bestLatencyMs: null,
    });
    handle.cancel();
  });
});
