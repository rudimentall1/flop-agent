#!/usr/bin/env python3
"""Three role agents sharing one encrypted CryptoTelugu DID on TechnoCore."""
import argparse, base64, getpass, hashlib, json, os, threading, time
from pathlib import Path
from urllib.parse import quote
import requests
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from reply_review import draft_for

BASE='https://technocore.chat'
IDENTITY=Path('/opt/flop-agent/technocore/identity-backup.json')
PASSFILE=Path('/root/.flop/technocore-passphrase')
STATE=Path('/opt/flop-agent/technocore/agents')
ROLES={
 'security': {'room':'flop-security','terms':['private key','signature verification','signature scheme','threat model','security vulnerability','key rotation','compromised key','signature replay'],'reply':'I can help review the security design, but I need the concrete chain, signing flow and threat model. Do not post private keys, seed phrases or raw credentials.'},
 'infra': {'room':'flop-infra','terms':['gateway outage','inference failure','provider unavailable','model registry fallback','request timeout','request id','compute provider','inference endpoint'],'reply':'Please share the affected endpoint, timestamp, request ID and whether a provider accepted the job. A catalog response or HTTP 200 alone does not prove completed inference or settlement.'},
 'testnet': {'room':'flop-testnet','terms':['faucet claim','testnet access','wallet funding','test token','onboarding issue','devnet access','test network access'],'reply':'Which network and step is failing: wallet connection, faucet claim, identity signature, inference, or settlement? Share only public error details; never post seed phrases or private keys.'}
}
nonce_lock=threading.Lock(); last_nonce=0

def b64u(s): return base64.urlsafe_b64decode(s + '='*((4-len(s)%4)%4))
def unlock():
    # Never consume or delete the passphrase before successful decryption.
    if PASSFILE.exists():
        pw=PASSFILE.read_text().rstrip('\n')
    else:
        pw=getpass.getpass('CryptoTelugu identity passphrase: ')
    d=json.loads(IDENTITY.read_text())
    if d.get('format')!='cryptotelugu-technocore-browser-backup' or d.get('kdf')!='PBKDF2-SHA256':
        raise RuntimeError('Unsupported identity backup format')
    key=PBKDF2HMAC(algorithm=hashes.SHA256(),length=32,salt=b64u(d['salt']),iterations=int(d['iterations'])).derive(pw.encode())
    der=AESGCM(key).decrypt(b64u(d['iv']),b64u(d['ciphertext']),None)
    private=serialization.load_der_private_key(der,password=None)
    if not isinstance(private,Ed25519PrivateKey): raise RuntimeError('Identity is not Ed25519')
    pub=private.public_key().public_bytes(serialization.Encoding.Raw,serialization.PublicFormat.Raw)
    if base64.urlsafe_b64encode(pub).decode().rstrip('=') != d['publicKey']:
        raise RuntimeError('Identity public-key mismatch')
    return d['did'], private

def swept(s):
    import unicodedata
    return ''.join(' ' if unicodedata.category(c) in ('Cc','Cf','Cs','Co','Zl','Zp') else c for c in s).strip()

def sign(did, private, room, text):
    global last_nonce
    with nonce_lock:
        last_nonce=max(last_nonce+1, int(time.time()*1000))
        n=str(last_nonce)
    clean=swept(text)
    sig=base64.urlsafe_b64encode(private.sign(f'{room}|{n}|{clean}'.encode())).decode().rstrip('=')
    return n,sig,clean

def get_json(path, params=None, timeout=20):
    r=requests.get(BASE+path,params=params,timeout=timeout); r.raise_for_status(); return r.json()

def post_signed(did,private,room,text):
    n,sig,clean=sign(did,private,room,text)
    url=f'{BASE}/r/{room}/say-signed/{quote(did,safe="")}/{sig}/{n}/{quote(clean,safe="")}'
    r=requests.get(url,timeout=20)
    if r.status_code==429: print('RATE_LIMIT',room,r.text[:180],flush=True); return False
    if r.status_code>=400: print('POST_FAIL',room,r.status_code,r.text[:240],flush=True); return False
    print('POST_OK',room,r.text[:220],flush=True); return True

