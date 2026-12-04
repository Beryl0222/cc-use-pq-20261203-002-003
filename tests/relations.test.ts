import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { basePolicy } from '../src/language/policy.js';
import { interpret } from '../src/semantics/interpret.js';
import { triage } from '../src/semantics/triage.js';
import { validateEvidence } from '../src/language/normalization.js';
import { listenDesk } from '../src/workbench/server.js';
import type { Analysis, Context, Relation } from '../src/types.js';

const familyContext: Context = {
    travelers: [
        { id: 'tan', aliases: ['小谭'] },
        { id: 'ji', aliases: ['小纪'] },
        { id: 'hua', aliases: ['阿华'] },
    ],
    legs: [
        { id: 'out', aliases: ['去程'], from: '南站', to: '北站', order: 1 },
        { id: 'back', aliases: ['返程', '回程'], order: 2 },
        { id: 'en', aliases: ['东站到北站'], from: '东站', to: '北站', order: 3 },
    ],
};

const familyText = '去程小谭和小纪坐一起，阿华跟着小纪就行；回程小谭和两人分开';

const overlapContext: Context = {
    travelers: [
        { id: 'tan', aliases: ['小谭'] },
        { id: 'ji', aliases: ['小纪'] },
    ],
    legs: [
        { id: 'out', aliases: ['去程'], from: '南站', to: '北站', order: 1 },
        { id: 'en', aliases: ['东站到北站'], from: '东站', to: '北站', order: 2 },
    ],
};

const overlapText = '去程小谭和小纪坐一起。东站到北站小谭和小纪分开';

function allEvidenceValid(text: string, analysis: Analysis) {
    for (const relation of analysis.relations) {
        for (const evidence of relation.evidence) {
            assert.ok(validateEvidence(text, evidence), `关系 ${relation.key} 的出处无法定位：${evidence.text}`);
        }
        assert.ok(validateEvidence(text, relation.expression));
        assert.ok(validateEvidence(text, relation.clause));
    }
    for (const conflict of analysis.relationConflicts) {
        for (const evidence of conflict.evidence) {
            assert.ok(validateEvidence(text, evidence), `冲突出处无法定位：${evidence.text}`);
        }
    }
}

function byExpression(analysis: Analysis, word: string): Relation {
    const found = analysis.relations.find(item => item.expression.text === word);
    assert.ok(found, `未找到表达“${word}”对应的关系，现有：${analysis.relations.map(r => r.expression.text).join('|')}`);
    return found!;
}

test('家庭团一条留言解析出成员、参照人和适用区间完整的三条关系', () => {
    const analysis = interpret(familyText, basePolicy, familyContext);
    allEvidenceValid(familyText, analysis);
    assert.equal(analysis.relations.length, 3);
    assert.deepEqual(analysis.relationConflicts, []);

    const together = byExpression(analysis, '坐一起');
    assert.equal(together.kind, 'adjacent');
    assert.deepEqual(together.members, ['tan', 'ji']);
    assert.equal(together.anchor, undefined);
    assert.deepEqual(together.legs, ['out']);
    assert.equal(together.clause.text, '去程小谭和小纪坐一起');
    assert.equal(together.status, 'usable');

    const follow = byExpression(analysis, '跟着');
    assert.equal(follow.kind, 'adjacent');
    assert.deepEqual(follow.members, ['hua', 'ji']);
    assert.equal(follow.anchor, 'ji');
    assert.deepEqual(follow.legs, ['out']);

    const split = byExpression(analysis, '分开');
    assert.equal(split.kind, 'separate');
    // “两人”依据前文客群解析为小纪与阿华，且与点名的小谭组成完整三人名单。
    assert.deepEqual(split.members, ['tan', 'ji', 'hua']);
    assert.deepEqual(split.legs, ['back']);
    assert.ok(split.evidence.some(item => item.text === '两人'));
    assert.equal(split.status, 'usable');

    // 多人员关系由关系整体承接，不再发出按单人拆分的 adjacent 槽位。
    assert.deepEqual(analysis.decisions, []);

    const disposition = triage(analysis, familyContext);
    assert.equal(disposition.phase, 'ready');
    assert.equal(disposition.questions.length, 0);
    assert.equal(disposition.relationTotal, 3);
    assert.equal(disposition.relationActionable, 3);
});

