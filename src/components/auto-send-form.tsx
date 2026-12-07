"use client";

import { useActionState } from "react";
import { updateAutoSend, type AutoSendState } from "@/actions/auto-send";
import { PendingSubmitButton, useInstantBusy } from "@/components/pending-submit-button";
import {
  AUTO_CLOSE_AFTER_LAST_TOGGLE,
  AUTO_SEND_AFTER_CLOSE_TOGGLE,
  AUTO_SEND_HINT,
  AUTO_SEND_SECTION,
} from "@/lib/copy";

export function AutoSendForm({
  groupId,
  sendAfterClose,
  closeAfterLast,
  status,
}: {
  groupId: string;
  sendAfterClose: boolean;
  closeAfterLast: boolean;
  status: string | null;
}) {
  const [state, action, pending] = useActionState<AutoSendState, FormData>(updateAutoSend, null);
  const { busy, markBusy } = useInstantBusy(pending);

  return (
    <section className="stack">
      <h2>{AUTO_SEND_SECTION}</h2>
      <p className="formnote">{AUTO_SEND_HINT}</p>
      {status ? <p className="small">{status}</p> : null}
      <form action={action} className="stack" onSubmit={markBusy} aria-busy={busy || undefined}>
        <input type="hidden" name="groupId" value={groupId} />
        <label className="check">
          <input type="checkbox" name="auto_send_after_close" value="1" defaultChecked={sendAfterClose} />
          <span>{AUTO_SEND_AFTER_CLOSE_TOGGLE}</span>
        </label>
        <label className="check">
          <input type="checkbox" name="auto_close_after_last_submit" value="1" defaultChecked={closeAfterLast} />
          <span>{AUTO_CLOSE_AFTER_LAST_TOGGLE}</span>
        </label>
        {state?.error ? <p className="err">{state.error}</p> : null}
        {state?.ok ? <p className="small">Saved.</p> : null}
        <div>
          <PendingSubmitButton className="btn btn--secondary" busy={busy} pendingLabel="Saving…">
            Save
          </PendingSubmitButton>
        </div>
      </form>
    </section>
  );
}
