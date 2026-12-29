import crypto from 'node:crypto';
const MAX=900000;
export class ContactDurability {
  constructor({query,namespace,key,validate}) {
    if(!/^[a-zA-Z0-9_.:-]{1,80}$/.test(namespace)||!Buffer.isBuffer(key)||key.length!==32)throw Error('durability configuration invalid');
    this.validate=validate||null;this.query=query;this.namespace=namespace;this.key=key;this.rev=0;this.failed=false;this.pending=Promise.resolve();
  }
  seal(value,rev) {
    const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',this.key,iv);
    cipher.setAAD(Buffer.from('JM.Cloud.Contact/1:'+this.namespace+':'+rev));
    const raw=Buffer.from(JSON.stringify(value));if(raw.length>MAX/1.4)throw Error('durability snapshot too large');
    const data=Buffer.concat([cipher.update(raw),cipher.final()]);
    return JSON.stringify({v:1,iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:data.toString('base64')});
  }
  unseal(text,rev) {
    if(typeof text!=='string'||text.length>MAX)throw Error('invalid durable snapshot');
    const e=JSON.parse(text);if(e.v!==1)throw Error('invalid snapshot version');
    const d=crypto.createDecipheriv('aes-256-gcm',this.key,Buffer.from(e.iv,'base64'));
    d.setAAD(Buffer.from('JM.Cloud.Contact/1:'+this.namespace+':'+rev));d.setAuthTag(Buffer.from(e.tag,'base64'));
    const v=JSON.parse(Buffer.concat([d.update(Buffer.from(e.data,'base64')),d.final()]));
    if(this.validate){if(!this.validate(v))throw Error('snapshot schema invalid');return v;}
    if(v?.db?.version!==5||typeof v.db.spaces!=='object'||v.db.spaces===null||typeof v.pem!=='string')throw Error('snapshot schema invalid');
    crypto.createPrivateKey(v.pem);return v;
  }
  async open({bootstrap=false}={}) {
    await this.query('CREATE TABLE IF NOT EXISTS jm_contact_snapshot_v1 (slot TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision>0), envelope TEXT NOT NULL)',[]);
    const r=await this.query('SELECT revision,envelope FROM jm_contact_snapshot_v1 WHERE slot=?',[this.namespace]);
    if(r.results.length===0){if(!bootstrap)throw Error('durable state absent; owner bootstrap required');return null}
    if(r.results.length!==1||!Number.isSafeInteger(r.results[0].revision)||r.results[0].revision<1)throw Error('invalid durable revision');
    this.rev=r.results[0].revision;return this.unseal(r.results[0].envelope,this.rev);
  }
  save(value) {
    if(this.failed)return;
    let snapshot;try{snapshot=JSON.parse(JSON.stringify(value))}catch{this.failed=true;return}
    this.pending=this.pending.then(async()=>{
      if(this.failed)throw Error('durability unavailable');
      const next=this.rev+1,envelope=this.seal(snapshot,next);
      const r=this.rev===0?
        await this.query('INSERT INTO jm_contact_snapshot_v1(slot,revision,envelope) VALUES(?,?,?) ON CONFLICT(slot) DO NOTHING',[this.namespace,next,envelope]):
        await this.query('UPDATE jm_contact_snapshot_v1 SET revision=?,envelope=? WHERE slot=? AND revision=?',[next,envelope,this.namespace,this.rev]);
      if(r.meta?.changes!==1)throw Error('durable revision conflict');
      this.rev=next;
    }).catch(()=>{this.failed=true});
  }
  async flush(){await this.pending;if(this.failed)throw Error('durability unavailable')}
}
export function fromEnvironment(env=process.env,{namespace='jm-cloud-contact-v05',validate}={}) {
  const mode=env.JM_CLOUD_DURABILITY||'file';
  if(mode==='file')return null;
  if(mode==='d1-bridge'){const key=env.JM_CLOUD_STATE_KEY;if(!/^[0-9a-f]{64}$/.test(key||''))throw Error('durability state key invalid');return new ContactDurability({query:bridgeQuery(env,namespace),namespace,key:Buffer.from(key,'hex'),validate});}
  if(mode!=='d1')throw Error('unsupported durability mode');
  const {JM_CLOUD_D1_ACCOUNT:a,JM_CLOUD_D1_DATABASE:d,JM_CLOUD_D1_API_TOKEN:token,JM_CLOUD_STATE_KEY:key}=env;
  if(!/^[0-9a-f]{32}$/.test(a||'')||!/^[0-9a-f-]{36}$/.test(d||'')||!token||!/^[0-9a-f]{64}$/.test(key||''))throw Error('durability credentials absent or invalid');
  const endpoint='https://api.cloudflare.com/client/v4/accounts/'+a+'/d1/database/'+d+'/query';
  const query=async(sql,params)=>{
    const r=await fetch(endpoint,{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({sql,params:params.map(String)}),signal:AbortSignal.timeout(8000)});
    if(!r.ok)throw Error('durable provider request failed');
    const j=await r.json();if(j.success!==true||!Array.isArray(j.result)||j.result.length!==1||j.result[0].success!==true)throw Error('durable provider rejected query');
    return j.result[0];
  };
  return new ContactDurability({query,namespace,key:Buffer.from(key,'hex'),validate});
}


