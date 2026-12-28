/** 构建时自动注入的 Git/CI 元数据（本地开发默认留空，Cloudflare Workers Builds 自动填充） */
export interface BuildInfo {
  commitSha: string;
  branch: string;
  gitTag: string;
  buildTime: string;
}

export const BUILD_INFO: BuildInfo = {
  commitSha: "",
  branch: "",
  gitTag: "",
  buildTime: "",
};
