/**
 * 文件处理器
 * 负责在思源笔记中创建和更新文档
 */

import { logger } from '../utils/logger';
import { getRuntime } from './runtimeAdapter';
import { Article } from '../utils/types';
import { PluginSettings, DEFAULT_SETTINGS } from '../settings';
import {
    renderArticleContent,
    renderWeChatMessage,
    renderFilename,
    renderFolderPath,
    renderMessageFolderPath,
    renderMergeFolderPath,
    renderSingleFilename,
    renderFrontMatter,
    renderWeChatMessageSimple,
    splitContentByTables,
    ContentSegment,
} from '../settings/template';
import { MergeMode, ImageMode } from '../utils/types';
import {
    isWeChatMessage,
    extractDateFromWeChatTitle,
    sanitizeFileName,
    formatDate,
    normalizePath,
    joinPath,
} from '../utils/util';
import { DateTime } from 'luxon';
import { IdIndex } from './idIndex';
import { DocAddressing } from './docAddressing';
import { sortArticlesByTime } from './batchSortHelper';
import { decideMergeAction, isMergedMessagePresent, MergedAnchors } from './mergedMessagePresence';
import { BurnCandidate } from './burnAfterReading';

// 思源 3.8.9 createDocWithMd 遇到缺失父文档时返回的错误文案（见 createDocument 兜底）
const MISSING_PARENT_ERROR = 'document metadata is not ready';

// 星期映射（用于图片路径变量替换）
const WEEKDAY_MAP: Record<number, string> = {
    1: '周一', 2: '周二', 3: '周三', 4: '周四',
    5: '周五', 6: '周六', 7: '周日'
};

// 可下载的文件附件扩展名（不含图片，图片由独立逻辑处理）
const DOWNLOADABLE_FILE_EXTENSIONS = new Set([
    // 文档
    'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
    'odt', 'ods', 'odp', 'rtf', 'txt', 'csv', 'tsv', 'md',
    // 压缩包
    'zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'tgz',
    // 音频
    'mp3', 'wav', 'flac', 'aac', 'ogg', 'wma', 'm4a',
    // 视频
    'mp4', 'avi', 'mkv', 'mov', 'wmv', 'flv', 'webm',
    // 电子书
    'epub', 'mobi', 'azw3',
    // 其他
    'apk', 'exe', 'dmg', 'iso', 'msi', 'deb', 'rpm',
    'json', 'xml', 'yaml', 'yml', 'toml',
    'sql', 'db', 'sqlite',
]);

// 服务端域名：来自这些域名的资源无条件本地化
const SERVICE_DOMAINS = [
    'clipfx.app',
    'sync.bijitongbu.site',
];

/**
 * 文件处理器类
 */
export class FileHandler {
    private plugin: any;  // SiYuan Plugin instance
    private settings: PluginSettings;
    private documentCache: Map<string, string>;  // 缓存文档路径到ID的映射
    // 合并文档正文缓存（docId -> kramdown），只在一轮同步内有效。
    // 「这条消息是否还在正文里」的对账要读正文，而一轮同步里同一个合并文档会被反复问到
    // （默认 12 小时回溯窗口，当天已合并的消息每轮都会重新拉一遍）。不缓存的话每条已合并
    // 消息都要整篇拉一次 kramdown，几百条消息的日文档能把本地请求量放大到几十 MB。
    // 写入该文档后必须失效（见 invalidateDocumentContent）。
    private documentContentCache: Map<string, string>;
    private idIndex: IdIndex | null = null;  // 全局 ID 索引（跨设备去重）
    private docAddressing = new DocAddressing();  // 思源 3.8.9+ 结构化文档寻址
    // 阅后即焚：本轮真实写入、可以删除云端原文的文章（只在开关开启时登记）
    private burnCandidates: BurnCandidate[] = [];
    // 阅后即焚：资源本地化失败、正文仍引用远程链接而保留在云空间的文章数
    private burnKept = 0;
    // 最近一次 processAttachments 下载失败的资源数（调用方紧接着读取）
    private lastResourceFailures = 0;

    constructor(plugin: any, settings: PluginSettings) {
        this.plugin = plugin;
        this.settings = settings;
        this.documentCache = new Map();
        this.documentContentCache = new Map();
    }

    /**
     * 设置全局 ID 索引（每次同步开始时由 SyncManager 调用）
     */
    public setIdIndex(index: IdIndex): void {
        this.idIndex = index;
    }

    /** 每轮同步开始时清空阅后即焚登记 */
    public resetBurnTracking(): void {
        this.burnCandidates = [];
        this.burnKept = 0;
    }

    public getBurnTracking(): { candidates: BurnCandidate[]; kept: number } {
        return { candidates: [...this.burnCandidates], kept: this.burnKept };
    }

    /**
     * 文章已真实写入本地后调用。资源有下载失败的不删：正文里还是远程链接，
     * 云端原文删掉后就再也没有补本地化的来源。
     */
    private recordBurnCandidate(article: Article, docId: string, resourceFailures: number): void {
        if (this.settings.burnAfterReading !== true) return;
        if (resourceFailures > 0) {
            this.burnKept++;
            logger.warn(`[阅后即焚] ${article.id} 有 ${resourceFailures} 个资源未能本地化，保留云空间原文`);
            return;
        }
        this.burnCandidates.push({ id: article.id, docId });
    }

    /**
     * 清除文档缓存（在每次同步开始时调用）
     */
    public clearDocumentCache(): void {
        this.documentCache.clear();
        this.documentContentCache.clear();
        this.docAddressing.resetPerSync();
        logger.debug('[FileHandler] Document cache cleared');
    }

    /**
     * 处理单篇文章
     * @returns 返回 { docId: string, skipped: boolean }，skipped 为 true 表示文章被跳过
     */
    async processArticle(article: Article, notebookId: string): Promise<{ docId: string, skipped: boolean }> {
        try {
            const shouldMerge = this.shouldMergeArticle(article);

            if (shouldMerge) {
                return await this.mergeArticleToFile(article, notebookId);
            } else {
                return await this.createSeparateFile(article, notebookId);
            }
        } catch (error) {
            logger.error(`Failed to process article ${article.id}:`, error);
            throw error;
        }
    }

    /**
     * 批量处理一页文章（合并类按目标文件分组、排序后写入）
     */
    async processArticleBatch(
        articles: Article[],
        notebookId: string,
        deferMergesTo?: Article[]
    ): Promise<{ created: number; skipped: number; errors: string[] }> {
        let created = 0;
        let skipped = 0;
        const errors: string[] = [];

        // 分离：需要合并的 vs 不需要合并的
        const toMerge: Article[] = [];
        const toSeparate: Article[] = [];
        for (const article of articles) {
            if (this.shouldMergeArticle(article)) {
                toMerge.push(article);
            } else {
                toSeparate.push(article);
            }
        }

        // 合并类文章：调用方给了收集器就先攒着，等整轮同步拉完再统一排序写入。
        // 必须这样做——服务端按 updated_at DESC 分页（最新的在前），而合并写入永远是往
        // 文档尾部追加；只在「本页 15 篇」内排序的话，跨页的消息会落成「段内升序、段间
        // 倒序」的乱序（实测某天 8 条消息跨 3 页 → 18:19,22:21,15:28,10:28,11:04…）。
        // 只推迟合并类：独立文件没有顺序要求，继续逐页流式写，不占内存也不拖慢反馈。
        if (deferMergesTo) {
            deferMergesTo.push(...toMerge);
            toMerge.length = 0;
        }

        // 1. 不合并的文章逐篇处理
        for (const article of toSeparate) {
            try {
                const result = await this.createSeparateFile(article, notebookId);
                if (result.skipped) skipped++; else created++;
            } catch (error) {
                errors.push(`Failed to process article ${article.id}: ${error}`);
                logger.error(`[processArticleBatch] Error processing separate article ${article.id}:`, error);
            }
        }

        // 2. 合并的文章按目标文件分组、排序后写入
        const mergeResult = await this.processMergedArticles(toMerge, notebookId);
        created += mergeResult.created;
        skipped += mergeResult.skipped;
        errors.push(...mergeResult.errors);

        return { created, skipped, errors };
    }

    /**
     * 把一批合并类文章按目标文件分组、组内按时间排序后写入。
     *
     * 拆成独立方法是为了能在【整轮同步把所有分页都拉完之后】只调用一次——这样排序作用域
     * 是「本轮全部消息」而不是「本页 15 篇」，跨页消息才能真正按时间排好。
     */
    async processMergedArticles(
        articles: Article[],
        notebookId: string
    ): Promise<{ created: number; skipped: number; errors: string[] }> {
        let created = 0;
        let skipped = 0;
        const errors: string[] = [];
        if (articles.length === 0) return { created, skipped, errors };

        const mergeGroups = new Map<string, Article[]>();
        for (const article of articles) {
            const mergeDate = isWeChatMessage(article.title)
                ? extractDateFromWeChatTitle(article.title) || article.savedAt.split('T')[0]
                : article.savedAt.split('T')[0];
            const folderPath = renderMergeFolderPath(article, this.settings);
            const filename = renderSingleFilename(mergeDate, this.settings);
            const key = joinPath(folderPath, filename);

            if (!mergeGroups.has(key)) {
                mergeGroups.set(key, []);
            }
            mergeGroups.get(key)!.push(article);
        }

        for (const [, groupArticles] of mergeGroups) {
            const sorted = sortArticlesByTime(groupArticles, this.settings.messageSortOrder || 'ASC');
            for (const article of sorted) {
                try {
                    const result = await this.mergeArticleToFile(article, notebookId);
                    if (result.skipped) skipped++; else created++;
                } catch (error) {
                    errors.push(`Failed to merge article ${article.id}: ${error}`);
                    logger.error(`[processMergedArticles] Error merging article ${article.id}:`, error);
                }
            }
        }

        return { created, skipped, errors };
    }

