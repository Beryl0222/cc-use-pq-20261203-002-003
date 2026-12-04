import { absent, conflict, invalid, own, type Analysis, type Candidate, type Context, type Evidence, type Polarity, type Relation } from '../types.js';
import { interpret } from '../semantics/interpret.js';
import { validateEvidence } from '../language/normalization.js';
import type { Policy } from '../language/policy.js';

export interface Revision {
    number: number;
    text: string;
    context: Context;
    analysis: Analysis;
    addedBy: string;
    reviews: Review[];
}

export interface Review {
    key: string;
    action: 'confirm' | 'dismiss';
    candidate?: string;
    polarity?: Exclude<Polarity,'unknown'>;
    evidence?: Evidence;
    reason: string;
    actor: string;
    revision: number;
}

export interface DeskCase {
    id: string;
    revisions: Revision[];
    deliveries: Handoff[];
}

export interface HandoffLine {
    topic: string;
    traveler: string;
    leg: string;
    polarity: Polarity;
    strength: string;
    evidence: Evidence[];
    conditional: { polarity: Polarity; evidence: Evidence[] }[];
    reviewed: boolean;
}

/** 交接中的多人关系整体：成员名单与适用区间完整，订座人员据此决定行列。 */
export interface HandoffRelation {
    key: string;
    id: string;
    kind: Relation['kind'];
    members: string[];
    anchor?: string;
    legs: string[];
    interval: Relation['interval'];
    strength: string;
    evidence: Evidence[];
    reviewed: boolean;
}

export interface Handoff {
    id: string;
    revision: number;
    policyVersion: string;
    reviewer: string;
    lines: HandoffLine[];
    /** 多人席位关系，按完整成员组合与区间整体交接 */
    relations: HandoffRelation[];
    dismissed: string[];
    nonBinding: boolean;
}

export function caseById(cases: Record<string,DeskCase>, id: string) {
    return own(cases,id) ?? absent('case_missing','找不到该工单');
}

export function current(record: DeskCase, expected?: number): Revision {
    const result = record.revisions.at(-1)!;
    if (expected !== undefined && result.number !== expected) {
        conflict('revision_changed','来件已被更新，请重新读取分析和原文');
    }
    return result;
}

export function addRevision(record: DeskCase, text: string, context: Context, policy: Policy, by: string) {
    const next = {
        number: (record.revisions.at(-1)?.number ?? 0) + 1,
        text,
        context,
        analysis: interpret(text,policy,context),
        addedBy: by,
        reviews: [],
    };
    record.revisions.push(next);
    return next;
}

interface ReviewInput {
    key: string;
    action: Review['action'];
    candidate?: string;
    polarity?: Exclude<Polarity,'unknown'>;
    evidence?: Evidence;
    reason: string;
}

function reviewRelation(revision: Revision, relation: Relation, input: ReviewInput, actor: string) {
    if (input.action === 'confirm') {
        if (relation.reason === 'unresolved_members') {
            invalid('relation_members_unresolved','该关系中的代称还没有确定具体成员，请先修改留言登记明确姓名');
        }
        if (input.candidate && input.candidate !== relation.id && input.candidate !== relation.key) {
            invalid('review_basis','确认席位关系须选择该关系本身（关系编号或关系键）');
        }
        if (!input.evidence || !validateEvidence(revision.text,input.evidence)) {
            invalid('review_basis','确认席位关系须提供可定位的原文依据');
        }
        const basis = input.evidence;
        const coversExpression = basis.start <= relation.expression.start && basis.end >= relation.expression.end;
        if (!coversExpression) {
            invalid('unrelated_evidence','确认依据须覆盖该关系的席位表达（如“坐一起”“同排”“分开”）');
        }
    } else if (input.candidate || input.polarity || input.evidence) {
        invalid('dismiss_basis','忽略该项时只保存处理理由');
    }
    const saved = { ...input, actor, revision: revision.number };
    revision.reviews.push(saved);
    return saved;
}

export function review(revision: Revision, input: ReviewInput, actor: string) {
    const decision = revision.analysis.decisions.find(item => item.key === input.key);
    const relation = decision ? undefined : revision.analysis.relations.find(item => item.key === input.key);
    if (!decision && !relation) {
        absent('decision_missing','当前版本没有这项判读或席位关系');
    }
    if (relation) {
        return reviewRelation(revision, relation, input, actor);
    }
    const candidateIds = new Set([decision!.primary,...decision!.fallback,...decision!.alternatives]
        .flatMap(item => item ? [item.id] : []));
    if (input.action === 'confirm') {
        if (!input.candidate || !candidateIds.has(input.candidate) || !input.polarity || !input.evidence
            || !validateEvidence(revision.text,input.evidence)) {
            invalid('review_basis','确认须选择当前判读的具体候选，并定位准确原文');
        }
        const selected = revision.analysis.candidates.find(item => item.id === input.candidate)!;
        const anchored = selected.findings.some(f => f.kind === 'topic'
            && f.evidence.start >= input.evidence!.start && f.evidence.end <= input.evidence!.end);
        if (!anchored || selected.tier !== 'primary' || selected.source !== 'direct') {
            invalid('unrelated_evidence','确认依据须覆盖所选原始要求，且不能选引述或备选条件');
        }
    } else if (input.candidate || input.polarity || input.evidence) {
        invalid('dismiss_basis','忽略该项时只保存处理理由');
    }
    const saved = { ...input, actor, revision: revision.number };
    revision.reviews.push(saved);
    return saved;
}

