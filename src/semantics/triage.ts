import { compareStrings, sortedUnique, type Analysis, type Candidate, type Context, type Decision, type Evidence, type RelationKind, type Topic } from '../types.js';
import { relationKindLabels } from './relations.js';

interface Question {
    code: string;
    topic?: Topic;
    traveler: string;
    leg: string;
    decisions: string[];
    question: string;
    evidence: Evidence[];
    /** 该问题对应的是多人席位关系整体 */
    kind?: 'decision' | 'relation';
    relationKeys?: string[];
    relationKind?: RelationKind;
    members?: string[];
    legs?: string[];
}

interface Disposition {
    phase: 'ready' | 'clarify' | 'edit' | 'empty';
    questions: Question[];
    structural: Analysis['notices'];
    actionable: number;
    contextual: number;
    relationTotal: number;
    relationActionable: number;
}

const names: Record<Topic,string> = {
    quiet: '静音车厢',
    window: '靠窗',
    aisle: '靠过道',
    adjacent: '相邻座位',
    accessible: '无障碍席',
    forward: '顺行座位',
};

const editCodes = new Set(['unclosed_quote','condition_unbound','replacement_unbound']);

function language(item: Decision, candidates: Candidate[]): {code: string; question: string} {
    const name = names[item.topic];
    if (item.reason === 'exclusive_seat') {
        return { code:'seat_side',question:'这段车程需要靠窗还是靠过道？' };
    }
    if (item.reason === 'contradiction') {
        return { code:'conflicting_attitude',question:`同一段留言对${name}有两种要求，请确认最后希望怎样安排。` };
    }
    if (item.reason === 'fallback_without_primary') {
        return { code:'missing_primary',question:`留言提到用${name}作为备选，第一选择是什么？` };
    }
    if (item.reason === 'unclear_fallback') {
        return { code:'fallback_attitude',question:`第一选择没有余位时，对${name}是希望安排、希望避开，还是都可以？` };
    }
    const inferred = new Set(candidates.map(value => value.reason));
    if (inferred.has('nested_negation') || inferred.has('mixed_cues')) {
        return { code:'unclear_attitude',question:`请用一句话确认对${name}的实际要求。` };
    }
    if (inferred.has('question')) {
        return { code:'question_or_request',question:`您是在询问${name}的情况，还是有明确的安排要求？` };
    }
    return { code:'missing_attitude',question:`对${name}是希望安排、希望避开，还是都可以？` };
}

function evidenceFor(candidates: Candidate[]) {
    const citations = new Map<string,Evidence>();
    for (const candidate of candidates) {
        for (const {evidence} of candidate.findings) {
            citations.set(evidence.start + ':' + evidence.end,evidence);
        }
    }
    return [...citations.values()].sort((a,b) => a.start - b.start || a.end - b.end);
}

function mergeEvidence(lists: Evidence[][]): Evidence[] {
    const citations = new Map<string,Evidence>();
    for (const list of lists) {
        for (const evidence of list) {
            citations.set(evidence.start + ':' + evidence.end + ':' + evidence.text, evidence);
        }
    }
    return [...citations.values()].sort((a,b) => a.start - b.start || a.end - b.end);
}

function locate(decision: Decision, context: Context) {
    const traveler = context.travelers.find(item => item.id === decision.traveler);
    const leg = context.legs.find(item => item.id === decision.leg);
    const labels = [traveler?.aliases[0],leg?.aliases[0]].filter(Boolean);
    return labels.length ? '关于' + labels.join('在') + '：' : '';
}

function labelOf(context: Context, kind: 'travelers' | 'legs', id: string): string {
    const item = context[kind].find(value => value.id === id);
    return item?.aliases[0] ?? id;
}

