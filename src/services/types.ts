import type { AppConfig, Env } from "../types/env";
import type { AppCode } from "../lib/code";

export interface ClientMeta {
  clientType: string;
  clientName: string;
  clientVersion: string;
}

export interface Pager {
  page: number;
  pageSize: number;
  totalRows: number;
}

export interface ListResult<T> {
  list: T[];
  pager: Pager;
}

export type BroadcastFn = (uid: number, code: AppCode, action: string) => Promise<void>;

export interface ServiceContext {
  env: Env;
  config: AppConfig;
  client: ClientMeta;
  broadcast?: BroadcastFn;
  waitUntil?: (promise: Promise<unknown>) => void;
}

export function normalizePager(page?: number, pageSize?: number, maxPageSize = 100): { page: number; pageSize: number; offset: number } {
  const p = page && page > 0 ? Math.floor(page) : 1;
  let ps = pageSize && pageSize > 0 ? Math.floor(pageSize) : 10;
  if (ps > maxPageSize) ps = maxPageSize;
  return { page: p, pageSize: ps, offset: (p - 1) * ps };
}

export interface UserDTO {
  uid: number;
  email: string;
  username: string;
  token: string;
  tokenId: number;
  avatar: string;
  isDeleted: boolean;
  updatedAt: string | null;
  createdAt: string | null;
}

export interface VaultDTO {
  id: number;
  vault: string;
  noteCount: number;
  noteSize: number;
  fileCount: number;
  fileSize: number;
  size: number;
  createdAt: string;
  updatedAt: string;
}

export interface NoteDTO {
  id: number;
  action: string;
  path: string;
  pathHash: string;
  content: string;
  contentHash: string;
  version: number;
  ctime: number;
  mtime: number;
  size: number;
  clientName: string;
  clientType: string;
  clientVersion: string;
  lastTime: number;
  updatedAt: string | null;
  createdAt: string | null;
}

export interface NoteNoContentDTO {
  id: number;
  path: string;
  pathHash: string;
  version: number;
  ctime: number;
  mtime: number;
  size: number;
  clientName: string;
  clientType: string;
  clientVersion: string;
  lastTime: number;
  updatedAt: string | null;
  createdAt: string | null;
}

export interface FolderDTO {
  id: number;
  action: string;
  path: string;
  pathHash: string;
  level: number;
  fid: number;
  ctime: number;
  mtime: number;
  lastTime: number;
  updatedAt: string | null;
  createdAt: string | null;
}

export interface FolderTreeNode {
  path: string;
  name: string;
  noteCount: number;
  fileCount: number;
  children?: FolderTreeNode[];
}

export interface FileDTO {
  id: number;
  action: string;
  path: string;
  pathHash: string;
  contentHash: string;
  savePath: string;
  rename: number;
  size: number;
  ctime: number;
  mtime: number;
  lastTime: number;
  updatedAt: string | null;
  createdAt: string | null;
}

export interface SettingDTO {
  id: number;
  action: string;
  path: string;
  pathHash: string;
  content: string;
  contentHash: string;
  ctime: number;
  mtime: number;
  lastTime: number;
  updatedAt: string | null;
  createdAt: string | null;
}

/** 序列化对外输出的 NoteDTO（移除内部 action 字段以对齐 Go json:"-"） */
export function serializeNoteDTO(n: NoteDTO): Omit<NoteDTO, "action"> {
  const { action: _action, ...rest } = n;
  return rest;
}

export function serializeFileDTO(f: FileDTO): Omit<FileDTO, "action" | "savePath"> {
  const { action: _a, savePath: _s, ...rest } = f;
  return rest;
}

export function serializeFolderDTO(f: FolderDTO): Omit<FolderDTO, "id" | "action" | "level" | "fid"> {
  const { id: _id, action: _a, level: _l, fid: _f, ...rest } = f;
  return rest;
}

export function serializeSettingDTO(s: SettingDTO): Omit<SettingDTO, "action"> {
  const { action: _a, ...rest } = s;
  return rest;
}
