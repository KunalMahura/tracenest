import { useCallback, useEffect, useState } from 'react';
import { Link, useOutletContext, useParams } from 'react-router-dom';
import { ArrowLeft, CheckCircle2, EyeOff, RotateCcw, MousePointerClick, Navigation, Globe, Terminal, Link2 } from 'lucide-react';
import { api } from '../api';
import { timeAgo } from '../lib/time';
import { LevelDot } from './IssuesPage';

/** One stack frame; shows the ORIGINAL source position + code when a source map resolved it. */
function Frame({ f }) {
  const o = f.original;
  return (
    <div className={`border-b border-ink/10 last:border-0 ${f.inApp ? '' : 'opacity-60'}`}>
      <div className="px-3 py-2 font-mono text-[11px] flex flex-wrap gap-x-2">
        <span className="font-bold text-ink">{(o && o.name) || f.function}</span>
        <span className="text-ink-600">{o ? `${o.source}:${o.line}:${o.column}` : `${f.file}:${f.line}:${f.column}`}</span>
        {!f.inApp && <span className="text-ink-400">(library)</span>}
        {o && <span className="text-ink-400" title={`${f.file}:${f.line}:${f.column}`}>· source-mapped</span>}
      </div>
      {o && o.lines && o.lines.length > 0 && (
        <pre className="mx-3 mb-2 text-[11px] leading-5 bg-ink text-cream-100 rounded-md overflow-x-auto py-1">
          {o.lines.map((line, idx) => {
            const n = o.firstLine + idx;
            const hit = n === o.line;
            return (
              <div key={n} className={hit ? 'bg-vermilion-600/60' : ''}>
                <span className="inline-block w-10 text-right pr-3 text-cream-400 select-none">{n}</span>{line}
              </div>
            );
          })}
        </pre>
      )}
    </div>
  );
}

const CRUMB_ICON = { 'ui.click': MousePointerClick, navigation: Navigation, fetch: Globe, xhr: Globe };