    /**
     * 判断是否应该合并文章
     */
    private shouldMergeArticle(article: Article): boolean {
        const mergeMode = this.settings.mergeMode;
        const isWeChat = isWeChatMessage(article.title);

        let shouldMerge = false;
        let reason = '';

        if (mergeMode === MergeMode.NONE) {
            shouldMerge = false;
            reason = 'mergeMode is NONE';
        } else if (mergeMode === MergeMode.MESSAGES) {
            shouldMerge = isWeChat;
            reason = isWeChat ? 'mergeMode is MESSAGES and is WeChat message' : 'mergeMode is MESSAGES but not WeChat message';
        } else if (mergeMode === MergeMode.ALL) {
            shouldMerge = true;
            reason = 'mergeMode is ALL';
        }

        logger.debug(`[shouldMergeArticle] Article: "${article.title}", MergeMode: ${mergeMode}, IsWeChat: ${isWeChat}, Result: ${shouldMerge}, Reason: ${reason}`);

        return shouldMerge;
    }

    /**
     * 创建独立文件
     * @returns 返回 { docId: string, skipped: boolean }
     */
    private async createSeparateFile(article: Article, notebookId: string): Promise<{ docId: string, skipped: boolean }> {
        // 0. 全局 ID 索引去重（跨设备去重，最快路径）
        if (this.idIndex) {
            const existingBlockId = this.idIndex.findBlockId(article.id);
            if (existingBlockId) {
                logger.debug(`[createSeparateFile] ID 索引命中: ${article.id} -> ${existingBlockId}, skipping`);
                return { docId: existingBlockId, skipped: true };
            }
        }

        // 1. 先生成路径（提前计算，用于路径去重）
        const folderPath = isWeChatMessage(article.title)
            ? renderMessageFolderPath(article, this.settings)
            : renderFolderPath(article, this.settings);
        const filename = sanitizeFileName(renderFilename(article, this.settings));
        const docPath = `${folderPath}/${filename}`;

        logger.debug(`[createSeparateFile] Checking for duplicate: ${docPath}`);

        // 2. 路径优先去重：直接查文件系统（不依赖索引，解决重启后索引延迟问题）
        const existingByPath = await this.getDocumentByHPath(notebookId, docPath);
        if (existingByPath) {
            logger.debug(`[createSeparateFile] Document exists at path: ${docPath}, skipping`);
            return { docId: existingByPath, skipped: true };
        }

        // 3. 属性备选去重：通过 source-id 属性检查（索引可用时的双重保险）
        const existingByAttr = await this.checkDocumentBySourceId(article.id);
        if (existingByAttr) {
            logger.debug(`[createSeparateFile] Document found by source-id: ${article.id}, skipping`);
            return { docId: existingByAttr, skipped: true };
        }

        // 4. 确保文件夹存在
        await this.ensureFolder(notebookId, folderPath);

        // 5. 生成内容
        const frontMatter = renderFrontMatter(article, this.settings);
        let content = isWeChatMessage(article.title)
            ? renderWeChatMessage(article, this.settings)
            : renderArticleContent(article, this.settings);

        logger.debug(`[createSeparateFile] 渲染后的内容长度: ${content.length}`);
        logger.debug(`[createSeparateFile] 原始文章内容: ${article.content?.substring(0, 300)}...`);

        // 5.1 处理附件链接（自动下载到本地）
        logger.debug(`[createSeparateFile] 调用 processAttachments...`);
        content = await this.processAttachments(content);
        const resourceFailures = this.lastResourceFailures;
        logger.debug(`[createSeparateFile] processAttachments 完成`);

        const fullContent = frontMatter + content;

        // 5.2 拆分内容：提取 HTML 表格
        logger.info(`[createSeparateFile] 调用 splitContentByTables, fullContent 长度: ${fullContent.length}`);
        const segments = splitContentByTables(fullContent);
        const hasTableSegments = segments.some(s => s.type === 'html-table');
        logger.info(`[createSeparateFile] splitContentByTables 结果: ${segments.length} 个片段, hasTable: ${hasTableSegments}`);

        // 6. 创建文档（如果有表格，只用第一个 markdown 片段创建文档）
        let docId: string;
        if (hasTableSegments) {
            const firstMarkdown = segments[0]?.type === 'markdown' ? segments[0].content : '';
            logger.info(`[createSeparateFile] ★ 走表格分段路径, firstMarkdown 长度: ${firstMarkdown.length}`);
            docId = await this.createDocument(notebookId, docPath, firstMarkdown || ' ');
            // 追加剩余片段（从第一个非首片段开始）
            const startIdx = firstMarkdown ? 1 : 0;
            logger.info(`[createSeparateFile] 开始追加剩余 ${segments.length - startIdx} 个片段`);
            try {
                await this.appendTableSegments(docId, segments, startIdx);
            } catch (error) {
                // 安全回滚：本次新建的【独立文档】只含本文章的半成品内容，追加失败时
                // 删掉它，避免留下半成品文档——否则下次同步会按路径命中这个残缺文档而
                // 跳过，内容永久残缺。仅独立文档路径这样做；合并模式的文档可能含其它
                // 文章内容，绝不在那里删（见 mergeArticleToFile，那里只上抛不回滚）。
                logger.error(`[createSeparateFile] 追加片段失败，回滚删除半成品文档 ${docId}`, error);
                await this.deleteDocumentById(docId);
                throw error;
            }
        } else {
            logger.info(`[createSeparateFile] 无表格，走常规路径`);
            docId = await this.createDocument(notebookId, docPath, fullContent);
        }

        // 7. 设置自定义属性，用于后续去重（关键属性，必须成功）
        await this.setBlockAttributes(docId, article.id);

        // 8. 设置笔记同步助手默认属性
        await this.setNoteHelperAttributes(docId, '链接');

        logger.debug(`[createSeparateFile] Created document: ${docPath}`);
        this.recordBurnCandidate(article, docId, resourceFailures);
        return { docId, skipped: false };
    }

    /**
     * 合并文章到单个文件（使用块属性去重）
     * @returns 返回 { docId: string, skipped: boolean }
     */
    private async mergeArticleToFile(article: Article, notebookId: string): Promise<{ docId: string, skipped: boolean }> {
        logger.debug('=== mergeArticleToFile START ===');
        logger.debug(`Article title: ${article.title}`);

        // 全局 ID 索引去重（跨设备去重）。
        // ⚠️ 命中不能直接 skip：索引是从 `custom-merged-ids` 建的，而那个列表从不与正文
        // 对账——用户在合并文档里删掉某条消息后 id 还留在列表里，直接 skip 会让这条消息
        // 永远回不来（实测重置同步时间全量重拉仍 53 篇全 skip）。这里先确认正文里确实
        // 还有它，找不到才放行去重新追加。
        if (this.idIndex) {
            const existingBlockId = this.idIndex.findBlockId(article.id);
            if (existingBlockId) {
                const stillThere = await this.isMergedMessageStillInDocument(existingBlockId, article.id);
                if (stillThere) {
                    logger.debug(`[mergeArticleToFile] ID 索引命中: ${article.id} -> ${existingBlockId}, skipping`);
                    return { docId: existingBlockId, skipped: true };
                }
                logger.info(`[mergeArticleToFile] ID 索引命中但正文里已无该消息（用户删除过），重新追加: ${article.id}`);
            }
        }

        // 确定合并文件的名称
        const mergeDate = isWeChatMessage(article.title)
            ? extractDateFromWeChatTitle(article.title) || article.savedAt.split('T')[0]
            : article.savedAt.split('T')[0];

        const filename = renderSingleFilename(mergeDate, this.settings);
        // 使用合并模式专用的文件夹配置
        const folderPath = renderMergeFolderPath(article, this.settings);

        // 确保文件夹存在
        await this.ensureFolder(notebookId, folderPath);

        // 使用路径工具函数规范化路径
        const docPath = joinPath(folderPath, filename);

        const mergeInfo = {
            articleId: article.id,
            articleTitle: article.title,
            isWeChatMessage: isWeChatMessage(article.title),
            mergeDate: mergeDate,
            filename: filename,
            folderPath: folderPath,
            docPath: docPath
        };

        logger.debug(`[mergeArticleToFile] Processing article for merge:`, mergeInfo);

        // 检查合并目标文档是否已存在
        const existingDocId = await this.getDocumentByPath(notebookId, docPath);

        const checkResult = {
            existingDocId,
            existingDocIdType: typeof existingDocId,
            looksLikeTimestamp: typeof existingDocId === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(existingDocId)
        };
        logger.debug(`[processMergedArticle] getDocumentByPath result:`, checkResult);

        if (existingDocId) {
            logger.debug('[mergeArticleToFile] Document exists, merging to existing...');
            // 再次检查ID的有效性
            if (typeof existingDocId === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(existingDocId)) {
                logger.error(`[processMergedArticle] Invalid document ID detected (timestamp): ${existingDocId}`);
                logger.error(`[processMergedArticle] Creating new document instead of merging`);
                return await this.createMergedDocument(notebookId, docPath, article, mergeDate);
            }

            // 文档存在，使用块属性去重
            return await this.mergeToExistingDocument(existingDocId, article, docPath, mergeDate);
        } else {
            // 文档不存在，创建新文档（传递mergeDate确保一致性）
            logger.debug('[mergeArticleToFile] Document not found, creating new...');
            return await this.createMergedDocument(notebookId, docPath, article, mergeDate);
        }
    }

    /**
     * 合并消息在正文里的锚点：它自己渲染出来的那个时间戳文本。
     * 与 renderWeChatMessageSimple/renderArticleContent 用的是同一个 dateSavedFormat，
     * 所以正文里存在这条消息时必然包含这段文本。
     */
    private mergedMessageAnchor(article: Article): string {
        try {
            return formatDate(article.savedAt, this.settings.dateSavedFormat);
        } catch {
            return '';
        }
    }

