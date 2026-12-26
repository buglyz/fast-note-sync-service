import { describe, it, expect, beforeAll } from "vitest";
import protobuf from "protobufjs";
import path from "node:path";
import { decodeWsEnvelope, encodeWsEnvelope, encodeWsResponseToProtobuf } from "../src/lib/proto/envelope";
import { decodeActionPayload } from "../src/lib/proto/decode";
import { WSReceiveAction, WSSendAction } from "../src/lib/ws-actions";
import { Codes } from "../src/lib/code";

describe("Protobuf v1/sync.proto 双向逐字节兼容测试（零 eval 编码器 vs 官方 protobufjs）", () => {
  let root: protobuf.Root;

  beforeAll(async () => {
    root = await protobuf.load(path.resolve("proto/v1/sync.proto"));
  });

  it("客户端上行 NoteSyncRequest（含 13 位毫秒 int64、嵌套数组与批次字段）精确解码", () => {
    const WSMessage = root.lookupType("proto.v1.WSMessage");
    const NoteSyncRequest = root.lookupType("proto.v1.NoteSyncRequest");

    const rawReq = {
      context: "ctx-001",
      vault: "MyVault",
      lastTime: 1766718000123,
      batchIndex: 2,
      totalBatches: 5,
      notes: [
        { path: "日记/2026.md", pathHash: "-12345678", contentHash: "987654321", mtime: 1766718000555, ctime: 1766700000111 },
      ],
      delNotes: [{ path: "old.md", pathHash: "111" }],
      missingNotes: [{ path: "miss.md", pathHash: "222" }],
    };

    const innerBytes = NoteSyncRequest.encode(NoteSyncRequest.create(rawReq)).finish();
    const envBytes = WSMessage.encode(
      WSMessage.create({ type: WSReceiveAction.NoteSync, data: innerBytes })
    ).finish();

    const decodedEnv = decodeWsEnvelope(envBytes);
    expect(decodedEnv.type).toBe("NoteSync");

    const dto = decodeActionPayload(decodedEnv.type, decodedEnv.data)!;
    expect(dto.context).toBe("ctx-001");
    expect(dto.vault).toBe("MyVault");
    expect(dto.lastTime).toBe(1766718000123);
    expect(dto.batchIndex).toBe(2);
    expect(dto.totalBatches).toBe(5);
    expect(dto.notes).toEqual(rawReq.notes);
    expect(dto.delNotes).toEqual(rawReq.delNotes);
    expect(dto.missingNotes).toEqual(rawReq.missingNotes);
  });

  it("客户端上行 NoteSyncPageAckRequest（负数 pageIndex = -1 首次拉取）精确解码", () => {
    const NoteSyncPageAckRequest = root.lookupType("proto.v1.NoteSyncPageAckRequest");
    const bytes = NoteSyncPageAckRequest.encode(
      NoteSyncPageAckRequest.create({ context: "ctx-page", vault: "VaultA", pageIndex: -1 })
    ).finish();

    const dto = decodeActionPayload(WSReceiveAction.NoteSyncPageAck, bytes)!;
    expect(dto).toEqual({ context: "ctx-page", vault: "VaultA", pageIndex: -1 });
  });

  it("服务端下行 NoteSyncModify + 1-based pageIndex 经官方 protobufjs 无损还原", () => {
    const WSMessage = root.lookupType("proto.v1.WSMessage");
    const WSResponse = root.lookupType("proto.v1.WSResponse");
    const NoteSyncModifyMessage = root.lookupType("proto.v1.NoteSyncModifyMessage");

    const codeObj = Codes.Success.withData({
      path: "笔记/测试.md",
      pathHash: "-677306325",
      content: "# 标题\n正文内容",
      contentHash: "12345678",
      ctime: 1766700000000,
      mtime: 1766718000999,
      lastTime: 1766718001234,
    })
      .withVault("Work")
      .withContext("sync-1")
      .withPageIndex(1);

    const frame = encodeWsResponseToProtobuf(WSSendAction.NoteSyncModify, codeObj.toRes("zh_cn"));
    expect(String.fromCharCode(frame[0], frame[1])).toBe("pb");

    const env = WSMessage.toObject(WSMessage.decode(frame.subarray(2)), { defaults: true }) as {
      type: string;
      data: Uint8Array;
    };
    expect(env.type).toBe("NoteSyncModify");

    const resp = WSResponse.toObject(WSResponse.decode(env.data), { defaults: true }) as {
      code: number;
      status: boolean;
      message: string;
      vault: string;
      context: string;
      pageIndex: number;
      data: Uint8Array;
    };
    expect(resp.code).toBe(1);
    expect(resp.status).toBe(true);
    expect(resp.message).toBe("成功");
    expect(resp.vault).toBe("Work");
    expect(resp.context).toBe("sync-1");
    expect(resp.pageIndex).toBe(1);

    const payload = NoteSyncModifyMessage.toObject(NoteSyncModifyMessage.decode(resp.data), {
      defaults: true,
      longs: Number,
    });
    expect(payload).toEqual({
      path: "笔记/测试.md",
      pathHash: "-677306325",
      content: "# 标题\n正文内容",
      contentHash: "12345678",
      ctime: 1766700000000,
      mtime: 1766718000999,
      lastTime: 1766718001234,
    });
  });

  it("服务端下行 NoteSyncPageMessage（无 field 1，从 field 2 起）与 FileSyncRenameMessage（field 7=lastTime, 8=oldPath, 9=oldPathHash）精确对齐", () => {
    const WSMessage = root.lookupType("proto.v1.WSMessage");
    const WSResponse = root.lookupType("proto.v1.WSResponse");
    const NoteSyncPageMessage = root.lookupType("proto.v1.NoteSyncPageMessage");
    const FileSyncRenameMessage = root.lookupType("proto.v1.FileSyncRenameMessage");

    const pageFrame = encodeWsResponseToProtobuf(
      WSSendAction.NoteSyncPage,
      Codes.Success.withData({ pageIndex: 2, pageSize: 200, totalCount: 15, isLast: true }).toRes("en")
    );
    const pEnv = WSMessage.decode(pageFrame.subarray(2)) as unknown as { data: Uint8Array };
    const pResp = WSResponse.decode(pEnv.data) as unknown as { data: Uint8Array };
    const pBody = NoteSyncPageMessage.toObject(NoteSyncPageMessage.decode(pResp.data), { defaults: true });
    expect(pBody).toEqual({ pageIndex: 2, pageSize: 200, totalCount: 15, isLast: true });

    const renFrame = encodeWsResponseToProtobuf(
      WSSendAction.FileSyncRename,
      Codes.Success.withData({
        path: "img/new.png",
        pathHash: "100",
        contentHash: "200",
        ctime: 1700000000001,
        mtime: 1700000000002,
        size: 4096,
        lastTime: 1700000000003,
        oldPath: "img/old.png",
        oldPathHash: "99",
      }).toRes("en")
    );
    const rEnv = WSMessage.decode(renFrame.subarray(2)) as unknown as { data: Uint8Array };
    const rResp = WSResponse.decode(rEnv.data) as unknown as { data: Uint8Array };
    const rBody = FileSyncRenameMessage.toObject(FileSyncRenameMessage.decode(rResp.data), {
      defaults: true,
      longs: Number,
    });
    expect(rBody).toEqual({
      path: "img/new.png",
      pathHash: "100",
      contentHash: "200",
      ctime: 1700000000001,
      mtime: 1700000000002,
      size: 4096,
      lastTime: 1700000000003,
      oldPath: "img/old.png",
      oldPathHash: "99",
    });

    // 验证封装工具前缀
    const wrapped = encodeWsEnvelope("Ping", new Uint8Array([1, 2]));
    expect(decodeWsEnvelope(wrapped.subarray(2)).type).toBe("Ping");
  });
});
