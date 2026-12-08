/**
 * API 服务层
 * 负责与后端服务器通信
 */

import { logger, sanitizeUrlForLog } from './utils/logger';
import { getRuntime, NetResponse } from './sync/runtimeAdapter';
import { Article } from './utils/types';

// 备用 GraphQL 端点
const FALLBACK_GRAPHQL_ENDPOINT = 'https://graph.bijitongbu.site/api/graphql';

// GraphQL 响应接口
interface GraphQLResponse<T> {
    data: T & { search?: T };
    errors?: Array<{ message: string }>;
    edges?: SearchResponse['edges'];
    pageInfo?: SearchResponse['pageInfo'];
}

// 搜索响应接口（Relay Cursor Pagination 格式）
// 注意：服务端直接在 data 字段中返回 edges 和 pageInfo，没有 search 包裹层
interface SearchResponse {
    edges: Array<{
        node: Article;
    }>;
    pageInfo: {
        hasNextPage: boolean;
        hasPreviousPage: boolean;
        startCursor: string;
        endCursor: string;
        totalCount: number;
    };
}

// 文章数量响应接口
interface ArticleCountResponse {
    count: number;
}

/**
 * 脱敏 API Key（显示前3位和后6位）
 */
function maskApiKey(apiKey?: string): string {
    if (!apiKey) return 'undefined';
    if (apiKey.length <= 9) return '***';
    return `${apiKey.substring(0, 3)}...${apiKey.substring(apiKey.length - 6)}`;
}

/**
 * 内部函数：执行单次 GraphQL 请求
 */
async function doFetchGraphQL<T>(
    endpoint: string,
    query: string,
    variables: Record<string, any>,
    apiKey?: string,
    route: 'primary' | 'fallback' = 'primary'
): Promise<T> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
    };

    if (apiKey) {
        headers['x-api-key'] = apiKey;
    }

    // 记录请求信息
    const queryPreview = query.substring(0, 100).replace(/\s+/g, ' ').trim();
    logger.debug(`GraphQL Request: POST ${endpoint}`);
    logger.debug(`Query: ${queryPreview}...`);
    logger.debug(`Variables: ${JSON.stringify(variables)}`);
    logger.debug(`API Key: ${maskApiKey(apiKey)}`);

    const startTime = Date.now();
    const runtime = getRuntime();
    const requestContext = {
        endpoint: sanitizeUrlForLog(endpoint),
        route,
        transport: runtime.isBrowser ? 'browser-direct' : 'kernel-forwardProxy',
        query: queryPreview,
        variables,
    };
    let response: NetResponse;
    try {
        response = await runtime.external(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                query,
                variables,
            }),
        });
    } catch (error) {
        logger.error('GraphQL network request failed:', {
            ...requestContext,
            durationMs: Date.now() - startTime,
            error,
        });
        throw error;
    }

    const responseTime = Date.now() - startTime;
    logger.debug(`Response received: ${response.status} ${response.statusText} (${responseTime}ms)`);

    if (!response.ok) {
        const errorText = await response.text().catch(() => 'Unable to read response');
        logger.error('GraphQL HTTP error:', {
            ...requestContext,
            status: response.status,
            statusText: response.statusText,
            durationMs: responseTime,
            responseBody: errorText.substring(0, 500)
        });
        const error = new Error(`HTTP error! status: ${response.status}, body: ${errorText.substring(0, 200)}`) as any;
        error.status = response.status;
        error.endpoint = sanitizeUrlForLog(endpoint);
        throw error;
    }

    const responseText = await response.text();
    logger.debug(`Response size: ${responseText.length} bytes`);

    let result: GraphQLResponse<T>;
    try {
        result = JSON.parse(responseText);
    } catch (parseError) {
        logger.error('Failed to parse GraphQL JSON response:', {
            ...requestContext,
            status: response.status,
            durationMs: Date.now() - startTime,
            responseBytes: responseText.length,
            error: parseError,
            responsePreview: responseText.substring(0, 500)
        });
        throw new Error(`Invalid JSON response: ${parseError}`);
    }

    if (result.errors && result.errors.length > 0) {
        logger.error('GraphQL errors:', {
            ...requestContext,
            status: response.status,
            durationMs: Date.now() - startTime,
            errors: result.errors
        });
        throw new Error(result.errors.map(e => e.message).join(', '));
    }

    // 检查响应格式
    let responseData: T;
    if (result.data !== undefined) {
        // 标准 GraphQL 响应：{data: {search: {...}}}
        // 需要进一步检查是否有 search 包装
        if (result.data.search !== undefined) {
            // 完整的标准格式：data.search 包含实际数据
            responseData = result.data.search as T;
            logger.debug('Standard GraphQL response with search wrapper');
        } else {
            // 标准格式但没有 search 包装：data 直接包含实际数据
            responseData = result.data;
            logger.debug('Standard GraphQL response without search wrapper');
        }
    } else if (result.edges !== undefined && result.pageInfo !== undefined) {
        // 非标准响应：服务端直接返回 search 的内容（edges + pageInfo）
        responseData = result as unknown as T;
        logger.debug('Non-standard GraphQL response: server returns search content directly');
    } else {
        logger.error('Unexpected response structure:', {
            ...requestContext,
            status: response.status,
            durationMs: Date.now() - startTime,
            hasData: result.data !== undefined,
            hasEdges: result.edges !== undefined,
            hasPageInfo: result.pageInfo !== undefined,
            responseKeys: Object.keys(result)
        });
        throw new Error('Unexpected response structure');
    }

    logger.debug(`GraphQL request successful`);
    return responseData;
}

