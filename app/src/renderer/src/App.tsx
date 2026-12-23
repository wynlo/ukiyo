import { Clapperboard, Images, ListChecks, ListOrdered, Play, Settings2 } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Quota } from './components/Quota';
import { Banner, Button, cx, Hint, Mark } from './components/ui';
import { Active } from './lib/active';
import { appsOf, projectName, ScopeContext, type Scope, type Sort } from './lib/apps';
import { call, onEvent, type AppInfo, type AppUpdate } from './lib/api';
import { useNow, useStore } from './lib/store';
import { useJobs } from './lib/jobs';
import { Jobs } from './views/Jobs';
import { Queue } from './views/Queue';
import { Review } from './views/Review';
import { StageView, type StageTarget } from './views/StageView';
import { Targets } from './views/Targets';
import { Setup } from './views/Setup';

type View = 'queue' | 'review' | 'targets' | 'stage' | 'jobs' | 'setup';

const VIEWS: { id: View; label: string; icon: ReactNode }[] = [
  { id: 'queue', label: 'Queue', icon: <ListOrdered size={15} /> },
  { id: 'review', label: 'Review', icon: <ListChecks size={15} /> },
  { id: 'targets', label: 'Targets', icon: <Images size={15} /> },
  { id: 'stage', label: 'Stage', icon: <Clapperboard size={15} /> },
  { id: 'jobs', label: 'Jobs', icon: <Play size={15} /> },
];

