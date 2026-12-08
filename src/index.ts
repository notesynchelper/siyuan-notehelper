/**
 * 笔记同步助手 - 思源笔记插件
 * 主入口文件
 */

import {
    Plugin,
    showMessage,
    confirm,
    Dialog,
} from 'siyuan';
import './index.scss';

import { logger, LogLevel } from './utils/logger';
import { PluginSettings, DEFAULT_SETTINGS, createDefaultSettings } from './settings';
import { SyncManager } from './sync/syncManager';
import { ImageLocalizer } from './imageLocalizer/imageLocalizer';
import { getArticleCount, clearAllArticles, fetchVipStatus, getQrCodeUrl, VipStatus } from './api';
import { formatDate } from './utils/util';
import { SettingsForm } from './ui/SettingsForm';
import { DockSyncBadge } from './ui/syncBadge';
import { checkAndUpdate, getRemoteVersion, getLocalVersion, compareVersions, performUpdate } from './updater';
import { validateTemplate, validateDateFormat, validateNumberRange } from './settings/validation';
import { shouldRunSyncOnStart, markAutoSyncStarted } from './sync/syncOnStartGate';
import { setRuntimeAdapter, getRuntime } from './sync/runtimeAdapter';
import { createBrowserRuntime } from './sync/browserRuntime';
import { createRuntimeStateAccess, SyncStateAccess } from './sync/syncState';
import {
    ScheduleMode, evaluateScheduleMode, rpcCall, fetchOwnPetal, PingResult,
} from './sync/scheduleCoordinator';
import { computeEffectiveFrequency, isBackgroundCapable } from './sync/background';
import { waitForSiyuanSyncSettled, SyncGateOutcome } from './sync/siyuanSyncGate';

const SETTINGS_KEY = 'notehelper-settings';
const DOCK_TYPE = 'notehelper_sync_dock';

// 需要在保存前校验的表单字段。放模块作用域是因为两处都要用：字段的 blur 处理器，
// 以及「拆表单时强制落地」那条路径（那时 blur 根本没机会触发，见 validateField）。
const TEMPLATE_FIELDS = new Set(['folder', 'filename', 'messageFolder', 'mergeFolder', 'singleFileName', 'mergeFolderTemplate', 'template', 'wechatMessageTemplate', 'mergeMessageTemplate']);
const DATE_FORMAT_FIELDS = new Set(['folderDateFormat', 'filenameDateFormat', 'messageFolderDateFormat', 'singleFileDateFormat', 'mergeFolderDateFormat', 'dateSavedFormat']);
const NUMBER_FIELDS: Record<string, { name: string; min: number | (() => number); max: number; allowZero?: boolean }> = {
    // docker 且 >=3.7.0 允许 10 分钟起步（后台最低间隔）；其余端保持 15 分钟起步
    frequency: { name: '同步频率（分钟）', min: () => (isBackgroundCapable((globalThis as any)?.siyuan?.config?.system) ? 10 : 15), max: 1440, allowZero: true },
    jpegQuality: { name: 'JPEG 质量', min: 1, max: 100 },
    imageDownloadRetries: { name: '重试次数', min: 0, max: 10 },
};
const FIELD_NAME_MAP: Record<string, string> = {
    folder: '文章文件夹', filename: '文件名', messageFolder: '消息文件夹', mergeFolder: '合并文件夹',
    singleFileName: '单文件名', mergeFolderTemplate: '合并路径模板',
    template: '内容模板', wechatMessageTemplate: '企微消息模板',
    mergeMessageTemplate: '合并消息模板',
    folderDateFormat: '文件夹日期格式', filenameDateFormat: '文件名日期格式', messageFolderDateFormat: '消息文件夹日期格式',
    singleFileDateFormat: '单文件日期格式', mergeFolderDateFormat: '合并文件夹日期格式',
    dateSavedFormat: '保存日期格式',
};

/** 该字段是否需要走校验。 */
function needsValidation(fieldId: string): boolean {
    return TEMPLATE_FIELDS.has(fieldId) || DATE_FORMAT_FIELDS.has(fieldId) || !!NUMBER_FIELDS[fieldId];
}

/**
 * 校验单个字段；不合法时把它还原成聚焦前的值（`dataset.prevValue`）并返回 false。
 * 校验函数自身会向用户弹提示。
 */
function validateField(el: HTMLInputElement): boolean {
    const fieldId = el.id;
    const label = FIELD_NAME_MAP[fieldId] || fieldId;
    let valid = true;
    if (TEMPLATE_FIELDS.has(fieldId)) {
        valid = validateTemplate(el.value, label);
    } else if (DATE_FORMAT_FIELDS.has(fieldId)) {
        valid = validateDateFormat(el.value, label);
    } else if (NUMBER_FIELDS[fieldId]) {
        const cfg = NUMBER_FIELDS[fieldId];
        const min = typeof cfg.min === 'function' ? cfg.min() : cfg.min;
        valid = validateNumberRange(el.value, cfg.name, min, cfg.max, cfg.allowZero);
    }
    if (!valid) {
        el.value = el.dataset.prevValue || '';
    }
    return valid;
}

// 中文文本定义（替代i18n）
const zhCN = {
    name: "笔记同步助手",  // SiYuan 可能期望的 name 属性
    pluginName: "笔记同步助手",
    pluginDescription: "从微信同步到思源笔记,支持文字、图片、聊天记录、文章",

    sync: "同步",
    syncing: "同步中...",
    syncComplete: "同步完成",
    syncFailed: "同步失败",
    syncNow: "立即同步",
    resetSync: "重置同步时间",
    resetSyncConfirm: "确认重置同步时间？这将在下次同步时获取所有文章。",
    lastSyncAt: "上次同步时间",
    noSyncYet: "尚未同步",

    settings: "设置",
    save: "保存",
    cancel: "取消",
    delete: "删除",
    confirm: "确认",

    basicSettings: "基础设置",
    apiKey: "API 密钥",
    apiKeyDesc: "你的笔记同步服务 API 密钥",
    endpoint: "服务端点",
    endpointDesc: "笔记同步服务器地址",
    filter: "过滤器",
    filterDesc: "同步文章的过滤条件",
    customQuery: "自定义查询",
    customQueryDesc: "高级用户可以自定义 GraphQL 查询",

    syncSettings: "同步设置",
    lastSyncTimeEdit: "最后同步时间",
    lastSyncTimeEditDesc: "手动设置最后同步时间，影响增量同步起点",
    frequency: "定时同步频率",
    frequencyDesc: "自动同步间隔（分钟），0 表示禁用",
    syncOnStart: "启动时同步",
    syncOnStartDesc: "思源笔记启动时自动同步",
    mergeMode: "合并模式",
    mergeModeNone: "不合并（每篇文章独立文件）",
    mergeModeMessages: "仅合并企微消息",
    mergeModeAll: "合并所有文章到单个文件",
    messageSortOrder: "消息排序",
    messageSortOrderDesc: "合并文件中消息的排序方式",
    messageSortOrderAsc: "正序（旧消息在前）",
    messageSortOrderDesc2: "倒序（新消息在前）",

    folderSettings: "笔记同步位置",
    targetNotebook: "目标笔记本",
    targetNotebookDesc: "选择同步内容保存到哪个笔记本",
    folder: "目标文件夹",
    folderDesc: "文章保存的文件夹路径（支持模板变量）",
    folderDateFormat: "文件夹日期格式",
    filename: "文件名模板",
    filenameDesc: "文件名格式（支持模板变量）",
    filenameDateFormat: "文件名日期格式",
    messageFolder: "消息独立路径",
    messageFolderDesc: "独立文件模式下微信/企微消息的保存文件夹（留空则与文章目标文件夹相同，支持模板变量）",
    messageFolderDateFormat: "消息路径日期格式",
    messageFolderDateFormatDesc: "用于消息独立路径中 {{{date}}} 变量的日期格式",
    singleFileName: "单文件模式文件名",
    singleFileDateFormat: "单文件日期格式",
    attachmentFolder: "附件文件夹",

    mergeSettings: "合并消息设置",
    mergeFolderTemplate: "合并消息路径模板",
    mergeFolderTemplateDesc: "支持 {{{date}}} 占位符，日期格式根据 mergeFolderDateFormat 设置",
    mergeMessageTemplate: "合并消息格式模板",
    mergeMessageTemplateDesc: "支持 Mustache 变量：{{{dateSaved}}}, {{{content}}}。使用 --- 作为消息分隔符",

    templateSettings: "模板设置",
    template: "内容模板",
    templateDesc: "使用 Mustache 语法自定义文章渲染模板",
    frontMatterTemplate: "前言模板",
    frontMatterVariables: "笔记自定义属性",
    wechatMessageTemplate: "企微消息模板",
    sectionSeparator: "消息分隔符开始",
    sectionSeparatorEnd: "消息分隔符结束",

    dateSettings: "日期和时间",
    dateHighlightedFormat: "高亮日期格式",
    dateSavedFormat: "保存日期格式",

    highlightSettings: "高亮设置",
    highlightOrder: "高亮排序",
    highlightOrderLocation: "按文章中的位置",
    highlightOrderTime: "按更新时间",
    enableHighlightColorRender: "启用高亮颜色渲染",
    highlightColorMapping: "高亮颜色映射",

    imageSettings: "图片处理",
    imageMode: "图片处理模式",
    imageModeLocal: "本地缓存（下载到本地）",
    imageModeRemote: "保留原始链接（默认）",
    imageModeDisabled: "禁用（注释掉图片）",
    imageModeProxy: "使用在线图床",
    imageModeDesc: "选择如何处理笔记中的图片",
    imageModeProxyWarning: "⚠️ 开启后需要海外网络环境才能正常加载图片",
    imageAttachmentFolder: "图片存储文件夹",
    enablePngToJpeg: "PNG 转 JPEG",
    jpegQuality: "JPEG 质量",
    imageDownloadRetries: "图片下载重试次数",
    imageAttachmentFolderDesc: "本地缓存模式下图片的存储路径，支持 {{{date}}} 变量",

    // 附件设置
    attachmentSettings: "附件设置",
    attachmentFolder: "附件存储位置",
    attachmentFolderDesc: "文件附件的默认存储路径",

    articleManagement: "文章管理",
    viewArticleCount: "查看云空间文章数量",
    articleCount: "云空间共有 {count} 篇文章",
    deleteCurrentArticle: "删除当前文章",
    deleteCurrentArticleConfirm: "确认从云空间删除当前文章？",
    clearAllArticles: "清空云空间所有文章",
    clearAllArticlesConfirm: "确认清空云空间的所有文章？此操作不可恢复！",
    burnAfterReading: "阅后即焚",
    burnAfterReadingDesc: "开启后，每篇内容成功同步到思源后，会从云空间删除对应原文。删除不可恢复；图片/附件未能本地化的内容会保留在云空间。仅建议单台设备同步时开启，其他设备将收不到已删除的内容。",
    burnAfterReadingConfirmTitle: "确认开启阅后即焚？",
    burnAfterReadingConfirmBody: "开启后，内容成功同步到思源后会从云空间<b>永久删除</b>，无回收站、无法恢复。<br><br>• 其他设备（包括其他思源、Obsidian 等）将收不到已删除的内容，请仅在一台设备上同步；<br>• 图片/附件未能本地化的内容不会删除，保留在云空间；<br>• 关闭后不会恢复已删除的内容。",
    burnAfterReadingMultiDeviceWarn: "检测到其他设备近 30 天仍在同步本账号。开启阅后即焚后，这些设备将收不到已删除的内容。",

    errors: {
        noApiKey: "请先在设置中配置 API 密钥",
        syncInProgress: "同步正在进行中，请稍后再试",
        networkError: "网络错误，请检查网络连接",
        apiError: "API 调用失败",
        fileError: "文件操作失败",
        imageDownloadFailed: "图片下载失败",
        templateError: "模板渲染错误"
    },

    success: {
        settingsSaved: "设置已保存",
        syncCompleted: "同步完成，共处理 {count} 篇文章",
        articleDeleted: "文章已删除",
        articlesCleared: "云空间已清空"
    },

    commands: {
        sync: "同步笔记",
        resetSync: "重置同步时间",
        openSettings: "打开设置"
    },

    dock: {
        title: "同步",
        status: "状态",
        quickSync: "立即同步"
    },

    tips: {
        templateVariables: "可用变量：{title}、{content}、{author}、{date}、{tags} 等",
        dateFormat: "日期格式使用 Luxon 语法，如：yyyy-MM-dd HH:mm:ss",
        mergeMode: "合并模式决定如何组织文章：独立文件、按日期合并企微消息、或全部合并",
        wechatMessage: "企微消息格式：同步助手_yyyyMMdd_xxx_类型"
    },

    // 新增：会员中心
    vipCenter: "会员中心",
    vipStatusLoading: "加载中...",
    vipBuyLabel: "购买高级权益",
    vipGroupLabel: "加入交流群",

    // 新增：文章管理增强
    articleCountDesc: "显示云空间中文章和消息的总数量",
    refreshing: "刷新中...",
    clearing: "清空中...",

    // 新增：高级设置
    advancedSettings: "高级设置",
    frontMatterVariablesDesc: "自定义思源文档属性。默认包含 note-helper（笔记同步助手）和 note-helper-type（链接/消息）",
    wechatMessageTemplateDesc: "可用变量：{{{dateSaved}}}, {{{content}}}, {{{title}}}, {{{id}}}",
    frontMatterTemplateDesc: "输入 YAML 模板来渲染前置元数据",
    dateSavedFormatDesc: "dateSaved 变量的日期格式",

    // 新增：图片处理
    imageModeDesc: "选择如何处理笔记中的图片",
    enablePngToJpegDesc: "将PNG图片转换为JPEG格式以节省空间",
    jpegQualityDesc: "设置JPEG压缩质量（0-100），默认85",
    imageDownloadRetriesDesc: "图片下载失败时的重试次数",
    imageAttachmentFolderDesc: "本地化图片的存储路径，支持 {{{date}}} 变量",

    // 新增：版本检查
    currentVersion: "当前版本",
    checkUpdate: "检查更新",
    checkingUpdate: "检查中...",
    latestVersion: "已是最新版本",
    newVersionAvailable: "发现新版本",
    updateCheckFailed: "检查失败"
};

