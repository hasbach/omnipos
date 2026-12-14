import React, {useState} from 'react';
import { maintenanceClient } from '../lib/supabase';
import { useI18n } from '../intl/index';

export function TenantMaintenance({tenant,refresh}:{tenant:{email:string;global_id:string;name:string};refresh:()=>void}){
  const {lang}=useI18n();
  const l=(en:string,ar:string,fr:string)=>lang==='ar'?ar:lang==='fr'?fr:en;
  const [mode,setMode]=useState<'password'|'delete'>();
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  const admin='hsalloum60+superadmin@gmail.com';
  if(!tenant.email || ['hasbach',admin].includes(tenant.email.toLowerCase()))return null;
  const reset=l('Change password','تغيير كلمة المرور','Changer le mot de passe');
  const remove=l('Delete business','حذف المؤسسة','Supprimer l’entreprise');
  const input='rounded-lg border border-current/20 bg-transparent p-2 text-sm w-full';
  async function submit(e:React.FormEvent<HTMLFormElement>){
    e.preventDefault();
    if(busy||!mode)return;
    const form=e.currentTarget;
    const fields=new FormData(form);
    const password=String(fields.get('new')||'');
    if(mode==='password' && (password!==fields.get('repeat')||password.trim().length<12||new TextEncoder().encode(password).length>72)){
      setMessage(l('Passwords must match, at least 12 characters and at most 72 bytes.','يجب تطابق كلمتي المرور، 12 حرفًا على الأقل و72 بايت كحد أقصى.','Mots de passe identiques, 12 caractères minimum et 72 octets maximum.'));return;
    }
    if(mode==='delete' && fields.get('email')!==tenant.email){setMessage(l('Email mismatch','البريد غير مطابق','Adresse incorrecte'));return}
    setBusy(true);setMessage('');
    const client=maintenanceClient();
    try {
      const login=await client.auth.signInWithPassword({email:admin,password:String(fields.get('admin'))});
      if(login.error)throw Error(l('Administrator sign-in failed','فشل تسجيل دخول المسؤول','Échec de connexion administrateur'));
      let previous='';
      for(;;){
        const {data,error}=await client.rpc('admin_manage_business',{target_id:tenant.global_id,confirmed_email:tenant.email,
          operation:mode,new_password:mode==='password'?password:null});
        if(error)throw Error(error.message);
        if(data?.done)break;
        if(mode!=='delete'||!data?.paths?.length||data.paths[0]===previous||!data.paths.every((x:string)=>x.startsWith(tenant.global_id+'/')))
          throw Error('Storage cleanup incomplete');
        previous=data.paths[0];
        const result=await client.storage.from('store-images').remove(data.paths);
        if(result.error)throw Error(result.error.message);
      }
      setMode(undefined);
      if(mode==='delete')refresh();
      else setMessage(l('Password changed. Sign in online on each register.','تم التغيير. سجّل الدخول عبر الإنترنت على كل جهاز.','Mot de passe modifié. Reconnectez chaque caisse en ligne.'));
    }catch(error){setMessage(error instanceof Error?error.message:'Request failed')}
    finally{form.reset();await client.auth.signOut({scope:'local'}).catch(()=>{});setBusy(false)}
  }
  return <div className="mt-4 text-sm">
    <div className="flex flex-wrap gap-4 font-semibold">
      <a href={'mailto:'+encodeURIComponent(tenant.email)}>{l('Contact','تواصل','Contacter')}</a>
      <button disabled={busy} type="button" onClick={()=>{setMode('password');setMessage('')}}>{reset}</button>
      <button disabled={busy} type="button" className="text-red-500" onClick={()=>{setMode('delete');setMessage('')}}>{remove}</button>
    </div>
    {mode&&<form key={mode} className="mt-3 grid max-w-xl gap-3 rounded-xl border border-current/20 p-4" onSubmit={submit}>
      <strong>{tenant.name} · {tenant.email}</strong>
      {mode==='delete'?<>
        <p className="text-red-500">{l('Permanently removes cloud records, shared links, login and images. Image removal starts first. Offline copies and partner invoices remain. Type the exact email.',
        'حذف نهائي للسجلات السحابية والروابط والحساب والصور بدءًا بالصور. تبقى النسخ المحلية وفواتير الشركاء. اكتب البريد المطابق.',
        'Suppression définitive des images puis des données cloud, liens et accès. Copies locales et factures partenaires conservées. Saisissez l’adresse exacte.')}</p>
        <input className={input} name="email" required autoComplete="off" aria-label="Email"/>
      </>:<>
        <label>{l('New password (12+ characters)','كلمة المرور الجديدة (12 حرفًا على الأقل)','Nouveau mot de passe (12 caractères minimum)')}
          <input className={input} type="password" name="new" required minLength={12} autoComplete="new-password"/></label>
        <label>{l('Repeat password','تأكيد كلمة المرور','Confirmer le mot de passe')}
          <input className={input} type="password" name="repeat" required autoComplete="new-password"/></label>
      </>}
      <label>{l('Super admin password','كلمة مرور المسؤول الرئيسي','Mot de passe du super administrateur')}
        <input className={input} type="password" name="admin" required autoComplete="current-password"/></label>
      <div className="flex gap-5">
        <button type="button" disabled={busy} onClick={()=>{setMode(undefined);setMessage('')}}>{l('Cancel','إلغاء','Annuler')}</button>
        <button type="submit" disabled={busy} className="font-bold text-red-500">{busy?'…':mode==='delete'?remove:reset}</button>
      </div>
    </form>}
    {message&&<p role="status" className="mt-2">{message}</p>}
  </div>;
}
