import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { listenDesk } from './server.js';

/**
 * 席位关系能力的完整流程演示：
 * 1. 家庭团留言一次解析出三条带成员与区间的关系，无需补问即可整体交接；
 * 2. 区间重叠冲突进入复核，确认相邻整组、忽略分开组后完成交接；
 * 3. 两组冲突关系都被保留时，交接组合核对拒绝放行。
 */
const root = await mkdtemp(join(tmpdir(), 'rail-relations-demo-'));
const server = listenDesk(join(root, 'desk.json'));
try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = 'http://127.0.0.1:' + address.port;
    let sequence = 0;
    const call = async (path: string, input?: unknown, method: 'GET' | 'POST' = input === undefined ? 'GET' : 'POST') => {
        const response = await fetch(base + path, {
            method,
            headers: {
                'x-desk-user': 'demo',
                'x-desk-role': 'agent',
                'content-type': 'application/json',
                'idempotency-key': 'relations-demo-' + ++sequence,
            },
            body: input === undefined ? undefined : JSON.stringify(input),
        });
        const data = await response.json();
        return { status: response.status, ...data };
    };

    const familyContext = {
        travelers: [
            { id: 'tan', aliases: ['小谭'] },
            { id: 'ji', aliases: ['小纪'] },
            { id: 'hua', aliases: ['阿华'] },
        ],
        legs: [
            { id: 'out', aliases: ['去程'], from: '南站', to: '北站', order: 1 },
            { id: 'back', aliases: ['返程', '回程'], order: 2 },
        ],
    };
    const familyText = '去程小谭和小纪坐一起，阿华跟着小纪就行；回程小谭和两人分开';

    const family = await call('/cases', { id: 'family-demo', text: familyText, context: familyContext });
    assert.equal(family.status, 200, JSON.stringify(family));
    const familyTriage = await call('/cases/family-demo/triage');
    assert.equal(familyTriage.result.phase, 'ready');
    const familyHandoff = await call('/cases/family-demo/handoffs', { id: 'family-handoff', expected: 1 });
    assert.equal(familyHandoff.status, 200, JSON.stringify(familyHandoff));
    console.log('家庭团交接关系：');
    for (const relation of familyHandoff.result.relations) {
        console.log(`  - ${relation.kind} [${relation.members.join(', ')}]${relation.anchor ? `（参照 ${relation.anchor}）` : ''} 区间 ${relation.legs.join('+')}`);
    }

    const overlapContext = {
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
    await call('/cases', { id: 'overlap-demo', text: overlapText, context: overlapContext });
    const overlapTriage = await call('/cases/overlap-demo/triage');
    assert.equal(overlapTriage.result.questions[0].code, 'relation_overlap');
    const relationsView = await call('/cases/overlap-demo/relations');
    const [adjacent, separate] = relationsView.result.relations;
    await call('/cases/overlap-demo/reviews', {
        key: adjacent.key, action: 'confirm', expected: 1, candidate: adjacent.id,
        evidence: adjacent.expression, reason: '确认去程小谭和小纪相邻整组',
    });
    await call('/cases/overlap-demo/reviews', {
        key: separate.key, action: 'dismiss', expected: 1, reason: '东站到北站分开的说法与去程相邻重叠，以相邻组交接',
    });
    const resolvedHandoff = await call('/cases/overlap-demo/handoffs', { id: 'overlap-handoff', expected: 1 });
    assert.equal(resolvedHandoff.status, 200);
    console.log('\n重叠复核后交接：', resolvedHandoff.result.relations.map((r: { kind: string; members: string[] }) =>
        `${r.kind}[${r.members.join('+')}]`).join(', '), '；忽略：', resolvedHandoff.result.dismissed.join(', '));

    await call('/cases', { id: 'both-demo', text: overlapText, context: overlapContext });
    const bothView = await call('/cases/both-demo/relations');
    for (const relation of bothView.result.relations) {
        await call('/cases/both-demo/reviews', {
            key: relation.key, action: 'confirm', expected: 1, candidate: relation.id,
            evidence: relation.expression, reason: '两组都保留',
        });
    }
    const blocked = await call('/cases/both-demo/handoffs', { id: 'both-handoff', expected: 1 });
    console.log('\n组合核对拦截：', blocked.code, '-', blocked.message);
    assert.equal(blocked.code, 'relation_overlap');

    console.log('\n席位关系演示完成：交付的是关系要求与原文依据，行列由订座人员决定。');
} finally {
    server.closeAllConnections();
    if (server.listening) {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    await rm(root, { recursive: true, force: true });
}
