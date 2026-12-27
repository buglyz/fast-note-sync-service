import DiffMatchPatch from "diff-match-patch";

const DIFF_DELETE = -1;
const DIFF_INSERT = 1;
const DIFF_EQUAL = 0;

const DIFF_CHECK_LINES_THRESHOLD = 4096;

export interface MergeResult {
  content: string;
  hasConflict: boolean;
  conflictInfo: string;
}

export interface HistoryDiffItem {
  Type: number;
  Text: string;
}

type LineChangeType = "modified" | "deleted" | "inserted";

interface LineChange {
  changeType: LineChangeType;
  newContent: string;
  isAtEnd: boolean;
}

function shouldCheckLines(base: string): boolean {
  return base.length > DIFF_CHECK_LINES_THRESHOLD;
}

function createDmp(): DiffMatchPatch {
  const dmp = new DiffMatchPatch();
  // 控制单次 Diff CPU 时间预算（250ms），避免大文档触发 Workers CPU 超时
  dmp.Diff_Timeout = 0.25;
  return dmp;
}

/** 三方文本合并（100% 复刻原版 pkg/diff/diff.go MergeTexts） */
export function mergeTexts(
  base: string,
  pc1: string,
  pc2: string,
  pc1First: boolean
): MergeResult {
  if (pc1 === pc2) {
    return { content: pc1, hasConflict: false, conflictInfo: "" };
  }
  if (pc1 === base) {
    return { content: pc2, hasConflict: false, conflictInfo: "" };
  }
  if (pc2 === base) {
    return { content: pc1, hasConflict: false, conflictInfo: "" };
  }

  const dmp = createDmp();
  const checkLines = shouldCheckLines(base);

  const pc1Diffs = dmp.diff_main(base, pc1, checkLines);
  const pc1Patches = dmp.patch_make(base, pc1Diffs);

  const pc2Diffs = dmp.diff_main(base, pc2, checkLines);
  const pc2Patches = dmp.patch_make(base, pc2Diffs);

  if (hasConflict(pc1Diffs, pc2Diffs)) {
    return { content: "", hasConflict: true, conflictInfo: "conflict detected" };
  }

  let step1Result: string;
  let step1Success: boolean[];
  let merged: string;
  let step2Success: boolean[];

  if (pc1First) {
    [step1Result, step1Success] = dmp.patch_apply(pc1Patches, base);
    [merged, step2Success] = dmp.patch_apply(pc2Patches, step1Result);
  } else {
    [step1Result, step1Success] = dmp.patch_apply(pc2Patches, base);
    [merged, step2Success] = dmp.patch_apply(pc1Patches, step1Result);
  }

  if (step1Success.some((ok) => !ok)) {
    return { content: "", hasConflict: true, conflictInfo: "patch apply failed in step 1" };
  }
  if (step2Success.some((ok) => !ok)) {
    return { content: "", hasConflict: true, conflictInfo: "patch apply failed in step 2" };
  }

  return { content: merged, hasConflict: false, conflictInfo: "" };
}

/** 强制合并（忽略删除与冲突，保留两端新增文本，复刻 MergeTextsIgnoreConflictIgnoreDelete） */
export function mergeTextsIgnoreConflictIgnoreDelete(
  base: string,
  pc1: string,
  pc2: string,
  pc1First: boolean
): string {
  const dmp = createDmp();
  const checkLines = shouldCheckLines(base);

  const pc1Diffs = dmp.diff_main(base, pc1, checkLines).filter(([op]) => op !== DIFF_DELETE);
  const pc1Patches = dmp.patch_make(base, pc1Diffs);

  const pc2Diffs = dmp.diff_main(base, pc2, checkLines).filter(([op]) => op !== DIFF_DELETE);
  const pc2Patches = dmp.patch_make(base, pc2Diffs);

  if (pc1First) {
    const [step1] = dmp.patch_apply(pc1Patches, base);
    const [merged] = dmp.patch_apply(pc2Patches, step1);
    return merged;
  } else {
    const [step1] = dmp.patch_apply(pc2Patches, base);
    const [merged] = dmp.patch_apply(pc1Patches, step1);
    return merged;
  }
}

