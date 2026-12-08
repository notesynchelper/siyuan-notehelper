/**
 * 设置定义文件
 */

import {
    Filter,
    HighlightColors,
    HighlightColorMapping,
    HighlightManagerId,
    HighlightOrder,
    ImageMode,
    MergeMode,
} from '../utils/types';
import { DEFAULT_TEMPLATE } from './template';

// 前言可用变量
export const FRONT_MATTER_VARIABLES = [
    'title',
    'author',
    'tags',
    'date_saved',
    'date_published',
    'site_name',
    'original_url',
    'description',
    'note',
    'type',
    'date_read',
    'words_count',
    'read_length',
    'state',
    'date_archived',
    'image',
];

// 插件设置接口
export interface PluginSettings {
    // 基础设置
    apiKey: string;
    endpoint: string;
    filter: string;
    customQuery: string;

    // 同步设置
    syncAt: string;  // 最后同步时间
    syncTimeOffset: number;  // 同步时间回溯（小时）
    frequency: number;  // 定时同步频率（分钟）
    syncOnStart: boolean;  // 启动时同步
    mergeMode: MergeMode;  // 合并模式
    syncing: boolean;  // 同步中标志
    intervalId: number;  // 定时器 ID
    refreshIndexAfterSync: boolean;  // 同步后刷新索引
    messageSortOrder: string;  // 消息排序：'ASC' | 'DESC'
    initialSyncCompleted: boolean;  // 首次同步是否已完成

    // 笔记同步位置
    targetNotebook: string;  // 目标笔记本 ID
    folder: string;  // 目标文件夹（普通文章）
    folderDateFormat: string;  // 文件夹日期格式
    filename: string;  // 文件名模板
    filenameDateFormat: string;  // 文件名日期格式
    messageFolder: string;  // 消息独立文件夹路径模板（独立文件模式下微信/企微消息；留空 = 与文章 folder 相同）
    messageFolderDateFormat: string;  // 消息独立文件夹的 {{{date}}} 日期格式
    mergeFolder: string;  // 合并模式的目标文件夹（独立于普通文章）
    mergeFolderDateFormat: string;  // 合并模式的文件夹日期格式
    mergeFolderTemplate: string;  // 合并消息路径模板（用户可自定义）
    singleFileName: string;  // 单文件模式文件名
    singleFileDateFormat: string;  // 单文件日期格式
    attachmentFolder: string;  // 附件文件夹

    // 模板设置
    template: string;  // 内容模板
    frontMatterTemplate: string;  // 前言模板
    frontMatterVariables: string[];  // 前言变量列表
    wechatMessageTemplate: string;  // 企微消息模板
    mergeMessageTemplate: string;  // 合并消息格式模板（用户可自定义）
    sectionSeparator: string;  // 消息分隔符开始
    sectionSeparatorEnd: string;  // 消息分隔符结束

    // 日期格式
    dateHighlightedFormat: string;  // 高亮日期格式
    dateSavedFormat: string;  // 保存日期格式

    // 高亮设置
    highlightOrder: string;  // 高亮排序
    enableHighlightColorRender: boolean;  // 启用高亮颜色渲染
    highlightManagerId: HighlightManagerId;  // 高亮管理器 ID
    highlightColorMapping: HighlightColorMapping;  // 高亮颜色映射

    // 图片处理
    imageMode: ImageMode;  // 图片模式
    imageAttachmentFolder: string;  // 图片存储文件夹
    enablePngToJpeg: boolean;  // PNG 转 JPEG
    jpegQuality: number;  // JPEG 质量
    imageDownloadRetries: number;  // 图片下载重试次数

    // 多设备同步
    deviceSyncCursors: Record<string, string>;  // 设备级同步游标 { deviceId: syncAt }

    // 云空间
    burnAfterReading: boolean;  // 阅后即焚：本地落盘成功后删除云空间原文（默认关闭）
    burnAfterReadingEnabledAt: string;  // 最近一次确认开启的时间（ISO），空=从未开启

    // 其他
    version: string;  // 插件版本
    logLevel: string;  // 日志级别（DEBUG, INFO, WARN, ERROR）
}