/**
 * 发送 GraphQL 请求（带备用域名支持）
 */
async function fetchGraphQL<T>(
    endpoint: string,
    query: string,
    variables: Record<string, any>,
    apiKey?: string
): Promise<T> {
    const primaryStart = Date.now();
    try {
        return await doFetchGraphQL<T>(endpoint, query, variables, apiKey, 'primary');
    } catch (error) {
        // 如果是 GraphQL 端点且主端点失败，尝试备用域名
        if (endpoint.includes('/api/graphql')) {
            logger.warn('主端点请求失败，尝试备用域名:', {
                endpoint: sanitizeUrlForLog(endpoint),
                route: 'primary',
                durationMs: Date.now() - primaryStart,
                error,
            });
            const fallbackStart = Date.now();
            try {
                return await doFetchGraphQL<T>(FALLBACK_GRAPHQL_ENDPOINT, query, variables, apiKey, 'fallback');
            } catch (fallbackError) {
                logger.error('主备 GraphQL 线路均失败:', {
                    primary: {
                        endpoint: sanitizeUrlForLog(endpoint),
                        durationMs: Date.now() - primaryStart,
                        error,
                    },
                    fallback: {
                        endpoint: FALLBACK_GRAPHQL_ENDPOINT,
                        durationMs: Date.now() - fallbackStart,
                        error: fallbackError,
                    },
                });
                // 抛出原始错误，因为它更有可能是问题根源
                throw error;
            }
        }
        logger.error('GraphQL request failed:', {
            endpoint: sanitizeUrlForLog(endpoint),
            route: 'primary',
            durationMs: Date.now() - primaryStart,
            error,
        });
        throw error;
    }
}

/**
 * 搜索文章
 * @param endpoint API 端点
 * @param apiKey API 密钥
 * @param after 偏移量
 * @param first 每页数量
 * @param updatedAt 更新时间过滤
 * @param query 自定义查询
 * @param includeContent 是否包含内容
 * @returns [文章列表, 是否有下一页]
 */
export async function getItems(
    endpoint: string,
    apiKey: string,
    after: number = 0,
    first: number = 15,
    updatedAt?: string,
    query?: string,
    includeContent: boolean = true
): Promise<[Article[], boolean]> {
    // 构建查询字符串
    let searchQuery = query || '';
    if (updatedAt) {
        searchQuery += ` updated:${updatedAt}`;
    }

    logger.debug(`getItems called with params:`, {
        endpoint,
        after,
        first,
        updatedAt,
        customQuery: query,
        includeContent,
        finalSearchQuery: searchQuery
    });

    const graphqlQuery = `
        query Search($after: Int, $first: Int, $query: String) {
            search(after: $after, first: $first, query: $query) {
                edges {
                    node {
                        id
                        title
                        author
                        ${includeContent ? 'content' : ''}
                        url
                        savedAt
                        publishedAt
                        description
                        siteName
                        image
                        type
                        wordsCount
                        readLength
                        state
                        archivedAt
                        note
                        highlights {
                            id
                            quote
                            annotation
                            color
                            highlightedAt
                            updatedAt
                            patch
                            prefix
                            suffix
                        }
                        labels {
                            id
                            name
                            color
                            description
                        }
                    }
                }
                pageInfo {
                    hasNextPage
                    hasPreviousPage
                    startCursor
                    endCursor
                    totalCount
                }
            }
        }
    `;

    const variables = {
        after,
        first,
        query: searchQuery,
    };

    try {
        const data = await fetchGraphQL<SearchResponse>(
            endpoint,
            graphqlQuery,
            variables,
            apiKey
        );

        // 验证响应结构（Relay Cursor Pagination 格式）
        // 服务端直接在 data 中返回 edges，没有 search 包裹层
        if (!data.edges) {
            logger.error('Invalid response structure: missing edges field', {
                hasData: !!data,
                dataKeys: Object.keys(data || {})
            });
            throw new Error('Invalid response: edges field is missing');
        }

        // 从 edges 中提取 items
        const items: Article[] = data.edges.map(edge => edge.node);
        const hasNextPage = data.pageInfo?.hasNextPage || false;
        const totalCount = data.pageInfo?.totalCount || 0;

        logger.debug(`getItems result:`, {
            itemsCount: items.length,
            hasNextPage,
            totalCount,
            startCursor: data.pageInfo?.startCursor,
            endCursor: data.pageInfo?.endCursor,
            firstItemId: items.length > 0 ? items[0].id : 'none'
        });

        return [items, hasNextPage];
    } catch (error) {
        logger.error('Failed to fetch items:', {
            error,
            endpoint: sanitizeUrlForLog(endpoint),
            after,
            first,
            searchQuery
        });
        throw error;
    }
}