export default class NoteHelperPlugin extends Plugin {

    // 同步种入默认值：onload 必须在第一个 await 之前就注册 dock（见 onload 注释），
    // 那一刻 dock init 可能已经读 this.settings，所以这里保证它从一开始就是合法对象。
    // 用 createDefaultSettings() 深拷贝（不是浅拷贝），避免共享 DEFAULT_SETTINGS 的嵌套对象被原地写污染。
    // loadSettings() 之后用 Object.assign 原地更新，保持引用稳定（SyncManager/FileHandler 持有同一引用）。
    private settings: PluginSettings = createDefaultSettings();
    private syncManager: SyncManager;
    private imageLocalizer: ImageLocalizer;
    private dockElement: HTMLElement;
    // 幂等标记：确保本插件对同一实例只调用一次 addDock。
    // 注意它只约束「本插件不会重复注册」；SiYuan 的侧栏 dock 区按 type 唯一，
    // 同 type 重复注册会覆盖而非叠加（这也是 dock 不像顶栏那样会刷出一排重复图标的原因）。
    private syncDockAdded = false;
    // settings 是否已从磁盘加载完成。dock init 可能早于 onload 的 await loadSettings()
    // 完成（SiYuan loader 不 await onload），此时绝不能用默认值渲染设置表单——否则用户
    // 随后的任意改动会经 extractFormValues 把默认值整张存回、覆盖真实配置（数据丢失）。
    private settingsLoaded = false;
    // dock 设置表单是否已渲染绑定，幂等防止 init 与 onload 两条补渲染路径重复绑定。
    private dockFormRendered = false;
    // dock 按钮上的状态徽标（同时是手动同步入口）。
    private syncBadge: DockSyncBadge | null = null;
    // 上一次同步是否失败。不持久化——它描述的是「本次会话里最近一次同步的结果」，
    // 存盘反而会让重启后仍顶着一个红点，而那次失败早已无从重试。
    private lastSyncFailed = false;
    // 官方设置入口打开的弹窗。同一时刻只允许存在一个设置表单（见 openSetting）。
    private settingsDialog: Dialog | null = null;
    // 当前那份活的设置表单所在的容器（dock 里的 #settingsFormArea 或弹窗里的 div）。
    private activeSettingsContainer: HTMLElement | null = null;
    // 表单改动的防抖保存定时器。提到实例上是为了能在【表单被换掉之前】强制落地——
    // 否则「改一个字段 → 500ms 内打开设置弹窗」会让 dock 表单先被清空，定时器再去
    // 一个空容器里提字段，提出来是空的，这次改动就被静默丢掉了。
    private settingsSaveTimer: ReturnType<typeof setTimeout> | null = null;
    // 最后聚焦过的设置字段。表单被强拆时（Esc 关弹窗 / 卸载插件）容器已经脱离文档，
    // document.activeElement 找不回它了，但那次编辑仍需要校验，所以自己记一份。
    private lastFocusedSettingsField: HTMLInputElement | null = null;
    // 插件是否已卸载。所有异步回调（保存完成后的重排定时同步、弹窗延迟触发的
    // destroyCallback）都要看它——它们可能在 onunload 之后才跑，那时再去重排定时器，
    // 等于让一个已停用的旧实例继续在后台同步（还可能和新实例并行）。
    private unloaded = false;
    // 「启动时同步」的等待定时器。存到实例上是为了能在 onunload 里清掉——否则插件被停用/
    // 重载后，旧实例那个定时器仍会到点触发一次同步，和新实例撞在一起。
    private syncOnStartTimer: ReturnType<typeof setTimeout> | null = null;
    // 前端本地定时同步的 interval 句柄（kernel 模式下不启动，见 scheduleCoordinator）
    private localSyncIntervalId: ReturnType<typeof setInterval> | null = null;
    // 调度模式（四态，见 src/sync/scheduleCoordinator.ts）。null=尚未评估。
    private scheduleMode: ScheduleMode | null = null;
    private scheduleEvaluation = 0;
    private effectiveFrequencyMinutes: number | null = null;
    private kernelLastSyncAt: string | null = null;
    private settingsApplyPending = false;
    // 同步状态访问器（游标等在 notehelper-sync-state 文件，本地模式前端是写者）
    private syncStateAccess: SyncStateAccess | null = null;
    // kernel 模式下 dock 状态轮询句柄（打开浏览器期间刷 lastSyncAt 展示）
    private kernelStatusTimer: ReturnType<typeof setInterval> | null = null;
    // kernel-plugin-state-change 事件句柄（onunload 解绑用）
    private scheduleStateHandler: (() => void) | null = null;
    // 「等思源同步落地」那道闸的取消句柄。卸载时必须调，否则闸会攥着 eventBus 监听器
    // 和定时器空等到超时（最长 5 分钟），而那时插件实例早就废了。
    private syncOnStartGateCancel: (() => void) | null = null;

    // 初始化 i18n - 在类定义时就设置，避免 SiYuan 访问时为 null
    public i18n = {
        zh_CN: zhCN
    };

