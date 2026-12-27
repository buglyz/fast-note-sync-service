import { describe, it, expect } from "vitest";
import { createMockEnv } from "./helpers/mock-cf";
import { makeMockWsClientContext } from "./helpers/ws-mock";
import { buildConfigFromEnv } from "../src/types/env";
import { FileService } from "../src/services/file-service";
import { encodeHash32, encodeHash32Bytes } from "../src/lib/hash";
import { encodeFileChunkFrame, WSSendAction } from "../src/lib/ws-actions";
import {
  handleFileUploadCheck,
  handleFileUploadChunkBinary,
  handleFileChunkDownload,
} from "../src/ws/handlers/file-ws";

describe("批次二可靠性回归：附件 R2 不可变键与 WS 分片同步（H11）", () => {
  it("附件重命名后重传旧路径不覆写 R2；分片边界校验、并发尾片去重、单流下载与临时片清理", async () => {
    const { env } = createMockEnv();
    const config = buildConfigFromEnv(env);
    const fileSvc = new FileService(env, config);

    // 1. 上传 a.png -> 重命名为 b.png -> 在旧路径 a.png 上传新内容 -> b.png 内容保持原样
    const bytesV1 = new Uint8Array([1, 2, 3, 4]);
    const bytesV2 = new Uint8Array([9, 8, 7, 6, 5]);
    const f1 = await fileSvc.directUpload(1, { vault: "V1", path: "a.png", bytes: bytesV1 });
    const { newFile: fB } = await fileSvc.rename(1, { vault: "V1", oldPath: "a.png", path: "b.png" });
    const fA2 = await fileSvc.directUpload(1, { vault: "V1", path: "a.png", bytes: bytesV2 });

    expect(fB.savePath).toBe(f1.savePath);
    expect(fA2.savePath).not.toBe(fB.savePath);

    const bObj = await env.BUCKET.get(fB.savePath);
    const aObj = await env.BUCKET.get(fA2.savePath);
    expect(Array.from(new Uint8Array(await bObj!.arrayBuffer()))).toEqual([1, 2, 3, 4]);
    expect(Array.from(new Uint8Array(await aObj!.arrayBuffer()))).toEqual([9, 8, 7, 6, 5]);

    // 2. WS 分片上传：越界分片拒绝、并发尾片仅完成一次、单流 BUCKET.get 仅 1 次
    const sentText: { action: string; code: number; data?: unknown }[] = [];
    const sentBin: Uint8Array[] = [];
    const ctx = makeMockWsClientContext({
      env,
      config,
      meta: { traceId: "t-file" },
      onText: (m) => sentText.push(m),
      onBinary: (f) => sentBin.push(f),
    });

    const payloadBytes = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]); // 10B / 4B = 3 chunks
    const now = Date.now();
    await handleFileUploadCheck(ctx, {
      vault: "V1",
      path: "chunked.bin",
      pathHash: encodeHash32("chunked.bin"),
      contentHash: encodeHash32Bytes(payloadBytes),
      size: payloadBytes.byteLength,
      ctime: now,
      mtime: now,
      context: "c1",
    });
    const sessionId = (sentText.find((m) => m.action === WSSendAction.FileUpload)!.data as { sessionId: string })
      .sessionId;

    // 越界 chunkIndex=99 -> 报错 305
    sentText.length = 0;
    await handleFileUploadChunkBinary(ctx, encodeFileChunkFrame(sessionId, 99, new Uint8Array([1])).subarray(2));
    expect(sentText.some((m) => m.code === 305)).toBe(true);

    // 正常发前两片，第三片并发连发两次 -> 仅触发一次 FileUploadAck
    sentText.length = 0;
    await handleFileUploadChunkBinary(ctx, encodeFileChunkFrame(sessionId, 0, payloadBytes.subarray(0, 4)).subarray(2));
    await handleFileUploadChunkBinary(ctx, encodeFileChunkFrame(sessionId, 1, payloadBytes.subarray(4, 8)).subarray(2));
    const tailFrame = encodeFileChunkFrame(sessionId, 2, payloadBytes.subarray(8, 10)).subarray(2);
    await Promise.all([
      handleFileUploadChunkBinary(ctx, tailFrame),
      handleFileUploadChunkBinary(ctx, tailFrame),
    ]);
    expect(sentText.filter((m) => m.action === WSSendAction.FileUploadAck).length).toBe(1);

    // 临时分片应已清理干净
    const r2Keys = (env.BUCKET as unknown as { _keys: () => string[] })._keys();
    expect(r2Keys.some((k) => k.startsWith(`temp/uploads/${sessionId}`))).toBe(false);

    // 单流下载：10 字节分 3 片下发但只发起 1 次 BUCKET.get
    const beforeGets = (env.BUCKET as unknown as { _getCount: () => number })._getCount();
    sentBin.length = 0;
    await handleFileChunkDownload(ctx, { vault: "V1", path: "chunked.bin", context: "dl" });
    const afterGets = (env.BUCKET as unknown as { _getCount: () => number })._getCount();
    expect(afterGets - beforeGets).toBe(1);
    expect(sentBin.length).toBe(3);

    const rebuilt = new Uint8Array(10);
    let p = 0;
    for (const f of sentBin) {
      rebuilt.set(f.subarray(42), p);
      p += f.subarray(42).byteLength;
    }
    expect(Array.from(rebuilt)).toEqual(Array.from(payloadBytes));
  });
});
