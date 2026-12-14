// Risemend SEO check (AGY-08): a GitHub Action with no dependencies. It sends the pages
// of a deploy (and their production twins) to POST /inspect, writes a job summary,
// annotations and one pull request comment, and fails the step on regressions.
// Everything judged here comes from the API; this file only asks and reports.

export const MARKER = "<!-- risemend-seo-check -->";
export const MAX_PAGES = 20; // per request (the API's limit)
const FAIL_ON = ["critical", "high", "medium", "never"];
const MAX_RETRY_WAIT_S = 60;

/** @typedef {{url: string, baseline_url?: string}} PageIn */
/** @typedef {{kind: string, severity: string, message: string, check_id: string | null}} Change */
/** @typedef {{check_id: string, title: string, severity: string}} Issue */
/** @typedef {{url: string, baseline_url: string | null, verdict: string, changes: Change[], issues: Issue[], signals: {status_code: number | null, title: string | null}}} PageOut */
/** @typedef {{verdict: string, pages: PageOut[]}} Result */
/** @typedef {(url: string, init?: RequestInit) => Promise<Response>} Fetch */

const T = {
  en: {
    title: "Risemend SEO check",
    pass: "Passed",
    warn: "Warnings",
    fail: "Failed",
    page: "Page",
    result: "Result",
    findings: "What changed / what's wrong",
    none: "No regressions",
    compared: "compared with",
    issues: "issues on this page",
    summary: "{fail} failed, {warn} with warnings, {pass} passed · fails on {failOn} or worse",
    more: "and {n} more",
  },
  tr: {
    title: "Risemend SEO kontrolü",
    pass: "Geçti",
    warn: "Uyarı",
    fail: "Başarısız",
    page: "Sayfa",
    result: "Sonuç",
    findings: "Ne değişti / sorun ne",
    none: "Gerileme yok",
    compared: "karşılaştırılan",
    issues: "sayfada sorun",
    summary:
      "{fail} başarısız, {warn} uyarılı, {pass} geçti · {failOn} ve üstünde başarısız sayılır",
    more: "ve {n} tane daha",
  },
};
const ICON = { pass: "✅", warn: "⚠️", fail: "❌" };
const SEV_ICON = { critical: "🔴", high: "🟠", medium: "🟡", low: "⚪", info: "ℹ️" };

/** @param {string} s @param {Record<string, string | number>} vars */
function fill(s, vars) {
  return s.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ""));
}

/** @param {Record<string, string | undefined>} env @param {string} name */
export function input(env, name) {
  return (env[`INPUT_${name.toUpperCase().replace(/ /g, "_")}`] ?? "").trim();
}

/** @param {string} raw */
function lines(raw) {
  return raw
    .split(/\r?\n|,/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** @param {string} base @param {string} path */
export function join(base, path) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(path) && !/^https?:\/\//i.test(path)) {
    throw new Error(`"${path}" is not a path or an http(s) URL.`);
  }
  if (/^https?:\/\//i.test(path)) {
    const u = new URL(path);
    return new URL(u.pathname + u.search, base.endsWith("/") ? base : `${base}/`).href;
  }
  return new URL(path.replace(/^\/?/, ""), base.endsWith("/") ? base : `${base}/`).href;
}

/** @param {Record<string, string | undefined>} env */
export function readInputs(env) {
  const apiKey = input(env, "api-key");
  if (!apiKey)
    throw new Error("The api-key input is required (a Risemend key with the inspect scope).");
  const failOn = input(env, "fail-on") || "critical";
  if (!FAIL_ON.includes(failOn)) throw new Error(`fail-on must be one of ${FAIL_ON.join(", ")}.`);
  const lang = input(env, "lang") === "tr" ? "tr" : "en";
  const preview = input(env, "preview-url");
  const baseline = input(env, "baseline-url");
  /** @type {PageIn[]} */
  const pages = [];
  if (preview) {
    for (const path of lines(input(env, "paths") || "/")) {
      const url = join(preview, path);
      pages.push(baseline ? { url, baseline_url: join(baseline, path) } : { url });
    }
  } else if (baseline) {
    throw new Error("baseline-url needs preview-url (the deploy to compare with it).");
  }
  for (const url of lines(input(env, "urls"))) pages.push({ url });
  if (!pages.length) throw new Error("Nothing to check: set preview-url (with paths) or urls.");
  return {
    apiKey,
    apiUrl: (input(env, "api-url") || "https://api.risemend.com/api/v1").replace(/\/+$/, ""),
    failOn,
    lang,
    pages,
    comment: input(env, "comment") !== "false",
    token: input(env, "github-token"),
  };
}