export function bridgeQuery(env,namespace){
  const URL='https://jmisjustme-estate.pages.dev/api/owner/cloud-durability';
  const key=env.JM_CLOUD_D1_BRIDGE_KEY, endpoint=env.JM_CLOUD_D1_BRIDGE_URL;
  if(endpoint!==URL || !/^[a-fA-F0-9]{64}$/.test(key||'') || !['jm-cloud-contact-v05','jm-service-mesh-v02','jm-game-live-v03'].includes(namespace))throw Error('durable bridge configuration invalid');
  return async(sql,params)=>{
    let payload;
    if(sql==='CREATE TABLE IF NOT EXISTS jm_contact_snapshot_v1 (slot TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision>0), envelope TEXT NOT NULL)'&&params.length===0)payload={op:'init',slot:namespace};
    else if(sql==='SELECT revision,envelope FROM jm_contact_snapshot_v1 WHERE slot=?'&&params.length===1&&params[0]===namespace)payload={op:'get',slot:namespace};
    else if(sql==='INSERT INTO jm_contact_snapshot_v1(slot,revision,envelope) VALUES(?,?,?) ON CONFLICT(slot) DO NOTHING'&&params.length===3&&params[0]===namespace)payload={op:'insert',slot:namespace,revision:params[1],envelope:params[2]};
    else if(sql==='UPDATE jm_contact_snapshot_v1 SET revision=?,envelope=? WHERE slot=? AND revision=?'&&params.length===4&&params[2]===namespace)payload={op:'update',slot:namespace,revision:params[0],envelope:params[1],expected:params[3]};
    else throw Error('unsupported durability operation');
    const body=JSON.stringify(payload),time=String(Math.floor(Date.now()/1000)),nonce=crypto.randomBytes(16).toString('hex');
    const signature=crypto.createHmac('sha256',Buffer.from(key,'hex')).update('JM.Cloud.Durability.Bridge/1\n'+time+'\n'+nonce+'\n'+body).digest('hex');
    const r=await fetch(endpoint,{method:'POST',redirect:'error',headers:{'content-type':'application/json','x-jm-durable-time':time,'x-jm-durable-nonce':nonce,'x-jm-durable-signature':signature},body,signal:AbortSignal.timeout(8000)});
    if(!r.ok)throw Error('durable bridge contact failed');
    const j=await r.json();if(j.ok!==true||!Array.isArray(j.result?.results)||!Number.isInteger(j.result?.meta?.changes))throw Error('invalid durability bridge result');
    return j.result;
  }
}
