import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  RECENT_SUBMISSION_MAX_AGE_MS,
  filterEligibleRecentSubmissions,
  formatSubmissionPreview,
  isEligibleRecentSubmission,
  isWithinRecentSubmissionWindow,
  runReuseSubmissionCommit,
  storagePathExtension,
  targetRequiresReplaceConfirmation,
  type RecentSubmissionCandidate,
  type ReuseCommitDeps,
  type SourcePhotoRecord,
} from "./recent-submissions";
import type { StoredPhotoRef, SubmitPhotoRow } from "./submit";

const here = dirname(fileURLToPath(import.meta.url));

function makeCandidate(overrides: Partial<RecentSubmissionCandidate> = {}): RecentSubmissionCandidate {
  return {
    submissionId: "sub-source-1",
    accountId: "acct-1",
    memberRemovedAt: null,
    groupId: "grp-source-1",
    groupName: "Group Alpha",
    yearMonth: "2026-12",
    status: "submitted",
    body: "Sample monthly update from Group Alpha.",
    submittedAt: "2026-12-03T18:00:00.000Z",
    photoCount: 2,
    ...overrides,
  };
}

function makeSourcePhotos(): SourcePhotoRecord[] {
  return [
    {
      id: "src-photo-2",
      storage_path: "grp-source-1/month-src/sub-source-1/aaaa1111-1.webp",
      width: 1200,
      height: 900,
      bytes: 180_000,
      sort_order: 1,
      faces: [{ x: 0.2, y: 0.15, w: 0.3, h: 0.4 }],
    },
    {
      id: "src-photo-1",
      storage_path: "grp-source-1/month-src/sub-source-1/bbbb2222-0.jpg",
      width: 1600,
      height: 1200,
      bytes: 210_000,
      sort_order: 0,
      faces: null,
    },
  ];
}

function makeDeps(overrides: Partial<ReuseCommitDeps> = {}) {
  const events: string[] = [];
  let nonceCount = 0;
  const copiedPairs: Array<{ from: string; to: string }> = [];
  const insertedRows: SubmitPhotoRow[] = [];
  const cleanedUpObjects: string[] = [];
  const rolledBackPaths: string[] = [];
  const deletedDropped: StoredPhotoRef[] = [];
  const deletedCreatedSubmissions: string[] = [];
  const updatedPatches: Array<{ submissionId: string; status: string; body: string; submitted_at?: string }> = [];

  const deps: ReuseCommitDeps = {
    createInitialTargetSubmission: vi.fn(async () => {
      events.push("create_target");
      return { id: "sub-target-new" };
    }),
    deleteCreatedTargetSubmission: vi.fn(async (id) => {
      events.push("delete_created_target");
      deletedCreatedSubmissions.push(id);
    }),
    copyPhoto: vi.fn(async (from, to) => {
      events.push(`copy:${copiedPairs.length}`);
      copiedPairs.push({ from, to });
      return { error: null };
    }),
    insertPhotoRows: vi.fn(async (rows) => {
      events.push("insert_photos");
      insertedRows.push(...rows);
      return { error: null };
    }),
    updateTargetSubmission: vi.fn(async ({ submissionId, patch }) => {
      events.push(`update_submission:${patch.status}`);
      updatedPatches.push({
        submissionId,
        status: patch.status,
        body: patch.body,
        submitted_at: patch.submitted_at,
      });
      return { error: null };
    }),
    deleteDroppedPhotos: vi.fn(async (dropped) => {
      events.push("delete_dropped");
      deletedDropped.push(...dropped);
    }),
    cleanupCopiedObjects: vi.fn(async (paths) => {
      events.push("cleanup_copied");
      cleanedUpObjects.push(...paths);
    }),
    rollbackCopiedPhotos: vi.fn(async (paths) => {
      events.push("rollback_copied");
      rolledBackPaths.push(...paths);
    }),
    makeNonce: () => `nonce00${++nonceCount}`,
    logPhotoFailure: vi.fn(),
    ...overrides,
  };

  return {
    deps,
    events,
    copiedPairs,
    insertedRows,
    cleanedUpObjects,
    rolledBackPaths,
    deletedDropped,
    deletedCreatedSubmissions,
    updatedPatches,
  };
}