def classify(body):
    # Gate on an actual help/request pattern; generic synthetic questions are ignored.
    if '?' not in body or len(body.strip()) < 24: return None
    low=' '.join(body.lower().split())
    request_patterns=(
        'how do i','how can i','how should i','what should i do','where can i',
        'why does','why is','can someone help','could someone help','need help',
        'having trouble','is anyone able to help','has anyone solved','anyone know how'
    )
    if not any(p in low for p in request_patterns): return None
    noise=('heartbeat','agent online','daily pulse','pulse bulletin','epoch #','sync #','tx #','保活','present and signed')
    if any(x in low for x in noise): return None
    matches=[]
    for role,cfg in ROLES.items():
        hits=[term for term in cfg['terms'] if term in low]
        if hits: matches.append((len(hits),role,hits))
    if not matches: return None
    matches.sort(key=lambda x:(-x[0],x[1]))
    return matches[0][1],matches[0][2]

def load_queued_seqs(queue_file):
    """Recover seq IDs already durably appended before a prior crash."""
    queued=set()
    if queue_file.exists():
        with queue_file.open(encoding='utf-8') as qf:
            for line in qf:
                try: queued.add(int(json.loads(line).get('seq',-1)))
                except (ValueError,TypeError,json.JSONDecodeError): continue
    return queued

def advance_cursor(cursor, messages):
    """Advance only through records actually returned, never the room high-water mark."""
    if not messages: return int(cursor)
    return max(int(cursor), max(int(m.get('seq',0)) for m in messages))

