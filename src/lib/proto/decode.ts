import { ProtoReader } from "./wire";
import { WSReceiveAction } from "../ws-actions";

function readDelItem(data: Uint8Array): { path: string; pathHash: string } {
  const r = new ProtoReader(data);
  let path = "";
  let pathHash = "";
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1) path = r.readString();
    else if (fieldNumber === 2) pathHash = r.readString();
    else r.skip(wireType);
  }
  return { path, pathHash };
}

function readNoteSyncCheck(data: Uint8Array) {
  const r = new ProtoReader(data);
  const out = { path: "", pathHash: "", contentHash: "", mtime: 0, ctime: 0 };
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1) out.path = r.readString();
    else if (fieldNumber === 2) out.pathHash = r.readString();
    else if (fieldNumber === 3) out.contentHash = r.readString();
    else if (fieldNumber === 4) out.mtime = r.readInt64();
    else if (fieldNumber === 5) out.ctime = r.readInt64();
    else r.skip(wireType);
  }
  return out;
}

function readFileSyncCheck(data: Uint8Array) {
  const r = new ProtoReader(data);
  const out = { path: "", pathHash: "", contentHash: "", size: 0, mtime: 0, ctime: 0 };
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1) out.path = r.readString();
    else if (fieldNumber === 2) out.pathHash = r.readString();
    else if (fieldNumber === 3) out.contentHash = r.readString();
    else if (fieldNumber === 4) out.size = r.readInt64();
    else if (fieldNumber === 5) out.mtime = r.readInt64();
    else if (fieldNumber === 6) out.ctime = r.readInt64();
    else r.skip(wireType);
  }
  return out;
}

function readFolderSyncCheck(data: Uint8Array) {
  const r = new ProtoReader(data);
  const out = { path: "", pathHash: "", mtime: 0 };
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1) out.path = r.readString();
    else if (fieldNumber === 2) out.pathHash = r.readString();
    else if (fieldNumber === 3) out.mtime = r.readInt64();
    else r.skip(wireType);
  }
  return out;
}

function readPageAck(data: Uint8Array) {
  const r = new ProtoReader(data);
  const out = { context: "", vault: "", pageIndex: 0 };
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1) out.context = r.readString();
    else if (fieldNumber === 2) out.vault = r.readString();
    else if (fieldNumber === 3) out.pageIndex = r.readInt32();
    else r.skip(wireType);
  }
  return out;
}

function readDeleteReq(data: Uint8Array) {
  const r = new ProtoReader(data);
  const out = { vault: "", path: "", pathHash: "", context: "" };
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1) out.vault = r.readString();
    else if (fieldNumber === 2) out.path = r.readString();
    else if (fieldNumber === 3) out.pathHash = r.readString();
    else if (fieldNumber === 4) out.context = r.readString();
    else r.skip(wireType);
  }
  return out;
}

function readRenameReq(data: Uint8Array) {
  const r = new ProtoReader(data);
  const out = { vault: "", path: "", pathHash: "", oldPath: "", oldPathHash: "", context: "" };
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1) out.vault = r.readString();
    else if (fieldNumber === 2) out.path = r.readString();
    else if (fieldNumber === 3) out.pathHash = r.readString();
    else if (fieldNumber === 4) out.oldPath = r.readString();
    else if (fieldNumber === 5) out.oldPathHash = r.readString();
    else if (fieldNumber === 6) out.context = r.readString();
    else r.skip(wireType);
  }
  return out;
}

