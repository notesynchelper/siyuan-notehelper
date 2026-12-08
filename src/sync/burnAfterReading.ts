/**
 * 阅后即焚（Burn After Reading）：本地成功落盘后删除云空间里的原文。
 *
 * 删除真相只来自「本轮真实写入」的文章（新建独立文档 / 真实追加进合并文档），
 * 去重跳过的不算——本地已有不代表这一轮刚写进来，删它等于替用户做了没确认过的决定。
 * 资源（图片 / 附件）本地化失败的文章正文里仍是远程链接，删云端原文后再无补救来源，
 * 所以保留在云空间不删。
 *
 * 删除阶段必须在所有分页拉完、合并消息写完之后统一执行：服务端按 offset 分页，
 * 边拉边删会让后续页整体前移、漏掉文章。
 */

import { logger } from '../utils/logger';

export interface BurnCandidate {
    id: string;
    docId: string;
}

/** 删除失败的文章：游标已越过、下轮不会再拉到，必须落盘重试 */
export interface PendingBurnDelete {
    id: string;
    docId: string;
    attempts: number;
    lastTriedAt: string;
}

export interface BurnPhaseResult {
    deleted: number;
    failed: number;
    pending: PendingBurnDelete[];
}

/** 单篇最多重试次数；超过后放弃（文章留在云空间，不影响本地） */
export const MAX_BURN_ATTEMPTS = 5;
/** 待重试队列上限，防止状态文件无限增长 */
export const MAX_PENDING_BURN_DELETES = 500;

export function normalizePendingBurnDeletes(raw: unknown): PendingBurnDelete[] {
    if (!Array.isArray(raw)) return [];
    const out: PendingBurnDelete[] = [];
    for (const r of raw) {
        if (!r || typeof r !== 'object') continue;
        const rec = r as Partial<PendingBurnDelete>;
        if (typeof rec.id !== 'string' || !rec.id) continue;
        out.push({
            id: rec.id,
            docId: typeof rec.docId === 'string' ? rec.docId : '',
            attempts: typeof rec.attempts === 'number' && rec.attempts >= 0 ? rec.attempts : 0,
            lastTriedAt: typeof rec.lastTriedAt === 'string' ? rec.lastTriedAt : '',
        });
    }
    return out;
}

/**
 * 逐篇删除云端原文（串行，删除接口是破坏性操作，不并发也不切备用线路重发）。
 * 本轮候选 + 上轮遗留的待重试一起处理；deleteFn 失败（返回 false 或抛错）的进入待重试。
 */
export async function runBurnDeletePhase(
    candidates: BurnCandidate[],
    previousPending: PendingBurnDelete[],
    deleteFn: (articleId: string) => Promise<boolean>,
    nowIso: string = new Date().toISOString(),
): Promise<BurnPhaseResult> {
    const queue = new Map<string, PendingBurnDelete>();
    for (const p of previousPending) queue.set(p.id, { ...p });
    for (const c of candidates) {
        const prev = queue.get(c.id);
        queue.set(c.id, { id: c.id, docId: c.docId, attempts: prev?.attempts ?? 0, lastTriedAt: prev?.lastTriedAt ?? '' });
    }

    let deleted = 0;
    let failed = 0;
    const pending: PendingBurnDelete[] = [];
    for (const rec of queue.values()) {
        let ok = false;
        try {
            ok = await deleteFn(rec.id);
        } catch (error) {
            logger.warn(`[阅后即焚] 删除云端文章异常: ${rec.id}`, error);
        }
        if (ok) {
            deleted++;
            continue;
        }
        failed++;
        const attempts = rec.attempts + 1;
        if (attempts >= MAX_BURN_ATTEMPTS) {
            logger.warn(`[阅后即焚] 云端文章 ${rec.id} 删除失败 ${attempts} 次，放弃重试（本地文档不受影响）`);
            continue;
        }
        pending.push({ ...rec, attempts, lastTriedAt: nowIso });
    }

    return { deleted, failed, pending: pending.slice(-MAX_PENDING_BURN_DELETES) };
}