    /**
     * 只有当锚点**确实会出现在这篇内容渲染结果里**时才拿它去对账，否则返回空串（= 不对账）。
     *
     * 这一步不能省：默认的文章模板（DEFAULT_TEMPLATE = 来源/原文链接/正文）里**没有**
     * dateSaved，所以 MergeMode.ALL 下普通文章的正文里根本不含时间戳。若不校验就拿它对账，
     * 每轮同步都会「正文里找不到锚点 → 判定被删 → 重新追加」，把同一篇文章无限追加下去 ——
     * 那正是本次要修的重复问题本身。用户自定义 mergeMessageTemplate 去掉 dateSaved 时同理。
     *
     * 用「渲染结果里有没有这个锚点」自校验，比按消息类型硬编码更稳，也自动覆盖自定义模板。
     */
    private mergedMessageAnchorIfReliable(article: Article): string {
        const anchor = this.mergedMessageAnchor(article);
        if (!anchor) return '';
        try {
            const rendered = isWeChatMessage(article.title)
                ? renderWeChatMessageSimple(article, this.settings)
                : renderArticleContent(article, this.settings);
            return rendered.includes(anchor) ? anchor : '';
        } catch (error) {
            logger.warn('[mergedMessageAnchorIfReliable] 渲染校验失败，放弃对账:', error);
            return '';
        }
    }