    async onload() {
        // 先设置默认日志级别（生产环境使用INFO）
        logger.setLevel(LogLevel.INFO);
        logger.debug('Loading Note Sync Helper plugin...');

        // ⚠️ 运行时适配器必须最先注入：同步核心（api/fileHandler/syncManager）
        // 的一切网络与存储都经它（方案 §6），晚于此的任何同步代码都会拿不到 runtime。
        setRuntimeAdapter(createBrowserRuntime(this));

        // ⚠️ 顺序要求：下面这一段（addIcons → 构造管理器 → addSyncDock）必须全部
        // 跑在 onload 的【第一个 await 之前】，即同步阶段完成。
        // 原因：SiYuan 启动 loadPlugins(init=true) 不 await onload，插件实例在
        // `await plugin.onload()` 之前就被 push 进 app.plugins；随后布局阶段
        // afterLoadPlugin() 会遍历 plugin.docks 调 genButton() 画侧栏按钮。
        // 若把 addDock 放在 `await loadSettings()` 之后，冷启动时按钮生成可能先于
        // dock 注册 → 「同」字图标缺失。所以这里在任何 await 之前同步注册。

        // 注册自定义图标 - 使用"同"字（dock 引用 #iconNoteSync，需先于 addDock）
        this.addIcons(`
<symbol id="iconNoteSync" viewBox="0 0 32 32">
  <text x="50%" y="50%" text-anchor="middle" dominant-baseline="central"
        font-size="30" font-weight="bold" font-family="system-ui, -apple-system, sans-serif"
        fill="currentColor">同</text>
</symbol>
`);

        // 同步构造管理器：this.settings 已 seed 默认值，管理器持有其稳定引用，
        // dock init 里的 loadNotebookOptions() 会用到 this.syncManager，必须先就位。
        // deps：浏览器通知=siyuan showMessage；自动同步回调=刷新 syncOnStart 冷却戳
        //（kernel 侧不带这两个，冷却戳留在前端 localStorage，桌面/手机行为不变）。
        this.syncManager = new SyncManager(this, this.settings, {
            notify: (message, timeout, type, id) => showMessage(message, timeout, type, id),
            onAutoSyncStart: () => markAutoSyncStarted(),
            canWriteState: () => this.ownsLocalState(),
        });
        this.imageLocalizer = new ImageLocalizer(this, this.settings);

        // 注册左侧栏「同」字 dock —— 插件唯一入口图标，且是仅有的一个。
        // 顶栏图标已彻底移除：addTopBar 每次调用都会向 #barPlugins 追加新 DOM、不去重，
        // onLayoutReady/afterLoadPlugin 被重复触发时会叠加出一排重复图标（本次修复的 bug）。
        this.addSyncDock();

        // —— 以下为异步/可后置阶段 ——

        // 加载设置（原地更新已 seed 的 this.settings）
        await this.loadSettings();

        this.settings.syncing = false;
        this.settings.intervalId = null;
        // 必须先判定所有权；kernel 模式下前端既不迁移，也不建立可写访问器。
        await this.refreshScheduleMode('onload');
        if (this.unloaded) return;
        this.settingsLoaded = true;

        // 冷启动竞态兜底：若 dock init 已先于 loadSettings 跑完（此时只渲染了「加载设置中」），
        // 现在设置已就绪，补渲染设置表单。正常情况下 init 晚于此处、由 init 自己渲染。
        if (this.dockElement) {
            this.populateDockSettingsForm();
        }
        // 状态刷新【不能】放进上面的 if：徽标挂在 dock 按钮上、面板没展开时也在，
        // 而 onLayoutReady 可能早于这里跑完，那时徽标是用默认设置画的。
        // 不在这里无条件刷一次，没打开过面板的用户会一直看到「未配置」的黄点。
        this.updateDockStatus();

        // 根据设置更新日志级别
        this.updateLogLevel();

        // 注册命令
        this.registerCommands();

        // 启动时同步 - 延长延迟时间，减少启动时的资源占用
        // ⚠️ 手机端（尤其安卓）从后台切回前台会重载 webview → 重跑 onload，等于把
        // 「启动时同步」变成「每次回前台都同步」。用跨重载冷却闸去抖：距上次自动同步
        // 不足冷却期就跳过本次 syncOnStart，频繁切前后台不再反复同步。
        // 冷却时间戳由 syncManager.sync 在同步【真正开跑】时写入（不是在这里调度时写），
        // 这样若用户开 App 后 10s 内就切后台导致定时器被取消、同步从未发生，下次回前台
        // 不会因为一个「没跑成的同步」而被误判跳过——避免丢掉启动同步。
        if (this.settings.syncOnStart && shouldRunSyncOnStart(Date.now(), undefined, this.kernelLastSyncAt)) {
            // ⚠️ 闸必须【现在就挂监听】，不能等那 10 秒之后再挂：思源的感知同步/定时同步
            // 完全可能在这 10 秒里就已经开跑，那时 sync-start 早发过了，晚挂的监听收不到，
            // 闸就会在静默期结束后误判成「没有同步要等」而放行，照样跟同步撞车。
            const gate = this.startSiyuanSyncGate();
            this.syncOnStartTimer = setTimeout(() => {
                this.syncOnStartTimer = null;
                this.runSyncOnStart(gate);
            }, 10000); // 10 秒让思源自己先启动完；云同步还要不要再等，由闸判定
        }

        // 内核插件启停/重载 → 重新评估调度所有权（如用户在集市里启用了本插件）
        if (!this.scheduleStateHandler) {
            this.scheduleStateHandler = () => {
                this.refreshScheduleMode('kernel-state-change').catch(() => {});
            };
            // 事件存在于 >=3.7.0 前端；siyuan@1.1.3 类型声明滞后，用断言（旧版不触发、无副作用）
            (this.eventBus as any).on('kernel-plugin-state-change', this.scheduleStateHandler);
        }

        logger.debug('Note Sync Helper plugin loaded successfully');
    }

    async onLayoutReady() {
        logger.debug('Layout ready');
        // dock 已在 onload 注册；此处不再注册任何图标，避免重复。
        // 侧栏按钮由 afterLoadPlugin 生成，到这里通常已经在 DOM 里；DockSyncBadge
        // 自带有界重试，晚到也能挂上。它只往按钮里塞一个 span，不动 SiYuan 的结构。
        this.mountSyncBadge();
    }

    async onunload() {
        logger.debug('Unloading Note Sync Helper plugin...');

        // 必须最先置位：下面 destroy 弹窗触发的 destroyCallback 是延迟执行的，
        // 而此前可能还有一次保存正在途中；它们的回调都要能看到「已卸载」。
        this.unloaded = true;
        ++this.scheduleEvaluation;

        // 停止定时同步与内核状态轮询
        this.stopLocalScheduledSync();
        this.stopKernelStatusPolling();
        if (this.scheduleStateHandler) {
            (this.eventBus as any).off('kernel-plugin-state-change', this.scheduleStateHandler);
        }

        // 启动同步还在等待中的话一并取消，别让已卸载的旧实例到点再同步一次。
        if (this.syncOnStartTimer) {
            clearTimeout(this.syncOnStartTimer);
            this.syncOnStartTimer = null;
        }
        // 闸可能正挂着思源 eventBus 的监听器空等，立刻收摊。
        this.syncOnStartGateCancel?.();
        this.syncOnStartGateCancel = null;

        // 卸载前把还没落地的表单改动收掉，别让用户最后那次输入随插件一起消失。
        // reschedule:false —— 别让保存回调把刚停掉的定时同步又种回来。
        this.flushPendingSettingsSave({ force: true, reschedule: false });

        // 设置弹窗挂在 document.body 上、不随 dock 一起消失：不显式销毁的话，插件被
        // 停用/重载后会留下一个仍绑着旧实例回调的僵尸弹窗。
        this.settingsDialog?.destroy();
        this.settingsDialog = null;
        this.activeSettingsContainer = null;

        // 摘掉 dock 按钮上的徽标 —— 它挂在 SiYuan 自己的 DOM 上，插件卸载后不清理
        // 会留下一个点不动的死圆点。
        this.syncBadge?.destroy();
        this.syncBadge = null;
    }

    /**
     * 挂载 dock 按钮上的同步状态徽标（点它 = 手动同步）。
     * 幂等：重复调用只会有一个徽标实例。
     */
    private mountSyncBadge() {
        if (this.syncBadge) {
            this.updateSyncBadge();
            return;
        }
        this.syncBadge = new DockSyncBadge({
            // SiYuan 的 addDock 会把 type 前缀成 `${plugin.name}${type}`，侧栏按钮上的
            // data-type 是前缀后的值；裸 type 作为兜底候选一起传，防止哪天上游改了拼法。
            dockTypes: [`${this.name}${DOCK_TYPE}`, DOCK_TYPE],
            onSync: () => this.performSync(),
        });
        this.syncBadge.start();
        this.updateSyncBadge();
    }

    /**
     * 同步设置区的 i18n 增补：后台能力提示（仅 docker 显示，桌面/手机不出现）与
     * 频率下限说明。文案三态见方案 §2 表格。
     */
    private buildSyncSettingsI18n(): Record<string, unknown> {
        const base: Record<string, unknown> = { ...this.i18n.zh_CN };
        const system = (window as any)?.siyuan?.config?.system;
        if (!isBackgroundCapable(system)) {
            // 细分：docker 但版本低于 3.7.0 → 升级提示（需求点 1）；桌面/手机保持零提示
            if (system?.container === 'docker') {
                base.bgSyncHint = 'Docker 分支持后台自动同步，请升级思源至 3.7.0 及以上版本后使用';
            }
            return base;
        }
        // docker：频率允许 0 或 10-1440（非 docker 保持 0 或 15-1440）
        base.frequencyMin = 10;
        if (this.settings.frequency > 0) {
            base.frequencyMinNote = '后台自动同步最低间隔 10 分钟；设置低于 10 分钟时按 10 分钟执行';
        }
        if (this.settingsApplyPending) {
            base.bgSyncHint = '设置已保存，下轮内核生效';
        } else if (this.scheduleMode === 'kernel-active' && this.settings.frequency > 0 && this.effectiveFrequencyMinutes > 0) {
            base.bgSyncHint = `✅ 后台自动同步运行中：无需打开浏览器，每 ${this.effectiveFrequencyMinutes} 分钟自动同步`;
        } else {
            base.bgSyncHint = '当前版本支持后台自动同步：开启定时后，即使不打开浏览器也会自动运行';
        }
        return base;
    }

