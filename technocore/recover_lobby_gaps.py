#!/usr/bin/env python3
"""Recover recorded lobby sequence gaps from Technocore's retained JSONL export.

This tool is intentionally separate from the live dispatcher. It never advances
its cursor and never publishes. A gap is eligible for review only when every
sequence in the recorded interval is present in one export snapshot.
"""
import argparse, hashlib, json, os, pathlib, sys, time
import requests
from agent_supervisor import classify, ROLES
from reply_review import draft_for

ROOT = pathlib.Path('/opt/flop-agent/technocore')
STATE = ROOT / 'agents'
EVIDENCE = ROOT / 'evidence' / time.strftime('%Y-%m-%d', time.gmtime())
GAPS = STATE / 'polling-gaps.jsonl'
OUT = EVIDENCE / 'recovered-gap-review.jsonl'
BASE = 'https://technocore.chat'
MAX_EXPORT = 15 * 1024 * 1024


def read_jsonl(path):
    rows=[]
    if not path.exists(): return rows
    with path.open(encoding='utf-8') as f:
        for n,line in enumerate(f,1):
            try: rows.append(json.loads(line))
            except json.JSONDecodeError: print(f'WARN malformed JSONL {path}:{n}', file=sys.stderr)
    return rows


def select_complete_range(records, start, end):
    selected={int(x.get('seq',-1)):x for x in records
              if start <= int(x.get('seq',-1)) <= end}
    missing=[seq for seq in range(start,end+1) if seq not in selected]
    return [selected[n] for n in sorted(selected)], missing


def make_candidates(records, source_name, complete):
    candidates=[]
    for msg in records:
        body=str(msg.get('text','')).strip()
        author=str(msg.get('from',''))
        match=classify(body)
        if not match: continue
        role,hits=match
        item={'seq':int(msg['seq']),'author':author,'role':role,
              'room':ROLES[role]['room'],'matched_terms':hits,
              'question':body[:2000],'observed_at':msg.get('ts'),
              'status':'RECOVERED_GAP_PENDING_REVIEW' if complete else 'PARTIAL_RECOVERY_NOT_FOR_REVIEW',
              'source_export':source_name}
        draft,status=draft_for(item)
        item['reply_draft']=draft['draft'] if draft else None
        item['draft_status']=status
        item['fact_status']='NO_EXTERNAL_FACTS_ASSERTED' if draft else 'NOT_DRAFTED'
        item['publication']='DISABLED_MANUAL_APPROVAL_REQUIRED'
        candidates.append(item)
    return candidates


def self_test():
    fixture=[{'seq':n,'text':'x'} for n in range(10,16)]
    selected,missing=select_complete_range(fixture,11,14)
    assert [x['seq'] for x in selected]==[11,12,13,14] and not missing
    selected,missing=select_complete_range(fixture[:2]+fixture[3:],11,14)
    assert missing==[12]
    assert not make_candidates([{'seq':1,'text':'heartbeat from agent online'}], 'fixture', True)
    print('SELF_TEST_OK complete_range missing_seq detection noise_filter no_publish')


def recover(export_path=None):
    gaps=read_jsonl(GAPS)
    targets=[g for g in gaps if isinstance(g.get('missing_seq_range'),list)
             and len(g['missing_seq_range'])==2]
    if not targets:
        print('NO_RECORDED_SEQUENCE_GAPS'); return
    EVIDENCE.mkdir(parents=True,exist_ok=True,mode=0o700)
    stamp=int(time.time())
    if export_path:
        export=pathlib.Path(export_path)
        if not export.is_file(): raise FileNotFoundError(export)
        size=export.stat().st_size
        if size > MAX_EXPORT: raise RuntimeError(f'Export exceeded safety limit {MAX_EXPORT} bytes')
        generation='0' if 'lobby-export-1794646913' in export.name else None
    else:
        export=EVIDENCE/f'lobby-export-recovery-{stamp}.jsonl'
        r=requests.get(BASE+'/r/lobby/export',stream=True,timeout=(10,60))
        r.raise_for_status()
        size=0
        with export.open('wb') as f:
            for chunk in r.iter_content(65536):
                if not chunk: continue
                size += len(chunk)
                if size > MAX_EXPORT:
                    f.close(); export.unlink(missing_ok=True)
                    raise RuntimeError(f'Export exceeded safety limit {MAX_EXPORT} bytes')
                f.write(chunk)
            f.flush(); os.fsync(f.fileno())
        os.chmod(export,0o600)
        generation=r.headers.get('X-Room-Generation')
    records=read_jsonl(export)
    all_candidates=[]; reports=[]
    for gap in targets:
        start,end=map(int,gap['missing_seq_range'])
        selected,missing=select_complete_range(records,start,end)
        complete=not missing and len(selected)==end-start+1
        candidates=make_candidates(selected,export.name,complete)
        if complete: all_candidates.extend(candidates)
        reports.append({'reason':gap.get('reason'),'cursor_before':gap.get('cursor_before'),
                        'range':[start,end],'expected_count':end-start+1,
                        'found_count':len(selected),'missing_count':len(missing),
                        'complete':complete,'candidate_count':len(candidates),
                        'candidate_seqs':[x['seq'] for x in candidates]})
    # Deduplicate output by seq; preserve previous review history.
    existing=read_jsonl(OUT); by_seq={int(x['seq']):x for x in existing if 'seq' in x}
    for item in all_candidates: by_seq.setdefault(int(item['seq']),item)
    tmp=OUT.with_suffix('.jsonl.tmp')
    with tmp.open('w',encoding='utf-8') as f:
        for seq in sorted(by_seq): f.write(json.dumps(by_seq[seq],ensure_ascii=False,separators=(',',':'))+'\n')
        f.flush(); os.fsync(f.fileno())
    os.chmod(tmp,0o600); tmp.replace(OUT); os.chmod(OUT,0o600)
    report={'created_at':stamp,'room':'lobby','generation':generation,
            'export':export.name,'export_bytes':size,'export_records':len(records),
            'sha256':hashlib.sha256(export.read_bytes()).hexdigest(),
            'gaps':reports,'review_file':str(OUT),
            'publication':'DISABLED_MANUAL_APPROVAL_REQUIRED'}
    report_path=EVIDENCE/f'recovery-report-{stamp}.json'
    report_path.write_text(json.dumps(report,indent=2,ensure_ascii=False)+'\n')
    os.chmod(report_path,0o600)
    print(json.dumps(report,ensure_ascii=False,separators=(',',':')))


if __name__=='__main__':
    ap=argparse.ArgumentParser()
    ap.add_argument('--self-test',action='store_true')
    ap.add_argument('--recover',action='store_true')
    ap.add_argument('--export-file')
    a=ap.parse_args()
    if a.self_test: self_test()
    elif a.recover: recover(a.export_file)
    else: ap.error('Choose --self-test or --recover')
