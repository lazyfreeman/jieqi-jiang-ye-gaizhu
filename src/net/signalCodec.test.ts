import { describe, expect, it } from 'vitest';
import {
  base64UrlToUint8,
  decodeSignalToken,
  encodeAnswerSignal,
  encodeOfferSignal,
  uint8ToBase64Url,
} from './signalCodec';

const SAMPLE_OFFER_SDP = [
  'v=0',
  'o=- 123456789 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 192.0.2.1',
  'a=candidate:1 1 UDP 2122260223 192.168.1.10 51234 typ host',
  'a=candidate:2 1 UDP 1686052607 203.0.113.5 42111 typ srflx raddr 192.168.1.10 rport 51234',
  '',
].join('\r\n');

const SAMPLE_ANSWER_SDP = [
  'v=0',
  'o=- 987654321 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 198.51.100.2',
  'a=candidate:1 1 UDP 1686052607 198.51.100.2 54321 typ srflx raddr 10.0.0.2 rport 54321',
  '',
].join('\r\n');

describe('signalCodec', () => {
  it('round-trips arbitrary bytes through base64url', () => {
    const raw = new Uint8Array(256);
    for (let i = 0; i < raw.length; i++) raw[i] = i;
    const encoded = uint8ToBase64Url(raw);
    expect(encoded).not.toMatch(/[+/=]/);
    expect(Array.from(base64UrlToUint8(encoded))).toEqual(Array.from(raw));
  });

  it('encodes and decodes offer tokens with hostSide preserved', async () => {
    const redToken = await encodeOfferSignal(SAMPLE_OFFER_SDP, 'red');
    expect(redToken).toMatch(/^JQO1[ZR]-/);
    const decodedRed = await decodeSignalToken(redToken);
    expect(decodedRed).toEqual({
      kind: 'offer',
      hostSide: 'red',
      sdp: SAMPLE_OFFER_SDP,
    });

    const blackToken = await encodeOfferSignal(SAMPLE_OFFER_SDP, 'black');
    const decodedBlack = await decodeSignalToken(blackToken);
    expect(decodedBlack).toEqual({
      kind: 'offer',
      hostSide: 'black',
      sdp: SAMPLE_OFFER_SDP,
    });
  });

  it('encodes and decodes answer tokens', async () => {
    const token = await encodeAnswerSignal(SAMPLE_ANSWER_SDP);
    expect(token).toMatch(/^JQA1[ZR]-/);
    const decoded = await decodeSignalToken(token);
    expect(decoded).toEqual({
      kind: 'answer',
      sdp: SAMPLE_ANSWER_SDP,
    });
  });

  it('extracts token embedded inside chat text with surrounding Chinese words and newlines', async () => {
    const token = await encodeOfferSignal(SAMPLE_OFFER_SDP, 'red');
    const chatMessage = `来下揭棋！\n复制这段口令打开页面粘贴：\n${token}\n等你应答哦～`;
    const decoded = await decodeSignalToken(chatMessage);
    expect(decoded.kind).toBe('offer');
    expect(decoded.sdp).toBe(SAMPLE_OFFER_SDP);
  });

  it('encodes and decodes large real-world SDP payloads (>= 4 KB) without stream deadlock', async () => {
    const extraCandidates = Array.from(
      { length: 60 },
      (_, idx) =>
        `a=candidate:${idx + 10} 1 UDP 1686052607 203.0.113.${(idx % 200) + 1} ${40000 + idx} typ srflx raddr 192.168.1.10 rport ${50000 + idx}`
    ).join('\r\n');
    const largeSdp = `${SAMPLE_OFFER_SDP}${extraCandidates}\r\n`;
    expect(largeSdp.length).toBeGreaterThanOrEqual(4096);

    const token = await encodeOfferSignal(largeSdp, 'red');
    const decoded = await decodeSignalToken(token);
    expect(decoded).toEqual({
      kind: 'offer',
      hostSide: 'red',
      sdp: largeSdp,
    });
  });

  it('throws clear Chinese errors for empty or corrupted tokens', async () => {
    await expect(decodeSignalToken('   ')).rejects.toThrow('请先粘贴');
    await expect(decodeSignalToken('随便发一段话')).rejects.toThrow('未识别到有效口令');
    await expect(decodeSignalToken('JQO1Z-AAAA')).rejects.toThrow('口令解码失败');
    await expect(decodeSignalToken('JQA1R-YWJj')).rejects.toThrow('口令内容已损坏');
  });
});
