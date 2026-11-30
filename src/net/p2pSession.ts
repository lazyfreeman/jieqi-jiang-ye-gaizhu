import type { Side } from '../engine/types';
import { parseP2PMessage, serializeP2PMessage, type P2PMessage } from './protocol';
import { decodeSignalToken, encodeAnswerSignal, encodeOfferSignal } from './signalCodec';

export type P2PRole = 'host' | 'guest';

export type P2PConnectionStatus =
  | 'idle'
  | 'signaling'
  | 'room_waiting'
  | 'gathering'
  | 'waiting_answer'
  | 'waiting_host'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'failed';

export interface P2PSessionCallbacks {
  onStatusChange: (status: P2PConnectionStatus) => void;
  onMessage: (msg: P2PMessage) => void;
  onError: (message: string) => void;
}

export const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.miwifi.com:3478' },
  { urls: 'stun:stun.qq.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

const ICE_GATHER_HARD_TIMEOUT_MS = 3500;
const ICE_GATHER_SRFLX_STALL_MS = 900;
const CONNECT_TIMEOUT_MS = 20000;
const RECONNECT_GRACE_MS = 7000;

export class P2PSession {
  public readonly role: P2PRole;
  public status: P2PConnectionStatus = 'idle';

  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private callbacks: P2PSessionCallbacks;
  private connectTimer: number | null = null;
  private disconnectGraceTimer: number | null = null;
  private pendingRemoteCandidates: RTCIceCandidateInit[] = [];
  private remoteDescSet = false;
  private closed = false;

  constructor(role: P2PRole, callbacks: P2PSessionCallbacks) {
    this.role = role;
    this.callbacks = callbacks;
  }

  static isSupported(): boolean {
    return typeof RTCPeerConnection !== 'undefined';
  }

  private setStatus(status: P2PConnectionStatus): void {
    if (this.closed || this.status === status) return;
    this.status = status;
    this.callbacks.onStatusChange(status);
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== null) {
      window.clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private clearDisconnectGraceTimer(): void {
    if (this.disconnectGraceTimer !== null) {
      window.clearTimeout(this.disconnectGraceTimer);
      this.disconnectGraceTimer = null;
    }
  }

  private enterReconnectingGrace(): void {
    if (this.closed || this.status !== 'connected') return;
    this.setStatus('reconnecting');
    if (this.disconnectGraceTimer !== null) return;
    this.disconnectGraceTimer = window.setTimeout(() => {
      this.disconnectGraceTimer = null;
      if (this.closed || this.status !== 'reconnecting') return;
      this.setStatus('disconnected');
    }, RECONNECT_GRACE_MS);
  }

  private startConnectTimeout(reason: string): void {
    this.clearConnectTimer();
    this.connectTimer = window.setTimeout(() => {
      this.connectTimer = null;
      if (this.closed || this.status === 'connected') return;
      this.setStatus('failed');
      this.callbacks.onError(reason);
    }, CONNECT_TIMEOUT_MS);
  }

  private ensureSupported(): void {
    if (!P2PSession.isSupported()) {
      throw new Error('当前浏览器或运行环境不支持 WebRTC P2P 联机');
    }
  }

  private createPeerConnection(): RTCPeerConnection {
    const pc = new RTCPeerConnection({ iceServers: DEFAULT_ICE_SERVERS });

    pc.oniceconnectionstatechange = () => {
      if (this.closed || this.pc !== pc) return;
      const iceState = pc.iceConnectionState;
      if (iceState === 'checking' && this.status !== 'reconnecting' && this.status !== 'connected') {
        this.setStatus('connecting');
        this.startConnectTimeout('P2P 直连超时（可能是双方网络处于对称型 NAT，可尝试切换 Wi-Fi 或热点后重试）');
      } else if (iceState === 'connected' || iceState === 'completed') {
        if (this.status === 'reconnecting' && this.dc?.readyState === 'open') {
          this.clearDisconnectGraceTimer();
          this.setStatus('connected');
        }
      } else if (iceState === 'failed') {
        this.clearConnectTimer();
        this.clearDisconnectGraceTimer();
        if (this.status === 'connected' || this.status === 'reconnecting') {
          this.setStatus('disconnected');
        } else {
          this.setStatus('failed');
          this.callbacks.onError('P2P 穿透失败（可能是网络防火墙或对称型 NAT 限制，可尝试更换网络）');
        }
      } else if (iceState === 'disconnected') {
        if (this.status === 'connected') {
          this.clearConnectTimer();
          this.enterReconnectingGrace();
        }
      } else if (iceState === 'closed' && (this.status === 'connected' || this.status === 'reconnecting')) {
        this.clearConnectTimer();
        this.clearDisconnectGraceTimer();
        this.setStatus('disconnected');
      }
    };

    pc.onconnectionstatechange = () => {
      if (this.closed || this.pc !== pc) return;
      const connState = pc.connectionState;
      if (connState === 'connected') {
        if (this.status === 'reconnecting' && this.dc?.readyState === 'open') {
          this.clearDisconnectGraceTimer();
          this.setStatus('connected');
        }
      } else if (connState === 'failed') {
        this.clearConnectTimer();
        this.clearDisconnectGraceTimer();
        if (this.status === 'connected' || this.status === 'reconnecting') {
          this.setStatus('disconnected');
        } else {
          this.setStatus('failed');
          this.callbacks.onError('P2P 连接建立失败，请检查网络后重试');
        }
      } else if (connState === 'disconnected' && this.status === 'connected') {
        this.clearConnectTimer();
        this.enterReconnectingGrace();
      }
    };

    return pc;
  }

  private attachDataChannel(dc: RTCDataChannel): void {
    this.dc = dc;
    dc.onopen = () => {
      if (this.closed || this.dc !== dc) return;
      this.clearConnectTimer();
      this.clearDisconnectGraceTimer();
      this.setStatus('connected');
    };
    dc.onclose = () => {
      if (this.closed || this.dc !== dc) return;
      this.clearConnectTimer();
      this.clearDisconnectGraceTimer();
      if (this.status === 'connected' || this.status === 'reconnecting' || this.status === 'connecting') {
        this.setStatus('disconnected');
      }
    };
    dc.onerror = () => {
      if (this.closed || this.dc !== dc) return;
      if (this.status !== 'connected') {
        this.clearConnectTimer();
        this.setStatus('failed');
        this.callbacks.onError('P2P 数据通道异常关闭');
      }
    };
    dc.onmessage = (ev) => {
      if (this.closed || this.dc !== dc) return;
      if (typeof ev.data !== 'string') return;
      const msg = parseP2PMessage(ev.data);
      if (msg) {
        this.callbacks.onMessage(msg);
      }
    };
  }

  private waitForIceGathering(pc: RTCPeerConnection): Promise<void> {
    if (pc.iceGatheringState === 'complete') {
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      let finished = false;
      let hasSrflx = false;
      let hardTimer: number | null = null;
      let stallTimer: number | null = null;

      const finish = () => {
        if (finished) return;
        finished = true;
        if (hardTimer !== null) window.clearTimeout(hardTimer);
        if (stallTimer !== null) window.clearTimeout(stallTimer);
        pc.removeEventListener('icegatheringstatechange', onStateChange);
        pc.removeEventListener('icecandidate', onCandidate);
        resolve();
      };

      const scheduleStallFinish = () => {
        if (stallTimer !== null) window.clearTimeout(stallTimer);
        stallTimer = window.setTimeout(finish, ICE_GATHER_SRFLX_STALL_MS);
      };

      const onStateChange = () => {
        if (pc.iceGatheringState === 'complete') {
          finish();
        }
      };

      const onCandidate = (ev: RTCPeerConnectionIceEvent) => {
        if (!ev.candidate) {
          finish();
          return;
        }
        if (ev.candidate.candidate && ev.candidate.candidate.includes(' typ srflx ')) {
          hasSrflx = true;
        }
        if (hasSrflx) {
          scheduleStallFinish();
        }
      };

      pc.addEventListener('icegatheringstatechange', onStateChange);
      pc.addEventListener('icecandidate', onCandidate);
      hardTimer = window.setTimeout(finish, ICE_GATHER_HARD_TIMEOUT_MS);
    });
  }

  async createHostOffer(hostSide: Side): Promise<string> {
    this.ensureSupported();
    if (this.role !== 'host') {
      throw new Error('仅房主可生成邀请口令');
    }

    this.setStatus('gathering');
    const pc = this.createPeerConnection();
    this.pc = pc;

    const dc = pc.createDataChannel('jieqi-p2p', { ordered: true });
    this.attachDataChannel(dc);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await this.waitForIceGathering(pc);

    if (this.closed) {
      throw new Error('联机连接已取消');
    }

    const sdp = pc.localDescription?.sdp ?? offer.sdp;
    if (!sdp) {
      throw new Error('未能生成有效的邀请连接信息');
    }

    const token = await encodeOfferSignal(sdp, hostSide);
    this.setStatus('waiting_answer');
    return token;
  }

  async acceptGuestAnswer(rawToken: string): Promise<void> {
    this.ensureSupported();
    if (this.role !== 'host' || !this.pc) {
      throw new Error('请先生成邀请口令后再输入应答口令');
    }

    const decoded = await decodeSignalToken(rawToken);
    if (decoded.kind !== 'answer') {
      throw new Error('这是邀请口令（JQO1），请粘贴好友发回的应答口令（JQA1）');
    }

    this.setStatus('connecting');
    this.startConnectTimeout('P2P 直连超时，请确认双方网络可用或重新生成口令再试');
    await this.pc.setRemoteDescription({ type: 'answer', sdp: decoded.sdp });
  }

  async joinWithHostOffer(rawToken: string): Promise<{ answerToken: string; hostSide: Side }> {
    this.ensureSupported();
    if (this.role !== 'guest') {
      throw new Error('仅加入方可使用邀请口令');
    }

    const decoded = await decodeSignalToken(rawToken);
    if (decoded.kind !== 'offer') {
      throw new Error('这是应答口令（JQA1），请粘贴房主发来的邀请口令（JQO1）');
    }

    this.setStatus('gathering');
    const pc = this.createPeerConnection();
    this.pc = pc;

    pc.ondatachannel = (ev) => {
      if (this.closed || this.pc !== pc) return;
      this.attachDataChannel(ev.channel);
    };

    await pc.setRemoteDescription({ type: 'offer', sdp: decoded.sdp });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await this.waitForIceGathering(pc);

    if (this.closed) {
      throw new Error('联机连接已取消');
    }

    const sdp = pc.localDescription?.sdp ?? answer.sdp;
    if (!sdp) {
      throw new Error('未能生成有效的应答连接信息');
    }

    const answerToken = await encodeAnswerSignal(sdp);
    // 等待房主人工复制粘贴应答口令，不启动短连接超时；进入 checking 后再计时
    this.setStatus('waiting_host');
    return { answerToken, hostSide: decoded.hostSide };
  }

  private async flushPendingRemoteCandidates(): Promise<void> {
    const pc = this.pc;
    if (!pc || !this.remoteDescSet || this.closed) return;
    const queued = this.pendingRemoteCandidates.splice(0, this.pendingRemoteCandidates.length);
    for (const candidate of queued) {
      if (this.closed || this.pc !== pc) return;
      try {
        await pc.addIceCandidate(candidate);
      } catch {
        // 忽略单个失效候选，继续尝试其余候选
      }
    }
  }

  async createOfferForSignaling(onIceCandidate: (candidate: RTCIceCandidateInit) => void): Promise<string> {
    this.ensureSupported();
    if (this.role !== 'host') {
      throw new Error('仅房主可发起房间 Offer');
    }

    const pc = this.createPeerConnection();
    this.pc = pc;
    this.remoteDescSet = false;
    this.pendingRemoteCandidates = [];

    const dc = pc.createDataChannel('jieqi-p2p', { ordered: true });
    this.attachDataChannel(dc);

    pc.onicecandidate = (ev) => {
      if (this.closed || this.pc !== pc || !ev.candidate) return;
      onIceCandidate(ev.candidate.toJSON());
    };

    this.setStatus('connecting');
    this.startConnectTimeout('P2P 直连超时（可能是双方网络处于对称型 NAT，可切换 Wi-Fi / 热点重试）');

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    if (this.closed || this.pc !== pc) {
      throw new Error('联机连接已取消');
    }

    const sdp = pc.localDescription?.sdp ?? offer.sdp;
    if (!sdp) {
      throw new Error('未能生成有效的房间 Offer');
    }
    return sdp;
  }

  async acceptOfferForSignaling(
    offerSdp: string,
    onIceCandidate: (candidate: RTCIceCandidateInit) => void
  ): Promise<string> {
    this.ensureSupported();
    if (this.role !== 'guest') {
      throw new Error('仅加入方可响应房间 Offer');
    }

    const pc = this.createPeerConnection();
    this.pc = pc;
    this.remoteDescSet = false;
    this.pendingRemoteCandidates = [];

    pc.ondatachannel = (ev) => {
      if (this.closed || this.pc !== pc) return;
      this.attachDataChannel(ev.channel);
    };

    pc.onicecandidate = (ev) => {
      if (this.closed || this.pc !== pc || !ev.candidate) return;
      onIceCandidate(ev.candidate.toJSON());
    };

    this.setStatus('connecting');
    this.startConnectTimeout('P2P 直连超时（可能是双方网络处于对称型 NAT，可切换 Wi-Fi / 热点重试）');

    await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
    if (this.closed || this.pc !== pc) {
      throw new Error('联机连接已取消');
    }
    this.remoteDescSet = true;
    await this.flushPendingRemoteCandidates();

    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);

    if (this.closed || this.pc !== pc) {
      throw new Error('联机连接已取消');
    }

    const sdp = pc.localDescription?.sdp ?? answer.sdp;
    if (!sdp) {
      throw new Error('未能生成有效的房间 Answer');
    }
    return sdp;
  }

  async acceptAnswerForSignaling(answerSdp: string): Promise<void> {
    this.ensureSupported();
    if (this.role !== 'host' || !this.pc || this.closed) return;

    await this.pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    if (this.closed) return;
    this.remoteDescSet = true;
    await this.flushPendingRemoteCandidates();
  }

  async addRemoteIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    if (this.closed || !this.pc) return;
    if (!this.remoteDescSet) {
      this.pendingRemoteCandidates.push(candidate);
      return;
    }
    try {
      await this.pc.addIceCandidate(candidate);
    } catch {
      // 忽略单个失效候选
    }
  }

  send(msg: P2PMessage): boolean {
    if (this.closed || !this.dc || this.dc.readyState !== 'open') {
      return false;
    }
    try {
      this.dc.send(serializeP2PMessage(msg));
      return true;
    } catch {
      return false;
    }
  }

  close(notifyPeer = false): void {
    if (this.closed) return;
    if (notifyPeer) {
      this.send({ type: 'leave' });
    }
    this.closed = true;
    this.clearConnectTimer();
    this.clearDisconnectGraceTimer();
    this.pendingRemoteCandidates = [];
    this.remoteDescSet = false;

    if (this.dc) {
      try {
        this.dc.onopen = null;
        this.dc.onclose = null;
        this.dc.onerror = null;
        this.dc.onmessage = null;
        this.dc.close();
      } catch {
        // ignore close errors
      }
      this.dc = null;
    }

    if (this.pc) {
      try {
        this.pc.oniceconnectionstatechange = null;
        this.pc.onconnectionstatechange = null;
        this.pc.ondatachannel = null;
        this.pc.onicecandidate = null;
        this.pc.close();
      } catch {
        // ignore close errors
      }
      this.pc = null;
    }
  }
}