/**
 * 删除文章
 * @param endpoint API 端点
 * @param apiKey API 密钥
 * @param articleId 文章 ID
 */
export async function deleteItem(
    endpoint: string,
    apiKey: string,
    articleId: string
): Promise<boolean> {
    const mutation = `
        mutation DeleteItem($id: ID!) {
            deleteItem(id: $id) {
                success
            }
        }
    `;

    const variables = {
        id: articleId,
    };

    try {
        await fetchGraphQL<any>(
            endpoint,
            mutation,
            variables,
            apiKey
        );

        logger.debug(`Deleted article: ${articleId}`);
        return true;
    } catch (error) {
        logger.error('Failed to delete article:', error);
        throw error;
    }
}

/**
 * 阅后即焚：从云空间删除单篇文章。
 *
 * 只打主端点一次、不切备用域名：删除是破坏性操作，超时不代表服务端没执行，
 * 换线路重发没有意义；失败留到下轮重试即可。绝不抛错，失败返回 false。
 * 服务端对不存在的 id 同样返回成功，所以 true 只表示「云端此后没有这篇」。
 */
export async function deleteArticleById(
    endpoint: string,
    apiKey: string,
    articleId: string
): Promise<boolean> {
    const mutation = `mutation DeleteArticle($input: DeleteArticleInput!) {
        deleteArticle(input: $input) {
            ... on DeleteArticleSuccess { article { id } }
            ... on DeleteArticleError { errorCodes }
        }
    }`;
    try {
        const data = await doFetchGraphQL<any>(endpoint, mutation, { input: { id: articleId } }, apiKey, 'primary');
        const result = data?.deleteArticle;
        if (Array.isArray(result?.errorCodes) && result.errorCodes.length > 0) {
            logger.warn(`[阅后即焚] 删除返回错误码: ${articleId}`, result.errorCodes);
            return false;
        }
        if (typeof result?.article?.id === 'string' && result.article.id) {
            logger.debug(`[阅后即焚] 已删除云端文章: ${articleId}`);
            return true;
        }
        logger.warn(`[阅后即焚] 删除响应缺少 article.id: ${articleId}`);
        return false;
    } catch (error) {
        logger.warn(`[阅后即焚] 删除云端文章失败: ${articleId}`, error);
        return false;
    }
}

/**
 * 获取文章数量
 * @param endpoint API 端点
 * @param apiKey API 密钥
 */
export async function getArticleCount(
    endpoint: string,
    apiKey: string
): Promise<number> {
    // 将 GraphQL 端点转换为统计端点
    const baseUrl = endpoint.replace(/\/api\/graphql$/, '');
    const statsUrl = `${baseUrl}/api/stats/article-count`;

    const headers: Record<string, string> = {
        'x-api-key': apiKey,
    };

    try {
        const response = await getRuntime().external(statsUrl, {
            method: 'GET',
            headers,
        });

        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }

        const data: ArticleCountResponse = await response.json();
        logger.debug(`Article count: ${data.count}`);

        return data.count;
    } catch (error) {
        logger.error('Failed to get article count:', error);
        throw error;
    }
}

/**
 * 清空所有文章
 * @param endpoint API 端点
 * @param apiKey API 密钥
 */
