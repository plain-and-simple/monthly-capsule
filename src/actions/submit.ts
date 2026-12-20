"use server";

import { revalidatePath } from "next/cache";
import { membershipHasAccount, membershipIsActive, submitBlockedReason } from "@/lib/account";
import { MAX_PHOTOS, PHOTO_BUCKET } from "@/lib/constants";
import { ensureMonth } from "@/lib/compile";
import { storedPhotoExtension } from "@/lib/photo-compress";
import { parsePhotoFacesList } from "@/lib/face-boxes";
import { collectPhotoFiles, validatePhotoList } from "@/lib/photo-files";
import { compressPhotoForStorage } from "@/lib/photo-ingest";
import { deleteStoredPhotos, signedPhotoUrls } from "@/lib/photos";
import { refreshAutoClose } from "@/lib/auto-send-store";
import { resolveSubmitWindow } from "@/lib/cycle-store";
import { findAccountById } from "@/lib/memberships";
import { reportOpsAlert } from "@/lib/ops-alert-mail";
import {
  runReuseSubmissionCommit,
  type ReuseSubmissionMode,
} from "@/lib/recent-submissions";
import { loadVerifiedSourceSubmission } from "@/lib/recent-submissions-store";
import { getSession, requireGroupMember } from "@/lib/session";
import { SUBMIT_EMPTY, PHOTOS_MAX } from "@/lib/copy";
import {
  isUniqueConstraintError,
  logSubmitPhotoFailure,
  newPhotoStorageNonce,
  nextAutosaveWrite,
  parseSubmitIntent,
  runDroppedPhotoCleanup,
  runSubmitPhotoCommit,
  submissionHasContent,
  type SubmitStatus,
} from "@/lib/submit";
import { createAdminClient } from "@/lib/supabase";
import { isTransientError, mutationCatchKind } from "@/lib/transient-error";

export type SubmitState = {
  error?: string;
  ok?: boolean;
  retry?: boolean;
  status?: SubmitStatus;
} | null;

export type ReuseSubmissionPhoto = {
  url: string;
  storagePath: string;
  width: number;
  height: number;
};

export type ReuseSubmissionState = {
  ok?: boolean;
  error?: string;
  retry?: boolean;
  needsConfirm?: boolean;
  status?: SubmitStatus;
  body?: string;
  updatedAt?: string;
  sourceGroupName?: string;
  photos?: ReuseSubmissionPhoto[];
};

function isRedirectError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "digest" in error);
}

