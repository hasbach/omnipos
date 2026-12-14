import React from 'react';
import { useI18n } from '../intl/index';
import { formatMoney } from '../lib/format';

export type Figures = {
  day:string; sales:number; purchases:number; refunds:number; count:number;
  credit:number; cash:number; inflow:number; outflow:number;
  staff:{name:string;cash:number;credit:number;total:number}[];
  accounts:{name:string;kind:string;balance_usd:number}[];
};
const money=(n:number)=>formatMoney(n,{code:'USD',symbol:'$'});
export function MonitorFigures({data,updated,failed}:{data?:Figures;updated?:string;failed:boolean}){
  const {lang}=useI18n();
  const l=(en:string,ar:string,fr:string)=>lang==='ar'?ar:lang==='fr'?fr:en;
  const cash=l('Cash','نقدي','Espèces'),credit=l('Credit','آجل','Crédit');
  const sales=l('Sales','المبيعات','Ventes');
  const warning=l('Figures unavailable or stale. Check the register sync and version.','البيانات قديمة أو غير متاحة. تحقق من المزامنة والإصدار.','Données absentes ou anciennes. Vérifiez la synchronisation et la version.');
  if(!data)return <p role="status">{failed?warning:'…'}</p>;
  const metrics=[
    [sales+' ('+data.count+')',data.sales],[cash,data.cash],[credit,data.credit],
    [l('Other tenders','وسائل أخرى','Autres moyens'),Math.max(0,data.sales-data.cash-data.credit)],
    [l('Purchases','المشتريات','Achats'),data.purchases],[l('Refunds','المرتجعات','Retours'),data.refunds],
    [l('Cash flow in','تدفق داخل','Entrées'),data.inflow],[l('Cash flow out','تدفق خارج','Sorties'),data.outflow]
  ] as const;
  return <section className="space-y-3">
    {(failed || (updated && Date.now()-Date.parse(updated)>420000))&&<p role="alert" className="text-amber-600">{warning}</p>}
    <div className="flex flex-wrap justify-between gap-2 text-sm font-semibold">
      <span>{l('Register day','يوم الصندوق','Journée de caisse')} · {data.day} · USD</span>
      {updated&&<time>{new Date(updated).toLocaleString(lang)}</time>}
    </div>
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">{metrics.map(([label,value])=>
      <div key={label} className="rounded-2xl border border-current/10 p-4">
        <div className="text-xs opacity-70">{label}</div><div className="text-xl font-bold tabular-nums" dir="ltr">{money(value)}</div>
      </div>)}</div>
    <div className="grid gap-3 lg:grid-cols-2">
      <div className="rounded-2xl border border-current/10 p-4 overflow-auto">
        <h3 className="font-semibold mb-3">{l('Sales by user','المبيعات حسب المستخدم','Ventes par utilisateur')} ({data.staff.length})</h3>
        <table className="w-full text-sm tabular-nums text-end"><thead><tr><th/><th>{cash}</th><th>{credit}</th><th>{sales}</th></tr></thead>
        <tbody>{data.staff.map((p,i)=><tr key={i} className="border-t border-current/10"><td className="py-2 text-start">{p.name}</td>
          {[p.cash,p.credit,p.total].map((v,j)=><td key={j} dir="ltr">{money(v)}</td>)}</tr>)}</tbody></table>
      </div>
      <div className="rounded-2xl border border-current/10 p-4">
        <h3 className="font-semibold mb-3">{l('Expected balances','الأرصدة المتوقعة','Soldes attendus')}</h3>

        {!data.accounts.length&&<p>{l('Update the register for expected balances.','حدّث الجهاز لإظهار الأرصدة المتوقعة.','Mettez à jour la caisse pour les soldes attendus.')}</p>}
        {data.accounts.map((a,i)=><div key={i} className="flex justify-between border-t border-current/10 py-2 text-sm">
          <span>{a.name} · {a.kind==='drawer'?l('Drawer','الصندوق','Caisse'):a.kind==='savings'?l('Savings','المدخرات','Épargne'):l('Bank','البنك','Banque')}</span>
          <strong dir="ltr">{money(a.balance_usd)}</strong></div>)}
      </div>
    </div>
  </section>;
}