export async function clearAllArticles(
    endpoint: string,
    apiKey: string
): Promise<boolean> {
    const baseUrl = endpoint.replace(/\/api\/graphql$/, '');
    const clearUrl = `${baseUrl}/api/articles/clear`;

    const headers: Record<string, string> = {
        'x-api-key': apiKey,
    };

    try {
        const response = await getRuntime().external(clearUrl, {
            method: 'DELETE',
            headers,
        });

        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }

        logger.debug('All articles cleared');
        return true;
    } catch (error) {
        logger.error('Failed to clear all articles:', error);
        throw error;
    }
}

/**
 * 获取文章内容
 * @param endpoint API 端点
 * @param apiKey API 密钥
 * @param articleIds 文章 ID 列表
 */
export async function fetchContentForItems(
    endpoint: string,
    apiKey: string,
    articleIds: string[]
): Promise<Map<string, string>> {
    const baseUrl = endpoint.replace(/\/api\/graphql$/, '');
    const contentUrl = `${baseUrl}/api/content`;

    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
    };

    try {
        const response = await getRuntime().external(contentUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify({ ids: articleIds }),
        });

        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }

        const data: Record<string, string> = await response.json();
        const contentMap = new Map<string, string>(Object.entries(data));

        logger.debug(`Fetched content for ${contentMap.size} items`);

        return contentMap;
    } catch (error) {
        logger.error('Failed to fetch content:', error);
        throw error;
    }
}

/**
 * 测试 API 连接
 * @param endpoint API 端点
 * @param apiKey API 密钥
 */
export async function testConnection(
    endpoint: string,
    apiKey: string
): Promise<boolean> {
    try {
        await getItems(endpoint, apiKey, 0, 1, undefined, undefined, false);
        return true;
    } catch (error) {
        logger.error('Connection test failed:', error);
        return false;
    }
}

// VIP 状态接口定义
export interface VipStatus {
    vipType: 'obtrail' | 'obvip' | 'obvvip' | 'none';
    endTime?: string;
    isValid: boolean;
    displayText: string;
}

/**
 * 查询 VIP 状态
 * @param apiKey API 密钥
 */
export async function fetchVipStatus(apiKey: string): Promise<VipStatus> {
    logger.debug('fetchVipStatus called');

    if (!apiKey || apiKey.trim() === '') {
        return {
            vipType: 'none',
            isValid: false,
            displayText: '请输入密钥',
        };
    }

    try {
        const apiUrl = 'https://siyuan.notebooksyncer.com/user-config';
        logger.debug(`VIP status request URL: ${apiUrl}`);

        const response = await getRuntime().external(apiUrl, {
            method: 'GET',
            headers: {
                'Content-Type': 'application/json',
                'x-api-key': apiKey,
            },
        });

        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }

        const data = await response.json();
        logger.debug('VIP status response:', data);

        if (data.success && data.data && data.data.length > 0) {
            const vipData = data.data[0];
            const vipType = vipData.vip_type as 'obtrail' | 'obvip' | 'obvvip';
            const endTime = vipData.endtime;

            // 判断是否过期
            const isValid = endTime ? new Date(endTime) > new Date() : false;

            // 生成显示文本
            const vipTypeNames: Record<string, string> = {
                obtrail: '试用会员',
                obvip: '正式会员',
                obvvip: '头等舱会员',
            };

            const typeName = vipTypeNames[vipType] || '未知类型';
            const expiredSuffix = isValid ? '' : '（已过期）';
            const timeStr = endTime
                ? new Date(endTime).toLocaleString('zh-CN', {
                    year: 'numeric',
                    month: '2-digit',
                    day: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit',
                })
                : '';

            const displayText = `${typeName}${expiredSuffix} | 到期时间：${timeStr}`;

            return {
                vipType,
                endTime,
                isValid,
                displayText,
            };
        } else {
            // 没有VIP信息
            return {
                vipType: 'none',
                isValid: false,
                displayText: '未开通会员',
            };
        }
    } catch (error) {
        logger.error('查询VIP状态失败:', error);
        return {
            vipType: 'none',
            isValid: false,
            displayText: '查询失败，请检查密钥',
        };
    }
}

/**
 * 获取二维码图片 URL
 * @param type 二维码类型: vip(购买) 或 group(交流群)
 */
export function getQrCodeUrl(type: 'vip' | 'group'): string {
    return type === 'vip'
        ? 'https://siyuan.notebooksyncer.com/vip.png'
        : 'https://siyuan.notebooksyncer.com/siyuanqun.png';
}
