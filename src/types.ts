export type Polarity = 'favor' | 'avoid' | 'neutral' | 'unknown';
export type Topic = 'quiet' | 'window' | 'aisle' | 'adjacent' | 'accessible' | 'forward';
export type Strength = 'request' | 'strong' | 'flexible';
export type Tier = 'primary' | 'fallback' | 'context';
export const topics: Topic[] = ['quiet', 'window', 'aisle', 'adjacent', 'accessible', 'forward'];

export interface Span {
    start: number;
    end: number;
}

export interface Evidence extends Span {
    text: string;
}

export interface Traveler {
    id: string;
    aliases: string[];
}

export interface Leg {
    id: string;
    aliases: string[];
    /** 区间在行程中的先后次序，数值越小越先；缺省按登记顺序 */
    order?: number;
    /** 区间起点名称（车站或区间名，如“东站”） */
    from?: string;
    /** 区间终点名称（如“北站”） */
    to?: string;
    /** 可选的有序坐标区间 [start, end)，用于登记相互重叠的行程区间 */
    start?: number;
    end?: number;
}

export interface Context {
    travelers: Traveler[];
    legs: Leg[];
}

/** 多人席位关系的三种语义：相邻（座位相邻）、同排（同一排，未必相邻）、分开（不得同处一组） */
export type RelationKind = 'adjacent' | 'row' | 'separate';

export interface RelationRange {
    from: string;
    to: string;
    evidence: Evidence;
}

export interface RelationInterval {
    /** 关系适用的登记行程编号；未登记行程或默认全覆盖时可能为 '*' */
    legs: string[];
    /** 原文中“东站到北站”形式的站间范围 */
    range?: RelationRange;
}

export interface RelationMemberRef {
    id: string;
    /** 成员名称或解析该成员的代称原文出处 */
    evidence: Evidence;
    /** 该成员由代称解析而来（如“两人”） */
    resolvedByPronoun?: boolean;
}

export type RelationStatus = 'usable' | 'review';
export type RelationReason = 'unresolved_members' | 'interval_overlap';

export interface RelationConflict {
    code: 'interval_overlap';
    /** 两条发生重叠冲突的关系键 */
    keys: [string, string];
    relationIds: [string, string];
    kinds: [RelationKind, RelationKind];
    /** 两条关系共同覆盖的具体成员（至少两人） */
    sharedMembers: string[];
    /** 重叠所涉及的登记行程编号 */
    overlapLegs: string[];
    /** 重叠的站间范围描述 */
    ranges: { from: string; to: string }[];
    /** 共同造成矛盾的双方原文表达出处 */
    evidence: Evidence[];
}

export interface Relation {
    id: string;
    /** 复核与交接使用的稳定键，如 relation/r1 */
    key: string;
    kind: RelationKind;
    /** 具体成员编号，按原文出现顺序保留，不做传递闭包 */
    members: string[];
    memberRefs: RelationMemberRef[];
    /** “阿华跟着小纪”中被跟随、作为参照的成员 */
    anchor?: string;
    /** 影响哪些区间（登记行程编号） */
    legs: string[];
    interval: RelationInterval;
    /** 关系用语本身的出处，如“坐一起”“同排”“分开” */
    expression: Evidence;
    /** 所在分句的完整出处 */
    clause: Evidence;
    /** 该关系的全部可定位出处（成员、行程、关系用语） */
    evidence: Evidence[];
    findings: Finding[];
    strength: Strength;
    source: 'direct' | 'context';
    status: RelationStatus;
    reason?: RelationReason;
    /** 未能确定具体指向的代称（如“两人”） */
    unresolved?: { text: string; evidence: Evidence; wanted: number };
    /** 与本关系有关的区间重叠冲突 */
    conflicts: RelationConflict[];
}

export interface Finding {
    kind: 'topic' | 'cue' | 'condition' | 'traveler' | 'leg' | 'countermand';
    evidence: Evidence;
}

export interface Candidate {
    id: string;
    topic: Topic;
    polarity: Polarity;
    strength: Strength;
    tier: Tier;
    travelers: string[];
    legs: string[];
    clause: Evidence;
    findings: Finding[];
    source: 'direct' | 'context';
    reason?: string;
}

export interface Decision {
    key: string;
    topic: Topic;
    traveler: string;
    leg: string;
    primary?: Candidate;
    fallback: Candidate[];
    alternatives: Candidate[];
    status: 'usable' | 'review';
    reason?: string;
}

export interface Analysis {
    policyVersion: string;
    candidates: Candidate[];
    decisions: Decision[];
    /** 多人之间的席位关系（相邻/同排/分开），每条都是带成员与适用区间的整体 */
    relations: Relation[];
    /** 关系之间因成员组合与区间重叠产生的复核冲突 */
    relationConflicts: RelationConflict[];
    notices: Notice[];
}

export interface Notice {
    code: string;
    detail: string;
    evidence?: Evidence;
}

export class Problem extends Error {
    constructor(readonly status: number, readonly code: string, message: string) {
        super(message);
    }
}

export function invalid(code: string, message: string): never {
    throw new Problem(422, code, message);
}

export function conflict(code: string, message: string): never {
    throw new Problem(409, code, message);
}

export function absent(code: string, message: string): never {
    throw new Problem(404, code, message);
}

export function compareStrings(a: string, b: string) {
    return a < b ? -1 : a > b ? 1 : 0;
}

export function own<T>(record: Record<string, T>, key: string): T | undefined {
    return Object.hasOwn(record, key) ? record[key] : undefined;
}

export function sortedUnique(values: string[]): string[] {
    return [...new Set(values)].sort(compareStrings);
}
