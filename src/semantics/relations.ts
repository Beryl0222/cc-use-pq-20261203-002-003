import {
    compareStrings,
    type Context,
    type Evidence,
    type Relation,
    type RelationConflict,
    type RelationKind,
    type RelationMemberRef,
} from '../types.js';
import { literal, normalize, source, type Normalized } from '../language/normalization.js';
import { effectiveTokens, split, type Clause } from '../language/clauses.js';
import { compile, type Token } from '../language/lexicon.js';
import type { Policy } from '../language/policy.js';
import { clauseScope, defaults, targetIds, topicScope, type ScopeState } from './scopes.js';

/**
 * 多人席位关系判读。
 *
 * 关系是带具体成员与适用区间的整体：甲-乙相邻、乙-丙相邻只会得到两条显式边，
 * 不会推出甲-丙相邻；相邻/同排/分开是三种不同语义。两条关系在同一成员组合上、
 * 且适用区间重叠而态度互斥时，形成可溯源的复核冲突。
 */

interface PhraseGroup {
    kind: RelationKind;
    follow?: boolean;
    words: string[];
}

const phraseGroups: PhraseGroup[] = [
    {
        kind: 'separate',
        words: [
            '千万别坐一起', '明确不要坐一起', '不能安排坐一起', '不要坐一起', '别坐一起',
            '不坐一起', '不能坐一起', '不准坐一起', '不要挨着坐', '别挨着坐',
            '不要挨在一起', '别挨在一起', '不要挨着', '别挨着', '不要相邻', '别相邻',
            '不要连座', '别连座', '不要同排', '别同排', '不要同排座', '别同排座',
            '要分开坐', '需要分开坐', '得分开坐', '分开坐', '要分开', '需要分开',
            '得分开', '分开', '隔开坐', '隔开', '隔开来', '不在一起', '别在一起', '不要在一起',
        ],
    },
    {
        kind: 'row',
        words: [
            '同一个排', '同一排座', '坐同一排', '坐在同一排', '同一排', '同排座位',
            '同排座', '一排座位', '一排座', '坐一排', '坐在一排', '同排', '一排',
        ],
    },
    {
        kind: 'adjacent',
        words: [
            '相邻座位', '相邻座', '坐一起', '坐一块儿', '坐一块', '挨在一起', '挨一块',
            '挨一块儿', '挨着坐', '挨着', '挨近', '紧挨在一起', '紧挨着', '紧挨',
            '相邻', '连座', '连坐', '邻座', '坐邻座', '靠一起', '靠一块儿', '靠一块',
            '坐一块去',
        ],
    },
    {
        kind: 'adjacent',
        follow: true,
        words: ['跟着坐', '跟着', '跟随', '跟紧', '跟着来'],
    },
];

const rangePattern =
    /(?<![\p{L}\p{N}])(?:只在|就在|仅在|在|从|由|自)?([\p{L}\p{N}]{1,6}?)(到|至|—|–|~|-)([\p{L}\p{N}]{1,6}?)(?=这段|这一段|这一?段|这区间|区间|之间|以内|以前|之前|之后|[，,。；;、！？\s]|的|$)/gu;
const quantifierPattern =
    /(?:(两|二|2|俩)(?:个)?(人|位|名|同学|学生|老师)?|(三|3|四|4|五|5|六|6|七|7|八|8|九|9|十|10|十一|11|十二|12)(?:个)?(人|位|名|同学|学生|老师)?)/gu;

interface MarkerHit {
    start: number;
    end: number;
    word: string;
    kind: RelationKind;
    follow: boolean;
}

interface Mention {
    id: string;
    pos: number;
}

type NamedToken = Token & { kind: 'traveler' | 'leg'; id: string };

interface Unresolved {
    text: string;
    evidence: Evidence;
    wanted: number;
}

interface Draft {
    ordinal: number;
    marker: MarkerHit;
    kind: RelationKind;
    members: string[];
    memberRefs: RelationMemberRef[];
    anchor?: string;
    legs: string[];
    range?: Relation['interval']['range'];
    unresolved?: Unresolved;
    clause: Evidence;
    expression: Evidence;
    evidence: Evidence[];
    strength: Relation['strength'];
}

export interface RelationExtraction {
    relations: Relation[];
    conflicts: RelationConflict[];
    /** 已被关系整体承接的相邻主题 token 键（clauseOrdinal:start:end） */
    consumedTopicKeys: Set<string>;
}

function overlap(a: SpanLike, b: SpanLike): boolean {
    return a.start < b.end && b.start < a.end;
}

