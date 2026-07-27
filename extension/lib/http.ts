// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Browser HTTP requests with the original player's request context.
 *
 * Fetch forbids JavaScript from setting Referer and Origin directly. Chromium
 * and Firefox MV3 can set them with a narrowly scoped session DNR rule, so each
 * manifest/segment fetch installs an exact-URL rule for extension requests and
 * removes it as soon as the request has started.
 */
import type { RequestContext } from '@sluice/manifests';

const RULE_ID_BASE = 1_700_000_000;
const RULE_ID_LIMIT = RULE_ID_BASE + 100_000;
let nextRuleId = RULE_ID_BASE;
let cleanupPromise: Promise<void> | null = null;
let transientCookieHeaderLookup: ((url: string, context: RequestContext) => string | null) | null =
  null;

type Cleanup = () => Promise<void>;

/**
 * Supplies a Cookie header observed on a successful page request without ever
 * placing cookie values in persisted registry/job state.
 */
export function setTransientCookieHeaderLookup(
  lookup: ((url: string, context: RequestContext) => string | null) | null,
): void {
  transientCookieHeaderLookup = lookup;
}

export async function fetchWithRequestContext(
  url: string,
  context: RequestContext,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(context.extraHeaders)) {
    headers.set(name, value);
  }
  // Call-specific headers (especially a segment byte range) must win over the
  // context captured from the original manifest request.
  new Headers(init.headers).forEach((value, name) => headers.set(name, value));

  const cookieHeader = await cookieHeaderFor(url, context);
  const removeRule = await installHeaderRule(url, context, headers, cookieHeader);
  try {
    return await fetch(url, {
      ...init,
      credentials: 'include',
      headers,
      redirect: 'follow',
    });
  } finally {
    await removeRule();
  }
}

async function installHeaderRule(
  url: string,
  context: RequestContext,
  effectiveHeaders: Headers,
  cookieHeader: string | null,
): Promise<Cleanup> {
  const replay = new Map<string, string>();
  if (context.referer) replay.set('referer', context.referer);
  if (context.origin) replay.set('origin', context.origin);
  if (context.userAgent) replay.set('user-agent', context.userAgent);
  effectiveHeaders.forEach((value, name) => replay.set(name.toLowerCase(), value));
  if (cookieHeader) replay.set('cookie', cookieHeader);
  const requestHeaders = [...replay].map(([header, value]) => ({
    header,
    operation: 'set' as const,
    value,
  }));

  if (requestHeaders.length === 0 || typeof browser === 'undefined') return async () => undefined;

  const dnr = browser.declarativeNetRequest;
  if (!dnr?.updateSessionRules) return async () => undefined;

  await cleanStaleRules(dnr);
  const id = allocateRuleId();
  try {
    await dnr.updateSessionRules({
      addRules: [
        {
          id,
          priority: 1,
          action: {
            type: 'modifyHeaders',
            requestHeaders,
          },
          condition: {
            regexFilter: `^${escapeRegex(url)}$`,
            resourceTypes: ['xmlhttprequest'],
            // Extension/background fetches are not associated with a browser
            // tab. This prevents the short-lived rule touching page traffic.
            tabIds: [-1],
          },
        },
      ],
      removeRuleIds: [],
    });
  } catch (error) {
    console.warn('[sluice] could not install request-context rule', error);
    return async () => undefined;
  }

  return async () => {
    try {
      await dnr.updateSessionRules({ addRules: [], removeRuleIds: [id] });
    } catch (error) {
      console.warn('[sluice] could not remove request-context rule', error);
    }
  };
}

/**
 * Reconstructs the cookie header the original player frame could use.
 *
 * A background fetch normally sees the extension's cookie partition, not an
 * embedded player's CHIPS partition. Query both the ordinary store and the
 * captured frame partition at request time, then apply the result through DNR.
 * Only the non-secret partition key is persisted; cookie values live in this
 * local variable for the duration of one request.
 */
async function cookieHeaderFor(url: string, context: RequestContext): Promise<string | null> {
  const transient = transientCookieHeaderLookup?.(url, context) ?? null;
  if (transient) return transient;
  if (typeof browser === 'undefined' || !browser.cookies?.getAll) return null;

  const base = {
    url,
    ...(context.cookieStoreId ? { storeId: context.cookieStoreId } : {}),
  };
  try {
    const ordinary = await browser.cookies.getAll(base);
    const partitioned = context.cookiePartitionKey
      ? await browser.cookies.getAll({
          ...base,
          partitionKey: context.cookiePartitionKey,
        })
      : [];
    const cookies = [...partitioned, ...ordinary];
    if (cookies.length === 0) return null;
    return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  } catch (error) {
    console.warn('[sluice] could not read request cookies', error);
    return null;
  }
}

function cleanStaleRules(dnr: typeof browser.declarativeNetRequest): Promise<void> {
  cleanupPromise ??= (async () => {
    try {
      const stale = (await dnr.getSessionRules())
        .map((rule) => rule.id)
        .filter((id) => id >= RULE_ID_BASE && id < RULE_ID_LIMIT);
      if (stale.length > 0) {
        await dnr.updateSessionRules({ addRules: [], removeRuleIds: stale });
      }
    } catch (error) {
      console.warn('[sluice] could not clean stale request-context rules', error);
    }
  })();
  return cleanupPromise;
}

function allocateRuleId(): number {
  const id = nextRuleId;
  nextRuleId++;
  if (nextRuleId >= RULE_ID_LIMIT) nextRuleId = RULE_ID_BASE;
  return id;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
