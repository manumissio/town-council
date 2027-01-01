import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { JSDOM } from "jsdom";
import nextSwc from "next/dist/build/swc/index.js";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

const require = createRequire(import.meta.url);
const COMPONENT_INTERACTION_TIMEOUT_MS = 2_000;
const frontendModulePaths = [
  "app/page.js",
  "components/SearchHub.js",
  "components/ui/tooltip.jsx",
  "state/search-state.js",
  "state/use-record-search.js",
  "components/ResultCard.js",
  "components/DataTable.js",
  "components/LineageTimeline.js",
  "components/ui/table.jsx",
  "lib/api.js",
  "lib/taskPolling.js",
  "lib/textFormatter.js",
  "lib/utils.js",
];
const externalDependencies = [
  "clsx", "isomorphic-dompurify", "lucide-react", "react", "react-dom", "tailwind-merge", "@radix-ui/react-tooltip",
];
const TEST_MEETING_HIT = {
  catalog_id: 42,
  city: "Test City",
  content: "initial text",
  date: "2026-08-02",
  event_name: "Regular Meeting",
  id: 42,
  result_type: "meeting",
  summary: null,
  title: "Regular Meeting",
  topics: [],
};

function linkModule(moduleSource, moduleTarget) {
  fs.mkdirSync(path.dirname(moduleTarget), { recursive: true });
  fs.symlinkSync(moduleSource, moduleTarget, "dir");
}

function configureModuleResolution(artifactRoot) {
  const artifactModules = path.join(artifactRoot, "node_modules");
  for (const dependencyName of externalDependencies) {
    linkModule(
      path.resolve(process.cwd(), "node_modules", dependencyName),
      path.join(artifactModules, dependencyName),
    );
  }
  linkModule(path.join(artifactRoot, "components"), path.join(artifactModules, "@/components"));
  linkModule(path.join(artifactRoot, "lib"), path.join(artifactModules, "@/lib"));
}

function compileResultCard(testContext, entryPath = "components/ResultCard.js") {
  const artifactRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tc-result-card-render-"));
  testContext.after(() => fs.rmSync(artifactRoot, { recursive: true, force: true }));
  configureModuleResolution(artifactRoot);

  for (const frontendModulePath of frontendModulePaths) {
    const moduleSourcePath = path.resolve(process.cwd(), frontendModulePath);
    const compiledModulePath = path.join(
      artifactRoot,
      frontendModulePath.replace(/\.jsx$/, ".js"),
    );
    const compiledModule = nextSwc.transformSync(fs.readFileSync(moduleSourcePath, "utf8"), {
      filename: moduleSourcePath,
      jsc: {
        parser: { syntax: "ecmascript", jsx: true },
        transform: { react: { runtime: "automatic" } },
      },
      module: { type: "commonjs" },
    });
    fs.mkdirSync(path.dirname(compiledModulePath), { recursive: true });
    fs.writeFileSync(compiledModulePath, compiledModule.code, "utf8");
  }
  return require(path.join(artifactRoot, entryPath)).default;
}

function createDeferred() {
  let resolve;
  const promise = new Promise((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://localhost/",
  });
  // React was imported before this DOM, so its legacy input-event bridge is active.
  dom.window.HTMLElement.prototype.attachEvent = () => {};
  dom.window.HTMLElement.prototype.detachEvent = () => {};
  const browserGlobalNames = ["window", "document", "navigator", "HTMLElement", "Node", "Event"];
  const previousDescriptors = new Map(
    browserGlobalNames.map((globalName) => [
      globalName,
      Object.getOwnPropertyDescriptor(globalThis, globalName),
    ]),
  );
  for (const globalName of browserGlobalNames) {
    Object.defineProperty(globalThis, globalName, {
      configurable: true,
      value: dom.window[globalName],
    });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const restoreDom = () => {
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    for (const [globalName, previousDescriptor] of previousDescriptors) {
      if (previousDescriptor) Object.defineProperty(globalThis, globalName, previousDescriptor);
      else delete globalThis[globalName];
    }
    dom.window.close();
  };
  return { dom, restoreDom };
}

function jsonResponse(payload) {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    async json() {
      return payload;
    },
  };
}

async function flushAsyncWork() {
  await new Promise((resolve) => setImmediate(resolve));
}

function findButton(container, label) {
  return Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent.trim() === label,
  );
}

async function mountRelatedRecord(testContext, relatedReplies) {
  const ResultCard = compileResultCard(testContext);
  const { dom, restoreDom } = installDom();
  testContext.mock.method(globalThis, "fetch", async (requestUrl) => {
    const url = String(requestUrl);
    if (url.includes("/catalog/batch?")) {
      const reply = relatedReplies.shift();
      if (reply instanceof Error) throw reply;
      return reply;
    }
    if (url.includes("/catalog/42/content")) return jsonResponse({ content: "Meeting source text" });
    if (url.includes("/catalog/42/derived_status")) return jsonResponse({});
    throw new Error(`Unexpected request: ${url}`);
  });
  function NavigationProbe() {
    const [selected, setSelected] = React.useState(null);
    return React.createElement(React.Fragment, null,
      React.createElement("output", null, selected ? `${selected.id}: ${selected.title}` : "No related record selected"),
      React.createElement(ResultCard, { hit: { ...TEST_MEETING_HIT, related_ids: [43] }, onRelatedMeetingClick: setSelected }),
    );
  }
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  testContext.after(async () => {
    await act(async () => root.unmount());
    restoreDom();
  });
  await act(async () => root.render(React.createElement(NavigationProbe)));
  await act(async () => {
    container.querySelector('button[title="Expand Document Text"]').click();
    await flushAsyncWork();
  });
  return container;
}

test("View selects the exact related record for its parent", async (testContext) => {
  const related = { id: 43, title: "Other business", date: "2026-01-01", city: "Other City" };
  const container = await mountRelatedRecord(testContext, [jsonResponse([related])]);

  await act(async () => findButton(container, "View").click());

  assert.equal(container.querySelector("output").textContent, "43: Other business");
});

