import type { AppCode } from "../lib/code";
import type { AppConfig, Env } from "../types/env";
import type { ClientMeta } from "../services/types";

/** 持久化在 Cloudflare WebSocket attachment 上的连接元数据（支持 DO Hibernation 唤醒无损恢复） */
export interface WsConnMeta {
  traceId: string;
  uid: number;
  nickname: string;
  tokenId: number;
  scope: string;
  vaults: string;
  clientName: string;
  clientType: string;
  clientVersion: string;
  clientPlatform: Record<string, boolean>;
  offlineSyncStrategy: string;
  protocol: string;
  protoVersion: number;
  pbEnabled: boolean;
  useProtobuf: boolean;
  lang: string;
  remoteAddr: string;
  userAgent: string;
  startTime: string;
  isAuth: boolean;
  isFirstSync: boolean;
}

export interface WSQueuedMessage {
  action: string;
  data: Record<string, unknown>;
  context: string;
  noteId?: number;
}

export interface UploadChunkSession {
  id: string;
  uid: number;
  vault: string;
  path: string;
  pathHash: string;
  contentHash: string;
  size: number;
  ctime: number;
  mtime: number;
  chunkSize: number;
  totalChunks: number;
  uploadedChunks: Set<number>;
  uploadedBytes: number;
  createdAt: number;
  isCompleted: boolean;
  isFinalizing?: boolean;
  context: string;
  r2TempPrefix: string;
}

export interface SyncBatchEntry {
  items: unknown[];
  delItems: unknown[];
  missingItems: unknown[];
  receivedCount: number;
  totalBatches: number;
  receivedIndexes: Set<number>;
  updatedAt: number;
}

export interface SyncDownloadEntry {
  context: string;
  typeName: "note" | "file" | "setting" | "folder";
  vault: string;
  messageQueue: WSQueuedMessage[];
  pageSize: number;
  sentPage: number;
  ackedPage: number;
  window: number;
  updatedAt: number;
  fillContent?: (noteId: number) => Promise<string>;
  fillContents?: (noteIds: number[]) => Promise<Map<number, string>>;
}

/** 传给各个 WS Handler 的统一连接操作句柄 */
export interface WsClientContext {
  readonly ws: WebSocket;
  readonly env: Env;
  readonly config: AppConfig;
  meta: WsConnMeta;
  saveMeta(): void;
  clientMeta(): ClientMeta;
  toResponse(code: AppCode, action?: string): void;
  broadcastResponse(code: AppCode, excludeSelf: boolean, action: string): void;
  sendBinaryFrame(frame: Uint8Array): void;
  // DiffMergePaths（按连接追踪待三方合并笔记路径）
  markDiffMergePath(path: string): void;
  consumeDiffMergePath(path: string): boolean;
  // 上传会话管理（按用户跨连接共享）
  getUploadSession(uid: number, sessionId: string): UploadChunkSession | undefined;
  getUploadSessionByPathHash(uid: number, pathHash: string): UploadChunkSession | undefined;
  setUploadSession(uid: number, session: UploadChunkSession): void;
  removeUploadSession(uid: number, sessionId: string): void;
  cleanUploadSessionsByPathHash(uid: number, pathHash: string): Promise<void>;
  // 上行分批缓存 & 下行分页缓存
  getBatchCache(): Map<string, SyncBatchEntry>;
  getDownloadCache(): Map<string, SyncDownloadEntry>;
  // 触发内部消息（如权限拒绝时触发 RePush）
  dispatchAction(action: string, payload: Record<string, unknown>): Promise<void>;
}