test('相邻关系只保留显式边，不做传递；同排与分开是不同语义', () => {
    const context: Context = {
        travelers: [
            { id: 'a', aliases: ['甲'] },
            { id: 'b', aliases: ['乙'] },
            { id: 'c', aliases: ['丙'] },
        ],
        legs: [{ id: 'out', aliases: ['去程'] }],
    };
    const chain = interpret('甲和乙坐一起，乙和丙挨着坐', basePolicy, context);
    assert.equal(chain.relations.length, 2);
    assert.deepEqual(chain.relations.map(r => [r.kind, r.members]), [
        ['adjacent', ['a', 'b']],
        ['adjacent', ['b', 'c']],
    ]);
    assert.ok(!chain.relations.some(r => r.members.every(id => ['a', 'c'].includes(id)) && r.members.length === 2));
    assert.deepEqual(chain.relationConflicts, []);

    const rowText = '甲和乙只在东站到北站这段同排';
    const rowContext: Context = {
        travelers: context.travelers,
        legs: [{ id: 'en', aliases: ['东站到北站'], from: '东站', to: '北站' }],
    };
    const row = interpret(rowText, basePolicy, rowContext);
    const rowRelation = row.relations[0]!;
    assert.equal(rowRelation.kind, 'row');
    assert.deepEqual(rowRelation.members, ['a', 'b']);
    assert.deepEqual(rowRelation.legs, ['en']);
    assert.equal(rowRelation.interval.range?.from, '东站');
    assert.equal(rowRelation.interval.range?.to, '北站');
    assert.equal(rowRelation.expression.text, '同排');
    allEvidenceValid(rowText, row);

    const separated = interpret('甲和乙回程要分开', basePolicy, {
        travelers: context.travelers,
        legs: [{ id: 'back', aliases: ['回程'] }],
    });
    assert.equal(separated.relations[0]!.kind, 'separate');
    assert.deepEqual(separated.relations[0]!.legs, ['back']);
});

test('区间重叠的互斥关系形成带双方表达和行程的冲突复核', () => {
    const analysis = interpret(overlapText, basePolicy, overlapContext);
    allEvidenceValid(overlapText, analysis);
    assert.equal(analysis.relations.length, 2);
    assert.equal(analysis.relationConflicts.length, 1);
    const conflict = analysis.relationConflicts[0]!;
    assert.equal(conflict.code, 'interval_overlap');
    assert.deepEqual(conflict.kinds, ['adjacent', 'separate']);
    assert.deepEqual(conflict.sharedMembers, ['ji', 'tan']);
    assert.deepEqual(conflict.overlapLegs, ['en', 'out']);
    assert.deepEqual(conflict.ranges, [{ from: '东站', to: '北站' }]);
    const cited = conflict.evidence.map(item => item.text);
    assert.ok(cited.includes('坐一起'));
    assert.ok(cited.includes('分开'));
    assert.ok(cited.some(text => text.includes('去程小谭和小纪坐一起')));
    assert.ok(cited.some(text => text.includes('东站到北站小谭和小纪分开')));
    assert.ok(analysis.relations.every(r => r.status === 'review' && r.reason === 'interval_overlap'));

    const disposition = triage(analysis, overlapContext);
    assert.equal(disposition.phase, 'clarify');
    assert.equal(disposition.questions.length, 1);
    const question = disposition.questions[0]!;
    assert.equal(question.code, 'relation_overlap');
    assert.equal(question.kind, 'relation');
    assert.deepEqual(question.decisions, analysis.relations.map(r => r.key));
    assert.match(question.question, /重叠/);
    assert.ok(question.evidence.length >= 2);

    // 同一登记区间上的两条互斥表达同样需要复核。
    const sameLeg = interpret('去程小谭和小纪坐一起，去程小谭和小纪要分开', basePolicy, overlapContext);
    assert.equal(sameLeg.relationConflicts.length, 1);
    assert.deepEqual(sameLeg.relationConflicts[0]!.overlapLegs, ['out']);

    // 不同行程区间（去程 vs 回程）的两条原话各自成立，不产生冲突，也不拆整组。
    const differentLegs = interpret('去程小谭和小纪坐一起；回程小谭和小纪分开', basePolicy, {
        travelers: overlapContext.travelers,
        legs: [
            { id: 'out', aliases: ['去程'] },
            { id: 'back', aliases: ['回程'] },
        ],
    });
    assert.deepEqual(differentLegs.relationConflicts, []);
    assert.equal(triage(differentLegs, {
        travelers: overlapContext.travelers,
        legs: [
            { id: 'out', aliases: ['去程'] },
            { id: 'back', aliases: ['回程'] },
        ],
    }).phase, 'ready');
});

