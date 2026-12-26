/**
 * 3D-RBAC 权限校验与 Vault 访问限制（100% 复刻原版 pkg/app/permission.go & pkg/util/vault_access.go）
 */

export function matchWildcard(pattern: string, value: string): boolean {
  const p = pattern.trim().toLowerCase();
  const v = value.trim().toLowerCase();
  if (p === "" || p === "*") return true;
  if (p.endsWith("*")) {
    return v.startsWith(p.slice(0, -1));
  }
  return p === v;
}

export function verifyPermissions(scope: string, p: string, c: string, f: string): boolean {
  const trimmed = scope.trim();
  if (trimmed === "") return true;

  let scopeP = "";
  let scopeC = "";
  let scopeF = "";

  for (const raw of trimmed.split(" ")) {
    const part = raw.trim();
    if (!part) continue;
    if (part.startsWith("p:")) scopeP = part.slice(2);
    else if (part.startsWith("c:")) scopeC = part.slice(2);
    else if (part.startsWith("f:")) scopeF = part.slice(2);
  }

  let matchP = true;
  if (scopeP !== "" && scopeP !== "*") {
    matchP = scopeP.toLowerCase() === p.toLowerCase();
    if (!matchP) {
      matchP = scopeP
        .split(",")
        .some((item) => item.trim().toLowerCase() === p.toLowerCase());
    }
  }

  let matchC = true;
  if (scopeC !== "" && scopeC !== "*") {
    matchC = matchWildcard(scopeC, c);
  }

  let matchF = true;
  if (f !== "" && scopeF !== "" && scopeF !== "*") {
    matchF = false;
    const targetF = f.toLowerCase();
    for (const rawItem of scopeF.split(",")) {
      const item = rawItem.trim().toLowerCase();
      if (!item) continue;
      if (item === targetF) {
        matchF = true;
        break;
      }
      if (item.endsWith("_rw")) {
        const prefix = item.slice(0, -3);
        if (targetF.startsWith(prefix) && (targetF.endsWith("_r") || targetF.endsWith("_w"))) {
          matchF = true;
          break;
        }
      }
      if (item.endsWith("_w") && targetF.endsWith("_r")) {
        if (item.slice(0, -2) === targetF.slice(0, -2)) {
          matchF = true;
          break;
        }
      }
    }
  }

  return matchP && matchC && matchF;
}

export function verifyVaultAccess(allowedVaults: string, targetVault: string): boolean {
  if (!allowedVaults) return true;
  if (!targetVault) return false;
  return allowedVaults
    .split(",")
    .map((v) => v.trim())
    .some((v) => v === targetVault);
}

export function isWebGUIClient(clientType: string): boolean {
  return clientType.trim().toLowerCase() === "webgui";
}