/** @template T @param {T[]} items @param {number} size @returns {T[][]} */
export function chunks(items, size) {
  /** @type {T[][]} */
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * @param {Fetch} fetch
 * @param {{apiUrl: string, apiKey: string, failOn: string, lang: string}} cfg
 * @param {PageIn[]} pages
 * @param {(s: number) => Promise<void>} sleep
 * @returns {Promise<Result>}
 */
export async function inspect(fetch, cfg, pages, sleep) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${cfg.apiUrl}/inspect`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": "risemend-github-action/1.0",
      },
      body: JSON.stringify({ pages, fail_on: cfg.failOn, lang: cfg.lang }),
    });
    if (res.ok) return /** @type {Result} */ (await res.json());
    /** @type {{error?: {code?: string, message?: string, details?: Record<string, unknown>}}} */
    let body = {};
    try {
      body = await res.json();
    } catch {
      /* not JSON */
    }
    const err = body.error ?? {};
    const retry = Number(res.headers.get("retry-after") ?? "0");
    if (
      res.status === 429 &&
      err.details?.limit === "per_minute" &&
      attempt < 2 &&
      retry <= MAX_RETRY_WAIT_S
    ) {
      await sleep(Math.max(1, retry));
      continue;
    }
    const hint =
      res.status === 401
        ? " Check the api-key secret."
        : res.status === 403
          ? " The key needs the `inspect` scope (Settings → API)."
          : res.status === 402
            ? " The Risemend plan doesn't include the API."
            : "";
    const what = err.details?.url ? ` (${err.details.field ?? "url"}: ${err.details.url})` : "";
    throw new Error(
      `Risemend API ${res.status} ${err.code ?? ""}: ${err.message ?? res.statusText}${what}.${hint}`,
    );
  }
}

/** @param {Result[]} results @param {string} failOn @returns {Result} */
export function merge(results, failOn) {
  const pages = results.flatMap((r) => r.pages);
  const order = ["fail", "warn", "pass"];
  const verdict = order.find((v) => pages.some((p) => p.verdict === v)) ?? "pass";
  return { verdict, pages, ...{ fail_on: failOn } };
}

/** @param {string} s */
function cell(s) {
  return s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

/** @param {Result} result @param {string} failOn @param {string} lang */
export function report(result, failOn, lang) {
  const t = T[lang === "tr" ? "tr" : "en"];
  const count = (/** @type {string} */ v) => result.pages.filter((p) => p.verdict === v).length;
  const head = `${MARKER}\n### ${ICON[/** @type {"pass"} */ (result.verdict)] ?? ""} ${t.title}: ${t[/** @type {"pass"} */ (result.verdict)] ?? result.verdict}\n\n`;
  const sum =
    fill(t.summary, { fail: count("fail"), warn: count("warn"), pass: count("pass"), failOn }) +
    "\n\n";
  const rows = result.pages.map((p) => {
    const items = p.baseline_url
      ? p.changes.map((c) => `${SEV_ICON[/** @type {"info"} */ (c.severity)] ?? ""} ${c.message}`)
      : [
          ...p.changes.map(
            (c) => `${SEV_ICON[/** @type {"info"} */ (c.severity)] ?? ""} ${c.message}`,
          ),
          ...p.issues
            .filter((i) => ["critical", "high", "medium"].includes(i.severity))
            .map((i) => `${SEV_ICON[/** @type {"info"} */ (i.severity)] ?? ""} ${i.title}`),
        ];
    const shown = items.slice(0, 6);
    if (items.length > shown.length) shown.push(fill(t.more, { n: items.length - shown.length }));
    const where = p.baseline_url ? `${p.url}<br><sub>${t.compared} ${p.baseline_url}</sub>` : p.url;
    const what = shown.length ? shown.map(cell).join("<br>") : t.none;
    return `| ${ICON[/** @type {"pass"} */ (p.verdict)] ?? ""} ${t[/** @type {"pass"} */ (p.verdict)] ?? p.verdict} | ${cell(where)} | ${what} |`;
  });
  return `${head}${sum}| ${t.result} | ${t.page} | ${t.findings} |\n|---|---|---|\n${rows.join("\n")}\n`;
}

