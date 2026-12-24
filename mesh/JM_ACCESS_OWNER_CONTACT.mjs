import crypto from 'node:crypto';
const deny=()=>null;
// Cloudflare Access is an independent, existing owner identity provider.
// It may participate only as a mapped, read-only Authuser, never as server admin.
export function createOwnerAccess(opts={}) {
 const {issuer,audience,email,subject,authuserId,allowLink=false}=opts;
 if(!issuer||!audience||!email||((!subject||!authuserId)&&!allowLink)||(Boolean(subject)!==Boolean(authuserId)))return null;
 const u=new URL(issuer);
 if(u.protocol!=='https:'||!u.hostname.endsWith('.cloudflareaccess.com')||u.origin!==issuer||u.username||u.password)throw Error('Invalid pinned Access issuer');
 let keys=null,until=0;
 const load=opts.loadKeys|| (async()=>{const r=await fetch(issuer+'/cdn-cgi/access/certs',{redirect:'error',signal:AbortSignal.timeout(4000)});if(!r.ok)throw Error('Access keys unavailable');const j=await r.json();return j.keys;});
 const readAllowed=(method,path)=>method==='GET'&&(path==='/mesh/v1/dashboard'||/^\/mesh\/v1\/workspaces\/[A-Za-z0-9_-]+$/.test(path));
 const verify=async(q)=>{
  if(q.headers.authorization)return deny();
  const t=q.headers['cf-access-jwt-assertion'];if(typeof t!=='string'||t.length>8192)return deny();
  try{
   const bits=t.split('.');if(bits.length!==3||bits.some(s=>!s||!/^[A-Za-z0-9_-]+$/.test(s)))return deny();
   const h=JSON.parse(Buffer.from(bits[0],'base64url')),p=JSON.parse(Buffer.from(bits[1],'base64url')),now=Math.floor(Date.now()/1000);
   if(h.alg!=='RS256'||typeof h.kid!=='string'||!h.kid||h.kid.length>128||p.iss!==issuer||!Array.isArray(p.aud)||!p.aud.includes(audience)||p.type!=='app'||!Number.isInteger(p.exp)||p.exp<=now||(p.nbf!==undefined&&(!Number.isInteger(p.nbf)||p.nbf>now))||(p.iat!==undefined&&(!Number.isInteger(p.iat)||p.iat>now+30))||typeof p.sub!=='string'||!p.sub||p.sub.length>256||(subject&&p.sub!==subject)||typeof p.email!=='string'||p.email.toLowerCase()!==email.toLowerCase())return deny();
   if(!keys||Date.now()>=until){keys=await load();if(!Array.isArray(keys))throw Error('Invalid public keyset');until=Date.now()+60000;}
   const k=keys.filter(k=>k.kid===h.kid&&k.kty==='RSA'&&(!k.alg||k.alg==='RS256')&&(!k.use||k.use==='sig'));if(k.length!==1)return deny();
   const pub=crypto.createPublicKey({key:k[0],format:'jwk'});if(pub.asymmetricKeyType!=='rsa'||(pub.asymmetricKeyDetails?.modulusLength||0)<2048)return deny();
   return crypto.verify('RSA-SHA256',Buffer.from(bits[0]+'.'+bits[1]),pub,Buffer.from(bits[2],'base64url'))?{issuer,subject:p.sub}:deny();
  }catch{return deny();}
 };
 const read=async(q,path,binding)=>{
  if(!readAllowed(q.method,path))return deny();
  const claim=await verify(q);if(!claim)return deny();
  if(subject&&authuserId)return authuserId;
  return binding?.state==='active'&&binding.issuer===claim.issuer&&binding.subject===claim.subject?binding.authuserId:deny();
 };
 read.verifyLink=async(q,path)=>{
  if(!allowLink||subject||authuserId||q.method!=='POST'||q.headers.origin!=='https://rukquss.com'||!['/mesh/v1/auth/owner-link','/mesh/v1/auth/owner-unlink'].includes(path))return deny();
  return verify(q);
 };
 return read;
}
export const ownerAccessFromEnv=()=>createOwnerAccess({issuer:process.env.JM_ACCESS_OWNER_ISSUER,audience:process.env.JM_ACCESS_OWNER_AUDIENCE,email:process.env.JM_ACCESS_OWNER_EMAIL,subject:process.env.JM_ACCESS_OWNER_SUBJECT,authuserId:process.env.JM_ACCESS_OWNER_AUTHUSER_ID,allowLink:process.env.JM_ACCESS_OWNER_ALLOW_LINK==='yes'});