test("related record read failure explains the error and retry recovers", async (testContext) => {
  const related = { id: 43, title: "Related hearing", date: "2026-01-01", city: "Other City" };
  const container = await mountRelatedRecord(testContext, [
    new TypeError("Related service unavailable"),
    jsonResponse([related]),
  ]);

  assert.ok(container.textContent.includes("Related service unavailable"));
  await act(async () => {
    findButton(container, "Retry related meetings").click();
    await flushAsyncWork();
  });
  assert.ok(container.textContent.includes("Related hearing"));
  await act(async () => findButton(container, "View").click());
  assert.equal(container.querySelector("output").textContent, "43: Related hearing");
});

test("a collapsed related read cannot replace the reopened record list", async (testContext) => {
  const oldRead = createDeferred();
  const reopenedRead = createDeferred();
  const container = await mountRelatedRecord(testContext, [oldRead.promise, reopenedRead.promise]);
  await act(async () => container.querySelector('button[title="Collapse Document"]').click());
  await act(async () => {
    container.querySelector('button[title="Expand Document Text"]').click();
    await flushAsyncWork();
    oldRead.resolve(jsonResponse([{ id: 43, title: "Obsolete related hearing" }]));
    await flushAsyncWork();
  });
  assert.equal(container.textContent.includes("Obsolete related hearing"), false);
  assert.equal(findButton(container, "View"), undefined);
  await act(async () => {
    reopenedRead.resolve(jsonResponse([{ id: 44, title: "Current related hearing" }]));
    await flushAsyncWork();
  });
  assert.ok(container.textContent.includes("Current related hearing"));
  assert.ok(findButton(container, "View"));
});

for (const scenario of [
  { name: "HTTP failure", reply: { ok: false, status: 503, statusText: "Service Unavailable", json: async () => ({ detail: "Related service unavailable" }) }, message: "Related service unavailable" },
  { name: "unreadable payload", reply: jsonResponse({ meetings: [] }), message: "Related meetings response is unreadable." },
  { name: "missing record identity", reply: jsonResponse([{ title: "Unknown record" }]), message: "Related meetings response is unreadable." },
  { name: "empty batch", reply: jsonResponse([]), message: "No related meetings are available." },
]) {
  test(`related meetings explain ${scenario.name} without a View action`, async (testContext) => {
    const container = await mountRelatedRecord(testContext, [scenario.reply]);
    assert.ok(container.textContent.includes(scenario.message));
    assert.equal(findButton(container, "View"), undefined);
  });
}

test("a selected related record opens its canonical content immediately", async (testContext) => {
  const ResultCard = compileResultCard(testContext);
  const { dom, restoreDom } = installDom();
  testContext.mock.method(globalThis, "fetch", async requestUrl => {
    if (String(requestUrl).includes("/content")) return jsonResponse({ content: "Canonical related hearing text" });
    if (String(requestUrl).includes("/derived_status")) return jsonResponse({});
    throw new Error(`Unexpected request: ${requestUrl}`);
  });
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  testContext.after(async () => {
    await act(async () => root.unmount());
    restoreDom();
  });
  await act(async () => {
    root.render(React.createElement(ResultCard, { hit: TEST_MEETING_HIT, initiallyExpanded: true }));
    await flushAsyncWork();
  });
  assert.ok(container.textContent.includes("Canonical related hearing text"));
});

test("home opens the batch record with separate catalog and event ownership, then returns to search", async (testContext) => {
  const Home = compileResultCard(testContext, "app/page.js");
  const { dom, restoreDom } = installDom();
  const related = {
    id: 43, event_id: 91, title: "Related budget hearing", filename: "related.pdf",
    date: "2026-01-01", city: "Other City", url: "https://example.org/related.pdf",
    summary: "Saved related budget business", topics: ["Budget"], related_ids: [],
  };
  let reportedEvent;
  testContext.mock.method(globalThis, "fetch", async (requestUrl, options) => {
    const url = String(requestUrl);
    if (url.endsWith("/metadata")) return jsonResponse({ cities: ["Test City"] });
    if (url.endsWith("/search/capabilities")) return jsonResponse({ semantic_enabled: false });
    if (url.includes("/search?")) return jsonResponse({ hits: [{ ...TEST_MEETING_HIT, related_ids: [43] }], estimatedTotalHits: 1 });
    if (url.includes("/catalog/batch?")) return jsonResponse([related]);
    if (url.includes("/catalog/42/content")) return jsonResponse({ content: "Original meeting source text" });
    if (url.includes("/catalog/43/content")) return jsonResponse({ content: "Canonical related budget source" });
    if (/\/catalog\/(42|43)\/derived_status$/.test(url)) return jsonResponse({});
    if (url === "/api/report-issue") {
      reportedEvent = JSON.parse(options.body).event_id;
      return jsonResponse({ detail: "Recorded" });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  testContext.after(async () => { await act(async () => root.unmount()); restoreDom(); });
  await act(async () => root.render(React.createElement(Home)));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 450)); });
  await act(async () => {
    container.querySelector('button[title="Expand Document Text"]').click();
    await flushAsyncWork();
  });
  const view = container.querySelector('button[aria-label="View related meeting: Related budget hearing"]');
  assert.ok(view, "Home must wire the existing related View action");
  await act(async () => { view.click(); await flushAsyncWork(); });
  assert.ok(container.textContent.includes("Canonical related budget source"));
  assert.equal(container.querySelector("h2").textContent, related.title);
  assert.equal(container.querySelector('a[title="Open source document"]').href, related.url);
  assert.equal(container.querySelector('input[type="search"]'), null);
  assert.equal(container.textContent.includes("Estimated matching records:"), false);
  await act(async () => container.querySelector('button[title="Report Data Error"]').click());
  await act(async () => { findButton(container, "Wrong City").click(); await flushAsyncWork(); });
  assert.equal(reportedEvent, related.event_id);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 3100)); });
  await act(async () => { findButton(container, "Back to search results").click(); await flushAsyncWork(); });
  assert.ok(container.querySelector('input[type="search"]'));
  assert.ok(container.textContent.includes(TEST_MEETING_HIT.event_name));
  assert.equal(container.textContent.includes("Related budget hearing"), false);
});

test("meeting cards preserve calendar dates across viewer timezones", (testContext) => {
  const ResultCard = compileResultCard(testContext);
  const calendarDates = [
    ["2021-05-10", "May 10, 2021"],
    ["2020-05-27", "May 27, 2020"],
    ["2026-01-01", "January 1, 2026"],
    ["2024-02-29", "February 29, 2024"],
    [null, "Unknown Date"],
  ];

  for (const [date, displayedDate] of calendarDates) {
    const markup = renderToStaticMarkup(
      React.createElement(ResultCard, { hit: { ...TEST_MEETING_HIT, date } }),
    );
    assert.ok(markup.includes(displayedDate), `Expected calendar date: ${displayedDate}`);
  }
});

