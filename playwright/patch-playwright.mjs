/**
 * Compatibility patches for Playwright MCP 0.0.86 / playwright-core 1.66-alpha.
 * In personal Chrome, a page may never resolve page.title() (e.g. modal or
 * devtools page), and browser_tabs(list) awaits titles of EVERY open tab.
 * Bound the optional per-tab metadata, not the whole MCP operation.
 * Applied after npm ci; fail closed if an upstream version changes the block.
 */
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const original = `      async headerSnapshot() {
        let title;
        let consoleCounts = { total: 0, errors: 0, warnings: 0 };
        if (!this.crashed) {
          await this._raceAgainstModalStates(async () => {
            title = await this.page.title();
          });
          consoleCounts = await this.consoleMessageCount();
        }
`;
const previousPatched = `      async headerSnapshot() {
        let title;
        let consoleCounts = { total: 0, errors: 0, warnings: 0 };
        if (!this.crashed) {
          // McpGo: an unresponsive tab must not block listing all personal Chrome tabs.
          let metadataTimer;
          try {
            await Promise.race([
              this._raceAgainstModalStates(async () => { title = await this.page.title(); }),
              new Promise(resolve => { metadataTimer = setTimeout(resolve, 2500); })
            ]);
          } finally { clearTimeout(metadataTimer); }
          let consoleTimer;
          try {
            consoleCounts = await Promise.race([
              this.consoleMessageCount(),
              new Promise(resolve => { consoleTimer = setTimeout(() => resolve(consoleCounts), 1200); })
            ]);
          } finally { clearTimeout(consoleTimer); }
        }
`;
const patchedV1 = `      async headerSnapshot() {
        let title;
        let consoleCounts = { total: 0, errors: 0, warnings: 0 };
        if (!this.crashed) {
          // McpGo: reuse a pending title request for an unresponsive Chrome tab.
          // Otherwise each bounded browser_tabs call leaves another modal listener.
          const currentUrl = this.page.url();
          let request = this._mcpGoTitleRequest;
          if (!request || request.url !== currentUrl || request.finished) {
            request = { url: currentUrl, title: void 0, finished: false, promise: null };
            const active = request;
            request.promise = this._raceAgainstModalStates(async () => {
              active.title = await this.page.title();
            }).catch(() => {}).finally(() => { active.finished = true; });
            this._mcpGoTitleRequest = request;
          }
          let metadataTimer;
          try {
            await Promise.race([
              request.promise,
              new Promise(resolve => { metadataTimer = setTimeout(resolve, 2500); })
            ]);
          } finally { clearTimeout(metadataTimer); }
          title = request.title;
          let consoleTimer;
          try {
            consoleCounts = await Promise.race([
              this.consoleMessageCount(),
              new Promise(resolve => { consoleTimer = setTimeout(() => resolve(consoleCounts), 1200); })
            ]);
          } finally { clearTimeout(consoleTimer); }
        }
`;
// Optional titles/console counts are not ownership facts. In a personal
// Chrome with dozens of tabs, 2500+1200 ms PER unresponsive tab can exceed
// the proxy's 12 s read budget and quarantine the entire shared queue.
// Preserve the old exact patch for safe migration and keep bounded one-shot
// promises so the same hung tab never accumulates modal/title listeners.
const patched=patchedV1.replace('metadataTimer = setTimeout(resolve, 2500)',
  'metadataTimer = setTimeout(resolve, 250)')
  .replace('consoleTimer = setTimeout(() => resolve(consoleCounts), 1200)',
    'consoleTimer = setTimeout(() => resolve(consoleCounts), 100)');