export async function submitLetter(
  _prev: SubmitState,
  formData: FormData,
): Promise<SubmitState> {
  try {
    const groupId = String(formData.get("groupId") ?? "");
    const body = String(formData.get("body") ?? "").trim();
    const intent = parseSubmitIntent(formData.get("intent"));
    const files = collectPhotoFiles(formData);
    const fileFaces = parsePhotoFacesList(formData.get("photo_faces"));

    if (body.length > 20_000) {
      return { error: "Letter is too long." };
    }

    const { member, group } = await requireGroupMember(groupId);
    if (!membershipIsActive(member)) {
      return { error: "Could not save." };
    }
    const linkedAccount = member.account_id ? await findAccountById(member.account_id) : null;
    const blocked = submitBlockedReason(member, linkedAccount);
    if (blocked) {
      return { error: blocked };
    }
    const window = await resolveSubmitWindow(group);
    if (!window.open || !window.yearMonth || window.version == null) {
      return { error: "Submit is closed." };
    }

    const keepPaths = formData
      .getAll("keep_path")
      .map((value) => String(value))
      .filter(Boolean);
    const photosTouched = String(formData.get("photos_touched") ?? "") === "1";
    if (keepPaths.length + files.length > MAX_PHOTOS) {
      return { error: PHOTOS_MAX };
    }

    const photoError = validatePhotoList(files);
    if (photoError) {
      return { error: photoError };
    }

    const photoCount = keepPaths.length + files.length;
    if (intent === "submitted" && !submissionHasContent(body, photoCount)) {
      return { error: SUBMIT_EMPTY };
    }

    const yearMonth = window.yearMonth;
    const month = await ensureMonth(groupId, yearMonth, "open", window.version);
    const admin = createAdminClient();

    const { data: existing } = await admin
      .from("submissions")
      .select("*")
      .eq("month_id", month.id)
      .eq("member_id", member.id)
      .maybeSingle();

    const now = new Date().toISOString();
    const filesToStore = files.slice(0, MAX_PHOTOS - keepPaths.length);

    const result = await runSubmitPhotoCommit({
      existing: existing
        ? {
            id: existing.id as string,
            status: (existing.status as string | null) ?? null,
            body: String(existing.body ?? ""),
          }
        : null,
      body,
      intent,
      fileCount: filesToStore.length,
      keepPaths,
      photosTouched,
      now,
      groupId,
      monthId: month.id,
      readFileBytes: async (index) => Buffer.from(await filesToStore[index]!.arrayBuffer()),
      fileFaces,
      deps: {
        compressFile: async (_index, bytes) => compressPhotoForStorage(Buffer.from(bytes)),
        uploadPhoto: async (path, photo) => {
          const { error } = await admin.storage.from(PHOTO_BUCKET).upload(path, photo.buffer, {
            contentType: photo.contentType,
            upsert: false,
          });
          return { error };
        },
        loadPhotos: async (submissionId) => {
          const { data } = await admin
            .from("photos")
            .select("id, storage_path")
            .eq("submission_id", submissionId);
          return (data ?? []).map((row) => ({
            id: row.id as string,
            storage_path: row.storage_path as string,
          }));
        },
        insertPhotoRows: async (rows) => {
          const { error } = await admin.from("photos").insert(rows);
          return { error };
        },
        writeSubmission: async ({ existingId, patch, requireNotSubmitted }) => {
          if (existingId) {
            const query = admin.from("submissions").update(patch).eq("id", existingId);
            if (requireNotSubmitted) {
              const { data: updated, error } = await query
                .neq("status", "submitted")
                .select("id")
                .maybeSingle();
              if (error) return { error: "Could not save." };
              if (!updated) return { id: existingId, applied: false };
              return { id: existingId, applied: true };
            }
            const { error } = await query;
            if (error) return { error: "Could not save." };
            return { id: existingId, applied: true };
          }
          const { data: created, error } = await admin
            .from("submissions")
            .insert({
              month_id: month.id,
              member_id: member.id,
              ...patch,
            })
            .select("id")
            .single();
          if (error || !created) return { error: "Could not save." };
          return { id: created.id as string, applied: true };
        },
        deleteDroppedPhotos: async (dropped) => {
          await runDroppedPhotoCleanup({
            dropped,
            deleteRows: async (ids) => {
              if (ids.length === 0) return;
              const { error } = await admin.from("photos").delete().in("id", ids);
              if (error) throw error;
            },
            deleteObjects: async (paths) => {
              await deleteStoredPhotos(paths);
            },
            onError: (error) => {
              console.error("submitLetter cleanup failed", {
                groupId,
                errorName: error instanceof Error ? error.name : "Error",
              });
            },
          });
        },
        cleanupUploads: async (paths) => {
          await deleteStoredPhotos(paths);
        },
        rollbackNewPhotos: async (paths) => {
          if (paths.length === 0) return;
          await admin.from("photos").delete().in("storage_path", paths);
          await deleteStoredPhotos(paths);
        },
        makeNonce: newPhotoStorageNonce,
        photoExt: storedPhotoExtension,
        logPhotoFailure: ({ photoIndex, stage, error }) => {
          logSubmitPhotoFailure({ groupId, photoIndex, stage, error });
        },
      },
    });

    if ("error" in result) {
      await reportOpsAlert({
        route: "submitLetter",
        code: "submit_failed",
        groupId,
        memberId: member.id,
      });
      return { error: result.error };
    }

    if (result.status === "submitted") {
      // Option B: the last current member's final submit starts the 30-minute grace.
      await refreshAutoClose(groupId);
    }
    revalidatePath(`/g/${groupId}`);
    revalidatePath(`/g/${groupId}/submit`);
    return { ok: true, status: result.status };
  } catch (error) {
    // redirect() / notFound() use a digest; rethrow those. ensureMonth and
    // photo/storage failures must not become the Next.js digest 500 page.
    // TransientError is a blip — never redirect; the client keeps the text.
    return mutationFailureState(error, {
      route: "submitLetter",
      groupId: String(formData.get("groupId") ?? ""),
    });
  }
}

/**
 * Copies or directly submits a verified recent submitted letter from another
 * active group belonging to the same account for the same writing month.
 */