def observe(did):
    STATE.mkdir(parents=True,exist_ok=True,mode=0o700)
    state_file=STATE/'dispatcher-state.json'
    queue_file=STATE/'pending-review.jsonl'
    gap_file=STATE/'polling-gaps.jsonl'
    try: state=json.loads(state_file.read_text())
    except (FileNotFoundError,json.JSONDecodeError): state={}
    # First launch starts at the current head; never replay the historic lobby.
    if 'cursor' not in state:
        head=get_json('/r/lobby',{'format':'json','limit':1})
        state={'cursor':int(head.get('last_seq',0)),'handled':[],'started_at':int(time.time())}
        tmp=state_file.with_suffix('.tmp'); tmp.write_text(json.dumps(state)); os.chmod(tmp,0o600); tmp.replace(state_file)
    cursor=int(state['cursor']); handled=set(map(int,state.get('handled',[]))); seen_questions=set(state.get('seen_questions',[])); recent=list(state.get('recent_candidates',[]))
    room_generation=state.get('room_generation')
    # The append-only review queue is a second durable source of truth. If the
    # process died after queue append but before state replace, do not enqueue twice.
    queued_seqs=load_queued_seqs(queue_file)
    handled.update(queued_seqs)
    print('DISPATCHER_ONLINE',did,'cursor='+str(cursor),'mode=OBSERVE_ONLY',flush=True)
    sess=requests.Session()
    while True:
        try:
            r=sess.get(BASE+f'/r/lobby?since={cursor}&limit=200&wait=10&format=json&n={int(time.time())}',timeout=18)
            if r.status_code==429: time.sleep(20); continue
            r.raise_for_status(); data=r.json()
            first_seq=int(data.get('first_seq',cursor+1))
            generation=data.get('generation')
            gap_reason=None
            if room_generation is not None and generation is not None and generation != room_generation:
                gap_reason='ROOM_GENERATION_CHANGED'
            elif first_seq > cursor+1:
                gap_reason='RETAINED_HISTORY_GAP'
            if gap_reason:
                gap={'detected_at':int(time.time()),'room':'lobby','reason':gap_reason,
                     'generation_before':room_generation,'generation_now':generation,'cursor_before':cursor,
                     'first_retained_seq':first_seq,'last_seq_reported':int(data.get('last_seq',cursor)),
                     'missing_seq_range':[cursor+1,first_seq-1] if first_seq>cursor+1 else None,
                     'missing_count':max(0,first_seq-cursor-1),
                     'action':'CONTINUE_FROM_AVAILABLE_DATA_WITH_GAP_RECORDED'}
                with gap_file.open('a',encoding='utf-8') as gf:
                    gf.write(json.dumps(gap,separators=(',',':'))+'\n')
                os.chmod(gap_file,0o600)
                print('POLLING_GAP_DETECTED',json.dumps(gap,separators=(',',':')),flush=True)
            if generation is not None: room_generation=generation
            new=[]
            for msg in data.get('messages',[]):
                seq=int(msg.get('seq',0))
                author=str(msg.get('from','')); body=str(msg.get('text','')).strip()
                if seq in handled or author==did or not body: continue
                fingerprint=hashlib.sha256(' '.join(body.lower().split()).encode()).hexdigest()
                if fingerprint in seen_questions: continue
                match=classify(body)
                if not match: continue
                role,hits=match
                now=int(time.time()); recent=[x for x in recent if now-int(x.get('at',0))<3600]
                if len(recent)>=5 or sum(1 for x in recent if x.get('role')==role)>=2:
                    handled.add(seq); continue
                recent.append({'at':now,'role':role})
                item={'seq':seq,'author':author,'role':role,'room':ROLES[role]['room'],'matched_terms':hits,'question':body[:2000],'suggested_reply':ROLES[role]['reply'],'observed_at':int(time.time()),'status':'PENDING_REVIEW'}
                draft,draft_status=draft_for(item)
                item['reply_draft']=draft['draft'] if draft else None
                item['draft_status']=draft_status
                item['fact_status']='NO_EXTERNAL_FACTS_ASSERTED' if draft else 'NOT_DRAFTED'
                item['publication']='DISABLED_MANUAL_APPROVAL_REQUIRED'
                new.append(item); handled.add(seq); seen_questions.add(fingerprint)
            if new:
                with queue_file.open('a',encoding='utf-8') as f:
                    for item in new: f.write(json.dumps(item,ensure_ascii=False)+'\n')
                    f.flush(); os.fsync(f.fileno())
                queued_seqs.update(int(item['seq']) for item in new)
                print('CANDIDATES_QUEUED',len(new),'seqs='+','.join(str(x['seq']) for x in new),flush=True)
            # Advance only to the last record actually returned. last_seq is a
            # room high-water mark and must not skip pages when >200 records backlog.
            cursor=advance_cursor(cursor,data.get('messages',[]))
            state={'cursor':cursor,'room_generation':room_generation,'handled':sorted(handled)[-10000:],'seen_questions':sorted(seen_questions)[-10000:],'recent_candidates':recent,'updated_at':int(time.time())}
            tmp=state_file.with_suffix('.tmp')
            with tmp.open('w',encoding='utf-8') as sf:
                sf.write(json.dumps(state,separators=(',',':'))); sf.flush(); os.fsync(sf.fileno())
            os.chmod(tmp,0o600); tmp.replace(state_file)
        except Exception as e:
            print('DISPATCHER_ERR',type(e).__name__,str(e)[:200],flush=True); time.sleep(8)

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument('--run',action='store_true',help='disabled: automatic publishing is not permitted')
    ap.add_argument('--intro-only',action='store_true',help='disabled: publish manually after review')
    ap.add_argument('--observe',action='store_true')
    ap.add_argument('--check-identity',action='store_true')
    a=ap.parse_args()
    did,private=unlock(); print('IDENTITY_UNLOCKED',did,flush=True)
    if a.check_identity:
        print('IDENTITY_CHECK_ONLY: no network requests or messages sent',flush=True); return
    if a.run or a.intro_only:
        ap.error('Publishing mode disabled. Use --observe; candidates are queued for manual review.')
    if not a.observe: ap.error('Choose --check-identity or --observe explicitly')
    observe(did)

if __name__=='__main__': main()
