import { SupplyChain } from './SupplyChain';
import { BusinessAccount } from './BusinessAccount';
import { TradeOrders } from './TradeOrders';
import { PrivateCatalog } from './PrivateCatalog';
import React, { useState } from 'react';
import { Button, Card, CardBody, CardHeader, Field, Input, Select, useConfirm } from '../../components/ui';
import { useI18n } from '../../intl/index';
import { api } from '../../lib/api';

export type Connection = {
  id: string; revision: number; name: string; selling: boolean; party: string | null;
  state: 'pending' | 'active' | 'closed' | 'rejected';
  level: string; credit: number; minimum: number; days: number;
};
export type Directory = {
  code: string | null; connections: Connection[];
  parties: { global_id: string; name: string; type: string }[];
};
type Action = 'list' | 'join' | 'request' | 'approve' | 'reject' | 'close' | 'link';

export function BusinessConnections({ store, resale, initial }: { store?: string; resale?: boolean; initial?:Directory }) {
  const { t } = useI18n();
  const label = (key: string) => t('b2b_' + key);
  const confirm = useConfirm();
  const [data, setData] = useState<Directory>(initial);
  React.useEffect(()=>{ if(initial) setData(initial); },[initial]);
  const [generation, reload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [code, setCode] = useState('');

  async function run(cmd: Action, row?: Connection, values: Record<string,string> = {}) {
    if (busy) return;
    if (row && !(await confirm({
      title: label(cmd === 'close' && row.state === 'pending' ? 'cancel' : cmd),
      description: row.name + ' · ' + (cmd === 'link'
        ? data?.parties.find(p => p.global_id === values.party)?.name : label('verify')),
      confirmLabel: label(cmd === 'close' && row.state === 'pending' ? 'cancel' : cmd),
      variant: cmd === 'reject' || cmd === 'close' ? 'danger' : 'primary',
    }))) return;
    setBusy(true);
    setError('');
    try {
      const payload = row ? { id: row.id, revision: row.revision, ...values } : values;
      setData(await api.post<Directory>('/api/commerce/connections', { cmd, payload }));
      window.dispatchEvent(new Event('trading-change'));
      reload(n => n + 1);
      if (cmd === 'request') setCode('');
    } catch (e: any) {
      setError(e.code?.startsWith('B2B_') ? e.code.slice(4) : 'offline');
    } finally { setBusy(false); }
  }

  return <Card>
    <CardHeader><h3 className="text-sm font-semibold text-text-2">{label('title')}</h3></CardHeader>
    <CardBody>
      <fieldset disabled={busy} className="flex min-w-0 flex-col items-start gap-3 text-sm">
        <p className="text-text-3">{label('intro')}</p>
        <Button variant="secondary" onClick={() => run('list')}>{label(data ? 'refresh' : 'open')}</Button>
        {error && <p role="alert" className="text-danger">{label(error)}</p>}
        {data && !data.code && <Button onClick={() => run('join')}>{label('join')}</Button>}
        {data?.code && <>
          <p>{label('share')} <bdi className="select-all break-all font-mono">{data.code}</bdi></p>
          <form className="flex w-full flex-wrap items-end gap-2" onSubmit={e => {
            e.preventDefault();
            run('request', undefined, { code: code.trim() });
          }}>
            <Field className="grow" label={label('code')}>
              <Input dir="ltr" required value={code} onChange={e => setCode(e.target.value)} maxLength={40} />
            </Field>
            <Button type="submit" disabled={!code.trim()}>{label('request')}</Button>
          </form>
          <p className="text-xs text-text-3">{label('verify')}</p>
          <SupplyChain key={generation} rows={data.connections} store={resale?store:undefined}>{row => {
            const kind = row.selling ? 'customer' : 'supplier';
            const parties = data.parties.filter(p => p.type === kind);
            const linked = parties.find(p => p.global_id === row.party);
            return <section className="grid w-full gap-3 border-t border-line pt-3">
              <h4 className="font-semibold">{label(row.selling ? 'selling' : 'buying')} · <bdi>{row.name}</bdi> · {label(row.state)}</h4>
              {row.state === 'pending' && row.selling && <form className="grid gap-2 sm:grid-cols-2"
                onSubmit={e => {
                  e.preventDefault();
                  const form = new FormData(e.currentTarget);
                  run('approve', row, { level: String(form.get('level')), days: String(form.get('days')),
                    minimum: String(form.get('minimum')), credit: String(form.get('credit')) });
                }}>
                <Field label={label('level')}>
                  <Select name="level" defaultValue="wholesale" options={['retail','wholesale','super_wholesale'].map(value => ({ value, label: label(value) }))} />
                </Field>
                {(['minimum','credit','days'] as const).map(k => <Field key={k} label={label(k)}>
                  <Input name={k} type="number" required min={0} max={k === 'days' ? 365 : 999999999999.99}
                    step={k === 'days' ? 1 : 0.01} defaultValue="0" />
                </Field>)}
                <Button type="submit">{label('approve')}</Button>
                <Button type="button" variant="secondary" onClick={() => run('reject',row)}>{label('reject')}</Button>
              </form>}
              {row.state === 'closed' && <TradeOrders row={row}/>}
              {row.state === 'active' && <>
                <dl className="grid gap-2 sm:grid-cols-2">
                  {(['level','minimum','credit','days'] as const).map(k => <div key={k}>
                    <dt className="text-xs text-text-3">{label(k)}</dt>
                    <dd>{k === 'level' ? label(row.level) : row[k]}</dd>
                  </div>)}
                </dl>
                <PrivateCatalog key={store} row={row} store={store} onRevision={revision => {
                  setData(prev => prev && ({ ...prev, connections: prev.connections.map(r =>
                    r.id === row.id && r.revision === row.revision ? { ...r, revision } : r) }));
                }} />
                {row.party && !linked && <p>{label('missing')}</p>}
                <form className="flex flex-wrap items-end gap-2" onSubmit={e => {
                  e.preventDefault();
                  const party = new FormData(e.currentTarget).get('party');
                  if (party && party !== row.party) run('link',row,{ party: String(party) });
                }}>
                  <Field label={label(kind)} className="grow">
                    <Select name="party" required defaultValue={linked?.global_id ?? ''} options={[
                      {value:'',label:label('choose')},
                      ...parties.map(p => ({value:p.global_id,label:p.name + ' · ' + p.global_id.slice(-6)})),
                    ]} />
                  </Field>
                  <Button type="submit">{label('link')}</Button>
                </form>
              </>}
              {(row.state === 'active' || row.state === 'closed') && <BusinessAccount row={row} parties={parties}/>}
              {(row.state === 'active' || (row.state === 'pending' && !row.selling)) &&
                <div><Button variant="secondary" onClick={() => run('close',row)}>{label(row.state === 'active' ? 'close' : 'cancel')}</Button></div>}
            </section>;
          }}</SupplyChain>
        </>}
      </fieldset>
    </CardBody>
  </Card>;
}