    /**
     * 读正文用于对账。**必须把「读取失败」和「正文是空的」区分开**：
     * 前者返回 null（不对账），后者返回 ''（正常对账 —— 用户可能把整篇文档清空了，
     * 那种情况恰恰要能恢复）。getDocumentContent 出错时返回空串，所以这里单独探一次。
     */
    private async getDocumentContentForReconcile(docId: string): Promise<string | null> {
        const cached = this.documentContentCache.get(docId);
        if (cached !== undefined) return cached;
        try {
            const response = await getRuntime().kernel('/api/block/getBlockKramdown', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: docId }),
            });
            const data = await response.json();
            if (data.code !== 0) return null;              // 读取失败 -> 不对账
            const content = this.removeDocumentIAL(data.data?.kramdown || '');
            this.documentContentCache.set(docId, content);
            return content;
        } catch (error) {
            logger.warn('[getDocumentContentForReconcile] 读取正文失败，放弃对账:', error);
            return null;
        }
    }

    /** 读文档存下来的 id -> 锚点映射（本次修复之前的老文档没有这个属性，返回空对象）。 */
    private async getMergedAnchors(docId: string): Promise<MergedAnchors> {
        try {
            const raw = await this.getBlockAttribute(docId, 'custom-merged-anchors');
            if (!raw) return {};
            const parsed = JSON.parse(raw);
            return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
        } catch (error) {
            logger.warn('[getMergedAnchors] 解析锚点失败，按无锚点处理:', error);
            return {};
        }
    }

    /**
     * 记录某条消息写进正文时用的锚点。之后对账就拿这段**当初真的写进去的字**去找，
     * 与用户后来怎么改 dateSavedFormat 无关。
     */
    private async recordMergedAnchor(docId: string, articleId: string, anchor: string): Promise<void> {
        if (!anchor) return;
        try {
            const anchors = await this.getMergedAnchors(docId);
            if (anchors[articleId] === anchor) return;
            anchors[articleId] = anchor;
            await this.setBlockAttrsWithRetry(docId, {
                'custom-merged-anchors': JSON.stringify(anchors),
            });
        } catch (error) {
            // 锚点存不上只是「以后这条不能对账」，绝不能因此让同步失败
            logger.warn('[recordMergedAnchor] 记录锚点失败（不影响同步）:', error);
        }
    }

    /** 文档被写过之后丢掉它的正文缓存，避免后续对账/拼接读到旧正文。 */
    private invalidateDocumentContent(docId: string): void {
        this.documentContentCache.delete(docId);
    }

    /**
     * 某条已登记的合并消息是否还在目标文档正文里。读不到正文时返回 true（保守跳过）。
     */
    private async isMergedMessageStillInDocument(docId: string, articleId: string): Promise<boolean> {
        try {
            const [content, anchors] = await Promise.all([
                this.getDocumentContentForReconcile(docId),
                this.getMergedAnchors(docId),
            ]);
            return isMergedMessagePresent(content, anchors, articleId);
        } catch (error) {
            logger.warn('[isMergedMessageStillInDocument] 对账失败，保守视为仍存在:', error);
            return true;
        }
    }

    /**
     * 合并到已存在的文档（使用块属性去重）
     */
    private async mergeToExistingDocument(
        docId: string,
        article: Article,
        docPath: string,
        mergeDate: string
    ): Promise<{ docId: string, skipped: boolean }> {
        logger.debug(`[mergeToExistingDocument] Starting merge for article:`, {
            docId,
            articleId: article.id,
            articleTitle: article.title,
            docPath,
            mergeDate
        });

        // 获取已合并的消息ID列表（从块属性读取）
        const mergedIds = await this.getMergedIds(docId);

        logger.debug(`[mergeToExistingDocument] Found ${mergedIds.length} existing merged IDs`);

        // 正文要先拿到——「已登记」不等于「还在」：`custom-merged-ids` 从不与正文对账，
        // 用户删掉某条消息后 id 仍留在列表里。拿正文跟消息自己的时间戳锚点对一下，
        // 确认被删了才重新追加；判定偏保守（拿不准一律当还在），宁可不恢复也不造重复。
        const reconcileContent = await this.getDocumentContentForReconcile(docId);
        const existingContent = reconcileContent ?? '';
        const anchors = await this.getMergedAnchors(docId);
        const action = decideMergeAction(mergedIds, article.id, reconcileContent, anchors);

        if (action === 'skip') {
            logger.debug(`[mergeToExistingDocument] Article ${article.id} already exists in ${docPath}, skipping`);
            return { docId, skipped: true };
        }
        if (action === 'reappend') {
            logger.info(`[mergeToExistingDocument] ${article.id} 在 merged-ids 里但正文已无（用户删除过），重新追加到 ${docPath}`);
        }

        // 新文章，追加内容
        logger.debug(`[mergeToExistingDocument] Adding new article ${article.id} to ${docPath}`);

        try {
            logger.debug(`[mergeToExistingDocument] Existing content length: ${existingContent.length}`);

            // 生成新内容（根据消息类型使用不同渲染）
            let newContentPart = isWeChatMessage(article.title)
                ? renderWeChatMessageSimple(article, this.settings)
                : renderArticleContent(article, this.settings);

            logger.debug(`[mergeToExistingDocument] 渲染后的内容长度: ${newContentPart.length}`);
            logger.debug(`[mergeToExistingDocument] 原始文章内容: ${article.content?.substring(0, 300)}...`);

            // 处理附件链接（自动下载到本地）
            logger.debug(`[mergeToExistingDocument] 调用 processAttachments...`);
            newContentPart = await this.processAttachments(newContentPart);
            const resourceFailures = this.lastResourceFailures;
            logger.debug(`[mergeToExistingDocument] processAttachments 完成`);

            // 拆分内容：提取 HTML 表格
            const segments = splitContentByTables(newContentPart);
            const hasTableSegments = segments.some(s => s.type === 'html-table');

            // 缓存失效放 finally：表格路径要写好几次（分隔符 + 逐段），中途抛错时正文
            // 已经变了，缓存却还停在写之前——后续对账和拼接就会基于旧正文，可能重复追加。
            try {
                if (hasTableSegments) {
                    // 有表格：先追加分隔符，然后逐段追加
                    if (existingContent.trim()) {
                        await this.appendMarkdownBlock(docId, '---');
                    }
                    await this.appendTableSegments(docId, segments, 0);
                } else {
                    // 无表格：保持原有逻辑，整体更新文档
                    const separator = existingContent.trim() ? '\n\n---\n\n' : '';
                    const newFullContent = `${existingContent}${separator}${newContentPart}`;

                    logger.debug(`[mergeToExistingDocument] New content length: ${newFullContent.length}`);

                    // 更新文档
                    await this.updateDocument(docId, newFullContent);
                }
            } finally {
                this.invalidateDocumentContent(docId);
            }

            // 添加消息ID到块属性列表（重要：这必须在更新文档成功后执行）
            await this.addMergedId(docId, article.id);
            // 记下这条消息写进正文时的锚点，供以后对账（存的是「当初真的写进去的那串字」）
            await this.recordMergedAnchor(docId, article.id, this.mergedMessageAnchorIfReliable(article));

            // 检查并补充 custom-merge-date 属性（兼容手动创建的文档）
            const existingMergeDate = await this.getBlockAttribute(docId, 'custom-merge-date');
            if (!existingMergeDate) {
                logger.debug(`[mergeToExistingDocument] Document missing custom-merge-date, adding: ${mergeDate}`);
                await this.setBlockAttrsWithRetry(docId, {
                    'custom-merge-doc': 'true',
                    'custom-merge-date': mergeDate,
                    'custom-merge-path': docPath,
                });
                logger.debug(`[mergeToExistingDocument] Added custom-merge-date attribute: ${mergeDate}`);
            }

            logger.debug(`[mergeToExistingDocument] Successfully merged article ${article.id}`);
            this.recordBurnCandidate(article, docId, resourceFailures);
            return { docId, skipped: false };
        } catch (error) {
            logger.error(`[mergeToExistingDocument] Failed to merge article:`, error);
            throw error;
        }
    }

    /**
     * 创建新的合并文档
     */
    private async createMergedDocument(
        notebookId: string,
        docPath: string,
        article: Article,
        mergeDate: string
    ): Promise<{ docId: string, skipped: boolean }> {
        logger.debug('=== createMergedDocument START ===');
        const createInfo = {
            notebookId,
            docPath,
            articleId: article.id,
            articleTitle: article.title,
            mergeDate: mergeDate
        };
        logger.debug(`[createMergedDocument] Creating new merged document:`, createInfo);

        try {
            // 生成内容（根据消息类型使用不同渲染）
            let contentPart = isWeChatMessage(article.title)
                ? renderWeChatMessageSimple(article, this.settings)
                : renderArticleContent(article, this.settings);

            logger.debug(`[createMergedDocument] 渲染后的内容长度: ${contentPart.length}`);
            logger.debug(`[createMergedDocument] 原始文章内容: ${article.content?.substring(0, 300)}...`);

            // 处理附件链接（自动下载到本地）
            logger.debug(`[createMergedDocument] 调用 processAttachments...`);
            contentPart = await this.processAttachments(contentPart);
            const resourceFailures = this.lastResourceFailures;
            logger.debug(`[createMergedDocument] processAttachments 完成`);

            logger.debug(`[createMergedDocument] Generated content length: ${contentPart.length}`);

            // 拆分内容：提取 HTML 表格
            const segments = splitContentByTables(contentPart);
            const hasTableSegments = segments.some(s => s.type === 'html-table');

            // 创建文档（无Front Matter）
            let initialContent: string;
            if (hasTableSegments) {
                initialContent = segments[0]?.type === 'markdown' ? segments[0].content : ' ';
            } else {
                initialContent = contentPart;
            }
            const docId = await this.createDocument(notebookId, docPath, initialContent);

            if (!docId) {
                throw new Error('Failed to create document: no docId returned');
            }

            logger.debug(`[createMergedDocument] Document created with ID: ${docId}`);

            // 追加表格片段（如果有）
            if (hasTableSegments) {
                const startIdx = segments[0]?.type === 'markdown' ? 1 : 0;
                try {
                    await this.appendTableSegments(docId, segments, startIdx);
                } catch (error) {
                    // 安全回滚：这是【本次新建】的合并文档（尚未 addMergedId、不含其它文章
                    // 内容），追加失败时删掉它——否则下次同步按路径命中这个半成品文档、走
                    // mergeToExistingDocument，而它的 mergedIds 为空 → 把同一文章重复追加。
                    // 只回滚新建的合并文档；mergeToExistingDocument 那种已存在、含其它文章的
                    // 文档绝不删（见 mergeToExistingDocument，只上抛不回滚）。
                    logger.error(`[createMergedDocument] 追加片段失败，回滚删除新建合并文档 ${docId}`, error);
                    await this.deleteDocumentById(docId);
                    throw error;
                }
            }

            // 将新创建的文档添加到缓存
            const normalizedPath = docPath
                .replace(/\\/g, '/')
                .replace(/\/+/g, '/')
                .replace(/^\//, '');
            const cacheKey = `${notebookId}:${normalizedPath}`;
            this.documentCache.set(cacheKey, docId);
            logger.debug(`[createMergedDocument] Added to cache: ${cacheKey} => ${docId}`);

            // 初始化块属性：添加第一个消息ID
            // 这非常重要，必须在文档创建后立即执行
            await this.addMergedId(docId, article.id);
            // 同时记下锚点，新文档从第一条起就具备对账能力
            await this.recordMergedAnchor(docId, article.id, this.mergedMessageAnchorIfReliable(article));

            // 生成思源格式的时间戳（YYYYMMDDHHmmss）
            const now = new Date();
            const siyuanTimestamp =
                now.getFullYear() +
                String(now.getMonth() + 1).padStart(2, '0') +
                String(now.getDate()).padStart(2, '0') +
                String(now.getHours()).padStart(2, '0') +
                String(now.getMinutes()).padStart(2, '0') +
                String(now.getSeconds()).padStart(2, '0');

            // 设置额外的元数据属性（使用传入的mergeDate确保一致性）
            const attrs = {
                'custom-merge-doc': 'true',
                'custom-creation-time': siyuanTimestamp,  // 使用思源格式而不是ISO格式
                'custom-merge-date': mergeDate,  // 使用传入的mergeDate
                'custom-merge-path': docPath,    // 添加路径属性便于调试
            };
            logger.debug('[createMergedDocument] Setting attributes:', attrs);

            await this.setBlockAttrsWithRetry(docId, attrs);

            // 设置笔记同步助手默认属性
            await this.setNoteHelperAttributes(docId, '消息');

            logger.debug(`[createMergedDocument] Successfully created merged document: ${docPath}`);
            this.recordBurnCandidate(article, docId, resourceFailures);
            return { docId, skipped: false };
        } catch (error) {
            logger.error(`[createMergedDocument] Failed to create merged document:`, error);
            throw error;
        }
    }

    /**
     * 更新文档内容
     */
    private async updateDocument(docId: string, content: string): Promise<void> {
        try {
            // 添加详细的诊断日志
            logger.debug(`[updateDocument] Called with docId: ${docId}`);
            logger.debug(`[updateDocument] DocId type: ${typeof docId}`);
            logger.debug(`[updateDocument] DocId looks like timestamp: ${typeof docId === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(docId)}`);
            logger.debug(`[updateDocument] Content length: ${content.length}`);

            // 如果发现docId是时间戳格式，记录错误并拒绝更新
            if (typeof docId === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(docId)) {
                logger.error(`[updateDocument] ERROR: Refusing to update with timestamp ID: ${docId}`);
                throw new Error(`Invalid document ID (timestamp format): ${docId}`);
            }

            // 检查content中是否有ID格式的内容
            const idPattern = /\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\]/;
            const match = content.match(idPattern);
            if (match) {
                logger.warn(`[updateDocument] WARNING: Found timestamp pattern in content: ${match[1]}`);
                logger.warn(`[updateDocument] Content snippet around timestamp: ${content.substring(Math.max(0, content.indexOf(match[0]) - 50), Math.min(content.length, content.indexOf(match[0]) + 100))}`);
            }

            const requestBody = {
                dataType: 'markdown',
                data: content,
                id: docId,
            };

            logger.debug(`[updateDocument] Content preview (first 500 chars):`, requestBody.data.substring(0, 500));
            logger.debug(`[updateDocument] Content preview (last 500 chars):`, requestBody.data.substring(Math.max(0, requestBody.data.length - 500)));

            logger.debug(`[updateDocument] Request body:`, {
                dataType: requestBody.dataType,
                id: requestBody.id,
                dataPreview: requestBody.data.substring(0, 200)
            });

            const response = await getRuntime().kernel('/api/block/updateBlock', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(requestBody),
            });

            const data = await response.json();

            if (data.code !== 0) {
                logger.error(`[updateDocument] API error response:`, {
                    code: data.code,
                    msg: data.msg,
                    docId: docId
                });
                throw new Error(`Failed to update document: ${data.msg}`);
            }

            logger.debug(`[updateDocument] Successfully updated document: ${docId}`);
        } catch (error) {
            logger.error('Failed to update document:', error);
            throw error;
        }
    }

    /**
     * 确保文件夹存在
     */
    private async ensureFolder(notebookId: string, folderPath: string): Promise<void> {
        // 调用思源 API 创建文件夹（如果不存在）
        // 思源会自动创建不存在的父文件夹
        // 这里暂时留空，因为创建文档时会自动创建必要的文件夹
    }

    /**
     * 创建文档
     */
    /**
     * 删除指定文档（用于追加片段失败时回滚本次新建的半成品独立文档）。
     * 尽力而为：回滚删除自身失败不应掩盖原始追加错误，仅记录日志。
     */
    private async deleteDocumentById(docId: string): Promise<void> {
        try {
            const response = await getRuntime().kernel('/api/filetree/removeDocByID', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: docId }),
            });
            const data = await response.json();
            if (data.code !== 0) {
                logger.error(`[deleteDocumentById] 回滚删除文档失败 ${docId}: ${data.msg}`);
            } else {
                logger.info(`[deleteDocumentById] 已回滚删除半成品文档 ${docId}`);
            }
        } catch (error) {
            logger.error(`[deleteDocumentById] 回滚删除文档异常 ${docId}:`, error);
        }
    }

    private async createDocument(
        notebookId: string,
        docPath: string,
        content: string
    ): Promise<string> {
        // 思源 3.8.9+：旧路径接口在父路径有同名文档 / 空标题 / 带斜杠标题时一律报
        // "document path is ambiguous"（有意为之，上游 #20892），改走按标题段解析 +
        // 按父 ID 创建的结构化接口；旧内核没有这组接口，继续走 createDocWithMd。
        if (await this.docAddressing.isSupported(notebookId)) {
            try {
                return await this.docAddressing.createDocAtPath(notebookId, docPath, content);
            } catch (error) {
                logger.error('Failed to create document:', error);
                throw error;
            }
        }
        try {
            return await this.createDocWithMd(notebookId, docPath, content);
        } catch (error) {
            // 思源 3.8.9 起 createDocWithMd 不再自动补建缺失的父文档：路径中任一层父文档
            // 不存在就返回 "document metadata is not ready"（3.8.8 及以前会自动补建）。
            // 默认文件夹按日期分（笔记同步助手/{{date}}），每天第一篇必然命中。
            // 兜底：逐层补建缺失的父文档后重试一次；没补建任何父文档则原样上抛，
            // 避免把真正的索引未就绪误当成缺父目录反复重试。
            if (error instanceof Error && error.message.includes(MISSING_PARENT_ERROR)
                && await this.createMissingParentDocs(notebookId, docPath)) {
                logger.warn(`[createDocument] 已补建缺失的父文档，重试创建: ${docPath}`);
                try {
                    return await this.createDocWithMd(notebookId, docPath, content);
                } catch (retryError) {
                    logger.error('Failed to create document:', retryError);
                    throw retryError;
                }
            }
            logger.error('Failed to create document:', error);
            throw error;
        }
    }

    private async createDocWithMd(notebookId: string, docPath: string, markdown: string): Promise<string> {
        const response = await getRuntime().kernel('/api/filetree/createDocWithMd', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                notebook: notebookId,
                path: docPath,
                markdown,
            }),
        });

        const data = await response.json();

        if (data.code !== 0) {
            throw new Error(`Failed to create document: ${data.msg}`);
        }

        return data.data;  // 返回文档 ID
    }

    /**
     * 自顶向下补建 docPath 上缺失的父文档（空文档，与思源旧版自动补建的结果一致）。
     * @returns 是否补建了至少一层父文档；查询/创建失败返回 false，由调用方上抛原始错误
     */
    private async createMissingParentDocs(notebookId: string, docPath: string): Promise<boolean> {
        const parts = docPath.replace(/\\/g, '/').split('/').map(s => s.trim()).filter(Boolean);
        let created = 0;
        try {
            for (let i = 1; i < parts.length; i++) {
                // getIDsByHPath 要求带前导 / 且不带 .md 后缀
                const hpath = '/' + parts.slice(0, i).join('/');
                const response = await getRuntime().kernel('/api/filetree/getIDsByHPath', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ notebook: notebookId, path: hpath }),
                });
                const data = await response.json();
                if (data.code !== 0) {
                    throw new Error(`getIDsByHPath ${hpath}: ${data.msg}`);
                }
                if (Array.isArray(data.data) && data.data.length > 0) {
                    continue;
                }
                const parentId = await this.createDocWithMd(notebookId, hpath, '');
                logger.info(`[createMissingParentDocs] 补建父文档 ${hpath} -> ${parentId}`);
                created++;
            }
        } catch (error) {
            logger.warn(`[createMissingParentDocs] 补建父文档失败 (${docPath}):`, error);
            return false;
        }
        return created > 0;
    }

    /**
     * 生成思源笔记 HTML 块的 markdown 文本。
     *
     * ⚠️ 关键：用 dataType=dom + <protyle-html data-content="..."> 追加时，内核的
     * markdown/DOM 解析器（lute）不认 data-content（那是前端 protyle 编辑器的运行时
     * 表示），会落成**空的** NodeHTMLBlock —— 表格内容被丢弃（实测 .sy 块无 Data）。
     * 思源原生的 HTML 块 kramdown 形态是把原始 HTML 用顶层 <div> 包裹、以
     * dataType=markdown 追加，内核才会把 HTML 当作块内容正确落库。
     */
    private buildHtmlBlockMarkdown(htmlContent: string): string {
        // 原始 HTML 不转义，直接放进顶层 <div> 包裹（会被解析为 NodeHTMLBlock）
        return `<div>\n${htmlContent}\n</div>`;
    }

    /**
     * 向文档追加 HTML 块（用于插入带样式的 HTML 表格）
     */
    private async appendHtmlBlock(parentID: string, htmlContent: string): Promise<void> {
        const markdown = this.buildHtmlBlockMarkdown(htmlContent);
        logger.info(`[appendHtmlBlock] ★ Appending HTML block to parentID: ${parentID}`);
        logger.info(`[appendHtmlBlock] 原始 HTML 长度: ${htmlContent.length}`);
        logger.info(`[appendHtmlBlock] HTML 块 markdown 长度: ${markdown.length}`);
        try {
            const requestBody = {
                dataType: 'markdown',
                data: markdown,
                parentID,
            };
            logger.info(`[appendHtmlBlock] 请求体前500字符: ${JSON.stringify(requestBody).substring(0, 500)}`);
            const response = await getRuntime().kernel('/api/block/appendBlock', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(requestBody),
            });
            const data = await response.json();
            logger.info(`[appendHtmlBlock] API 响应: code=${data.code}, msg=${data.msg || 'none'}`);
            if (data.data) {
                logger.info(`[appendHtmlBlock] API 响应 data: ${JSON.stringify(data.data).substring(0, 500)}`);
            }
            if (data.code !== 0) {
                throw new Error(`Failed to append HTML block: ${data.msg}`);
            }
            logger.info(`[appendHtmlBlock] ✓ Successfully appended HTML block`);
        } catch (error) {
            logger.error('[appendHtmlBlock] ✗ Failed:', error);
            throw error;
        }
    }

    /**
     * 向文档追加 markdown 块
     */
    private async appendMarkdownBlock(parentID: string, markdown: string): Promise<void> {
        const response = await getRuntime().kernel('/api/block/appendBlock', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                dataType: 'markdown',
                data: markdown,
                parentID,
            }),
        });
        const data = await response.json();
        if (data.code !== 0) {
            logger.error(`[appendMarkdownBlock] Failed: ${data.msg}`);
        }
    }

    /**
     * 处理内容中的 HTML 表格：先创建/追加 markdown 部分，再追加 HTML 块
     * @param docId 文档 ID
     * @param segments 内容片段列表（第一个 markdown 片段已包含在文档创建中）
     * @param startIndex 从哪个片段开始追加（跳过已在文档创建中包含的部分）
     */
    private async appendTableSegments(docId: string, segments: ContentSegment[], startIndex: number = 0): Promise<void> {
        logger.info(`[appendTableSegments] ★ 开始追加片段, docId: ${docId}, 总片段数: ${segments.length}, 起始: ${startIndex}`);
        for (let i = startIndex; i < segments.length; i++) {
            const seg = segments[i];
            logger.info(`[appendTableSegments] 处理片段 ${i}: type=${seg.type}, 长度=${seg.content.length}`);
            if (seg.type === 'html-table') {
                logger.info(`[appendTableSegments] → 调用 appendHtmlBlock`);
                await this.appendHtmlBlock(docId, seg.content);
            } else {
                // markdown 片段通过 appendBlock markdown 追加
                const response = await getRuntime().kernel('/api/block/appendBlock', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        dataType: 'markdown',
                        data: seg.content,
                        parentID: docId,
                    }),
                });
                const data = await response.json();
                if (data.code !== 0) {
                    // 与 html-table 分支（appendHtmlBlock）一致：写入失败必须上抛，
                    // 否则 processArticleBatch 会把这篇当作成功、设上 custom-source-id
                    // 去重标记，造成"标记已同步但有文字段没写进去"的静默丢内容。
                    logger.error(`[appendTableSegments] Failed to append markdown block: ${data.msg}`);
                    throw new Error(`Failed to append markdown block: ${data.msg}`);
                }
            }
        }
    }

    /**
     * 根据路径获取文档 ID
     */
    private async getDocumentByPath(
        notebookId: string,
        docPath: string
    ): Promise<string | null> {
        try {
            // 规范化路径：
            // 1. 将反斜杠替换为正斜杠（Windows兼容性）
            // 2. 移除开头的斜杠
            // 3. 移除重复的斜杠
            let normalizedPath = docPath
                .replace(/\\/g, '/')  // Windows路径兼容
                .replace(/\/+/g, '/')  // 移除重复斜杠
                .replace(/^\//, '');   // 移除开头斜杠

            // 先检查缓存
            const cacheKey = `${notebookId}:${normalizedPath}`;
            if (this.documentCache.has(cacheKey)) {
                const cachedId = this.documentCache.get(cacheKey);
                logger.debug(`[getDocumentByPath] Found in cache: ${cachedId} for path: ${normalizedPath}`);
                return cachedId;
            }

            // 从路径提取文件名（不带.md扩展名）
            const filename = normalizedPath.split('/').pop() || '';
            const filenameWithoutExt = filename.replace(/\.md$/i, '');

            const searchInfo = {
                notebookId,
                originalPath: docPath,
                normalizedPath: normalizedPath,
                filename: filenameWithoutExt
            };
            logger.debug(`[getDocumentByPath] Searching for document:`, searchInfo);

            // 方法1：使用SQL查询，通过自定义属性或标题查找合并文档
            // 改进：使用 LEFT JOIN 兼容手动创建的文档（没有 custom-merge-date 属性）
            const mergeDate = filenameWithoutExt.match(/\d{4}-\d{2}-\d{2}/)?.[0];
            let sql = '';

            if (mergeDate) {
                // 如果能提取日期，使用智能查询：
                // 1. 优先匹配有 custom-merge-date 属性的文档
                // 2. 兜底匹配同名文档（兼容手动创建的文档）
                sql = `
                    SELECT DISTINCT b.id, b.content, b.hpath, a.value as merge_date
                    FROM blocks b
                    LEFT JOIN attributes a ON b.id = a.block_id AND a.name = 'custom-merge-date'
                    WHERE b.type = 'd'
                    AND b.box = '${notebookId}'
                    AND (
                        a.value = '${mergeDate}'
                        OR (a.value IS NULL AND b.content = '${filenameWithoutExt}')
                    )
                    ORDER BY
                        CASE WHEN a.value = '${mergeDate}' THEN 0 ELSE 1 END,
                        b.created DESC
                    LIMIT 1
                `;
            } else {
                // 否则使用文档标题匹配
                sql = `
                    SELECT id, content, hpath
                    FROM blocks
                    WHERE type = 'd'
                    AND box = '${notebookId}'
                    AND content = '${filenameWithoutExt}'
                    ORDER BY created DESC
                    LIMIT 1
                `;
            }

            logger.debug(`[getDocumentByPath] SQL query: ${sql}`);

            const response = await getRuntime().kernel('/api/query/sql', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ stmt: sql }),
            });

            const data = await response.json();

            const sqlResponse = {
                code: data.code,
                dataLength: data.data ? data.data.length : 0
            };
            logger.debug(`[getDocumentByPath] SQL response:`, sqlResponse);

            if (data.code !== 0 || !data.data || data.data.length === 0) {
                // 方法2：如果精确匹配失败，尝试使用原API
                logger.debug(`[getDocumentByPath] SQL query found no results, trying filetree API`);

                // 确保路径以 .md 结尾（思源API查询要求）
                if (!normalizedPath.endsWith('.md')) {
                    normalizedPath = `${normalizedPath}.md`;
                }

                const apiResponse = await getRuntime().kernel('/api/filetree/getIDsByHPath', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        notebook: notebookId,
                        path: normalizedPath,
                    }),
                });

                const apiData = await apiResponse.json();

                const apiResponseInfo = {
                    code: apiData.code,
                    dataLength: apiData.data ? apiData.data.length : 0,
                    data: apiData.data
                };
                logger.debug(`[getDocumentByPath] Filetree API response:`, apiResponseInfo);

                if (apiData.code !== 0 || !apiData.data || apiData.data.length === 0) {
                    logger.debug(`[getDocumentByPath] Document not found: ${normalizedPath}`);
                    return null;
                }

                const apiDocId = apiData.data[0];

                // 添加详细日志以诊断问题
                logger.debug(`[getDocumentByPath] API data array:`, {
                    dataType: typeof apiData.data,
                    isArray: Array.isArray(apiData.data),
                    dataLength: apiData.data.length,
                    firstItem: apiDocId,
                    firstItemType: typeof apiDocId,
                    looksLikeTimestamp: typeof apiDocId === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(apiDocId)
                });

                // 检查是否返回了时间戳而不是ID
                if (typeof apiDocId === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(apiDocId)) {
                    logger.error(`[getDocumentByPath] WARNING: API returned timestamp instead of document ID: ${apiDocId}`);
                    logger.error(`[getDocumentByPath] Full API response:`, apiData);
                    return null; // 返回null表示文档不存在，避免使用错误的ID
                }

                logger.debug(`[getDocumentByPath] Document found via API with ID: ${apiDocId}`);
                // 缓存结果
                this.documentCache.set(cacheKey, apiDocId);
                return apiDocId;
            }

            // SQL查询成功
            const docId = data.data[0].id;
            const foundInfo = {
                hpath: data.data[0].hpath,
                content: data.data[0].content
            };
            logger.debug(`[getDocumentByPath] Document found via SQL with ID: ${docId}`, foundInfo);
            // 缓存结果
            this.documentCache.set(cacheKey, docId);
            return docId;
        } catch (error) {
            logger.error('[getDocumentByPath] Failed to get document by path:', error);
            return null;
        }
    }

    /**
     * 追加内容到文档
     */
    private async appendToDocument(docId: string, content: string): Promise<void> {
        try {
            // 获取文档当前内容
            const currentContent = await this.getDocumentContent(docId);

            // 添加分隔符
            const separator = '\n\n---\n\n';
            const newFullContent = currentContent + separator + content;

            // 更新文档
            const response = await getRuntime().kernel('/api/block/updateBlock', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    dataType: 'markdown',
                    data: newFullContent,
                    id: docId,
                }),
            });

            const data = await response.json();

            if (data.code !== 0) {
                throw new Error(`Failed to append to document: ${data.msg}`);
            }
        } catch (error) {
            logger.error('Failed to append to document:', error);
            throw error;
        }
    }

    /**
     * 获取文档内容
     */
    private async getDocumentContent(docId: string): Promise<string> {
        try {
            const response = await getRuntime().kernel('/api/block/getBlockKramdown', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: docId }),
            });

            const data = await response.json();

            if (data.code !== 0) {
                throw new Error(`Failed to get document content: ${data.msg}`);
            }

            let content = data.data.kramdown || '';

            logger.debug(`[getDocumentContent] Original content length: ${content.length}`);
            logger.debug(`[getDocumentContent] Content starts with: ${content.substring(0, 100)}`);

            // 移除文档级别的IAL属性（思源的 Inline Attribute List）
            // 格式为：---\n{: attr1="value1" attr2="value2" ...}\n
            // 这些IAL属性中的ISO时间戳会导致思源解析时报错 "found invalid ID [2025-xx-xxTxx:xx:xx.xxxZ]"
            // 只移除文档开头的IAL，保留内容中的其他部分
            const originalLength = content.length;
            content = this.removeDocumentIAL(content);

            logger.debug(`[getDocumentContent] After IAL removal - length: ${content.length}, removed: ${originalLength - content.length} chars`);
            logger.debug(`[getDocumentContent] Content now starts with: ${content.substring(0, 100)}`);

            return content;
        } catch (error) {
            logger.error('Failed to get document content:', error);
            return '';
        }
    }

    /**
     * 移除所有IAL属性（包括文档级和块级）
     * @param content 原始内容
     * @returns 移除IAL后的内容
     */
    private removeDocumentIAL(content: string): string {
        let cleaned = content;
        const originalLength = content.length;

        // 步骤1: 移除文档开头的IAL（---\n{: ...}\n格式）
        const docIALPattern = /^---\s*\n\{:[^}]*\}\s*\n+/;
        if (docIALPattern.test(cleaned)) {
            cleaned = cleaned.replace(docIALPattern, '');
            logger.debug('[removeDocumentIAL] Removed document-level IAL with --- prefix');
        }

        // 步骤2: 移除所有块级IAL（{: ...}\n格式）
        // 这些IAL通常紧跟在块（标题、段落等）之后
        // 格式如：{: id="20251120112342-fg8fppm" updated="20251120112342"}
        const blockIALPattern = /\n\{:[^}]*\}\s*\n/g;
        const blockIALMatches = cleaned.match(blockIALPattern);
        if (blockIALMatches) {
            logger.debug(`[removeDocumentIAL] Found ${blockIALMatches.length} block-level IAL attributes`);
            cleaned = cleaned.replace(blockIALPattern, '\n');
            logger.debug('[removeDocumentIAL] Removed all block-level IAL attributes');
        }

        // 步骤3: 移除可能在行末的IAL（例如：## 标题{: id="xxx"}）
        const inlineIALPattern = /\{:[^}]*\}/g;
        const inlineIALMatches = cleaned.match(inlineIALPattern);
        if (inlineIALMatches) {
            logger.debug(`[removeDocumentIAL] Found ${inlineIALMatches.length} inline IAL attributes`);
            cleaned = cleaned.replace(inlineIALPattern, '');
            logger.debug('[removeDocumentIAL] Removed all inline IAL attributes');
        }

        const removedChars = originalLength - cleaned.length;
        if (removedChars > 0) {
            logger.debug(`[removeDocumentIAL] Total removed: ${removedChars} chars`);
        } else {
            logger.debug('[removeDocumentIAL] No IAL attributes found');
        }

        return cleaned;
    }

    /**
     * 通过人类可读路径获取文档ID（不依赖索引，直接查文件系统）
     * 用于解决思源重启后索引延迟导致的重复问题
     * @param notebookId 笔记本 ID
     * @param hpath 人类可读路径（如 "笔记同步助手/2024-12-19/文章标题"）
     * @returns 文档 ID，如果不存在返回 null
     */
    private async getDocumentByHPath(notebookId: string, hpath: string): Promise<string | null> {
        try {
            // 规范化路径
            let normalizedPath = hpath
                .replace(/\\/g, '/')
                .replace(/\/+/g, '/')
                .replace(/^\//, '');

            // 思源 API 需要 .md 后缀
            if (!normalizedPath.endsWith('.md')) {
                normalizedPath = `${normalizedPath}.md`;
            }

            logger.debug(`[getDocumentByHPath] Checking path: ${normalizedPath}`);

            const response = await getRuntime().kernel('/api/filetree/getIDsByHPath', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    notebook: notebookId,
                    path: normalizedPath,
                }),
            });

            const data = await response.json();

            if (data.code !== 0 || !data.data || data.data.length === 0) {
                logger.debug(`[getDocumentByHPath] Document not found at path: ${normalizedPath}`);
                return null;
            }

            const docId = data.data[0];

            // 验证返回的是有效的文档 ID，而不是时间戳
            if (typeof docId === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(docId)) {
                logger.warn(`[getDocumentByHPath] Invalid ID (timestamp format): ${docId}`);
                return null;
            }

            logger.debug(`[getDocumentByHPath] Found document: ${docId}`);
            return docId;
        } catch (error) {
            logger.error('[getDocumentByHPath] Failed:', error);
            return null;
        }
    }

    /**
     * 通过服务端文章 ID 检查文档是否已存在
     * @param sourceId 服务端文章 ID
     * @returns 文档 ID，如果不存在返回 null
     */
    private async checkDocumentBySourceId(sourceId: string): Promise<string | null> {
        try {
            const sql = `SELECT block_id FROM attributes WHERE name='custom-source-id' AND value='${sourceId}' LIMIT 1`;
            const response = await getRuntime().kernel('/api/query/sql', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ stmt: sql }),
            });

            const data = await response.json();

            if (data.code !== 0 || !data.data || data.data.length === 0) {
                return null;
            }

            return data.data[0].block_id;
        } catch (error) {
            logger.error('Failed to check document by source ID:', error);
            return null;
        }
    }

    /**
     * 设置笔记同步助手默认属性
     * @param docId 文档 ID
     * @param type 类型："链接" 或 "消息"
     */
    private async setNoteHelperAttributes(docId: string, type: '链接' | '消息'): Promise<void> {
        try {
            const response = await getRuntime().kernel('/api/attr/setBlockAttrs', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: docId,
                    attrs: {
                        'custom-note-helper': '笔记同步助手',
                        'custom-note-helper-type': type,
                    },
                }),
            });

            const data = await response.json();

            if (data.code !== 0) {
                throw new Error(`Failed to set note-helper attributes: ${data.msg}`);
            }

            logger.debug(`Set note-helper attributes for doc ${docId}: type=${type}`);
        } catch (error) {
            logger.error('Failed to set note-helper attributes:', error);
            // 不抛出错误，因为这是非关键属性
        }
    }

    /**
     * 设置块的自定义属性
     * @param blockId 块 ID
     * @param sourceId 服务端文章 ID（可选，用于向后兼容）
     */
    private async setBlockAttributes(blockId: string, sourceId?: string): Promise<void> {
        try {
            const attrs: Record<string, string> = {};

            // 向后兼容：如果提供了sourceId，设置custom-source-id
            if (sourceId) {
                attrs['custom-source-id'] = sourceId;
            }

            if (Object.keys(attrs).length === 0) {
                return;  // 没有要设置的属性
            }

            const response = await getRuntime().kernel('/api/attr/setBlockAttrs', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: blockId,
                    attrs,
                }),
            });

            const data = await response.json();

            if (data.code !== 0) {
                throw new Error(`Failed to set block attributes: ${data.msg}`);
            }

            logger.debug(`Set block attributes for block ${blockId}`);
        } catch (error) {
            logger.error('Failed to set block attributes:', error);
            throw error;
        }
    }

    /**
     * 带重试机制的属性设置（用于关键属性）
     * @param blockId 块 ID
     * @param attrs 属性对象
     * @param maxRetries 最大重试次数，默认 2
     */
    private async setBlockAttrsWithRetry(
        blockId: string,
        attrs: Record<string, string>,
        maxRetries: number = 2
    ): Promise<void> {
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                const response = await getRuntime().kernel('/api/attr/setBlockAttrs', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ id: blockId, attrs }),
                });

                const data = await response.json();

                if (data.code === 0) {
                    logger.debug(`[setBlockAttrsWithRetry] Success on attempt ${attempt + 1}`);
                    return;
                }

                logger.warn(`[setBlockAttrsWithRetry] Failed attempt ${attempt + 1}: ${data.msg}`);

                if (attempt < maxRetries) {
                    // 递增延迟：100ms, 200ms, 300ms...
                    await this.sleep(100 * (attempt + 1));
                }
            } catch (error) {
                logger.error(`[setBlockAttrsWithRetry] Error on attempt ${attempt + 1}:`, error);
                if (attempt === maxRetries) {
                    throw error;
                }
                await this.sleep(100 * (attempt + 1));
            }
        }

        throw new Error(`Failed to set block attributes after ${maxRetries + 1} attempts`);
    }

    /**
     * 延迟函数
     */
    private sleep(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    /**
     * 获取块的单个属性值
     * @param blockId 块 ID
     * @param attrName 属性名
     * @returns 属性值，如果不存在返回 null
     */
    private async getBlockAttribute(blockId: string, attrName: string): Promise<string | null> {
        try {
            const response = await getRuntime().kernel('/api/attr/getBlockAttrs', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: blockId }),
            });

            const data = await response.json();

            if (data.code !== 0) {
                return null;
            }

            return data.data?.[attrName] || null;
        } catch (error) {
            logger.error('Failed to get block attribute:', error);
            return null;
        }
    }

    /**
     * 获取已合并的消息ID列表
     * @param docId 文档 ID
     * @returns 消息ID数组
     */
    private async getMergedIds(docId: string): Promise<string[]> {
        try {
            logger.debug(`[getMergedIds] Getting merged IDs for doc: ${docId}`);

            const idsJson = await this.getBlockAttribute(docId, 'custom-merged-ids');

            if (!idsJson) {
                logger.debug(`[getMergedIds] No merged IDs found for doc ${docId}, returning empty array`);
                return [];
            }

            logger.debug(`[getMergedIds] Retrieved JSON: ${idsJson.substring(0, 100)}...`);

            const ids = JSON.parse(idsJson);

            if (!Array.isArray(ids)) {
                logger.warn(`[getMergedIds] Merged IDs is not an array, got: ${typeof ids}`);
                return [];
            }

            logger.debug(`[getMergedIds] Found ${ids.length} merged IDs`);
            return ids;
        } catch (error) {
            logger.error('[getMergedIds] Failed to parse merged IDs:', error);
            return [];
        }
    }

    /**
     * 添加消息ID到已合并列表
     * @param docId 文档 ID
     * @param articleId 文章 ID
     */
    private async addMergedId(docId: string, articleId: string): Promise<void> {
        try {
            logger.debug(`[addMergedId] Adding article ${articleId} to doc ${docId}`);

            // 获取现有ID列表
            const mergedIds = await this.getMergedIds(docId);

            // 检查是否已存在
            if (mergedIds.includes(articleId)) {
                logger.debug(`[addMergedId] Article ${articleId} already in merged list, skipping`);
                return;
            }

            // 添加新ID
            mergedIds.push(articleId);

            logger.debug(`[addMergedId] Updating merged IDs list with ${mergedIds.length} items`);

            // 生成思源格式的时间戳（YYYYMMDDHHmmss）
            // 不使用ISO格式，因为ISO格式中的特殊字符会被思源误认为块ID引用
            const now = new Date();
            const siyuanTimestamp =
                now.getFullYear() +
                String(now.getMonth() + 1).padStart(2, '0') +
                String(now.getDate()).padStart(2, '0') +
                String(now.getHours()).padStart(2, '0') +
                String(now.getMinutes()).padStart(2, '0') +
                String(now.getSeconds()).padStart(2, '0');

            // 保存更新后的列表
            const response = await getRuntime().kernel('/api/attr/setBlockAttrs', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: docId,
                    attrs: {
                        'custom-merged-ids': JSON.stringify(mergedIds),
                        'custom-last-merge-time': siyuanTimestamp,  // 使用思源格式而不是ISO格式
                        'custom-merge-count': String(mergedIds.length),
                    },
                }),
            });

            const data = await response.json();

            if (data.code !== 0) {
                logger.error(`[addMergedId] Failed to save merged IDs:`, data);
                throw new Error(`Failed to add merged ID: ${data.msg}`);
            }

            logger.debug(`[addMergedId] Successfully added article ${articleId} to merged list (total: ${mergedIds.length})`);
        } catch (error) {
            logger.error('Failed to add merged ID:', error);
            throw error;
        }
    }

    /**
     * 获取默认笔记本 ID（第一个未关闭的笔记本）
     */
    async getDefaultNotebook(): Promise<string> {
        try {
            const response = await getRuntime().kernel('/api/notebook/lsNotebooks', {
                method: 'POST',
            });

            const data = await response.json();

            if (data.code !== 0 || !data.data || !data.data.notebooks) {
                throw new Error('Failed to get notebooks');
            }

            const notebooks = data.data.notebooks;

            // 返回第一个未关闭的笔记本
            const openNotebook = notebooks.find((nb: any) => !nb.closed);
            if (openNotebook) {
                return openNotebook.id;
            }

            // 如果没有打开的笔记本，返回第一个
            return notebooks[0]?.id || '';
        } catch (error) {
            logger.error('Failed to get default notebook:', error);
            throw error;
        }
    }

    /**
     * 获取目标笔记本 ID
     * 优先使用用户设置的笔记本，如果未设置则使用默认笔记本
     * @returns {Promise<{notebookId: string, isDefault: boolean}>} 笔记本ID和是否为默认
     */
    async getTargetNotebook(): Promise<{notebookId: string, isDefault: boolean}> {
        // 如果用户已设置目标笔记本，直接使用
        if (this.settings.targetNotebook) {
            return {
                notebookId: this.settings.targetNotebook,
                isDefault: false
            };
        }

        // 未设置时使用默认笔记本
        const defaultNotebook = await this.getDefaultNotebook();
        return {
            notebookId: defaultNotebook,
            isDefault: true
        };
    }

    /**
     * 获取所有未关闭的笔记本列表
     * @returns {Promise<Array<{id: string, name: string}>>} 笔记本列表
     */
    async getAllNotebooks(): Promise<Array<{id: string, name: string}>> {
        try {
            const response = await getRuntime().kernel('/api/notebook/lsNotebooks', {
                method: 'POST',
            });

            const data = await response.json();

            if (data.code !== 0 || !data.data || !data.data.notebooks) {
                throw new Error('Failed to get notebooks');
            }

            // 过滤出未关闭的笔记本，只返回 id 和 name
            return data.data.notebooks
                .filter((nb: any) => !nb.closed)
                .map((nb: any) => ({
                    id: nb.id,
                    name: nb.name
                }));
        } catch (error) {
            logger.error('Failed to get notebooks:', error);
            throw error;
        }
    }

    /**
     * 处理内容中的附件和图片链接，下载到本地并替换链接
     * @param content 原始内容
     * @returns 处理后的内容
     */
    async processAttachments(content: string): Promise<string> {
        logger.info(`[资源处理] ========== 开始处理文章资源 ==========`);
        logger.info(`[资源处理] 内容长度: ${content.length} 字符`);
        logger.info(`[资源处理] 图片模式: ${this.settings.imageMode}`);
        logger.debug(`[资源处理] 内容预览: ${content.substring(0, 500)}...`);
        let failures = 0;

        // 1. 处理图片链接 ![alt](url) - 仅在 LOCAL 模式下
        if (this.settings.imageMode === ImageMode.LOCAL) {
            const imageRegex = /!\[([^\]]*)\]\((https?:\/\/[^)]+)\)/g;
            const imageMatches: Array<{full: string, alt: string, url: string}> = [];
            let imageMatch;

            while ((imageMatch = imageRegex.exec(content)) !== null) {
                imageMatches.push({
                    full: imageMatch[0],
                    alt: imageMatch[1],
                    url: imageMatch[2]
                });
            }

            logger.info(`[图片处理] 检测到 ${imageMatches.length} 个图片链接`);

            if (imageMatches.length > 0) {
                for (let i = 0; i < imageMatches.length; i++) {
                    const item = imageMatches[i];
                    logger.info(`[图片处理] [${i + 1}/${imageMatches.length}] 开始处理图片`);
                    logger.info(`[图片处理] 原始链接: ${item.full}`);
                    logger.info(`[图片处理] 图片URL: ${item.url}`);

                    try {
                        const localPath = await this.downloadImage(item.url);
                        if (localPath) {
                            const newLink = `![${item.alt}](${localPath})`;
                            content = content.replace(item.full, newLink);
                            logger.info(`[图片处理] ✓ 下载成功`);
                            logger.info(`[图片处理] 本地路径: ${localPath}`);
                            logger.info(`[图片处理] 替换后链接: ${newLink}`);
                            logger.info(`[图片处理] 替换状态: 成功`);
                        } else {
                            failures++;
                            logger.warn(`[图片处理] ✗ 下载失败，保留原链接`);
                            logger.info(`[图片处理] 替换状态: 跳过（下载失败）`);
                        }
                    } catch (error) {
                        failures++;
                        logger.error(`[图片处理] ✗ 处理异常: ${error}`);
                        logger.info(`[图片处理] 替换状态: 跳过（异常）`);
                    }
                }
            }
        } else {
            logger.info(`[图片处理] 图片模式为 ${this.settings.imageMode}，跳过图片本地化`);
        }

        // 2. 处理附件链接 [文件名](url) - 排除图片链接，仅处理可下载文件
        const attachmentRegex = /(?<!!)\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g;
        const allLinks: Array<{full: string, displayName: string, url: string}> = [];
        let match;

        while ((match = attachmentRegex.exec(content)) !== null) {
            allLinks.push({
                full: match[0],
                displayName: match[1],
                url: match[2]
            });
        }

        // 过滤：服务端域名的链接无条件本地化，其他链接通过扩展名判断
        const matches = allLinks.filter(item => this.shouldLocalizeUrl(item.url));

        logger.info(`[附件处理] 检测到 ${allLinks.length} 个链接，其中 ${matches.length} 个需要本地化`);
        if (allLinks.length > matches.length) {
            const skipped = allLinks.filter(item => !this.shouldLocalizeUrl(item.url));
            skipped.forEach(item => {
                logger.debug(`[附件处理] 跳过普通链接: [${item.displayName}](${item.url})`);
            });
        }

        if (matches.length > 0) {
            for (let i = 0; i < matches.length; i++) {
                const item = matches[i];
                logger.info(`[附件处理] [${i + 1}/${matches.length}] 开始处理附件`);
                logger.info(`[附件处理] 原始链接: ${item.full}`);
                logger.info(`[附件处理] 文件名: ${item.displayName}`);
                logger.info(`[附件处理] 附件URL: ${item.url}`);

                try {
                    const localPath = await this.downloadAttachment(item.url, item.displayName);
                    if (localPath) {
                        const newLink = `[${item.displayName}](${localPath})`;
                        content = content.replace(item.full, newLink);
                        logger.info(`[附件处理] ✓ 下载成功`);
                        logger.info(`[附件处理] 本地路径: ${localPath}`);
                        logger.info(`[附件处理] 替换后链接: ${newLink}`);
                        logger.info(`[附件处理] 替换状态: 成功`);
                    } else {
                        failures++;
                        logger.warn(`[附件处理] ✗ 下载失败，保留原链接`);
                        logger.info(`[附件处理] 替换状态: 跳过（下载失败）`);
                    }
                } catch (error) {
                    failures++;
                    logger.error(`[附件处理] ✗ 处理异常: ${error}`);
                    logger.info(`[附件处理] 替换状态: 跳过（异常）`);
                }
            }
        }

        logger.info(`[资源处理] ========== 资源处理完成 ==========`);
        this.lastResourceFailures = failures;
        return content;
    }

    /**
     * 下载附件到本地
     * @param url 附件 URL
     * @param displayName markdown 链接中的显示名称（用作文件名）
     * @returns 本地路径
     */
    private async downloadAttachment(url: string, displayName: string): Promise<string | null> {
        try {
            // 1. 下载文件
            logger.info(`[附件下载] 发起网络请求...`);
            const download = await getRuntime().externalBinary(url);
            const arrayBuffer = download.bytes;
            logger.info(`[附件下载] 文件大小: ${(arrayBuffer.byteLength / 1024).toFixed(2)} KB`);

            // 2. 使用 displayName 作为文件名（确保有扩展名）
            let filename = sanitizeFileName(displayName);

            // 如果 displayName 没有扩展名，尝试从 URL 获取
            if (!filename.includes('.')) {
                const urlExtension = this.getExtensionFromUrl(url);
                if (urlExtension) {
                    filename = `${filename}.${urlExtension}`;
                }
            }
            logger.info(`[附件下载] 保存文件名: ${filename}`);

            // 3. 上传到思源
            // 验证路径必须以 assets/ 开头，否则使用默认路径
            let attachmentFolder = this.settings.attachmentFolder;
            if (!attachmentFolder.startsWith('assets/')) {
                attachmentFolder = DEFAULT_SETTINGS.attachmentFolder;
                logger.warn(`[附件下载] 路径未以 assets/ 开头，使用默认路径: ${attachmentFolder}`);
            }

            logger.info(`[附件下载] 上传目录: ${attachmentFolder}`);

            // 使用三层降级上传策略
            const uploadResult = await getRuntime().uploadAsset(arrayBuffer, filename, attachmentFolder);

            if (!uploadResult.success) {
                logger.error(`[附件下载] 上传失败: ${uploadResult.error}`);
                return null;  // 返回 null 但不抛异常，不阻塞流程
            }

            logger.info(`[附件下载] 上传成功，路径: ${uploadResult.path}`);
            return uploadResult.path || null;
        } catch (error) {
            logger.error(`[附件下载] 失败: ${error}`);
            return null;
        }
    }

    /**
     * 下载图片到本地
     * @param url 图片 URL
     * @returns 本地路径
     */
    private async downloadImage(url: string): Promise<string | null> {
        try {
            // 1. 下载图片
            logger.info(`[图片下载] 发起网络请求...`);
            const download = await getRuntime().externalBinary(url);
            const arrayBuffer = download.bytes;
            logger.info(`[图片下载] 文件大小: ${(arrayBuffer.byteLength / 1024).toFixed(2)} KB`);

            // 2. 生成文件名（从 URL 提取或生成唯一名）
            let filename = this.getFilenameFromUrl(url);
            if (!filename) {
                // 生成唯一文件名
                const ext = this.getExtensionFromUrl(url) || 'jpg';
                filename = `image-${Date.now()}-${Math.random().toString(36).substring(7)}.${ext}`;
            }
            filename = sanitizeFileName(filename);
            logger.info(`[图片下载] 保存文件名: ${filename}`);

            // 3. 上传到思源（使用图片专用目录）
            // 渲染目录模板中的日期变量
            let imageFolder = this.settings.imageAttachmentFolder || this.settings.attachmentFolder;
            const now = new Date().toISOString();
            const today = formatDate(now, this.settings.folderDateFormat);

            // 生成分开的时间变量
            const dt = DateTime.fromISO(now);
            const year = dt.toFormat('yyyy');
            const month = dt.toFormat('MM');
            const day = dt.toFormat('dd');
            const hour = dt.toFormat('HH');
            const minute = dt.toFormat('mm');
            const second = dt.toFormat('ss');
            const weekday = WEEKDAY_MAP[dt.weekday] || '';
            const quarter = `Q${dt.quarter}`;

            // 替换所有时间变量
            imageFolder = imageFolder
                .replace(/\{\{\{date\}\}\}/g, today)
                .replace(/\{\{\{year\}\}\}/g, year)
                .replace(/\{\{\{month\}\}\}/g, month)
                .replace(/\{\{\{day\}\}\}/g, day)
                .replace(/\{\{\{hour\}\}\}/g, hour)
                .replace(/\{\{\{minute\}\}\}/g, minute)
                .replace(/\{\{\{second\}\}\}/g, second)
                .replace(/\{\{\{weekday\}\}\}/g, weekday)
                .replace(/\{\{\{quarter\}\}\}/g, quarter);

            // 验证路径必须以 assets/ 开头，否则使用默认路径
            if (!imageFolder.startsWith('assets/')) {
                // 使用默认图片路径模板并替换日期变量
                imageFolder = DEFAULT_SETTINGS.imageAttachmentFolder
                    .replace(/\{\{\{date\}\}\}/g, today)
                    .replace(/\{\{\{year\}\}\}/g, year)
                    .replace(/\{\{\{month\}\}\}/g, month)
                    .replace(/\{\{\{day\}\}\}/g, day);
                logger.warn(`[图片下载] 路径未以 assets/ 开头，使用默认路径: ${imageFolder}`);
            }
            logger.info(`[图片下载] 上传目录: ${imageFolder}`);

            // 使用三层降级上传策略
            const uploadResult = await getRuntime().uploadAsset(arrayBuffer, filename, imageFolder);

            if (!uploadResult.success) {
                logger.error(`[图片下载] 上传失败: ${uploadResult.error}`);
                return null;  // 返回 null 但不抛异常，不阻塞流程
            }

            logger.info(`[图片下载] 上传成功，路径: ${uploadResult.path}`);
            return uploadResult.path || null;
        } catch (error) {
            logger.error(`[图片下载] 失败: ${error}`);
            return null;
        }
    }

    /**
     * 从 URL 中提取文件名
     */
    private getFilenameFromUrl(url: string): string | null {
        try {
            const urlObj = new URL(url);
            const pathname = urlObj.pathname;
            const filename = pathname.split('/').pop();
            // 只返回有扩展名的文件名
            if (filename && filename.includes('.')) {
                return filename;
            }
        } catch {
            // URL 解析失败
        }
        return null;
    }

    /**
     * 从 URL 中提取文件扩展名
     */
    private getExtensionFromUrl(url: string): string | null {
        try {
            const urlObj = new URL(url);
            const pathname = urlObj.pathname;
            const lastDotIndex = pathname.lastIndexOf('.');
            if (lastDotIndex !== -1) {
                return pathname.substring(lastDotIndex + 1).toLowerCase();
            }
        } catch {
            // URL 解析失败
        }
        return null;
    }

    /**
     * 判断 URL 是否指向可下载的文件附件
     * 通过 URL 路径的扩展名判断，排除普通网页链接
     */
    private isDownloadableFileUrl(url: string): boolean {
        const ext = this.getExtensionFromUrl(url);
        if (!ext) {
            return false;
        }
        return DOWNLOADABLE_FILE_EXTENSIONS.has(ext);
    }

    /**
     * 判断 URL 是否来自服务端域名
     * 这些域名的资源需要无条件本地化
     */
    private isServiceDomain(url: string): boolean {
        try {
            const hostname = new URL(url).hostname;
            return SERVICE_DOMAINS.some(domain =>
                hostname === domain || hostname.endsWith('.' + domain)
            );
        } catch {
            return false;
        }
    }

    /**
     * 判断 URL 是否需要本地化
     * 服务端域名的链接无条件本地化，其他链接通过扩展名判断
     */
    private shouldLocalizeUrl(url: string): boolean {
        return this.isServiceDomain(url) || this.isDownloadableFileUrl(url);
    }
}
