import type { Side } from '../engine/types';
import {
  buildRoomTopic,
  MultiBrokerMqttChannel,
  parseRoomSignalMessage,
  type RoomSignalMessage,
  type WebSocketLike,
} from './mqttClient';

export interface SignalingPeerTransport {
  createOfferForSignaling(onIceCandidate: (candidate: RTCIceCandidateInit) => void): Promise<string>;
  acceptOfferForSignaling(
    offerSdp: string,
    onIceCandidate: (candidate: RTCIceCandidateInit) => void
  ): Promise<string>;
  acceptAnswerForSignaling(answerSdp: string): Promise<void>;
  addRemoteIceCandidate(candidate: RTCIceCandidateInit): Promise<void>;
}

export interface RoomSignalingHandle {
  roomCode: string;
  close: () => void;
}

export interface HostRoomOptions {
  roomCode: string;
  hostSide: Side;
  createPeer: () => SignalingPeerTransport;
  brokers?: readonly string[];
  connectTimeoutMs?: number;
  webSocketFactory?: (url: string) => WebSocketLike;
  onBrokerReady: (readyCount: number) => void;
  onPeerJoining: () => void;
  onError: (message: string) => void;
}

export interface GuestRoomOptions {
  roomCode: string;
  createPeer: () => SignalingPeerTransport;
  brokers?: readonly string[];
  connectTimeoutMs?: number;
  lookupTimeoutMs?: number;
  joinRetryMs?: number;
  answerRetryMs?: number;
  webSocketFactory?: (url: string) => WebSocketLike;
  onBrokerReady: (readyCount: number) => void;
  onOfferReceived: (hostSide: Side) => void;
  onError: (message: string) => void;
}

const DEFAULT_LOOKUP_TIMEOUT_MS = 15000;
const DEFAULT_JOIN_RETRY_MS = 1500;
const DEFAULT_ANSWER_RETRY_MS = 1200;
const SIGNALING_FAIL_MSG =
  '无法连接到公共信令服务器（可能受当前网络或平台外链限制），建议切换为「手动口令直连」模式';

export function createRandomId(len = 10): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const bytes = new Uint8Array(len);
    globalThis.crypto.getRandomValues(bytes);
    for (let i = 0; i < len; i++) {
      out += alphabet[bytes[i] % alphabet.length];
    }
    return out;
  }
  for (let i = 0; i < len; i++) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return out;
}

function iceCandidateKey(c: RTCIceCandidateInit): string {
  return `${c.candidate ?? ''}|${c.sdpMid ?? ''}|${c.sdpMLineIndex ?? ''}`;
}

