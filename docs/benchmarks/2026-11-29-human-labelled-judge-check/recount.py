#!/usr/bin/env python3
"""Recounts every number on the human-labelled judge check page from labels.json alone. No network, no keys.
python3 docs/benchmarks/2026-11-29-human-labelled-judge-check/recount.py"""
import json, os, random, math, collections
D = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'labels.json')))
VAL = {'correct': 1, 'incorrect': 0, 'full': 1, 'partial': 0.5, 'absent': 0}
JV = {'FULL': 1, 'PARTIAL': 0.5, 'ABSENT': 0}
def kappa(pairs, three):
    pairs = [(x, y) for x, y in pairs if x is not None and y is not None]; n = len(pairs)
    if not n: return None
    cats = [1, 0.5, 0] if three else [1, 0]; w = (lambda x, y: 1 - abs(x - y)) if three else (lambda x, y: float(x == y))
    po = sum(w(x, y) for x, y in pairs) / n; px = collections.Counter(x for x, _ in pairs); py = collections.Counter(y for _, y in pairs)
    pe = sum(px[i] / n * py[j] / n * w(i, j) for i in cats for j in cats)
    return 1.0 if pe == 1 else (po - pe) / (1 - pe)
def boot(fn, rows, cluster, draws=2000, seed=20261124):
    cl = collections.defaultdict(list)
    for r in rows: cl[cluster(r)].append(r)
    ks = list(cl); rng = random.Random(seed); vs = []
    for _ in range(draws):
        v = fn([r for c in (rng.choice(ks) for _ in ks) for r in cl[c]])
        if v is not None: vs.append(v)
    vs.sort(); return [round(vs[int(0.025 * len(vs))], 3), round(vs[int(0.975 * len(vs)) - 1], 3)]
def wilson(k, n):
    if not n: return None
    p = k / n; z = 1.96; d = 1 + z * z / n; c = p + z * z / (2 * n); h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))
    return [round((c - h) / d, 3), round((c + h) / d, 3)]
