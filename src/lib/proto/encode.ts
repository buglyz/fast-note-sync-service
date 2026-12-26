import { ProtoWriter } from "./wire";
import { WSSendAction } from "../ws-actions";

type Rec = Record<string, unknown>;

const str = (o: Rec, k: string): string => (typeof o[k] === "string" ? (o[k] as string) : "");
const num = (o: Rec, k: string): number => (typeof o[k] === "number" ? (o[k] as number) : 0);
const bool = (o: Rec, k: string): boolean => Boolean(o[k]);

function encodeAck(o: Rec): Uint8Array {
  return new ProtoWriter()
    .int64(1, num(o, "lastTime"))
    .string(2, str(o, "path"))
    .string(3, str(o, "pathHash"))
    .finish();
}

function encodeSyncPage(o: Rec): Uint8Array {
  // 注意：sync.proto 中 *SyncPageMessage 字段编号从 2 开始（无 field 1）
  return new ProtoWriter()
    .int32(2, num(o, "pageIndex"))
    .int32(3, num(o, "pageSize"))
    .int32(4, num(o, "totalCount"))
    .bool(5, bool(o, "isLast"))
    .finish();
}

function encodeSyncEnd(o: Rec): Uint8Array {
  return new ProtoWriter()
    .int64(1, num(o, "lastTime"))
    .int64(2, num(o, "needUploadCount"))
    .int64(3, num(o, "needModifyCount"))
    .int64(4, num(o, "needSyncMtimeCount"))
    .int64(5, num(o, "needDeleteCount"))
    .finish();
}

function encodeMtime(o: Rec): Uint8Array {
  return new ProtoWriter()
    .string(1, str(o, "path"))
    .int64(2, num(o, "ctime"))
    .int64(3, num(o, "mtime"))
    .int64(4, num(o, "lastTime"))
    .finish();
}

function encodeHistoricalVersion(item: Rec): Uint8Array {
  return new ProtoWriter()
    .string(1, str(item, "version"))
    .string(2, str(item, "changelogContent"))
    .finish();
}