export function startHostRoom(options: HostRoomOptions): RoomSignalingHandle {
  const roomCode = options.roomCode.trim().toUpperCase();
  const topic = buildRoomTopic(roomCode);
  const selfId = `h_${createRandomId(10)}`;

  let closed = false;
  let activeGuest: { peerId: string; reqId: string } | null = null;
  let peer: SignalingPeerTransport | null = null;
  let cachedOfferPayload: string | null = null;
  const cachedLocalIcePayloads: string[] = [];
  let answerAccepted = false;
  const seenRemoteIce = new Set<string>();
  const busyRepliedReqIds = new Set<string>();

  const sendMsg = (msg: RoomSignalMessage, brokerIndex?: number): void => {
    if (closed) return;
    channel.publish(JSON.stringify(msg), brokerIndex);
  };

  const replayHostHandshake = (brokerIndex?: number): void => {
    if (closed || !cachedOfferPayload) return;
    channel.publish(cachedOfferPayload, brokerIndex);
    for (const icePayload of cachedLocalIcePayloads) {
      channel.publish(icePayload, brokerIndex);
    }
  };

  const handleJoin = async (from: string, reqId: string): Promise<void> => {
    if (closed) return;

    if (activeGuest) {
      if (activeGuest.peerId === from && activeGuest.reqId === reqId) {
        replayHostHandshake();
        return;
      }
      const busyKey = `${from}:${reqId}`;
      if (!busyRepliedReqIds.has(busyKey)) {
        busyRepliedReqIds.add(busyKey);
        sendMsg({ v: 1, kind: 'busy', from: selfId, to: from, reqId });
      }
      return;
    }

    activeGuest = { peerId: from, reqId };
    options.onPeerJoining();

    try {
      const createdPeer = options.createPeer();
      peer = createdPeer;

      const sdp = await createdPeer.createOfferForSignaling((candidate) => {
        if (closed || !activeGuest) return;
        const icePayload = JSON.stringify({
          v: 1,
          kind: 'ice',
          from: selfId,
          to: activeGuest.peerId,
          reqId: activeGuest.reqId,
          candidate,
        } satisfies RoomSignalMessage);
        cachedLocalIcePayloads.push(icePayload);
        channel.publish(icePayload);
      });

      if (closed) return;

      cachedOfferPayload = JSON.stringify({
        v: 1,
        kind: 'offer',
        from: selfId,
        to: from,
        reqId,
        hostSide: options.hostSide,
        sdp,
      } satisfies RoomSignalMessage);
      replayHostHandshake();
    } catch (err) {
      if (closed) return;
      close();
      options.onError(err instanceof Error ? err.message : '创建房间直连失败，请重试');
    }
  };

  const channel = new MultiBrokerMqttChannel({
    topic,
    clientPrefix: 'jqh',
    brokers: options.brokers,
    connectTimeoutMs: options.connectTimeoutMs,
    webSocketFactory: options.webSocketFactory,
    onBrokerReady: (brokerIndex, readyCount) => {
      if (closed) return;
      options.onBrokerReady(readyCount);
      if (activeGuest && cachedOfferPayload) {
        replayHostHandshake(brokerIndex);
      }
    },
    onMessage: (raw) => {
      if (closed) return;
      const msg = parseRoomSignalMessage(raw);
      if (!msg || msg.from === selfId) return;

      if (msg.kind === 'join') {
        void handleJoin(msg.from, msg.reqId);
        return;
      }

      if (!activeGuest || msg.from !== activeGuest.peerId || msg.reqId !== activeGuest.reqId) {
        return;
      }

      if (msg.kind === 'answer') {
        if (msg.to !== selfId || answerAccepted) return;
        answerAccepted = true;
        if (peer) {
          void peer.acceptAnswerForSignaling(msg.sdp).catch((err) => {
            if (closed) return;
            close();
            options.onError(err instanceof Error ? err.message : '处理应答连接信息失败');
          });
        }
        return;
      }

      if (msg.kind === 'ice') {
        if (msg.to !== selfId) return;
        const key = iceCandidateKey(msg.candidate);
        if (seenRemoteIce.has(key)) return;
        seenRemoteIce.add(key);
        if (peer) {
          void peer.addRemoteIceCandidate(msg.candidate);
        }
      }
    },
    onAllFailed: () => {
      if (closed) return;
      close();
      options.onError(SIGNALING_FAIL_MSG);
    },
  });

  const close = (): void => {
    if (closed) return;
    closed = true;
    channel.close();
  };

  return { roomCode, close };
}

