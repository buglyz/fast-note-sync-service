import type { Env } from "../types/env";
import { Codes } from "../lib/code";
import { encodeHash32 } from "../lib/hash";
import { getBaseName, getParentDir, trimSlashes, validateSafeRelPath } from "../lib/path";
import { escapeSqlLike } from "../lib/security";
import { formatTimex, nowMilli, nowTimex } from "../lib/time";
import { VaultService } from "./vault-service";
import { SyncLogService } from "./sync-log-service";
import type { ClientMeta, FolderDTO, FolderTreeNode } from "./types";

interface FolderRow {
  id: number;
  uid: number;
  vault_id: number;
  action: string;
  path: string;
  path_hash: string;
  level: number;
  fid: number;
  ctime: number;
  mtime: number;
  updated_timestamp: number;
  created_at: string | null;
  updated_at: string | null;
}

export class FolderService {
  private readonly vaultSvc: VaultService;
  private readonly syncLogSvc: SyncLogService;

  constructor(
    private readonly env: Env,
    private readonly client: ClientMeta = { clientType: "", clientName: "", clientVersion: "" }
  ) {
    this.vaultSvc = new VaultService(env);
    this.syncLogSvc = new SyncLogService(env);
  }

  private toDTO(r: FolderRow): FolderDTO {
    return {
      id: r.id,
      action: r.action,
      path: r.path,
      pathHash: r.path_hash,
      level: r.level,
      fid: r.fid,
      ctime: r.ctime,
      mtime: r.mtime,
      lastTime: r.updated_timestamp,
      updatedAt: formatTimex(r.updated_at),
      createdAt: formatTimex(r.created_at),
    };
  }

