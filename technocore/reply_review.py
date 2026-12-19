#!/usr/bin/env python3
"""Prepare conservative, human-reviewed reply drafts. Never publishes."""
import argparse, json, os, re, sys, time
from pathlib import Path

ROOT=Path('/opt/flop-agent/technocore/agents')
QUEUE=ROOT/'pending-review.jsonl'
DRAFTS=ROOT/'reply-drafts.jsonl'


def draft_for(item):
    role=item.get('role')
    q=' '.join(str(item.get('question','')).split())
    low=q.lower()
    if not q or len(q)<24 or '?' not in q:
        return None, 'REJECT_INCOMPLETE_QUESTION'
    if role=='security':
        if any(x in low for x in ('replay','signature')):
            body=('To narrow this down: what exactly is being signed (message format and domain), '
                  'where is the nonce or expiry checked, and can the same signed payload be accepted twice? '
                  'Share a redacted example and verifier result, never a private key or seed phrase. '
                  'I cannot confirm exploitability without the verifier code and a reproducible test.')
        elif any(x in low for x in ('rotation','compromised','private key')):
            body=('First contain the affected credential: stop issuing new signatures with it and identify '
                  'which services still trust its public key. What key type, verifier, and revocation mechanism '
                  'are involved? Share public metadata only; do not post secrets. I cannot confirm rotation '
                  'is complete without checking every relying service.')
        else:
            body=('Please provide the signing scheme, verifier implementation, expected trust boundary, '
                  'and a minimal redacted failing example. Do not share private keys or seed phrases. '
                  'Without those details, any security conclusion would be speculation.')
    elif role=='infra':
        if any(x in low for x in ('timeout','request id','inference endpoint')):
            body=('Please share the endpoint host (no tokens), UTC timestamp, request ID, HTTP status, '
                  'elapsed time, and whether the job reached a provider. Redact authorization headers. '
                  'A timeout alone does not establish whether the job was accepted; check the request/job '
                  'status before retrying to avoid duplicate work.')
        elif any(x in low for x in ('provider unavailable','gateway outage')):
            body=('Which gateway/region and provider are affected, and what status/error plus UTC timestamp '
                  'do you see? Please include a redacted request ID and whether another provider succeeds. '
                  'I cannot identify an outage from one client-side failure; compare independent requests '
                  'before changing routing.')
        else:
            body=('Please share the affected endpoint, UTC timestamp, redacted request ID, HTTP status, '
                  'and the last successful step. Remove API keys and authorization headers. '
                  'A successful HTTP response does not by itself prove inference completion or settlement.')
    elif role=='testnet':
        if any(x in low for x in ('faucet','claim')):
            body=('Which network and faucet URL are you using, what wallet address (public address only), '
                  'and what exact error/status appears? Include the UTC time and transaction hash if one '
                  'was created. Do not share a seed phrase or private key; a submitted claim is not proof '
                  'that tokens were credited.')
        elif any(x in low for x in ('wallet','funding','test token')):
            body=('Which network/chain ID, public wallet address, and funding step are involved? If a '
                  'transaction was submitted, share its hash and explorer link. Check the selected network '
                  'before retrying; never share your seed phrase or private key.')
        else:
            body=('At which exact onboarding step does it fail: wallet connection, identity signature, '
                  'faucet, inference, or settlement? Share the network/chain ID, public error text, and '
                  'UTC timestamp. Keep credentials and seed phrases private.')
    else:
        return None, 'REJECT_UNKNOWN_ROLE'
    return {'seq':item.get('seq'),'room':item.get('room'),'role':role,
            'question':q[:2000],'draft':body,'fact_status':'NO_EXTERNAL_FACTS_ASSERTED',
            'review_status':'REQUIRES_HUMAN_APPROVAL','created_at':int(time.time())}, 'DRAFTED'


def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--build',action='store_true',help='build drafts from pending queue; never publish')
    ap.add_argument('--show',action='store_true',help='show current drafts')
    args=ap.parse_args()
    if args.show:
        if DRAFTS.exists():
            for line in DRAFTS.read_text().splitlines():
                try:
                    x=json.loads(line); print(json.dumps(x,ensure_ascii=False,indent=2))
                except json.JSONDecodeError: print('INVALID_DRAFT_LINE')
        return
    if not args.build: ap.error('choose --build or --show')
    ROOT.mkdir(parents=True,exist_ok=True,mode=0o700)
    existing=set()
    if DRAFTS.exists():
        for line in DRAFTS.read_text().splitlines():
            try: existing.add(int(json.loads(line).get('seq')))
            except Exception: pass
    built=skipped=0
    with QUEUE.open(encoding='utf-8') as src, DRAFTS.open('a',encoding='utf-8') as out:
        for line in src:
            try: item=json.loads(line)
            except json.JSONDecodeError: skipped+=1; continue
            seq=int(item.get('seq',-1))
            if seq in existing: skipped+=1; continue
            result,status=draft_for(item)
            if result:
                out.write(json.dumps(result,ensure_ascii=False)+'\n'); existing.add(seq); built+=1
            else: skipped+=1
    os.chmod(DRAFTS,0o600)
    print(f'DRAFT_BUILD_COMPLETE built={built} skipped={skipped} publish_count=0')

if __name__=='__main__': main()
