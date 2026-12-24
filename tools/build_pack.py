#!/usr/bin/env python3
"""Build the locked question pack (pack.enc.json) for the Buzz In host screen.

Input: the "Buzz In Question Pack" Claude Doc as XML (a full read of the doc body).
Output: pack.enc.json, the pack encrypted with AES-256-GCM under a key derived from a
password (PBKDF2-SHA256). Only the host's screen, after entering the password, can read it,
so the questions and answers never sit on the public site in plain text.

Usage:  PACK_PASS='the-password' python3 tools/build_pack.py pack.xml pack.enc.json
"""
import base64, json, os, re, sys
import xml.etree.ElementTree as ET
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

ITER = 200_000
BLANK = re.compile(r'^_{3,}$')


def text_of(el):
    out = []
    for ch in el.iter():
        if ch.tag == 'text' and ch.text:
            out.append(ch.text)
        elif ch.tag == 'mention':
            out.append(ch.get('name', ''))
    return re.sub(r'\s+', ' ', ''.join(out)).strip()


def cell_text(cell):
    # a cell can hold several paragraphs (an answer, then a fun fact): keep them as separate lines
    paras = [text_of(p) for p in cell.iter('paragraph')]
    return '\n'.join(p for p in paras if p) if paras else text_of(cell)


def real(s):
    s = (s or '').strip()
    return '' if not s or BLANK.match(s) else s


def parse(xml_text):
    root = ET.fromstring(xml_text)
    pack, cur, rnd, fam = {}, None, 0, []
    for b in root:
        if b.tag == 'paragraph':
            t, h = text_of(b), b.get('heading')
            if h == '3':
                m = re.search(r'\(Q(\d+)\)', t)
                cur = {'title': t, 'cat': '', 'num': int(m.group(1)) if m else None, 'clues': {}}
            elif h in ('1', '2'):
                cur = None
                m = re.match(r'Round (\d+)', t)
                rnd = int(m.group(1)) if m else (99 if t.startswith('Tie') else 0)
                if rnd == 99:                                 # the tie-breaker table sits right under its own big heading
                    cur = {'title': 'Tie-breakers', 'cat': '', 'num': None, 'clues': {}}
            elif cur is not None:
                m = re.match(r'(Category|Topic):\s*(.*)$', t)
                if m and real(m.group(2).split(' — ')[0]):
                    body = m.group(2)
                    body = body.replace(' — the scramble is open to everyone; the team that wins it answers the next three alone.', '')
                    cur['cat'] = f'{m.group(1)}: {body}'
                m = re.match(r'Q(\d+) answer:\s*(.*)$', t)
                if m and cur.get('clues'):
                    n = int(m.group(1))
                    if any(cur['clues'].values()):
                        pack[n] = {'k': 'whoami', 's': cur['title'], 'c': cur['cat'], 'clues': cur['clues'], 'a': real(m.group(2)), 'r': rnd}
        elif b.tag == 'table' and cur is not None:
            rows = [[cell_text(c) for c in r] for r in b]
            if not rows:
                continue
            head = rows[0]
            if head and head[0] == '#':
                col = {h.split(' (')[0].strip().lower(): i for i, h in enumerate(head)}   # columns by name
                get = lambda r, name: real(r[col[name]]) if name in col and col[name] < len(r) else ''
                for r in rows[1:]:
                    # a question number (17), a team's extra assigned question (C1 = Team C's first), or a family's own ("Smith 1")
                    m = re.match(r"(\d+|[A-E]\d|[^\W\d][\w'’-]+ \d+)\s*(?:·\s*(.*))?$", r[0] if r else '')
                    if not m:
                        continue
                    key = int(m.group(1)) if m.group(1).isdigit() else m.group(1)
                    ans = get(r, 'answer').split('\n')
                    entry = {'s': cur['title'], 'c': cur['cat'], 'tag': m.group(2) or '', 'a': ans[0].strip(),
                             'note': ' '.join(x.strip() for x in ans[1:]).strip(), 'r': rnd}
                    if 'colours' in col:          # a team-colours question: the colours show on everyone's phone
                        colors = re.findall(r'([^,#]+?)\s*(#[0-9A-Fa-f]{6})', get(r, 'colours'))
                        if not colors:
                            continue
                        hint = get(r, 'league')
                        entry.update(q=f"Which {hint or 'team'} wears these colours?", hint=hint,
                                     colors=[{'n': n.strip(), 'h': h.upper()} for n, h in colors],
                                     clue=get(r, 'extra clue').replace('\n', ' '))
                    else:
                        if not get(r, 'question'):
                            continue
                        entry['q'] = get(r, 'question').replace('\n', ' ')
                        if get(r, 'topic'):
                            entry['c'] = get(r, 'topic')
                    if isinstance(key, str) and ' ' in key:      # numbered again without gaps, so a blank row is simply passed over
                        f = key.rsplit(' ', 1)[0]
                        x = next((x for x in fam if x['f'] == f), None)
                        if not x:
                            x = {'f': f, 'n': 0}
                            fam.append(x)
                        x['n'] += 1
                        key = f"{f} {x['n']}"
                    pack[key] = entry
            elif head and head[0] == 'Clue':
                for r in rows[1:]:
                    if len(r) >= 3 and r[0] in 'ABCD':
                        cur['clues'][r[0]] = real(r[2]).replace('\n', ' ')
    return pack, fam


def encrypt(obj, password):
    salt, iv = os.urandom(16), os.urandom(12)
    key = PBKDF2HMAC(algorithm=hashes.SHA256(), length=32, salt=salt, iterations=ITER).derive(password.encode())
    ct = AESGCM(key).encrypt(iv, json.dumps(obj, ensure_ascii=False).encode(), None)
    b64 = lambda x: base64.b64encode(x).decode()
    return {'v': 1, 'kdf': 'PBKDF2-SHA256', 'it': ITER, 'salt': b64(salt), 'iv': b64(iv), 'ct': b64(ct)}


if __name__ == '__main__':
    # build_pack.py pack.xml pack.enc.json [--rounds 1,2]   (rounds: only use questions from those rounds)
    args = sys.argv[1:]
    rounds = None
    if '--rounds' in args:
        i = args.index('--rounds'); rounds = {int(x) for x in args[i + 1].split(',')}; del args[i:i + 2]
    src, dst = args[0], args[1]
    password = os.environ.get('PACK_PASS', '')
    if not password:
        sys.exit('Set PACK_PASS to the pack password.')
    pack, fam = parse(open(src, encoding='utf-8').read())
    if rounds:
        pack = {k: v for k, v in pack.items() if v.get('r') in rounds}
    for v in pack.values():
        v.pop('r', None)
    order = lambda k: (0, k, '') if isinstance(k, int) else (1, 0, k)
    fam = [x for x in fam if f"{x['f']} 1" in pack]              # families with their own questions, in the doc's order
    data = {'title': 'Buzz In Question Pack', 'fam': fam, 'q': {str(k): pack[k] for k in sorted(pack, key=order)}}
    json.dump(encrypt(data, password), open(dst, 'w'), separators=(',', ':'))
    print(f'{len(pack)} questions written to {dst}:', ', '.join(map(str, sorted(pack, key=order))))
