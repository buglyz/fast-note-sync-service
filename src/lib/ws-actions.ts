/**
 * WebSocket Action 常量与二进制分片帧协议工具（100% 兼容原版 action.go & ws_file.go）
 */

export const VAULT_FILE_MSG_TYPE = "00";
export const PROTOBUF_PREFIX = "pb";

export const WSReceiveAction = {
  ClientInfo: "ClientInfo",
  Authorization: "Authorization",

  FolderSync: "FolderSync",
  FolderModify: "FolderModify",
  FolderDelete: "FolderDelete",
  FolderRename: "FolderRename",
  FolderSyncPageAck: "FolderSyncPageAck",

  NoteSync: "NoteSync",
  NoteModify: "NoteModify",
  NoteDelete: "NoteDelete",
  NoteRename: "NoteRename",
  NoteCheck: "NoteCheck",
  NoteRePush: "NoteRePush",
  NoteSyncPageAck: "NoteSyncPageAck",

  FileSync: "FileSync",
  FileUploadCheck: "FileUploadCheck",
  FileDelete: "FileDelete",
  FileRename: "FileRename",
  FileChunkDownload: "FileChunkDownload",
  FileRePush: "FileRePush",
  FileSyncPageAck: "FileSyncPageAck",

  SettingSync: "SettingSync",
  SettingModify: "SettingModify",
  SettingDelete: "SettingDelete",
  SettingCheck: "SettingCheck",
  SettingClear: "SettingClear",
  SettingRePush: "SettingRePush",
  SettingSyncPageAck: "SettingSyncPageAck",
} as const;

export const WSSendAction = {
  Authorization: "Authorization",
  ClientInfo: "ClientInfo",

  FolderSyncModify: "FolderSyncModify",
  FolderSyncDelete: "FolderSyncDelete",
  FolderSyncEnd: "FolderSyncEnd",
  FolderSyncRename: "FolderSyncRename",
  FolderModifyAck: "FolderModifyAck",
  FolderRenameAck: "FolderRenameAck",
  FolderDeleteAck: "FolderDeleteAck",
  FolderSyncBatchAck: "FolderSyncBatchAck",
  FolderSyncPage: "FolderSyncPage",

  NoteSyncModify: "NoteSyncModify",
  NoteSyncDelete: "NoteSyncDelete",
  NoteSyncRename: "NoteSyncRename",
  NoteSyncMtime: "NoteSyncMtime",
  NoteSyncEnd: "NoteSyncEnd",
  NoteSyncNeedPush: "NoteSyncNeedPush",
  NoteModifyAck: "NoteModifyAck",
  NoteRenameAck: "NoteRenameAck",
  NoteDeleteAck: "NoteDeleteAck",
  NoteSyncBatchAck: "NoteSyncBatchAck",
  NoteSyncPage: "NoteSyncPage",

  FileSyncUpdate: "FileSyncUpdate",
  FileSyncDelete: "FileSyncDelete",
  FileSyncRename: "FileSyncRename",
  FileSyncMtime: "FileSyncMtime",
  FileSyncEnd: "FileSyncEnd",
  FileUpload: "FileUpload",
  FileSyncChunkDownload: "FileSyncChunkDownload",
  FileRenameAck: "FileRenameAck",
  FileUploadAck: "FileUploadAck",
  FileDeleteAck: "FileDeleteAck",
  FileSyncBatchAck: "FileSyncBatchAck",
  FileSyncPage: "FileSyncPage",

  SettingSyncModify: "SettingSyncModify",
  SettingSyncDelete: "SettingSyncDelete",
  SettingSyncMtime: "SettingSyncMtime",
  SettingSyncEnd: "SettingSyncEnd",
  SettingSyncNeedUpload: "SettingSyncNeedUpload",
  SettingSyncClear: "SettingSyncClear",
  SettingModifyAck: "SettingModifyAck",
  SettingDeleteAck: "SettingDeleteAck",
  SettingSyncBatchAck: "SettingSyncBatchAck",
  SettingSyncPage: "SettingSyncPage",

  ShareSyncRefresh: "ShareSyncRefresh",
} as const;

const enc = new TextEncoder();
const dec = new TextDecoder();

/** 解包去除了 "00" 前缀的附件二进制分片帧：[36B sessionId][4B uint32 BE chunkIndex][chunkData] */
export function decodeFileChunkPayload(payload: Uint8Array): {
  sessionId: string;
  chunkIndex: number;
  chunkData: Uint8Array;
} | null {
  if (payload.byteLength < 40) return null;
  const sessionId = dec.decode(payload.subarray(0, 36));
  const view = new DataView(payload.buffer, payload.byteOffset + 36, 4);
  const chunkIndex = view.getUint32(0, false);
  const chunkData = payload.subarray(40);
  return { sessionId, chunkIndex, chunkData };
}

/** 封包附件下载二进制帧：["00" 2B][36B sessionId][4B uint32 BE chunkIndex][chunkData] */
export function encodeFileChunkFrame(
  sessionId: string,
  chunkIndex: number,
  chunkData: Uint8Array
): Uint8Array {
  const sidBytes = enc.encode(sessionId);
  const frame = new Uint8Array(2 + 36 + 4 + chunkData.byteLength);
  frame[0] = 0x30; // '0'
  frame[1] = 0x30; // '0'
  frame.set(sidBytes.subarray(0, 36), 2);
  const view = new DataView(frame.buffer, frame.byteOffset + 38, 4);
  view.setUint32(0, chunkIndex >>> 0, false);
  frame.set(chunkData, 42);
  return frame;
}
