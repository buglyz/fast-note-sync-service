import type { AppConfig, Env } from "../types/env";
import { Codes } from "../lib/code";
import { checkPasswordHash, generatePasswordHash } from "../lib/password";
import { formatTimex, nowTimex } from "../lib/time";
import { kickUserViaDO } from "../ws/sync-hub-do";
import { TokenService } from "./token-service";
import { normalizePager, type ListResult, type UserDTO } from "./types";

interface UserRow {
  uid: number;
  email: string;
  username: string;
  password: string;
  salt: string;
  token: string;
  avatar: string;
  is_deleted: number;
  updated_at: string | null;
  created_at: string | null;
  deleted_at: string | null;
}

const USERNAME_RE = /^[A-Za-z0-9_]{3,15}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_PASSWORD_LENGTH = 128;

function isValidEmail(email: string): boolean {
  return email.length > 0 && email.length <= 254 && EMAIL_RE.test(email);
}

function isValidPassword(password: string): boolean {
  return password.length >= 6 && password.length <= MAX_PASSWORD_LENGTH;
}

export class UserService {
  private readonly tokenSvc: TokenService;

  constructor(
    private readonly env: Env,
    private readonly config: AppConfig
  ) {
    this.tokenSvc = new TokenService(env, config);
  }

  private toDTO(row: UserRow, token = "", tokenId = 0): UserDTO {
    return {
      uid: row.uid,
      email: row.email,
      username: row.username,
      token,
      tokenId,
      avatar: row.avatar,
      isDeleted: row.is_deleted === 1,
      updatedAt: formatTimex(row.updated_at),
      createdAt: formatTimex(row.created_at),
    };
  }

  isRegisterEnabled(): boolean {
    return this.config.user.passwordLoginIsEnable && this.config.user.registerIsEnable;
  }

  async register(
    params: { email: string; username: string; password: string; confirmPassword: string },
    reqMeta: { clientType: string; ip: string; userAgent: string }
  ): Promise<UserDTO> {
    if (!this.config.user.passwordLoginIsEnable) {
      throw Codes.ErrorUserPasswordLoginIsDisable;
    }
    if (!this.config.user.registerIsEnable) {
      throw Codes.ErrorUserRegisterIsDisable;
    }
    if (!USERNAME_RE.test(params.username)) {
      throw Codes.ErrorUserUsernameNotValid;
    }
    const emailLower = params.email.trim().toLowerCase();
    if (!isValidEmail(emailLower)) {
      throw Codes.ErrorInvalidParams.withDetails("Invalid email address");
    }
    if (!params.password || !isValidPassword(params.password)) {
      throw Codes.ErrorPasswordNotValid;
    }
    if (params.password !== params.confirmPassword) {
      throw Codes.ErrorUserPasswordNotMatch;
    }

    const byEmail = await this.env.DB.prepare(
      "SELECT uid FROM user WHERE LOWER(email) = ? AND is_deleted = 0"
    )
      .bind(emailLower)
      .first<{ uid: number }>();
    if (byEmail) throw Codes.ErrorUserEmailAlreadyExists;

    const byName = await this.env.DB.prepare(
      "SELECT uid FROM user WHERE username = ? AND is_deleted = 0"
    )
      .bind(params.username)
      .first<{ uid: number }>();
    if (byName) throw Codes.ErrorUserAlreadyExists;

    const passwordHash = await generatePasswordHash(params.password);
    const now = nowTimex();
    let res: D1Result;
    try {
      res = await this.env.DB.prepare(
        `INSERT INTO user (email, username, password, salt, token, avatar, is_deleted, created_at, updated_at)
         VALUES (?, ?, ?, '', '', '', 0, ?, ?)`
      )
        .bind(emailLower, params.username, passwordHash, now, now)
        .run();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE/i.test(msg)) {
        throw /email/i.test(msg) ? Codes.ErrorUserEmailAlreadyExists : Codes.ErrorUserAlreadyExists;
      }
      throw err;
    }

