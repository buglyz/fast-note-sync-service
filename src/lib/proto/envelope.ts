import { ProtoReader, ProtoWriter } from "./wire";
import type { ResPayload } from "../code";
import { encodeActionPayload } from "./encode";

export interface DecodedEnvelope {
  type: string;
  data: Uint8Array;
}

/** 解包最外层 WSMessage（已去除 "pb" 2字节前缀） */
export function decodeWsEnvelope(data: Uint8Array): DecodedEnvelope {
  const r = new ProtoReader(data);
  let type = "";
  let inner: Uint8Array = new Uint8Array(0);
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1) type = r.readString();
    else if (fieldNumber === 2) inner = r.readBytes();
    else r.skip(wireType);
  }
  return { type, data: inner };
}

/** 编码外层 WSMessage 并附带 "pb" 2字节前缀（供测试及双向校验） */
export function encodeWsEnvelope(action: string, innerData: Uint8Array): Uint8Array {
  const envBytes = new ProtoWriter()
    .string(1, action)
    .bytes(2, innerData)
    .finish();
  const out = new Uint8Array(2 + envBytes.byteLength);
  out[0] = 0x70; // 'p'
  out[1] = 0x62; // 'b'
  out.set(envBytes, 2);
  return out;
}

/**
 * 编码服务端出站 ResPayload 为 "pb" + WSMessage(type=action, data=WSResponse(...))
 * 100% 对齐原版 protobuf_mapper.go EnSendDTOToProtobuf
 */
export function encodeWsResponseToProtobuf(action: string, res: ResPayload): Uint8Array {
  let innerData: Uint8Array = new Uint8Array(0);
  if (res.data !== undefined && res.data !== null) {
    innerData = encodeActionPayload(action, res.data);
  }

  const wsRespBytes = new ProtoWriter()
    .int32(1, res.code)
    .bool(2, res.status)
    .string(3, res.message)
    .bytes(4, innerData)
    .string(5, res.details)
    .string(6, res.vault)
    .string(7, res.context)
    .int32(8, typeof res.pageIndex === "number" ? res.pageIndex : 0)
    .finish();

  return encodeWsEnvelope(action, wsRespBytes);
}