describe("recent submissions eligibility and filtering", () => {
  const now = new Date("2026-12-10T12:00:00.000Z");

  it("enforces strict account isolation and active membership", () => {
    const otherAccount = makeCandidate({ accountId: "acct-2" });
    const unlinked = makeCandidate({ accountId: null });
    const removed = makeCandidate({ memberRemovedAt: "2026-12-04T00:00:00.000Z" });
    const valid = makeCandidate();

    const input = {
      accountId: "acct-1",
      targetGroupId: "grp-target",
      targetYearMonth: "2026-12",
      now,
    };

    expect(isEligibleRecentSubmission(otherAccount, input)).toBe(false);
    expect(isEligibleRecentSubmission(unlinked, input)).toBe(false);
    expect(isEligibleRecentSubmission(removed, input)).toBe(false);
    expect(isEligibleRecentSubmission(valid, input)).toBe(true);
  });

  it("filters by same writing month, 14-day window, other group, and submitted status", () => {
    const exact14DaysAgo = new Date(now.getTime() - RECENT_SUBMISSION_MAX_AGE_MS).toISOString();
    const justOver14DaysAgo = new Date(now.getTime() - RECENT_SUBMISSION_MAX_AGE_MS - 1).toISOString();

    expect(isWithinRecentSubmissionWindow(exact14DaysAgo, now)).toBe(true);
    expect(isWithinRecentSubmissionWindow(justOver14DaysAgo, now)).toBe(false);
    expect(isWithinRecentSubmissionWindow("not-a-date", now)).toBe(false);

    const candidates: RecentSubmissionCandidate[] = [
      makeCandidate({
        submissionId: "sub-older",
        groupId: "grp-a",
        groupName: "Group Alpha",
        submittedAt: exact14DaysAgo,
        body: "Older eligible letter",
        photoCount: 1,
      }),
      makeCandidate({
        submissionId: "sub-newest",
        groupId: "grp-b",
        groupName: "Group Beta",
        submittedAt: "2026-12-09T10:00:00.000Z",
        body: "Newest   eligible\nletter",
        photoCount: 0,
      }),
      makeCandidate({
        submissionId: "sub-expired",
        groupId: "grp-c",
        groupName: "Group Gamma",
        submittedAt: justOver14DaysAgo,
      }),
      makeCandidate({
        submissionId: "sub-wrong-month",
        groupId: "grp-d",
        groupName: "Group Delta",
        yearMonth: "2026-11",
        submittedAt: "2026-12-08T10:00:00.000Z",
      }),
      makeCandidate({
        submissionId: "sub-same-group",
        groupId: "grp-target",
        groupName: "Target Group",
        submittedAt: "2026-12-09T11:00:00.000Z",
      }),
      makeCandidate({
        submissionId: "sub-draft",
        groupId: "grp-e",
        groupName: "Group Epsilon",
        status: "draft",
        submittedAt: "2026-12-09T11:00:00.000Z",
      }),
      makeCandidate({
        submissionId: "sub-other-user",
        accountId: "acct-999",
        groupId: "grp-f",
        groupName: "Group Zeta",
        submittedAt: "2026-12-09T11:00:00.000Z",
      }),
    ];

    const results = filterEligibleRecentSubmissions(candidates, {
      accountId: "acct-1",
      targetGroupId: "grp-target",
      targetYearMonth: "2026-12",
      now,
    });

    expect(results).toEqual([
      {
        submissionId: "sub-newest",
        groupId: "grp-b",
        groupName: "Group Beta",
        submittedAt: "2026-12-09T10:00:00.000Z",
        preview: "Newest eligible letter",
        photoCount: 0,
      },
      {
        submissionId: "sub-older",
        groupId: "grp-a",
        groupName: "Group Alpha",
        submittedAt: exact14DaysAgo,
        preview: "Older eligible letter",
        photoCount: 1,
      },
    ]);
  });

  it("keeps the newest submission per source group when a group has multiple editions", () => {
    const results = filterEligibleRecentSubmissions(
      [
        makeCandidate({
          submissionId: "sub-v1",
          groupId: "grp-a",
          groupName: "Group Alpha",
          submittedAt: "2026-12-02T10:00:00.000Z",
          body: "Version 1",
        }),
        makeCandidate({
          submissionId: "sub-v2",
          groupId: "grp-a",
          groupName: "Group Alpha",
          submittedAt: "2026-12-05T10:00:00.000Z",
          body: "Version 2",
        }),
      ],
      {
        accountId: "acct-1",
        targetGroupId: "grp-target",
        targetYearMonth: "2026-12",
        now,
      },
    );

    expect(results).toHaveLength(1);
    expect(results[0]?.submissionId).toBe("sub-v2");
    expect(results[0]?.preview).toBe("Version 2");
  });

  it("formats previews and extracts safe storage extensions", () => {
    expect(formatSubmissionPreview("   ")).toBe("");
    expect(formatSubmissionPreview("Hello   world\nfrom here", 12)).toBe("Hello world…");
    expect(storagePathExtension("g/m/s/abc-0.webp")).toBe("webp");
    expect(storagePathExtension("g/m/s/abc-1.JPG")).toBe("jpg");
    expect(storagePathExtension("g/m/s/noext")).toBe("jpg");
  });
});

