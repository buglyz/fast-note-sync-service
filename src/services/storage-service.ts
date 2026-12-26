import type { AppConfig, Env } from "../types/env";
import { Codes } from "../lib/code";
import { validateRemoteStorage } from "../lib/cloud-storage";
import { formatTimex, nowTimex } from "../lib/time";

export interface StorageRow {
  id: number;
  uid: number;
  type: string;
  endpoint: string;
  region: string;
  account_id: string;
  bucket_name: string;
  access_key_id: string;
  access_key_secret: string;
  custom_path: string;
  access_url_prefix: string;
  user: string;
  password: string;
  is_enabled: number;
  is_deleted: number;
  created_at: string | null;
  updated_at: string | null;
}

export interface StorageDTO {
  id: number;
  type: string;
  endpoint: string;
  region: string;
  accountId: string;
  bucketName: string;
  accessKeyId: string;
  accessKeySecret: string;
  customPath: string;
  accessUrlPrefix: string;
  user: string;
  password: string;
  isEnabled: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

export class StorageService {
  constructor(
    private readonly env: Env,
    private readonly config: AppConfig
  ) {}

  private toDTO(r: StorageRow): StorageDTO {
    return {
      id: r.id,
      type: r.type,
      endpoint: r.endpoint,
      region: r.region,
      accountId: r.account_id,
      bucketName: r.bucket_name,
      accessKeyId: r.access_key_id,
      accessKeySecret: r.access_key_secret,
      customPath: r.custom_path,
      accessUrlPrefix: r.access_url_prefix,
      user: r.user,
      password: r.password,
      isEnabled: r.is_enabled === 1,
      createdAt: formatTimex(r.created_at),
      updatedAt: formatTimex(r.updated_at),
    };
  }

  getEnabledTypes(): string[] {
    const out: string[] = [];
    if (this.config.storage.localFsEnabled) out.push("localfs");
    if (this.config.storage.aliyunOssEnabled) out.push("oss");
    if (this.config.storage.awsS3Enabled) out.push("s3");
    if (this.config.storage.cloudflareR2Enabled) out.push("r2");
    if (this.config.storage.minioEnabled) out.push("minio");
    if (this.config.storage.webdavEnabled) out.push("webdav");
    return out;
  }

  async list(uid: number): Promise<StorageDTO[]> {
    const rows = await this.env.DB.prepare(
      "SELECT * FROM storage WHERE uid = ? AND is_deleted = 0 ORDER BY id DESC"
    )
      .bind(uid)
      .all<StorageRow>();
    return (rows.results ?? []).map((r) => this.toDTO(r));
  }

  async getById(uid: number, id: number): Promise<StorageRow | null> {
    return this.env.DB.prepare(
      "SELECT * FROM storage WHERE id = ? AND uid = ? AND is_deleted = 0"
    )
      .bind(id, uid)
      .first<StorageRow>();
  }

  async createOrUpdate(
    uid: number,
    params: {
      id?: number;
      type: string;
      endpoint?: string;
      region?: string;
      accountId?: string;
      bucketName?: string;
      accessKeyId?: string;
      accessKeySecret?: string;
      customPath?: string;
      accessUrlPrefix?: string;
      user?: string;
      password?: string;
      isEnabled?: number | boolean;
    }
  ): Promise<StorageDTO> {
    const t = params.type.toLowerCase();
    if (t === "localfs" || t === "local-fs") {
      throw Codes.ErrorUserLocalFSDisabled;
    }

    const enabled = params.isEnabled === true || params.isEnabled === 1 ? 1 : 0;
    const now = nowTimex();

    if (params.id && params.id > 0) {
      const existing = await this.getById(uid, params.id);
      if (!existing) throw Codes.ErrorStorageNotFound;

      await this.env.DB.prepare(
        `UPDATE storage
         SET type = ?, endpoint = ?, region = ?, account_id = ?, bucket_name = ?, access_key_id = ?, access_key_secret = ?,
             custom_path = ?, access_url_prefix = ?, user = ?, password = ?, is_enabled = ?, updated_at = ?
         WHERE id = ? AND uid = ?`
      )
        .bind(
          params.type,
          params.endpoint ?? "",
          params.region ?? "",
          params.accountId ?? "",
          params.bucketName ?? "",
          params.accessKeyId ?? "",
          params.accessKeySecret ?? "",
          params.customPath ?? "",
          params.accessUrlPrefix ?? "",
          params.user ?? "",
          params.password ?? "",
          enabled,
          now,
          params.id,
          uid
        )
        .run();

      const updated = (await this.getById(uid, params.id))!;
      return this.toDTO(updated);
    }

    const res = await this.env.DB.prepare(
      `INSERT INTO storage
        (uid, type, endpoint, region, account_id, bucket_name, access_key_id, access_key_secret,
         custom_path, access_url_prefix, user, password, is_enabled, is_deleted, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
    )
      .bind(
        uid,
        params.type,
        params.endpoint ?? "",
        params.region ?? "",
        params.accountId ?? "",
        params.bucketName ?? "",
        params.accessKeyId ?? "",
        params.accessKeySecret ?? "",
        params.customPath ?? "",
        params.accessUrlPrefix ?? "",
        params.user ?? "",
        params.password ?? "",
        enabled,
        now,
        now
      )
      .run();

    const created = (await this.getById(uid, Number(res.meta?.last_row_id ?? 0)))!;
    return this.toDTO(created);
  }

  async delete(uid: number, id: number): Promise<void> {
    const existing = await this.getById(uid, id);
    if (!existing) throw Codes.ErrorStorageNotFound;
    const now = nowTimex();
    await this.env.DB.prepare(
      "UPDATE storage SET is_deleted = 1, deleted_at = ?, updated_at = ? WHERE id = ? AND uid = ?"
    )
      .bind(now, now, id, uid)
      .run();
  }

  async validate(params: {
    type: string;
    endpoint?: string;
    region?: string;
    accountId?: string;
    bucketName?: string;
    accessKeyId?: string;
    accessKeySecret?: string;
    customPath?: string;
    user?: string;
    password?: string;
  }): Promise<void> {
    try {
      await validateRemoteStorage({
        type: params.type,
        endpoint: params.endpoint ?? "",
        region: params.region ?? "",
        accountId: params.accountId ?? "",
        bucketName: params.bucketName ?? "",
        accessKeyId: params.accessKeyId ?? "",
        accessKeySecret: params.accessKeySecret ?? "",
        customPath: params.customPath ?? "",
        user: params.user ?? "",
        password: params.password ?? "",
      });
    } catch (e) {
      throw Codes.ErrorStorageValidateFailed.withDetails(
        e instanceof Error ? e.message : String(e)
      );
    }
  }
}
