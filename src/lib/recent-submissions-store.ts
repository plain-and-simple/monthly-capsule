import "server-only";
import { MAX_PHOTOS } from "@/lib/constants";
import { groupDisplayName } from "@/lib/copy";
import {
  filterEligibleRecentSubmissions,
  isEligibleRecentSubmission,
  recentSubmissionCutoffIso,
  type RecentSubmissionCandidate,
  type RecentSubmissionOption,
  type SourcePhotoRecord,
} from "@/lib/recent-submissions";
import { createAdminClient } from "@/lib/supabase";

export type VerifiedSourceSubmission = {
  submissionId: string;
  groupId: string;
  groupName: string;
  body: string;
  submittedAt: string;
  photos: SourcePhotoRecord[];
};

/**
 * Server-only, service-role lookup strictly scoped to `accountId`.
 * Returns the member's submitted letters from other active groups for the
 * same writing month, submitted within the last 14 days, newest first.
 */
export async function listRecentSubmissionsForReuse(input: {
  accountId: string;
  targetGroupId: string;
  targetYearMonth: string;
  now?: Date;
}): Promise<RecentSubmissionOption[]> {
  if (!input.accountId || !input.targetGroupId || !input.targetYearMonth) {
    return [];
  }

  const now = input.now ?? new Date();
  const admin = createAdminClient();

  const { data: memberships, error: membersError } = await admin
    .from("members")
    .select("id, group_id, account_id, removed_at")
    .eq("account_id", input.accountId)
    .is("removed_at", null)
    .neq("group_id", input.targetGroupId);

  if (membersError || !memberships || memberships.length === 0) {
    return [];
  }

  const memberById = new Map<
    string,
    { id: string; group_id: string; account_id: string | null; removed_at: string | null }
  >();
  const otherGroupIds = new Set<string>();
  for (const row of memberships) {
    const id = row.id as string;
    const groupId = row.group_id as string;
    memberById.set(id, {
      id,
      group_id: groupId,
      account_id: (row.account_id as string | null) ?? null,
      removed_at: (row.removed_at as string | null) ?? null,
    });
    otherGroupIds.add(groupId);
  }

  const groupIds = [...otherGroupIds];
  const memberIds = [...memberById.keys()];

  const [{ data: groupRows }, { data: monthRows }] = await Promise.all([
    admin.from("groups").select("id, name").in("id", groupIds),
    admin
      .from("months")
      .select("id, group_id, year_month")
      .in("group_id", groupIds)
      .eq("year_month", input.targetYearMonth),
  ]);

  if (!monthRows || monthRows.length === 0) {
    return [];
  }

  const groupNameById = new Map<string, string>();
  for (const row of groupRows ?? []) {
    groupNameById.set(row.id as string, groupDisplayName(String(row.name ?? "")));
  }

  const monthById = new Map<string, { id: string; group_id: string; year_month: string }>();
  for (const row of monthRows) {
    monthById.set(row.id as string, {
      id: row.id as string,
      group_id: row.group_id as string,
      year_month: row.year_month as string,
    });
  }

  const cutoffIso = recentSubmissionCutoffIso(now);
  const { data: submissionRows, error: submissionsError } = await admin
    .from("submissions")
    .select("id, month_id, member_id, body, status, submitted_at")
    .in("member_id", memberIds)
    .in("month_id", [...monthById.keys()])
    .eq("status", "submitted")
    .gte("submitted_at", cutoffIso)
    .order("submitted_at", { ascending: false });

  if (submissionsError || !submissionRows || submissionRows.length === 0) {
    return [];
  }

  const submissionIds = submissionRows.map((row) => row.id as string);
  const { data: photoRows } = await admin
    .from("photos")
    .select("submission_id")
    .in("submission_id", submissionIds);

  const photoCountBySubmission = new Map<string, number>();
  for (const row of photoRows ?? []) {
    const id = row.submission_id as string;
    photoCountBySubmission.set(id, (photoCountBySubmission.get(id) ?? 0) + 1);
  }

  const candidates: RecentSubmissionCandidate[] = [];
  for (const row of submissionRows) {
    const member = memberById.get(row.member_id as string);
    const month = monthById.get(row.month_id as string);
    if (!member || !month) continue;
    if (member.group_id !== month.group_id) continue;
    const groupName = groupNameById.get(member.group_id);
    if (!groupName) continue;
    candidates.push({
      submissionId: row.id as string,
      accountId: member.account_id,
      memberRemovedAt: member.removed_at,
      groupId: member.group_id,
      groupName,
      yearMonth: month.year_month,
      status: (row.status as string | null) ?? null,
      body: String(row.body ?? ""),
      submittedAt: String(row.submitted_at ?? ""),
      photoCount: photoCountBySubmission.get(row.id as string) ?? 0,
    });
  }

  return filterEligibleRecentSubmissions(candidates, {
    accountId: input.accountId,
    targetGroupId: input.targetGroupId,
    targetYearMonth: input.targetYearMonth,
    now,
  });
}

