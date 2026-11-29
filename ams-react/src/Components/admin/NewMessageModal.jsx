import { useCallback, useEffect, useState } from 'react';
import api from '../../api/axiosConfig';
import { LIMITS } from '../../utils/validation';
import Modal from './Modal';
import LoadError from './ui/LoadError';
import { btn } from './ui/styles';

// Pick a tenant account to write to, including one who has never written
// (Messages -> New message). Archived accounts are not listed (get_users.php).
export default function NewMessageModal({ onPick, onClose }) {
  const [state, setState] = useState({ status: 'loading', users: [] });
  const [search, setSearch] = useState('');

  const load = useCallback(async () => {
    setState({ status: 'loading', users: [] });
    try {
      const { data } = await api.get('get_users.php');
      if (!data?.success || !Array.isArray(data.data)) throw new Error('Unexpected response');
      setState({ status: 'ready', users: data.data });
    } catch (error) {
      console.error('Failed to load the tenant list', error);
      setState({ status: 'error', users: [] });
    }
  }, []);

  useEffect(() => {
    const run = async () => { await load(); };
    run();
  }, [load]);

  const query = search.trim().toLocaleLowerCase();
  const matches = state.users.filter((u) => !query
    || `${u.name} ${u.email} ${u.room ? `unit ${u.room}` : ''}`.toLocaleLowerCase().includes(query));

  return (
    <Modal title="New message" onClose={onClose} overlayClassName="flex items-center justify-center bg-black/40 backdrop-blur-sm" className="bg-white rounded-card shadow-dialog w-full max-w-md mx-4 max-h-[80vh] overflow-hidden flex flex-col">
      <div className="p-5 pb-3">
        <h3 className="text-title font-bold text-slate-800 m-0 mb-3">New message</h3>
        <label htmlFor="new-message-search" className="block text-label font-medium text-slate-600 mb-1">Find a tenant by name, email or unit</label>
        <input id="new-message-search" type="search" maxLength={LIMITS.search} value={search} onChange={(e) => setSearch(e.target.value)}
          className="w-full px-3 py-2 text-body border border-solid border-slate-200 rounded-control outline-none focus:border-indigo-500 text-slate-800 bg-white" />
      </div>
      <div className="flex-1 overflow-y-auto border-t border-slate-100">
        {state.status === 'loading' && <p role="status" className="m-0 p-5 text-label text-slate-500">Loading tenants…</p>}
        {state.status === 'error' && <LoadError title="Couldn't load the tenant list" onRetry={load} />}
        {state.status === 'ready' && matches.length === 0 && <p className="m-0 p-5 text-label text-slate-500">No tenant matches.</p>}
        {matches.map((u) => (
          <button key={u.id} type="button" onClick={() => onPick(u)}
            className="w-full text-left px-5 py-3 border-0 border-b border-solid border-slate-100 bg-white hover:bg-slate-50 cursor-pointer">
            <span className="block text-body font-semibold text-slate-800">{u.name}</span>
            <span className="block text-caption text-slate-500">{u.room ? `Unit ${u.room} · ` : ''}{u.email}</span>
          </button>
        ))}
      </div>
      <div className="p-4 border-t border-slate-100 flex justify-end">
        <button type="button" onClick={onClose} className={btn('secondary', 'md')}>Cancel</button>
      </div>
    </Modal>
  );
}