/** 解码客户端上行 Protobuf Action 载荷为标准 DTO 对象（100% 对齐 DeReceiveProtobufToDTO） */
export function decodeActionPayload(action: string, data: Uint8Array): Record<string, unknown> | null {
  const r = new ProtoReader(data);

  switch (action) {
    case WSReceiveAction.ClientInfo: {
      const out = {
        name: "",
        version: "",
        type: "",
        isDesktop: false,
        isMobile: false,
        isPhone: false,
        isTablet: false,
        isMacOS: false,
        isWin: false,
        isLinux: false,
        offlineSyncStrategy: "",
        protobuf: false,
      };
      while (r.hasMore()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1) out.name = r.readString();
        else if (fieldNumber === 2) out.version = r.readString();
        else if (fieldNumber === 3) out.type = r.readString();
        else if (fieldNumber === 4) out.isDesktop = r.readBool();
        else if (fieldNumber === 5) out.isMobile = r.readBool();
        else if (fieldNumber === 6) out.isPhone = r.readBool();
        else if (fieldNumber === 7) out.isTablet = r.readBool();
        else if (fieldNumber === 8) out.isMacOS = r.readBool();
        else if (fieldNumber === 9) out.isWin = r.readBool();
        else if (fieldNumber === 10) out.isLinux = r.readBool();
        else if (fieldNumber === 11) out.offlineSyncStrategy = r.readString();
        else if (fieldNumber === 12) out.protobuf = r.readBool();
        else r.skip(wireType);
      }
      return out;
    }

    case WSReceiveAction.NoteSync: {
      const out = {
        context: "",
        vault: "",
        lastTime: 0,
        notes: [] as ReturnType<typeof readNoteSyncCheck>[],
        delNotes: [] as { path: string; pathHash: string }[],
        missingNotes: [] as { path: string; pathHash: string }[],
        batchIndex: 0,
        totalBatches: 0,
      };
      while (r.hasMore()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1) out.context = r.readString();
        else if (fieldNumber === 2) out.vault = r.readString();
        else if (fieldNumber === 3) out.lastTime = r.readInt64();
        else if (fieldNumber === 4) out.notes.push(readNoteSyncCheck(r.readBytes()));
        else if (fieldNumber === 5) out.delNotes.push(readDelItem(r.readBytes()));
        else if (fieldNumber === 6) out.missingNotes.push(readDelItem(r.readBytes()));
        else if (fieldNumber === 7) out.batchIndex = r.readInt32();
        else if (fieldNumber === 8) out.totalBatches = r.readInt32();
        else r.skip(wireType);
      }
      return out;
    }

    case WSReceiveAction.NoteModify: {
      const out = {
        vault: "",
        path: "",
        pathHash: "",
        baseHash: "",
        baseHashMissing: false,
        content: "",
        contentHash: "",
        ctime: 0,
        mtime: 0,
        createOnly: false,
        context: "",
        isConflictResolved: false,
      };
      while (r.hasMore()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1) out.vault = r.readString();
        else if (fieldNumber === 2) out.path = r.readString();
        else if (fieldNumber === 3) out.pathHash = r.readString();
        else if (fieldNumber === 4) out.baseHash = r.readString();
        else if (fieldNumber === 5) out.baseHashMissing = r.readBool();
        else if (fieldNumber === 6) out.content = r.readString();
        else if (fieldNumber === 7) out.contentHash = r.readString();
        else if (fieldNumber === 8) out.ctime = r.readInt64();
        else if (fieldNumber === 9) out.mtime = r.readInt64();
        else if (fieldNumber === 10) out.createOnly = r.readBool();
        else if (fieldNumber === 11) out.context = r.readString();
        else if (fieldNumber === 12) out.isConflictResolved = r.readBool();
        else r.skip(wireType);
      }
      return out;
    }

    case WSReceiveAction.NoteCheck:
    case WSReceiveAction.SettingCheck: {
      const out = { vault: "", path: "", pathHash: "", contentHash: "", ctime: 0, mtime: 0 };
      while (r.hasMore()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1) out.vault = r.readString();
        else if (fieldNumber === 2) out.path = r.readString();
        else if (fieldNumber === 3) out.pathHash = r.readString();
        else if (fieldNumber === 4) out.contentHash = r.readString();
        else if (fieldNumber === 5) out.ctime = r.readInt64();
        else if (fieldNumber === 6) out.mtime = r.readInt64();
        else r.skip(wireType);
      }
      return out;
    }

    case WSReceiveAction.NoteDelete:
    case WSReceiveAction.FileDelete:
    case WSReceiveAction.SettingDelete:
    case WSReceiveAction.FolderModify:
    case WSReceiveAction.FolderDelete:
      return readDeleteReq(data);

    case WSReceiveAction.NoteRename:
    case WSReceiveAction.FileRename:
    case WSReceiveAction.FolderRename:
      return readRenameReq(data);

    case WSReceiveAction.NoteRePush: {
      const out = { vault: "", path: "", pathHash: "", isRecycle: false };
      while (r.hasMore()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1) out.vault = r.readString();
        else if (fieldNumber === 2) out.path = r.readString();
        else if (fieldNumber === 3) out.pathHash = r.readString();
        else if (fieldNumber === 4) out.isRecycle = r.readBool();
        else r.skip(wireType);
      }
      return out;
    }

    case WSReceiveAction.FileSync: {
      const out = {
        context: "",
        vault: "",
        lastTime: 0,
        files: [] as ReturnType<typeof readFileSyncCheck>[],
        delFiles: [] as { path: string; pathHash: string }[],
        missingFiles: [] as { path: string; pathHash: string }[],
        batchIndex: 0,
        totalBatches: 0,
      };
      while (r.hasMore()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1) out.context = r.readString();
        else if (fieldNumber === 2) out.vault = r.readString();
        else if (fieldNumber === 3) out.lastTime = r.readInt64();
        else if (fieldNumber === 4) out.files.push(readFileSyncCheck(r.readBytes()));
        else if (fieldNumber === 5) out.delFiles.push(readDelItem(r.readBytes()));
        else if (fieldNumber === 6) out.missingFiles.push(readDelItem(r.readBytes()));
        else if (fieldNumber === 7) out.batchIndex = r.readInt32();
        else if (fieldNumber === 8) out.totalBatches = r.readInt32();
        else r.skip(wireType);
      }
      return out;
    }

    case WSReceiveAction.FileUploadCheck: {
      const out = { vault: "", path: "", pathHash: "", contentHash: "", size: 0, ctime: 0, mtime: 0, context: "" };
      while (r.hasMore()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1) out.vault = r.readString();
        else if (fieldNumber === 2) out.path = r.readString();
        else if (fieldNumber === 3) out.pathHash = r.readString();
        else if (fieldNumber === 4) out.contentHash = r.readString();
        else if (fieldNumber === 5) out.size = r.readInt64();
        else if (fieldNumber === 6) out.ctime = r.readInt64();
        else if (fieldNumber === 7) out.mtime = r.readInt64();
        else if (fieldNumber === 8) out.context = r.readString();
        else r.skip(wireType);
      }
      return out;
    }

    case WSReceiveAction.FileChunkDownload: {
      const out = { vault: "", path: "", pathHash: "", sessionId: "", chunkIndex: 0, context: "" };
      while (r.hasMore()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1) out.vault = r.readString();
        else if (fieldNumber === 2) out.path = r.readString();
        else if (fieldNumber === 3) out.pathHash = r.readString();
        else if (fieldNumber === 4) out.sessionId = r.readString();
        else if (fieldNumber === 5) out.chunkIndex = r.readInt64();
        else if (fieldNumber === 6) out.context = r.readString();
        else r.skip(wireType);
      }
      return out;
    }

    case WSReceiveAction.FileRePush: {
      const out = { vault: "", path: "", pathHash: "", isRecycle: false, context: "" };
      while (r.hasMore()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1) out.vault = r.readString();
        else if (fieldNumber === 2) out.path = r.readString();
        else if (fieldNumber === 3) out.pathHash = r.readString();
        else if (fieldNumber === 4) out.isRecycle = r.readBool();
        else if (fieldNumber === 5) out.context = r.readString();
        else r.skip(wireType);
      }
      return out;
    }

    case WSReceiveAction.SettingSync: {
      const out = {
        context: "",
        vault: "",
        lastTime: 0,
        settings: [] as ReturnType<typeof readNoteSyncCheck>[],
        delSettings: [] as { path: string; pathHash: string }[],
        missingSettings: [] as { path: string; pathHash: string }[],
        batchIndex: 0,
        totalBatches: 0,
      };
      while (r.hasMore()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1) out.context = r.readString();
        else if (fieldNumber === 2) out.vault = r.readString();
        else if (fieldNumber === 3) out.lastTime = r.readInt64();
        else if (fieldNumber === 4) out.settings.push(readNoteSyncCheck(r.readBytes()));
        else if (fieldNumber === 5) out.delSettings.push(readDelItem(r.readBytes()));
        else if (fieldNumber === 6) out.missingSettings.push(readDelItem(r.readBytes()));
        else if (fieldNumber === 7) out.batchIndex = r.readInt32();
        else if (fieldNumber === 8) out.totalBatches = r.readInt32();
        else r.skip(wireType);
      }
      return out;
    }

    case WSReceiveAction.SettingModify: {
      const out = { vault: "", path: "", pathHash: "", content: "", contentHash: "", ctime: 0, mtime: 0, context: "" };
      while (r.hasMore()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1) out.vault = r.readString();
        else if (fieldNumber === 2) out.path = r.readString();
        else if (fieldNumber === 3) out.pathHash = r.readString();
        else if (fieldNumber === 4) out.content = r.readString();
        else if (fieldNumber === 5) out.contentHash = r.readString();
        else if (fieldNumber === 6) out.ctime = r.readInt64();
        else if (fieldNumber === 7) out.mtime = r.readInt64();
        else if (fieldNumber === 8) out.context = r.readString();
        else r.skip(wireType);
      }
      return out;
    }

    case WSReceiveAction.SettingRePush: {
      const out = { vault: "", path: "", pathHash: "" };
      while (r.hasMore()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1) out.vault = r.readString();
        else if (fieldNumber === 2) out.path = r.readString();
        else if (fieldNumber === 3) out.pathHash = r.readString();
        else r.skip(wireType);
      }
      return out;
    }

    case WSReceiveAction.SettingClear: {
      const out = { vault: "" };
      while (r.hasMore()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1) out.vault = r.readString();
        else r.skip(wireType);
      }
      return out;
    }

    case WSReceiveAction.FolderSync: {
      const out = {
        context: "",
        vault: "",
        lastTime: 0,
        folders: [] as ReturnType<typeof readFolderSyncCheck>[],
        delFolders: [] as { path: string; pathHash: string }[],
        missingFolders: [] as { path: string; pathHash: string }[],
        batchIndex: 0,
        totalBatches: 0,
      };
      while (r.hasMore()) {
        const { fieldNumber, wireType } = r.readTag();
        if (fieldNumber === 1) out.context = r.readString();
        else if (fieldNumber === 2) out.vault = r.readString();
        else if (fieldNumber === 3) out.lastTime = r.readInt64();
        else if (fieldNumber === 4) out.folders.push(readFolderSyncCheck(r.readBytes()));
        else if (fieldNumber === 5) out.delFolders.push(readDelItem(r.readBytes()));
        else if (fieldNumber === 6) out.missingFolders.push(readDelItem(r.readBytes()));
        else if (fieldNumber === 7) out.batchIndex = r.readInt32();
        else if (fieldNumber === 8) out.totalBatches = r.readInt32();
        else r.skip(wireType);
      }
      return out;
    }

    case WSReceiveAction.NoteSyncPageAck:
    case WSReceiveAction.FileSyncPageAck:
    case WSReceiveAction.SettingSyncPageAck:
    case WSReceiveAction.FolderSyncPageAck:
      return readPageAck(data);

    default:
      return null;
  }
}
