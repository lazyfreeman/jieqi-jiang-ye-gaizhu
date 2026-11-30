import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  decodeRemainingLength,
  encodePublishPacket,
  type WebSocketLike,
} from './mqttClient';
import { startGuestRoom, startHostRoom, type SignalingPeerTransport } from './roomSignaling';

interface MockBrokerNetwork {
  brokers: Map<string, Set<MockBrokerSocket>>;
  failingUrls: Set<string>;
}

function createNetwork(failingUrls: string[] = []): MockBrokerNetwork {
  return {
    brokers: new Map(),
    failingUrls: new Set(failingUrls),
  };
}

function decodeUtf8Field(buf: Uint8Array, offset: number): { value: string; nextOffset: number } {
  const len = (buf[offset] << 8) | buf[offset + 1];
  const value = new TextDecoder().decode(buf.subarray(offset + 2, offset + 2 + len));
  return { value, nextOffset: offset + 2 + len };
}

class MockBrokerSocket implements WebSocketLike {
  binaryType = 'arraybuffer';
  readyState = 0; // CONNECTING
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;

  private readonly url: string;
  private readonly network: MockBrokerNetwork;
  private readonly subscribedTopics = new Set<string>();

  constructor(url: string, network: MockBrokerNetwork) {
    this.url = url;
    this.network = network;

    queueMicrotask(() => {
      if (this.readyState === 3) return;
      if (this.network.failingUrls.has(this.url)) {
        this.readyState = 3;
        this.onerror?.({});
        this.onclose?.({});
        return;
      }
      let set = this.network.brokers.get(this.url);
      if (!set) {
        set = new Set();
        this.network.brokers.set(this.url, set);
      }
      set.add(this);
      this.readyState = 1; // OPEN
      this.onopen?.({});
    });
  }

  send(data: Uint8Array | ArrayBuffer | string): void {
    if (this.readyState !== 1) return;
    const bytes =
      data instanceof Uint8Array
        ? data
        : data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new TextEncoder().encode(data);

    const pktType = bytes[0] & 0xf0;
    const rem = decodeRemainingLength(bytes, 1);
    if (!rem) return;
    const body = bytes.subarray(1 + rem.bytesRead, 1 + rem.bytesRead + rem.value);

    if (pktType === 0x10) {
      // CONNECT -> reply CONNACK(0)
      queueMicrotask(() => {
        if (this.readyState === 1) {
          this.onmessage?.({ data: new Uint8Array([0x20, 0x02, 0x00, 0x00]).buffer });
        }
      });
    } else if (pktType === 0x80) {
      // SUBSCRIBE -> reply SUBACK(0)
      const packetId = (body[0] << 8) | body[1];
      const topic = decodeUtf8Field(body, 2).value;
      this.subscribedTopics.add(topic);
      queueMicrotask(() => {
        if (this.readyState === 1) {
          this.onmessage?.({
            data: new Uint8Array([0x90, 0x03, (packetId >> 8) & 0xff, packetId & 0xff, 0x00]).buffer,
          });
        }
      });
    } else if (pktType === 0x30) {
      // PUBLISH -> fan out to all clients on this broker subscribed to the topic
      const { value: topic, nextOffset } = decodeUtf8Field(body, 0);
      const payload = new TextDecoder().decode(body.subarray(nextOffset));
      const outbound = encodePublishPacket(topic, payload);
      const peers = this.network.brokers.get(this.url);
      if (!peers) return;
      for (const peer of Array.from(peers)) {
        if (peer.readyState === 1 && peer.subscribedTopics.has(topic)) {
          queueMicrotask(() => {
            if (peer.readyState === 1) {
              peer.onmessage?.({ data: outbound.buffer.slice(0) });
            }
          });
        }
      }
    } else if (pktType === 0xe0) {
      this.close();
    }
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.network.brokers.get(this.url)?.delete(this);
  }
}

class MockPeerTransport implements SignalingPeerTransport {
  public offersCreated = 0;
  public offersAccepted = 0;
  public answersAccepted = 0;
  public receivedOfferSdp: string | null = null;
  public receivedAnswerSdp: string | null = null;
  public remoteIce: RTCIceCandidateInit[] = [];
  private readonly iceToEmit: RTCIceCandidateInit[];
  private readonly label: string;