function hasConflict(
  pc1Diffs: DiffMatchPatch.Diff[],
  pc2Diffs: DiffMatchPatch.Diff[]
): boolean {
  const pc1Changes = extractLineChangesFromDiffs(pc1Diffs);
  const pc2Changes = extractLineChangesFromDiffs(pc2Diffs);

  if (isOnlyAppendAtEnd(pc1Changes) && isOnlyAppendAtEnd(pc2Changes)) {
    return false;
  }

  for (const [lineNum, change1] of pc1Changes.entries()) {
    const change2 = pc2Changes.get(lineNum);
    if (!change2) continue;

    if (
      change1.changeType === "inserted" &&
      change2.changeType === "inserted" &&
      change1.isAtEnd &&
      change2.isAtEnd &&
      change1.newContent.startsWith("\n") &&
      change2.newContent.startsWith("\n")
    ) {
      continue;
    }

    if (change1.changeType === "deleted" && change2.changeType === "deleted") {
      continue;
    }

    if (change1.newContent === change2.newContent) {
      continue;
    }

    return true;
  }

  return false;
}

function extractLineChangesFromDiffs(
  diffs: DiffMatchPatch.Diff[]
): Map<number, LineChange> {
  const changes = new Map<number, LineChange>();
  let lineNum = 0;
  let totalLines = 0;

  for (const [op, text] of diffs) {
    if (op === DIFF_EQUAL || op === DIFF_DELETE) {
      for (let i = 0; i < text.length; i++) {
        if (text[i] === "\n") totalLines++;
      }
    }
  }

  for (let i = 0; i < diffs.length; i++) {
    const [op, text] = diffs[i];
    if (op === DIFF_EQUAL) {
      for (let j = 0; j < text.length; j++) {
        if (text[j] === "\n") lineNum++;
      }
    } else if (op === DIFF_DELETE) {
      const startLine = lineNum;
      const isModify = i + 1 < diffs.length && diffs[i + 1][0] === DIFF_INSERT;
      const newContent = isModify ? diffs[i + 1][1] : "";
      const changeType: LineChangeType = isModify ? "modified" : "deleted";

      // 按行一次写入变更记录，避免大删除块按字符重复 Map.set
      let newlineCount = 0;
      for (let j = 0; j < text.length; j++) {
        if (text[j] === "\n") newlineCount++;
      }
      const lastAffectedLine =
        text.length > 0 && !text.endsWith("\n")
          ? startLine + newlineCount
          : startLine + Math.max(0, newlineCount - 1);
      for (let ln = startLine; ln <= lastAffectedLine; ln++) {
        changes.set(ln, {
          changeType,
          newContent,
          isAtEnd: ln >= totalLines - 1,
        });
      }
      lineNum += newlineCount;
    } else if (op === DIFF_INSERT) {
      if (i === 0 || diffs[i - 1][0] !== DIFF_DELETE) {
        changes.set(lineNum, {
          changeType: "inserted",
          newContent: text,
          isAtEnd: lineNum >= totalLines,
        });
      }
    }
  }

  return changes;
}

function isOnlyAppendAtEnd(changes: Map<number, LineChange>): boolean {
  if (changes.size === 0) return false;
  for (const change of changes.values()) {
    if (change.changeType !== "inserted") return false;
    if (!change.isAtEnd) return false;
    if (!change.newContent.startsWith("\n")) return false;
  }
  return true;
}

/** 计算历史补丁文本（与 Go diffmatchpatch.PatchToText 一致） */
export function makeDiffPatchText(before: string, after: string): string {
  const dmp = createDmp();
  const diffs = dmp.diff_main(before, after, shouldCheckLines(before));
  const patches = dmp.patch_make(before, diffs);
  return dmp.patch_toText(patches);
}

/** 从历史快照和补丁文本还原新版本内容 */
export function applyDiffPatchText(before: string, patchText: string): string {
  if (!patchText) return before;
  const dmp = createDmp();
  const patches = dmp.patch_fromText(patchText);
  const [restored] = dmp.patch_apply(patches, before);
  return restored;
}

/** 计算历史详情 diffs（字段严格使用 PascalCase { Type, Text } 以兼容原版插件与 WebGUI） */
export function computeHistoryDiffs(before: string, patchText: string): HistoryDiffItem[] {
  const dmp = createDmp();
  const restored = applyDiffPatchText(before, patchText);
  const diffs = dmp.diff_main(before, restored, shouldCheckLines(before));
  return diffs.map(([op, text]) => ({ Type: op, Text: text }));
}