function relationQuestions(analysis: Analysis, context: Context, recognized: Set<string>): Question[] {
    const questions: Question[] = [];
    const pendingRelations = analysis.relations.filter(item => item.status === 'review' && !recognized.has(item.key));
    const pendingKeys = new Set(pendingRelations.map(item => item.key));

    // 区间重叠冲突：把共同造成矛盾的两条关系合并成一个复核问题。
    for (const conflict of analysis.relationConflicts) {
        const keys = conflict.keys.filter(key => pendingKeys.has(key));
        if (!keys.length) {
            continue;
        }
        const memberLabels = conflict.sharedMembers.map(id => labelOf(context, 'travelers', id)).join('、');
        const legLabels = conflict.overlapLegs.map(id => labelOf(context, 'legs', id)).join('、');
        const kindLabels = conflict.kinds.map(kind => relationKindLabels[kind]).join('与');
        const question = `在${legLabels || '所登记行程'}的重叠区间上，${memberLabels} 的“${kindLabels}”安排互相冲突，请确认保留哪一组关系，或修改留言缩短其中一条关系的区间。`;
        questions.push({
            code: 'relation_overlap',
            traveler: conflict.sharedMembers[0] ?? '*',
            leg: conflict.overlapLegs[0] ?? '*',
            decisions: keys,
            relationKeys: conflict.keys,
            relationKind: conflict.kinds[0],
            members: conflict.sharedMembers,
            legs: conflict.overlapLegs,
            question,
            evidence: conflict.evidence,
            kind: 'relation',
        });
    }

    // 代称未解析等单条关系问题（已被冲突覆盖的不再重复提问）。
    const conflictedKeys = new Set(analysis.relationConflicts.flatMap(conflict => conflict.keys));
    for (const relation of pendingRelations) {
        if (conflictedKeys.has(relation.key)) {
            continue;
        }
        if (relation.reason === 'unresolved_members' && relation.unresolved) {
            const pronoun = relation.unresolved.text;
            questions.push({
                code: 'relation_members',
                traveler: relation.members[0] ?? '*',
                leg: relation.legs[0] ?? '*',
                decisions: [relation.key],
                relationKeys: [relation.key],
                relationKind: relation.kind,
                members: relation.members,
                legs: relation.legs,
                question: `留言中的“${pronoun}”具体指哪几位旅客？请把代称改成明确姓名或调整同行名单后重新登记，已有个人偏好不受影响。`,
                evidence: mergeEvidence([
                    [relation.unresolved.evidence],
                    [relation.expression],
                    [relation.clause],
                    relation.evidence,
                ]),
                kind: 'relation',
            });
        } else {
            const memberLabels = relation.members.map(id => labelOf(context, 'travelers', id)).join('、');
            const legLabels = relation.legs.map(id => labelOf(context, 'legs', id)).join('、');
            questions.push({
                code: 'relation_review',
                traveler: relation.members[0] ?? '*',
                leg: relation.legs[0] ?? '*',
                decisions: [relation.key],
                relationKeys: [relation.key],
                relationKind: relation.kind,
                members: relation.members,
                legs: relation.legs,
                question: `请核对 ${memberLabels} 在${legLabels || '对应行程'}上的“${relationKindLabels[relation.kind]}”关系是否按原文办理。`,
                evidence: relation.evidence,
                kind: 'relation',
            });
        }
    }
    return questions;
}

export function triage(analysis: Analysis, context: Context, resolved: Iterable<string> = []): Disposition {
    const recognized = new Set(resolved);
    const structural = analysis.notices.filter(notice => editCodes.has(notice.code));
    const grouped = new Map<string,Question>();
    const actionable = analysis.decisions.filter(item => item.status === 'usable').length;
    const contextual = analysis.candidates.filter(item => item.source === 'context').length;
    for (const item of analysis.decisions) {
        if (item.status !== 'review' || recognized.has(item.key)) {
            continue;
        }
        const options = [...item.alternatives,...item.fallback];
        const message = language(item,options);
        const group = [message.code,item.traveler,item.leg,message.code === 'seat_side' ? 'side' : item.topic].join('/');
        const pair = grouped.get(group);
        const evidence = evidenceFor(options);
        if (pair) {
            pair.decisions.push(item.key);
            const combined = new Map([...pair.evidence,...evidence].map(value => [value.start + ':' + value.end,value]));
            pair.evidence = [...combined.values()].sort((a,b) => a.start - b.start || a.end - b.end);
        } else {
            grouped.set(group,{
                code:message.code,
                topic:item.topic,
                traveler:item.traveler,
                leg:item.leg,
                decisions:[item.key],
                question:locate(item,context) + message.question,
                evidence,
                kind:'decision',
            });
        }
    }
    const relationQuestionsList = relationQuestions(analysis, context, recognized);
    for (const question of relationQuestionsList) {
        grouped.set('relation/' + question.code + '/' + question.decisions.sort().join('+'), question);
    }
    const questions = [...grouped.values()].sort((a,b) => compareStrings(a.decisions[0],b.decisions[0]));
    const decisionCompleted = analysis.decisions.some(item => recognized.has(item.key));
    const relationCompleted = analysis.relations.some(item => recognized.has(item.key));
    const completed = decisionCompleted || relationCompleted;
    const relationActionable = analysis.relations.filter(item => item.status === 'usable').length;
    return {
        phase:structural.length ? 'edit' : questions.length ? 'clarify'
            : actionable || relationActionable || completed ? 'ready' : 'empty',
        questions,
        structural,
        actionable,
        contextual,
        relationTotal: analysis.relations.length,
        relationActionable,
    };
}

export function summarizeTriage(rows: { id: string; disposition: Disposition }[]) {
    const totals: Record<Disposition['phase'],number> = { ready:0,clarify:0,edit:0,empty:0 };
    const unresolved = new Map<string,string[]>();
    for (const {id,disposition} of rows) {
        totals[disposition.phase] += 1;
        const codes = sortedUnique([
            ...disposition.questions.map(item => item.code),
            ...disposition.structural.map(item => item.code),
        ]);
        for (const code of codes) {
            const cases = unresolved.get(code) ?? [];
            cases.push(id);
            unresolved.set(code,cases);
        }
    }
    return {
        totals,
        reasons:[...unresolved].sort(([a],[b]) => compareStrings(a,b))
            .map(([code,ids]) => ({code,cases:ids.length,ids})),
    };
}
