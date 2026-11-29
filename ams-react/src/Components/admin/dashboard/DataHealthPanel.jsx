import { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import api from '../../../api/axiosConfig';
import { PANEL, PANEL_HEADER, PANEL_TITLE, META, badge, btn } from '../ui/styles';
import LoadError from '../ui/LoadError';

const PAGE_NAMES = {
  '/admin-units': 'Units',
  '/admin-tenants': 'Tenants',
  '/admin-contracts': 'Contracts',
  '/admin-payments': 'Payments',
  '/admin-refunds': 'Refunds',
};

// Records that contradict each other (api/admin/data_health.php). Read only: each
// problem links to the page that handles it.
export default function DataHealthPanel() {
  const [state, setState] = useState({ status: 'loading', checks: [], jobs: [] });

  const load = useCallback(async () => {
    setState({ status: 'loading', checks: [], jobs: [] });
    try {
      const { data } = await api.get('admin/data_health.php');
      if (!data?.success || !Array.isArray(data.checks) || !Array.isArray(data.jobs)) throw new Error('Unexpected response');
      setState({ status: 'ready', checks: data.checks, jobs: data.jobs });
    } catch (error) {
      console.error('Failed to check the records', error);
      setState({ status: 'error', checks: [], jobs: [] });
    }
  }, []);

  useEffect(() => {
    const run = async () => { await load(); };
    run();
  }, [load]);

  const { status, checks, jobs } = state;
  const overdue = jobs.filter((j) => j.overdue);
  const flagged = checks.filter((c) => c.error || c.count > 0);

  return (
    <section aria-labelledby="data-health-title" className={PANEL}>
      <div className={PANEL_HEADER}>
        <h2 id="data-health-title" className={PANEL_TITLE}>Data health</h2>
        {status === 'ready' && (
          <button type="button" onClick={load} className={btn('link')}>Check again</button>
        )}
      </div>
      {status === 'loading' && <p role="status" className={`${META} m-0 px-5 py-4`}>Checking the records…</p>}
      {status === 'error' && (
        <LoadError title="Couldn't check the records" message="This is not an all-clear: the check did not run." onRetry={load} />
      )}
      {status === 'ready' && overdue.length > 0 && (
        <ul aria-label="Scheduled jobs not running" className="m-0 p-0 list-none divide-y divide-slate-100 border-b border-slate-100">
          {overdue.map((j) => (
            <li key={j.key} className="px-5 py-4">
              <p className="m-0 flex flex-wrap items-center gap-2 text-body font-semibold text-slate-800">
                {j.title}
                <span className={badge('warning')}>Not running</span>
              </p>
              <p className={`${META} m-0 mt-1`}>
                {j.last_run ? `Last ran ${new Date(j.last_run.replace(' ', 'T')).toLocaleString()}.` : 'Has never run.'}{' '}
                {j.key === 'sweep'
                  ? 'It runs on the first signed-in visit of each day, and a server schedule can run daily_sweep.php. Press Check again; if this stays, see the server error log.'
                  : `The server should run ${j.script} ${j.every}.`}
              </p>
            </li>
          ))}
        </ul>
      )}
      {status === 'ready' && flagged.length === 0 && (
        <p className="m-0 px-5 py-4 text-body text-slate-700">No problems found in {checks.length} checks.</p>
      )}
      {status === 'ready' && flagged.length > 0 && (
        <ul className="m-0 p-0 list-none divide-y divide-slate-100">
          {flagged.map((c) => (
            <li key={c.key} className="flex flex-wrap items-start justify-between gap-3 px-5 py-4">
              <div className="min-w-0 flex-1">
                <p className="m-0 flex flex-wrap items-center gap-2 text-body font-semibold text-slate-800">
                  {c.title}
                  <span className={badge(c.error ? 'danger' : 'warning')}>{c.error ? 'Check failed' : c.count}</span>
                </p>
                <p className={`${META} m-0 mt-1`}>{c.error ? 'This check could not run. See the server error log.' : c.meaning}</p>
                {c.items.length > 0 && (
                  <p className="m-0 mt-1 text-label text-slate-600 break-words">
                    {c.items.join(', ')}{c.count > c.items.length ? ` and ${c.count - c.items.length} more` : ''}
                  </p>
                )}
              </div>
              <Link to={c.path} className={btn('link')}>Open {PAGE_NAMES[c.path] || 'page'}</Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
