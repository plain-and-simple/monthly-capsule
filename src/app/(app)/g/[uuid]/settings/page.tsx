import Link from "next/link";
import { AutoSendForm } from "@/components/auto-send-form";
import { RegenPinForm } from "@/components/regen-pin-form";
import { SettingsForm } from "@/components/settings-form";
import { SlackAwardsForm } from "@/components/slack-awards-form";
import { autoSendStatusLine } from "@/lib/auto-send";
import { closedYearMonthsFromRows, findGroupCapsule, listGroupMonthRows } from "@/lib/compile";
import { groupDisplayName } from "@/lib/copy";
import { forceCloseYearMonth } from "@/lib/cycle";
import { loadCycleEmailSentMap } from "@/lib/cycle-mail";
import { appUrl } from "@/lib/env";
import { invitePayload } from "@/lib/manage";
import { emptySlackAwards, slackAwardsMonthLabel, slackHistoryYearMonth } from "@/lib/slack-awards";
import { readSlackAwardsRow } from "@/lib/slack-awards-store";
import { requireOwner } from "@/lib/session";

export const dynamic = "force-dynamic";

export default async function SettingsPage({ params }: { params: Promise<{ uuid: string }> }) {
  const { uuid } = await params;
  const { group } = await requireOwner(uuid);
  const name = groupDisplayName(group.name);
  const months = await listGroupMonthRows(group.id);
  const closedYearMonths = closedYearMonthsFromRows(months);
  const cycleEmailSent = await loadCycleEmailSentMap(group.id);
  const draftCycle = forceCloseYearMonth(group, closedYearMonths);
  const awardsYearMonth = slackHistoryYearMonth(draftCycle);
  let awards = emptySlackAwards();
  let ownerEdited = false;
  let hidden = false;
  try {
    const row = await readSlackAwardsRow(group.id, awardsYearMonth);
    if (row) {
      awards = row.data;
      ownerEdited = row.owner_edited;
      hidden = row.hidden;
    }
  } catch {
    awards = emptySlackAwards();
  }

  const autoStatus = autoSendStatusLine(
    await Promise.all(
      months.map(async (month) => {
        if (month.status === "open" || !month.send_at) return month;
        try {
          const { capsule } = await findGroupCapsule(group.id, month.year_month, month.version);
          return { ...month, sentOrHeld: Boolean(capsule?.email_sent_at || capsule?.email_held) };
        } catch {
          return { ...month, sentOrHeld: true };
        }
      }),
    ),
    new Date(),
  );

  return (
    <main className="main">
      <div className="wrap">
        <div className="stack stack--loose">
          <div className="stack stack--tight">
            <Link href={`/g/${uuid}`} className="backlink">
              ← {name}
            </Link>
            <h1>Settings</h1>
            <p className="muted small">Only you can see this page.</p>
          </div>

          <SettingsForm
            group={group}
            closedYearMonths={closedYearMonths}
            cycleEmailSent={cycleEmailSent}
          />
          <hr className="rule" />
          <AutoSendForm
            key={`${group.auto_send_after_close === true}:${group.auto_close_after_last_submit === true}`}
            groupId={group.id}
            sendAfterClose={group.auto_send_after_close === true}
            closeAfterLast={group.auto_close_after_last_submit === true}
            status={autoStatus}
          />
          <hr className="rule" />
          <SlackAwardsForm
            key={`${awardsYearMonth}:${group.slack_awards_enabled === true}:${ownerEdited}:${hidden}:${JSON.stringify(awards)}`}
            groupId={group.id}
            yearMonth={awardsYearMonth}
            monthLabel={slackAwardsMonthLabel(awardsYearMonth)}
            enabled={group.slack_awards_enabled === true}
            ownerEdited={ownerEdited}
            hidden={hidden}
            awards={awards}
          />
          <hr className="rule" />
          <RegenPinForm
            groupId={group.id}
            shareUrl={invitePayload(appUrl(), uuid).shareUrl}
            groupName={name}
          />
        </div>
      </div>
    </main>
  );
}
