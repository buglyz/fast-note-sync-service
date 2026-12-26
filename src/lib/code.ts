import { EN_MESSAGES, ZH_CN_MESSAGES } from "./code-messages";

export interface ResPayload {
  code: number;
  status: boolean;
  message?: string;
  data?: unknown;
  details?: string;
  vault?: string;
  context?: string;
  path?: string;
  pageIndex?: number;
}

/** 不可变业务状态码对象（完全兼容原版 pkg/code.Code 语义与链式构造） */
export class AppCode extends Error {
  readonly code: number;
  readonly status: boolean;
  readonly data?: unknown;
  readonly haveData: boolean;
  readonly details: string[];
  readonly haveDetails: boolean;
  readonly vault?: string;
  readonly haveVault: boolean;
  readonly context?: string;
  readonly haveContext: boolean;
  readonly path?: string;
  readonly havePath: boolean;
  readonly pageIndex?: number;
  readonly havePageIndex: boolean;

  constructor(opts: {
    code: number;
    status: boolean;
    data?: unknown;
    haveData?: boolean;
    details?: string[];
    haveDetails?: boolean;
    vault?: string;
    haveVault?: boolean;
    context?: string;
    haveContext?: boolean;
    path?: string;
    havePath?: boolean;
    pageIndex?: number;
    havePageIndex?: boolean;
  }) {
    const baseMsg = EN_MESSAGES[opts.code] ?? ZH_CN_MESSAGES[opts.code] ?? "Unknown";
    super(opts.details?.length ? `${baseMsg}: ${opts.details.join("; ")}` : baseMsg);
    this.name = "AppCode";
    this.code = opts.code;
    this.status = opts.status;
    this.data = opts.data;
    this.haveData = opts.haveData ?? false;
    this.details = opts.details ? [...opts.details] : [];
    this.haveDetails = opts.haveDetails ?? false;
    this.vault = opts.vault;
    this.haveVault = opts.haveVault ?? false;
    this.context = opts.context;
    this.haveContext = opts.haveContext ?? false;
    this.path = opts.path;
    this.havePath = opts.havePath ?? false;
    this.pageIndex = opts.pageIndex;
    this.havePageIndex = opts.havePageIndex ?? false;
  }

  private clone(patch: Partial<ConstructorParameters<typeof AppCode>[0]>): AppCode {
    return new AppCode({
      code: this.code,
      status: this.status,
      data: this.data,
      haveData: this.haveData,
      details: this.details,
      haveDetails: this.haveDetails,
      vault: this.vault,
      haveVault: this.haveVault,
      context: this.context,
      haveContext: this.haveContext,
      path: this.path,
      havePath: this.havePath,
      pageIndex: this.pageIndex,
      havePageIndex: this.havePageIndex,
      ...patch,
    });
  }

  msgIn(lang?: string): string {
    const normalized = (lang ?? "").toLowerCase().replace(/-/g, "_");
    if (normalized.startsWith("zh")) {
      return ZH_CN_MESSAGES[this.code] ?? EN_MESSAGES[this.code] ?? "";
    }
    return EN_MESSAGES[this.code] ?? ZH_CN_MESSAGES[this.code] ?? "";
  }

  withData(data: unknown): AppCode {
    return this.clone({ data, haveData: true });
  }

  withDetails(...details: string[]): AppCode {
    return this.clone({ details, haveDetails: true });
  }

  withVault(vault: string): AppCode {
    return this.clone({ vault, haveVault: true });
  }

  withContext(context: string): AppCode {
    return this.clone({ context, haveContext: true });
  }

  withPath(path: string): AppCode {
    return this.clone({ path, havePath: true });
  }

  withPageIndex(pageIndex: number): AppCode {
    return this.clone({ pageIndex, havePageIndex: true });
  }

  is(target: AppCode): boolean {
    return this.code === target.code;
  }

  toRes(lang?: string): ResPayload {
    const res: ResPayload = {
      code: this.code,
      status: this.status,
      message: this.msgIn(lang),
    };
    if (this.haveData && this.data !== undefined) {
      res.data = this.data;
    }
    if (this.haveDetails && this.details.length > 0) {
      res.details = this.details.join(",");
    }
    if (this.haveVault && this.vault !== undefined) {
      res.vault = this.vault;
    }
    if (this.haveContext && this.context !== undefined) {
      res.context = this.context;
    }
    if (this.havePath && this.path !== undefined) {
      res.path = this.path;
    }
    if (this.havePageIndex && this.pageIndex !== undefined) {
      res.pageIndex = this.pageIndex;
    }
    return res;
  }
}

const err = (code: number) => new AppCode({ code, status: false });
const ok = (code: number) => new AppCode({ code, status: true });

