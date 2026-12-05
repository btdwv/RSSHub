import { load } from 'cheerio';

import { config } from '@/config';
import type { Route } from '@/types';
import cache from '@/utils/cache';
import playwright from '@/utils/playwright';

import { decodeOriginalBody } from './decode-utils';

export const route: Route = {
    path: '/author/:id',
    categories: ['anime'],
    example: '/copymanga/author/hiroyuki',
    parameters: { id: '作者ID' },
    features: {
        requireConfig: false,
        requirePuppeteer: true,
        antiCrawler: false,
        supportBT: false,
        supportPodcast: false,
        supportScihub: false,
        nsfw: true,
    },
    name: '作者作品',
    maintainers: ['btdwv'],
    handler,
};

async function handler(ctx) {
    const id = ctx.req.param('id');
    let authorName = '';

    const strBaseUrl = 'https://www.mangacopy.com';
    const strPageUrl = `${strBaseUrl}/author/${id}/comics`;

    // 通过 cloudflare 搭建的网页代理取页面 https://github.com/gaboolic/cloudflare-reverse-proxy  https://github.com/1234567Yang/cf-proxy-ex
    // 默认直连源站；只有 COPYMANGA_USE_CF_PROXY 为 true 且配置了代理地址时才走代理。
    // 代理失效时只回几十字节的错误页，选择器匹配不到任何作品，整条路由报 empty，所以默认关闭。
    const strProxyAddr = normalizeProxyAddr(process.env.CLOUDFLARE_PROXY_ADDR);
    const strProxyPwd = process.env.CLOUDFLARE_PROXY_PWD || '';
    const useCfProxy = (process.env.COPYMANGA_USE_CF_PROXY || '').trim().toLowerCase() === 'true' && strProxyAddr !== '';
    const proxyPrefix = `${strProxyAddr}/`;
    const strProxyPageUrl = useCfProxy ? `${proxyPrefix}${strPageUrl}` : strPageUrl;
    // 代理页里的链接与图片地址会带上代理前缀，取出来时统一剥掉
    const stripProxy = (text: string) => (useCfProxy ? text.replaceAll(proxyPrefix, '').replaceAll(strProxyAddr, '') : text);

    const fetchChaptorxData = async () => {
        const browser = await playwright();
        const page = await browser.newPage();
        // patchright 不支持 setRequestInterception，改用 page.route() 拦截请求
        // 只允许文档类型的请求通过，其他资源（如图片、CSS、JS等）都被阻止。提高爬取速度，减少不必要的资源加载
        await page.route('**/*', async (route) => {
            await (route.request().resourceType() === 'document' ? route.continue() : route.abort());
        });
        if (useCfProxy && strProxyPwd !== '') {
            await browser.addCookies([
                {
                    name: '__PROXY_PWD__',
                    value: strProxyPwd,
                    domain: strProxyAddr.replace(/^https?:\/\//, ''),
                    path: '/',
                },
            ]);
        }
        await page.goto(strProxyPageUrl);
        const html = await page.evaluate(() => document.querySelector('body')?.getHTML() || '');
        await browser.close();
        // 如果通过代理访问，需要进行解码
        const $ = load(useCfProxy ? decodeOriginalBody(html) : html);
        const bookUrls = $("div[class='correlationItem-txt'] > a");
        const bookNames = $("div[class='correlationItem-txt'] > a > p");
        const authorMatch = $("div[class='correlation-title-top'] h4 span")
            .text()
            .match(/\[(.*?)\]/);
        authorName = authorMatch ? authorMatch[1] : '';
        const covers = $("div[class='correlationItem-img loadingIcon hoverImage'] a img");
        const count = bookUrls.length;
        if (count === 0 && useCfProxy) {
            throw new Error('通过 cloudflare 网页代理没有取到作品列表，请检查 CLOUDFLARE_PROXY_ADDR 是否可用，或关闭 COPYMANGA_USE_CF_PROXY 改走直连');
        }

        const items: any[] = [];
        for (let i = 0; i < count; i++) {
            let description: string | undefined;
            if (covers[i].attribs.src !== undefined) {
                description = `<img src=${stripProxy(covers[i].attribs.src)}></img>`.trim();
            } else if (covers[i].attribs['data-src'] !== undefined) {
                description = `<img src=${stripProxy(covers[i].attribs['data-src'])}></img>`.trim();
            }
            items.push({
                link: strBaseUrl + stripProxy(bookUrls[i].attribs.href).replace(strBaseUrl, ''),
                title: bookNames[i].attribs.title,
                description,
                author: authorName,
            });
        }
        return items;
    };

    const chapterArray = await cache.tryGet(strProxyPageUrl, fetchChaptorxData, config.cache.routeExpire, false);

    return {
        title: `拷贝漫画 - [${authorName}] 相关作品`,
        link: strPageUrl,
        description: `[${authorName}] 相关作品`,
        item: chapterArray,
    };
}

/**
 * 规范化网页代理地址：去掉末尾斜杠，缺协议时补 https。
 * 原写法直接拼 `${addr}${pageUrl}`，地址少一个斜杠就会拼出坏域名，报 ERR_NAME_NOT_RESOLVED。
 */
function normalizeProxyAddr(raw: string | undefined): string {
    const trimmed = (raw || '').trim().replace(/\/+$/, '');
    if (trimmed === '') {
        return '';
    }
    return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}