export async function reuseSubmission(input: {
  groupId: string;
  sourceSubmissionId: string;
  mode: ReuseSubmissionMode;
  confirmReplace?: boolean;
}): Promise<ReuseSubmissionState> {
  const groupId = String(input.groupId ?? "").trim();
  const sourceSubmissionId = String(input.sourceSubmissionId ?? "").trim();
  const mode: ReuseSubmissionMode = input.mode === "submit" ? "submit" : "copy";
  const confirmReplace = input.confirmReplace === true;

  try {
    if (!groupId || !sourceSubmissionId) {
      return { error: "That letter is not available to copy." };
    }

    const { member, group } = await requireGroupMember(groupId);
    if (!membershipIsActive(member) || !membershipHasAccount(member) || !member.account_id) {
      return { error: "Could not save." };
    }
    const linkedAccount = await findAccountById(member.account_id);
    const blocked = submitBlockedReason(member, linkedAccount);
    if (blocked) {
      return { error: blocked };
    }

    const window = await resolveSubmitWindow(group);
    if (!window.open || !window.yearMonth || window.version == null) {
      return { error: "Submit is closed." };
    }

    const nowDate = new Date();
    const now = nowDate.toISOString();
    const source = await loadVerifiedSourceSubmission({
      accountId: member.account_id,
      targetGroupId: groupId,
      targetYearMonth: window.yearMonth,
      sourceSubmissionId,
      now: nowDate,
    });
    if (!source) {
      return { error: "That letter is not available to copy." };
    }

    const month = await ensureMonth(groupId, window.yearMonth, "open", window.version);
    const admin = createAdminClient();

    const { data: existing } = await admin
      .from("submissions")
      .select("id, status, body")
      .eq("month_id", month.id)
      .eq("member_id", member.id)
      .maybeSingle();

    const existingPhotos = existing
      ? (
          (
            await admin
              .from("photos")
              .select("id, storage_path")
              .eq("submission_id", existing.id as string)
          ).data ?? []
        ).map((row) => ({
          id: row.id as string,
          storage_path: row.storage_path as string,
        }))
      : [];

    const existingWasSubmitted = (existing?.status ?? null) === "submitted";

    const result = await runReuseSubmissionCommit({
      mode,
      confirmReplace,
      targetGroupId: groupId,
      targetMonthId: month.id,
      now,
      sourceBody: source.body,
      sourcePhotos: source.photos,
      existing: existing
        ? {
            id: existing.id as string,
            status: (existing.status as string | null) ?? null,
            body: String(existing.body ?? ""),
          }
        : null,
      existingPhotos,
      deps: {
        createInitialTargetSubmission: async ({ now: createdAt }) => {
          const { data: created, error } = await admin
            .from("submissions")
            .insert({
              month_id: month.id,
              member_id: member.id,
              body: "",
              status: "draft",
              submitted_at: createdAt,
              updated_at: createdAt,
            })
            .select("id")
            .single();
          if (error || !created) return { error: "Could not save." };
          return { id: created.id as string };
        },
        deleteCreatedTargetSubmission: async (submissionId) => {
          await admin.from("submissions").delete().eq("id", submissionId);
        },
        copyPhoto: async (fromPath, toPath) => {
          const { error } = await admin.storage.from(PHOTO_BUCKET).copy(fromPath, toPath);
          return { error };
        },
        insertPhotoRows: async (rows) => {
          const { error } = await admin.from("photos").insert(rows);
          return { error };
        },
        updateTargetSubmission: async ({ submissionId, patch }) => {
          const { error } = await admin
            .from("submissions")
            .update(patch)
            .eq("id", submissionId);
          return { error: error ? "Could not save." : null };
        },
        deleteDroppedPhotos: async (dropped) => {
          await runDroppedPhotoCleanup({
            dropped,
            deleteRows: async (ids) => {
              if (ids.length === 0) return;
              const { error } = await admin.from("photos").delete().in("id", ids);
              if (error) throw error;
            },
            deleteObjects: async (paths) => {
              await deleteStoredPhotos(paths);
            },
            onError: (error) => {
              console.error("reuseSubmission cleanup failed", {
                groupId,
                errorName: error instanceof Error ? error.name : "Error",
              });
            },
          });
        },
        cleanupCopiedObjects: async (paths) => {
          await deleteStoredPhotos(paths);
        },
        rollbackCopiedPhotos: async (paths) => {
          if (paths.length === 0) return;
          await admin.from("photos").delete().in("storage_path", paths);
          await deleteStoredPhotos(paths);
        },
        makeNonce: newPhotoStorageNonce,
        logPhotoFailure: ({ photoIndex, stage, error }) => {
          console.error("reuseSubmission photo failed", {
            groupId,
            photoIndex,
            stage,
            errorName: error instanceof Error ? error.name : "Error",
          });
        },
      },
    });

    if ("error" in result) {
      if (result.needsConfirm) {
        return { error: result.error, needsConfirm: true };
      }
      await reportOpsAlert({
        route: "reuseSubmission",
        code: "reuse_failed",
        groupId,
        memberId: member.id,
      });
      return { error: result.error };
    }

    if (result.status === "submitted" || existingWasSubmitted) {
      await refreshAutoClose(groupId);
    }

    const copiedPaths = result.copiedPhotos.map((row) => row.storage_path);
    const urls = await signedPhotoUrls(copiedPaths);
    const photos: ReuseSubmissionPhoto[] = result.copiedPhotos
      .map((row) => {
        const url = urls.get(row.storage_path);
        if (!url) return null;
        return {
          url,
          storagePath: row.storage_path,
          width: row.width,
          height: row.height,
        };
      })
      .filter((row): row is ReuseSubmissionPhoto => row !== null);

    revalidatePath(`/g/${groupId}`);
    revalidatePath(`/g/${groupId}/submit`);
    return {
      ok: true,
      status: result.status,
      body: source.body,
      updatedAt: now,
      sourceGroupName: source.groupName,
      photos,
    };
  } catch (error) {
    const failed = await mutationFailureState(error, {
      route: "reuseSubmission",
      groupId,
    });
    return {
      ok: failed?.ok,
      error: failed?.error,
      retry: failed?.retry,
    };
  }
}