    /**
     * 调度模式评估与执行（onload / 设置保存 / kernel 状态变化 / 不可达重试）。
     * - unsupported / local：本地定时器按 frequency 启停（行为与改造前一致）
     * - kernel-active：停本地定时器；通知 kernel 重读设置（applySettings）；
     *   起一个轻量轮询把内核的 lastSyncAt 镜像到 UI
     * - kernel-owned-unreachable：本地定时器保持停止（防双写），等重探测
     */
    private ownsLocalState(): boolean {
        return !this.unloaded && (this.scheduleMode === 'local' || this.scheduleMode === 'unsupported');
    }

    private refreshScheduleHint(): void {
        const labels = this.buildSyncSettingsI18n();
        for (const id of ['bgSyncHint', 'frequencyMinNote']) {
            const el = this.activeSettingsContainer?.querySelector<HTMLElement>(`#${id}`);
            if (el) {
                el.textContent = String(labels[id] || '');
                el.hidden = !labels[id];
            }
        }
    }

    private async refreshScheduleMode(reason: string): Promise<void> {
        if (this.unloaded) return;
        const evaluation = ++this.scheduleEvaluation;
        const current = () => !this.unloaded && evaluation === this.scheduleEvaluation;
        const prev = this.scheduleMode;
        // 查询期间撤销本地写权限；失败也不能把「未知」解释为「没有 kernel」。
        const system = (window as any)?.siyuan?.config?.system;
        this.scheduleMode = isBackgroundCapable(system) ? null : 'unsupported';
        this.stopLocalScheduledSync();
        this.stopKernelStatusPolling();
        let mode: ScheduleMode;
        try {
            const petal = isBackgroundCapable(system) ? await fetchOwnPetal('siyuan-notehelper') : null;
            mode = await evaluateScheduleMode({
                system, petal,
                ping: () => rpcCall<PingResult>('notehelperPing', [], 2000),
            }, prev);
        } catch (e) {
            logger.warn('[schedule] ownership query failed:', e);
            mode = 'kernel-owned-unreachable';
        }
        if (!current()) return;
        this.scheduleMode = mode;
        logger.info(`[schedule] mode=${mode} (prev=${prev}, reason=${reason})`);
        this.effectiveFrequencyMinutes = null;
        if (this.ownsLocalState()) {
            this.settingsApplyPending = false;
            this.kernelLastSyncAt = null;
            if (!this.syncStateAccess || (prev !== 'local' && prev !== 'unsupported')) {
                let initializing = true;
                const access = await createRuntimeStateAccess(
                    this.settings,
                    (key) => getRuntime().readFile(key),
                    (key, content) => {
                        if ((initializing && !current()) || !this.ownsLocalState()) throw new Error('Local state ownership lost');
                        return getRuntime().writeFile(key, content);
                    },
                );
                if (!current()) return;
                initializing = false;
                // 后续 commit 只看实时所有权，不绑定本次评估序号。
                this.syncStateAccess = access;
                this.syncManager.setStateAccess(access);
            }
            this.onSyncActivity();
            this.startLocalScheduledSync();
        } else {
            this.syncStateAccess = null;
            this.syncManager.setStateAccess(null);
            if (mode === 'kernel-active') {
                if (reason === 'settings-saved' || prev !== 'kernel-active') {
                    this.settingsApplyPending = true;
                    for (let attempt = 0; attempt < 2; attempt++) {
                        try {
                            const applied = await rpcCall<{ running: boolean; effectiveFrequencyMinutes: number | null }>('notehelperApplySettings');
                            if (!current()) return;
                            const expected = computeEffectiveFrequency(this.settings.frequency);
                            if (applied?.running !== (expected !== null) || applied?.effectiveFrequencyMinutes !== expected) {
                                throw new Error('Kernel schedule acknowledgement mismatch');
                            }
                            this.settingsApplyPending = false;
                            this.effectiveFrequencyMinutes = applied.effectiveFrequencyMinutes;
                            break;
                        } catch (e) {
                            if (!current()) return;
                            logger.warn('[schedule] applySettings failed:', e);
                        }
                    }
                }
                try { await this.mirrorKernelStatus(evaluation); } catch (e) {
                    logger.warn('[schedule] getStatus failed:', e);
                }
                if (!current()) return;
                this.startKernelStatusPolling();
            } else if (reason === 'settings-saved') {
                this.settingsApplyPending = true;
            }
        }
        if (current()) this.refreshScheduleHint();
    }

    private async mirrorKernelStatus(evaluation = this.scheduleEvaluation): Promise<void> {
        const st = await rpcCall<{
            syncAt: string; initialSyncCompleted: boolean; lastSyncAt: string | null;
            running: boolean; effectiveFrequencyMinutes: number | null; syncing: boolean; lastError?: string | null;
        }>('notehelperGetStatus');
        if (this.unloaded || evaluation !== this.scheduleEvaluation || this.scheduleMode !== 'kernel-active') return;
        if (typeof st?.syncAt !== 'string' || typeof st?.initialSyncCompleted !== 'boolean') {
            throw new Error('Kernel status missing authoritative cursor');
        }
        // lastSyncAt 是执行时间，syncAt 才是可推进/回退/重置的权威游标。
        this.settings.syncAt = st.syncAt;
        this.settings.initialSyncCompleted = st.initialSyncCompleted;
        this.settings.syncing = st.syncing;
        this.kernelLastSyncAt = st.lastSyncAt;
        this.effectiveFrequencyMinutes = st.running ? st.effectiveFrequencyMinutes : null;
        const expected = computeEffectiveFrequency(this.settings.frequency);
        if (st.running === (expected !== null) && st.effectiveFrequencyMinutes === expected) this.settingsApplyPending = false;
        this.lastSyncFailed = !!st.lastError;
        this.updateDockStatus();
        this.refreshScheduleHint();
    }

    private startKernelStatusPolling(): void {
        this.stopKernelStatusPolling();
        this.kernelStatusTimer = setInterval(() => {
            if (this.unloaded || this.scheduleMode !== 'kernel-active') return;
            this.mirrorKernelStatus().catch(() => {});
        }, 60 * 1000);
    }

    private stopKernelStatusPolling(): void {
        if (this.kernelStatusTimer) {
            clearInterval(this.kernelStatusTimer);
            this.kernelStatusTimer = null;
        }
    }

    /**
     * 同步活动通知。本地定时同步经 performSync 的静默分支调用这里，
     * 让 dock 徽标/状态文字也能反映定时同步（开始、结束、成功与否）。
     * @param result 传了就用它更新「上次是否失败」；不传表示「同步刚开始」，只刷 UI。
     */
    onSyncActivity(result?: { success: boolean }) {
        if (result) {
            this.lastSyncFailed = !result.success;
        }
        // 游标真身已在 state 文件，这里把最新值镜像给 UI 读取的 settings.syncAt
        if (this.syncStateAccess) {
            const st = this.syncStateAccess.get();
            this.settings.syncAt = st.syncAt;
            this.settings.initialSyncCompleted = st.initialSyncCompleted;
        }
        this.updateDockStatus();
    }

    /** 用当前设置刷新徽标状态。任何会改变同步状态的地方都应顺手调一次。 */
    private updateSyncBadge() {
        if (!this.syncBadge) return;
        this.syncBadge.update(
            {
                apiKey: this.settings.apiKey,
                syncAt: this.settings.syncAt,
                syncing: this.settings.syncing,
                lastSyncFailed: this.lastSyncFailed,
            },
            this.settings.syncAt ? formatDate(this.settings.syncAt, 'yyyy-MM-dd HH:mm') : undefined
        );
    }

    /**
     * 卸载插件时的清理操作
     * 删除插件配置数据
     */
    async uninstall() {
        logger.debug('Uninstalling Note Sync Helper plugin...');

        // 删除插件配置文件
        await this.removeData(SETTINGS_KEY);

        logger.info('Plugin configuration removed');
    }