function Breadcrumbs({ crumbs }) {
  if (!crumbs || !crumbs.length) return <p className="text-xs text-ink-500 px-3 py-3">No breadcrumbs.</p>;
  return (
    <div className="divide-y divide-ink/10">
      {crumbs.map((c, i) => {
        const Icon = CRUMB_ICON[c.category] || Terminal;
        const d = c.data || {};
        const text = c.message || (d.url ? `${d.method || ''} ${d.url} → ${d.status ?? ''} (${d.durationMs ?? '?'} ms)` : d.to ? `${d.from} → ${d.to}` : JSON.stringify(d));
        return (
          <div key={i} className={`px-3 py-1.5 flex items-center gap-2 text-[11px] ${c.level === 'error' ? 'text-vermilion-700' : 'text-ink-700'}`}>
            <Icon size={12} className="shrink-0" />
            <span className="w-16 shrink-0 text-ink-500">{c.category}</span>
            <span className="font-mono truncate flex-1">{text}</span>
            <span className="text-ink-400 shrink-0">{c.timestamp ? new Date(c.timestamp).toLocaleTimeString() : ''}</span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Phase 4: backend logs that share a W3C trace id with this issue's events,
 * i.e. what the SERVER was doing during the request that failed in the browser.
 */
function RelatedLogs({ data }) {
  if (!data) return <p className="text-xs text-ink-500 px-3 py-3">Loading…</p>;
  if (!data.traceIds.length) {
    return (
      <p className="text-xs text-ink-500 px-3 py-3">
        No trace ids on these events. Set <code className="font-mono">tracePropagationTargets</code> in the browser SDK and add
        the TraceNest middleware on your backend to link frontend errors to backend logs.
      </p>
    );
  }
  if (!data.logs.length) return <p className="text-xs text-ink-500 px-3 py-3">No backend logs found for {data.traceIds.length} trace id(s) yet.</p>;
  return (
    <div className="divide-y divide-ink/10">
      {data.logs.map((l) => (
        <div key={l._id} className="px-3 py-1.5 grid grid-cols-[70px_50px_1fr_auto] gap-2 items-center text-[11px]">
          <span className="text-ink-500">{new Date(l.timestamp).toLocaleTimeString()}</span>
          <span className={l.level === 'error' ? 'badge-error' : l.level === 'warn' ? 'badge-warn' : 'badge-info'}>{l.level}</span>
          <span className="font-mono truncate text-ink" title={l.message}>{l.message}{l.durationMs != null ? ` · ${l.durationMs} ms` : ''}</span>
          <Link to={`/logs?traceId=${l.traceId}`} className="text-teal-700 font-semibold hover:underline inline-flex items-center gap-1"><Link2 size={11} />trace</Link>
        </div>
      ))}
    </div>
  );
}

function KV({ obj }) {
  const entries = Object.entries(obj || {}).filter(([, v]) => v !== undefined && v !== null && v !== '');
  if (!entries.length) return <p className="text-xs text-ink-500">—</p>;
  return (
    <dl className="grid grid-cols-[120px_1fr] gap-x-3 gap-y-1 text-[11px]">
      {entries.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-ink-500 truncate">{k}</dt>
          <dd className="font-mono text-ink break-all">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</dd>
        </div>
      ))}
    </dl>
  );
}

export default function IssueDetailPage() {
  const { project } = useOutletContext();
  const { issueId } = useParams();
  const [issue, setIssue] = useState(null);
  const [event, setEvent] = useState(null);
  const [events, setEvents] = useState([]);
  const [showAll, setShowAll] = useState(false);
  const [related, setRelated] = useState(null);
  const [err, setErr] = useState('');

  const load = useCallback(async () => {
    if (!project) return;
    try {
      const [d, e] = await Promise.all([api.issues.get(project._id, issueId), api.issues.events(project._id, issueId, 20)]);
      setIssue(d.issue); setEvent(d.latestEvent); setEvents(e.events);
      api.issues.relatedLogs(project._id, issueId).then(setRelated).catch(() => setRelated({ traceIds: [], logs: [] }));
    } catch (e) { setErr(e.message); }
  }, [project, issueId]);

  useEffect(() => { load(); }, [load]);

  const setStatus = async (status) => {
    const d = await api.issues.update(project._id, issueId, { status });
    setIssue(d.issue);
  };

  if (err) return <div className="p-8 text-sm text-vermilion-700">{err}</div>;
  if (!issue) return <div className="p-8 text-sm text-ink-500">Loading…</div>;

  const frames = (event && event.frames) || [];
  const shownFrames = showAll ? frames : frames.filter((f) => f.inApp);
  const ctx = (event && event.context) || {};

  return (
    <div className="p-6 md:p-8 space-y-5 max-w-7xl mx-auto bg-cream-200">
      <Link to="/issues" className="text-xs text-ink-500 hover:text-ink inline-flex items-center gap-1"><ArrowLeft size={13} /> All issues</Link>

      <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <LevelDot level={issue.level} />
            <h1 className="text-xl font-bold text-ink break-words">{issue.title}</h1>
          </div>
          <p className="text-xs font-mono text-ink-500 mt-1">{issue.culprit}</p>
          <div className="flex gap-2 mt-2 text-[10px] font-bold uppercase">
            <span className="px-1.5 py-0.5 rounded bg-cream-300 text-ink-700">{issue.status}</span>
            {issue.regressedAt && <span className="px-1.5 py-0.5 rounded bg-vermilion-50 text-vermilion-700 border border-vermilion-200">regressed {timeAgo(issue.regressedAt)}</span>}
          </div>
        </div>
        <div className="flex gap-2 shrink-0">
          {issue.status !== 'resolved' && <button type="button" onClick={() => setStatus('resolved')} className="btn-primary text-xs inline-flex items-center gap-1.5"><CheckCircle2 size={14} /> Resolve</button>}
          {issue.status !== 'ignored' && <button type="button" onClick={() => setStatus('ignored')} className="btn-ghost border border-ink/20 text-xs inline-flex items-center gap-1.5"><EyeOff size={14} /> Ignore</button>}
          {issue.status !== 'open' && <button type="button" onClick={() => setStatus('open')} className="btn-ghost border border-ink/20 text-xs inline-flex items-center gap-1.5"><RotateCcw size={14} /> Reopen</button>}
        </div>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
        {[
          ['Events', issue.count],
          ['Users', issue.usersAffected || 0],
          ['First seen', timeAgo(issue.firstSeen)],
          ['Last seen', timeAgo(issue.lastSeen)],
          ['First release', issue.firstRelease || '—'],
          ['Last release', issue.lastRelease || '—'],
        ].map(([k, v]) => (
          <div key={k} className="card !py-3">
            <p className="text-[10px] uppercase tracking-wide text-ink-500 font-bold">{k}</p>
            <p className="text-lg font-mono text-ink mt-0.5 truncate">{v}</p>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <div className="lg:col-span-2 space-y-5">
          <section className="card !p-0">
            <header className="px-3 py-2 border-b border-ink/10 flex items-center justify-between">
              <h2 className="text-xs font-bold text-ink uppercase tracking-wide">Stack trace</h2>
              {frames.length > 0 && (
                <button type="button" onClick={() => setShowAll((v) => !v)} className="text-[11px] text-teal-700 font-semibold cursor-pointer">
                  {showAll ? 'Only my code' : `Full stack (${frames.length})`}
                </button>
              )}
            </header>
            {shownFrames.length ? shownFrames.map((f, i) => <Frame key={i} f={f} />) : (
              <pre className="px-3 py-3 text-[11px] font-mono whitespace-pre-wrap text-ink-700">{(event && event.stack) || 'No stack trace for this event.'}</pre>
            )}
          </section>

          <section className="card !p-0">
            <header className="px-3 py-2 border-b border-ink/10 flex items-center justify-between">
              <h2 className="text-xs font-bold text-ink uppercase tracking-wide">Related backend logs (same trace)</h2>
              {related && related.traceIds.length > 0 && <span className="text-[10px] text-ink-500">{related.traceIds.length} trace id(s)</span>}
            </header>
            <RelatedLogs data={related} />
          </section>

          <section className="card !p-0">
            <header className="px-3 py-2 border-b border-ink/10"><h2 className="text-xs font-bold text-ink uppercase tracking-wide">Breadcrumbs (what happened before)</h2></header>
            <Breadcrumbs crumbs={event && event.breadcrumbs} />
          </section>
        </div>

        <div className="space-y-5">
          <section className="card space-y-2">
            <h2 className="text-xs font-bold text-ink uppercase tracking-wide">Latest event</h2>
            <KV obj={{
              'event id': event && event.eventId,
              when: event && new Date(event.timestamp).toLocaleString(),
              url: event && event.url,
              release: event && event.release,
              environment: event && event.environment,
              mechanism: event && event.mechanism,
              browser: ctx.browser && `${ctx.browser.name} ${ctx.browser.version || ''}`,
              os: ctx.os && `${ctx.os.name} ${ctx.os.version || ''}`,
              runtime: ctx.runtime && `${ctx.runtime.name} ${ctx.runtime.version || ''}`,
              'trace id': event && event.traceId,
            }} />
          </section>
          {event && event.tags && Object.keys(event.tags).length > 0 && (
            <section className="card space-y-2"><h2 className="text-xs font-bold text-ink uppercase tracking-wide">Tags</h2><KV obj={event.tags} /></section>
          )}
          {event && event.extra && (
            <section className="card space-y-2"><h2 className="text-xs font-bold text-ink uppercase tracking-wide">Extra</h2><KV obj={event.extra} /></section>
          )}
          <section className="card space-y-2">
            <h2 className="text-xs font-bold text-ink uppercase tracking-wide">Releases</h2>
            <div className="flex flex-wrap gap-1">{(issue.releases || []).map((r) => <span key={r} className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-cream-100 border border-ink/10">{r}</span>)}</div>
          </section>
          <section className="card !p-0">
            <header className="px-3 py-2 border-b border-ink/10"><h2 className="text-xs font-bold text-ink uppercase tracking-wide">Recent events</h2></header>
            {events.map((e) => (
              <div key={e.eventId} className="px-3 py-1.5 border-b border-ink/10 last:border-0 text-[11px] flex justify-between gap-2">
                <span className="font-mono truncate text-ink-700">{e.eventId.slice(0, 8)}</span>
                <span className="font-mono text-ink-500">{e.release || ''}</span>
                <span className="text-ink-500">{timeAgo(e.timestamp)}</span>
              </div>
            ))}
          </section>
        </div>
      </div>
    </div>
  );
}
