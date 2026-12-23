import { Check, Circle, FolderOpen, Terminal } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Button, Card, cx, Mark, Mono } from '../components/ui';
import { call, errorText, type SetupState } from '../lib/api';
import type { Store } from '../lib/store';

function Step({ done, optional, title, children, action }: { done: boolean; optional?: boolean; title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex items-start gap-3.5 px-5 py-4">
      <div className={cx('mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full', done ? 'bg-approved/20 text-approved' : 'text-muted')}>{done ? <Check size={13} strokeWidth={3} /> : <Circle size={16} />}</div>
      <div className="min-w-0 flex-1">
        <div className="text-[14px] font-semibold">
          {title}
          {optional && <span className="ml-2 text-[11.5px] font-medium text-muted">Optional</span>}
        </div>
        <div className="mt-0.5 text-[13px] text-muted">{children}</div>
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

/** The setup checklist. Each step shows its state and has one button. */
export function Setup({ store, onDone }: { store: Store; onDone?: () => void }) {
  const [setup, setSetup] = useState<SetupState>();
  const [error, setError] = useState<string>();
  const [copied, setCopied] = useState(false);
  const check = () => call<SetupState>('app.setup').then(setSetup, (failure) => setError(errorText(failure)));
  useEffect(() => {
    void check();
    // The user does a step in a terminal and then returns to the app, so check again on focus.
    window.addEventListener('focus', check);
    return () => window.removeEventListener('focus', check);
  }, []);

  const hasProject = store.workspaces.length > 0;
  const pick = async () => {
    setError(undefined);
    try {
      const folder = await call<string | null>('app.pickFolder');
      if (folder) await store.addProject(folder);
    } catch (failure) {
      setError(errorText(failure));
    }
  };
  const install = 'npm install -g @openai/codex';

  return (
    <div className="h-full overflow-auto">
      <div className="mx-auto max-w-2xl px-8 py-12">
        <div className="mb-8 flex items-center gap-3.5">
          <Mark size={44} className="text-accent" />
          <div>
            <div className="text-[26px] leading-tight font-semibold tracking-tight">Set up Ukiyo</div>
            <div className="text-[13.5px] text-muted">Complete these three steps. The app checks each step again when this window gets the focus.</div>
          </div>
        </div>
        <Card className="divide-y divide-line">
          <Step done={Boolean(setup?.codex)} title="Install the Codex CLI" action={!setup?.codex && <Button onClick={() => void call('app.copy', { text: install }).then(() => setCopied(true))}>{copied ? 'Copied' : 'Copy command'}</Button>}>
            {setup?.codex ? (
              <>
                Found {setup.version ?? 'Codex'} at <Mono>{setup.codex}</Mono>
              </>
            ) : (
              <>
                Ukiyo generates images with Codex. Run this command in a terminal: <Mono className="text-text">{install}</Mono>
              </>
            )}
          </Step>
          <Step done={Boolean(setup?.login)} title="Sign in to Codex" action={setup?.codex && !setup.login && <Button icon={<Terminal size={14} />} onClick={() => void call('app.terminal', { command: 'codex login' })}>Open Terminal</Button>}>
            {setup?.login ? 'You are signed in. Images use the image quota of your own account.' : 'Each person signs in with their own account, and has their own image quota. The button runs `codex login` in Terminal.'}
          </Step>
          <Step done={hasProject} title="Add a project" action={<Button variant={hasProject ? 'secondary' : 'primary'} icon={<FolderOpen size={14} />} onClick={() => void pick()}>Choose folder</Button>}>
            {hasProject ? `${store.workspaces.length} in the list. You can add more projects here.` : 'Choose a folder that contains a ukiyo.json file. Projects in its subfolders are added too.'}
          </Step>
        </Card>
        {error && <div className="selectable mt-4 rounded-[10px] border border-rejected/40 bg-rejected/10 px-3.5 py-2.5 text-[13px]">{error}</div>}
        {onDone && hasProject && (
          <div className="mt-6 flex justify-end">
            <Button variant="primary" onClick={onDone}>
              Open Ukiyo
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