export function App() {
  const store = useStore();
  const now = useNow();
  const jobs = useJobs();
  const [job, setJob] = useState<string>();
  const [staged, setStaged] = useState<StageTarget>();
  const [view, setView] = useState<View>(() => (localStorage.getItem('view') as View | null) ?? 'queue');
  useEffect(() => localStorage.setItem('view', view), [view]);
  const [update, setUpdate] = useState<AppUpdate | null>(null);
  useEffect(() => {
    void call<AppInfo>('app.info').then((info) => setUpdate(info.update));
    return onEvent(({ event, data }) => (event === 'app.update' ? setUpdate(data) : undefined));
  }, []);
  // A click in the menu bar panel or on a notification opens a view.
  useEffect(() => onEvent(({ event, data }) => (event === 'navigate' && (data.view === 'setup' || VIEWS.some((v) => v.id === data.view)) ? setView(data.view) : undefined)), []);
  // Cmd+1 to Cmd+5 change the view.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = VIEWS[Number(event.key) - 1];
      if (event.metaKey && target) {
        event.preventDefault();
        setView(target.id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const pending = store.workspaces.reduce((n, w) => n + (w.snapshot?.counts.pending ?? 0), 0);
  const first = store.ready && store.workspaces.length === 0;
  const shown: View = first ? 'setup' : view;
  // The project, the app and the list order that every view uses.
  const [scope, setScope] = useState<Scope>(() => {
    try {
      return JSON.parse(localStorage.getItem('scope') ?? '{}') as Scope;
    } catch {
      return {};
    }
  });
  useEffect(() => localStorage.setItem('scope', JSON.stringify(scope)), [scope]);
  // A project that left the list, or an app that the project no longer has, is not a scope.
  const scoped = store.workspaces.find((w) => w.config === scope.config);
  const inUse: Scope = { sort: scope.sort ?? 'recent', ...(scoped ? { config: scoped.config, ...(scope.app && (!scoped.snapshot || appsOf(scoped).some((a) => a.id === scope.app)) ? { app: scope.app } : {}) } : {}) };
  const scopeKey = `${inUse.config ?? ''}|${inUse.app ?? ''}|${inUse.sort}`;
  const shared = useMemo(() => inUse, [scopeKey]);
  // The views that were opened stay mounted. A change of view then needs no new data and no new Stage.
  const [opened, setOpened] = useState<View[]>([]);
  useEffect(() => setOpened((list) => (shown === 'setup' || list.includes(shown) ? list : [...list, shown])), [shown]);
  const body: Partial<Record<View, () => ReactNode>> = {
    queue: () => <Queue store={store} now={now} onSetup={() => setView('setup')} />,
    targets: () => <Targets store={store} jobs={jobs} onJob={setJob} onStage={(config, target) => (setStaged({ config, target }), setView('stage'))} onSetup={() => setView('setup')} />,
    review: () => <Review store={store} onSetup={() => setView('setup')} />,
    stage: () => <StageView store={store} shown={staged} onShow={setStaged} onSetup={() => setView('setup')} />,
    jobs: () => <Jobs jobs={jobs} store={store} focus={job} />,
  };

  return (
    <div className="flex h-full flex-col">
      <header className="drag flex h-[52px] shrink-0 items-center gap-1 border-b border-line bg-surface pr-4 pl-[88px]">
        <Mark size={20} className="mr-2 text-accent" />
        <nav className="flex items-center gap-0.5" aria-label="Views">
          {VIEWS.map((item, i) => (
            <Hint key={item.id} text={`${item.label} · ⌘${i + 1}`}>
              <button
                type="button"
                aria-current={shown === item.id ? 'page' : undefined}
                onClick={() => setView(item.id)}
                className={cx('no-drag flex h-8 items-center gap-1.5 rounded-[8px] px-2.5 text-[13px] font-medium transition-colors', shown === item.id ? 'bg-raised text-text' : 'text-muted hover:text-text')}
              >
                {item.icon}
                {item.label}
                {item.id === 'jobs' && jobs.running > 0 && <span className="ml-0.5 h-1.5 w-1.5 animate-pulse rounded-full bg-accent-text" />}
                {item.id === 'review' && pending > 0 && <span className="ml-0.5 rounded-full bg-pending/20 px-1.5 text-[11px] font-bold text-pending tabular-nums">{pending}</span>}
              </button>
            </Hint>
          ))}
        </nav>
        {store.workspaces.length > 0 && (
          <div className="ml-3 flex items-center gap-1.5">
            <Hint text="The project that every view shows: Queue, Targets, Review, Stage and Jobs. A project with several apps lists them. An app is the first word of the atlas group.">
              <select
                aria-label="Project"
                className="no-drag h-7 max-w-44 rounded-[8px] border border-line bg-bg px-2 text-[12.5px] font-medium"
                value={`${inUse.config ?? ''}|${inUse.app ?? ''}`}
                onChange={(e) => {
                  const [config, app] = e.target.value.split('|');
                  setScope({ sort: inUse.sort, ...(config ? { config } : {}), ...(app ? { app } : {}) });
                }}
              >
                <option value="|">All projects</option>
                {store.workspaces.map((w) => (
                  <optgroup key={w.config} label={projectName(w)}>
                    <option value={`${w.config}|`}>{appsOf(w).length ? `All of ${projectName(w)}` : projectName(w)}</option>
                    {appsOf(w).map((a) => (
                      <option key={a.id} value={`${w.config}|${a.id}`}>
                        {a.label} · {a.count}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </Hint>
            <Hint text="The order of the lists in Targets, Stage and Review. Newest first: the target with the newest generated image is first.">
              <select aria-label="Order" className="no-drag h-7 rounded-[8px] border border-line bg-bg px-2 text-[12.5px]" value={inUse.sort} onChange={(e) => setScope({ ...scope, sort: e.target.value as Sort })}>
                <option value="recent">Newest first</option>
                <option value="manifest">Manifest order</option>
              </select>
            </Hint>
          </div>
        )}
        <div className="flex-1" />
        {update && (
          <Hint text={`Version ${update.version} is on the releases page. Download it and replace the app.`}>
            <button type="button" onClick={() => void call('app.openRelease')} className="no-drag mr-3 h-6 rounded-full bg-accent/20 px-2.5 text-[11.5px] font-semibold text-accent-text hover:bg-accent/30">
              New version {update.version}
            </button>
          </Hint>
        )}
        <Quota workspaces={store.workspaces} now={now} />
        <Hint text="Setup and projects">
          <button type="button" aria-label="Setup and projects" onClick={() => setView('setup')} className={cx('no-drag ml-3 flex h-8 w-8 items-center justify-center rounded-[8px]', shown === 'setup' ? 'bg-raised text-text' : 'text-muted hover:text-text')}>
            <Settings2 size={16} />
          </button>
        </Hint>
      </header>
      {store.error && (
        <div className="px-8 pt-4">
          <Banner tone="rejected" action={<Button size="sm" onClick={() => void store.reload()}>Try again</Button>}>
            Ukiyo cannot read the projects: {store.error}
          </Banner>
        </div>
      )}
      <ScopeContext.Provider value={shared}>
      <main className="relative min-h-0 flex-1">
        {store.ready && shown === 'setup' && <Setup store={store} onDone={() => setView('queue')} />}
        {store.ready &&
          [...new Set([...opened, shown])].map((id) =>
            body[id] ? (
              <div key={id} inert={id !== shown} className={`absolute inset-0 ${id === shown ? '' : 'invisible'}`}>
                <Active.Provider value={id === shown}>{body[id]!()}</Active.Provider>
              </div>
            ) : null,
          )}
      </main>
      </ScopeContext.Provider>
    </div>
  );
}
