/**
 * 同一份用例需在 Node 和思源内核使用的 goja 中运行，单跑 Node 不能复现 #4。
 * npm exec --offline -- esbuild scripts/check-doc-titles.ts --bundle --target=es2020 --outfile=node_modules/.cache/check-doc-titles.js
 * node node_modules/.cache/check-doc-titles.js
 * goja node_modules/.cache/check-doc-titles.js
 */
import { splitDocPath, toDocTitle } from '../src/sync/docAddressing';

function check(actual: string, expected: string): void {
    if (actual !== expected) {
        throw new Error('期望 ' + JSON.stringify(expected) + '，实际 ' + JSON.stringify(actual));
    }
}

check(splitDocPath('/00.新剪藏/P 与 NP/untitled-123').join('/'), '00.新剪藏/P 与 NP/untitled-123');
check(toDocTitle('中文、English 123！e\u0301 👩‍💻'), '中文、English 123！e\u0301 👩‍💻');
check(toDocTitle(' 甲\u00a0乙\u3000丙 '), '甲 乙\u3000丙');
check(toDocTitle('甲/\n\t\u00ad\u200b\ue000乙'), '甲乙');
check(toDocTitle('\u200b'), '未命名');
check(toDocTitle('..'), '未命名');
check(toDocTitle('字'.repeat(511) + '😁末'), '字'.repeat(511) + '😁');