interface SpanLike {
    start: number;
    end: number;
}

function markerHits(clause: Clause, text: string): MarkerHit[] {
    const hits: MarkerHit[] = [];
    for (const token of clause.tokens) {
        if (token.kind === 'topic' && token.term.topic === 'adjacent') {
            hits.push({ start: token.start, end: token.end, word: text.slice(token.start, token.end), kind: 'adjacent', follow: false });
        }
    }
    for (const group of phraseGroups) {
        for (const word of group.words) {
            let from = clause.start;
            for (;;) {
                const at = text.indexOf(word, from);
                if (at < 0 || at + word.length > clause.end) {
                    break;
                }
                hits.push({ start: at, end: at + word.length, word, kind: group.kind, follow: group.follow ?? false });
                from = at + Math.max(1, word.length);
            }
        }
    }
    const direct = hits.filter(hit => !clause.quoted.some(quote => overlap(hit, quote)));
    // 重叠时保留更长、更靠左的表达（“不要坐一起”优先于其中的“坐一起”）。
    direct.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
    const kept: MarkerHit[] = [];
    for (const hit of direct) {
        if (kept.some(existing => overlap(existing, hit))) {
            continue;
        }
        kept.push(hit);
    }
    return kept.sort((a, b) => a.start - b.start);
}

function parseRangeLabel(value: string): { from: string; to: string } | undefined {
    const normalized = literal(value);
    const match = /^(.{1,10}?)(?:到|至|—|–)(.{1,10})$/u.exec(normalized);
    if (!match) {
        return undefined;
    }
    return { from: match[1], to: match[2] };
}

/** 由登记行程的起终点与“X到Y”别名构造线性站名坐标链。 */
export function buildStationChain(context: Context, extraRanges: { from: string; to: string }[] = []): Map<string, number> {
    const edges: { from: string; to: string; order: number }[] = [];
    const legOrder = new Map<string, number>();
    context.legs.forEach((leg, index) => {
        const order = leg.order ?? index;
        legOrder.set(leg.id, order);
        if (leg.from && leg.to) {
            edges.push({ from: literal(leg.from), to: literal(leg.to), order });
        }
        for (const alias of leg.aliases) {
            const range = parseRangeLabel(alias);
            if (range) {
                edges.push({ from: range.from, to: range.to, order });
            }
        }
    });
    extraRanges.forEach((range, index) => {
        edges.push({ from: literal(range.from), to: literal(range.to), order: 10000 + index });
    });
    const nodes = new Set<string>();
    const graph = new Map<string, Set<string>>();
    const indegree = new Map<string, number>();
    const nodeOrder = new Map<string, number>();
    for (const edge of edges) {
        if (!edge.from || !edge.to || edge.from === edge.to) {
            continue;
        }
        nodes.add(edge.from);
        nodes.add(edge.to);
        nodeOrder.set(edge.from, Math.min(nodeOrder.get(edge.from) ?? Number.MAX_SAFE_INTEGER, edge.order));
        nodeOrder.set(edge.to, Math.min(nodeOrder.get(edge.to) ?? Number.MAX_SAFE_INTEGER, edge.order));
        const outgoing = graph.get(edge.from) ?? new Set<string>();
        if (!outgoing.has(edge.to)) {
            outgoing.add(edge.to);
            graph.set(edge.from, outgoing);
            indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
        }
        indegree.set(edge.from, indegree.get(edge.from) ?? 0);
    }
    const positions = new Map<string, number>();
    let position = 0;
    const ready = [...nodes].filter(node => (indegree.get(node) ?? 0) === 0)
        .sort((a, b) => (nodeOrder.get(a) ?? 0) - (nodeOrder.get(b) ?? 0) || compareStrings(a, b));
    while (ready.length) {
        ready.sort((a, b) => (nodeOrder.get(a) ?? 0) - (nodeOrder.get(b) ?? 0) || compareStrings(a, b));
        const node = ready.shift()!;
        if (positions.has(node)) {
            continue;
        }
        positions.set(node, position++);
        for (const next of graph.get(node) ?? []) {
            const remaining = (indegree.get(next) ?? 1) - 1;
            indegree.set(next, remaining);
            if (remaining === 0) {
                ready.push(next);
            }
        }
    }
    // 环或孤立节点的兜底编号。
    for (const node of [...nodes].sort(compareStrings)) {
        if (!positions.has(node)) {
            positions.set(node, position++);
        }
    }
    return positions;
}