for name, S in D['sets'].items():
    three = name == 'session-pages'; a, b = S['pair']; t = S['third']; rows = S['items']
    cluster = (lambda r: r.get('question_id') or r.get('question') or (r['page'] + ':' + r['transcript']))
    for r in rows:
        x, y, z = (VAL.get(r['labels'].get(c)) for c in (a, b, t))
        if x is not None and x == y: r['ref'] = x
        elif r['labels'].get(t) is not None:
            votes = collections.Counter(v for v in (r['labels'].get(a), r['labels'].get(b), r['labels'][t]) if v != 'cant').most_common(1)
            r['ref'] = VAL[votes[0][0]] if votes and votes[0][1] >= 2 else None
        else: r['ref'] = None
    both = [r for r in rows if VAL.get(r['labels'][a]) is not None and VAL.get(r['labels'][b]) is not None]
    hk = lambda s: kappa([(VAL[r['labels'][a]], VAL[r['labels'][b]]) for r in s], three)
    print(f'\n== {name}: {len(rows)} items; people {a} vs {b} on {len(both)}: agree {sum(r["labels"][a] == r["labels"][b] for r in both) / len(both):.3f}, kappa {hk(both):.3f} {boot(hk, both, cluster)}' + (f', unweighted {kappa([(VAL[r["labels"][a]], VAL[r["labels"][b]]) for r in both], False):.3f}' if three else '') + f'; reference labels {sum(r["ref"] is not None for r in rows)}')
    judges = sorted({j for r in rows for j in r['judges']}) + ['new: ' + m for m in sorted({m for r in rows for m in r['new_judges']})]
    for j in judges:
        get = (lambda r, j=j: r['new_judges'].get(j[5:])) if j.startswith('new: ') else (lambda r, j=j: (JV.get(r['judges'].get(j), r['judges'].get(j)) if three else r['judges'].get(j)))
        ps = [r for r in rows if get(r) is not None and r['ref'] is not None]
        if not ps: continue
        f = lambda s: kappa([(get(r), r['ref']) for r in s], three)
        line = f'  {j:44s} n={len(ps):3d} kappa {f(ps):.3f} {boot(f, ps, cluster)}'
        if three:
            bias = lambda s: sum(get(r) - r['ref'] for r in s) / len(s) if s else None
            line += f'  judge minus people {bias(ps):+.3f} {boot(bias, ps, cluster)}'
        else:
            fp = [r for r in ps if get(r) == 1]; ff = [r for r in ps if get(r) == 0]
            kfp = sum(r['ref'] == 0 for r in fp); kff = sum(r['ref'] == 1 for r in ff)
            nc = [r for r in ps if not r.get('clarified')]
            line += f'  false pass {kfp}/{len(fp)} {wilson(kfp, len(fp))}, false fail {kff}/{len(ff)} {wilson(kff, len(ff))}, without clarified n={len(nc)} kappa {kappa([(get(r), r["ref"]) for r in nc], False):.3f}'
        print(line)
    if name.startswith('longmemeval'):
        P = collections.defaultdict(dict)
        for r in rows:
            for st in r['strata']:
                if st.startswith('D:'): P[st[2:]][r['question_id']] = P[st[2:]].get(r['question_id'], {}) | {r['arm']: r}
        for comp, qs in sorted(P.items()):
            arms = sorted({x for v in qs.values() for x in v}); jb = jc = pb = pc = 0; unres = 0
            for v in qs.values():
                if len(v) != 2: unres += 1; continue
                rx, ry = v[arms[0]], v[arms[1]]; o = 'gpt-4o-2024-08-06 (official)'
                jb += rx['judges'][o] > ry['judges'][o]; jc += ry['judges'][o] > rx['judges'][o]
                if rx['ref'] is None or ry['ref'] is None: unres += 1; continue
                pb += rx['ref'] > ry['ref']; pc += ry['ref'] > rx['ref']
            print(f'  pairs {comp}: {arms[0]} ahead / {arms[1]} ahead, judge {jb}/{jc}, people {pb}/{pc}, unresolved {unres}')
    if three:
        g = [r for r in rows if r['page'] == 'dream' and 'claude-sonnet-4-6 prompt v1' in r['judges'] and r['ref'] is not None]
        p = [r for r in rows if r['page'] == 'plain' and 'claude-sonnet-4-6 prompt v2' in r['judges'] and r['ref'] is not None]
        bias = lambda s, v: sum(JV[r['judges']['claude-sonnet-4-6 prompt ' + v]] - r['ref'] for r in s) / len(s)
        gs = set(map(id, g))
        def diff(s):
            sg = [r for r in s if id(r) in gs]; sp = [r for r in s if id(r) not in gs]
            return bias(sg, 'v1') - bias(sp, 'v2') if sg and sp else None
        print(f'  judge bias, gbrain-style pages (v1) minus plain pages (v2): {diff(g + p):+.3f} {boot(diff, g + p, cluster, seed=7)}')
        for page, v in (('dream', 'v1'), ('plain', 'v2'), ('dream', 'v2')):
            ps = [r for r in rows if r['page'] == page and ('claude-sonnet-4-6 prompt ' + v) in r['judges'] and r['ref'] is not None]
            f = lambda s: bias(s, v)
            print(f'  claude-sonnet-4-6 prompt {v} on {page} pages minus people: n={len(ps)} {f(ps):+.3f} {boot(f, ps, cluster)}')
            ps = [r for r in rows if r['page'] == page and ('claude-sonnet-4-6 prompt ' + v) in r['judges'] and r['new_judges'].get('panel') is not None]
            f = lambda s: kappa([(JV[r['judges']['claude-sonnet-4-6 prompt ' + v]], r['new_judges']['panel']) for r in s], True)
            print(f'  claude-sonnet-4-6 prompt {v} on {page} pages against the model panel: n={len(ps)} kappa {f(ps):.3f} {boot(f, ps, cluster, seed=7)}')
