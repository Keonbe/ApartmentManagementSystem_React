import { useState } from 'react';
import api from '../../../api/axiosConfig';
import toast from '../../../utils/toast';
import askConfirm from '../../../utils/askConfirm';
import { apiErrorMessage } from '../../../utils/apiError';
import { btn } from '../ui/styles';

const formatCurrency = (n) => `₱${Number(n).toLocaleString()}`;

// Repairs for a unit whose record contradicts the tenancy (get_rooms.php
// canRelease / rateCheck). Each asks first; the server checks again.
export default function UnitRecordFix({ unit, onFixed }) {
  const [saving, setSaving] = useState(false);
  const rate = unit.rateCheck;
  if (!unit.canRelease && !rate) return null;

  const run = async (question, confirmLabel, endpoint, payload) => {
    if (saving || !(await askConfirm(question, { confirmLabel }))) return;
    setSaving(true);
    try {
      const res = await api.post(endpoint, payload);
      if (res.data?.success) toast.success(res.data.message);
      else toast.error(res.data?.message || 'Could not update the unit.');
    } catch (error) {
      toast.error(apiErrorMessage(error, 'Could not update the unit.'));
    } finally {
      await onFixed?.();
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3">
      {unit.canRelease && (
        <section aria-label="Unit has no tenant" className="rounded-card border border-amber-300 bg-amber-50 p-4 flex flex-wrap items-center justify-between gap-3">
          <p className="m-0 min-w-0 flex-1 text-label text-amber-900">
            This unit reads as {unit.status}, but no application, rent or hold is using it, so it cannot be rented.
          </p>
          <button type="button" disabled={saving} className={btn('secondary', 'sm')}
            onClick={() => run(`Mark Unit ${unit.id} as vacant? It can then be applied for and assigned again.`, 'Mark Vacant', 'release_unit.php', { roomId: unit.id })}>
            Mark Vacant…
          </button>
        </section>
      )}
      {rate && (
        <section aria-label="Check the unit rent" className="rounded-card border border-amber-300 bg-amber-50 p-4 flex flex-wrap items-center justify-between gap-3">
          <p className="m-0 min-w-0 flex-1 text-label text-amber-900">
            The unit rent ({formatCurrency(rate.rate)}) equals what the tenant pays for {rate.occupants} people. It may include the extra-person charge of {formatCurrency(rate.surcharge)}. If {formatCurrency(rate.rate)} is already the base rate, leave it.
          </p>
          <button type="button" disabled={saving} className={btn('secondary', 'sm')}
            onClick={() => run(`Change the rent of Unit ${unit.id} from ${formatCurrency(rate.rate)} to ${formatCurrency(rate.base)}? The tenant's own rent stays ${formatCurrency(rate.rate)}.`, 'Change Unit Rent', 'reset_unit_rate.php', { roomId: unit.id, rent: rate.base })}>
            Set Base Rent to {formatCurrency(rate.base)}…
          </button>
        </section>
      )}
    </div>
  );
}
