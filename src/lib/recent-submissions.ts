import { MAX_PHOTOS } from "@/lib/constants";
import { parseFaceBoxes, type FaceBox } from "@/lib/face-boxes";
import { writingYearMonth } from "@/lib/schedule";
import {
  nextSubmissionWrite,
  photoStoragePath,
  submissionHasContent,
  type StoredPhotoRef,
  type SubmitPhotoRow,
  type SubmitStatus,
} from "@/lib/submit";

export const RECENT_SUBMISSION_MAX_AGE_DAYS = 14;
export const RECENT_SUBMISSION_MAX_AGE_MS = RECENT_SUBMISSION_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
export const RECENT_SUBMISSION_PREVIEW_MAX_CHARS = 110;

export type ReuseSubmissionMode = "copy" | "submit";

export type RecentSubmissionOption = {
  submissionId: string;
  groupId: string;
  groupName: string;
  submittedAt: string;
  preview: string;
  photoCount: number;
};

export type RecentSubmissionCandidate = {
  submissionId: string;
  accountId: string | null;
  memberRemovedAt: string | null;
  groupId: string;
  groupName: string;
  yearMonth: string;
  status: string | null;
  body: string;
  submittedAt: string;
  photoCount: number;
};

export type SourcePhotoRecord = {
  id: string;
  storage_path: string;
  width: number;
  height: number;
  bytes: number;
  sort_order: number;
  faces?: unknown;
};

export function recentSubmissionCutoffIso(now: Date = new Date()): string {
  return new Date(now.getTime() - RECENT_SUBMISSION_MAX_AGE_MS).toISOString();
}

export function isWithinRecentSubmissionWindow(
  submittedAt: string | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!submittedAt) return false;
  const submittedMs = Date.parse(submittedAt);
  if (!Number.isFinite(submittedMs)) return false;
  const ageMs = now.getTime() - submittedMs;
  return ageMs <= RECENT_SUBMISSION_MAX_AGE_MS;
}

export function formatSubmissionPreview(
  body: string,
  maxChars: number = RECENT_SUBMISSION_PREVIEW_MAX_CHARS,
): string {
  const collapsed = body.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function storagePathExtension(storagePath: string): string {
  const filename = storagePath.split("/").pop() ?? "";
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) return "jpg";
  const ext = filename.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : "jpg";
}

export function isEligibleRecentSubmission(
  candidate: RecentSubmissionCandidate,
  input: {
    accountId: string;
    targetGroupId: string;
    targetYearMonth: string;
    now?: Date;
  },
): boolean {
  if (!input.accountId || !input.targetGroupId || !input.targetYearMonth) return false;
  if (candidate.accountId !== input.accountId) return false;
  if (candidate.memberRemovedAt !== null) return false;
  if (candidate.groupId === input.targetGroupId) return false;
  if (candidate.status !== "submitted") return false;
  if (writingYearMonth(candidate.yearMonth) !== writingYearMonth(input.targetYearMonth)) {
    return false;
  }
  if (!isWithinRecentSubmissionWindow(candidate.submittedAt, input.now)) return false;
  return submissionHasContent(candidate.body, candidate.photoCount);
}

/**
 * Filter, sort newest submitted_at first, and keep the newest entry per source
 * group (in case a group reopened v2 for the same writing month).
 */
export function filterEligibleRecentSubmissions(
  candidates: readonly RecentSubmissionCandidate[],
  input: {
    accountId: string;
    targetGroupId: string;
    targetYearMonth: string;
    now?: Date;
  },
): RecentSubmissionOption[] {
  const eligible = candidates.filter((candidate) => isEligibleRecentSubmission(candidate, input));
  eligible.sort((a, b) => {
    const diff = Date.parse(b.submittedAt) - Date.parse(a.submittedAt);
    if (diff !== 0) return diff;
    return a.submissionId.localeCompare(b.submissionId);
  });

  const seenGroups = new Set<string>();
  const results: RecentSubmissionOption[] = [];
  for (const item of eligible) {
    if (seenGroups.has(item.groupId)) continue;
    seenGroups.add(item.groupId);
    results.push({
      submissionId: item.submissionId,
      groupId: item.groupId,
      groupName: item.groupName,
      submittedAt: item.submittedAt,
      preview: formatSubmissionPreview(item.body),
      photoCount: item.photoCount,
    });
  }
  return results;
}

export function targetRequiresReplaceConfirmation(
  existing: { status?: string | null; body?: string | null } | null,
  existingPhotoCount: number,
): boolean {
  if (!existing) return false;
  if ((existing.status ?? null) === "submitted") return true;
  return submissionHasContent(String(existing.body ?? ""), existingPhotoCount);
}

export function normalizeCopiedFaces(faces: unknown): FaceBox[] | null {
  const parsed = parseFaceBoxes(faces);
  return parsed.length > 0 ? parsed.map((box) => ({ ...box })) : null;
}

export type ReuseCommitDeps = {
  createInitialTargetSubmission: (input: {
    now: string;
  }) => Promise<{ id: string } | { error: string }>;
  deleteCreatedTargetSubmission: (submissionId: string) => Promise<void>;
  copyPhoto: (
    fromPath: string,
    toPath: string,
  ) => Promise<{ error?: { name?: string } | null }>;
  insertPhotoRows: (rows: SubmitPhotoRow[]) => Promise<{ error?: { name?: string } | null }>;
  updateTargetSubmission: (input: {
    submissionId: string;
    patch: ReturnType<typeof nextSubmissionWrite>;
  }) => Promise<{ error?: string | null }>;
  deleteDroppedPhotos: (dropped: StoredPhotoRef[]) => Promise<void>;
  cleanupCopiedObjects: (paths: string[]) => Promise<void>;
  rollbackCopiedPhotos: (paths: string[]) => Promise<void>;
  makeNonce: () => string;
  logPhotoFailure?: (input: { photoIndex: number; stage: "copy" | "insert"; error: unknown }) => void;
};