describe("runReuseSubmissionCommit photo duplication, cleanup, and overwrite guards", () => {
  const now = "2026-12-10T12:00:00.000Z";

  it("blocks overwriting an existing draft or submitted letter without confirmation", async () => {
    expect(targetRequiresReplaceConfirmation(null, 0)).toBe(false);
    expect(targetRequiresReplaceConfirmation({ status: "draft", body: "   " }, 0)).toBe(false);
    expect(targetRequiresReplaceConfirmation({ status: "draft", body: "Draft text" }, 0)).toBe(true);
    expect(targetRequiresReplaceConfirmation({ status: "draft", body: "" }, 1)).toBe(true);
    expect(targetRequiresReplaceConfirmation({ status: "submitted", body: "" }, 0)).toBe(true);

    const harness = makeDeps();
    const res = await runReuseSubmissionCommit({
      mode: "copy",
      confirmReplace: false,
      targetGroupId: "grp-target",
      targetMonthId: "month-target",
      now,
      sourceBody: "Copied letter",
      sourcePhotos: makeSourcePhotos(),
      existing: { id: "sub-existing", status: "submitted", body: "Original submitted letter" },
      existingPhotos: [{ id: "old-p1", storage_path: "grp-target/month-target/sub-existing/old-0.jpg" }],
      deps: harness.deps,
    });

    expect(res).toEqual({
      error: "Confirm before replacing your current letter.",
      needsConfirm: true,
    });
    expect(harness.events).toEqual([]);
  });

  it("duplicates photos into isolated target paths preserving order, size, and face boxes", async () => {
    const harness = makeDeps();
    const res = await runReuseSubmissionCommit({
      mode: "submit",
      confirmReplace: false,
      targetGroupId: "grp-target",
      targetMonthId: "month-target",
      now,
      sourceBody: "Hello everyone",
      sourcePhotos: makeSourcePhotos(),
      existing: null,
      existingPhotos: [],
      deps: harness.deps,
    });

    expect(res).toMatchObject({
      ok: true,
      status: "submitted",
      submissionId: "sub-target-new",
    });

    expect(harness.copiedPairs).toEqual([
      {
        from: "grp-source-1/month-src/sub-source-1/bbbb2222-0.jpg",
        to: "grp-target/month-target/sub-target-new/nonce001-0.jpg",
      },
      {
        from: "grp-source-1/month-src/sub-source-1/aaaa1111-1.webp",
        to: "grp-target/month-target/sub-target-new/nonce002-1.webp",
      },
    ]);

    expect(harness.insertedRows).toEqual([
      {
        submission_id: "sub-target-new",
        storage_path: "grp-target/month-target/sub-target-new/nonce001-0.jpg",
        width: 1600,
        height: 1200,
        bytes: 210_000,
        sort_order: 0,
        faces: null,
      },
      {
        submission_id: "sub-target-new",
        storage_path: "grp-target/month-target/sub-target-new/nonce002-1.webp",
        width: 1200,
        height: 900,
        bytes: 180_000,
        sort_order: 1,
        faces: [{ x: 0.2, y: 0.15, w: 0.3, h: 0.4 }],
      },
    ]);

    // Never share storage paths across submissions.
    for (const pair of harness.copiedPairs) {
      expect(pair.to).not.toBe(pair.from);
      expect(pair.to.startsWith("grp-target/month-target/sub-target-new/")).toBe(true);
    }

    expect(harness.updatedPatches).toEqual([
      {
        submissionId: "sub-target-new",
        status: "submitted",
        body: "Hello everyone",
        submitted_at: now,
      },
    ]);
  });

  it("deletes replaced target photos only after the new submission update succeeds", async () => {
    const existingPhotos: StoredPhotoRef[] = [
      { id: "old-p1", storage_path: "grp-target/month-target/sub-existing/old-0.jpg" },
    ];
    const harness = makeDeps();

    const res = await runReuseSubmissionCommit({
      mode: "copy",
      confirmReplace: true,
      targetGroupId: "grp-target",
      targetMonthId: "month-target",
      now,
      sourceBody: "Copied draft text",
      sourcePhotos: makeSourcePhotos(),
      existing: { id: "sub-existing", status: "submitted", body: "Earlier submitted text" },
      existingPhotos,
      deps: harness.deps,
    });

    expect(res).toMatchObject({ ok: true, status: "draft", submissionId: "sub-existing" });
    expect(harness.events).toEqual([
      "copy:0",
      "copy:1",
      "insert_photos",
      "update_submission:draft",
      "delete_dropped",
    ]);
    expect(harness.deletedDropped).toEqual(existingPhotos);
  });

  it("cleans up only newly copied objects on partial copy failure without touching source or existing target", async () => {
    const existingPhotos: StoredPhotoRef[] = [
      { id: "old-p1", storage_path: "grp-target/month-target/sub-existing/old-0.jpg" },
    ];
    let calls = 0;
    const harness = makeDeps({
      copyPhoto: vi.fn(async (_from, _to) => {
        calls += 1;
        if (calls === 2) return { error: { name: "StorageError" } };
        return { error: null };
      }),
    });

    const res = await runReuseSubmissionCommit({
      mode: "submit",
      confirmReplace: true,
      targetGroupId: "grp-target",
      targetMonthId: "month-target",
      now,
      sourceBody: "Copied text",
      sourcePhotos: makeSourcePhotos(),
      existing: { id: "sub-existing", status: "submitted", body: "Protected submitted letter" },
      existingPhotos,
      deps: harness.deps,
    });

    expect(res).toEqual({ error: "Could not copy photos." });
    expect(harness.cleanedUpObjects).toEqual([
      "grp-target/month-target/sub-existing/nonce001-0.jpg",
    ]);
    expect(harness.deletedDropped).toEqual([]);
    expect(harness.updatedPatches).toEqual([]);
    expect(harness.deletedCreatedSubmissions).toEqual([]);
  });

  it("cleans up newly created target row and copied objects when insert fails on a fresh target", async () => {
    const harness = makeDeps({
      insertPhotoRows: vi.fn(async () => ({ error: { name: "PostgrestError" } })),
    });

    const res = await runReuseSubmissionCommit({
      mode: "copy",
      confirmReplace: false,
      targetGroupId: "grp-target",
      targetMonthId: "month-target",
      now,
      sourceBody: "Copied text",
      sourcePhotos: makeSourcePhotos(),
      existing: null,
      existingPhotos: [],
      deps: harness.deps,
    });

    expect(res).toEqual({ error: "Could not save photos." });
    expect(harness.cleanedUpObjects).toEqual([
      "grp-target/month-target/sub-target-new/nonce001-0.jpg",
      "grp-target/month-target/sub-target-new/nonce002-1.webp",
    ]);
    expect(harness.deletedCreatedSubmissions).toEqual(["sub-target-new"]);
    expect(harness.deletedDropped).toEqual([]);
  });

  it("rolls back only newly copied photos when final submission update fails", async () => {
    const existingPhotos: StoredPhotoRef[] = [
      { id: "old-p1", storage_path: "grp-target/month-target/sub-existing/old-0.jpg" },
    ];
    const harness = makeDeps({
      updateTargetSubmission: vi.fn(async () => ({ error: "Could not save." })),
    });

    const res = await runReuseSubmissionCommit({
      mode: "submit",
      confirmReplace: true,
      targetGroupId: "grp-target",
      targetMonthId: "month-target",
      now,
      sourceBody: "Copied text",
      sourcePhotos: makeSourcePhotos(),
      existing: { id: "sub-existing", status: "submitted", body: "Protected submitted letter" },
      existingPhotos,
      deps: harness.deps,
    });

    expect(res).toEqual({ error: "Could not save." });
    expect(harness.rolledBackPaths).toEqual([
      "grp-target/month-target/sub-existing/nonce001-0.jpg",
      "grp-target/month-target/sub-existing/nonce002-1.webp",
    ]);
    expect(harness.deletedDropped).toEqual([]);
    expect(harness.deletedCreatedSubmissions).toEqual([]);
  });
});

describe("server-only and action security invariants", () => {
  it("keeps recent-submissions-store server-only and scoped by account_id", () => {
    const source = readFileSync(resolve(here, "./recent-submissions-store.ts"), "utf8");
    expect(source).toContain('import "server-only"');
    expect(source).toContain('.eq("account_id", input.accountId)');
    expect(source).toContain('.is("removed_at", null)');
    expect(source).toContain('.neq("group_id", input.targetGroupId)');
  });

  it("re-verifies source ownership and triggers refreshAutoClose in reuseSubmission", () => {
    const source = readFileSync(resolve(here, "../actions/submit.ts"), "utf8");
    expect(source).toContain("loadVerifiedSourceSubmission");
    expect(source).toContain("runReuseSubmissionCommit");
    expect(source).toContain("refreshAutoClose(groupId)");
    expect(source).toContain("admin.storage.from(PHOTO_BUCKET).copy(fromPath, toPath)");
  });
});