type Band =
    | { space: 'wild' }
    | { space: 'leg'; id: string }
    | { space: 'numeric'; lo: number; hi: number }
    | { space: 'station'; lo: number; hi: number };

function intervalBands(interval: Relation['interval'], context: Context, chain: Map<string, number>): Band[] {
    const bands: Band[] = [];
    for (const legId of interval.legs) {
        if (legId === '*') {
            bands.push({ space: 'wild' });
            continue;
        }
        const leg = context.legs.find(item => item.id === legId);
        if (!leg) {
            bands.push({ space: 'leg', id: legId });
            continue;
        }
        const coordStart = leg.start;
        const coordEnd = leg.end;
        if (typeof coordStart === 'number' && typeof coordEnd === 'number'
            && Number.isSafeInteger(coordStart) && Number.isSafeInteger(coordEnd) && coordEnd > coordStart) {
            bands.push({ space: 'numeric', lo: coordStart, hi: coordEnd });
        } else if (leg.from && leg.to && chain.has(literal(leg.from)) && chain.has(literal(leg.to))) {
            bands.push({ space: 'station', lo: chain.get(literal(leg.from))!, hi: chain.get(literal(leg.to))! });
        } else {
            const aliasRange = leg.aliases.map(parseRangeLabel).find((item): item is NonNullable<typeof item> => Boolean(item));
            if (aliasRange && chain.has(aliasRange.from) && chain.has(aliasRange.to)) {
                bands.push({ space: 'station', lo: chain.get(aliasRange.from)!, hi: chain.get(aliasRange.to)! });
            } else if (typeof leg.order === 'number' && Number.isSafeInteger(leg.order)) {
                bands.push({ space: 'numeric', lo: leg.order, hi: leg.order + 1 });
            } else {
                bands.push({ space: 'leg', id: legId });
            }
        }
    }
    if (interval.range) {
        const from = literal(interval.range.from);
        const to = literal(interval.range.to);
        if (chain.has(from) && chain.has(to)) {
            bands.push({ space: 'station', lo: chain.get(from)!, hi: chain.get(to)! });
        }
    }
    return bands;
}

function bandsOverlap(a: Band, b: Band): boolean {
    if (a.space === 'wild' || b.space === 'wild') {
        return true;
    }
    if (a.space === 'leg' && b.space === 'leg') {
        return a.id === b.id;
    }
    if (a.space === 'leg' || b.space === 'leg') {
        // 具名行程段与坐标区间无法直接比较时，不臆造重叠。
        return false;
    }
    if (a.space !== b.space) {
        return false;
    }
    return a.lo < b.hi && b.lo < a.hi;
}

export function intervalsOverlap(a: Relation['interval'], b: Relation['interval'], context: Context, chain: Map<string, number>): boolean {
    const left = intervalBands(a, context, chain);
    const right = intervalBands(b, context, chain);
    return left.some(bandA => right.some(bandB => bandsOverlap(bandA, bandB)));
}

const incompatible: Record<RelationKind, RelationKind[]> = {
    adjacent: ['separate'],
    row: ['separate'],
    separate: ['adjacent', 'row'],
};

function quantifierCount(match: RegExpExecArray): { count: number; word: string } {
    if (match[1] === '俩') {
        return { count: 2, word: match[0] };
    }
    const first = match[1] ?? match[3];
    const count = first === '两' || first === '二' || first === '2' ? 2
        : first === '三' || first === '3' ? 3
        : first === '四' || first === '4' ? 4
        : first === '五' || first === '5' ? 5
        : first === '六' || first === '6' ? 6
        : first === '七' || first === '7' ? 7
        : first === '八' || first === '8' ? 8
        : first === '九' || first === '9' ? 9
        : first === '十' ? 10
        : first === '十一' ? 11
        : first === '十二' ? 12 : 2;
    return { count, word: match[0] };
}

function dedupeEvidence(values: Evidence[]): Evidence[] {
    const map = new Map<string, Evidence>();
    for (const evidence of values) {
        map.set(evidence.start + ':' + evidence.end + ':' + evidence.text, evidence);
    }
    return [...map.values()].sort((a, b) => a.start - b.start || a.end - b.end);
}