    const uid = Number(res.meta?.last_row_id ?? 0);
    const { token, tokenId } = await this.tokenSvc.issueLoginToken({
      uid,
      nickname: params.username,
      clientType: reqMeta.clientType || "webgui",
      ip: reqMeta.ip,
      userAgent: reqMeta.userAgent,
    });

    const row = await this.env.DB.prepare("SELECT * FROM user WHERE uid = ?")
      .bind(uid)
      .first<UserRow>();
    return this.toDTO(row!, token, tokenId);
  }

  async login(
    params: { credentials: string; password: string; tokenId?: number },
    reqMeta: { clientType: string; ip: string; userAgent: string }
  ): Promise<UserDTO> {
    if (!this.config.user.passwordLoginIsEnable) {
      throw Codes.ErrorUserPasswordLoginIsDisable;
    }
    const cred = params.credentials.trim();
    const row = await this.env.DB.prepare(
      "SELECT * FROM user WHERE (LOWER(email) = LOWER(?) OR username = ?) AND is_deleted = 0 LIMIT 1"
    )
      .bind(cred, cred)
      .first<UserRow>();

    if (!row) throw Codes.ErrorUserNotFound;

    const ok = await checkPasswordHash(row.password, params.password);
    if (!ok) throw Codes.ErrorUserLoginPasswordFailed;

    const { token, tokenId } = await this.tokenSvc.issueLoginToken({
      uid: row.uid,
      nickname: row.username,
      clientType: reqMeta.clientType || "webgui",
      ip: reqMeta.ip,
      userAgent: reqMeta.userAgent,
      rotateTokenId: params.tokenId,
    });

    return this.toDTO(row, token, tokenId);
  }

  async getInfo(uid: number): Promise<UserDTO | null> {
    const row = await this.env.DB.prepare(
      "SELECT * FROM user WHERE uid = ? AND is_deleted = 0"
    )
      .bind(uid)
      .first<UserRow>();
    if (!row) return null;
    return this.toDTO(row);
  }

  async changePassword(
    uid: number,
    params: { oldPassword: string; password: string; confirmPassword: string }
  ): Promise<void> {
    if (!this.config.user.passwordLoginIsEnable) {
      throw Codes.ErrorUserPasswordLoginIsDisable;
    }
    if (params.password !== params.confirmPassword) {
      throw Codes.ErrorUserPasswordNotMatch;
    }
    if (!params.password || !isValidPassword(params.password)) {
      throw Codes.ErrorPasswordNotValid;
    }
    const row = await this.env.DB.prepare(
      "SELECT * FROM user WHERE uid = ? AND is_deleted = 0"
    )
      .bind(uid)
      .first<UserRow>();
    if (!row) throw Codes.ErrorUserNotFound;

    const ok = await checkPasswordHash(row.password, params.oldPassword);
    if (!ok) throw Codes.ErrorUserOldPasswordFailed;

    const newHash = await generatePasswordHash(params.password);
    await this.env.DB.prepare("UPDATE user SET password = ?, updated_at = ? WHERE uid = ?")
      .bind(newHash, nowTimex(), uid)
      .run();
    // 修改密码后吊销所有既有令牌并断开在线 WS 会话
    await this.tokenSvc.revokeAllByUser(uid);
    await kickUserViaDO(this.env, uid);
  }

  async listAllUsers(): Promise<UserDTO[]> {
    const rows = await this.env.DB.prepare("SELECT * FROM user ORDER BY uid ASC").all<UserRow>();
    return (rows.results ?? []).map((r) => this.toDTO(r));
  }

  async listUsers(page?: number, pageSize?: number): Promise<ListResult<UserDTO>> {
    const pager = normalizePager(page, pageSize, this.config.app.maxPageSize);
    const [cnt, rows] = await Promise.all([
      this.env.DB.prepare("SELECT COUNT(*) AS cnt FROM user").first<{ cnt: number }>(),
      this.env.DB.prepare("SELECT * FROM user ORDER BY uid ASC LIMIT ? OFFSET ?")
        .bind(pager.pageSize, pager.offset)
        .all<UserRow>(),
    ]);
    return {
      list: (rows.results ?? []).map((r) => this.toDTO(r)),
      pager: {
        page: pager.page,
        pageSize: pager.pageSize,
        totalRows: cnt?.cnt ?? 0,
      },
    };
  }

  async adminCreateUser(params: {
    email: string;
    username: string;
    password: string;
  }): Promise<UserDTO> {
    if (!USERNAME_RE.test(params.username)) {
      throw Codes.ErrorUserUsernameNotValid;
    }
    const emailLower = params.email.trim().toLowerCase();
    if (!isValidEmail(emailLower)) {
      throw Codes.ErrorInvalidParams.withDetails("Invalid email address");
    }
    if (!params.password || !isValidPassword(params.password)) {
      throw Codes.ErrorPasswordNotValid;
    }
    const dupEmail = await this.env.DB.prepare(
      "SELECT uid FROM user WHERE LOWER(email) = ? AND is_deleted = 0"
    )
      .bind(emailLower)
      .first<{ uid: number }>();
    if (dupEmail) throw Codes.ErrorUserEmailAlreadyExists;

    const dupName = await this.env.DB.prepare(
      "SELECT uid FROM user WHERE username = ? AND is_deleted = 0"
    )
      .bind(params.username)
      .first<{ uid: number }>();
    if (dupName) throw Codes.ErrorUserAlreadyExists;

    const hash = await generatePasswordHash(params.password);
    const now = nowTimex();
    let res: D1Result;
    try {
      res = await this.env.DB.prepare(
        `INSERT INTO user (email, username, password, salt, token, avatar, is_deleted, created_at, updated_at)
         VALUES (?, ?, ?, '', '', '', 0, ?, ?)`
      )
        .bind(emailLower, params.username, hash, now, now)
        .run();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE/i.test(msg)) {
        throw /email/i.test(msg) ? Codes.ErrorUserEmailAlreadyExists : Codes.ErrorUserAlreadyExists;
      }
      throw err;
    }
    const uid = Number(res.meta?.last_row_id ?? 0);
    const row = await this.env.DB.prepare("SELECT * FROM user WHERE uid = ?")
      .bind(uid)
      .first<UserRow>();
    return this.toDTO(row!);
  }

  async adminUpdateUser(params: {
    uid: number;
    email: string;
    username: string;
    password?: string;
    isDeleted?: boolean;
  }): Promise<UserDTO> {
    const row = await this.env.DB.prepare("SELECT * FROM user WHERE uid = ?")
      .bind(params.uid)
      .first<UserRow>();
    if (!row) throw Codes.ErrorUserNotFound;

    const effectiveAdminUid = this.config.user.adminUid > 0 ? this.config.user.adminUid : 1;
    if (params.isDeleted && params.uid === effectiveAdminUid) {
      throw Codes.ErrorUserAdminBlock;
    }

    const emailLower = params.email.trim().toLowerCase();
    if (!isValidEmail(emailLower)) {
      throw Codes.ErrorInvalidParams.withDetails("Invalid email address");
    }
    let pwd = row.password;
    const passwordChanged = Boolean(params.password && params.password.trim() !== "");
    if (passwordChanged) {
      if (!isValidPassword(params.password!)) {
        throw Codes.ErrorPasswordNotValid;
      }
      pwd = await generatePasswordHash(params.password!);
    }
    const isDel = params.isDeleted ? 1 : 0;
    const now = nowTimex();
    const deletedAt = isDel === 1 ? now : null;

    await this.env.DB.prepare(
      "UPDATE user SET email = ?, username = ?, password = ?, is_deleted = ?, deleted_at = ?, updated_at = ? WHERE uid = ?"
    )
      .bind(emailLower, params.username, pwd, isDel, deletedAt, now, params.uid)
      .run();

    // 管理员禁用/删除用户或重置密码时立即吊销全部令牌并踢线
    if (isDel === 1 || passwordChanged) {
      await this.tokenSvc.revokeAllByUser(params.uid);
      await kickUserViaDO(this.env, params.uid);
    }

    const updated = await this.env.DB.prepare("SELECT * FROM user WHERE uid = ?")
      .bind(params.uid)
      .first<UserRow>();
    return this.toDTO(updated!);
  }
}