test("related meetings preserve their calendar dates across viewer timezones", async (testContext) => {
  const ResultCard = compileResultCard(testContext);
  const { dom, restoreDom } = installDom();
  const relatedMeetings = [
    { id: 43, title: "Related hearing", date: "2021-05-10", city: "Test City" },
    { id: 44, title: "Related workshop", date: "2020-05-27", city: "Test City" },
    { id: 45, title: "New year meeting", date: "2026-01-01", city: "Test City" },
    { id: 46, title: "Leap day meeting", date: "2024-02-29", city: "Test City" },
  ];
  testContext.mock.method(globalThis, "fetch", async (requestUrl) => {
    const url = String(requestUrl);
    if (url.includes("/catalog/batch?")) return jsonResponse(relatedMeetings);
    if (url.includes("/catalog/42/content")) return jsonResponse({ content: "Meeting source text" });
    if (url.includes("/catalog/42/derived_status")) return jsonResponse({});
    throw new Error(`Unexpected request: ${url}`);
  });
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  testContext.after(async () => {
    await act(async () => root.unmount());
    restoreDom();
  });
  await act(async () => {
    root.render(React.createElement(ResultCard, {
      hit: { ...TEST_MEETING_HIT, related_ids: relatedMeetings.map(meeting => meeting.id) },
    }));
  });
  await act(async () => {
    container.querySelector('button[title="Expand Document Text"]').click();
    await flushAsyncWork();
  });

  for (const displayedDate of ["May 10, 2021", "May 27, 2020", "Jan 1, 2026", "Feb 29, 2024"]) {
    assert.ok(container.textContent.includes(displayedDate), `Expected related date: ${displayedDate}`);
  }
});

test("people projection does not render meeting-card affordances", (testContext) => {
  const ResultCard = compileResultCard(testContext);
  const hit = {
    ...TEST_MEETING_HIT,
    people_metadata: [{ id: 7, name: "Retired Projection Official" }],
  };

  const markup = renderToStaticMarkup(React.createElement(ResultCard, { hit }));

  assert.doesNotMatch(markup, /Retired Projection Official|Officials:|Verified public roster/);
});