  constructor(label: string, iceToEmit: RTCIceCandidateInit[] = []) {
    this.label = label;
    this.iceToEmit = iceToEmit;
  }

  async createOfferForSignaling(onIceCandidate: (candidate: RTCIceCandidateInit) => void): Promise<string> {
    this.offersCreated += 1;
    queueMicrotask(() => {
      for (const c of this.iceToEmit) {
        onIceCandidate(c);
      }
    });
    return `OFFER_SDP_${this.label}`;
  }

  async acceptOfferForSignaling(
    offerSdp: string,
    onIceCandidate: (candidate: RTCIceCandidateInit) => void
  ): Promise<string> {
    this.offersAccepted += 1;
    this.receivedOfferSdp = offerSdp;
    queueMicrotask(() => {
      for (const c of this.iceToEmit) {
        onIceCandidate(c);
      }
    });
    return `ANSWER_SDP_${this.label}`;
  }

  async acceptAnswerForSignaling(answerSdp: string): Promise<void> {
    this.answersAccepted += 1;
    this.receivedAnswerSdp = answerSdp;
  }

  async addRemoteIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    this.remoteIce.push(candidate);
  }
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

describe('roomSignaling', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('completes Host + Guest handshake across 2 brokers with deduplicated SDP and trickle ICE', async () => {
    const net = createNetwork();
    const brokers = ['wss://broker-a.test/mqtt', 'wss://broker-b.test/mqtt'];

    const hostPeer = new MockPeerTransport('HOST', [
      { candidate: 'candidate:h1 1 UDP 1 192.0.2.1 5000 typ srflx', sdpMid: '0', sdpMLineIndex: 0 },
    ]);
    const guestPeer = new MockPeerTransport('GUEST', [
      { candidate: 'candidate:g1 1 UDP 1 198.51.100.2 6000 typ srflx', sdpMid: '0', sdpMLineIndex: 0 },
    ]);

    const hostReadyCounts: number[] = [];
    const guestReadyCounts: number[] = [];
    let peerJoiningCount = 0;
    let receivedHostSide: string | null = null;
    const errors: string[] = [];

    const hostHandle = startHostRoom({
      roomCode: '482916',
      hostSide: 'black',
      brokers,
      webSocketFactory: (url) => new MockBrokerSocket(url, net),
      createPeer: () => hostPeer,
      onBrokerReady: (n) => hostReadyCounts.push(n),
      onPeerJoining: () => {
        peerJoiningCount += 1;
      },
      onError: (e) => errors.push(`host:${e}`),
    });

    await flushMicrotasks();

    const guestHandle = startGuestRoom({
      roomCode: '482916',
      brokers,
      webSocketFactory: (url) => new MockBrokerSocket(url, net),
      createPeer: () => guestPeer,
      onBrokerReady: (n) => guestReadyCounts.push(n),
      onOfferReceived: (side) => {
        receivedHostSide = side;
      },
      onError: (e) => errors.push(`guest:${e}`),
    });

    await flushMicrotasks(15);

    expect(errors).toEqual([]);
    expect(hostReadyCounts).toEqual([1, 2]);
    expect(guestReadyCounts).toEqual([1, 2]);
    expect(peerJoiningCount).toBe(1);
    expect(receivedHostSide).toBe('black');

    expect(hostPeer.offersCreated).toBe(1);
    expect(guestPeer.offersAccepted).toBe(1);
    expect(guestPeer.receivedOfferSdp).toBe('OFFER_SDP_HOST');
    expect(hostPeer.answersAccepted).toBe(1);
    expect(hostPeer.receivedAnswerSdp).toBe('ANSWER_SDP_GUEST');

    expect(hostPeer.remoteIce).toHaveLength(1);
    expect(hostPeer.remoteIce[0]?.candidate).toContain('198.51.100.2');
    expect(guestPeer.remoteIce).toHaveLength(1);
    expect(guestPeer.remoteIce[0]?.candidate).toContain('192.0.2.1');

    hostHandle.close();
    guestHandle.close();
  });

  it('succeeds when Broker 0 fails for Host and falls back via Broker 1', async () => {
    const net = createNetwork();
    const brokers = ['wss://broker-a.test/mqtt', 'wss://broker-b.test/mqtt'];

    const hostPeer = new MockPeerTransport('HOST');
    const guestPeer = new MockPeerTransport('GUEST');
    const errors: string[] = [];

    const hostHandle = startHostRoom({
      roomCode: '551209',
      hostSide: 'red',
      brokers,
      // 模拟房主连不上 broker-a，仅能连上 broker-b
      webSocketFactory: (url) => {
        const hostNet = url === brokers[0] ? createNetwork([brokers[0]]) : net;
        return new MockBrokerSocket(url, hostNet);
      },
      createPeer: () => hostPeer,
      onBrokerReady: () => {},
      onPeerJoining: () => {},
      onError: (e) => errors.push(e),
    });

    const guestHandle = startGuestRoom({
      roomCode: '551209',
      brokers,
      webSocketFactory: (url) => new MockBrokerSocket(url, net),
      createPeer: () => guestPeer,
      onBrokerReady: () => {},
      onOfferReceived: () => {},
      onError: (e) => errors.push(e),
    });

    await flushMicrotasks(15);

    expect(errors).toEqual([]);
    expect(hostPeer.receivedAnswerSdp).toBe('ANSWER_SDP_GUEST');
    expect(guestPeer.receivedOfferSdp).toBe('OFFER_SDP_HOST');

    hostHandle.close();
    guestHandle.close();
  });

  it('replies busy to a second guest joining an occupied room', async () => {
    const net = createNetwork();
    const brokers = ['wss://broker-a.test/mqtt'];

    const hostPeer = new MockPeerTransport('HOST');
    const guest1Peer = new MockPeerTransport('G1');
    const guest2Peer = new MockPeerTransport('G2');
    const guest2Errors: string[] = [];

    const hostHandle = startHostRoom({
      roomCode: '778899',
      hostSide: 'red',
      brokers,
      webSocketFactory: (url) => new MockBrokerSocket(url, net),
      createPeer: () => hostPeer,
      onBrokerReady: () => {},
      onPeerJoining: () => {},
      onError: () => {},
    });

    const guest1Handle = startGuestRoom({
      roomCode: '778899',
      brokers,
      webSocketFactory: (url) => new MockBrokerSocket(url, net),
      createPeer: () => guest1Peer,
      onBrokerReady: () => {},
      onOfferReceived: () => {},
      onError: () => {},
    });

    await flushMicrotasks(12);

    const guest2Handle = startGuestRoom({
      roomCode: '778899',
      brokers,
      webSocketFactory: (url) => new MockBrokerSocket(url, net),
      createPeer: () => guest2Peer,
      onBrokerReady: () => {},
      onOfferReceived: () => {},
      onError: (e) => guest2Errors.push(e),
    });

    await flushMicrotasks(12);

    expect(guest2Errors).toHaveLength(1);
    expect(guest2Errors[0]).toContain('已有其他玩家');
    expect(guest2Peer.offersAccepted).toBe(0);

    hostHandle.close();
    guest1Handle.close();
    guest2Handle.close();
  });

  it('times out guest lookup when no host exists for the room code', async () => {
    vi.useFakeTimers();
    const net = createNetwork();
    const brokers = ['wss://broker-a.test/mqtt'];
    const errors: string[] = [];

    const guestHandle = startGuestRoom({
      roomCode: '999000',
      brokers,
      lookupTimeoutMs: 500,
      joinRetryMs: 200,
      webSocketFactory: (url) => new MockBrokerSocket(url, net),
      createPeer: () => new MockPeerTransport('G'),
      onBrokerReady: () => {},
      onOfferReceived: () => {},
      onError: (e) => errors.push(e),
    });

    await flushMicrotasks(6);
    vi.advanceTimersByTime(600);

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('未找到该房间');

    guestHandle.close();
  });

  it('reports error when all public brokers fail to connect', async () => {
    const brokers = ['wss://down-1.test/mqtt', 'wss://down-2.test/mqtt'];
    const net = createNetwork(brokers);
    const errors: string[] = [];

    const hostHandle = startHostRoom({
      roomCode: '123456',
      hostSide: 'red',
      brokers,
      webSocketFactory: (url) => new MockBrokerSocket(url, net),
      createPeer: () => new MockPeerTransport('H'),
      onBrokerReady: () => {},
      onPeerJoining: () => {},
      onError: (e) => errors.push(e),
    });

    await flushMicrotasks(8);

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('手动口令直连');

    hostHandle.close();
  });
});
