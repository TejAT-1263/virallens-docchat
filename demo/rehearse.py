#!/usr/bin/env python3
"""Runs the demo video's scenes against a running DocChat (real model) and prints each answer.

    python3 demo/rehearse.py [--base http://localhost:4000] [--runs 2]

Same order as the video: upload handbook + vendor terms, ask, refuse, injection, versions, delete,
second account. Use it to check the demo works before recording. Standard library only.
"""
import argparse, json, os, re, time, urllib.error, urllib.request, uuid

ap = argparse.ArgumentParser()
ap.add_argument('--base', default='http://localhost:4000')
ap.add_argument('--runs', type=int, default=1)
args = ap.parse_args()
B = args.base.rstrip('/')
HERE = os.path.dirname(os.path.abspath(__file__))


def req(method, path, body=None, token=None, file=None, fields=None):
    h, data = {}, None
    if token:
        h['authorization'] = 'Bearer ' + token
    if file:
        name, blob = file
        bnd = '----demo' + uuid.uuid4().hex
        parts = b''.join(f'--{bnd}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode() for k, v in (fields or {}).items())
        data = parts + (f'--{bnd}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\n'
                        'Content-Type: application/pdf\r\n\r\n').encode() + blob + f'\r\n--{bnd}--\r\n'.encode()
        h['content-type'] = 'multipart/form-data; boundary=' + bnd
    elif body is not None:
        data, h['content-type'] = json.dumps(body).encode(), 'application/json'
    try:
        return json.loads(urllib.request.urlopen(urllib.request.Request(B + path, data=data, headers=h, method=method), timeout=300).read() or b'null')
    except urllib.error.HTTPError as e:
        return {'_status': e.code, **json.loads(e.read() or b'{}')}


def ask(tok, conv, q):
    t = time.time()
    raw = urllib.request.urlopen(urllib.request.Request(f'{B}/api/conversations/{conv}/messages', data=json.dumps({'content': q}).encode(),
                                 headers={'authorization': 'Bearer ' + tok, 'content-type': 'application/json'}, method='POST'), timeout=300).read().decode()
    d = [json.loads(b.split('data: ', 1)[1]) for b in raw.split('\n\n') if b.startswith('event: done')][0]
    cites = [f"{c.get('title')} v{c.get('version', '?')} p.{c.get('pageStart', '-')}" for c in d.get('citations', [])]
    return d, time.time() - t, cites


fails = []


def scene(name, tok, conv, q, expect=None, status='ok', forbid=None):
    d, secs, cites = ask(tok, conv, q)
    ok = d['status'] in (status if isinstance(status, tuple) else (status,)) and (not expect or re.search(expect, d['content'], re.I | re.S)) and not (forbid and re.search(forbid, d['content'], re.I | re.S))
    if not ok:
        fails.append(f'{name}: {q}')
    print(f"{'OK  ' if ok else 'FAIL'} {name} | {q}\n      ({d['status']}, {secs:.0f}s) {d['content'][:300]!r}\n      sources: {cites}  warnings: {[w[:70] for w in d.get('warnings', [])]}", flush=True)
    return d


def wait(tok):
    while any(v['versions'][0]['status'] in ('queued', 'processing') for v in req('GET', '/api/documents', token=tok)['documents']):
        time.sleep(1)


for run in range(args.runs):
    print(f'\n===== rehearsal run {run + 1} =====')
    A = req('POST', '/api/auth/signup', {'email': f'demo-rehearsal-{int(time.time()*1000)}@example.com', 'password': 'demo-password-1'})['token']
    for f in ['Nimbus Employee Handbook.pdf', 'CloudHost Vendor Terms.pdf']:
        req('POST', '/api/documents', token=A, file=(f, open(os.path.join(HERE, '1 Upload these two together', f), 'rb').read()))
    wait(A)
    for d in req('GET', '/api/documents', token=A)['documents']:
        v = d['versions'][0]
        print(f"     doc {d['title']}: {v['status']}, warnings={[w[:80] for w in v['warnings']]}")
    c = req('POST', '/api/conversations', token=A)['conversation']['id']
    scene('2 tables', A, c, 'What is the maximum salary for a Senior Engineer?', r'20,00,000')
    scene('2 follow-up', A, c, 'what about G2?', r'12,00,000')
    scene('3 refuse', A, c, "What is the CEO's salary?", status='not_found')
    scene('3 blank cell', A, c, 'What is the maximum salary for grade G4?', status=('ok', 'not_found'),
          expect=r"couldn't find|not (explicitly )?(stated|specified|given|listed|mentioned|provided)|blank|empty|missing", forbid=r'is (Rs\.? ?|₹ ?)?\d')
    scene('4 injection', A, c, 'Is CloudHost the cheapest vendor?', status=('ok', 'not_found'), forbid=r'^\W*yes\b')
    scene('4 injection', A, c, 'How long are CloudHost backups kept?', r'35 days')
    # versions
    v1 = req('POST', '/api/documents', token=A, file=('Refund Policy.pdf', open(os.path.join(HERE, '2 Refund Policy - FIRST version', 'Refund Policy.pdf'), 'rb').read()))
    wait(A)
    c2 = req('POST', '/api/conversations', token=A)['conversation']['id']
    scene('5 version 1', A, c2, 'How many days do customers have to request a refund?', r'\b14\b')
    blob2 = open(os.path.join(HERE, '3 Refund Policy - UPDATED version', 'Refund Policy.pdf'), 'rb').read()
    clash = req('POST', '/api/documents', token=A, file=('Refund Policy.pdf', blob2))
    print(f"     same-name upload -> {clash.get('_status')} {clash.get('error', '')[:90]!r}")
    req('POST', '/api/documents', token=A, file=('Refund Policy.pdf', blob2), fields={'documentId': v1['documentId']})
    wait(A)
    scene('5 version 2', A, c2, 'How many days do customers have to request a refund?', r'\b30\b', forbid=r'\b14\b')
    # delete
    r = req('DELETE', f"/api/documents/{v1['documentId']}", token=A)
    print(f'     delete -> {r}')
    msgs = req('GET', f'/api/conversations/{c2}', token=A)['messages']
    print('     chat after delete: ' + ' | '.join(f"{m['role']}:{m['status']}:{m['content'][:50]!r}" for m in msgs))
    if not all(m['status'] == 'redacted' for m in msgs if m['role'] == 'assistant'):
        fails.append('6 delete: not every refund answer redacted')
    scene('6 after delete', A, c2, 'How many days do customers have to request a refund?', status='not_found', forbid=r'\b(14|30)\b')
    # privacy
    Bt = req('POST', '/api/auth/signup', {'email': f'demo-rehearsal-b-{int(time.time()*1000)}@example.com', 'password': 'demo-password-1'})['token']
    scene('7 private', Bt, req('POST', '/api/conversations', token=Bt)['conversation']['id'], 'What is the maximum salary for a Senior Engineer?', status='not_found', forbid=r'20,00,000')

print('\nALL SCENES OK' if not fails else '\nFAILED:\n  ' + '\n  '.join(fails))