/**
 * Re-verifies that `sourceSubmissionId` belongs to `accountId` in another
 * active group for the same writing month within the last 14 days.
 */
export async function loadVerifiedSourceSubmission(input: {
  accountId: string;
  targetGroupId: string;
  targetYearMonth: string;
  sourceSubmissionId: string;
  now?: Date;
}): Promise<VerifiedSourceSubmission | null> {
  if (
    !input.accountId ||
    !input.targetGroupId ||
    !input.targetYearMonth ||
    !input.sourceSubmissionId
  ) {
    return null;
  }

  const now = input.now ?? new Date();
  const admin = createAdminClient();

  const { data: submission } = await admin
    .from("submissions")
    .select("id, month_id, member_id, body, status, submitted_at")
    .eq("id", input.sourceSubmissionId)
    .maybeSingle();

  if (!submission) return null;

  const [{ data: member }, { data: month }] = await Promise.all([
    admin
      .from("members")
      .select("id, group_id, account_id, removed_at")
      .eq("id", submission.member_id as string)
      .maybeSingle(),
    admin
      .from("months")
      .select("id, group_id, year_month")
      .eq("id", submission.month_id as string)
      .maybeSingle(),
  ]);

  if (!member || !month) return null;
  if (member.group_id !== month.group_id) return null;

  const [{ data: group }, { data: photoRows }] = await Promise.all([
    admin
      .from("groups")
      .select("id, name")
      .eq("id", member.group_id as string)
      .maybeSingle(),
    admin
      .from("photos")
      .select("id, storage_path, width, height, bytes, sort_order, faces")
      .eq("submission_id", submission.id as string)
      .order("sort_order", { ascending: true })
      .limit(MAX_PHOTOS),
  ]);

  if (!group) return null;

  const photos: SourcePhotoRecord[] = (photoRows ?? []).map((row) => ({
    id: row.id as string,
    storage_path: row.storage_path as string,
    width: row.width as number,
    height: row.height as number,
    bytes: row.bytes as number,
    sort_order: row.sort_order as number,
    faces: row.faces ?? null,
  }));

  const candidate: RecentSubmissionCandidate = {
    submissionId: submission.id as string,
    accountId: (member.account_id as string | null) ?? null,
    memberRemovedAt: (member.removed_at as string | null) ?? null,
    groupId: member.group_id as string,
    groupName: groupDisplayName(String(group.name ?? "")),
    yearMonth: month.year_month as string,
    status: (submission.status as string | null) ?? null,
    body: String(submission.body ?? ""),
    submittedAt: String(submission.submitted_at ?? ""),
    photoCount: photos.length,
  };

  if (
    !isEligibleRecentSubmission(candidate, {
      accountId: input.accountId,
      targetGroupId: input.targetGroupId,
      targetYearMonth: input.targetYearMonth,
      now,
    })
  ) {
    return null;
  }

  return {
    submissionId: candidate.submissionId,
    groupId: candidate.groupId,
    groupName: candidate.groupName,
    body: candidate.body,
    submittedAt: candidate.submittedAt,
    photos,
  };
}
