"use client";

import { useActionState, useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  reuseSubmission,
  saveLetterDraft,
  submitLetter,
  type ReuseSubmissionState,
  type SubmitState,
} from "@/actions/submit";
import { AppToast, MutationToast } from "@/components/app-toast";
import { PendingLink } from "@/components/pending-link";
import { PendingSubmitButton, useInstantBusy } from "@/components/pending-submit-button";
import { MAX_PHOTOS, PHOTO_FILE_ACCEPT } from "@/lib/constants";
import {
  GROUP_PRIMARY_VIEW,
  SUBMIT_AND_SEND,
  SUBMIT_PHOTO_NOTE,
  SUBMIT_SAVE_PHOTOS,
  SUBMIT_UPDATE,
  SUBMIT_CLOSED_HEADING,
  SUBMIT_DRAFT,
  SUBMIT_EMPTY,
  PHOTOS_MAX,
  SUBMIT_IN_AND_EDITABLE,
  SUBMIT_IN_HEADING,
  SUBMIT_PREPARING_PHOTOS,
  SUBMIT_RESTORED_UNSAVED,
  SUBMIT_SAVED_DRAFT,
  SUBMIT_DRAFT_SAVED,
  SUBMIT_SAVE_RETRYING,
  SUBMIT_STILL_EDITABLE,
} from "@/lib/copy";
import {
  canRetryDraftSave,
  draftRetryDelay,
  isRetryableSave,
} from "@/lib/draft-retry";
import {
  clearLocalLetterDraft,
  letterDraftStorageKey,
  readLocalLetterDraft,
  shouldRestoreLocalDraft,
  writeLocalLetterDraft,
} from "@/lib/draft-local";
import { appendPhotos, photoBatchFit } from "@/lib/photo-files";
import { detectPhotoFaces } from "@/lib/face-detect";
import { PHOTO_COMPRESS_FAILED, compressPhotoFile } from "@/lib/photo-compress";
import type {
  RecentSubmissionOption,
  ReuseSubmissionMode,
} from "@/lib/recent-submissions";
import {
  letterAutosaveDelay,
  shouldAutosaveLetter,
  submissionHasContent,
  visibleSubmitLetter,
  type SubmitStatus,
} from "@/lib/submit";

type StagedPhoto = {
  id: string;
  preview: string;
  savedPath?: string;
  blob?: Blob;
  name?: string;
  width?: number;
  height?: number;
  /** New files only. Kept photos already stored their boxes. */
  faces?: Array<{ x: number; y: number; w: number; h: number }>;
};

function photoCountLabel(count: number): string {
  if (count <= 0) return "No photos";
  return count === 1 ? "1 photo" : `${count} photos`;
}