  /** 逐层确保文件夹链路存在，并返回最后一层目录 ID（根目录返回 0） */
  async ensurePathFid(uid: number, vaultId: number, dirPath: string): Promise<number> {
    const clean = trimSlashes(dirPath);
    if (!clean) return 0;

    const parts = clean.split("/").filter(Boolean);
    let parentFid = 0;
    let currentPath = "";
    const now = nowTimex();
    const nowMs = nowMilli();

    for (let i = 0; i < parts.length; i++) {
      currentPath = i === 0 ? parts[i] : `${currentPath}/${parts[i]}`;
      const ph = encodeHash32(currentPath);
      const level = i + 1;

      const existing = await this.env.DB.prepare(
        "SELECT id, action FROM folder WHERE uid = ? AND vault_id = ? AND path_hash = ? LIMIT 1"
      )
        .bind(uid, vaultId, ph)
        .first<{ id: number; action: string }>();

      if (existing) {
        if (existing.action === "delete") {
          await this.env.DB.prepare(
            "UPDATE folder SET action = 'create', fid = ?, level = ?, mtime = ?, updated_timestamp = ?, updated_at = ? WHERE id = ?"
          )
            .bind(parentFid, level, nowMs, nowMs, now, existing.id)
            .run();
        }
        parentFid = existing.id;
      } else {
        const res = await this.env.DB.prepare(
          `INSERT INTO folder (uid, vault_id, action, path, path_hash, level, fid, ctime, mtime, updated_timestamp, created_at, updated_at)
           VALUES (?, ?, 'create', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(uid, vaultId, currentPath, ph, level, parentFid, nowMs, nowMs, nowMs, now, now)
          .run();
        parentFid = Number(res.meta?.last_row_id ?? 0);
      }
    }

    return parentFid;
  }

  async get(uid: number, params: { vault: string; path?: string; pathHash?: string }): Promise<FolderDTO> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const ph = params.pathHash || (params.path ? encodeHash32(trimSlashes(params.path)) : "");
    if (!ph) throw Codes.ErrorInvalidParams;

    const row = await this.env.DB.prepare(
      "SELECT * FROM folder WHERE uid = ? AND vault_id = ? AND path_hash = ? AND action != 'delete' LIMIT 1"
    )
      .bind(uid, vaultId, ph)
      .first<FolderRow>();
    if (!row) throw Codes.ErrorFolderNotFound;
    return this.toDTO(row);
  }

  async isDeleted(uid: number, vault: string, pathHash: string): Promise<boolean> {
    const vaultId = await this.vaultSvc.mustGetId(uid, vault);
    const row = await this.env.DB.prepare(
      "SELECT action FROM folder WHERE uid = ? AND vault_id = ? AND path_hash = ? LIMIT 1"
    )
      .bind(uid, vaultId, pathHash)
      .first<{ action: string }>();
    return row?.action === "delete";
  }

  async updateOrCreate(
    uid: number,
    params: { vault: string; path: string; pathHash?: string }
  ): Promise<FolderDTO> {
    const cleanPath = trimSlashes(params.path);
    if (!validateSafeRelPath(cleanPath)) throw Codes.ErrorInvalidPath;
    const vault = await this.vaultSvc.getOrCreate(uid, params.vault);
    const ph = encodeHash32(cleanPath);
    const parentDir = getParentDir(cleanPath);
    const fid = parentDir ? await this.ensurePathFid(uid, vault.id, parentDir) : 0;
    const level = cleanPath.split("/").length;
    const now = nowTimex();
    const nowMs = nowMilli();

    const existing = await this.env.DB.prepare(
      "SELECT * FROM folder WHERE uid = ? AND vault_id = ? AND path_hash = ? LIMIT 1"
    )
      .bind(uid, vault.id, ph)
      .first<FolderRow>();

    if (existing) {
      const action = existing.action === "delete" ? "create" : "modify";
      await this.env.DB.prepare(
        "UPDATE folder SET action = ?, path = ?, fid = ?, level = ?, mtime = ?, updated_timestamp = ?, updated_at = ? WHERE id = ?"
      )
        .bind(action, cleanPath, fid, level, nowMs, nowMs, now, existing.id)
        .run();
      const updated = await this.env.DB.prepare("SELECT * FROM folder WHERE id = ?")
        .bind(existing.id)
        .first<FolderRow>();
      return this.toDTO(updated!);
    }

    const res = await this.env.DB.prepare(
      `INSERT INTO folder (uid, vault_id, action, path, path_hash, level, fid, ctime, mtime, updated_timestamp, created_at, updated_at)
       VALUES (?, ?, 'create', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(uid, vault.id, cleanPath, ph, level, fid, nowMs, nowMs, nowMs, now, now)
      .run();

    await this.syncLogSvc.log({
      uid,
      vaultId: vault.id,
      type: "folder",
      action: "create",
      path: cleanPath,
      pathHash: ph,
      ...this.client,
    });

    const created = await this.env.DB.prepare("SELECT * FROM folder WHERE id = ?")
      .bind(Number(res.meta?.last_row_id ?? 0))
      .first<FolderRow>();
    return this.toDTO(created!);
  }

  async delete(
    uid: number,
    params: { vault: string; path: string; pathHash?: string }
  ): Promise<FolderDTO> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const cleanPath = trimSlashes(params.path);
    const ph = params.pathHash || encodeHash32(cleanPath);
    const now = nowTimex();
    const nowMs = nowMilli();

    const existing = await this.env.DB.prepare(
      "SELECT * FROM folder WHERE uid = ? AND vault_id = ? AND path_hash = ? LIMIT 1"
    )
      .bind(uid, vaultId, ph)
      .first<FolderRow>();

    if (!existing) {
      // 幂等删除
      return {
        id: 0,
        action: "delete",
        path: cleanPath,
        pathHash: ph,
        level: 0,
        fid: 0,
        ctime: 0,
        mtime: nowMs,
        lastTime: nowMs,
        updatedAt: now,
        createdAt: now,
      };
    }

    if (existing.action !== "delete") {
      await this.env.DB.prepare(
        "UPDATE folder SET action = 'delete', mtime = ?, updated_timestamp = ?, updated_at = ? WHERE id = ?"
      )
        .bind(nowMs, nowMs, now, existing.id)
        .run();

      await this.syncLogSvc.log({
        uid,
        vaultId,
        type: "folder",
        action: "soft_delete",
        path: existing.path,
        pathHash: existing.path_hash,
        ...this.client,
      });
    }

    const updated = await this.env.DB.prepare("SELECT * FROM folder WHERE id = ?")
      .bind(existing.id)
      .first<FolderRow>();
    return this.toDTO(updated!);
  }

  async rename(
    uid: number,
    params: { vault: string; path: string; pathHash?: string; oldPath: string; oldPathHash?: string }
  ): Promise<{ oldFolder: FolderDTO | null; newFolder: FolderDTO }> {
    const newPath = trimSlashes(params.path);
    const oldPath = trimSlashes(params.oldPath);
    if (!validateSafeRelPath(newPath) || (oldPath && !validateSafeRelPath(oldPath))) {
      throw Codes.ErrorInvalidPath;
    }

    const vault = await this.vaultSvc.getOrCreate(uid, params.vault);
    const oldPh = oldPath ? encodeHash32(oldPath) : params.oldPathHash || "";
    const existingOld = await this.env.DB.prepare(
      "SELECT * FROM folder WHERE uid = ? AND vault_id = ? AND path_hash = ? AND action != 'delete' LIMIT 1"
    )
      .bind(uid, vault.id, oldPh)
      .first<FolderRow>();

    const newFolder = await this.updateOrCreate(uid, {
      vault: params.vault,
      path: newPath,
      pathHash: encodeHash32(newPath),
    });

    if (!existingOld) {
      return { oldFolder: null, newFolder };
    }

    const now = nowTimex();
    const nowMs = nowMilli();
    await this.env.DB.prepare(
      "UPDATE folder SET action = 'delete', mtime = ?, updated_timestamp = ?, updated_at = ? WHERE id = ?"
    )
      .bind(nowMs, nowMs, now, existingOld.id)
      .run();

    // 转义 LIKE 通配符并严格按 level ASC 顺序迁移子目录，防止误迁含 _/% 的无关目录或重复建行
    const prefix = `${existingOld.path}/`;
    const subFolders = await this.env.DB.prepare(
      "SELECT * FROM folder WHERE uid = ? AND vault_id = ? AND action != 'delete' AND path LIKE ? ESCAPE '\\' ORDER BY level ASC, path ASC"
    )
      .bind(uid, vault.id, `${escapeSqlLike(prefix)}%`)
      .all<FolderRow>();

    const migratedIdByPath = new Map<string, number>([[newPath, newFolder.id]]);
    for (const sf of subFolders.results ?? []) {
      const targetSub = `${newPath}/${sf.path.slice(prefix.length)}`;
      const targetSubPh = encodeHash32(targetSub);
      const subParent = getParentDir(targetSub);
      const subFid =
        migratedIdByPath.get(subParent) ??
        (await this.ensurePathFid(uid, vault.id, subParent));
      await this.env.DB.prepare(
        "UPDATE folder SET path = ?, path_hash = ?, fid = ?, level = ?, updated_timestamp = ?, updated_at = ? WHERE id = ?"
      )
        .bind(targetSub, targetSubPh, subFid, targetSub.split("/").length, nowMs, now, sf.id)
        .run();
      migratedIdByPath.set(targetSub, sf.id);
    }

    const deletedOld = await this.env.DB.prepare("SELECT * FROM folder WHERE id = ?")
      .bind(existingOld.id)
      .first<FolderRow>();

    return { oldFolder: deletedOld ? this.toDTO(deletedOld) : null, newFolder };
  }

  async list(uid: number, params: { vault: string; path?: string; pathHash?: string }): Promise<FolderDTO[]> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    let fid = 0;
    const clean = params.path ? trimSlashes(params.path) : "";
    if (clean || params.pathHash) {
      const ph = params.pathHash || encodeHash32(clean);
      const parent = await this.env.DB.prepare(
        "SELECT id FROM folder WHERE uid = ? AND vault_id = ? AND path_hash = ? AND action != 'delete' LIMIT 1"
      )
        .bind(uid, vaultId, ph)
        .first<{ id: number }>();
      if (!parent) return [];
      fid = parent.id;
    }

    const rows = await this.env.DB.prepare(
      "SELECT * FROM folder WHERE uid = ? AND vault_id = ? AND fid = ? AND action != 'delete' ORDER BY path ASC"
    )
      .bind(uid, vaultId, fid)
      .all<FolderRow>();
    return (rows.results ?? []).map((r) => this.toDTO(r));
  }

  async listByUpdatedTimestamp(uid: number, vault: string, lastTime: number): Promise<FolderDTO[]> {
    const vaultId = await this.vaultSvc.mustGetId(uid, vault);
    const rows = await this.env.DB.prepare(
      "SELECT * FROM folder WHERE uid = ? AND vault_id = ? AND updated_timestamp > ? ORDER BY updated_timestamp DESC"
    )
      .bind(uid, vaultId, lastTime)
      .all<FolderRow>();
    return (rows.results ?? []).map((r) => this.toDTO(r));
  }

  async getTree(
    uid: number,
    vault: string,
    depth = 0
  ): Promise<{ folders: FolderTreeNode[]; rootNoteCount: number; rootFileCount: number }> {
    const vaultId = await this.vaultSvc.mustGetId(uid, vault);

    const [foldersRes, noteCountsRes, fileCountsRes] = await Promise.all([
      this.env.DB.prepare(
        "SELECT * FROM folder WHERE uid = ? AND vault_id = ? AND action != 'delete' ORDER BY level ASC, path ASC"
      )
        .bind(uid, vaultId)
        .all<FolderRow>(),
      this.env.DB.prepare(
        "SELECT fid, COUNT(*) AS cnt FROM note WHERE uid = ? AND vault_id = ? AND action != 'delete' GROUP BY fid"
      )
        .bind(uid, vaultId)
        .all<{ fid: number; cnt: number }>(),
      this.env.DB.prepare(
        "SELECT fid, COUNT(*) AS cnt FROM file WHERE uid = ? AND vault_id = ? AND action != 'delete' GROUP BY fid"
      )
        .bind(uid, vaultId)
        .all<{ fid: number; cnt: number }>(),
    ]);

    const noteCounts = new Map<number, number>();
    for (const r of noteCountsRes.results ?? []) noteCounts.set(r.fid, r.cnt);
    const fileCounts = new Map<number, number>();
    for (const r of fileCountsRes.results ?? []) fileCounts.set(r.fid, r.cnt);

    const nodeMap = new Map<number, FolderTreeNode & { _level: number }>();
    const roots: FolderTreeNode[] = [];

    for (const f of foldersRes.results ?? []) {
      if (depth > 0 && f.level > depth) continue;
      const node: FolderTreeNode & { _level: number } = {
        path: f.path,
        name: getBaseName(f.path),
        noteCount: noteCounts.get(f.id) ?? 0,
        fileCount: fileCounts.get(f.id) ?? 0,
        _level: f.level,
      };
      nodeMap.set(f.id, node);
      if (f.fid === 0 || !nodeMap.has(f.fid)) {
        roots.push(node);
      } else {
        const parent = nodeMap.get(f.fid)!;
        if (!parent.children) parent.children = [];
        parent.children.push(node);
      }
    }

    const stripInternal = (nodes: FolderTreeNode[]): FolderTreeNode[] =>
      nodes.map((n) => ({
        path: n.path,
        name: n.name,
        noteCount: n.noteCount,
        fileCount: n.fileCount,
        ...(n.children?.length ? { children: stripInternal(n.children) } : {}),
      }));

    return {
      folders: stripInternal(roots),
      rootNoteCount: noteCounts.get(0) ?? 0,
      rootFileCount: fileCounts.get(0) ?? 0,
    };
  }
}