    /**
     * 添加左侧栏同步dock（插件唯一入口图标，"同"字）
     * 在 onload 同步阶段调用；幂等标记确保单实例内只 addDock 一次。
     */
    private addSyncDock() {
        if (this.syncDockAdded) {
            logger.debug('Sync dock already registered, skip duplicate registration');
            return;
        }
        this.syncDockAdded = true;

        this.addDock({
            config: {
                position: "LeftTop",
                size: { width: 300, height: 0 },
                icon: "iconNoteSync",
                title: "笔记同步助手",
            },
            data: {},
            type: DOCK_TYPE,
            init: (dock) => {
                this.dockElement = dock.element;

                // 检查插件更新
                checkAndUpdate();

                // 先渲染基础UI，延迟加载设置表单
                dock.element.innerHTML = `
                    <div class="fn__flex-1 fn__flex-column" style="padding: 8px; overflow-y: auto;">
                        <div class="block__icons">
                            <div class="block__logo">
                                <svg class="block__logoicon"><use xlink:href="#iconNoteSync"></use></svg>
                                笔记同步助手
                            </div>
                        </div>

                        <!-- 同步状态和操作区域 -->
                        <div style="padding: 12px 8px; border-bottom: 1px solid var(--b3-border-color);">
                            <div style="margin-bottom: 12px;">
                                <div style="color: var(--b3-theme-on-surface); margin-bottom: 4px; font-size: 12px;">
                                    ${this.i18n.zh_CN.dock?.status || "状态"}:
                                </div>
                                <div id="dockSyncStatus" style="font-size: 12px; color: var(--b3-theme-on-background);">
                                    ${this.i18n.zh_CN.noSyncYet}
                                </div>
                            </div>
                            <button class="b3-button b3-button--outline fn__block" id="dockQuickSync">
                                <svg class="b3-button__icon"><use xlink:href="#iconNoteSync"></use></svg>
                                ${this.i18n.zh_CN.dock?.quickSync || "立即同步"}
                            </button>
                        </div>

                        <!-- 设置表单区域 - 初始为加载中状态 -->
                        <div id="settingsFormArea" style="padding: 12px 8px;">
                            <div style="text-align: center; color: var(--b3-theme-on-surface-light);">
                                加载设置中...
                            </div>
                        </div>
                    </div>
                `;

                // 绑定快速同步按钮
                const quickSyncBtn = dock.element.querySelector('#dockQuickSync') as HTMLButtonElement;
                quickSyncBtn?.addEventListener('click', () => {
                    this.performSync();
                });

                // 初始化状态显示
                this.updateDockStatus();

                // 仅在设置已加载完成时才渲染设置表单；否则保持「加载设置中」，
                // 等 onload 的 loadSettings() 完成后由 onload 补渲染（见 onload 末尾）。
                // 绝不能在设置未加载时渲染表单 —— 默认值会被用户的后续改动整张存回、覆盖真实配置。
                if (this.settingsLoaded) {
                    this.populateDockSettingsForm();
                }
            },
        });
    }

    /**
     * 渲染 dock 设置表单并绑定交互/自动保存事件。
     * 必须在 this.settingsLoaded === true（设置已从磁盘加载）之后调用。
     * 幂等：两条触发路径（dock init 时 settingsLoaded 已 true；或 onload loadSettings 完成后
     * dock 已挂载）只会真正渲染一次。
     */
    private populateDockSettingsForm() {
        if (this.dockFormRendered) return;
        if (!this.dockElement) return;
        // 设置弹窗开着的时候不要在 dock 里再渲染一份表单：两份表单共用同一批 id，
        // 而保存走的是「把整个容器的字段提取出来整张写回」——两份并存时，在其中一份
        // 里改任何字段都会把另一份的陈旧值一起存回去，覆盖掉用户刚在那边的修改。
        // 全局只允许存在一份活的设置表单（见 openSetting）。
        if (this.settingsDialog) return;
        const settingsArea = this.dockElement.querySelector('#settingsFormArea');
        if (!settingsArea) return;
        this.dockFormRendered = true;

        settingsArea.innerHTML = `
            <div style="margin-bottom: 8px; font-weight: bold; color: var(--b3-theme-on-surface);">
                ${this.i18n.zh_CN.settings}
            </div>
        `;
        this.mountSettingsForm(settingsArea as HTMLElement);
    }

    /**
     * 把设置表单渲染进任意容器并绑定交互 / 自动保存。
     * dock 面板和「设置 → 已下载插件 → 齿轮」弹窗共用这一条路径，避免两套表单逻辑漂移。
     *
     * ⚠️ 调用方要保证同一时刻文档里只有一份表单：表单字段用的是固定 id，
     * saveSettingsFromContainer 又是整张提取写回，两份并存必然互相覆盖。
     */
    private mountSettingsForm(settingsArea: HTMLElement) {
        this.activeSettingsContainer = settingsArea;
        settingsArea.insertAdjacentHTML(
            'beforeend',
            SettingsForm.renderSettingsForm(this.settings, this.buildSyncSettingsI18n(), () => this.formatSyncTimeForInput())
        );

        // 从磁盘读取实际版本号（而非内存 manifest，更新后无需重启即可显示新版本）
        getLocalVersion().then(v => {
            SettingsForm.setCurrentVersion(settingsArea as HTMLElement, v);
        });

        // 绑定动态交互事件
        SettingsForm.bindEvents(settingsArea as HTMLElement, {
            onApiKeyChange: async (apiKey: string) => {
                await this.updateVipStatusDisplay(settingsArea as HTMLElement);
            },
            onRefreshArticleCount: async () => {
                await this.refreshArticleCount(settingsArea as HTMLElement);
            },
            onClearAllArticles: async () => {
                await this.handleClearAllArticles(settingsArea as HTMLElement);
            },
            onCheckUpdate: async () => {
                await this.checkForUpdates(settingsArea as HTMLElement);
            },
            onManualUpdate: async () => {
                await this.manualUpdate(settingsArea as HTMLElement);
            },
            onCopyErrorLogs: async () => {
                await this.copyConsoleErrorLogs(settingsArea as HTMLElement);
            },
            onResetTemplate: (type) => {
                this.resetTemplate(settingsArea as HTMLElement, type);
            }
        });

        // 初始化VIP状态
        if (this.settings.apiKey) {
            this.updateVipStatusDisplay(settingsArea as HTMLElement);
        }

        // 加载笔记本列表
        this.loadNotebookOptions(settingsArea as HTMLElement);

        const formInputs = settingsArea.querySelectorAll('input, select, textarea');
        formInputs.forEach((input) => {
            const el = input as HTMLInputElement;
            const fieldId = el.id;

            // 缓存原始值用于校验失败时恢复
            el.addEventListener('focus', () => {
                el.dataset.prevValue = el.value;
                // 记住最后聚焦的字段：弹窗被 Esc 关掉时容器已经脱离文档，
                // 那时 document.activeElement 已经找不回它了，但强制落地仍要校验它。
                this.lastFocusedSettingsField = el;
            });

            // 同步游标框：标记「用户动过」，让后台同步的刷新绕开它（见 updateDockStatus）。
            // 保存成功后由 saveSettingsFromContainer 清掉这个标记。
            if (fieldId === 'syncAt') {
                el.addEventListener('input', () => {
                    el.dataset.dirty = '1';
                });
            }

            // 阅后即焚：开启要二次确认，确认前复选框保持未勾选，期间其他字段触发的整表保存也只会存 false
            if (fieldId === 'burnAfterReading') {
                el.addEventListener('change', () => this.handleBurnAfterReadingToggle(el));
                return;
            }

            // 需要校验的字段用 blur 事件
            if (needsValidation(fieldId)) {
                el.addEventListener('blur', () => {
                    if (!validateField(el)) return;
                    this.scheduleSettingsSave();
                });
            }

            // 不需要校验的字段保持 change 事件
            el.addEventListener('change', async () => {
                if (needsValidation(fieldId)) {
                    return; // 已由 blur 处理
                }
                this.scheduleSettingsSave();
            });
        });
    }

    private handleBurnAfterReadingToggle(el: HTMLInputElement) {
        if (!el.checked) {
            this.scheduleSettingsSave();
            return;
        }
        el.checked = false;
        const t = this.i18n.zh_CN;
        confirm(
            t.burnAfterReadingConfirmTitle,
            t.burnAfterReadingConfirmBody,
            () => {
                el.checked = true;
                this.settings.burnAfterReadingEnabledAt = new Date().toISOString();
                this.scheduleSettingsSave();
                void this.warnIfOtherDevicesSyncing();
            },
            () => {
                el.checked = false;
            }
        );
    }

    /** 其他设备近 30 天有同步游标 → 提醒（仍允许开启） */
    private async warnIfOtherDevicesSyncing() {
        try {
            const cursors = this.syncStateAccess?.get().deviceSyncCursors ?? this.settings.deviceSyncCursors ?? {};
            const selfId = await getRuntime().getDeviceId();
            const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
            const others = Object.entries(cursors).filter(([id, at]) => id !== selfId && Date.parse(at) > cutoff);
            if (others.length > 0) {
                showMessage(this.i18n.zh_CN.burnAfterReadingMultiDeviceWarn, 10000, 'error');
            }
        } catch (error) {
            logger.warn('[阅后即焚] 多设备检测失败:', error);
        }
    }

    /**
     * 防抖保存当前活表单（500ms）。
     */
    private scheduleSettingsSave() {
        if (this.settingsSaveTimer) clearTimeout(this.settingsSaveTimer);
        this.settingsSaveTimer = setTimeout(() => {
            this.settingsSaveTimer = null;
            this.commitSettingsFromActiveForm();
        }, 500);
    }

    /**
     * 把表单上的改动立刻落地。
     * 任何会【换掉或清空当前表单】的操作（打开/关闭设置弹窗、卸载插件）都必须先调它，
     * 否则防抖定时器晚一步才跑，届时表单已经没了，用户那次改动就被静默丢掉。
     *
     * 提取（内存合并）是同步做完的——这一步决定数据不丢；落盘是异步的，失败只记日志。
     *
     * @param force 拆表单前必须传 true：**不能**以「有没有待触发的定时器」来判断要不要提取。
     *   典型反例是「改了某个输入框、光标还停在里面就按 Esc 关窗」——SiYuan 直接销毁弹窗，
     *   change/blur 都没来得及触发，压根不存在定时器，但输入框里确实有用户的新值。
     *   这种情况只有无条件提取一次才救得回来。
     */
    private flushPendingSettingsSave(opts: { force?: boolean; reschedule?: boolean } = {}) {
        if (this.settingsSaveTimer) {
            clearTimeout(this.settingsSaveTimer);
            this.settingsSaveTimer = null;
        } else if (!opts.force) {
            return;
        }
        if (opts.force) {
            // 强制落地意味着表单马上要没了，而「还停在输入框里的那次编辑」从未过 blur、
            // 也就从未校验。不补这一刀，非法模板 / 越界的同步频率会被直接存进设置
            // （越界频率还会真的起一个不合理的定时器）。校验失败会还原成聚焦前的值。
            const el = this.lastFocusedSettingsField;
            if (el && needsValidation(el.id)) {
                validateField(el);
            }
        }
        this.commitSettingsFromActiveForm(opts.reschedule !== false);
    }

