import { useEffect, useState } from 'react';
import { Bug, ShieldAlert, RefreshCw } from 'lucide-react';
import { api } from '../api';
import CopyButton from './CopyButton';

/**
 * Error-monitoring settings for one project: the DSN to paste into the SDK
 * and the list of website origins allowed to send events with it.
 */
export default function DsnPanel({ projectId }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState(null);
  const [origins, setOrigins] = useState('');
  const [repo, setRepo] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open || data) return;
    api.projects.dsn(projectId)
      .then((d) => { setData(d); setOrigins((d.allowedOrigins || []).join('\n')); setRepo(d.githubRepo || ''); })
      .catch((e) => setMsg(e.message));
  }, [open, data, projectId]);

  const save = async () => {
    setBusy(true); setMsg('');
    try {
      const list = origins.split(/[\n,]/).map((o) => o.trim()).filter(Boolean);
      const d = await api.projects.updateSettings(projectId, { allowedOrigins: list, githubRepo: repo.trim() });
      setData((prev) => ({ ...prev, dsn: d.dsn, allowedOrigins: d.project.allowedOrigins }));
      setMsg('Saved');
    } catch (e) { setMsg(e.message); }
    finally { setBusy(false); }
  };

  const rotate = async () => {
    if (!confirm('Create a new DSN? Apps using the old DSN will stop sending errors.')) return;
    try {
      const d = await api.projects.rotatePublicKey(projectId);
      setData((prev) => ({ ...prev, dsn: d.dsn, publicKey: d.publicKey }));
    } catch (e) { setMsg(e.message); }
  };

  return (
    <div className="mt-3">
      <button type="button" onClick={() => setOpen((v) => !v)} className="text-[11px] font-semibold text-teal-700 inline-flex items-center gap-1 cursor-pointer hover:underline">
        <Bug size={12} /> {open ? 'Hide' : 'Show'} error monitoring (DSN)
      </button>

      {open && (
        <div className="mt-2 p-3 rounded-lg border border-ink/15 bg-cream-50 space-y-3">
          {!data && !msg && <p className="text-xs text-ink-500">Loading…</p>}
          {data && (
            <>
              <div>
                <label className="block text-[11px] text-ink-500 font-semibold mb-1">DSN (safe to put in browser code)</label>
                <div className="flex items-center gap-2">
                  <code className="flex-1 min-w-0 truncate text-[11px] font-mono bg-cream-100 border border-ink/10 rounded px-2 py-1">{data.dsn}</code>
                  <CopyButton text={data.dsn} label="Copy DSN" />
                  <button type="button" onClick={rotate} title="Rotate the public key" className="p-1.5 rounded hover:bg-cream-200 cursor-pointer"><RefreshCw size={13} /></button>
                </div>
              </div>
              <div>
                <label className="block text-[11px] text-ink-500 font-semibold mb-1">Allowed origins (one per line, e.g. https://shop.example.com or *.example.com)</label>
                <textarea className="input font-mono text-[11px] h-20" value={origins} onChange={(e) => setOrigins(e.target.value)} placeholder="https://your-site.com" />
                {(!data.allowedOrigins || data.allowedOrigins.length === 0) && (
                  <p className="mt-1 text-[11px] text-vermilion-700 inline-flex items-center gap-1">
                    <ShieldAlert size={12} /> Any website can currently send events with this DSN. Add your site's origin.
                  </p>
                )}
              </div>
              <div>
                <label className="block text-[11px] text-ink-500 font-semibold mb-1">GitHub repo for suspect commits (optional, needs GITHUB_TOKEN on the server)</label>
                <input className="input font-mono text-[11px]" value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="owner/repo" />
              </div>
              <div className="flex items-center gap-2 justify-end">
                {msg && <span className="text-[11px] text-ink-500">{msg}</span>}
                <button type="button" disabled={busy} onClick={save} className="btn-primary text-xs disabled:opacity-60">{busy ? 'Saving…' : 'Save settings'}</button>
              </div>
            </>
          )}
          {!data && msg && <p className="text-xs text-vermilion-700">{msg}</p>}
        </div>
      )}
    </div>
  );
}