export function startGuestRoom(options: GuestRoomOptions): RoomSignalingHandle {
  const roomCode = options.roomCode.trim().toUpperCase();
  const topic = buildRoomTopic(roomCode);
  const selfId = `g_${createRandomId(10)}`;
  const reqId = createRandomId(10);

  const lookupTimeoutMs = options.lookupTimeoutMs ?? DEFAULT_LOOKUP_TIMEOUT_MS;
  const joinRetryMs = options.joinRetryMs ?? DEFAULT_JOIN_RETRY_MS;
  const answerRetryMs = options.answerRetryMs ?? DEFAULT_ANSWER_RETRY_MS;

  let closed = false;
  let startedDiscovery = false;
  let offerAccepted = false;
  let hostId: string | null = null;
  let peer: SignalingPeerTransport | null = null;
  let cachedAnswerPayload: string | null = null;
  const cachedLocalIcePayloads: string[] = [];
  const seenRemoteIce = new Set<string>();

  let lookupTimer: ReturnType<typeof setTimeout> | null = null;
  let joinRetryTimer: ReturnType<typeof setInterval> | null = null;
  let answerRetryTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimers = (): void => {
    if (lookupTimer !== null) {
      globalThis.clearTimeout(lookupTimer);
      lookupTimer = null;
    }
    if (joinRetryTimer !== null) {
      globalThis.clearInterval(joinRetryTimer);
      joinRetryTimer = null;
    }
    if (answerRetryTimer !== null) {
      globalThis.clearTimeout(answerRetryTimer);
      answerRetryTimer = null;
    }
  };

  const joinPayload = JSON.stringify({
    v: 1,
    kind: 'join',
    from: selfId,
    reqId,
  } satisfies RoomSignalMessage);

  const replayGuestResponse = (brokerIndex?: number): void => {
    if (closed || !cachedAnswerPayload) return;
    channel.publish(cachedAnswerPayload, brokerIndex);
    for (const icePayload of cachedLocalIcePayloads) {
      channel.publish(icePayload, brokerIndex);
    }
  };

  const handleOffer = async (msg: Extract<RoomSignalMessage, { kind: 'offer' }>): Promise<void> => {
    if (closed || offerAccepted) return;
    offerAccepted = true;
    hostId = msg.from;

    if (lookupTimer !== null) {
      globalThis.clearTimeout(lookupTimer);
      lookupTimer = null;
    }
    if (joinRetryTimer !== null) {
      globalThis.clearInterval(joinRetryTimer);
      joinRetryTimer = null;
    }

    options.onOfferReceived(msg.hostSide);

    try {
      const createdPeer = options.createPeer();
      peer = createdPeer;

      const answerSdp = await createdPeer.acceptOfferForSignaling(msg.sdp, (candidate) => {
        if (closed || !hostId) return;
        const icePayload = JSON.stringify({
          v: 1,
          kind: 'ice',
          from: selfId,
          to: hostId,
          reqId,
          candidate,
        } satisfies RoomSignalMessage);
        cachedLocalIcePayloads.push(icePayload);
        channel.publish(icePayload);
      });

      if (closed) return;

      cachedAnswerPayload = JSON.stringify({
        v: 1,
        kind: 'answer',
        from: selfId,
        to: hostId,
        reqId,
        sdp: answerSdp,
      } satisfies RoomSignalMessage);
      replayGuestResponse();

      answerRetryTimer = globalThis.setTimeout(() => {
        answerRetryTimer = null;
        if (!closed && cachedAnswerPayload) {
          channel.publish(cachedAnswerPayload);
        }
      }, answerRetryMs);
    } catch (err) {
      if (closed) return;
      close();
      options.onError(err instanceof Error ? err.message : '加入房间直连失败，请重试');
    }
  };

  const channel = new MultiBrokerMqttChannel({
    topic,
    clientPrefix: 'jqg',
    brokers: options.brokers,
    connectTimeoutMs: options.connectTimeoutMs,
    webSocketFactory: options.webSocketFactory,
    onBrokerReady: (brokerIndex, readyCount) => {
      if (closed) return;
      options.onBrokerReady(readyCount);

      if (offerAccepted) {
        replayGuestResponse(brokerIndex);
        return;
      }

      channel.publish(joinPayload, brokerIndex);
      if (!startedDiscovery) {
        startedDiscovery = true;
        lookupTimer = globalThis.setTimeout(() => {
          lookupTimer = null;
          if (closed || offerAccepted) return;
          close();
          options.onError('未找到该房间，请确认房间号是否正确且房主尚未关闭页面');
        }, lookupTimeoutMs);

        joinRetryTimer = globalThis.setInterval(() => {
          if (closed || offerAccepted) return;
          channel.publish(joinPayload);
        }, joinRetryMs);
      }
    },
    onMessage: (raw) => {
      if (closed) return;
      const msg = parseRoomSignalMessage(raw);
      if (!msg || msg.from === selfId) return;

      if (msg.kind === 'busy') {
        if (msg.to === selfId && msg.reqId === reqId && !offerAccepted) {
          close();
          options.onError('该房间已有其他玩家正在连线，请让房主创建新房间');
        }
        return;
      }

      if (msg.kind === 'offer') {
        if (msg.to === selfId && msg.reqId === reqId) {
          void handleOffer(msg);
        }
        return;
      }

      if (msg.kind === 'ice') {
        if (!hostId || msg.from !== hostId || msg.to !== selfId || msg.reqId !== reqId) return;
        const key = iceCandidateKey(msg.candidate);
        if (seenRemoteIce.has(key)) return;
        seenRemoteIce.add(key);
        if (peer) {
          void peer.addRemoteIceCandidate(msg.candidate);
        }
      }
    },
    onAllFailed: () => {
      if (closed) return;
      close();
      options.onError(SIGNALING_FAIL_MSG);
    },
  });

  const close = (): void => {
    if (closed) return;
    closed = true;
    clearTimers();
    channel.close();
  };

  return { roomCode, close };
}