function citations(candidate: Candidate): Evidence[] {
    const entries = new Map<string,Evidence>();
    for (const { evidence } of candidate.findings) {
        entries.set(evidence.start + ':' + evidence.end,evidence);
    }
    return [...entries.values()].sort((a,b) => a.start - b.start || a.end - b.end);
}

function evidenceList(values: Evidence[]): Evidence[] {
    const entries = new Map<string,Evidence>();
    for (const evidence of values) {
        entries.set(evidence.start + ':' + evidence.end + ':' + evidence.text,evidence);
    }
    return [...entries.values()].sort((a,b) => a.start - b.start || a.end - b.end);
}

export function pendingKeys(revision: Revision): string[] {
    const latest = new Map(revision.reviews.map(item => [item.key,item]));
    const decisions = revision.analysis.decisions
        .filter(item => item.status === 'review' && !latest.has(item.key))
        .map(item => item.key);
    const relations = revision.analysis.relations
        .filter(item => item.status === 'review' && !latest.has(item.key))
        .map(item => item.key);
    return [...decisions, ...relations];
}

function pending(revision: Revision) {
    return pendingKeys(revision);
}

export function openReview(revision: Revision) {
    const done = new Map(revision.reviews.map(item => [item.key,item]));
    return {
        revision: revision.number,
        waiting: pending(revision),
        completed: [...done.values()],
        notices: revision.analysis.notices,
    };
}

export function handoff(record: DeskCase, expected: number, id: string, actor: string) {
    const revision = current(record,expected);
    if (record.deliveries.some(p => p.id === id)) {
        conflict('handoff_exists','此交接编号已经使用');
    }
    if (revision.analysis.notices.some(item => ['unclosed_quote','replacement_unbound','condition_unbound'].includes(item.code))) {
        conflict('unresolved_text','留言中存在未定位的引述、更改或备选条件，需要先更新工单文字');
    }
    const waiting = pending(revision);
    if (waiting.length) {
        conflict('review_pending','存在尚未确认的席位表达：' + waiting.join(', '));
    }

    const lines: HandoffLine[] = [];
    const dismissed: string[] = [];
    const latest = new Map(revision.reviews.map(item => [item.key,item]));
    for (const decision of revision.analysis.decisions) {
        const previous = latest.get(decision.key);
        if (previous?.action === 'dismiss') {
            dismissed.push(decision.key);
            continue;
        }
        const candidate = previous?.candidate
            ? revision.analysis.candidates.find(item => item.id === previous.candidate) : decision.primary;
        if (!candidate || (!previous && candidate.polarity === 'unknown')) {
            conflict('unexpected_review','该偏好还没有可用的办理依据');
        }
        lines.push({
            topic: decision.topic,
            traveler: decision.traveler,
            leg: decision.leg,
            polarity: previous?.polarity ?? candidate.polarity,
            strength: candidate.strength,
            evidence: previous?.evidence ? [previous.evidence] : citations(candidate),
            conditional: decision.fallback.filter(item => item.polarity !== 'unknown')
                .map(item => ({ polarity: item.polarity, evidence: citations(item) })),
            reviewed: Boolean(previous),
        });
    }
    const relations: HandoffRelation[] = [];
    for (const relation of revision.analysis.relations) {
        const previous = latest.get(relation.key);
        if (previous?.action === 'dismiss') {
            dismissed.push(relation.key);
            continue;
        }
        if (relation.status === 'review' && !previous) {
            conflict('review_pending','存在尚未确认的席位关系：' + relation.key);
        }
        if (relation.members.length < 2) {
            conflict('relation_incomplete','席位关系缺少完整成员组合：' + relation.key);
        }
        relations.push({
            key: relation.key,
            id: relation.id,
            kind: relation.kind,
            members: relation.members,
            ...(relation.anchor ? { anchor: relation.anchor } : {}),
            legs: relation.legs,
            interval: relation.interval,
            strength: relation.strength,
            evidence: previous?.evidence ? [previous.evidence] : evidenceList(relation.evidence),
            reviewed: Boolean(previous),
        });
    }

    // 交接前核对组合：两条区间重叠且互斥的关系若都被保留，不能当作已解决的整体交出。
    const includedRelationKeys = new Set(relations.map(item => item.key));
    for (const conflictItem of revision.analysis.relationConflicts) {
        if (conflictItem.keys.every(key => includedRelationKeys.has(key))) {
            conflict('relation_overlap',
                '同一成员组合在重叠区间上仍有冲突关系（' + conflictItem.keys.join(' 与 ')
                + '），请复核确认其中一组、忽略另一组，或修订留言缩短区间');
        }
    }

    const sides = new Map<string,Set<string>>();
    for (const line of lines.filter(item => item.polarity === 'favor' && ['window','aisle'].includes(item.topic))) {
        const slot = line.traveler + '/' + line.leg;
        const topics = sides.get(slot) ?? new Set();
        topics.add(line.topic);
        if (topics.size > 1) {
            conflict('exclusive_seat','同一旅客同段不能同时确认靠窗与靠过道');
        }
        sides.set(slot,topics);
    }
    const result: Handoff = {
        id,revision:revision.number,policyVersion:revision.analysis.policyVersion,
        reviewer:actor,lines,relations,dismissed,nonBinding:true,
    };
    record.deliveries.push(result);
    return result;
}
