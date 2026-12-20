import Link from "next/link";
import { SaveLoginForm } from "@/components/save-login-form";
import { SubmitForm } from "@/components/submit-form";
import { membershipHasAccount } from "@/lib/account";
import { groupDisplayName } from "@/lib/copy";
import { submitWindowCloseDay, windowClosesPhrase } from "@/lib/group-status";
import { resolveSubmitWindow } from "@/lib/cycle-store";
import { capsuleHref, normalizeMonthVersion } from "@/lib/month-version";
import { signedPhotoUrls } from "@/lib/photos";
import { listRecentSubmissionsForReuse } from "@/lib/recent-submissions-store";
import { capsuleMonthLabel } from "@/lib/schedule";
import { requireGroupMember } from "@/lib/session";
import { parseFlashError } from "@/lib/session-policy";
import { createAdminClient } from "@/lib/supabase";
import type { SubmitStatus } from "@/lib/submit";

export const dynamic = "force-dynamic";

export default async function SubmitPage({
  params,
  searchParams,
}: {
  params: Promise<{ uuid: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  const { uuid } = await params;
  const error = parseFlashError((await searchParams).error);
  const { group, member } = await requireGroupMember(uuid);
  const submitWindow = await resolveSubmitWindow(group);
  const open = submitWindow.open;
  const admin = createAdminClient();
  const yearMonth = submitWindow.yearMonth;
  const version = submitWindow.version;
  const name = groupDisplayName(group.name);

  const { data: month } =
    yearMonth && version != null
      ? await admin
          .from("months")
          .select("id")
          .eq("group_id", uuid)
          .eq("year_month", yearMonth)
          .eq("version", version)
          .maybeSingle()
      : { data: null };

  let initialBody = "";
  let initialUpdatedAt: string | null = null;
  let existingPhotos: Array<{ url: string; storagePath: string; width: number; height: number }> = [];
  let initialStatus: SubmitStatus | null = null;

  if (month) {
    const { data: submission } = await admin
      .from("submissions")
      .select("id, body, status, updated_at")
      .eq("month_id", month.id)
      .eq("member_id", member.id)
      .maybeSingle();
    if (submission) {
      initialBody = submission.body ?? "";
      initialUpdatedAt = (submission.updated_at as string | null) ?? null;
      initialStatus = ((submission.status as SubmitStatus | null) ?? "submitted") as SubmitStatus;
      const { data: photoRows } = await admin
        .from("photos")
        .select("storage_path, width, height, sort_order")
        .eq("submission_id", submission.id)
        .order("sort_order", { ascending: true });
      const urls = await signedPhotoUrls((photoRows ?? []).map((row) => row.storage_path as string));
      existingPhotos = (photoRows ?? [])
        .map((row) => {
          const url = urls.get(row.storage_path as string);
          if (!url) return null;
          return {
            url,
            storagePath: row.storage_path as string,
            width: row.width as number,
            height: row.height as number,
          };
        })
        .filter((row): row is NonNullable<typeof row> => row !== null);
    }
  }

  const [latestCompiledResult, recentSubmissions] = await Promise.all([
    admin
      .from("months")
      .select("year_month, version")
      .eq("group_id", uuid)
      .eq("status", "compiled")
      .order("year_month", { ascending: false })
      .order("version", { ascending: false })
      .limit(1)
      .maybeSingle(),
    open && membershipHasAccount(member) && member.account_id && yearMonth
      ? listRecentSubmissionsForReuse({
          accountId: member.account_id,
          targetGroupId: uuid,
          targetYearMonth: yearMonth,
        })
      : Promise.resolve([]),
  ]);

  const latestCompiled = latestCompiledResult.data;
  const latestCapsuleHref = latestCompiled
    ? capsuleHref(uuid, latestCompiled.year_month as string, normalizeMonthVersion(latestCompiled.version))
    : null;

  const title = yearMonth ? `Your ${capsuleMonthLabel(yearMonth).replace(/ \d{4}$/, "")} letter` : "Your letter";
  const compiledKeys = submitWindow.rows
    .filter((row) => row.status === "compiled")
    .map((row) => row.year_month);
  const closes = yearMonth
    ? windowClosesPhrase(yearMonth, submitWindowCloseDay(group, yearMonth, new Date(), compiledKeys))
    : "the window closes";

  return (
    <main className="main">
      <div className="wrap">
        <div className="stack stack--loose">
          <Link href={`/g/${uuid}`} className="backlink">
            ← {name}
          </Link>
          {open && !membershipHasAccount(member) ? (
            <SaveLoginForm groupId={uuid} next={`/g/${uuid}/submit`} error={error} />
          ) : (
            <SubmitForm
              groupId={uuid}
              memberId={member.id}
              yearMonth={yearMonth ?? ""}
              closed={!open}
              initialBody={initialBody}
              initialUpdatedAt={initialUpdatedAt}
              existingPhotos={existingPhotos}
              initialStatus={initialStatus}
              title={title}
              closesPhrase={closes}
              latestCapsuleHref={latestCapsuleHref}
              recentSubmissions={recentSubmissions}
            />
          )}
        </div>
      </div>
    </main>
  );
}