    /**
     * 从当前活表单提取值并保存。
     *
     * ⚠️ 这里【不能】加「容器还在文档里」的守卫。SiYuan 的 `Dialog.destroy()` 是
     * 先 `this.element.remove()`、再调 `destroyCallback()`（见其实现），所以关窗时
     * 这个容器必然已经脱离文档 —— 加了守卫就等于把「关窗前 500ms 内的最后一次改动」
     * 直接丢掉。脱离文档的节点里输入框和用户输入的值都还在，照常提取即可。
     *
     * 反向也安全：容器若已被 innerHTML 清空，extractFormValues 的每个字段都有
     * `if (input)` 守卫，提出来是空对象，Object.assign 是无操作，不会写坏设置。
     */
    private commitSettingsFromActiveForm(reschedule = true) {
        const container = this.activeSettingsContainer;
        if (!container) return;
        this.saveSettingsFromContainer(container)
            .then(() => {
                // ⚠️ 这个回调是异步的，可能在 onunload 之后才跑：那时再 start 一次
                // 等于把刚停掉的定时器重新种回来，一个已停用的旧实例继续在后台同步。
                // 所以除了显式的 reschedule=false，还要挡住「保存途中插件被卸载」这条路。
                if (!reschedule || this.unloaded) return;
                this.refreshScheduleHint();
            })
            .catch((error) => {
                logger.error('Failed to save settings:', error);
                showMessage(String(error), 5000, 'error');
            });
    }

    /**
     * 更新dock状态显示
     */
    private updateDockStatus() {
        // 徽标挂在 dock【按钮】上，面板没展开时也在，所以刷新它不能被下面
        // 「面板未挂载就 return」的守卫挡住。
        this.updateSyncBadge();

        // 同步游标要刷到【当前那份活表单】上，而不是写死 dock。设置弹窗开着时同步跑完，
        // 若只刷 dock，弹窗里的 #syncAt 还停在旧值；用户在弹窗里再改任何字段，整张表单
        // 会被提取写回 —— 那个旧游标就把刚推进的游标覆盖回去了。
        const syncAtInput = this.activeSettingsContainer?.querySelector('#syncAt') as HTMLInputElement | null;
        // 判据是「用户改过没有」（dirty），不是「有没有聚焦」。只看聚焦的话，
        // 同步在光标停在框里时跑完 → 这次不刷新 → 框里留着旧游标；等焦点一走，
        // 任何一次整表提取都会把这个旧值写回去，把刚推进的游标退回来。
        if (syncAtInput && syncAtInput.dataset.dirty !== '1') {
            syncAtInput.value = this.formatSyncTimeForInput();
        }

        if (!this.dockElement) return;

        const statusElement = this.dockElement.querySelector('#dockSyncStatus');
        if (!statusElement) return;

        if (this.settings.syncing) {
            statusElement.textContent = this.i18n.zh_CN.syncing;
        } else if (this.settings.syncAt) {
            const lastSync = formatDate(this.settings.syncAt, 'yyyy-MM-dd HH:mm');
            statusElement.textContent = `${this.i18n.zh_CN.lastSyncAt}: ${lastSync}`;
        } else {
            statusElement.textContent = this.i18n.zh_CN.noSyncYet;
        }
    }


    /**
     * 注册命令
     */
    private registerCommands() {
        // 同步命令
        this.addCommand({
            langKey: 'sync',
            hotkey: '⌘⇧S',
            callback: () => {
                this.performSync();
            },
        });

        // 重置同步时间
        this.addCommand({
            langKey: 'resetSync',
            hotkey: '',
            callback: () => {
                this.resetSyncTime();
            },
        });

        // 打开设置
        this.addCommand({
            langKey: 'openSettings',
            hotkey: '',
            callback: () => {
                this.openSetting();
            },
        });
    }

    /**
     * 执行同步
     */
    /**
     * 「启动时同步」的真正入口：先等思源自己的云同步落地，再开始拉。
     *
     * 不等的话会撞车——思源同步还没把别的设备同步过的文档下载下来，插件的去重层查本地
     * 一无所获，就会把同一篇文章再造一份，等思源同步送达就成了两份（实测：不等 2 份，
     * 等 1 份）。闸自带静默期和超时兜底，思源没开同步或事件拿不到时不会把同步卡住。
     */
    private startSiyuanSyncGate(): Promise<SyncGateOutcome> {
        return waitForSiyuanSyncSettled({
            isSyncEnabled: () => !!(window as any)?.siyuan?.config?.sync?.enabled,
            on: (type, cb) => {
                const handler = () => cb();
                this.eventBus.on(type, handler);
                return () => this.eventBus.off(type, handler);
            },
            registerCancel: (cancel) => { this.syncOnStartGateCancel = cancel; },
        });
    }

    private async runSyncOnStart(gate: Promise<SyncGateOutcome>) {
        if (this.unloaded) return;
        try {
            const outcome = await gate;
            logger.info(`[syncOnStart] 思源同步闸: ${outcome}`);
            // 闸是被卸载取消的，说明这个实例已经废了，别再同步
            if (outcome === 'cancelled') return;
        } catch (error) {
            // 闸出任何问题都不能挡住同步本身
            logger.warn('[syncOnStart] 思源同步闸异常，直接同步:', error);
        } finally {
            this.syncOnStartGateCancel = null;
        }
        if (this.unloaded) return;
        this.performSync(true);
    }

    private async performSync(isAutoSync: boolean = false, reason: 'manual' | 'onstart' | 'scheduled' = isAutoSync ? 'onstart' : 'manual') {
        if (this.unloaded) return;
        if (this.scheduleMode === null || this.scheduleMode === 'local' || this.scheduleMode === 'kernel-owned-unreachable') {
            await this.refreshScheduleMode('before-sync');
        }
        if (this.unloaded) return;
        if (this.scheduleMode === 'kernel-active') {
            try {
                const result = await rpcCall<{ success: boolean; busy?: boolean }>('notehelperTriggerSync', [{ reason }], 30 * 60 * 1000);
                if (isAutoSync && !result.busy) markAutoSyncStarted();
                this.lastSyncFailed = !result.success;
                await this.mirrorKernelStatus();
            } catch (error) {
                logger.error('Kernel sync failed:', error);
                if (!isAutoSync) showMessage('内核同步不可达，请稍后重试', 5000, 'error');
                await this.refreshScheduleMode('rpc-failed');
            }
            return;
        }
        if (!this.ownsLocalState()) {
            if (!isAutoSync) showMessage('内核同步不可达，请稍后重试', 5000, 'error');
            return;
        }
        if (reason === 'scheduled') {
            const promise = this.syncManager.sync(true);
            this.onSyncActivity();
            try { this.onSyncActivity(await promise); } catch { this.onSyncActivity({ success: false }); }
            return;
        }
        if (this.syncManager.isCurrentlySyncing()) {
            showMessage(this.i18n.zh_CN.errors?.syncInProgress || 'Sync in progress', 3000, 'info');
            return;
        }
        if (!this.settings.apiKey) {
            showMessage(this.i18n.zh_CN.errors?.noApiKey || 'No API key configured', 5000, 'error');
            return;
        }
        try {
            // 立刻置位再刷 UI，让状态文字和徽标马上进入「同步中」。
            // （syncManager.sync 内部也会置位，但那是 await 之后的事，早于它刷新
            // 就只能看到旧状态。finally 里统一复位。）
            this.settings.syncing = true;
            this.updateDockStatus();
            // 插件更新检查（不阻塞同步流程）——原在 SyncManager.sync 内，
            // 属浏览器专属副作用，kernel 模式不执行（方案 §0.1#7）
            checkAndUpdate().catch(() => {});
            if (!this.settings.targetNotebook) {
                showMessage('请在设置中选择目标笔记本，当前使用默认笔记本', 5000, 'info');
            }
            const result = await this.syncManager.sync(isAutoSync);
            // sync() 不抛异常，成功与否只体现在返回值里 —— 徽标的红点靠它。
            this.lastSyncFailed = !result?.success;
        } catch (error) {
            logger.error('Sync error:', error);
            this.lastSyncFailed = true;
        } finally {
            this.settings.syncing = false;
            this.onSyncActivity();
        }
    }

    /**
     * 启动前端本地定时同步（原 SyncManager.startScheduledSync 迁出，方案 §0.1#7）
     */
    private startLocalScheduledSync(): void {
        this.stopLocalScheduledSync();
        if (this.ownsLocalState() && this.settings.frequency > 0) {
            const intervalMs = this.settings.frequency * 60 * 1000;
            this.localSyncIntervalId = setInterval(() => {
                if (!this.ownsLocalState()) return;
                void this.performSync(true, 'scheduled');
            }, intervalMs);
            logger.debug(`Scheduled sync started: every ${this.settings.frequency} minutes`);
        }
    }

    private stopLocalScheduledSync(): void {
        if (this.localSyncIntervalId) {
            clearInterval(this.localSyncIntervalId);
            this.localSyncIntervalId = null;
            logger.debug('Scheduled sync stopped');
        }
    }