/** 编码服务端出站 DTO 载荷为 Protobuf 二进制（100% 对齐 protobuf_mapper.go enSendDataPayload） */
export function encodeActionPayload(action: string, data: unknown): Uint8Array {
  if (data === null || data === undefined || typeof data !== "object") {
    return new TextEncoder().encode(JSON.stringify(data));
  }
  const o = data as Rec;

  switch (action) {
    case WSSendAction.NoteSyncPage:
    case WSSendAction.FileSyncPage:
    case WSSendAction.SettingSyncPage:
    case WSSendAction.FolderSyncPage:
      return encodeSyncPage(o);

    case WSSendAction.ClientInfo: {
      const w = new ProtoWriter()
        .bool(1, bool(o, "githubAvailable"))
        .bool(2, bool(o, "versionIsNew"))
        .string(3, str(o, "versionNewName"))
        .string(4, str(o, "versionNewLink"))
        .string(5, str(o, "versionNewChangelog"))
        .string(6, str(o, "versionNewChangelogContent"));
      if (Array.isArray(o.versionHistory)) {
        for (const item of o.versionHistory) {
          if (item && typeof item === "object") {
            w.message(7, encodeHistoricalVersion(item as Rec));
          }
        }
      }
      w.bool(8, bool(o, "pluginVersionIsNew"))
        .string(9, str(o, "pluginVersionNewName"))
        .string(10, str(o, "pluginVersionNewLink"))
        .string(11, str(o, "pluginVersionNewChangelog"))
        .string(12, str(o, "pluginVersionNewChangelogContent"));
      if (Array.isArray(o.pluginVersionHistory)) {
        for (const item of o.pluginVersionHistory) {
          if (item && typeof item === "object") {
            w.message(13, encodeHistoricalVersion(item as Rec));
          }
        }
      }
      return w
        .int32(14, num(o, "syncUpChunkNum"))
        .int32(15, num(o, "syncDownChunkNum"))
        .int32(16, num(o, "pipelineWindowUp"))
        .int32(17, num(o, "pipelineWindowDown"))
        .finish();
    }

    case WSSendAction.NoteSyncModify:
      return new ProtoWriter()
        .string(1, str(o, "path"))
        .string(2, str(o, "pathHash"))
        .string(3, str(o, "content"))
        .string(4, str(o, "contentHash"))
        .int64(5, num(o, "ctime"))
        .int64(6, num(o, "mtime"))
        .int64(7, num(o, "lastTime"))
        .finish();

    case WSSendAction.NoteSyncDelete:
    case WSSendAction.FileSyncDelete:
      return new ProtoWriter()
        .string(1, str(o, "path"))
        .string(2, str(o, "pathHash"))
        .int64(3, num(o, "ctime"))
        .int64(4, num(o, "mtime"))
        .int64(5, num(o, "size"))
        .int64(6, num(o, "lastTime"))
        .finish();

    case WSSendAction.NoteSyncRename:
      return new ProtoWriter()
        .string(1, str(o, "path"))
        .string(2, str(o, "pathHash"))
        .string(3, str(o, "contentHash"))
        .int64(4, num(o, "ctime"))
        .int64(5, num(o, "mtime"))
        .int64(6, num(o, "size"))
        .string(7, str(o, "oldPath"))
        .string(8, str(o, "oldPathHash"))
        .int64(9, num(o, "lastTime"))
        .finish();

    case WSSendAction.NoteSyncMtime:
    case WSSendAction.FileSyncMtime:
    case WSSendAction.SettingSyncMtime:
      return encodeMtime(o);

    case WSSendAction.NoteSyncEnd:
    case WSSendAction.FileSyncEnd:
    case WSSendAction.SettingSyncEnd:
      return encodeSyncEnd(o);

    case WSSendAction.NoteSyncNeedPush:
      return new ProtoWriter()
        .string(1, str(o, "path"))
        .string(2, str(o, "pathHash"))
        .string(3, str(o, "serverContent"))
        .string(4, str(o, "baseContent"))
        .string(5, str(o, "serverHash"))
        .finish();

    case WSSendAction.NoteModifyAck:
    case WSSendAction.NoteRenameAck:
    case WSSendAction.NoteDeleteAck:
    case WSSendAction.FileRenameAck:
    case WSSendAction.FileUploadAck:
    case WSSendAction.FileDeleteAck:
    case WSSendAction.SettingModifyAck:
    case WSSendAction.SettingDeleteAck:
    case WSSendAction.FolderModifyAck:
    case WSSendAction.FolderRenameAck:
    case WSSendAction.FolderDeleteAck:
      return encodeAck(o);

    case WSSendAction.FileSyncUpdate:
      return new ProtoWriter()
        .string(1, str(o, "path"))
        .string(2, str(o, "pathHash"))
        .string(3, str(o, "contentHash"))
        .int64(4, num(o, "size"))
        .int64(5, num(o, "ctime"))
        .int64(6, num(o, "mtime"))
        .int64(7, num(o, "lastTime"))
        .finish();

    case WSSendAction.FileSyncRename:
      // 注意：FileSyncRenameMessage 的 lastTime 是 field 7，oldPath=8，oldPathHash=9
      return new ProtoWriter()
        .string(1, str(o, "path"))
        .string(2, str(o, "pathHash"))
        .string(3, str(o, "contentHash"))
        .int64(4, num(o, "ctime"))
        .int64(5, num(o, "mtime"))
        .int64(6, num(o, "size"))
        .int64(7, num(o, "lastTime"))
        .string(8, str(o, "oldPath"))
        .string(9, str(o, "oldPathHash"))
        .finish();

    case WSSendAction.FileUpload:
      return new ProtoWriter()
        .string(1, str(o, "path"))
        .string(2, str(o, "pathHash"))
        .string(3, str(o, "sessionId"))
        .int64(4, num(o, "chunkSize"))
        .finish();

    case WSSendAction.FileSyncChunkDownload:
      return new ProtoWriter()
        .string(1, str(o, "path"))
        .string(2, str(o, "contentHash"))
        .int64(3, num(o, "ctime"))
        .int64(4, num(o, "mtime"))
        .string(5, str(o, "sessionId"))
        .int64(6, num(o, "chunkSize"))
        .int64(7, num(o, "totalChunks"))
        .int64(8, num(o, "size"))
        .finish();

    case WSSendAction.SettingSyncModify:
      return new ProtoWriter()
        .string(1, str(o, "vault"))
        .string(2, str(o, "path"))
        .string(3, str(o, "pathHash"))
        .string(4, str(o, "content"))
        .string(5, str(o, "contentHash"))
        .int64(6, num(o, "ctime"))
        .int64(7, num(o, "mtime"))
        .int64(8, num(o, "lastTime"))
        .finish();

    case WSSendAction.SettingSyncDelete:
    case WSSendAction.FolderSyncModify:
    case WSSendAction.FolderSyncDelete:
      return new ProtoWriter()
        .string(1, str(o, "path"))
        .string(2, str(o, "pathHash"))
        .int64(3, num(o, "ctime"))
        .int64(4, num(o, "mtime"))
        .int64(5, num(o, "lastTime"))
        .finish();

    case WSSendAction.SettingSyncNeedUpload:
      return new ProtoWriter().string(1, str(o, "path")).finish();

    case WSSendAction.SettingSyncClear:
      return new Uint8Array(0);

    case WSSendAction.FolderSyncRename:
      return new ProtoWriter()
        .string(1, str(o, "path"))
        .string(2, str(o, "pathHash"))
        .int64(3, num(o, "ctime"))
        .int64(4, num(o, "mtime"))
        .string(5, str(o, "oldPath"))
        .string(6, str(o, "oldPathHash"))
        .int64(7, num(o, "lastTime"))
        .finish();

    case WSSendAction.FolderSyncEnd:
      return new ProtoWriter()
        .int64(1, num(o, "lastTime"))
        .int64(2, num(o, "needModifyCount"))
        .int64(3, num(o, "needDeleteCount"))
        .finish();

    default:
      // NoteSyncBatchAck / FileSyncBatchAck / SettingSyncBatchAck / FolderSyncBatchAck / ShareSyncRefresh 等降级 JSON 字节（与 Go 原版一致）
      return new TextEncoder().encode(JSON.stringify(data));
  }
}