test('某一区间的冲突不影响其他行程上没有问题的关系整组保留', () => {
    const context: Context = {
        travelers: familyContext.travelers,
        legs: [
            { id: 'out', aliases: ['去程'], from: '南站', to: '北站', order: 1 },
            { id: 'en', aliases: ['东站到北站'], from: '东站', to: '北站', order: 2 },
            { id: 'back', aliases: ['回程'], order: 3 },
        ],
    };
    const text = '去程小谭和小纪坐一起。东站到北站小谭和小纪分开。回程阿华和小纪坐一起';
    const analysis = interpret(text, basePolicy, context);
    allEvidenceValid(text, analysis);
    assert.equal(analysis.relations.length, 3);
    assert.equal(analysis.relationConflicts.length, 1);
    const conflict = analysis.relationConflicts[0]!;
    assert.deepEqual(conflict.keys, ['relation/r1', 'relation/r2']);

    const cleanReturn = analysis.relations.find(r => r.key === 'relation/r3')!;
    assert.equal(cleanReturn.kind, 'adjacent');
    assert.deepEqual(cleanReturn.members, ['hua', 'ji']);
    assert.deepEqual(cleanReturn.legs, ['back']);
    assert.equal(cleanReturn.status, 'usable');
    assert.deepEqual(cleanReturn.conflicts, []);

    const disposition = triage(analysis, context);
    assert.equal(disposition.questions.length, 1);
    assert.deepEqual(disposition.questions[0]!.decisions, ['relation/r1', 'relation/r2']);
});

test('代称无法落地时要求补问，改正代称后关系即可办理', () => {
    const context: Context = {
        travelers: familyContext.travelers,
        legs: [{ id: 'out', aliases: ['去程'] }],
    };
    const ambiguous = interpret('两人坐一起', basePolicy, context);
    assert.equal(ambiguous.relations.length, 1);
    const relation = ambiguous.relations[0]!;
    assert.equal(relation.status, 'review');
    assert.equal(relation.reason, 'unresolved_members');
    assert.equal(relation.unresolved?.text, '两人');
    const disposition = triage(ambiguous, context);
    assert.equal(disposition.questions[0]!.code, 'relation_members');
    assert.deepEqual(disposition.questions[0]!.decisions, [relation.key]);

    const corrected = interpret('小谭和小纪坐一起', basePolicy, context);
    assert.equal(corrected.relations[0]!.status, 'usable');
    assert.deepEqual(corrected.relations[0]!.members, ['tan', 'ji']);
    assert.equal(triage(corrected, context).phase, 'ready');

    // 三人团中“小谭和两人”可由名单与前文落地为其余两人。
    const grounded = interpret('回程小谭和两人分开', basePolicy, familyContext);
    const split = grounded.relations[0]!;
    assert.equal(split.reason, undefined);
    assert.deepEqual(split.members, ['tan', 'ji', 'hua']);
});