    /**
     * 重置同步时间
     */
    private resetSyncTime() {
        confirm(
            this.i18n.zh_CN.confirm,
            this.i18n.zh_CN.resetSyncConfirm,
            () => {
                // 重置是显式意图，优先级高于表单里那次还没落地的游标编辑：
                // 丢掉待保存的防抖任务并清掉 dirty 标记，否则它稍后会把用户输入的旧游标
                // 提取写回，把这次重置又撤销掉；dirty 还会挡住下面把空游标刷进输入框。
                if (this.settingsSaveTimer) {
                    clearTimeout(this.settingsSaveTimer);
                    this.settingsSaveTimer = null;
                }
                const syncAtInput = this.activeSettingsContainer?.querySelector('#syncAt') as HTMLInputElement | null;
                if (syncAtInput) {
                    delete syncAtInput.dataset.dirty;
                }
                const finishReset = () => {
                    // 游标真身在 state 文件；重置后镜像空值给 UI
                    if (this.ownsLocalState() && this.syncStateAccess) {
                        const st = this.syncStateAccess.get();
                        this.settings.syncAt = st.syncAt;
                        this.settings.initialSyncCompleted = st.initialSyncCompleted;
                    }
                    this.updateDockStatus();
                    showMessage(this.i18n.zh_CN.success?.settingsSaved || 'Settings saved', 3000, 'info');
                };
                if (this.scheduleMode === 'kernel-active') {
                    // docker+kernel：游标所有者是内核，重置全部设备游标（方案 §4）
                    rpcCall<{ reset: boolean; busy: boolean }>('notehelperResetSyncCursor', [])
                        .then(async (r) => {
                            if (r?.busy) {
                                showMessage('后台同步正在进行，请稍后重试', 5000, 'error');
                                return;
                            }
                            if (!r?.reset) throw new Error('Kernel reset failed');
                            await this.mirrorKernelStatus();
                            finishReset();
                        })
                        .catch((error) => {
                            logger.error('Failed to reset sync time (kernel):', error);
                            showMessage(this.i18n.zh_CN.errors?.apiError || 'API call failed', 5000, 'error');
                        });
                    return;
                }
                if (!this.ownsLocalState()) {
                    showMessage('内核同步不可达，请稍后重试', 5000, 'error');
                    return;
                }
                this.syncManager.resetSyncTime().then(finishReset).catch((error) => {
                    logger.error('Failed to reset sync time:', error);
                    showMessage(this.i18n.zh_CN.errors?.apiError || 'API call failed', 5000, 'error');
                });
            }
        );
    }

    /**
     * 格式化同步时间为datetime-local输入框格式
     */
    private formatSyncTimeForInput(): string {
        if (!this.settings.syncAt) {
            return '';
        }
        try {
            const date = new Date(this.settings.syncAt);
            // 转换为本地时间的datetime-local格式: YYYY-MM-DDTHH:mm
            const year = date.getFullYear();
            const month = String(date.getMonth() + 1).padStart(2, '0');
            const day = String(date.getDate()).padStart(2, '0');
            const hours = String(date.getHours()).padStart(2, '0');
            const minutes = String(date.getMinutes()).padStart(2, '0');
            return `${year}-${month}-${day}T${hours}:${minutes}`;
        } catch (e) {
            logger.error('Failed to format sync time:', e);
            return '';
        }
    }

    /**
     * 思源官方设置入口：「设置 → 集市/已下载 → 本插件 → 齿轮」以及顶栏插件菜单里的
     * 齿轮项都会调到这里。
     *
     * SiYuan 决定要不要给插件显示那颗齿轮的判据是
     * `plugin.setting || plugin.__proto__.hasOwnProperty("openSetting")`
     * （见 SiYuan 前端 bundle），所以在类上覆写本方法就足以让齿轮出现，
     * 不需要额外造一个 `this.setting` 实例。
     *
     * 内容与 dock 面板里的是同一张表单（共用 mountSettingsForm），只是换了个容器。
     */
    openSetting() {
        if (!this.settingsLoaded) {
            // 设置还没从磁盘读出来就渲染表单，用户的任意改动都会把默认值整张存回、
            // 覆盖真实配置（与 dock 那条路径同一个坑）。宁可让他稍等一下。
            showMessage('设置正在加载，请稍后再试', 3000, 'info');
            return;
        }
        if (this.settingsDialog) {
            // 已经开着一个了，不要叠第二个（两份表单会互相覆盖，见 mountSettingsForm 注释）。
            return;
        }

        // 让位：dock 里那份表单先撤掉，保证全局只有一份活表单。
        this.teardownDockSettingsForm('设置已在弹窗中打开');

        const dialog = new Dialog({
            title: `${this.i18n.zh_CN.pluginName} · ${this.i18n.zh_CN.settings}`,
            content: '<div class="notehelper-settings-dialog" style="padding: 16px; overflow-y: auto; height: 100%; box-sizing: border-box;"></div>',
            width: '780px',
            height: '75vh',
            destroyCallback: () => {
                // 关窗前把弹窗里还没落地的最后一次改动收掉，再让位给 dock 表单；
                // 否则 dock 会用旧值重渲染，防抖定时器随后又在已销毁的容器上扑空。
                this.flushPendingSettingsSave({ force: true, reschedule: !this.unloaded });
                this.activeSettingsContainer = null;
                this.settingsDialog = null;
                // SiYuan 的 Dialog.destroy() 会延迟触发 destroyCallback，所以这里可能是
                // onunload 之后才跑的。已卸载就到此为止：dock 早没了，别再往里渲染。
                if (this.unloaded) return;
                // 弹窗里的改动已经进了 this.settings，这里把 dock 那份表单用最新值渲染回来。
                this.dockFormRendered = false;
                this.populateDockSettingsForm();
                this.updateDockStatus();
            },
        });
        this.settingsDialog = dialog;

        const container = dialog.element.querySelector('.notehelper-settings-dialog') as HTMLElement;
        if (!container) {
            logger.error('Settings dialog container missing');
            return;
        }
        this.mountSettingsForm(container);
    }

    /**
     * 拆掉 dock 面板里的设置表单，换成一句占位提示。
     * 用于「同一时刻只允许一份活表单」——弹窗打开时先把 dock 那份让出来。
     */
    private teardownDockSettingsForm(placeholder: string) {
        // 先把还没落地的改动收掉，再动 DOM —— 顺序反了就会丢掉用户最后那次输入。
        this.flushPendingSettingsSave({ force: true });
        this.dockFormRendered = false;
        const settingsArea = this.dockElement?.querySelector('#settingsFormArea');
        if (!settingsArea) return;
        if (this.activeSettingsContainer === settingsArea) {
            this.activeSettingsContainer = null;
        }
        settingsArea.innerHTML = `
            <div style="text-align: center; color: var(--b3-theme-on-surface-light);">
                ${placeholder}
            </div>
        `;
    }

    /**
     * 从对话框保存设置
     */
    /**
     * 从容器中保存设置（通用方法，可用于对话框或dock面板）
     */
    private async saveSettingsFromContainer(container: HTMLElement) {
        // 使用SettingsForm提取表单值
        const values = SettingsForm.extractFormValues(container);

        // 同步正在跑的时候，游标可能已经被 sync() 推进并落盘，而表单里还是打开时的旧值。
        // 用表单里的旧游标覆盖回去 = 把刚推进的进度退回来（下轮重复拉取同一批）。
        // 同步期间一律不接受表单里的游标，以 sync() 写的为准。
        if (this.settings.syncing) {
            delete values.syncAt;
        }

        const editedCursor = container.querySelector<HTMLInputElement>('#syncAt');
        const cursor = editedCursor?.dataset.dirty ? values.syncAt : undefined;
        delete values.syncAt;
        if (cursor !== undefined && cursor !== this.settings.syncAt) {
            if (this.scheduleMode === 'kernel-active') {
                const result = await rpcCall<{ updated: boolean; busy?: boolean }>('notehelperUpdateSyncCursor', [{ syncAt: cursor }]);
                if (!result?.updated) throw new Error(result?.busy ? '后台同步正在进行，请稍后重试' : '游标更新失败');
                await this.mirrorKernelStatus();
            } else if (this.ownsLocalState()) {
                await this.syncManager.updateSyncCursor(cursor);
                this.onSyncActivity();
            } else {
                throw new Error('内核同步不可达，无法更新游标');
            }
        }
        Object.assign(this.settings, values);

        // 用户对游标的编辑已经落进设置了，清掉 dirty 标记，后台同步可以恢复刷新这个框。
        const syncAtInput = container.querySelector('#syncAt') as HTMLInputElement | null;
        if (syncAtInput) {
            delete syncAtInput.dataset.dirty;
        }

        // 保存到存储
        await this.saveSettings();

        // 更新状态栏显示
        this.updateDockStatus();
    }

    /**
     * @deprecated 使用 saveSettingsFromContainer 代替
     */
    private async saveSettingsFromDialog(container: HTMLElement) {
        await this.saveSettingsFromContainer(container);
    }

    /**
     * 加载设置
     */
    private async loadSettings() {
        const savedSettings = await this.loadData(SETTINGS_KEY);
        // 原地更新已 seed 的 this.settings，不要重新赋值——否则 onload 早期
        // 构造的 SyncManager / FileHandler / 已挂载的 dock 会持有旧引用。
        // 用 createDefaultSettings()（深拷贝）做基底，避免把 DEFAULT_SETTINGS 的嵌套对象引用 assign 进来被污染。
        Object.assign(this.settings, createDefaultSettings(), savedSettings || {});
        logger.debug('Settings loaded');
    }

    /**
     * 保存设置
     */
    async saveSettings() {
        const { syncing, intervalId, syncAt, deviceSyncCursors, initialSyncCompleted, ...config } = this.settings;
        await this.saveData(SETTINGS_KEY, config);
        if (!this.unloaded) await this.refreshScheduleMode('settings-saved');
        logger.debug('Settings saved');
        // 更新日志级别
        this.updateLogLevel();
    }

    /**
     * 根据设置更新日志级别
     */
    private updateLogLevel() {
        const levelMap: { [key: string]: LogLevel } = {
            'DEBUG': LogLevel.DEBUG,
            'INFO': LogLevel.INFO,
            'WARN': LogLevel.WARN,
            'ERROR': LogLevel.ERROR,
        };

        const level = levelMap[this.settings.logLevel] || LogLevel.INFO;
        logger.setLevel(level);
        logger.debug(`Log level set to: ${this.settings.logLevel}`);
    }

