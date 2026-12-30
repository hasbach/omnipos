import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Delete, Loader2 } from 'lucide-react';
import { useI18n } from '../../intl/index';
import { userRoleLabel } from '../../lib/format';
import { monitorApi, type MonitorUser } from '../../lib/monitorApi';

/** After the business sign-in: pick your name and type your PIN, the same as on the desktop app. */
export default function StaffLogin({ users, notice, onSignedIn }: { users: MonitorUser[]; notice?: string; onSignedIn: (token: string) => void }) {
  const { t } = useI18n();
  const [user, setUser] = useState<MonitorUser | null>(null);
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);

  const digit = (d: string) => { if (!sending.current) { setPin((p) => (p.length < 4 ? p + d : p)); setError(''); } };
  const back = () => { if (!sending.current) { setPin((p) => p.slice(0, -1)); setError(''); } };
  const leave = () => { setUser(null); setPin(''); setError(''); };

  useEffect(() => {
    if (pin.length !== 4 || !user || sending.current) return;
    sending.current = true;
    setBusy(true);
    monitorApi.login(user.id, pin).then((r) => {
      if (r.token) { onSignedIn(r.token); return; }
      setPin('');
      if (r.error === 'locked') {
        const minutes = Math.max(1, Math.ceil((Date.parse(r.until || '') - Date.now()) / 60000) || 1);
        setError(t('mon_pin_locked', 'Too many wrong PINs. Try again in {n} min.').replace('{n}', String(minutes)));
      } else if (r.error === 'pin') setError(t('mon_pin_wrong', 'Wrong PIN. {n} tries left.').replace('{n}', String(r.left ?? '')));
      else setError(t('mon_user_disabled', 'This user can no longer sign in. Ask your manager.'));
    }).catch(() => { setPin(''); setError(t('web_network_error', 'Network error connecting to cloud')); })
      .finally(() => { sending.current = false; setBusy(false); });
  }, [pin, user]);

  useEffect(() => {
    if (!user) return;
    const onKey = (e: KeyboardEvent) => {
      if (/^[0-9]$/.test(e.key)) digit(e.key); else if (e.key === 'Backspace') back(); else if (e.key === 'Escape') leave(); else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [user]);

  if (!user) return (
    <div className="mx-auto w-full max-w-3xl space-y-5 py-2 sm:py-8">
      <div className="space-y-1 text-center">
        <h2 className="text-2xl font-bold">{t('mon_who', 'Who is working?')}</h2>
        <p className="text-sm text-text-2">{t('mon_who_hint', 'Choose your name, then type the same PIN you use on the register.')}</p>
      </div>
      {notice && <p role="status" className="rounded-xl bg-accent-soft p-3 text-center text-sm font-medium text-accent">{notice}</p>}
      {users.length === 0 && <p className="rounded-xl border border-app-border bg-app-surface p-6 text-center text-sm">{t('mon_no_users', 'No users yet. Add them in the desktop app under Settings, Users, and let it sync.')}</p>}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
        {users.map((u) => (
          <button key={u.id} type="button" onClick={() => setUser(u)}
            className="flex min-h-20 min-w-0 items-center gap-3 rounded-2xl border border-app-border bg-app-surface p-4 text-start transition-colors hover:border-app-ink cursor-pointer">
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-app-ink text-lg font-bold text-app-bg">{u.name.charAt(0).toUpperCase()}</span>
            <span className="min-w-0"><span className="block truncate font-bold">{u.name}</span>
              <span className="block truncate text-xs text-text-3">{userRoleLabel(u.role, t)}</span></span>
          </button>
        ))}
      </div>
    </div>
  );

  const key = 'flex h-16 items-center justify-center rounded-2xl border border-app-border bg-app-surface text-2xl font-bold transition-colors hover:border-app-ink active:scale-95 cursor-pointer disabled:opacity-50';
  return (
    <div className="mx-auto flex w-full max-w-xs flex-col items-center gap-5 py-2 sm:py-8">
      <div className="text-center">
        <p className="text-sm text-text-2">{t('pos_enter_pin_for', 'Enter PIN for')}</p>
        <h2 className="text-2xl font-bold">{user.name}</h2>
      </div>
      <div className="flex h-6 items-center gap-4" role="status" aria-label={`${pin.length} / 4`}>
        {busy ? <Loader2 className="animate-spin" /> : [0, 1, 2, 3].map((i) => (
          <span key={i} className={`h-4 w-4 rounded-full border-2 border-app-ink ${i < pin.length ? 'bg-app-ink' : ''}`} />))}
      </div>
      <p role="alert" className="min-h-5 text-center text-sm font-medium text-danger">{error}</p>
      <div dir="ltr" className="grid w-full grid-cols-3 gap-3">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((n) => <button key={n} type="button" disabled={busy} className={key} onClick={() => digit(n)}>{n}</button>)}
        <button type="button" className={key} onClick={leave} aria-label={t('mon_other_user', 'Choose another user')}><ArrowLeft size={22} /></button>
        <button type="button" disabled={busy} className={key} onClick={() => digit('0')}>0</button>
        <button type="button" disabled={busy} className={key} onClick={back} aria-label={t('mon_delete_digit', 'Delete')}><Delete size={22} /></button>
      </div>
    </div>
  );
}