test('缩短关系覆盖区间到相邻分段后重叠消除，两组关系均可办理', () => {
    const partition: Context = {
        travelers: overlapContext.travelers,
        legs: [
            { id: 'se', aliases: ['南站到东站'], from: '南站', to: '东站', order: 1 },
            { id: 'en', aliases: ['东站到北站'], from: '东站', to: '北站', order: 2 },
        ],
    };
    const shortened = '南站到东站小谭和小纪坐一起。东站到北站小谭和小纪分开';
    const analysis = interpret(shortened, basePolicy, partition);
    allEvidenceValid(shortened, analysis);
    assert.deepEqual(analysis.relationConflicts, []);
    assert.deepEqual(analysis.relations.map(r => [r.kind, r.legs]), [
        ['adjacent', ['se']],
        ['separate', ['en']],
    ]);
    // 两段只在东站相接（边区间 [0,1) 与 [1,2) 不重叠），不构成冲突。
    assert.equal(triage(analysis, partition).phase, 'ready');

    // 若相邻关系仍覆盖整段南站→北站，则与东站→北站的分开重叠并要求复核。
    const whole = interpret('南站到北站小谭和小纪坐一起。东站到北站小谭和小纪分开', basePolicy, {
        travelers: overlapContext.travelers,
        legs: [
            { id: 'whole', aliases: ['南站到北站'], from: '南站', to: '北站', order: 1 },
            { id: 'en', aliases: ['东站到北站'], from: '东站', to: '北站', order: 2 },
        ],
    });
    assert.equal(whole.relationConflicts.length, 1);
});

test('枚举姓名后的数量词是同位说明，不再误判代称未解析', () => {
    const context: Context = {
        travelers: familyContext.travelers,
        legs: [{ id: 'out', aliases: ['去程'] }],
    };
    const analysis = interpret('小谭、小纪和阿华三人同排', basePolicy, context);
    assert.equal(analysis.relations.length, 1);
    const relation = analysis.relations[0]!;
    assert.equal(relation.kind, 'row');
    assert.deepEqual(relation.members, ['tan', 'ji', 'hua']);
    assert.equal(relation.status, 'usable');
    assert.equal(relation.unresolved, undefined);
    assert.equal(triage(analysis, context).phase, 'ready');
});

test('引述中的关系不形成可交接判读，单人意向仍走原槽位', () => {
    const quoted = interpret('客服说「小谭和小纪坐一起」', basePolicy, overlapContext);
    assert.deepEqual(quoted.relations, []);

    const single = interpret('甲想要相邻座位', basePolicy, {
        travelers: [{ id: 'a', aliases: ['甲'] }],
        legs: [],
    });
    assert.deepEqual(single.relations, []);
    const decision = single.decisions.find(item => item.key === 'adjacent/a/*');
    assert.ok(decision);
    assert.equal(decision?.status, 'usable');
    assert.equal(decision?.primary?.polarity, 'favor');
});