    /**
     * 加载笔记本选项列表
     */
    private async loadNotebookOptions(container: HTMLElement) {
        try {
            const notebooks = await this.syncManager.getAllNotebooks();
            SettingsForm.updateNotebookOptions(
                container,
                notebooks,
                this.settings.targetNotebook
            );
        } catch (error) {
            logger.error('Failed to load notebooks:', error);
        }
    }

    /**
     * 更新VIP状态显示
     */
    private async updateVipStatusDisplay(container: HTMLElement) {
        if (!this.settings.apiKey) {
            return;
        }

        try {
            const vipStatus = await fetchVipStatus(this.settings.apiKey);

            // 根据VIP状态决定显示哪个二维码
            const qrType = vipStatus.isValid &&
                (vipStatus.vipType === 'obvip' || vipStatus.vipType === 'obvvip')
                ? 'group' : 'vip';

            const qrCodeUrl = getQrCodeUrl(qrType);
            const qrLabel = qrType === 'group'
                ? this.i18n.zh_CN.vipGroupLabel
                : this.i18n.zh_CN.vipBuyLabel;

            SettingsForm.updateVipStatus(container, vipStatus, qrCodeUrl, qrLabel);
        } catch (error) {
            logger.error('Failed to update VIP status:', error);
        }
    }

    /**
     * 刷新文章数量
     */
    private async refreshArticleCount(container: HTMLElement) {
        if (!this.settings.apiKey) {
            showMessage(this.i18n.zh_CN.errors?.noApiKey || 'No API key configured', 5000, 'error');
            return;
        }

        const refreshBtn = container.querySelector('#refreshArticleCount') as HTMLButtonElement;
        if (refreshBtn) {
            refreshBtn.disabled = true;
            refreshBtn.textContent = this.i18n.zh_CN.refreshing || '刷新中...';
        }

        try {
            const count = await getArticleCount(
                this.settings.endpoint,
                this.settings.apiKey
            );
            SettingsForm.updateArticleCount(container, count);
            showMessage(`当前有 ${count} 篇内容`, 3000, 'info');
        } catch (error) {
            logger.error('Failed to get article count:', error);
            SettingsForm.updateArticleCount(container, '获取失败');
            showMessage(this.i18n.zh_CN.errors?.apiError || 'API call failed', 5000, 'error');
        } finally {
            if (refreshBtn) {
                refreshBtn.disabled = false;
                refreshBtn.textContent = '刷新';
            }
        }
    }

    /**
     * 处理清空云空间
     */
    private handleClearAllArticles(container: HTMLElement) {
        confirm(
            this.i18n.zh_CN.confirm,
            this.i18n.zh_CN.clearAllArticlesConfirm,
            () => {
                if (!this.settings.apiKey) {
                    showMessage(this.i18n.zh_CN.errors?.noApiKey || 'No API key configured', 5000, 'error');
                    return;
                }

                const clearBtn = container.querySelector('#clearAllArticlesBtn') as HTMLButtonElement;
                if (clearBtn) {
                    clearBtn.disabled = true;
                    clearBtn.textContent = this.i18n.zh_CN.clearing || '清空中...';
                }

                clearAllArticles(this.settings.endpoint, this.settings.apiKey)
                    .then(() => {
                        SettingsForm.updateArticleCount(container, 0);
                        showMessage(this.i18n.zh_CN.success?.articlesCleared || 'Articles cleared', 5000, 'info');
                    })
                    .catch((error) => {
                        logger.error('Failed to clear articles:', error);
                        showMessage(this.i18n.zh_CN.errors?.apiError || 'API call failed', 5000, 'error');
                    })
                    .finally(() => {
                        if (clearBtn) {
                            clearBtn.disabled = false;
                            clearBtn.textContent = '清空云空间';
                        }
                    });
            }
        );
    }

    /**
     * 检查更新
     */
    private async checkForUpdates(container: HTMLElement) {
        const checkBtn = container.querySelector('#checkUpdateBtn') as HTMLButtonElement;
        const updateBtn = container.querySelector('#manualUpdateBtn') as HTMLButtonElement;
        if (checkBtn) {
            checkBtn.disabled = true;
            checkBtn.textContent = this.i18n.zh_CN.checkingUpdate || '检查中...';
        }

        SettingsForm.updateVersionStatus(container, '检查中...');

        try {
            const latestVersion = await getRemoteVersion();
            if (!latestVersion) {
                throw new Error('无法获取远程版本号');
            }

            const currentVersion = await getLocalVersion();

            if (compareVersions(latestVersion, currentVersion)) {
                SettingsForm.updateVersionStatus(container, `${this.i18n.zh_CN.newVersionAvailable}: ${latestVersion}`);
                if (updateBtn) {
                    updateBtn.style.display = '';
                }
            } else {
                SettingsForm.updateVersionStatus(container, this.i18n.zh_CN.latestVersion);
                if (updateBtn) {
                    updateBtn.style.display = 'none';
                }
            }
        } catch (error) {
            logger.error('Failed to check for updates:', error);
            SettingsForm.updateVersionStatus(container, this.i18n.zh_CN.updateCheckFailed);
        } finally {
            if (checkBtn) {
                checkBtn.disabled = false;
                checkBtn.textContent = this.i18n.zh_CN.checkUpdate;
            }
        }
    }

    /**
     * 手动触发更新
     */
    private async manualUpdate(container: HTMLElement) {
        const updateBtn = container.querySelector('#manualUpdateBtn') as HTMLButtonElement;
        if (updateBtn) {
            updateBtn.disabled = true;
            updateBtn.textContent = '更新中...';
        }

        try {
            await performUpdate();
            // 更新完成后刷新显示的版本号
            const newVersion = await getLocalVersion();
            SettingsForm.setCurrentVersion(container, newVersion);
            SettingsForm.updateVersionStatus(container, '更新完成，重启思源笔记后生效');
            showMessage('插件更新完成，重启思源笔记后生效。', 6000);
            if (updateBtn) {
                updateBtn.style.display = 'none';
            }
        } catch (error) {
            logger.error('Manual update failed:', error);
            SettingsForm.updateVersionStatus(container, '更新失败，请重试');
            if (updateBtn) {
                updateBtn.disabled = false;
                updateBtn.textContent = '立即更新';
            }
        }
    }

    /**
     * 复制当前会话中由插件 logger 捕获的 WARN/ERROR，附带必要的版本信息。
     * 不接管全局 console，避免影响思源和其他插件。
     */
    private async copyConsoleErrorLogs(container: HTMLElement) {
        const button = container.querySelector('#copyErrorLogsBtn') as HTMLButtonElement;
        if (button) {
            button.disabled = true;
            button.textContent = '复制中...';
        }
        try {
            const system = (globalThis as any).siyuan?.config?.system || {};
            const pluginVersion = await getLocalVersion().catch(() => 'unknown');
            const report = logger.getDiagnosticReport({
                '插件版本': pluginVersion,
                '思源版本': system.kernelVersion || system.version || 'unknown',
                '运行平台': system.os || 'unknown',
                '运行环境': getRuntime().isBrowser ? 'browser-direct' : 'kernel-forwardProxy',
                '调度模式': this.scheduleMode || 'unknown',
                'User-Agent': (globalThis as any).navigator?.userAgent || 'unknown',
            });

            const doc = container.ownerDocument;
            const clipboard = doc.defaultView?.navigator?.clipboard;
            let clipboardError: unknown = null;
            if (clipboard?.writeText) {
                try {
                    await clipboard.writeText(report);
                } catch (error) {
                    clipboardError = error;
                }
            } else {
                clipboardError = new Error('Clipboard API unavailable');
            }

            // 手机 WebView、非安全上下文等场景降级到隐藏 textarea。
            if (clipboardError) {
                const textarea = doc.createElement('textarea');
                textarea.value = report;
                textarea.readOnly = true;
                textarea.style.position = 'fixed';
                textarea.style.left = '-9999px';
                textarea.style.opacity = '0';
                container.appendChild(textarea);
                textarea.focus();
                textarea.select();
                const copied = doc.execCommand('copy');
                textarea.remove();
                if (!copied) throw clipboardError;
            }

            showMessage(`已复制诊断报告（${logger.getCapturedLogCount()} 条日志）`, 3000, 'info');
        } catch (error) {
            logger.error('Failed to copy diagnostic report:', error);
            showMessage('复制失败，请打开控制台手动复制错误日志', 5000, 'error');
        } finally {
            if (button) {
                button.disabled = false;
                button.textContent = '复制控制台错误日志';
            }
        }
    }

    /**
     * 重置模板
     */
    private resetTemplate(container: HTMLElement, type: 'template' | 'wechatMessageTemplate' | 'frontMatterTemplate') {
        const templateMap: Record<string, { inputId: string; defaultValue: string; message: string }> = {
            template: {
                inputId: '#template',
                defaultValue: DEFAULT_SETTINGS.template,
                message: '文章模板已重置'
            },
            wechatMessageTemplate: {
                inputId: '#wechatMessageTemplate',
                defaultValue: DEFAULT_SETTINGS.wechatMessageTemplate,
                message: '企微消息模板已重置'
            },
            frontMatterTemplate: {
                inputId: '#frontMatterTemplate',
                defaultValue: DEFAULT_SETTINGS.frontMatterTemplate,
                message: '前置元数据模板已重置'
            }
        };

        const config = templateMap[type];
        if (!config) return;

        const input = container.querySelector(config.inputId) as HTMLTextAreaElement;
        if (input) {
            input.value = config.defaultValue;
            // 触发change事件以保存
            input.dispatchEvent(new Event('change'));
            showMessage(config.message, 3000, 'info');
        }
    }
}
