/**
 * 零依赖、零 eval 的 Proto3 Wire Format 编解码器
 * 专为 Cloudflare Workers 沙箱设计，支持完整 64-bit 有符号整数（含 -1 与毫秒级时间戳）
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const WIRE_VARINT = 0;
export const WIRE_64BIT = 1;
export const WIRE_BYTES = 2;
export const WIRE_32BIT = 5;

export class ProtoWriter {
  private buf: Uint8Array;
  private pos = 0;

  constructor(initialCapacity = 128) {
    this.buf = new Uint8Array(initialCapacity);
  }

  private ensure(extra: number): void {
    if (this.pos + extra <= this.buf.length) return;
    let next = this.buf.length * 2;
    while (next < this.pos + extra) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(this.buf.subarray(0, this.pos), 0);
    this.buf = grown;
  }

  writeVarint32(val: number): this {
    let v = val >>> 0;
    this.ensure(5);
    while (v >= 0x80) {
      this.buf[this.pos++] = (v & 0x7f) | 0x80;
      v >>>= 7;
    }
    this.buf[this.pos++] = v;
    return this;
  }

  writeVarintBigInt(val: bigint): this {
    let v = BigInt.asUintN(64, val);
    this.ensure(10);
    while (v >= 0x80n) {
      this.buf[this.pos++] = Number(v & 0x7fn) | 0x80;
      v >>= 7n;
    }
    this.buf[this.pos++] = Number(v);
    return this;
  }

  writeTag(fieldNumber: number, wireType: number): this {
    return this.writeVarint32((fieldNumber << 3) | wireType);
  }

  /** Proto3 string：空字符串不落线 */
  string(fieldNumber: number, value: string | undefined | null): this {
    if (!value) return this;
    const bytes = textEncoder.encode(value);
    this.writeTag(fieldNumber, WIRE_BYTES);
    this.writeVarint32(bytes.byteLength);
    this.ensure(bytes.byteLength);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.byteLength;
    return this;
  }

  /** Proto3 bytes：空数组不落线 */
  bytes(fieldNumber: number, value: Uint8Array | undefined | null): this {
    if (!value || value.byteLength === 0) return this;
    this.writeTag(fieldNumber, WIRE_BYTES);
    this.writeVarint32(value.byteLength);
    this.ensure(value.byteLength);
    this.buf.set(value, this.pos);
    this.pos += value.byteLength;
    return this;
  }

  /** Proto3 bool：false 不落线 */
  bool(fieldNumber: number, value: boolean | undefined | null): this {
    if (!value) return this;
    this.writeTag(fieldNumber, WIRE_VARINT);
    this.ensure(1);
    this.buf[this.pos++] = 1;
    return this;
  }

  /** Proto3 int32：0 不落线；负数采用 64-bit two's complement 10-byte varint（标准 proto3 规范） */
  int32(fieldNumber: number, value: number | undefined | null): this {
    if (!value) return this;
    const n = Math.trunc(value);
    if (n === 0) return this;
    this.writeTag(fieldNumber, WIRE_VARINT);
    if (n >= 0) {
      this.writeVarint32(n);
    } else {
      this.writeVarintBigInt(BigInt(n));
    }
    return this;
  }

  /** Proto3 int64：0 不落线；支持毫秒时间戳与负数 */
  int64(fieldNumber: number, value: number | undefined | null): this {
    if (!value) return this;
    const n = Math.trunc(value);
    if (n === 0) return this;
    this.writeTag(fieldNumber, WIRE_VARINT);
    this.writeVarintBigInt(BigInt(n));
    return this;
  }

  /** 嵌入子消息（repeated 或 singular，即使子消息为空也按需写入） */
  message(fieldNumber: number, encoded: Uint8Array): this {
    this.writeTag(fieldNumber, WIRE_BYTES);
    this.writeVarint32(encoded.byteLength);
    this.ensure(encoded.byteLength);
    this.buf.set(encoded, this.pos);
    this.pos += encoded.byteLength;
    return this;
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

export class ProtoReader {
  private readonly buf: Uint8Array;
  private pos = 0;
  private readonly len: number;

  constructor(data: Uint8Array) {
    this.buf = data;
    this.len = data.byteLength;
  }

  hasMore(): boolean {
    return this.pos < this.len;
  }

  readVarintBigInt(): bigint {
    let result = 0n;
    let shift = 0n;
    while (this.pos < this.len) {
      const b = this.buf[this.pos++];
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) {
        return result;
      }
      shift += 7n;
      if (shift > 63n) {
        throw new Error("ProtoReader: varint overflow");
      }
    }
    throw new Error("ProtoReader: unexpected EOF while reading varint");
  }

  readTag(): { fieldNumber: number; wireType: number } {
    const tagBig = this.readVarintBigInt();
    if (tagBig <= 0n || tagBig > 0xffffffffn) {
      throw new Error("ProtoReader: invalid tag");
    }
    const tag = Number(tagBig);
    const fieldNumber = tag >>> 3;
    if (fieldNumber <= 0) {
      throw new Error("ProtoReader: invalid field number 0");
    }
    return {
      fieldNumber,
      wireType: tag & 0x7,
    };
  }

  readInt32(): number {
    const v = BigInt.asIntN(32, this.readVarintBigInt());
    return Number(v);
  }

  readInt64(): number {
    const v = BigInt.asIntN(64, this.readVarintBigInt());
    return Number(v);
  }

  readBool(): boolean {
    return this.readVarintBigInt() !== 0n;
  }

  readBytes(): Uint8Array {
    const lenBig = this.readVarintBigInt();
    if (lenBig < 0n || lenBig > BigInt(this.len - this.pos)) {
      throw new Error("ProtoReader: bytes length out of bounds");
    }
    const length = Number(lenBig);
    const slice = this.buf.subarray(this.pos, this.pos + length);
    this.pos += length;
    return slice;
  }

  readString(): string {
    return textDecoder.decode(this.readBytes());
  }

  skip(wireType: number): void {
    switch (wireType) {
      case WIRE_VARINT:
        this.readVarintBigInt();
        break;
      case WIRE_64BIT:
        if (this.pos + 8 > this.len) {
          throw new Error("ProtoReader: skip out of bounds");
        }
        this.pos += 8;
        break;
      case WIRE_BYTES: {
        const lenBig = this.readVarintBigInt();
        if (lenBig < 0n || lenBig > BigInt(this.len - this.pos)) {
          throw new Error("ProtoReader: skip bytes length out of bounds");
        }
        this.pos += Number(lenBig);
        break;
      }
      case WIRE_32BIT:
        if (this.pos + 4 > this.len) {
          throw new Error("ProtoReader: skip out of bounds");
        }
        this.pos += 4;
        break;
      default:
        throw new Error(`ProtoReader: unsupported wire type ${wireType}`);
    }
  }
}