/** @param {string} s */
function escapeData(s) {
  return s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/** @param {Result} result @returns {string[]} workflow commands, one per failing/warning page */
export function annotations(result) {
  return result.pages
    .filter((p) => p.verdict !== "pass")
    .map((p) => {
      const what = (
        p.changes.length ? p.changes.map((c) => c.message) : p.issues.map((i) => i.title)
      ).slice(0, 5);
      const level = p.verdict === "fail" ? "error" : "warning";
      return `::${level} title=SEO ${p.verdict}: ${escapeData(p.url).replace(/[:,]/g, " ")}::${escapeData(what.join("\n"))}`;
    });
}

/**
 * One comment per pull request, updated on every run.
 * @param {Fetch} fetch
 * @param {{api: string, repo: string, pr: number, token: string}} gh
 * @param {string} body
 */
export async function upsertComment(fetch, gh, body) {
  const headers = {
    Authorization: `Bearer ${gh.token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "risemend-github-action/1.0",
  };
  const base = `${gh.api}/repos/${gh.repo}/issues`;
  const list = await fetch(`${base}/${gh.pr}/comments?per_page=100`, { headers });
  if (!list.ok) throw new Error(`listing comments: ${list.status}`);
  /** @type {{id: number, body?: string}[]} */
  const comments = await list.json();
  const mine = comments.find((c) => (c.body ?? "").includes(MARKER));
  const res = mine
    ? await fetch(`${base}/comments/${mine.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ body }),
      })
    : await fetch(`${base}/${gh.pr}/comments`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body }),
      });
  if (!res.ok) throw new Error(`writing the comment: ${res.status}`);
  return mine ? "updated" : "created";
}

/**
 * @param {{
 *   env: Record<string, string | undefined>,
 *   fetch: Fetch,
 *   log: (line: string) => void,
 *   readFile: (path: string) => Promise<string>,
 *   appendFile: (path: string, data: string) => Promise<void>,
 *   sleep?: (s: number) => Promise<void>,
 * }} io
 * @returns {Promise<number>} the exit code
 */
export async function run(io) {
  const { env, log } = io;
  const sleep = io.sleep ?? ((s) => new Promise((r) => setTimeout(r, s * 1000)));
  let cfg;
  try {
    cfg = readInputs(env);
  } catch (e) {
    log(`::error::${escapeData(String(/** @type {Error} */ (e).message))}`);
    return 1;
  }
  log(`::add-mask::${cfg.apiKey}`);
  /** @type {Result} */
  let result;
  try {
    const parts = [];
    for (const batch of chunks(cfg.pages, MAX_PAGES))
      parts.push(await inspect(io.fetch, cfg, batch, sleep));
    result = merge(parts, cfg.failOn);
  } catch (e) {
    log(`::error::${escapeData(String(/** @type {Error} */ (e).message))}`);
    return 1;
  }
  const md = report(result, cfg.failOn, cfg.lang);
  for (const line of annotations(result)) log(line);
  if (env.GITHUB_STEP_SUMMARY) await io.appendFile(env.GITHUB_STEP_SUMMARY, md);
  else log(md);
  if (env.GITHUB_OUTPUT) {
    const n = (/** @type {string} */ v) => result.pages.filter((p) => p.verdict === v).length;
    await io.appendFile(
      env.GITHUB_OUTPUT,
      `verdict=${result.verdict}\nfailed=${n("fail")}\nwarned=${n("warn")}\n`,
    );
  }
  if (cfg.comment && cfg.token && env.GITHUB_EVENT_PATH && env.GITHUB_REPOSITORY) {
    try {
      const event = JSON.parse(await io.readFile(env.GITHUB_EVENT_PATH));
      const pr =
        event.pull_request?.number ?? (event.issue?.pull_request ? event.issue.number : undefined);
      if (pr) {
        const done = await upsertComment(
          io.fetch,
          {
            api: env.GITHUB_API_URL || "https://api.github.com",
            repo: env.GITHUB_REPOSITORY,
            pr,
            token: cfg.token,
          },
          md,
        );
        log(`Pull request comment ${done}.`);
      }
    } catch (e) {
      // Forks get a read-only token: the summary still has the report.
      log(
        `::warning::Could not comment on the pull request (${escapeData(String(/** @type {Error} */ (e).message))}). The job summary has the report.`,
      );
    }
  }
  log(`Risemend SEO check: ${result.verdict}`);
  return result.verdict === "fail" ? 1 : 0;
}