export const Codes = {
  Failed: err(0),
  Success: ok(1),
  SuccessCreate: ok(2),
  SuccessUpdate: ok(3),
  SuccessDelete: ok(4),
  SuccessPasswordUpdate: ok(5),
  SuccessNoUpdate: ok(6),

  ErrorServerInternal: err(300),
  ErrorDBQuery: err(301),
  ErrorServerBusy: err(302),
  ErrorTooManyRequests: err(303),
  ErrorNotFoundAPI: err(304),
  ErrorInvalidParams: err(305),
  ErrorInvalidAuthToken: err(306),
  ErrorNotUserAuthToken: err(307),
  ErrorInvalidUserAuthToken: err(308),
  ErrorInvalidToken: err(309),
  ErrorTokenExpired: err(310),
  ErrorTokenGenerate: err(311),
  ErrorAuthTokenIPRestricted: err(312),
  ErrorAuthTokenUARestricted: err(313),
  ErrorAuthTokenClientRestricted: err(314),
  ErrorAuthTokenScopeRestricted: err(315),

  ErrorUserRegister: err(400),
  ErrorUserLoginFailed: err(401),
  ErrorUserLoginPasswordFailed: err(402),
  ErrorUserNotFound: err(403),
  ErrorUserAlreadyExists: err(404),
  ErrorUserEmailAlreadyExists: err(405),
  ErrorUserUsernameNotValid: err(406),
  ErrorPasswordNotValid: err(407),
  ErrorUserOldPasswordFailed: err(408),
  ErrorUserPasswordNotMatch: err(409),
  ErrorUserRegisterIsDisable: err(410),
  ErrorUserIsNotAdmin: err(411),
  ErrorUserLocalFSDisabled: err(412),
  ErrorUserUpdate: err(413),
  ErrorUserAdminBlock: err(414),
  ErrorUserPasswordLoginIsDisable: err(415),

  ErrorVaultNotFound: err(420),
  ErrorVaultExist: err(421),
  ErrorInvalidStorageType: err(422),
  ErrorInvalidCloudStorageType: err(423),

  ErrorNoteNotFound: err(430),
  ErrorNoteExist: err(431),
  ErrorNoteGetFailed: err(432),
  ErrorNoteModifyOrCreateFailed: err(433),
  ErrorNoteContentModifyFailed: err(434),
  ErrorNoteDeleteFailed: err(435),
  ErrorNoteListFailed: err(436),
  ErrorNoteRenameFailed: err(437),
  ErrorRenameNoteTargetExist: err(438),
  ErrorNoteSyncFailed: err(439),
  ErrorNoteUpdateCheckFailed: err(440),
  ErrorNoteConflict: err(441),
  ErrorNoMatchFound: err(442),
  ErrorInvalidRegex: err(443),
  ErrorInvalidPath: err(444),

  ErrorFolderNotFound: err(445),
  ErrorFolderExist: err(446),
  ErrorFolderGetFailed: err(447),
  ErrorFolderModifyOrCreateFailed: err(448),
  ErrorFolderDeleteFailed: err(449),
  ErrorFolderListFailed: err(450),
  ErrorFolderRenameFailed: err(451),

  ErrorFileNotFound: err(455),
  ErrorFileGetFailed: err(456),
  ErrorFileModifyOrCreateFailed: err(457),
  ErrorFileContentModifyFailed: err(458),
  ErrorFileDeleteFailed: err(459),
  ErrorFileListFailed: err(460),
  ErrorFileUploadFailed: err(461),
  ErrorFileUploadCheckFailed: err(462),
  ErrorFileUploadSessionNotFound: err(463),
  ErrorFileSaveFailed: err(464),
  ErrorFileRenameFailed: err(465),
  ErrorFileReadFailed: err(466),
  ErrorFileExist: err(467),

  ErrorSettingNotFound: err(470),
  ErrorSettingExist: err(471),
  ErrorSettingGetFailed: err(472),
  ErrorSettingModifyOrCreateFailed: err(473),
  ErrorSettingContentModifyFailed: err(474),
  ErrorSettingDeleteFailed: err(475),
  ErrorSettingListFailed: err(476),
  ErrorSettingSyncFailed: err(477),
  ErrorSettingUpdateCheckFailed: err(478),
  ErrorConfigSaveFailed: err(479),

  ErrorShareNotFound: err(480),
  ErrorShareExpired: err(481),
  ErrorShareRevoked: err(482),
  ErrorSharePasswordRequired: err(483),
  ErrorSharePasswordInvalid: err(484),

  ErrorHistoryNotFound: err(491),
  ErrorHistoryRestoreFailed: err(492),
  ErrorBackupConfigNotFound: err(493),
  ErrorBackupTaskFailed: err(494),
  ErrorBackupTypeUnknown: err(495),
  ErrorBackupExecuteIDReq: err(496),
  ErrorBackupVaultRequired: err(497),
  ErrorBackupStorageIDInvalid: err(498),
  ErrorBackupConfigDisabled: err(499),

  ErrorStorageNotFound: err(500),
  ErrorStorageTypeDisabled: err(501),
  ErrorStorageValidateFailed: err(502),

  ErrorGitSyncNotFound: err(510),
  ErrorGitSyncTaskRunning: err(511),
  ErrorGitSyncValidateFailed: err(512),

  ErrorCloudflaredDownloadFailed: err(520),
  ErrorCloudflaredBinaryNotFound: err(521),

  ErrorSyncConflict: err(530),
  ErrorStaleReviveRejected: err(531),
} as const;

export function isAppCode(e: unknown, target?: AppCode): e is AppCode {
  if (!(e instanceof AppCode)) return false;
  return target ? e.code === target.code : true;
}
