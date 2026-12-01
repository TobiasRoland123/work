'use client';

import React, { useId, useState, useTransition, type FormEvent } from 'react';
import { usePathname } from 'next/navigation';
import * as Dialog from '@radix-ui/react-dialog';
import { Bug, X } from 'lucide-react';
import { toast } from 'sonner';
import { reportBugAction } from '@/app/actions/bugReportActions';
import { BUG_REPORT_DESCRIPTION_MAX, BUG_REPORT_TITLE_MAX } from '@/lib/bug-report/issue';

/** Same breakpoint as the phone layout in shell.css. */
const PHONE_QUERY = '(max-width: 760px)';

/** "Report a bug" entry for the navigation's More menu. Reports become anonymous GitHub issues. */
export function BugReportButton({ onOpen }: { onOpen?: () => void }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const titleId = useId();
  const descriptionId = useId();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    startTransition(async () => {
      try {
        const result = await reportBugAction({
          title,
          description,
          pathname: pathname ?? window.location.pathname,
          device: window.matchMedia(PHONE_QUERY).matches ? 'mobile' : 'desktop',
          viewport: `${window.innerWidth}x${window.innerHeight}`,
        });
        // Keep what was typed on failure so the person can retry.
        if (!result.ok) {
          setError(result.error);
          return;
        }
        const issueUrl = result.issueUrl;
        toast('Thanks! Your bug report was sent.', {
          action: issueUrl
            ? { label: 'View', onClick: () => window.open(issueUrl, '_blank', 'noopener') }
            : undefined,
        });
        setOpen(false);
        setTitle('');
        setDescription('');
      } catch {
        setError('Could not send the report. Check your connection and try again.');
      }
    });
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        if (!value) setError(null);
      }}
    >
      <Dialog.Trigger asChild>
        <button type="button" className="office-install-app" onClick={onOpen}>
          <Bug size={21} aria-hidden="true" />
          Report a bug
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="office-dialog-overlay" />
        <Dialog.Content className="office-install-dialog office-bug-report">
          <Dialog.Title>Report a bug</Dialog.Title>
          <Dialog.Description>
            Your report becomes a public GitHub issue. It does not include your name, but anything
            you write is visible to anyone, so leave out personal details.
          </Dialog.Description>
          <form onSubmit={submit} noValidate>
            <label htmlFor={titleId}>What went wrong?</label>
            <input
              id={titleId}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              maxLength={BUG_REPORT_TITLE_MAX}
              placeholder="e.g. Week view doesn't update after setting status"
              autoComplete="off"
              required
            />
            <label htmlFor={descriptionId}>Details</label>
            <textarea
              id={descriptionId}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              maxLength={BUG_REPORT_DESCRIPTION_MAX}
              rows={6}
              placeholder="What did you do, what did you expect, and what happened instead?"
              required
            />
            <p className="office-bug-report-meta">
              The page you are on and your device type are added automatically.
            </p>
            {error && (
              <p role="alert" className="office-bug-report-error">
                {error}
              </p>
            )}
            <button type="submit" className="office-install-done" disabled={pending}>
              {pending ? 'Sending…' : 'Send report'}
            </button>
          </form>
          <Dialog.Close className="office-install-close" aria-label="Close bug report">
            <X size={20} aria-hidden="true" />
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