export function extractRelations(document: Normalized, tokens: Token[], clauses: Clause[], context: Context): RelationExtraction {
    const text = document.text;
    const drafts: Draft[] = [];
    const mentions: Mention[] = [];
    let scopes: ScopeState = defaults(context);
    let block = -1;

    for (const clause of clauses) {
        if (clause.block !== block) {
            scopes = defaults(context);
            block = clause.block;
        }
        const directTokens = effectiveTokens(clause);
        for (const token of directTokens) {
            if (token.kind === 'traveler') {
                mentions.push({ id: token.id, pos: token.start });
            }
        }
        const report = directTokens.find(token => token.kind === 'connector' && token.term.kind === 'report');
        const hits = markerHits(clause, text);
        for (const marker of hits) {
            // 引述与“客服说/页面写着”之后的转述不形成可交接关系。
            if (clause.quoted.some(quote => overlap(marker, quote))) {
                continue;
            }
            if (report && marker.start >= report.end) {
                continue;
            }
            const synthetic: Token = {
                kind: 'topic', word: marker.word,
                term: { word: marker.word, topic: 'adjacent' },
                start: marker.start, end: marker.end,
            };
            const scope = topicScope(text, clause, synthetic, scopes);

            // 文本中的“X到Y”站间范围：优先采用已登记的区间别名 token（坐标与出处可靠），
            // 其次用带边界的保守扫描补充未登记区间。
            let range: Relation['interval']['range'] | undefined;
            const clauseLegTokens = directTokens.filter((token): token is NamedToken => token.kind === 'leg');
            const registeredRanges = clauseLegTokens
                .map(token => ({ token, parsed: parseRangeLabel(token.word) }))
                .filter((item): item is { token: NamedToken; parsed: { from: string; to: string } } => Boolean(item.parsed));
            const gapToMarker = (token: SpanLike) =>
                token.end <= marker.start ? marker.start - token.end : token.start >= marker.end ? token.start - marker.end : 0;
            const nearestRegistered = registeredRanges
                .sort((a, b) => gapToMarker(a.token) - gapToMarker(b.token) || a.token.start - b.token.start)[0];
            if (nearestRegistered) {
                range = {
                    from: nearestRegistered.parsed.from,
                    to: nearestRegistered.parsed.to,
                    evidence: source(document, nearestRegistered.token),
                };
            } else {
                rangePattern.lastIndex = 0;
                const clauseSlice = text.slice(clause.start, clause.end);
                let rangeMatch: RegExpExecArray | null;
                const rawHits: { match: RegExpExecArray; absolute: number }[] = [];
                while ((rangeMatch = rangePattern.exec(clauseSlice)) !== null) {
                    const match = rangeMatch;
                    if (match[0].length === 0) {
                        rangePattern.lastIndex += 1;
                        continue;
                    }
                    const absolute = clause.start + match.index;
                    const span = { start: absolute, end: absolute + match[0].length };
                    if (clause.quoted.some(quote => overlap(span, quote))) {
                        continue;
                    }
                    if (clauseLegTokens.some(token => overlap(token, span))) {
                        continue;
                    }
                    rawHits.push({ match, absolute });
                }
                const nearestRaw = rawHits
                    .sort((a, b) => Math.abs(a.absolute - marker.start) - Math.abs(b.absolute - marker.start))[0];
                if (nearestRaw) {
                    const end = nearestRaw.absolute + nearestRaw.match[0].length;
                    range = {
                        from: nearestRaw.match[1]!, to: nearestRaw.match[3]!,
                        evidence: source(document, { start: nearestRaw.absolute, end }),
                    };
                }
            }

            // 成员解析：显式协调姓名组。
            const memberRefs: RelationMemberRef[] = [];
            const memberIds: string[] = [];
            const addMember = (id: string, evidence: Evidence, pronoun = false) => {
                if (!memberIds.includes(id)) {
                    memberIds.push(id);
                    memberRefs.push({ id, evidence, resolvedByPronoun: pronoun || undefined });
                }
            };

            let anchor: string | undefined;
            const travelerTokens = directTokens.filter((token): token is NamedToken => token.kind === 'traveler');
            if (marker.follow) {
                const before = travelerTokens.filter(token => token.end <= marker.start).at(-1);
                if (before) {
                    addMember(before.id, source(document, before));
                }
                const after = travelerTokens.find(token => token.start >= marker.end);
                if (after) {
                    anchor = after.id;
                    addMember(after.id, source(document, after));
                }
            } else {
                for (const token of scope.travelers.tokens) {
                    if (token.kind === 'traveler' && 'id' in token) {
                        addMember(token.id, source(document, token));
                    }
                }
                // 分句内有姓名但本地作用域回退到继承组时，仍以句内姓名为准补充。
                if (!memberIds.length) {
                    for (const token of travelerTokens) {
                        addMember(token.id, source(document, token));
                    }
                }
            }

            // 代称数量词：两人/二人/两个人/仨人 等。
            let unresolved: Unresolved | undefined;
            quantifierPattern.lastIndex = 0;
            const clauseText = text.slice(clause.start, clause.end);
            let qMatch: RegExpExecArray | null;
            const qHits: { match: RegExpExecArray; absolute: number }[] = [];
            while ((qMatch = quantifierPattern.exec(clauseText)) !== null) {
                if (qMatch[0].length === 0) {
                    quantifierPattern.lastIndex += 1;
                    continue;
                }
                qHits.push({ match: qMatch, absolute: clause.start + qMatch.index });
            }
            const qHit = qHits.find(item => item.absolute >= clause.start) ?? qHits[0];
            if (qHit) {
                const { count, word } = quantifierCount(qHit.match);
                const qEnd = qHit.absolute + qHit.match[0].length;
                const qEvidence = source(document, { start: qHit.absolute, end: qEnd });
                // 数量词只是对已点名组合的同位说明时（“小谭、小纪和阿华三人同排”），
                // 不再把它当作需要落地的代称。否则数量词指 count 个（除已点名者外的）人。
                if (memberIds.length < count) {
                    const namedBefore = new Set(memberIds);
                    const recent = [...mentions]
                        .filter(mention => mention.pos < qHit.absolute)
                        .reverse()
                        .map(mention => mention.id)
                        .filter((id, index, array) => array.indexOf(id) === index && !namedBefore.has(id));
                    let resolved = recent.slice(0, count);
                    if (resolved.length < count) {
                        // 只有“名单中除已点名成员外恰好补足数量”时才用登记名单补齐
                        // （如三人团里“小谭和两人”即其余两位）；否则代称指向仍需客服澄清。
                        const rosterCandidates = context.travelers
                            .map(traveler => traveler.id)
                            .filter(id => !namedBefore.has(id) && !resolved.includes(id));
                        if (rosterCandidates.length === count - resolved.length) {
                            resolved.push(...rosterCandidates);
                        }
                    }
                    for (const id of resolved) {
                        addMember(id, qEvidence, true);
                    }
                    if (resolved.length < count) {
                        unresolved = { text: word, evidence: qEvidence, wanted: count };
                    }
                }
            }

            // 没有点名任何成员时，按工作台既有约定覆盖该维度全部登记旅客。
            if (!memberIds.length && !unresolved) {
                for (const traveler of context.travelers) {
                    addMember(traveler.id, source(document, clause));
                }
            }

            if (memberIds.length < 2 && !unresolved) {
                continue;
            }

            // 区间解析：本地行程作用域 + 文本范围链接到登记行程。
            const legs = targetIds(context, scope.legs.ids, 'legs');
            if (range) {
                for (const leg of context.legs) {
                    const endpointMatch = leg.from && leg.to
                        && literal(leg.from) === range.from && literal(leg.to) === range.to;
                    const aliasMatch = leg.aliases.some(alias => {
                        const parsed = parseRangeLabel(alias);
                        return (parsed && parsed.from === range!.from && parsed.to === range!.to)
                            || literal(alias) === range!.from + '到' + range!.to
                            || literal(alias) === range!.from + '至' + range!.to;
                    });
                    if ((endpointMatch || aliasMatch) && !legs.includes(leg.id)) {
                        legs.push(leg.id);
                    }
                }
            }
            const orderedLegs = [...new Set(legs)].sort(compareStrings);

            const expression = source(document, marker);
            const clauseEvidence = source(document, clause);
            const evidence = dedupeEvidence([
                expression,
                clauseEvidence,
                ...memberRefs.map(ref => ref.evidence),
                ...scope.legs.tokens.map(token => source(document, token)),
                ...(range ? [range.evidence] : []),
                ...(unresolved ? [unresolved.evidence] : []),
            ]);

            drafts.push({
                ordinal: clause.ordinal,
                marker,
                kind: marker.kind,
                members: memberIds,
                memberRefs,
                anchor,
                legs: orderedLegs,
                range,
                unresolved,
                clause: clauseEvidence,
                expression,
                evidence,
                strength: marker.word.includes('必须') || marker.word.includes('一定') || marker.word.includes('千万')
                    ? 'strong' : marker.word.includes('就行') || marker.word.includes('也好') || marker.word.includes('可以')
                        ? 'flexible' : 'request',
            });
        }
        scopes = clauseScope(clause, scopes);
    }

    // 稳定编号：按原文位置排序。
    drafts.sort((a, b) => a.marker.start - b.marker.start || a.ordinal - b.ordinal);
    const relations: Relation[] = drafts.map((draft, index) => {
        const id = 'r' + (index + 1);
        return {
            id,
            key: 'relation/' + id,
            kind: draft.kind,
            members: draft.members,
            memberRefs: draft.memberRefs,
            ...(draft.anchor ? { anchor: draft.anchor } : {}),
            legs: draft.legs,
            interval: { legs: draft.legs, ...(draft.range ? { range: draft.range } : {}) },
            expression: draft.expression,
            clause: draft.clause,
            evidence: draft.evidence,
            findings: [],
            strength: draft.strength,
            source: 'direct',
            status: draft.unresolved ? 'review' : 'usable',
            ...(draft.unresolved ? { reason: 'unresolved_members' as const, unresolved: draft.unresolved } : {}),
            conflicts: [],
        };
    });

    const conflicts = detectRelationConflicts(relations, context);

    const consumedTopicKeys = new Set<string>();
    for (const draft of drafts) {
        const clause = clauses.find(item => item.ordinal === draft.ordinal);
        if (!clause) {
            continue;
        }
        for (const token of clause.tokens) {
            if (token.kind !== 'topic' || token.term.topic !== 'adjacent') {
                continue;
            }
            if (token.start >= draft.marker.start && token.end <= draft.marker.end) {
                consumedTopicKeys.add(clause.ordinal + ':' + token.start + ':' + token.end);
            }
        }
    }

    return { relations, conflicts, consumedTopicKeys };
}