test("unmount aborts the re-extraction completion refresh", {
  timeout: COMPONENT_INTERACTION_TIMEOUT_MS,
}, async (testContext) => {
  const ResultCard = compileResultCard(testContext);
  const { dom, restoreDom } = installDom();
  const canonicalRefreshStarted = createDeferred();
  let canonicalRequestCount = 0;
  let derivedStatusRequestCount = 0;
  testContext.mock.method(globalThis, "fetch", async (requestUrl, requestOptions = {}) => {
    const url = String(requestUrl);
    if (url.includes("/derived_status")) {
      derivedStatusRequestCount += 1;
      return jsonResponse({});
    }
    if (url.includes("/catalog/42/content")) {
      canonicalRequestCount += 1;
      if (canonicalRequestCount === 1) return jsonResponse({ content: "initial text" });
      canonicalRefreshStarted.resolve(requestOptions.signal);
      return await new Promise((_resolve, reject) => {
        requestOptions.signal.addEventListener(
          "abort",
          () => reject(requestOptions.signal.reason),
          { once: true },
        );
      });
    }
    if (url.startsWith("/api/extract/42")) return jsonResponse({ task_id: "task-42" });
    if (url.includes("/tasks/task-42")) {
      return jsonResponse({ status: "complete", result: { extracted: true } });
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  let rootMounted = true;
  testContext.after(async () => {
    if (rootMounted) await act(async () => root.unmount());
    restoreDom();
  });
  await act(async () => {
    root.render(React.createElement(ResultCard, { hit: TEST_MEETING_HIT }));
  });
  const expandButton = container.querySelector('button[title="Expand Document Text"]');
  assert.ok(expandButton);
  await act(async () => {
    expandButton.click();
    await flushAsyncWork();
  });
  const reextractButton = findButton(container, "Re-extract text");
  assert.ok(reextractButton);

  let completionSignal;
  await act(async () => {
    reextractButton.click();
    completionSignal = await canonicalRefreshStarted.promise;
  });
  await act(async () => {
    root.unmount();
    rootMounted = false;
    await flushAsyncWork();
  });

  assert.equal(completionSignal.aborted, true);
  assert.equal(derivedStatusRequestCount, 1);
});

const agendaScenarios = [
  {
    name: "shows saved vote and meeting context after a populated task",
    taskItems: [{ order: 1, title: "Zoning appeal", description: "Public hearing" }],
    refreshedItems: [
      { order: 1, title: "Zoning appeal", votes: { source: "manual", absent_count: 2 } },
      { order: 2, title: "Adjournment", meeting_context: true },
    ],
    expectedTitle: "Zoning appeal",
  },
  {
    name: "a cached segmentation uses the saved row, not the shorter task response",
    cached: true,
    taskItems: [{ title: "Roll call" }],
    refreshedItems: [{ title: "Roll call", meeting_context: true }],
    expectedTitle: "Roll call",
  },
  {
    name: "refreshes stored agenda items after an empty task result",
    taskItems: [],
    refreshedItems: [{ order: 1, title: "Persisted agenda item", description: "Stored row" }],
    expectedTitle: "Persisted agenda item",
  },
];

for (const summaryScenario of [
  { name: "stale", summary: "Saved summary", status: { summary_is_stale: true }, expected: "Stale" },
  { name: "partial", summary: "Summary covers first 2 of 5 agenda items", status: { has_summary: true }, expected: "Partial (2/5 items)" },
  { name: "blocked", summary: null, status: { summary_blocked_reason: "Insufficient source text" }, expected: "Summary blocked" },
]) {
  test(`summary tab explains ${summaryScenario.name} content`, async testContext => {
    const ResultCard = compileResultCard(testContext);
    const { restoreDom } = installDom();
    testContext.mock.method(globalThis, "fetch", async requestUrl => jsonResponse(
      String(requestUrl).includes("derived_status") ? summaryScenario.status : { content: "Synthetic source" },
    ));
    const container = document.getElementById("root");
    const root = createRoot(container);
    testContext.after(async () => { await act(async () => root.unmount()); restoreDom(); });
    await act(async () => root.render(React.createElement(ResultCard, { hit: { ...TEST_MEETING_HIT, summary: summaryScenario.summary } })));
    await act(async () => { container.querySelector('button[title="Expand Document Text"]').click(); await flushAsyncWork(); });
    await act(async () => findButton(container, "AI Summary").click());
    assert.ok(container.textContent.includes(summaryScenario.expected));
  });
}

async function openMeetingTab(testContext, tab, hit, reply) {
  const ResultCard = compileResultCard(testContext);
  const { restoreDom } = installDom();
  testContext.mock.method(globalThis, "fetch", async requestUrl => {
    const url = String(requestUrl);
    if (url.endsWith("/content")) return jsonResponse({ content: "Source of record" });
    return reply(url);
  });
  const container = document.getElementById("root");
  const root = createRoot(container);
  testContext.after(async () => { await act(async () => root.unmount()); restoreDom(); });
  await act(async () => root.render(React.createElement(ResultCard, {
    hit: { ...TEST_MEETING_HIT, ...hit }, initiallyExpanded: true,
  })));
  await act(async () => findButton(container, tab).click());
  return container;
}

const oldCountSummary = [
  "BLUF: Agenda includes 8 substantive items.", "Why this matters:",
  "- The agenda indicates upcoming decisions with potential fiscal, policy, or procedural effects.",
  "Top actions:", "- CALL TO ORDER",
].join("\n");
const timeoutSummary = [
  "BLUF: Minutes document text is available, but the local AI provider timed out while generating the summary.",
  "- Source excerpt: Minutes of the zoning meeting",
  "- Review the extracted minutes for the authoritative meeting details.",
  "Generation note: Deterministic fallback used because the local AI provider timed out while generating the summary.",
].join("\n");
const outdatedHit = { summary: "Indexed claim", summary_extractive: "Indexed excerpt" };

for (const [scenario, status, expected, suppressed] of [
  ["updated", { summary: "Approved a grant" }, /Approved a grant/, /Stale/],
  ["removed", { summary: null }, /No summary yet/, /Saved summary/],
  ["never generated", { has_summary: false, summary_not_generated_yet: true }, /Not generated yet/, /Saved summary/],
  ["blocked on an older server", { summary_blocked_reason: "Insufficient text" }, /Summary blocked/, /Saved summary/],
  ["stale", { summary: "Canceled meeting approved a grant", summary_is_stale: true }, /out of date/i, /approved a grant|Saved summary/],
  ["old template", { summary: oldCountSummary }, /Earlier summary/, /substantive items|upcoming decisions|CALL TO ORDER/],
  ["not the template", { summary: "BLUF: Agenda includes 8 substantive items.\nFunding the park." }, /Funding the park/, /Earlier summary/],
  ["timeout", { summary: timeoutSummary }, /Source excerpt.*Minutes of the zoning meeting/s, /Saved summary/],
]) {
  test("summary does not repeat an indexed claim when " + scenario, async testContext => {
    const container = await openMeetingTab(testContext, "AI Summary", outdatedHit, () => jsonResponse(status));
    assert.doesNotMatch(container.textContent, /Indexed claim|Indexed excerpt/);
    assert.match(container.textContent, expected);
    assert.doesNotMatch(container.textContent, suppressed);
    if (scenario === "timeout") assert.match(container.textContent, /timed out/);
  });
}

test("pending and failed status reads do not expose indexed text; retry uses saved text", async testContext => {
  const pending = createDeferred();
  let response = pending.promise;
  const container = await openMeetingTab(testContext, "AI Summary", outdatedHit, () => response);
  assert.doesNotMatch(container.textContent, /Indexed claim|Indexed excerpt|No summary yet/);
  await act(async () => pending.resolve({ ok: false, status: 503, json: async () => ({ detail: "Unavailable" }) }));
  assert.doesNotMatch(container.textContent, /Indexed claim|Indexed excerpt|No summary yet/);
  response = jsonResponse({ summary: "Saved meeting brief" });
  await act(async () => findButton(container, "Retry status").click());
  assert.match(container.textContent, /Saved meeting brief/);
});

test("a late status read cannot restore an earlier summary after re-extraction", async testContext => {
  const earlier = createDeferred();
  let status = earlier.promise;
  const container = await openMeetingTab(testContext, "Full Text", outdatedHit, url => {
    if (url.startsWith("/api/extract/")) return jsonResponse({ status: "cached" });
    return status;
  });
  status = jsonResponse({ summary: "Replacement text" });
  await act(async () => findButton(container, "Re-extract text").click());
  await act(async () => findButton(container, "AI Summary").click());
  await act(async () => earlier.resolve(jsonResponse({ summary: "Old text" })));
  assert.match(container.textContent, /Replacement text/);
  assert.doesNotMatch(container.textContent, /Old text|Indexed claim/);
});

test("a legacy status cannot make a stale search summary current", async testContext => {
  const container = await openMeetingTab(testContext, "AI Summary", { ...outdatedHit, summary_is_stale: true },
    () => jsonResponse({ has_summary: true, summary_is_stale: false }));
  assert.doesNotMatch(container.textContent, /Indexed claim|Indexed excerpt|Saved summary/);
  assert.match(container.textContent, /out of date|unavailable/i);
});

for (const [name, response] of [
  ["unreadable", { ok: true, status: 200, json: async () => { throw new SyntaxError("Invalid JSON"); } }],
  ["empty", jsonResponse({})],
  ["unrelated", jsonResponse({ note: "unavailable" })],
  ["invalid stale flag", jsonResponse({ summary_is_stale: "no" })],
  ["invalid presence flag", jsonResponse({ has_summary: "true", summary_is_stale: false })],
  ["wrong record", jsonResponse({ catalog_id: 43, summary: "Other meeting" })],
  ["invalid text", jsonResponse({ summary: ["Other meeting"] })],
]) {
  test(name + " status must not expose a summary from the search index", async testContext => {
    const container = await openMeetingTab(testContext, "AI Summary", outdatedHit, () => response);
    assert.doesNotMatch(container.textContent, /Indexed claim|Indexed excerpt|Other meeting|Saved summary/);
    assert.ok(findButton(container, "Retry status"));
  });
}

for (const queued of [false, true]) {
  test((queued ? "queued" : "immediate") + " regeneration retires indexed text even if the status refresh fails", async testContext => {
    const pending = createDeferred();
    let status = jsonResponse({ summary_is_stale: false });
    const completed = { status: "cached", summary: "Unconfirmed reply" };
    const container = await openMeetingTab(testContext, "AI Summary", outdatedHit, url => {
      if (url.startsWith("/api/summarize/")) return jsonResponse(queued ? { task_id: "summary" } : completed);
      if (url.includes("/tasks/summary")) return jsonResponse({ status: "complete", result: completed });
      return status;
    });
    assert.match(container.textContent, /Indexed claim/);
    status = pending.promise;
    await act(async () => findButton(container, "Regenerate summary").click());
    assert.doesNotMatch(container.textContent, /Indexed claim|Indexed excerpt|Unconfirmed reply/);
    await act(async () => pending.resolve({ ok: false, status: 503 }));
    assert.ok(findButton(container, "Retry status"));
    assert.doesNotMatch(container.textContent, /Indexed claim|Indexed excerpt|Unconfirmed reply/);
    status = jsonResponse({ summary: "New confirmed text" });
    await act(async () => findButton(container, "Retry status").click());
    assert.match(container.textContent, /New confirmed text/);
  });

  test((queued ? "queued" : "immediate") + " blocked regeneration explains why the saved summary remains", async testContext => {
    const blocked = { status: "blocked_ungrounded", reason: "Not supported by this document." };
    const container = await openMeetingTab(testContext, "AI Summary", outdatedHit, url => {
      if (url.startsWith("/api/summarize/")) return jsonResponse(queued ? { task_id: "summary" } : blocked);
      if (url.includes("/tasks/summary")) return jsonResponse({ status: "complete", result: blocked });
      return jsonResponse({ summary: "Original text" });
    });
    await act(async () => findButton(container, "Regenerate summary").click());
    assert.match(container.textContent, /Original text/);
    assert.match(container.textContent, /Not supported by this document/);
    assert.doesNotMatch(container.textContent, /Indexed claim|Indexed excerpt/);
  });
}

test("after regeneration a status without text cannot confirm the old index entry", async testContext => {
  const container = await openMeetingTab(testContext, "AI Summary", outdatedHit, url =>
    url.startsWith("/api/summarize/") ? jsonResponse({ status: "cached", summary: "Unconfirmed reply" })
      : jsonResponse({ has_summary: true, summary_is_stale: false }));
  await act(async () => findButton(container, "Regenerate summary").click());
  assert.match(container.textContent, /Summary unavailable/);
  assert.ok(findButton(container, "Retry status"));
  assert.doesNotMatch(container.textContent, /Indexed claim|Indexed excerpt|Unconfirmed reply|No summary yet/);
});

test("checking a regenerated summary does not discard the saved agenda status", async testContext => {
  const pending = createDeferred();
  let status = jsonResponse({ summary_is_stale: false, agenda_is_empty: true });
  const container = await openMeetingTab(testContext, "AI Summary", { ...outdatedHit, agenda_items: [] }, url =>
    url.startsWith("/api/summarize/") ? jsonResponse({ status: "cached", summary: "Unconfirmed reply" }) : status);
  status = pending.promise;
  await act(async () => findButton(container, "Regenerate summary").click());
  await act(async () => findButton(container, "Structured Agenda").click());
  assert.match(container.textContent, /No agenda items were found/);
  await act(async () => pending.resolve(jsonResponse({ summary: "New saved text", agenda_is_empty: true })));
});

test("an unconfirmed task reply cannot replace a saved brief when its status refresh fails", async testContext => {
  let status = jsonResponse({ summary: "Confirmed brief" });
  const container = await openMeetingTab(testContext, "AI Summary", outdatedHit, url =>
    url.startsWith("/api/summarize/") ? jsonResponse({ status: "stale", summary: "Obsolete task text" }) : status);
  status = { ok: false, status: 503, json: async () => ({ detail: "Cannot refresh status" }) };
  await act(async () => findButton(container, "Regenerate summary").click());
  assert.match(container.textContent, /Confirmed brief/);
  assert.match(container.textContent, /Retry status/);
  assert.doesNotMatch(container.textContent, /Obsolete task text|Indexed claim/);
});

test("saved headings are context; business keeps its outcome, vote source and known counts", async testContext => {
  const agenda_items = [
    { title: "NEW BUSINESS", description: "Legistar agenda item", meeting_context: true },
    { title: "Fund parks", result: "Passed", votes: { source: "manual", yes_count: 5, no_count: 0 } },
    { title: "Buy land", result: "Failed", votes: { source: "legistar", abstain_count: 1, absent_count: 0 } },
    { title: "Transit plan", votes: { source: "llm_extracted", no_count: -1, yes_count: "7" } },
    { title: "Budget", votes: [{ member: "Unverified person", vote: "yes" }] },
    { title: "Road repairs", result: "Continued", votes: { source: "unrecognized" } },
  ].map(row => ({ ...row, classification: "Agenda Item", source: "catalog_agenda_items" }));
  const container = await openMeetingTab(testContext, "Structured Agenda", { agenda_items }, () => jsonResponse({}));
  const rows = Array.from(container.querySelectorAll("h5"), heading => heading.closest(".group\\/item").textContent);
  assert.equal(rows.length, agenda_items.length);
  assert.match(rows[0], /NEW BUSINESS/);
  assert.match(rows[0], /Meeting context/);
  assert.doesNotMatch(rows[0], /agenda item|Outcome:|Vote source:/i);
  assert.match(rows[1], /Outcome: Passed.*Vote source: Manual entry.*Yes: 5.*No: 0/s);
  assert.doesNotMatch(rows[1], /Abstain:|Absent:/);
  assert.match(rows[2], /Outcome: Failed.*Vote source: Legistar.*Abstain: 1.*Absent: 0/s);
  assert.match(rows[3], /Vote source: AI-extracted/);
  assert.doesNotMatch(rows[3], /Outcome:|Yes:|No:/);
  assert.match(rows[4], /Vote source: Unknown.*1 vote entry/s);
  assert.doesNotMatch(rows[4], /Unverified person/);
  assert.match(rows[5], /Outcome: Continued.*Vote source: Unknown/s);
  assert.match(container.textContent, /missing vote details.+do not mean.+no vote/i);
});

test("headings alone do not imply that there was no business", async testContext => {
  const agenda_items = [{ title: "ROLL CALL", description: "eAgenda section 2", meeting_context: true, source: "catalog_agenda_items" }];
  const container = await openMeetingTab(testContext, "Structured Agenda", { agenda_items }, () => jsonResponse({}));
  assert.match(container.textContent, /Only meeting context.+Full Text/s);
  assert.match(container.textContent, /eAgenda section 2/);
  assert.doesNotMatch(container.textContent, /No items found|Not generated yet/);
});

for (const response of [{}, { catalog_id: 43, items: [{ title: "Wrong agenda" }] }]) {
  test("rejects " + (response.items ? "another meeting's" : "an unreadable") + " saved agenda", async testContext => {
    const container = await openMeetingTab(testContext, "Structured Agenda", {}, url =>
      jsonResponse(url.endsWith("/derived_status") ? { summary: null, agenda_is_empty: true } : response));
    assert.match(container.textContent, /Agenda items unavailable/);
    assert.doesNotMatch(container.textContent, /No agenda items were found|Wrong agenda/);
    assert.ok(findButton(container, "Retry loading agenda"));
  });
}

test("a search hit without row evidence is an agenda entry, not proof of business", testContext => {
  const ResultCard = compileResultCard(testContext);
  const hit = { ...TEST_MEETING_HIT, result_type: "agenda_item", title: "NEW BUSINESS",
    classification: "Agenda Item", description: "Legistar agenda item" };
  const markup = renderToStaticMarkup(React.createElement(ResultCard, { hit }));
  assert.match(markup, /Agenda entry/);
  assert.doesNotMatch(markup, /Agenda Item/i);
});

test("pending summary task displays processing and disables generation", async testContext => {
  const ResultCard = compileResultCard(testContext);
  const { restoreDom } = installDom();
  testContext.mock.method(globalThis, "fetch", async requestUrl => {
    const url = String(requestUrl);
    if (url.startsWith("/api/summarize/")) return jsonResponse({ task_id: "pending-summary" });
    if (url.includes("/tasks/")) return jsonResponse({ status: "pending" });
    if (url.includes("derived_status")) return jsonResponse({ summary_not_generated_yet: true });
    return jsonResponse({ content: "Synthetic source" });
  });
  const container = document.getElementById("root");
  const root = createRoot(container);
  testContext.after(async () => { await act(async () => root.unmount()); restoreDom(); });
  await act(async () => root.render(React.createElement(ResultCard, { hit: TEST_MEETING_HIT })));
  await act(async () => { container.querySelector('button[title="Expand Document Text"]').click(); await flushAsyncWork(); });
  await act(async () => findButton(container, "AI Summary").click());
  await act(async () => { findButton(container, "Generate Local Summary").click(); await flushAsyncWork(); });
  assert.match(container.textContent, /Reading/);
  assert.equal(findButton(container, "Reading...").disabled, true);
});

test("missing sample summary explains that generation is unavailable", async testContext => {
  const previousDemoMode = process.env.NEXT_PUBLIC_DEMO_MODE;
  process.env.NEXT_PUBLIC_DEMO_MODE = "true";
  const ResultCard = compileResultCard(testContext);
  if (previousDemoMode === undefined) delete process.env.NEXT_PUBLIC_DEMO_MODE;
  else process.env.NEXT_PUBLIC_DEMO_MODE = previousDemoMode;
  const { restoreDom } = installDom();
  testContext.mock.method(globalThis, "fetch", async requestUrl => {
    assert.match(String(requestUrl), /^\.\/demo\//);
    return jsonResponse(String(requestUrl).includes("derived_status")
      ? { summary_not_generated_yet: true } : { content: "" });
  });
  const container = document.getElementById("root");
  const root = createRoot(container);
  testContext.after(async () => { await act(async () => root.unmount()); restoreDom(); });
  await act(async () => root.render(React.createElement(ResultCard, { hit: TEST_MEETING_HIT })));
  await act(async () => { container.querySelector('button[title="Expand Document Text"]').click(); await flushAsyncWork(); });
  await act(async () => findButton(container, "AI Summary").click());
  assert.match(container.textContent, /Missing summary is intentional in this sample/);
  assert.equal(findButton(container, "Generate Local Summary").disabled, true);
  assert.equal(container.querySelector('a[title="Open source document"]'), null);
});

test("unmount before enqueue completes cannot start polling", async testContext => {
  const ResultCard = compileResultCard(testContext);
  const { restoreDom } = installDom();
  const enqueue = createDeferred();
  const unexpectedRequests = [];
  testContext.mock.method(globalThis, "fetch", async requestUrl => {
    const url = String(requestUrl);
    if (url.startsWith("/api/summarize/")) return enqueue.promise;
    if (url.includes("derived_status")) return jsonResponse({ has_content: true, has_summary: true });
    if (url.includes("/content")) return jsonResponse({ content: "Synthetic source" });
    unexpectedRequests.push(url);
    return jsonResponse({ status: "complete", result: {} });
  });
  const container = document.getElementById("root");
  const root = createRoot(container);
  testContext.after(restoreDom);
  await act(async () => root.render(React.createElement(ResultCard, { hit: { ...TEST_MEETING_HIT, summary: "Saved summary" } })));
  await act(async () => { container.querySelector('button[title="Expand Document Text"]').click(); await flushAsyncWork(); });
  await act(async () => findButton(container, "AI Summary").click());
  await act(async () => container.querySelector('button[title^="Regenerate the cached summary"]').click());
  await act(async () => root.unmount());
  await act(async () => { enqueue.resolve(jsonResponse({ task_id: "late-enqueue" })); await flushAsyncWork(); });
  assert.deepEqual(unexpectedRequests, []);
});

for (const [segmentationStatus, expectedLabel] of [[null, "not been segmented yet"], ["failed", "Segmentation failed"], ["empty", "No items found"], ["unknown", "Agenda status unknown"]]) {
  test(`empty agenda rows explain ${segmentationStatus ?? "unattempted"} state`, async testContext => {
    const ResultCard = compileResultCard(testContext);
    const { dom, restoreDom } = installDom();
    testContext.mock.method(globalThis, "fetch", async requestUrl => {
      if (String(requestUrl).includes("derived_status")) return jsonResponse({
        agenda_not_generated_yet: segmentationStatus === null,
        agenda_segmentation_status: segmentationStatus,
        agenda_is_empty: segmentationStatus === "empty",
      });
      return jsonResponse({ content: "Synthetic source text", items: [] });
    });
    const container = document.getElementById("root");
    const root = createRoot(container);
    testContext.after(async () => { await act(async () => root.unmount()); restoreDom(); });
    await act(async () => root.render(React.createElement(ResultCard, { hit: { ...TEST_MEETING_HIT, agenda_items: [] } })));
    await act(async () => { container.querySelector('button[title="Expand Document Text"]').click(); await flushAsyncWork(); });
    await act(async () => findButton(container, "Structured Agenda").click());
    assert.ok(container.textContent.includes(expectedLabel));
    if (segmentationStatus !== "empty") assert.doesNotMatch(container.textContent, /No agenda items were found/);
    dom.window.document.body.focus();
  });
}

test("a saved vote rules out the old empty badge even if the status refresh fails", async testContext => {
  let status = jsonResponse({ agenda_not_generated_yet: true });
  const container = await openMeetingTab(testContext, "Structured Agenda", { agenda_items: [] }, url => {
    if (url.endsWith("/derived_status")) return status;
    if (url.startsWith("/api/segment/")) return jsonResponse({ status: "cached" });
    return jsonResponse({ items: [{ title: "Bridge repairs", votes: { source: "manual" } }] });
  });
  assert.match(container.textContent, /Not generated yet/);
  status = { ok: false, status: 503, json: async () => ({ detail: "Cannot refresh status" }) };
  await act(async () => findButton(container, "Retry Segmentation").click());
  assert.match(container.textContent, /Bridge repairs.*Vote source: Manual entry/s);
  assert.ok(findButton(container, "Retry status"));
  assert.doesNotMatch(container.textContent, /Not generated yet/);
});

test("a late empty agenda cannot hide a saved vote after segmentation", async testContext => {
  const first = createDeferred();
  let agenda = first.promise;
  const container = await openMeetingTab(testContext, "Structured Agenda", {}, url => {
    if (url.endsWith("/agenda_items")) return agenda;
    if (url.startsWith("/api/segment/")) return jsonResponse({ status: "cached" });
    return jsonResponse({ agenda_segmentation_status: "complete", summary: null });
  });
  await act(async () => findButton(container, "Full Text").click());
  agenda = jsonResponse({ items: [] });
  await act(async () => findButton(container, "Structured Agenda").click());
  agenda = jsonResponse({ items: [{
    order: 1, title: "Bridge repairs", result: "Passed", votes: { source: "manual", absent_count: 2 },
  }] });
  await act(async () => findButton(container, "Retry Segmentation").click());
  const savedVote = /Bridge repairs.*Outcome: Passed.*Manual entry.*Absent: 2/s;
  assert.match(container.textContent, savedVote);
  await act(async () => first.resolve(jsonResponse({ items: [] })));
  assert.match(container.textContent, savedVote);
  assert.doesNotMatch(container.textContent, /Agenda status unknown/);
});

test("a late agenda failure cannot interrupt a newer read", async testContext => {
  const first = createDeferred();
  const latest = createDeferred();
  let agenda = first.promise;
  const container = await openMeetingTab(testContext, "Structured Agenda", {}, url =>
    url.endsWith("/agenda_items") ? agenda : jsonResponse({ summary: null }));
  await act(async () => findButton(container, "Full Text").click());
  agenda = latest.promise;
  await act(async () => findButton(container, "Structured Agenda").click());
  await act(async () => first.resolve({ ok: false, status: 503 }));
  assert.match(container.textContent, /Loading structured agenda/);
  assert.doesNotMatch(container.textContent, /Agenda items unavailable/);
  await act(async () => latest.resolve(jsonResponse({ items: [{ title: "Transit plan" }] })));
  assert.match(container.textContent, /Transit plan/);
  assert.doesNotMatch(container.textContent, /Loading structured agenda|Load agenda items/);
});

test("agenda read retry restores saved items without starting segmentation", async testContext => {
  const ResultCard = compileResultCard(testContext);
  const { restoreDom } = installDom();
  const savedAgendaResponse = createDeferred();
  const mutationRequests = [];
  let agendaReadFailed = false;
  testContext.mock.method(globalThis, "fetch", async (requestUrl, requestOptions = {}) => {
    const url = String(requestUrl);
    if (requestOptions.method && requestOptions.method !== "GET") mutationRequests.push(url);
    if (url.includes("derived_status")) return jsonResponse({ agenda_segmentation_status: "completed" });
    if (url.includes("agenda_items")) {
      if (!agendaReadFailed) {
        agendaReadFailed = true;
        return { ok: false, status: 503, statusText: "Service Unavailable", async json() { return {}; } };
      }
      return savedAgendaResponse.promise;
    }
    return jsonResponse({ content: "Synthetic source text" });
  });
  const container = document.getElementById("root");
  const root = createRoot(container);
  testContext.after(async () => { await act(async () => root.unmount()); restoreDom(); });
  await act(async () => root.render(React.createElement(ResultCard, { hit: TEST_MEETING_HIT })));
  await act(async () => { container.querySelector('button[title="Expand Document Text"]').click(); await flushAsyncWork(); });
  await act(async () => { findButton(container, "Structured Agenda").click(); await flushAsyncWork(); });
  assert.match(container.textContent, /Agenda items unavailable/);
  const retryRead = findButton(container, "Retry loading agenda");
  assert.ok(retryRead, "a failed read offers a read-only retry");
  assert.ok(!findButton(container, "Segment Agenda Items"), "a failed read does not offer segmentation");
  await act(async () => { retryRead.click(); await flushAsyncWork(); });
  assert.ok(!findButton(container, "Segment Agenda Items"), "a pending read retry does not offer segmentation");
  assert.equal(findButton(container, "Retry loading agenda")?.disabled, true);
  await act(async () => {
    savedAgendaResponse.resolve(jsonResponse({ items: [{ id: 7, title: "Approve park improvements", description: "Review the park proposal", source: "catalog_agenda_items" }] }));
    await flushAsyncWork();
  });
  assert.match(container.textContent, /Approve park improvements/);
  assert.doesNotMatch(container.textContent, /Agenda items unavailable/);
  assert.deepEqual(mutationRequests, []);
});

test("freshness is not factual verification and cached summary survives refresh failure", async testContext => {
  const ResultCard = compileResultCard(testContext);
  const { restoreDom } = installDom();
  testContext.mock.method(globalThis, "fetch", async requestUrl => {
    if (String(requestUrl).startsWith("/api/summarize/")) return { ok: false, status: 503, json: async () => ({ detail: "provider unavailable" }) };
    if (String(requestUrl).includes("derived_status")) return jsonResponse({ summary_is_stale: false });
    return jsonResponse({ content: "Synthetic source" });
  });
  const container = document.getElementById("root");
  const root = createRoot(container);
  testContext.after(async () => { await act(async () => root.unmount()); restoreDom(); });
  await act(async () => root.render(React.createElement(ResultCard, { hit: { ...TEST_MEETING_HIT, summary: "Saved synthetic summary" } })));
  await act(async () => { container.querySelector('button[title="Expand Document Text"]').click(); await flushAsyncWork(); });
  await act(async () => findButton(container, "AI Summary").click());
  assert.match(container.textContent, /Freshness unknown/);
  assert.doesNotMatch(container.textContent, /Grounded/);
  const regenerate = container.querySelector('button[title^="Regenerate the cached summary"]');
  await act(async () => { regenerate.click(); await flushAsyncWork(); });
  assert.match(container.textContent, /Saved synthetic summary/);
  assert.match(container.textContent, /provider unavailable/);
});

for (const [sourceUrl, emptyAgenda] of [
  ["https://example.org/agenda.pdf", false], ["https://example.org/agenda.html", false],
  ["https://example.org/cancellation.pdf", true],
]) {
  test(`agenda labels and source links stay honest for ${sourceUrl}`, async (testContext) => {
    const ResultCard = compileResultCard(testContext);
    const { dom, restoreDom } = installDom();
    const agendaItems = emptyAgenda ? [] : [{
      title: "Approve the street improvement contract", order: 1,
      page_number: 1, source: "catalog_agenda_items",
    }];
    testContext.mock.method(globalThis, "fetch", async (requestUrl) => {
      const url = String(requestUrl);
      if (url.includes("/derived_status")) return jsonResponse({
        agenda_segmentation_status: emptyAgenda ? "empty" : "complete", agenda_not_generated_yet: false,
        agenda_is_empty: emptyAgenda,
      });
      if (url.includes("/agenda_items")) return jsonResponse({ items: agendaItems });
      if (url.includes("/content")) return jsonResponse({ content: "Street improvement contract" });
      throw new Error(`Unexpected request: ${url}`);
    });
    const container = dom.window.document.getElementById("root");
    const root = createRoot(container);
    testContext.after(async () => {
      await act(async () => root.unmount());
      restoreDom();
    });
    await act(async () => root.render(React.createElement(ResultCard, {
      hit: { ...TEST_MEETING_HIT, url: sourceUrl, agenda_items: agendaItems },
    })));
    await act(async () => {
      container.querySelector('button[title="Expand Document Text"]').click();
      await flushAsyncWork();
    });
    await act(async () => findButton(container, "Structured Agenda").click());

    if (emptyAgenda) {
      assert.equal(container.querySelectorAll("h5").length, 0);
      assert.match(container.textContent, /No agenda items were found in this document\./);
      assert.doesNotMatch(container.textContent, /Not generated yet|The AI was unable/i);
    } else {
      assert.match(container.textContent, /Approve the street improvement contract/);
      assert.match(container.textContent, /Agenda items may be incomplete or inaccurate/);
    }
    assert.doesNotMatch(container.textContent, /Local AI|AI-generated content/i);
    assert.equal(container.querySelector('a[title="Open source document"]').href, sourceUrl);
    assert.equal(container.querySelectorAll('a[href*="#page="]').length, 0);
  });
}

for (const agendaScenario of agendaScenarios) {
  test(agendaScenario.name, { timeout: COMPONENT_INTERACTION_TIMEOUT_MS }, async (testContext) => {
    const ResultCard = compileResultCard(testContext);
    const { dom, restoreDom } = installDom();
    let segmented = false;
    testContext.mock.method(globalThis, "fetch", async (requestUrl) => {
      const url = String(requestUrl);
      if (url.includes("/derived_status")) {
        return jsonResponse({ agenda_not_generated_yet: !segmented });
      }
      if (url.includes("/catalog/42/content")) return jsonResponse({ content: "initial text" });
      if (url.startsWith("/api/segment/42")) {
        segmented = true;
        return jsonResponse(agendaScenario.cached
          ? { status: "cached", items: agendaScenario.taskItems } : { task_id: "task-agenda" });
      }
      if (url.includes("/tasks/task-agenda")) {
        return jsonResponse({ status: "complete", result: { items: agendaScenario.taskItems } });
      }
      if (url.includes("/catalog/42/agenda_items")) {
        return jsonResponse({ items: agendaScenario.refreshedItems });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const container = dom.window.document.getElementById("root");
    const root = createRoot(container);
    testContext.after(async () => {
      await act(async () => root.unmount());
      restoreDom();
    });
    await act(async () => root.render(React.createElement(ResultCard, {
      hit: { ...TEST_MEETING_HIT, agenda_items: [] },
    })));
    await act(async () => {
      container.querySelector('button[title="Expand Document Text"]').click();
      await flushAsyncWork();
    });
    await act(async () => findButton(container, "Structured Agenda").click());
    assert.match(container.textContent, /Not generated yet/);
    await act(async () => {
      findButton(container, "Retry Segmentation").click();
      await flushAsyncWork();
      await flushAsyncWork();
    });

    assert.match(container.textContent, new RegExp(agendaScenario.expectedTitle));
    assert.doesNotMatch(container.textContent, /Not generated yet/);
    if (agendaScenario.taskItems.length) assert.match(container.textContent, /Meeting context/);
    if (agendaScenario.refreshedItems[0].votes) assert.match(container.textContent, /Vote source: Manual entry.*Absent: 2/s);
  });
}