// 默认设置
export const DEFAULT_SETTINGS: PluginSettings = {
    // 基础设置
    apiKey: '',
    endpoint: 'https://siyuan.notebooksyncer.com/api/graphql',
    filter: Filter.ALL,
    customQuery: '',

    // 同步设置
    syncAt: '',
    syncTimeOffset: 12,  // 默认回溯 12 小时
    frequency: 0,
    syncOnStart: false,
    mergeMode: MergeMode.MESSAGES,
    syncing: false,
    intervalId: 0,
    refreshIndexAfterSync: true,  // 默认刷新索引
    messageSortOrder: 'ASC',
    initialSyncCompleted: false,

    // 笔记同步位置
    targetNotebook: '',  // 空字符串表示使用默认笔记本
    folder: '笔记同步助手/{{{date}}}',
    folderDateFormat: 'yyyy-MM-dd',
    filename: '{{{title}}}',
    filenameDateFormat: 'yyyy-MM-dd',
    messageFolder: '',  // 空 = 回退到 folder（向后兼容，不移动既有消息）
    messageFolderDateFormat: 'yyyy-MM-dd',
    mergeFolder: '笔记同步助手/微信消息/{{{date}}}',  // 合并文件单独存放
    mergeFolderDateFormat: 'yyyy-MM',  // 按月分组
    mergeFolderTemplate: '笔记同步助手/微信消息/{{{date}}}',  // 用户可自定义的路径模板
    singleFileName: '同步助手_{{{date}}}',
    singleFileDateFormat: 'yyyy-MM-dd',
    attachmentFolder: 'assets/笔记同步助手/attachments',

    // 模板设置
    template: DEFAULT_TEMPLATE,
    frontMatterTemplate: '',
    frontMatterVariables: [],
    wechatMessageTemplate: '---\n## 📅 {{{dateSaved}}}\n{{{content}}}',
    mergeMessageTemplate: '---\n## 📅 {{{dateSaved}}}\n{{{content}}}',  // 用户可自定义的消息格式模板
    sectionSeparator: '%%{{{dateSaved}}}_start%%',
    sectionSeparatorEnd: '%%{{{dateSaved}}}_end%%',

    // 日期格式
    dateHighlightedFormat: 'yyyy-MM-dd HH:mm:ss',
    dateSavedFormat: 'yyyy-MM-dd HH:mm:ss',

    // 高亮设置
    highlightOrder: HighlightOrder.LOCATION,
    enableHighlightColorRender: false,
    highlightManagerId: HighlightManagerId.OMNIVORE,
    highlightColorMapping: {
        [HighlightColors.Yellow]: '#fff3a3',
        [HighlightColors.Red]: '#ff5582',
        [HighlightColors.Blue]: '#adccff',
        [HighlightColors.Green]: '#bbfabb',
    },

    // 图片处理
    imageMode: ImageMode.LOCAL,
    imageAttachmentFolder: 'assets/笔记同步助手/images/{{{date}}}',
    enablePngToJpeg: false,
    jpegQuality: 85,
    imageDownloadRetries: 3,

    // 多设备同步
    deviceSyncCursors: {},

    // 云空间
    burnAfterReading: false,
    burnAfterReadingEnabledAt: '',

    // 其他
    version: '0.1.0',
    logLevel: 'INFO',  // 生产模式
};

/**
 * 返回 DEFAULT_SETTINGS 的深拷贝。
 *
 * 必须深拷贝：DEFAULT_SETTINGS 含嵌套对象/数组（deviceSyncCursors / highlightColorMapping /
 * frontMatterVariables）。若浅拷贝（`{ ...DEFAULT_SETTINGS }`）共享这些引用，运行时的原地写入
 * （例如 syncManager 写 `this.settings.deviceSyncCursors[deviceId] = ...`）会污染模块级
 * DEFAULT_SETTINGS，进而影响后续以默认值为基底的设置。
 *
 * DEFAULT_SETTINGS 所有字段均为 JSON 可序列化（字符串/数字/布尔/枚举/字符串数组/纯对象），
 * 用 JSON 深拷贝最稳，且不会漏掉将来新增的嵌套字段。
 */
export function createDefaultSettings(): PluginSettings {
    return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
}