// Keep one underlying request and one bounded wait per metadata kind. Never
// add another reaction to an unresolved Playwright promise on every poll.
const boundedPatched = `      async headerSnapshot() {
        let title;
        let consoleCounts = { total: 0, errors: 0, warnings: 0 };
        if (!this.crashed) {
          const currentUrl = this.page.url();
          const readMetadata = async (key, action, budget, allowed = true) => {
            let request = this[key];
            if (request && request.url !== currentUrl)
              request.invalidated = true;
            if (!request || request.finished) {
              if (!allowed)
                return;
              request = { url: currentUrl, finished: false, invalidated: false, value: void 0 };
              this[key] = request;
              const active = request;
              active.promise = Promise.resolve().then(action).then(value => {
                active.value = value;
              }, () => {}).finally(() => { active.finished = true; });
              let timer;
              active.wait = Promise.race([
                active.promise,
                new Promise(resolve => { timer = setTimeout(resolve, budget); })
              ]).finally(() => clearTimeout(timer));
            }
            await request.wait;
            if (!request.invalidated && request.url === this.page.url())
              return request.value;
          };
          // Optional title must not use the modal race: the latter can finish
          // while its underlying title request is still pending.
          const values = await Promise.all([
            readMetadata("_mcpGoTitleRequest", () => this.page.title(), 250, !this.modalStates?.().length),
            readMetadata("_mcpGoConsoleRequest", () => this.consoleMessageCount(), 100)
          ]);
          if (currentUrl === this.page.url()) {
            title = values[0];
            consoleCounts = values[1] ?? consoleCounts;
          }
        }
`;
// Diagnostic retention must not depend on navigation or snapshots: a shared
// ChatGPT tab may stay alive for days. Keep indices monotonic; do not recycle
// them or touch ownership, delivery receipts, downloads or other control events.
const historyPatches=[
 [`      _addRequest(request2) {
        this._requests.push({ index: ++this._lastRequestIndex, request: request2 });
      }`,`      _addRequest(request2) {
        this._requests.push({ index: ++this._lastRequestIndex, request: request2 });
        if (this._requests.length > 512)
          this._requests.splice(0, this._requests.length - 512);
      }`],
 [`      _addLogEntry(entry) {
        this._recentEventEntries.push(entry);
      }`,`      _addLogEntry(entry) {
        this._recentEventEntries.push(entry);
        if ((entry.type === "request" || entry.type === "console") && this._recentEventEntries.length > 1024) {
          const index = this._recentEventEntries.findIndex(e => e.type === "request" || e.type === "console");
          if (index >= 0)
            this._recentEventEntries.splice(index, 1);
        }
      }`],
 ['Returns a numbered list of network requests since loading the page. Use browser_network_request with the number to get full details.',
  'Returns a numbered list of the most recent 512 retained requests since loading the page. Older request numbers expire; use browser_network_request with a retained number.'],
 ['Return all network requests since the beginning of the session, not just since the last navigation. Defaults to false.',
  'Return retained network requests from earlier navigations as well, not just since the last navigation. History is bounded. Defaults to false.']
];
// Scope additional reclamation to the Windows McpGo backend and one page.
// Preserve Playwright's existing global bucket GC and active protocol objects.
const dispatcherPatches=[
 [`      maybeDisposeStaleDispatchers(gcBucket) {`,`      mcpgoPruneCompletedPageRequests(pageDispatcher) {
        if (process.env.MCPGO_REQUEST_DISPATCHER_GC !== "1" || !pageDispatcher || pageDispatcher._disposed || pageDispatcher._dispatchers.size <= 1152)
          return;
        const requests = [...pageDispatcher._dispatchers.values()].filter(d => d._type === "Request");
        if (requests.length <= 1152)
          return;
        const active = new Set([...this._activeProgressControllers.values()].map(e => e.controller?.metadata?.objectId));
        const protectedTree = d => active.has(d._guid) || (d._type === "Route" && !d._handled) || [...d._dispatchers.values()].some(protectedTree);
        for (const d of requests.slice(0, -1024)) {
          if (d._disposed || protectedTree(d))
            continue;
          const r = d._object;
          const response = r._existingResponse();
          if (!(r._responseEndTiming >= 0 || r.failure()) || r.redirectedFrom() || r._redirectedTo || r.isNavigationRequest() || (response && response.status() >= 300 && response.status() < 400))
            continue;
          d._dispose("gc");
        }
      }
      maybeDisposeStaleDispatchers(gcBucket) {`],
 [`        this._browserContextDispatcher = scope;
        ResponseDispatcher.fromNullable(scope, request2._existingResponse());
      }`,`        this._browserContextDispatcher = scope;
        ResponseDispatcher.fromNullable(scope, request2._existingResponse());
        this.connection.mcpgoPruneCompletedPageRequests(pageDispatcher);
      }`]
];

export function patchSource(source) {
  let next=source;
  if (next.split(boundedPatched).length!==2) {
    const match=next.includes(patched)?patched:next.includes(patchedV1)?patchedV1:
      next.includes(previousPatched)?previousPatched:original;
    if(next.split(match).length!==2)throw Error("Unsupported Playwright bundle: headerSnapshot() signature changed");
    next=next.replace(match,boundedPatched);
  }
  for(const [before,after] of historyPatches) {
    if(next.split(after).length===2)continue;
    if(next.split(before).length!==2)throw Error("Unsupported Playwright bundle: diagnostic history signature changed");
    next=next.replace(before,after);
  }
  if(next.includes('      mcpgoPruneCompletedPageRequests(pageDispatcher) {') && next.split(dispatcherPatches[0][1]).length!==2)
    throw Error("Unsupported Playwright bundle: request dispatcher signature changed");
  for(const [before,after] of dispatcherPatches) {
    if(next.split(after).length===2)continue;
    if(next.split(before).length!==2)throw Error("Unsupported Playwright bundle: request dispatcher signature changed");
    next=next.replace(before,after);
  }
  return {source:next,modified:next!==source};
}
const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) {
  const file=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'node_modules/playwright-core/lib/coreBundle.js');
  const source=fs.readFileSync(file,'utf8');
  const result=patchSource(source);
  if (result.modified) fs.writeFileSync(file,result.source);
  console.log(result.modified?'McpGo Playwright metadata workaround applied':'McpGo Playwright patches already applied');
}