export const relationKindLabels: Record<RelationKind, string> = {
    adjacent: '相邻',
    row: '同排',
    separate: '分开',
};

/**
 * 对已抽取的关系做组合核对：互斥语义、至少两名共同成员、适用区间重叠三者同时
 * 成立时生成冲突，并把相关关系标记为 review。返回去重后的冲突列表。
 */
export function detectRelationConflicts(relations: Relation[], context: Context): RelationConflict[] {
    const chain = buildStationChain(context, relations
        .map(relation => relation.interval.range)
        .filter((range): range is NonNullable<Relation['interval']['range']> => Boolean(range))
        .map(range => ({ from: range.from, to: range.to })));
    const conflicts: RelationConflict[] = [];
    const conflictPairs = new Set<string>();
    for (let i = 0; i < relations.length; i += 1) {
        for (let j = i + 1; j < relations.length; j += 1) {
            const a = relations[i]!;
            const b = relations[j]!;
            if (a.unresolved || b.unresolved) {
                continue;
            }
            if (!incompatible[a.kind].includes(b.kind) && !incompatible[b.kind].includes(a.kind)) {
                continue;
            }
            const sharedMembers = a.members.filter(id => b.members.includes(id)).sort(compareStrings);
            if (sharedMembers.length < 2) {
                continue;
            }
            if (!intervalsOverlap(a.interval, b.interval, context, chain)) {
                continue;
            }
            const pairKey = [a.key, b.key].sort(compareStrings).join('|');
            if (conflictPairs.has(pairKey)) {
                continue;
            }
            conflictPairs.add(pairKey);
            const overlapLegs = [...new Set([...a.legs, ...b.legs])].sort(compareStrings);
            const ranges = [a.interval.range, b.interval.range]
                .filter((range): range is NonNullable<Relation['interval']['range']> => Boolean(range))
                .map(range => ({ from: range.from, to: range.to }));
            const conflict: RelationConflict = {
                code: 'interval_overlap',
                keys: [a.key, b.key],
                relationIds: [a.id, b.id],
                kinds: [a.kind, b.kind],
                sharedMembers,
                overlapLegs,
                ranges,
                evidence: dedupeEvidence([...a.evidence, ...b.evidence, a.expression, b.expression]),
            };
            conflicts.push(conflict);
            for (const relation of [a, b]) {
                relation.status = 'review';
                relation.reason = 'interval_overlap';
                relation.conflicts.push(conflict);
            }
        }
    }
    return conflicts;
}

/** 不经过完整判读管线，直接从原文与词表提取席位关系。 */
export function interpretRelations(original: string, policy: Policy, context: Context): RelationExtraction {
    const document = normalize(original);
    const tokens = compile(policy, context).scan(document.text);
    const clauses = split(document.text, tokens);
    return extractRelations(document, tokens, clauses, context);
}

/** 关系抽取的常用别名。 */
export const parseRelations = extractRelations;
