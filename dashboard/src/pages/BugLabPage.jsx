import { useEffect, useState } from 'react';
import { Link, useOutletContext } from 'react-router-dom';
import { FlaskConical, ExternalLink, Bug, Activity, Mail } from 'lucide-react';
import { api } from '../api';

/**
 * Bug Lab launcher: opens /bug-lab.html (a static page in dashboard/public)
 * wired to the selected project's DSN. Anyone with an account can see the
 * whole flow (capture → grouping → alert email → trace logs → AI) without
 * installing anything.
 */
export default function BugLabPage() {
  const { project } = useOutletContext();
  const [dsn, setDsn] = useState('');
  const [release, setRelease] = useState('demo@1.0.0');
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!project) return;
    setDsn(''); setErr('');
    api.projects.dsn(project._id).then((d) => setDsn(d.dsn)).catch((e) => setErr(e.message));
  }, [project]);

  if (!project) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-3 text-ink-500">
        <p>Create a project first, then come back to open the Bug Lab.</p>
        <Link to="/projects" className="btn-primary">Create a project</Link>
      </div>
    );
  }

  const url = dsn ? `/bug-lab.html?dsn=${encodeURIComponent(dsn)}&release=${encodeURIComponent(release)}` : '';

  return (
    <div className="p-6 md:p-8 space-y-6 max-w-4xl mx-auto bg-cream-200">
      <div>
        <h1 className="font-serif text-[44px] leading-none tracking-tight text-ink inline-flex items-center gap-3"><FlaskConical size={34} /> Bug Lab</h1>
        <p className="text-sm text-ink-600 mt-2">
          A demo shop page with real bugs, already connected to <b>{project.name}</b>. Click its buttons and watch
          the bugs arrive here. No SDK or npm install needed.
        </p>
      </div>

      <div className="card space-y-4">
        <div className="grid md:grid-cols-[1fr_auto] gap-3 items-end">
          <div>
            <label className="block text-xs text-ink-500 mb-1 font-semibold">Release name (change it to show release comparison)</label>
            <input className="input font-mono" value={release} onChange={(e) => setRelease(e.target.value)} />
          </div>
          <a href={url || undefined} target="_blank" rel="noreferrer"
            className={`btn-primary inline-flex items-center gap-2 justify-center ${url ? '' : 'pointer-events-none opacity-50'}`}>
            Open Bug Lab <ExternalLink size={14} />
          </a>
        </div>
        {err && <p className="text-xs text-vermilion-700">{err}</p>}
        <p className="text-[11px] text-ink-500 font-mono break-all">{dsn ? `Reports to: ${dsn}` : 'Loading DSN…'}</p>
      </div>

      <div className="card space-y-3">
        <h2 className="text-xs font-bold uppercase tracking-wide text-ink">Demo script (about 3 minutes)</h2>
        <ol className="list-decimal pl-5 space-y-2 text-sm text-ink-800">
          <li><b>Open Bug Lab</b> (new tab) and click <i>Throw TypeError</i>, <i>Pay ₹499</i>, <i>Apply coupon</i> and <i>Throw ×3</i>.</li>
          <li>Come back to <Link to="/issues" className="text-teal-700 font-semibold">Issues</Link>: each bug is one issue; "Order N not found" shows <b>count 3</b> (grouping).</li>
          <li>Open the <b>HTTP 502</b> issue: stack trace, breadcrumbs (the clicks before the bug) and <b>Related backend logs</b> from the same request (trace id).</li>
          <li>Show <Link to="/alerts" className="text-teal-700 font-semibold">Alerts → Delivery log</Link> and the <b>"New issue" email</b> in the inbox of the account you signed up with.</li>
          <li>Click <b>Resolve</b> on an issue, then trigger the same bug again: it comes back as <b>REGRESSED</b>.</li>
          <li>Change the release to <code>demo@1.1.0</code>, reopen the Bug Lab, crash it a few times, then compare both in <Link to="/releases" className="text-teal-700 font-semibold">Releases</Link>.</li>
          <li>Optional: <b>Analyze with AI</b> on an issue (needs the AI key on the server).</li>
        </ol>
      </div>

      <div className="grid md:grid-cols-3 gap-3 text-xs text-ink-700">
        <div className="card space-y-1"><p className="font-bold inline-flex items-center gap-1"><Bug size={13} /> Your own website</p><p>Add 2 script lines with this project's DSN (Projects → Show error monitoring) and add the site to Allowed origins.</p></div>
        <div className="card space-y-1"><p className="font-bold inline-flex items-center gap-1"><Activity size={13} /> Any website, no code</p><p><Link to="/uptime" className="text-teal-700 font-semibold">Uptime</Link> can watch any public URL (e.g. your college site) for downtime and slowness.</p></div>
        <div className="card space-y-1"><p className="font-bold inline-flex items-center gap-1"><Mail size={13} /> Alert emails</p><p>Sent to the email you signed up with, plus any extra addresses on the alert rule.</p></div>
      </div>
    </div>
  );
}