/** Letter text only. Never reads photos, keep_path, or photos_touched. */
export async function saveLetterDraft(groupId: string, body: string): Promise<SubmitState> {
  try {
    const letter = String(body ?? "").trim();
    if (letter.length > 20_000) {
      return { error: "Letter is too long." };
    }

    const { member, group } = await requireGroupMember(groupId);
    if (!membershipIsActive(member)) {
      return { error: "Could not save." };
    }
    const linkedAccount = member.account_id ? await findAccountById(member.account_id) : null;
    const blocked = submitBlockedReason(member, linkedAccount);
    if (blocked) {
      return { error: blocked };
    }
    const window = await resolveSubmitWindow(group);
    if (!window.open || !window.yearMonth || window.version == null) {
      return { error: "Submit is closed." };
    }

    const month = await ensureMonth(groupId, window.yearMonth, "open", window.version);
    const admin = createAdminClient();
    const { data: existing } = await admin
      .from("submissions")
      .select("id, status")
      .eq("month_id", month.id)
      .eq("member_id", member.id)
      .maybeSingle();

    const write = nextAutosaveWrite({
      existing: existing ? { status: (existing.status as string | null) ?? null } : null,
      body: letter,
      now: new Date().toISOString(),
    });
    if (write.skip) {
      return { ok: true, status: write.status };
    }

    if (existing) {
      const { data: updated, error } = await admin
        .from("submissions")
        .update(write.patch)
        .eq("id", existing.id)
        .neq("status", "submitted")
        .select("id")
        .maybeSingle();
      if (error) {
        await reportOpsAlert({
          route: "saveLetterDraft",
          code: error.code || "save_failed",
          groupId,
          memberId: member.id,
        });
        return { error: "Could not save." };
      }
      if (!updated) {
        return { ok: true, status: "submitted" };
      }
    } else {
      const { error } = await admin.from("submissions").insert({
        month_id: month.id,
        member_id: member.id,
        ...write.patch,
      });
      if (error) {
        if (isUniqueConstraintError(error)) {
          return { ok: true, status: "submitted" };
        }
        await reportOpsAlert({
          route: "saveLetterDraft",
          code: error.code || "save_failed",
          groupId,
          memberId: member.id,
        });
        return { error: "Could not save." };
      }
    }

    revalidatePath(`/g/${groupId}`);
    revalidatePath(`/g/${groupId}/submit`);
    return { ok: true, status: "draft" };
  } catch (error) {
    return mutationFailureState(error, {
      route: "saveLetterDraft",
      groupId,
    });
  }
}

async function mutationFailureState(
  error: unknown,
  context: { route: string; groupId: string },
): Promise<SubmitState> {
  const kind = mutationCatchKind(error);
  if (kind === "retry" || isTransientError(error)) {
    const session = await getSession().catch(() => null);
    await reportOpsAlert({
      route: context.route,
      code: isTransientError(error) ? error.code : "transient",
      groupId: context.groupId || null,
      memberId: session?.memberId ?? null,
    });
    return { ok: false, retry: true };
  }
  if (isRedirectError(error)) throw error;
  const session = await getSession().catch(() => null);
  await reportOpsAlert({
    route: context.route,
    code: "save_failed",
    groupId: context.groupId || null,
    memberId: session?.memberId ?? null,
  });
  console.error(`${context.route} failed`, error instanceof Error ? error.name : "Error");
  return { error: "Could not save." };
}