export type ReuseCommitResult =
  | {
      ok: true;
      status: SubmitStatus;
      submissionId: string;
      copiedPhotos: SubmitPhotoRow[];
    }
  | {
      error: string;
      needsConfirm?: boolean;
    };

/**
 * Duplicates source text and photos into the target submission.
 * - Never shares storage paths across submissions.
 * - Never mutates or deletes source photos.
 * - On partial failure, cleans up ONLY newly created files/rows (and a newly
 *   created target submission row), leaving any existing target submission and
 *   its photos completely intact.
 * - Deletes replaced target photos ONLY AFTER the target submission update succeeds.
 */
export async function runReuseSubmissionCommit(input: {
  mode: ReuseSubmissionMode;
  confirmReplace: boolean;
  targetGroupId: string;
  targetMonthId: string;
  now: string;
  sourceBody: string;
  sourcePhotos: readonly SourcePhotoRecord[];
  existing: { id: string; status: string | null; body: string } | null;
  existingPhotos: readonly StoredPhotoRef[];
  deps: ReuseCommitDeps;
}): Promise<ReuseCommitResult> {
  const needsConfirm = targetRequiresReplaceConfirmation(
    input.existing,
    input.existingPhotos.length,
  );
  if (needsConfirm && !input.confirmReplace) {
    return {
      error: "Confirm before replacing your current letter.",
      needsConfirm: true,
    };
  }

  const intent: SubmitStatus = input.mode === "submit" ? "submitted" : "draft";
  const photosToCopy = [...input.sourcePhotos]
    .sort((a, b) => a.sort_order - b.sort_order)
    .slice(0, MAX_PHOTOS);

  let targetSubmissionId = input.existing?.id ?? null;
  let createdTargetRow = false;

  if (!targetSubmissionId) {
    const created = await input.deps.createInitialTargetSubmission({ now: input.now });
    if ("error" in created) return { error: created.error };
    targetSubmissionId = created.id;
    createdTargetRow = true;
  }

  const rollbackCreatedRowIfNeeded = async () => {
    if (!createdTargetRow || !targetSubmissionId) return;
    try {
      await input.deps.deleteCreatedTargetSubmission(targetSubmissionId);
    } catch {
      // Best-effort cleanup of empty brand-new draft row.
    }
  };

  const copiedPaths: string[] = [];
  const copiedRows: SubmitPhotoRow[] = [];

  for (let i = 0; i < photosToCopy.length; i += 1) {
    const sourcePhoto = photosToCopy[i]!;
    const targetPath = photoStoragePath({
      groupId: input.targetGroupId,
      monthId: input.targetMonthId,
      submissionId: targetSubmissionId,
      sortOrder: i,
      ext: storagePathExtension(sourcePhoto.storage_path),
      nonce: input.deps.makeNonce(),
    });
    const { error: copyError } = await input.deps.copyPhoto(sourcePhoto.storage_path, targetPath);
    if (copyError) {
      input.deps.logPhotoFailure?.({ photoIndex: i, stage: "copy", error: copyError });
      await input.deps.cleanupCopiedObjects(copiedPaths);
      await rollbackCreatedRowIfNeeded();
      return { error: "Could not copy photos." };
    }
    copiedPaths.push(targetPath);
    copiedRows.push({
      submission_id: targetSubmissionId,
      storage_path: targetPath,
      width: sourcePhoto.width,
      height: sourcePhoto.height,
      bytes: sourcePhoto.bytes,
      sort_order: i,
      faces: normalizeCopiedFaces(sourcePhoto.faces),
    });
  }

  if (copiedRows.length > 0) {
    const { error: insertError } = await input.deps.insertPhotoRows(copiedRows);
    if (insertError) {
      input.deps.logPhotoFailure?.({ photoIndex: 0, stage: "insert", error: insertError });
      await input.deps.cleanupCopiedObjects(copiedPaths);
      await rollbackCreatedRowIfNeeded();
      return { error: "Could not save photos." };
    }
  }

  const patch = nextSubmissionWrite({
    existing: input.existing ? { status: input.existing.status } : null,
    body: input.sourceBody,
    intent,
    now: input.now,
  });

  const updated = await input.deps.updateTargetSubmission({
    submissionId: targetSubmissionId,
    patch,
  });
  if (updated.error) {
    await input.deps.rollbackCopiedPhotos(copiedPaths);
    await rollbackCreatedRowIfNeeded();
    return { error: updated.error };
  }

  if (input.existingPhotos.length > 0) {
    try {
      await input.deps.deleteDroppedPhotos([...input.existingPhotos]);
    } catch (error) {
      console.error("reuseSubmission cleanup failed", {
        groupId: input.targetGroupId,
        errorName: error instanceof Error ? error.name : "Error",
      });
    }
  }

  return {
    ok: true,
    status: intent,
    submissionId: targetSubmissionId,
    copiedPhotos: copiedRows,
  };
}