async function openDesk(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(), 'rail-relations-'));
    const file = join(dir, 'desk.json');
    const server = listenDesk(file);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = 'http://127.0.0.1:' + address.port;
    let index = 0;
    t.after(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        await rm(dir, { force: true, recursive: true });
    });
    const call = async (path: string, body?: unknown, options: { key?: string; role?: string } = {}): Promise<any> => {
        const response = await fetch(url + path, {
            method: body === undefined ? 'GET' : 'POST',
            headers: {
                'content-type': 'application/json',
                'idempotency-key': options.key ?? 'rel-test-' + ++index,
                'x-desk-user': 'agent-1',
                'x-desk-role': options.role ?? 'agent',
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: response.status, ...(await response.json()) };
    };
    return { call, file };
}

test('HTTP：冲突复核后确认整组相邻、忽略分开组，交接只发完整关系', async t => {
    const app = await openDesk(t);
    const opened = await app.call('/cases', { id: 'rel-overlap', text: overlapText, context: overlapContext });
    assert.equal(opened.status, 200, JSON.stringify(opened));
    const revision = opened.result.revisions[0];
    const [adjacent, separate] = revision.analysis.relations as Relation[];
    assert.equal(adjacent.kind, 'adjacent');
    assert.equal(separate.kind, 'separate');

    const triageResult = await app.call('/cases/rel-overlap/triage');
    assert.equal(triageResult.result.questions.length, 1);
    assert.equal(triageResult.result.questions[0].code, 'relation_overlap');

    const blocked = await app.call('/cases/rel-overlap/handoffs', { id: 'h-1', expected: 1 });
    assert.equal(blocked.code, 'review_pending');
    assert.match(String(blocked.message), /relation\//);

    const confirmAdjacent = await app.call('/cases/rel-overlap/reviews', {
        key: adjacent.key, action: 'confirm', expected: 1, candidate: adjacent.id,
        evidence: adjacent.expression, reason: '确认去程小谭和小纪整组相邻',
    });
    assert.equal(confirmAdjacent.status, 200, JSON.stringify(confirmAdjacent));

    // 依据本身真实但只覆盖成员名、不覆盖“分开”表达时拒绝。
    const tanBasis = separate.memberRefs.find(ref => ref.id === 'tan')!.evidence;
    const wrongBasis = await app.call('/cases/rel-overlap/reviews', {
        key: separate.key, action: 'confirm', expected: 1, candidate: separate.id,
        evidence: tanBasis, reason: '依据不足',
    });
    assert.equal(wrongBasis.code, 'unrelated_evidence');

    const dismissSeparate = await app.call('/cases/rel-overlap/reviews', {
        key: separate.key, action: 'dismiss', expected: 1, reason: '东站到北站的分开要求不成立，以相邻整组交接',
    });
    assert.equal(dismissSeparate.status, 200);

    const after = await app.call('/cases/rel-overlap/triage');
    assert.equal(after.result.phase, 'ready');
    assert.equal(after.result.questions.length, 0);

    const handoff = await app.call('/cases/rel-overlap/handoffs', { id: 'h-rel-ok', expected: 1 });
    assert.equal(handoff.status, 200, JSON.stringify(handoff));
    assert.equal(handoff.result.nonBinding, true);
    assert.deepEqual(handoff.result.dismissed, [separate.key]);
    assert.equal(handoff.result.lines.length, 0);
    assert.equal(handoff.result.relations.length, 1);
    const delivered = handoff.result.relations[0];
    assert.equal(delivered.key, adjacent.key);
    assert.equal(delivered.kind, 'adjacent');
    assert.deepEqual(delivered.members, ['tan', 'ji']);
    assert.deepEqual(delivered.legs, ['out']);
    assert.equal(delivered.reviewed, true);
    assert.equal(delivered.evidence[0].text, adjacent.expression.text);

    const history = await app.call('/cases/rel-overlap/handoffs/h-rel-ok');
    assert.deepEqual(history.result, handoff.result);

    const relationsView = await app.call('/cases/rel-overlap/relations');
    assert.equal(relationsView.result.relations.length, 2);
    assert.equal(relationsView.result.conflicts.length, 1);
    assert.deepEqual(relationsView.result.waiting, []);
});

test('HTTP：两组冲突关系都被确认时交接的组合核对拒绝放行', async t => {
    const app = await openDesk(t);
    const opened = await app.call('/cases', { id: 'rel-both', text: overlapText, context: overlapContext });
    const [adjacent, separate] = opened.result.revisions[0].analysis.relations as Relation[];
    for (const relation of [adjacent, separate]) {
        const review = await app.call('/cases/rel-both/reviews', {
            key: relation.key, action: 'confirm', expected: 1, candidate: relation.id,
            evidence: relation.expression, reason: '两组都保留',
        });
        assert.equal(review.status, 200, JSON.stringify(review));
    }
    const handoff = await app.call('/cases/rel-both/handoffs', { id: 'h-both', expected: 1 });
    // 业务核对在写事务内抛出 409，响应体直接是错误回执。
    assert.equal(handoff.status, 409);
    assert.equal(handoff.code, 'relation_overlap');
    assert.match(handoff.message, /重叠/);
});

test('HTTP：代称未解析的关系不能直接确认，修订原文后整团关系可一次交接', async t => {
    const app = await openDesk(t);
    const context: Context = { travelers: familyContext.travelers, legs: [{ id: 'out', aliases: ['去程'] }] };
    const opened = await app.call('/cases', { id: 'rel-pronoun', text: '两人坐一起', context });
    const relation = opened.result.revisions[0].analysis.relations[0] as Relation;
    assert.equal(relation.reason, 'unresolved_members');

    const confirm = await app.call('/cases/rel-pronoun/reviews', {
        key: relation.key, action: 'confirm', expected: 1, candidate: relation.id,
        evidence: relation.expression, reason: '尝试确认代称',
    });
    assert.equal(confirm.code, 'relation_members_unresolved');

    const revised = await app.call('/cases/rel-pronoun/revisions', {
        expected: 1, text: '小谭和小纪坐一起', context,
    });
    assert.equal(revised.status, 200);
    assert.equal(revised.result.number, 2);
    const revisedRelation = revised.result.analysis.relations[0] as Relation;
    assert.equal(revisedRelation.status, 'usable');

    const handoff = await app.call('/cases/rel-pronoun/handoffs', { id: 'h-pronoun', expected: 2 });
    assert.equal(handoff.status, 200, JSON.stringify(handoff));
    assert.equal(handoff.result.relations.length, 1);
    assert.deepEqual(handoff.result.relations[0].members, ['tan', 'ji']);
});

test('HTTP：家庭团完整留言无需补问即可交接三条整体关系', async t => {
    const app = await openDesk(t);
    const opened = await app.call('/cases', { id: 'rel-family', text: familyText, context: familyContext });
    assert.equal(opened.status, 200, JSON.stringify(opened));
    const triageResult = await app.call('/cases/rel-family/triage');
    assert.equal(triageResult.result.phase, 'ready');
    assert.equal(triageResult.result.questions.length, 0);

    const handoff = await app.call('/cases/rel-family/handoffs', { id: 'h-family', expected: 1 });
    assert.equal(handoff.status, 200, JSON.stringify(handoff));
    const relations = handoff.result.relations as HandoffRelationLike[];
    assert.equal(relations.length, 3);
    assert.deepEqual(relations.map(r => [r.kind, r.members, r.legs]), [
        ['adjacent', ['tan', 'ji'], ['out']],
        ['adjacent', ['hua', 'ji'], ['out']],
        ['separate', ['tan', 'ji', 'hua'], ['back']],
    ]);
    const follow = relations.find(r => r.anchor === 'ji')!;
    assert.equal(follow.kind, 'adjacent');
    // 每条关系都是完整组合，交接行里不再有被拆散的 adjacent 单人槽位。
    assert.deepEqual(handoff.result.lines, []);
    assert.equal(handoff.result.nonBinding, true);
});

interface HandoffRelationLike {
    kind: Relation['kind'];
    members: string[];
    legs: string[];
    anchor?: string;
}

test('HTTP：关系键走既有复核编号校验，未知键返回找不到判读', async t => {
    const app = await openDesk(t);
    await app.call('/cases', { id: 'rel-keys', text: familyText, context: familyContext });
    const badKey = await app.call('/cases/rel-keys/reviews', {
        key: 'relation/nope', action: 'dismiss', expected: 1, reason: 'x',
    });
    assert.equal(badKey.code, 'decision_missing');
    const malformed = await app.call('/cases/rel-keys/reviews', {
        key: 'adjacent/xx', action: 'dismiss', expected: 1, reason: 'x',
    });
    assert.equal(malformed.code, 'decision_key');
});