export function SubmitForm({
  groupId,
  memberId,
  yearMonth,
  closed,
  initialBody,
  initialUpdatedAt = null,
  existingPhotos,
  initialStatus,
  title,
  closesPhrase,
  latestCapsuleHref,
  recentSubmissions = [],
  saveDraft = saveLetterDraft,
  reuseLetter = reuseSubmission,
}: {
  groupId: string;
  memberId: string;
  yearMonth: string;
  closed: boolean;
  initialBody: string;
  initialUpdatedAt?: string | null;
  existingPhotos: Array<{ url: string; storagePath: string; width: number; height: number }>;
  initialStatus: SubmitStatus | null;
  title: string;
  closesPhrase: string;
  latestCapsuleHref?: string | null;
  recentSubmissions?: RecentSubmissionOption[];
  saveDraft?: (groupId: string, body: string) => Promise<SubmitState>;
  reuseLetter?: (input: {
    groupId: string;
    sourceSubmissionId: string;
    mode: ReuseSubmissionMode;
    confirmReplace?: boolean;
  }) => Promise<ReuseSubmissionState>;
}) {
  const router = useRouter();
  const draftKey = letterDraftStorageKey({ groupId, yearMonth, memberId });
  const [body, setBody] = useState(initialBody);
  const savedBodyRef = useRef<string | null>(null);
  const lastSavedBodyRef = useRef(initialBody);
  const [status, setStatus] = useState<SubmitStatus | null>(initialStatus);
  const [draftHint, setDraftHint] = useState(initialStatus === "draft");
  const [retryHint, setRetryHint] = useState(false);
  const [restoredNote, setRestoredNote] = useState(false);
  const firstSaveAttemptedRef = useRef(false);
  const lastFormDataRef = useRef<FormData | null>(null);
  const submitRetryRef = useRef(0);
  const [photos, setPhotos] = useState<StagedPhoto[]>(() =>
    existingPhotos.map((photo) => ({
      id: photo.storagePath,
      preview: photo.url,
      savedPath: photo.storagePath,
      width: photo.width,
      height: photo.height,
    })),
  );
  const initialSavedRef = useRef(existingPhotos.map((photo) => photo.storagePath).join("|"));
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [preparingPhotos, setPreparingPhotos] = useState(false);
  const [state, action, pending] = useActionState<SubmitState, FormData>(submitLetter, null);
  const { busy: formBusy, markBusy } = useInstantBusy(pending);
  const [selectedSourceId, setSelectedSourceId] = useState(
    () => recentSubmissions[0]?.submissionId ?? "",
  );
  const [reusePending, setReusePending] = useState<ReuseSubmissionMode | null>(null);
  const [reuseError, setReuseError] = useState<string | null>(null);
  const [confirmMode, setConfirmMode] = useState<ReuseSubmissionMode | null>(null);
  const [reuseToast, setReuseToast] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef(body);
  const closedRef = useRef(closed);
  const submittedRef = useRef(false);
  const autosaveGenRef = useRef(0);
  const explicitBusyRef = useRef(false);

  const reuseBusy = reusePending !== null;
  const busy = formBusy || reuseBusy;
  const submitted = status === "submitted";
  const selectedSource =
    recentSubmissions.find((item) => item.submissionId === selectedSourceId) ??
    recentSubmissions[0] ??
    null;

  bodyRef.current = body;
  closedRef.current = closed;
  submittedRef.current = submitted;
  explicitBusyRef.current = busy;

  useEffect(() => {
    initialSavedRef.current = existingPhotos.map((photo) => photo.storagePath).join("|");
  }, [existingPhotos]);

  useEffect(() => {
    return () => {
      photos.forEach((photo) => {
        if (photo.preview.startsWith("blob:")) URL.revokeObjectURL(photo.preview);
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- unmount only
  }, []);

  function commitBody(next: string) {
    setBody(next);
    if (typeof window !== "undefined") {
      writeLocalLetterDraft(window.localStorage, draftKey, next, new Date().toISOString());
    }
  }

  useEffect(() => {
    if (typeof window === "undefined") return;
    const local = readLocalLetterDraft(window.localStorage, draftKey);
    if (
      !local ||
      !shouldRestoreLocalDraft({
        local,
        serverBody: initialBody,
        serverUpdatedAt: initialUpdatedAt,
      })
    ) {
      return;
    }
    commitBody(local.body);
    setRestoredNote(true);
    // One restore on first paint for this group+month+member.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey]);

  useEffect(() => {
    setBody((current) =>
      visibleSubmitLetter({
        initialBody,
        currentBody: current,
        justSaved: false,
      }),
    );
  }, [initialBody]);

  useEffect(() => {
    if (state?.retry) {
      setRetryHint(true);
      return;
    }
    if (!state?.ok) return;
    lastSavedBodyRef.current = savedBodyRef.current ?? lastSavedBodyRef.current;
    if (state.status) setStatus(state.status);
    if (state.status === "draft") setDraftHint(true);
    if (state.status === "submitted") {
      setDraftHint(false);
      if (typeof window !== "undefined") {
        clearLocalLetterDraft(window.localStorage, draftKey);
      }
    }
    setRetryHint(false);
    setRestoredNote(false);
    setReuseToast(null);
    setBody((current) =>
      visibleSubmitLetter({
        initialBody,
        currentBody: current,
        justSaved: true,
        savedBody: savedBodyRef.current ?? current,
      }),
    );
  }, [state, initialBody, draftKey]);

  useEffect(() => {
    if (!state?.ok) return;
    router.refresh();
  }, [state, router]);

  const persistLetterDraft = useCallback(async () => {
    firstSaveAttemptedRef.current = true;
    const gen = ++autosaveGenRef.current;
    for (let attempt = 0; ; attempt++) {
      const text = bodyRef.current;
      if (
        !shouldAutosaveLetter({
          closed: closedRef.current,
          submitted: submittedRef.current,
          explicitBusy: explicitBusyRef.current,
          currentBody: text,
          lastSavedBody: lastSavedBodyRef.current,
        })
      ) {
        return;
      }
      const result = await saveDraft(groupId, text);
      if (gen !== autosaveGenRef.current) return;
      if (explicitBusyRef.current || submittedRef.current) return;
      if (result?.ok && result.status === "draft") {
        lastSavedBodyRef.current = text;
        setStatus("draft");
        setDraftHint(true);
        setRetryHint(false);
        setRestoredNote(false);
        return;
      }
      if (!isRetryableSave(result) || !canRetryDraftSave(attempt)) {
        if (isRetryableSave(result)) setRetryHint(true);
        return;
      }
      setRetryHint(true);
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, draftRetryDelay(attempt));
      });
      if (gen !== autosaveGenRef.current) return;
    }
  }, [groupId, saveDraft]);

  useEffect(() => {
    if (
      !shouldAutosaveLetter({
        closed,
        submitted,
        explicitBusy: busy,
        currentBody: body,
        lastSavedBody: lastSavedBodyRef.current,
      })
    ) {
      return;
    }
    const delay = letterAutosaveDelay(firstSaveAttemptedRef.current);
    const handle = window.setTimeout(() => {
      firstSaveAttemptedRef.current = true;
      void persistLetterDraft();
    }, delay);
    return () => window.clearTimeout(handle);
  }, [body, busy, closed, persistLetterDraft, submitted]);

  useEffect(() => {
    if (!state?.retry) {
      submitRetryRef.current = 0;
      return;
    }
    const data = lastFormDataRef.current;
    if (!data || !canRetryDraftSave(submitRetryRef.current)) return;
    const wait = draftRetryDelay(submitRetryRef.current);
    submitRetryRef.current += 1;
    const handle = window.setTimeout(() => {
      void action(data);
    }, wait);
    return () => window.clearTimeout(handle);
  }, [state, action]);

  async function executeReuse(mode: ReuseSubmissionMode, confirmReplace: boolean) {
    if (!selectedSource) return;
    setReusePending(mode);
    setReuseError(null);
    setPhotoError(null);
    autosaveGenRef.current += 1;
    try {
      const result = await reuseLetter({
        groupId,
        sourceSubmissionId: selectedSource.submissionId,
        mode,
        confirmReplace,
      });
      if (result.needsConfirm) {
        setConfirmMode(mode);
        setReuseError(null);
        return;
      }
      if (!result.ok || !result.status) {
        setReuseError(
          result.retry
            ? "Connection hiccup. Please try again."
            : (result.error ?? "Could not copy that letter."),
        );
        return;
      }
      const nextBody = result.body ?? "";
      setPhotos((current) => {
        current.forEach((photo) => {
          if (photo.preview.startsWith("blob:")) URL.revokeObjectURL(photo.preview);
        });
        return (result.photos ?? []).map((photo) => ({
          id: photo.storagePath,
          preview: photo.url,
          savedPath: photo.storagePath,
          width: photo.width,
          height: photo.height,
        }));
      });
      initialSavedRef.current = (result.photos ?? []).map((photo) => photo.storagePath).join("|");
      if (typeof window !== "undefined") {
        clearLocalLetterDraft(window.localStorage, draftKey);
      }
      setBody(nextBody);
      bodyRef.current = nextBody;
      lastSavedBodyRef.current = nextBody;
      savedBodyRef.current = nextBody;
      setStatus(result.status);
      setDraftHint(result.status === "draft");
      setRetryHint(false);
      setRestoredNote(false);
      setConfirmMode(null);
      setReuseError(null);
      const sourceName = result.sourceGroupName ?? selectedSource.groupName;
      setReuseToast(
        result.status === "submitted"
          ? SUBMIT_IN_AND_EDITABLE
          : `Copied from ${sourceName}. Review and submit when ready.`,
      );
      router.refresh();
    } catch {
      setReuseError("Could not copy that letter.");
    } finally {
      setReusePending(null);
    }
  }

  function handleReuseClick(mode: ReuseSubmissionMode) {
    if (!selectedSource || buttonBusy) return;
    const targetHasContent = submitted || submissionHasContent(body, photos.length);
    if (targetHasContent) {
      setConfirmMode(mode);
      setReuseError(null);
      return;
    }
    void executeReuse(mode, false);
  }

  async function onFiles(list: FileList | null) {
    const files = Array.from(list ?? []);
    if (fileRef.current) fileRef.current.value = "";
    const { keep, dropped } = photoBatchFit(photos.length, files.length, MAX_PHOTOS);
    const kept = files.slice(0, keep);
    if (kept.length === 0) {
      setPhotoError(dropped > 0 ? PHOTOS_MAX : null);
      return;
    }
    setPreparingPhotos(true);
    try {
      const next = await Promise.all(
        kept.map(async (file) => {
          const photo = await compressPhotoFile(file);
          const faces = await detectPhotoFaces(photo.blob);
          return {
            id: `${photo.name}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
            preview: URL.createObjectURL(photo.blob),
            blob: photo.blob,
            name: photo.name,
            width: photo.width,
            height: photo.height,
            faces,
          } satisfies StagedPhoto;
        }),
      );
      setPhotos((current) => appendPhotos(current, next, MAX_PHOTOS));
      setPhotoError(dropped > 0 ? PHOTOS_MAX : null);
    } catch (error) {
      setPhotoError(error instanceof Error ? error.message : PHOTO_COMPRESS_FAILED);
    } finally {
      setPreparingPhotos(false);
    }
  }

  const buttonBusy = busy || preparingPhotos;
  const submitPendingLabel = preparingPhotos
    ? SUBMIT_PREPARING_PHOTOS
    : photos.some((photo) => photo.blob)
      ? "Uploading…"
      : "Submitting…";
  const draftPendingLabel = preparingPhotos ? SUBMIT_PREPARING_PHOTOS : "Saving…";

  const statusLine = submitted
    ? null
    : retryHint
      ? SUBMIT_SAVE_RETRYING
      : draftHint || status === "draft"
        ? SUBMIT_DRAFT_SAVED
        : null;
  const toastMessage =
    state?.ok && status === "draft"
      ? SUBMIT_SAVED_DRAFT
      : state?.ok && submitted
        ? SUBMIT_IN_AND_EDITABLE
        : null;
  const keptPaths = photos.map((photo) => photo.savedPath).filter(Boolean) as string[];
  const photosTouched =
    keptPaths.join("|") !== initialSavedRef.current || photos.some((photo) => photo.blob);

  if (closed) {
    return (
      <div className="stack">
        <h1>{SUBMIT_CLOSED_HEADING}</h1>
        <p className="muted">This window is closed. You can read the capsule when it is ready.</p>
        <PendingLink className="backlink" href={`/g/${groupId}`} pendingLabel="Opening…">
          ← Back to the group
        </PendingLink>
        {latestCapsuleHref ? (
          <PendingLink className="btn btn--primary" href={latestCapsuleHref} pendingLabel="Opening…">
            {GROUP_PRIMARY_VIEW}
          </PendingLink>
        ) : null}
      </div>
    );
  }

  const confirmMessage = selectedSource
    ? submitted
      ? confirmMode === "copy"
        ? `Replace your submitted letter with a draft from ${selectedSource.groupName}? Your letter will become a draft until you submit it again.`
        : `Replace your submitted letter with the one from ${selectedSource.groupName}?`
      : confirmMode === "copy"
        ? `Replace your current draft with the letter from ${selectedSource.groupName}?`
        : `Replace your current draft and submit the letter from ${selectedSource.groupName}?`
    : null;

  return (
    <div className="stack stack--loose">
      <div className="stack stack--tight">
        <div className="row row--between">
          <h1>{title}</h1>
          {statusLine ? (
            <span className="status" role="status" aria-live="polite">
              <span className="dot" />
              {statusLine}
            </span>
          ) : null}
        </div>
        {submitted ? (
          <div className="confirm" role="status">
            <p className="confirm__title">{SUBMIT_IN_HEADING}</p>
            <p className="muted small">{SUBMIT_STILL_EDITABLE}</p>
          </div>
        ) : (
          <p className="muted small">
            Open until {closesPhrase}. A draft stays hidden from the capsule until you submit.
          </p>
        )}
        {restoredNote && !submitted ? (
          <p className="muted small" role="status">
            {SUBMIT_RESTORED_UNSAVED}
          </p>
        ) : null}
      </div>

      {selectedSource ? (
        <section
          className="panel stack stack--tight"
          aria-label="Use a letter from another group"
          aria-busy={reuseBusy || undefined}
        >
          <p className="confirm__title">Use a letter from another group</p>
          {recentSubmissions.length > 1 ? (
            <label className="field">
              <span className="field__label">Recent submission</span>
              <select
                className="select"
                value={selectedSource.submissionId}
                disabled={buttonBusy}
                onChange={(event) => {
                  setSelectedSourceId(event.target.value);
                  setConfirmMode(null);
                  setReuseError(null);
                }}
              >
                {recentSubmissions.map((option) => (
                  <option key={option.submissionId} value={option.submissionId}>
                    {option.groupName} ({photoCountLabel(option.photoCount)})
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p className="small">
              From <strong>{selectedSource.groupName}</strong> · {photoCountLabel(selectedSource.photoCount)}
            </p>
          )}
          {selectedSource.preview ? (
            <p className="muted small">&ldquo;{selectedSource.preview}&rdquo;</p>
          ) : null}
          {confirmMode && confirmMessage ? (
            <div className="confirm stack stack--tight" role="alertdialog" aria-label="Confirm replacing letter">
              <p className="small">{confirmMessage}</p>
              <div className="row" style={{ flexWrap: "wrap", gap: "0.5rem" }}>
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={buttonBusy}
                  aria-busy={reuseBusy || undefined}
                  onClick={() => void executeReuse(confirmMode, true)}
                >
                  {reusePending === "copy"
                    ? "Copying…"
                    : reusePending === "submit"
                      ? "Submitting…"
                      : confirmMode === "copy"
                        ? "Replace and copy"
                        : "Replace and submit"}
                </button>
                <button
                  type="button"
                  className="btn btn--quiet"
                  disabled={buttonBusy}
                  onClick={() => {
                    setConfirmMode(null);
                    setReuseError(null);
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <div className="row" style={{ flexWrap: "wrap", gap: "0.5rem" }}>
              <button
                type="button"
                className="btn btn--secondary"
                disabled={buttonBusy}
                aria-busy={reusePending === "copy" || undefined}
                onClick={() => handleReuseClick("copy")}
              >
                {reusePending === "copy" ? "Copying…" : "Copy from another submission"}
              </button>
              <button
                type="button"
                className="btn btn--secondary"
                disabled={buttonBusy}
                aria-busy={reusePending === "submit" || undefined}
                onClick={() => handleReuseClick("submit")}
              >
                {reusePending === "submit" ? "Submitting…" : "Submit the exact same"}
              </button>
            </div>
          )}
          {reuseError ? (
            <p className="err" role="alert">
              {reuseError}
            </p>
          ) : null}
        </section>
      ) : null}

      <form
        className="stack stack--loose"
        aria-busy={buttonBusy || undefined}
        onSubmit={markBusy}
        action={async (formData) => {
          const intent = String(formData.get("intent") ?? "");
          const posted = String(formData.get("body") ?? "");
          if (intent !== "draft" && !submissionHasContent(posted, photos.length)) {
            setPhotoError(SUBMIT_EMPTY);
            return;
          }
          setPhotoError(null);
          setConfirmMode(null);
          setReuseError(null);
          setReuseToast(null);
          markBusy();
          autosaveGenRef.current += 1;
          savedBodyRef.current = posted;
          commitBody(posted);
          formData.set("groupId", groupId);
          formData.set("body", posted);
          if (photosTouched) formData.set("photos_touched", "1");
          keptPaths.forEach((path) => formData.append("keep_path", path));
          const newFaces: Array<Array<{ x: number; y: number; w: number; h: number }>> = [];
          photos.forEach((photo) => {
            if (!photo.blob || !photo.name) return;
            const file = new File([photo.blob], photo.name, {
              type: photo.blob.type || "image/jpeg",
            });
            formData.append("photos", file);
            newFaces.push(photo.faces ?? []);
          });
          if (newFaces.length > 0) formData.set("photo_faces", JSON.stringify(newFaces));
          lastFormDataRef.current = formData;
          return action(formData);
        }}
      >
        <input type="hidden" name="groupId" value={groupId} />

        <label className="field">
          <span className="field__label">Letter</span>
          <textarea
            className="textarea"
            name="body"
            value={body}
            onChange={(event) => commitBody(event.target.value)}
            onBlur={() => {
              void persistLetterDraft();
            }}
            maxLength={20000}
            readOnly={busy}
          />
          <span className="field__hint">No length rule. Three lines is a letter too.</span>
        </label>

        <div className="field">
          <span className="field__label">Photos</span>
          <div className="photos" style={{ marginTop: "0.5rem" }}>
            {photos.map((photo, index) => (
              <div className="photo" key={photo.id}>
                <img
                  src={photo.preview}
                  alt={`Photo ${index + 1}`}
                  width={photo.width || undefined}
                  height={photo.height || undefined}
                />
                <button
                  className="photo__remove"
                  type="button"
                  aria-label={`Remove photo ${index + 1}`}
                  disabled={buttonBusy}
                  onClick={() => {
                    setPhotos((current) => {
                      const next = current.filter((item) => item.id !== photo.id);
                      if (photo.preview.startsWith("blob:")) URL.revokeObjectURL(photo.preview);
                      return next;
                    });
                  }}
                >
                  ✕
                </button>
              </div>
            ))}
            {photos.length < MAX_PHOTOS ? (
              <label className="photo photo--add" htmlFor="letter-photos">
                Add
              </label>
            ) : null}
          </div>
          <input
            id="letter-photos"
            ref={fileRef}
            type="file"
            accept={PHOTO_FILE_ACCEPT}
            multiple
            hidden
            disabled={buttonBusy}
            onChange={(event) => void onFiles(event.target.files)}
          />
          <p className="field__hint">
            {photos.length} of {MAX_PHOTOS} photos.
            {photos.length >= MAX_PHOTOS ? " Remove one to add another." : ""}
          </p>
        </div>

        {photoError ? (
          <p className="err" role="alert">
            {photoError}
          </p>
        ) : null}
        <MutationToast pending={formBusy} ok={state?.ok} message={toastMessage} />
        <AppToast
          open={reuseToast !== null}
          message={reuseToast ?? ""}
          onDismiss={() => setReuseToast(null)}
        />
        <div className="stack stack--tight">
          <PendingSubmitButton
            className="btn btn--primary btn--block btn--lg"
            name="intent"
            value="submit"
            busy={buttonBusy}
            disabled={preparingPhotos || reuseBusy}
            pendingLabel={submitPendingLabel}
          >
            {preparingPhotos ? SUBMIT_PREPARING_PHOTOS : submitted ? SUBMIT_UPDATE : SUBMIT_AND_SEND}
          </PendingSubmitButton>
          {state?.error ? (
            <p className="err" role="alert">
              {state.error}
            </p>
          ) : null}
          <PendingSubmitButton
            className="btn btn--secondary btn--block"
            name="intent"
            value="draft"
            busy={buttonBusy}
            disabled={preparingPhotos || reuseBusy}
            pendingLabel={draftPendingLabel}
          >
            {preparingPhotos
              ? SUBMIT_PREPARING_PHOTOS
              : photos.length > 0
                ? SUBMIT_SAVE_PHOTOS
                : SUBMIT_DRAFT}
          </PendingSubmitButton>
          <p className="btn-note" role="status">
            {preparingPhotos
              ? SUBMIT_PREPARING_PHOTOS
              : busy
                ? photos.some((photo) => photo.blob)
                  ? "Working… uploading photos."
                  : "Working…"
                : reusePending === "copy"
                  ? "Working… copying letter and photos."
                  : reusePending === "submit"
                    ? "Working… copying and submitting."
                    : submitted
                      ? SUBMIT_STILL_EDITABLE
                      : SUBMIT_PHOTO_NOTE}
          </p>
        </div>
      </form>
    </div>
  );
}
