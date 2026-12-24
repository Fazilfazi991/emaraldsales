import {
  addDays,
  businessDay,
  outcomes,
  orderStates,
  shopStatuses,
  summarizeDutyDays,
  type Actor,
} from "../src/shared.js";
import {createAdminView,roleLabel,type AdminState} from "./admin.js";
import { ScreenReads } from "./screen-reads.js";
import { createManagerView, type ManagerState } from "./manager.js";
import { request, getDemoControls } from "./transport.js";
const demo = getDemoControls();
type Row = Record<string, any>;
type List = { rows: Row[]; total: number; page: number; pageSize: number };
type Profile = { shop: Row; visits: Row[]; followups: Row[] };
type Filter = {
  forVisit?: boolean;
  q: string;
  person: string;
  area: string;
  areas?: string[];
  status: string;
  when: string;
  from: string;
  to: string;
  page: number;
};
const $ = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const h = (s: unknown) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
const button = (text: string, attr: string, primary = false) =>
  `<button type="button" class="button${primary ? " primary" : ""}" ${attr}>${text}</button>`;
const nav = [
  ["dashboard", "▦", "Dashboard"],
  ["shops", "⌂", "Shops"],
  ["visits", "◷", "Visits"],
  ["leads", "＋", "New shops"],
  ["team", "♙", "Team"],
];
let me: {
    actor: Actor;
    csrf: string;
    policies: { visit: string; duty: string };
  },
  meta: { team: Row[]; areas: string[] };
let view = "dashboard",
  selected: string | null = null,
  profile: Profile | null = null,
  dashboard: Row,
  duty: { sessions: Row[]; rests: Row[]; today?: Row } = { sessions: [], rests: [] };
let list: List = { rows: [], total: 0, page: 0, pageSize: 40 },
  filters: Filter = {
    q: "",
    person: "",
    area: "",
    status: "",
    when: "",
    from: "",
    to: "",
    page: 0,
  };
let formAction = "",
  formId = "",
  epoch = 0,
  submitting = false,
  serverDay = "",
  fetching = false;
let dutyPeriod = "today", dutyFrom = "", dutyTo = "";
const screenReads = new ScreenReads();
let reads = new AbortController();
let lastScreen = "";
const savedFilters = new Map<string, Filter>();
const savedScroll = new Map<string, number>();
const retryKeys = new Map<string, string>();
const checkinPayloads = new Map<string, unknown>();
let unconfirmed: { path: string; signature: string } | null = null;
let adminView:ReturnType<typeof createAdminView>|undefined;
let adminState:AdminState|undefined;
let managerView: ReturnType<typeof createManagerView> | undefined;
let managerState: ManagerState | undefined;
let collectionView: {dispose:()=>void}|undefined;
let filtersOpen = false;
let demoDayRefreshPending = false;
let retryOperation: { work: () => Promise<unknown>; message: string; continueAdding: boolean } | null = null;
let refreshAfterEntry = false;
let selectingAreas = false;
const areaIds = new Set<string>();
function stopAreaSelection() {
  selectingAreas = false;
  areaIds.clear();
}
class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
async function api(
  path: string,
  body?: unknown,
  mutation = false,
  signal?: AbortSignal,
): Promise<any> {
  const signature = JSON.stringify([path, body]);
  if (mutation && unconfirmed && unconfirmed.signature !== signature)
    throw new ApiError(409, "A previous save is unconfirmed. Use Retry save before starting another action.");
  if (body !== undefined) screenReads.clear();
  let key = retryKeys.get(signature);
  if (mutation && !key) {
    key = crypto.randomUUID();
    retryKeys.set(signature, key);
  }
  let response: Response;
  try {
    response = await request(path, {
      signal,
      method: body === undefined ? "GET" : "POST",
      credentials: "same-origin",
      headers: {
        ...(body !== undefined
          ? {
              "Content-Type": "application/json",
              "X-CSRF-Token": me?.csrf ?? "",
            }
          : {}),
        ...(mutation ? { "Idempotency-Key": key! } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    if (mutation) unconfirmed = { path, signature };
    throw new ApiError(
      0,
      mutation ? "Connection lost. Save is unconfirmed. Reconnect and use Retry save." : "Unable to load this information. Check your connection and try again.",
    );
  }
  let data: any;
  try { data = await response.json(); }
  catch {
    if (mutation) unconfirmed = { path, signature };
    throw new ApiError(0, mutation ? "Save is unconfirmed. Use Retry save when the connection returns." : "Unable to read the server response. Refresh to try again.");
  }
  if (!response.ok) {
    if (mutation) unconfirmed = response.status >= 500 ? { path, signature } : null;
    // Anonymous startup loads /me and metadata concurrently. Only an established
    // workspace has an expired session; a late anonymous 401 must not replace a
    // sign-in form while the person is entering credentials.
    if (response.status === 401 && path !== "/login" && me)
      loginScreen(
        "Your session expired. Sign in, then check the shop history before retrying.",
      );
    throw new ApiError(
      response.status,
      data.error?.message ?? "The server could not confirm the action.",
    );
  }
  if (body !== undefined) screenReads.clear();
  if (mutation) { retryKeys.delete(signature); unconfirmed = null; }
  return data;
}
function toast(message: string) {
  const node = document.createElement("div");
  node.className = "toast";
  node.textContent = message;
  $("toasts").append(node);
  setTimeout(() => node.remove(), 5000);
}
function showError(error: unknown) {
  const message =
    error instanceof Error ? error.message : "Unable to confirm the action.";
  const node = $("saveError");
  if (node) {
    node.textContent = message;
    node.hidden = false;
  } else toast(message);
}
const date = (s: unknown) =>
  s
    ? new Intl.DateTimeFormat("en-AE", {
        timeZone: "Asia/Dubai",
        day: "numeric",
        month: "short",
        year: "numeric",
      }).format(
        new Date(String(s).length === 10 ? `${s}T12:00:00+04:00` : String(s)),
      )
    : "—";
const time = (s: unknown) =>
  s
    ? new Intl.DateTimeFormat("en-AE", {
        timeZone: "Asia/Dubai",
        hour: "numeric",
        minute: "2-digit",
      }).format(new Date(String(s)))
    : "—";
const person = (id: string | null) =>
  id ? meta.team.find((p) => p.id === id)?.name ?? "Unavailable account" : "Unassigned";
const avatar = (id: string) =>
  `<span class="avatar" aria-hidden="true">${h(
    person(id)
      .split(" ")
      .map((p: string) => p[0])
      .slice(0, 2)
      .join(""),
  )}</span>`;
const personCell = (id: string) =>
  `<span class="person">${avatar(id)}<span>${h(person(id))}</span></span>`;
const badge = (text: unknown) =>
  `<span class="badge ${/not interested|overdue|cancelled/i.test(String(text)) ? "red" : /open|currently|pending|follow|rest|expected/i.test(String(text)) ? "amber" : "green"}">${h(text)}</span>`;
const panel = (title: string, caption: string, body: string, id = "") =>
  `<section class="panel"${id ? ` id="${h(id)}" tabindex="-1"` : ""}><div class="panel-head"><div><h2 class="panel-title">${title}</h2><p class="panel-caption">${caption}</p></div></div>${body}</section>`;
const heading = (
  kicker: string,
  title: string,
  subtitle: string,
  actions = "",
) =>
  `<div class="heading"><div><p class="eyebrow">${kicker}</p><h1>${h(title)}</h1><p class="subheading">${subtitle}</p></div><div class="actions">${actions}</div></div>`;
const shopLink = (id: string, name: unknown) =>
  `<button type="button" class="shop-link cell-title" data-shop="${h(id)}">${h(name)}</button>`;
const duration = (v: Row) =>
  v.checked_out_at
    ? `${Math.max(0, Math.round((+new Date(v.checked_out_at) - +new Date(v.checked_in_at)) / 60000))} min`
    : "In progress";
const fact = (label: string, value: unknown) =>
  `<div class="fact"><label>${label}</label><strong>${h(value ?? "—")}</strong></div>`;
const visitEnabled = () => me.policies.visit === "approved-v2";
const executive = () => me.actor.role === "executive";
const delivery = () => String(me.actor.role)==="delivery";
const dutyWorker = () => executive() || delivery();
const visibleNav = () => delivery() ? (demo ? [["dashboard","▦","My Deliveries"],["record-delivery","＋","Record Delivery"],["collections","▤","Today's Collections"]] : [["dashboard","▦","My duty"]]) : [...nav.map(item => !demo && item[0] === "shops" ? [item[0],item[1],"Customers"] : !demo && item[0] === "leads" ? [item[0],item[1],"Enquiries"] : item),...(!demo && me.actor.role==="admin" ? [["admin","♙","Admin"]] : []),...(demo&&supervisor()?[["collections","▤","Collections"]]:[])];
const supervisor = () => me.actor.role === "manager" || me.actor.role === "admin";
function shell() {
  $("application").innerHTML =
    `<div class="shell"><aside class="sidebar" aria-label="Main navigation"><div class="brand"><img class="brand-thumb" src="/brand.png" alt="Emerald Interlink"><div><b>EMERALD INTERLINK</b><span>Field Sales CRM</span></div></div><div class="workspace-label">FIELD WORKSPACE</div><nav class="nav" id="desktopNav"></nav><div class="sidebar-foot"><b>EMERALD INTERLINK TRADING L.L.C</b><br>Dubai, United Arab Emirates<div class="connection"><span class="dot"></span>Shared staff workspace</div><div>Online saves · UAE reporting time</div></div></aside><main class="main"><header class="topbar"><div class="crumb">Emerald Interlink / <b id="crumb">Dashboard</b></div><div class="top-actions"><span class="signed-in">${h(me.actor.name)} <small>${h(roleLabel(me.actor.role))}</small></span>${button("Duty", "data-duty")}${button("Sign out", "data-logout")}</div></header><div class="content" id="content" tabindex="-1"></div></main><nav class="mobile-nav" id="mobileNav" aria-label="Mobile navigation"></nav></div>`;
  if (!demo) document.querySelector(".sidebar-foot .connection")!.textContent="Secure team workspace";
  if (demo) {
    document.querySelector(".sidebar-foot")!.innerHTML = '<b>EMERALD INTERLINK TRADING L.L.C</b><br>Client review · Fictional records<div class="connection"><span class="dot"></span>Saved in this browser only</div><div>Changes do not sync between devices.</div>';
    document.querySelector<HTMLButtonElement>("[data-logout]")!.textContent = "Switch role";
    document.querySelector<HTMLButtonElement>("[data-duty]")!.textContent = "Duty history";
    const banner = document.createElement("div");
    banner.className = "demo-strip";
    banner.innerHTML = '<strong>DEMO — Sample Data</strong><span>This browser only · Use fictional details</span><button class="button small" type="button" data-demo-reset>Reset Demo Data</button>';
    $("application").prepend(banner);
  }
}
function loginScreen(message = "") {
  me = undefined as any;
  adminView?.dispose();adminView=undefined;
  reads.abort(); screenReads.clear();
  collectionView?.dispose();collectionView=undefined;
  managerView?.dispose();
  managerView = undefined;
  $("dialog").hasAttribute("open") &&
    ($("dialog") as HTMLDialogElement).close();
  if (demo) {
    $("application").innerHTML = `<main class="login-wrap"><section class="panel login-card"><img class="login-logo" src="/brand.png" alt="Emerald Interlink"><div class="panel-body"><p class="eyebrow">DEMO — Sample Data</p><h1>Choose your demo role</h1><p class="subheading">Explore Emerald with fictional shops and staff.</p><div class="demo-roles">${demo.profiles.map(p => button(`${h(p.role === "manager" ? "Manager" : p.role === "delivery" ? "Delivery Person" : "Sales Executive")} · ${h(p.name)}`, `data-demo-profile="${h(p.id)}"`, p.role === "executive")).join("")}</div><p class="help">Role selection is for demonstration, not secure sign-in. Changes stay in this browser and do not sync between devices. Use fictional information only.</p><p class="error" role="alert">${h(message)}</p>${button("Reset Demo Data", "data-demo-reset")}</div></section></main>`;
    return;
  }
  $("application").innerHTML =
    `<main class="login-wrap"><section class="panel login-card"><img class="login-logo" src="/brand.png" alt="Emerald Interlink"><div class="panel-body"><p class="eyebrow">Field Sales CRM</p><h1>Sign in to your workspace</h1><p class="subheading">Shared shop history. Attributable field visits.</p><form id="loginForm"><label for="email">Email</label><input class="input" id="email" type="email" autocomplete="username" required><label for="password">Password</label><input class="input" id="password" type="password" autocomplete="current-password" required><p class="error" id="loginError" role="alert">${h(message)}</p><button class="button primary" type="submit">Sign in</button></form><p class="help">Contact your administrator if you need help signing in.</p></div></section></main>`;
  $("loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const submit = $("loginForm").querySelector("button")!;
    submit.disabled = true;
    try {
      await api("/login", {
        email: ($("email") as HTMLInputElement).value,
        password: ($("password") as HTMLInputElement).value,
      });
      resetWorkspace();
      await bootstrap();
    } catch (error) {
      $("loginError").textContent =
        error instanceof Error ? error.message : "Sign-in failed.";
    } finally {
      submit.disabled = false;
    }
  });
}
function resetWorkspace() {
  stopAreaSelection();
  refreshAfterEntry = false;
  reads.abort(); screenReads.clear(); savedFilters.clear(); savedScroll.clear(); lastScreen="";
  adminState=undefined;adminView?.dispose();adminView=undefined;
  managerState=undefined;
  managerView?.dispose();
  managerView = undefined;
  retryKeys.clear();
  checkinPayloads.clear();
  unconfirmed = null;
  retryOperation = null;
  dashboard = undefined as any;
  profile = null;
  selected = null;
  view = "dashboard";
  duty = { sessions: [], rests: [] };
  dutyPeriod = "today"; dutyFrom = ""; dutyTo = "";
  filters = { q: "", person: "", area: "", status: "", when: "", from: "", to: "", page: 0 };
  epoch++;
}
async function bootstrap() {
  const [session,metadata]=await Promise.all([api("/me"),api("/metadata")]);
  me = session;
  screenReads.setScope(`${me.actor.organizationId}:${me.actor.id}:${me.csrf}`);
  meta = metadata;
  if(me.actor.role==="admin"&&!demo)view="admin";
  shell();
  await render();
}
function table(headers: string[], rows: string) {
  return `<div class="table-wrap mobile-cards"><table><thead><tr>${headers.map((x) => `<th>${x}</th>`).join("")}</tr></thead><tbody>${rows || `<tr><td colspan="${headers.length}" class="empty">No records match this view.</td></tr>`}</tbody></table></div>`;
}
const cell = (label: string, body: string) =>
  `<td data-label="${label}">${body}</td>`;
function visitRows(rows: Row[]) {
  return table(
    [
      "DATE",
      "SALES EXECUTIVE",
      "SHOP / AREA",
      "CHECK IN",
      "CHECK OUT",
      "DURATION",
      "VISIT STATUS",
    ],
    rows
      .map(
        (v) =>
          `<tr>${cell("DATE", date(v.checked_in_at))}${cell("SALES EXECUTIVE", personCell(v.visitor_id))}${cell("SHOP / AREA", shopLink(v.shop_id, v.shop_name) + `<span class="cell-sub">${h(v.area)}</span>`)}${cell("CHECK IN", time(v.checked_in_at))}${cell("CHECK OUT", time(v.checked_out_at))}${cell("DURATION", duration(v))}${cell("VISIT STATUS", badge(v.outcome ?? "Currently Visiting"))}</tr>`,
      )
      .join(""),
  );
}
function teamCards() {
  return dashboard.team
    .map(
      (m: Row) =>
        `<button type="button" class="team-card history-card" data-person="${h(m.id)}"><div class="team-top">${avatar(m.id)}<span><strong>${h(m.name)}</strong><small>${m.completed} completed · ${m.active} active</small></span></div><div class="team-stats"><div class="team-stat"><b>${m.completed}</b><span>Completed today</span></div><div class="team-stat"><b>${m.week}</b><span>Last seven days</span></div><div class="team-stat"><b>${m.leads}</b><span>New leads</span></div></div><small>${m.pending} follow-ups pending · View history →</small></button>`,
    )
    .join("");
}
function renderDashboard() {
  if (executive()) return executiveDashboard();
  const m = dashboard.metrics,
    kpis = [
      ["Sales Executives", m.executives, "Field team"],
      [
        "Shop Visits Today",
        m.today,
        `${dashboard.active.length} open across all days`,
      ],
      ["Completed", m.completed, "Visits started today"],
      ["New Shops Added", m.new_shops, "New discoveries today"],
      ["Follow-ups Pending", m.pending, "Pending items, not unique shops"],
    ];
  const follows =
    dashboard.followups
      .map(
        (f: Row) =>
          `<div class="follow-row"><div class="left">${shopLink(f.shop_id, f.shop_name)}<span>${h(f.owner_name)} · ${date(f.due_date)}</span></div>${badge(f.due_date < m.day ? "Overdue" : f.due_date === m.day ? "Due today" : "Scheduled")}</div>`,
      )
      .join("") ||
    '<div class="empty">No follow-ups due in the next three days.</div>';
  const active =
    dashboard.active
      .map(
        (v: Row) =>
          `<div class="activity-row">${avatar(v.visitor_id)}<div class="activity-copy">${shopLink(v.shop_id, v.shop_name)}<p>${h(v.visitor_name)} · ${date(v.checked_in_at)} ${time(v.checked_in_at)}</p></div>${badge("Open")}</div>`,
      )
      .join("") || '<div class="empty">All field visits are checked out.</div>';
  return `${heading(executive() ? "Field workspace" : "Sales Manager overview", "Today’s field activity", `${date(m.day)} · Asia/Dubai · refreshed ${time(m.server_time)}`, button("Refresh", "data-refresh") + button("View all visits →", 'data-view="visits"'))}${executive() ? dutyCard() : ""}<section class="kpis">${kpis.map(([label, value, foot], i) => `<article class="kpi"><div class="kpi-top"><span>${label}</span><span class="kpi-icon">${["♙", "⌖", "✓", "＋", "◷"][i]}</span></div><div class="kpi-value">${value}</div><div class="kpi-foot">${foot}</div></article>`).join("")}</section><div class="layout-main"><div class="stack">${panel("Today’s visits", `${m.today} recorded today`, visitRows(dashboard.today.rows))}${panel("Sales team progress", "Derived from recorded activity", `<div class="panel-body team-grid">${teamCards()}</div>`)}${panel("Currently in the field", "Open visits, including earlier days", `<div class="panel-body">${active}</div>`)}</div><aside class="stack">${panel("Follow-ups due", "Three days ahead, including overdue items", `<div class="panel-body">${follows}</div>`)}${panel("New shops this week", "Recent field discoveries", `<div class="panel-body">${dashboard.recent.map((s: Row) => `<div class="follow-row"><div>${shopLink(s.id, s.name)}<span>${h(s.area)} · ${date(s.created_at)}</span></div>${badge(s.status)}</div>`).join("") || '<div class="empty">No new shops this week.</div>'}</div>`)}<div class="notice">Every recorded visit stays in the shop’s shared history so the next executive can pick up where the last visit left off.</div></aside></div>`;
}
function executiveDashboard() {
  const active = dashboard.active.find((v: Row) => v.visitor_id === me.actor.id);
  const today = dashboard.today.rows.filter((v: Row) => v.visitor_id === me.actor.id);
  const due = dashboard.followups.filter((f: Row) => f.owner_id === me.actor.id);
  const follows = due.map((f: Row) => `<div class="follow-row"><div class="left">${shopLink(f.shop_id, f.shop_name)}<span>${date(f.due_date)}</span></div>${badge(f.due_date < serverDay ? "Overdue" : f.due_date === serverDay ? "Due today" : "Scheduled")}</div>`).join("");
  return `${heading("Field workspace", "Your working day", date(serverDay), button("Refresh", "data-refresh"))}${dutyCard()}${panel(active ? "Your visit in progress" : "Ready for your next visit?", active ? "Open the shop to finish and save your visit." : "Search for a shop, review its history, then check in.", `<div class="panel-body daily-next">${active ? `<div><strong>${h(active.shop_name)}</strong><p class="subheading">Checked in ${date(active.checked_in_at)} at ${time(active.checked_in_at)}</p></div>${button("Open visit · Check out", `data-shop="${h(active.shop_id)}"`, true)}` : button("Search shops", 'data-view="shops" data-visit-search', true)}</div>`)}<div class="layout-main section"><div class="stack">${panel("Your visits today", `${today.length} recorded · ${today.filter((v: Row) => v.checked_out_at).length} completed`, visitRows(today))}</div><aside>${panel("Your follow-ups due", "Overdue and next three days · Open a shop to update", `<div class="panel-body">${follows || '<p class="empty">No follow-ups due. Add an optional follow-up date when completing a visit.</p>'}</div>`)}</aside></div>`;
}
function options(values: [string, string][], selected: string) {
  return values
    .map(
      ([value, label]) =>
        `<option value="${h(value)}" ${selected === value ? "selected" : ""}>${h(label)}</option>`,
    )
    .join("");
}
function toolbar(visits = false) {
  const count = [filters.person, filters.areas?.length || filters.area, filters.status, filters.when, filters.from, filters.to].filter(Boolean).length;
  const range = visits
    ? filters.when === "custom" ? `<div class="date-range-fields"><label class="form-field">From<input class="input" type="date" data-range-date="from" value="${h(filters.from)}"></label><label class="form-field">To<input class="input" type="date" data-range-date="to" value="${h(filters.to)}"></label></div>` : ""
    : `<div class="date-range-fields"><label class="form-field">Added from<input class="input" type="date" data-range-date="from" value="${h(filters.from)}"></label><label class="form-field">Added to<input class="input" type="date" data-range-date="to" value="${h(filters.to)}"></label></div>`;
  const multiple = !demo && !visits && view === "shops" && !visitSearch();
  const areaPicker = multiple ? `<details><summary>Areas (${filters.areas?.length || "all"})</summary><div style="max-height:16rem;overflow:auto">${meta.areas.map(a=>`<label style="display:block;padding:.35rem"><input type="checkbox" data-customer-area="${h(a)}" ${filters.areas?.includes(a) ? "checked" : ""}> ${h(a)}</label>`).join("")}</div>${button("Apply areas","data-apply-customer-areas")}</details>` : `<select class="select" aria-label="Filter by area" data-filter="area">${options([["", "All areas"], ...meta.areas.map((a) => [a, a] as [string, string])], filters.area)}</select>`;
  const files = !demo && supervisor() && (visits || multiple) ? `<div class="actions">${button("Download Excel",'data-list-export="xlsx"')}${button("Download PDF",'data-list-export="pdf"')}${multiple ? button("Excel template","data-customer-template")+button("Import Excel","data-customer-import")+'<input type="file" id="customerWorkbook" accept=".xlsx" hidden>' : ""}</div>` : "";
  return `${files}<div class="toolbar"><label class="search"><span class="search-icon">⌕</span><input class="input" id="search" placeholder="${visits ? "Search shop, executive or notes…" : "Search shop, mobile, contact or area…"}" aria-label="${visits ? "Search visits" : "Search shops"}" value="${h(filters.q)}"></label><details class="filter-options" ${filtersOpen ? "open" : ""}><summary>${count ? `Filters · ${count} active` : "More filters"}</summary><div class="filter-fields"><select class="select" aria-label="Filter by sales executive" data-filter="person">${options([["", "All executives"], ...meta.team.filter((m) => m.role === "executive").map((m) => [m.id, m.name] as [string, string])], filters.person)}</select>${areaPicker}<select class="select" aria-label="Filter by status" data-filter="status">${options([["", "All statuses"], ...(visits ? [...outcomes, "Currently Visiting"] : shopStatuses).map((a) => [a, a] as [string, string])], filters.status)}</select><select class="select" aria-label="${visits ? "Filter visits by date" : "Filter customers and enquiries by visit status"}" data-filter="when">${options(
    visits
      ? [
          ["", "All dates"],
          ["today", "Today"],
          ["yesterday", "Yesterday"],
          ["week", "Last seven days"],
          ["month", "This month"],
          ["custom", "Custom date range…"],
        ]
      : [
          ["", "Visit / follow-up"],
          ["visited", "Visited"],
          ["never", "Never visited"],
          ["due", "Follow-up set"],
        ],
    filters.when,
  )}</select>${range}</div></details>${count || filters.q ? button("Clear filters", "data-clear-filters") : ""}<span class="results">${list.total} ${visits ? "visits" : view === "leads" ? "leads" : "shops"}</span></div>`;
}
function pages() {
  return `<div class="pagination">${button("← Previous", `data-page="${list.page - 1}" ${list.page === 0 ? "disabled" : ""}`)}<span>Page ${list.page + 1} of ${Math.max(1, Math.ceil(list.total / list.pageSize))}</span>${button("Next →", `data-page="${list.page + 1}" ${(list.page + 1) * list.pageSize >= list.total ? "disabled" : ""}`)}</div>`;
}
// Keep ordinary browsing customer-only. A visit can also be at an assigned enquiry.
function visitSearch() {
  return !demo && executive() && view === "shops" &&
    (filters.forVisit || filters.q.trim() !== "" || filters.when === "visited" ||
      (filters.status !== "" && filters.status !== "Customer"));
}
function areaCheckbox(row: Row) {
  return selectingAreas && !demo && supervisor()
    ? `<input type="checkbox" class="area-check" data-area-id="${h(row.id)}" aria-label="Select ${h(row.name)}" ${areaIds.has(row.id) ? "checked" : ""}>`
    : "";
}
function areaActions() {
  if (demo || !supervisor()) return "";
  if (!selectingAreas) return '<div class="area-tools">'+
    button("Edit Area Names","data-area-names")+
    button("Bulk Edit Area","data-area-start")+"</div>";
  return `<div class="area-tools">
    <strong role="status" id="areaCount">${areaIds.size} selected</strong>
    ${button("Select All on Current Page","data-area-all")}
    ${button("Clear Selection","data-area-clear")}
    ${button("Change selected", 'data-area-mode="selected" '+(areaIds.size ? "" : "disabled"),true)}
    ${button("Rename an area", 'data-area-mode="rename"')}
    ${button("Cancel","data-area-exit")}
    <small>Selections carry across pages. Changing filters clears them.</small>
  </div>`;
}
function syncAreaSelection() {
  document.querySelectorAll<HTMLInputElement>("[data-area-id]").forEach(box => {
    box.checked = areaIds.has(box.dataset.areaId!);
  });
  if ($("areaCount")) $("areaCount").textContent = areaIds.size+" selected";
  const change = document.querySelector<HTMLButtonElement>('[data-area-mode="selected"]');
  if (change) change.disabled = !areaIds.size;
}
// Never select rows left on screen while a different page or filter is loading.
function lockAreaRows() {
  if (!selectingAreas) return;
  document.querySelectorAll<HTMLInputElement | HTMLButtonElement>(
    "[data-area-id],[data-area-all],[data-area-mode]"
  ).forEach(control => control.disabled = true);
}
function areaForm(rename: boolean) {
  formAction = "area-preview";
  const scope = view === "shops" ? "customer" : "lead";
  const fields = rename
    ? field("oldArea","Existing Area","select",true,"",[["","Select existing area"],...meta.areas.filter(Boolean).map((a):[string,string]=>[a,a])]) +
      field("scope","Update","select",true,scope,[["customer","Customers"],["lead","Enquiries"],["both","Both"]])
    : "";
  dialog("Bulk Edit Area", rename ? "Update every exact match, regardless of list filters." : areaIds.size+" selected records",
    '<div class="form-grid">'+fields+field("area","New Area","text",true)+'</div><div id="areaPreview" aria-live="polite"></div>',
    submit("Preview changes"));
}
function editAreaNames() {
  formAction = "area-preview";
  const fields = meta.areas.filter(Boolean).map((area,index) =>
    `<label class="area-name-row"><span>${h(area)}</span><input class="input" data-original-area="${h(area)}"
      aria-label="New name for ${h(area)}" name="rename-${index}" maxlength="100" placeholder="New name"></label>`);
  dialog("Edit Area Names","Enter new names only where needed. Each change applies to every matching record in the chosen lists.",
    field("scope","Update","select",true,"both",[["both","Customers and Enquiries"],["customer","Customers only"],["lead","Enquiries only"]]) +
    '<label class="area-search">Find an area<input type="search" class="input" data-find-area placeholder="Search area names"></label>'+
    '<div class="area-names">'+fields.join("")+'</div><p id="areaMatches" hidden>No matching area names.</p>'+
    '<div id="areaPreview" aria-live="polite"></div>',submit("Preview changes"));
}
type AreaPreview = {token:string; total:number; customers:number; enquiries:number; newArea:string; examples:{name:string;area:string}[];
  changes?:{oldArea:string;newArea:string;customers:number;enquiries:number}[]};
let areaReview: {plan: Row; preview: AreaPreview} | undefined;
let areaRequest = 0;
function clearAreaReview() {
  areaReview = undefined;
  areaRequest++;
  if (formAction === "area-preview" && $("areaPreview")) {
    $("areaPreview").innerHTML = "";
    $("dialogFoot").innerHTML = submit("Preview changes");
  }
}
async function reviewArea(data: Record<string,string>) {
  const editingNames = !!$("dialogBody").querySelector(".area-names");
  const names = editingNames ? Array.from(document.querySelectorAll<HTMLInputElement>("[data-original-area]"))
    .map(input=>({oldArea:input.dataset.originalArea!,newArea:input.value.trim()}))
    .filter(item=>item.newArea && item.newArea!==item.oldArea) : [];
  if (editingNames && !names.length) {
    $("areaPreview").textContent = "Enter at least one new area name.";
    return;
  }
  const plan = editingNames ? {mode:"names",scope:data.scope,names} : data.scope
    ? { mode:"rename", scope:data.scope, oldArea:data.oldArea, newArea:data.area }
    : { mode:"selected", scope:view==="shops"?"customer":"lead", ids:[...areaIds].sort(), newArea:data.area };
  const ticket = ++areaRequest;
  const output = $("areaPreview");
  $("saveErrorDialog").hidden = true;
  $("dialogFoot").innerHTML = '<span role="status">Checking records…</span>';
  try {
    const preview: AreaPreview = await api("/areas/preview",plan);
    if (ticket !== areaRequest || !output.isConnected) return;
    const {total,customers,enquiries,newArea,examples} = preview;
    if (!total) {
      output.textContent = "No records would change. Choose another area.";
      $("dialogFoot").innerHTML = submit("Preview changes");
      return;
    }
    areaReview = {plan,preview};
    const summary = `<p><strong>${total} to update · ${customers} ${customers===1?"customer":"customers"} · ${enquiries} ${enquiries===1?"enquiry":"enquiries"}</strong></p>`;
    output.innerHTML = summary + (preview.changes
      ? preview.changes.map(item=>`<p>${h(item.oldArea)} → <strong>${h(item.newArea)}</strong> · Customers ${item.customers} · Enquiries ${item.enquiries}</p>`).join("")
      : `<p>${data.scope ? h(data.oldArea)+" → " : "New area · "}<strong>${h(newArea)}</strong></p>
      ${!data.scope && total < areaIds.size ? `<p>${areaIds.size-total} already in this area will be skipped.</p>` : ""}
      ${examples.map(r=>`<div>${h(r.name)} · ${h(r.area)} → ${h(newArea)}</div>`).join("")}
      ${total > examples.length ? `<p>And ${total-examples.length} more</p>` : ""}`);
    // A separate button prevents Enter in a text field from confirming an edit.
    $("dialogFoot").innerHTML = button("Confirm &amp; update "+total,"data-area-confirm",true);
    output.scrollIntoView({block:"nearest"});
  } catch (error) {
    if (ticket !== areaRequest || !output.isConnected) return;
    $("dialogFoot").innerHTML = submit("Preview changes");
    output.textContent = error instanceof Error ? error.message : "Could not load the preview. Try again.";
  }
}
async function confirmArea() {
  if (!areaReview || formAction !== "area-preview" || !supervisor()) return;
  const {plan,preview} = areaReview;
  await mutateWork(async () => {
    try {
      await api("/areas/apply",{plan,token:preview.token},true);
    } catch (error) {
      if (!unconfirmed) clearAreaReview();
      throw error;
    }
    stopAreaSelection();
    areaReview = undefined;
    // The saved edit is final even if the separate metadata refresh fails.
    try { meta = await api("/metadata"); }
    catch {
      for (const area of preview.changes?.map(item=>item.newArea) ?? [preview.newArea])
        if (!meta.areas.includes(area)) meta.areas.push(area);
      toast("Area saved. Refresh to reload the full area list.");
    }
    filters.area = "";
    filters.page = 0;
    for (const key of ["shops","leads"]) {
      const saved = savedFilters.get(key);
      if (saved?.area && !meta.areas.includes(saved.area)) { saved.area = ""; saved.page = 0; }
    }
  }, "Area updated for "+preview.total+(preview.total===1?" record.":" records."));
}
function renderShops() {
  const visiting = visitSearch();
  const title = view === "leads" ? (demo ? "New shops" : "Enquiries")
    : visiting ? "Customers and my enquiries" : demo ? "Shops" : "Customers";
  return (
    heading(
      view === "leads"
        ? "New accounts from the field"
        : "Your customer directory",
      title,
      !demo && executive() && view === "shops"
        ? "Search customers and your assigned enquiries by shop name, mobile, contact or area."
        : "Search your shop network. Open a shop to review every past visit.",
      selectingAreas ? "" : executive() ? button("＋ Add New Shop", "data-add", true)
        : !demo && supervisor() ? button(view === "leads" ? "+ Add Enquiry" : "+ Add Customer", "data-add", true) : "",
    ) +
    panel(
      demo && view === "shops" ? "All shops" : title,
      visiting ? "Open a shop to see previous visits and check in again." : "Shared history across the field team",
      toolbar() + areaActions() +
        table(
          [
            "SHOP / CONTACT",
            "MOBILE",
            "AREA",
            "SALES EXECUTIVE",
            "STATUS",
            "LAST VISIT",
            "FOLLOW-UP",
            "TOTAL VISITS",
          ],
          list.rows
            .map(
              (s) =>
                `<tr>${cell("SHOP / CONTACT", `<div class="shop-record">${areaCheckbox(s)}<span class="shop-initial">${h(s.name[0])}</span><span>${shopLink(s.id, s.name)}<span class="cell-sub">${h(s.contact)}</span></span></div>`)}${cell("MOBILE", h(s.phone))}${cell("AREA", h(s.area))}${cell("SALES EXECUTIVE", personCell(s.assigned_executive_id))}${cell("STATUS", badge(s.status))}${cell("LAST VISIT", date(s.last_visit))}${cell("FOLLOW-UP", date(s.next_followup))}${cell("TOTAL VISITS", `${s.visit_count} visits →`)}</tr>`,
            )
            .join(""),
        ) +
        pages(),
    )
  );
}
function timeline(v: Row) {
  const availability = v.location?.availability ?? "not_requested";
  return `<article class="visit-record"><div class="visit-top"><strong>${date(v.checked_in_at)}</strong>${badge(v.outcome ?? "Currently Visiting")}</div><div class="visit-meta"><span>${personCell(v.visitor_id)}</span><span>In ${time(v.checked_in_at)}</span><span>Out ${time(v.checked_out_at)}</span><span>${duration(v)}</span></div><span class="map-chip">⌖ GPS ${h(availability.replace("_", " "))}${availability === "captured" ? ` · ±${Math.round(v.location.accuracy)}m` : ""}</span><p>${h(v.notes || "Visit in progress. Discussion is recorded at checkout.")}</p>${v.order_status !== "No Order" ? `<p><strong>${h(v.order_status)}</strong> · ${h(v.order_note)}${v.order_value !== null ? ` · Approx. AED ${Number(v.order_value).toLocaleString("en-AE")}` : ""}</p>` : ""}</article>`;
}
function renderProfile() {
  const { shop: s, visits, followups } = profile!,
    active = visits.find((v) => v.lifecycle === "open" && v.visitor_id === me.actor.id),
    anotherActive = demo ? dashboard?.active.find((v: Row) => v.visitor_id === me.actor.id && v.shop_id !== s.id) : s.own_active_visit?.shop_id !== s.id ? s.own_active_visit : undefined;
  const checkAction = !executive()
    ? ""
    : active
      ? button("Complete visit · Check out", `data-checkout="${h(active.id)}"`, true)
      : anotherActive
        ? button("Finish your current visit first", `data-shop="${h(anotherActive.shop_id)}"`)
      : button(
          "⌖ Check in to this shop",
          `data-checkin="${h(s.id)}" ${!visitEnabled() ? "disabled" : ""}`,
          true,
        );
  const pending = followups.filter((f) => f.status === "pending");
  return `${button("← Back to list", "data-back")}${heading("Shop record", "Shop profile", `${h(s.area)} · ${s.synthetic ? "Synthetic review record" : s.status === "Customer" ? "Customer" : "Enquiry"}`)}<section class="panel"><div class="panel-body"><div class="hero-shop"><div><p class="eyebrow">${s.status === "Customer" ? "Shop profile" : "Enquiry"}</p><h2>${h(s.name)}</h2><p>${h(s.contact)}${s.contact && s.phone ? " · " : ""}${s.phone ? `<a href="tel:${h(s.phone.replace(/[^+\d]/g, ""))}">${h(s.phone)}</a>` : ""}</p><p>⌖ ${h(s.location || s.area)}</p></div><div class="shop-primary">${checkAction}${supervisor() && !demo ? button(s.status === "Customer" ? "Edit Customer" : "Edit Enquiry", "data-edit-shop", true) : ""}<a class="followup-jump" href="#shop-followups">Follow-ups${pending.length ? ` (${pending.length} pending)` : ""} ↓</a></div></div><div class="grid-two section">${fact("ASSIGNED EXECUTIVE", person(s.assigned_executive_id))}${fact("SHOP STATUS", s.status)}${fact("LAST VISIT", date(visits[0]?.checked_in_at))}${fact("NEXT FOLLOW-UP", date(pending.map((f) => f.due_date).sort()[0]))}</div><div class="summary-strip section"><span><b>${visits.length}</b> total visits</span><span><b>${visits.filter((v) => businessDay(v.checked_in_at) === serverDay).length}</b> today</span><span>Added by ${h(person(s.created_by))}</span></div></div></section><div class="profile-main section"><div class="profile-history">${panel("Visit history", `${visits.length} recorded visits · Most recent first`, `<div class="panel-body visit-history">${visits.map(timeline).join("") || (executive() ? '<div class="empty">No visits yet. Check in to record the first visit.</div>' : '<div class="empty">No visits yet.</div>')}</div>`)}</div><aside class="stack profile-sidebar">${panel("Shop information", "Shared context for every field visit", `<div class="panel-body grid-two">${fact("Contact person", s.contact)}${fact("Mobile", s.phone)}${fact("Area", s.area)}${!demo ? fact("Location / Address", s.location || "—") : ""}${fact("Added to CRM", date(s.created_at))}${fact("Notes", s.notes)}</div>`)}${panel("Follow-ups", "Each item keeps its own owner and visit", `<div class="panel-body">${executive() && visitEnabled() && visits.some(v => v.visitor_id === me.actor.id && v.lifecycle === "completed") ? button("Add follow-up", "data-add-followup") : ""}${followups.map((f) => `<article class="followup-item"><strong>${date(f.due_date)}</strong> ${badge(f.status)}<p class="subheading">${h(person(f.owner_id))} · Visit ${date(visits.find((v) => v.id === f.visit_id)?.checked_in_at)}</p>${f.status === "pending" && f.owner_id === me.actor.id && executive() && visitEnabled() ? `<div class="actions section">${button("Complete", `data-followup="${f.id}" data-action="complete"`)}${button("Reschedule", `data-followup="${f.id}" data-action="reschedule"`)}${button("Cancel", `data-followup="${f.id}" data-action="cancel"`)}</div>` : f.status === "pending" && supervisor() && visitEnabled() ? `<div class="actions section">${button("Assign executive", `data-followup="${f.id}" data-action="assign"`)}</div>` : ""}</article>`).join("") || '<p class="empty">Set an optional date when completing your visit.</p>'}</div>`, "shop-followups") }${panel("Record history", "Who changed this shop and when", `<div class="panel-body">${button("View record history", "data-audit")}${supervisor() ? `<details class="section"><summary>Manage shop</summary><p class="help">Changes need a reason and stay in record history.</p><div class="actions section">${demo ? button("Edit shop details", "data-edit-shop") : ""}${button("Transfer shop", "data-transfer-shop")}</div></details>` : ""}</div>`)}</aside></div>`;
}
function currentDuty() {
  const s = duty.sessions.find(
    (s) => s.executive_id === me.actor.id && !s.ended_at,
  );
  const rest = s
    ? duty.rests.find((r) => r.session_id === s.id && !r.ended_at)
    : null;
  return { session: s, state: !s ? "off" : rest ? "rest" : "on" };
}
function dutyCard() {
  const current = currentDuty();
  const hours = demo && duty.today ? `<div class="duty-hours" aria-label="Your working hours today">${[["Total duty","duty_duration"],["Break time","break_duration"],["Net working","net_duration"]].map(([label,key])=>`<div><span>${label}</span><strong data-duty-clock="${key}">${h(duty.today![key])}</strong></div>`).join("")}</div><p class="duty-hours-note">Today · UAE time · Net working excludes recorded breaks</p>` : "";
  return `<section class="notice duty-card"><div><strong>Your duty · ${current.state === "off" ? "Off duty" : current.state === "rest" ? "On break" : "On duty"}</strong><p>Duty timing is separate from shop visits.</p></div><div class="actions">${me.policies.duty !== "approved-v1" ? badge("Policy pending") : current.state === "off" ? button("Start duty", 'data-duty-action="start"', !!demo) : current.state === "rest" ? button("Return to duty", 'data-duty-action="return"', !!demo) : button("Start break", 'data-duty-action="rest"') + button("End duty", 'data-duty-action="end"')}</div>${hours}</section>`;
}
function activeDutyRange() {
  const today = serverDay || businessDay(new Date());
  if (dutyPeriod === "yesterday") return { from: addDays(today, -1), to: addDays(today, -1) };
  if (dutyPeriod === "week") return { from: addDays(today, -6), to: today };
  if (dutyPeriod === "custom") return { from: dutyFrom, to: dutyTo };
  return { from: today, to: today };
}
function dutyFilterControls() {
  const custom = dutyPeriod === "custom";
  return `<div class="toolbar duty-date-filter"><label>Working hours <select data-duty-period aria-label="Working hours date range"><option value="today" ${dutyPeriod === "today" ? "selected" : ""}>Today</option><option value="yesterday" ${dutyPeriod === "yesterday" ? "selected" : ""}>Yesterday</option><option value="week" ${dutyPeriod === "week" ? "selected" : ""}>Last 7 days</option><option value="custom" ${custom ? "selected" : ""}>Custom dates</option></select></label>${custom ? `<label>From <input type="date" data-duty-from value="${h(dutyFrom)}"></label><label>To <input type="date" data-duty-to value="${h(dutyTo)}"></label>${button("Apply dates", "data-duty-apply", true)}` : ""}</div>`;
}
function dutyTable(from = activeDutyRange().from, to = activeDutyRange().to) {
  if (!from || !to) return '<p class="empty">Choose both dates to see working hours.</p>';
  const totals = summarizeDutyDays(duty.sessions, duty.rests, from, to);
  const duration = (minutes: number) => `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
  const rows = totals.map((row) => `<tr>${cell("DATE", date(`${row.day}T12:00:00+04:00`))}${cell("STAFF MEMBER", h(row.name))}${cell("TOTAL DUTY", duration(row.dutyMinutes))}${cell("BREAK TIME", duration(row.breakMinutes))}${cell("NET WORKING", duration(row.netMinutes))}${cell("SESSIONS", String(row.sessions))}</tr>`).join("");
  return `<p class="help">One row per staff member per day · Asia/Dubai time · Ongoing duty is counted up to now.${duty.sessions.length >= 5000 ? " Showing up to 5,000 matching sessions; narrow the date range for a complete total." : ""}</p>${table(["DATE", "STAFF MEMBER", "TOTAL DUTY", "BREAK TIME", "NET WORKING", "SESSIONS"], rows || '<tr><td colspan="6" class="empty">No duty recorded for these dates.</td></tr>')}`;
}
function dutyHistoryPanel(title: string) {
  const { from, to } = activeDutyRange();
  const rangeLabel = from && to ? `${from === to ? date(`${from}T12:00:00+04:00`) : `${date(`${from}T12:00:00+04:00`)} – ${date(`${to}T12:00:00+04:00`)}`} · Asia/Dubai` : "Select a date range · Asia/Dubai";
  return panel(title, rangeLabel, `<div class="panel-body">${dutyFilterControls()}<div id="dutyHistoryResults">${dutyTable(from, to)}</div></div>`);
}
async function applyDutyRange(from: string, to: string) {
  const results = $("dutyHistoryResults");
  if (!results) return;
  if (!from || !to || from > to) { showError(new Error("Choose a valid start and end date.")); return; }
  results.innerHTML = '<p class="screen-status" role="status">Loading working hours…</p>';
  try {
    const params = new URLSearchParams({ from, to });
    duty = await api(`/duty?${params}`);
    if (!$("dutyHistoryResults")) return;
    $("dutyHistoryResults").innerHTML = dutyTable(from, to);
    const panelHeader = $("dutyHistoryResults").closest(".panel")?.querySelector(".panel-caption");
    if (panelHeader) panelHeader.textContent = `${from === to ? date(`${from}T12:00:00+04:00`) : `${date(`${from}T12:00:00+04:00`)} – ${date(`${to}T12:00:00+04:00`)}`} · Asia/Dubai`;
  } catch (error) {
    results.innerHTML = `<p class="error" role="alert">${h(error instanceof Error ? error.message : "Could not load working hours.")} ${button("Retry", "data-duty-apply", true)}</p>`;
  }
}
function query() {
  const p = new URLSearchParams({ page: String(filters.page), q: filters.q.trim() });
  for (const k of ["person", "area", "status"] as const)
    if (filters[k]) p.set(k, filters[k]);
  for (const area of filters.areas ?? []) p.append("area", area);
  if (view === "leads") p.set("lead", "true");
  if (!demo && view === "leads") p.set("kind", "lead");
  if (!demo && view === "shops") p.set("kind", visitSearch() ? "all" : "customer");
  if (view !== "visits" && filters.when) p.set("when", filters.when);
  if (filters.from) p.set("from", filters.from);
  if (filters.to) p.set("to", filters.to);
  if (view === "visits" && filters.when && filters.when !== "custom") {
    const day = serverDay || businessDay(new Date());
    p.set("to", filters.when === "yesterday" ? addDays(day, -1) : day);
    p.set(
      "from",
      filters.when === "today"
        ? day
        : filters.when === "yesterday"
          ? addDays(day, -1)
      : filters.when === "week"
            ? addDays(day, -6)
            : `${day.slice(0, 7)}-01`,
    );
  }
  return p.toString();
}
function navigation() {
  for (const id of ["desktopNav", "mobileNav"]) {
    const node=$(id);
    if (!node.children.length) node.innerHTML=visibleNav().map(([value,icon,label])=>`<button type="button" data-view="${value}"><span class="icon" aria-hidden="true">${icon}</span><span>${value === "dashboard" ? delivery()?(demo?"My Deliveries":"My duty"):executive()?"Today":"Overview":label}</span></button>`).join("");
    node.querySelectorAll<HTMLButtonElement>("[data-view]").forEach(button=>button.setAttribute("aria-current",button.dataset.view===view?"page":"false"));
  }
  $("mobileNav").style.gridTemplateColumns=`repeat(${visibleNav().length},minmax(0,1fr))`;
  $("crumb").textContent=selected?"Shop profile":view==="dashboard"?(executive()?"Today":delivery()?"My duty":"Overview"):visibleNav().find(n=>n[0]===view)?.[2]??"Workspace";
}
async function render() {
  lockAreaRows();
  collectionView?.dispose();collectionView=undefined;
  if(adminView)adminState=adminView.state();adminView?.dispose();adminView=undefined;
  if(managerView)managerState=managerView.state();
  managerView?.dispose();
  managerView = undefined;
  reads.abort(); reads=new AbortController();
  const signal=reads.signal;
  let sessionCheck:Promise<void>|undefined;
  const load=(path:string)=>/^\/shops\/[^?]+$/.test(path) ? api(path,undefined,false,signal) : screenReads.get(path,()=>api(path,undefined,false,signal),()=>sessionCheck??=(async()=>{
    const current=await api("/me",undefined,false,signal);
    if(current.actor.id!==me.actor.id||current.actor.role!==me.actor.role||current.actor.organizationId!==me.actor.organizationId){screenReads.clear();loginScreen("Your account changed. Sign in again.");throw new Error("Sign in again.");}
  })(),signal);
  const ticket = ++epoch;
  navigation();
  const screen=selected?`profile:${selected}`:view;
  if(lastScreen!==screen){$("content").innerHTML='<div class="screen-loading" role="status">Loading '+h(selected?"shop history":$("crumb").textContent)+'…</div>';lastScreen=screen;}
  else if(!$("screenStatus"))$("content").insertAdjacentHTML("afterbegin",'<p id="screenStatus" class="screen-status" role="status">Updating…</p>');
  fetching = true;
  $("content")?.setAttribute("aria-busy", "true");
  const focused = document.activeElement as HTMLInputElement | null;
  const cursor = focused?.id === "search" ? focused.selectionStart : null;
  try {
    let markup = "";
    serverDay=businessDay(new Date());
    if (delivery() && !demo) {
      duty=await api(`/duty?from=${serverDay}&to=${serverDay}`,undefined,false,signal); serverDay=businessDay(new Date());
      markup=heading("Field workspace","Your duty",date(serverDay))+dutyCard()+`<div class="section">${dutyHistoryPanel("Your working hours")}</div>`+panel("Delivery records","Delivery and collection recording is not yet available.",'<div class="panel-body"><p>Use this screen to record your duty and breaks.</p></div>');
    } else if (demo && (delivery() || view==="collections")) {
      if(delivery()&&view!=='record-delivery'){duty=await api('/duty');markup=dutyCard();}
      markup+='<div id="collectionWorkspace" class="collection-workspace"></div>';
    } else if (selected) {
      const result = await load(`/shops/${selected}`);
      if (ticket !== epoch) return;
      profile = result;
      if(demo)dashboard=await api("/dashboard");
      markup = renderProfile();
      if (!demo && profile!.shop.status !== "Customer") {
        const canUpdate = supervisor() || (executive() && profile!.shop.assigned_executive_id === me.actor.id);
        const actions = (canUpdate ? button("Update enquiry status", "data-lead-status") : "") + (supervisor() ? button("Convert to customer", "data-convert-lead") : "");
        if (actions) markup += panel("Enquiry actions", "Changes are saved in the record history.", `<div class="panel-body actions">${actions}</div>`);
      }
    } else if(view==='admin'&&!demo&&me.actor.role==='admin') {
      markup='<div id="adminWorkspace"></div>';
    } else if (!demo && supervisor() && view === "dashboard") {
      // Render the manager's daily overview immediately. Customer counts are secondary.
      markup='<div id="managerReports" class="manager-reports"></div><div id="managerContext" class="manager-context section"></div>';
      void api("/dashboard?summary=true",undefined,false,signal).then(result=>{
        if(ticket!==epoch||signal.aborted)return;
        dashboard=result;
        const context=$("managerContext");if(!context)return;
        context.innerHTML=panel("Customers and enquiries","Shared records · open a list to search",`<div class="panel-body actions">${button(`Customers: ${result.metrics.customers}`,'data-view="shops"')}${button(`Enquiries: ${result.metrics.enquiries}`,'data-view="leads"')}</div>`)+panel("Enquiries by salesperson","Unassigned enquiries stay available for manager review",`<div class="panel-body">${result.team.map((p:Row)=>`<p>${h(p.name)} · <strong>${h(p.leads)}</strong> enquiries</p>`).join("")}</div>`);
      }).catch(error=>{if(ticket===epoch&&!signal.aborted)showError(error);});
    } else if (view === "dashboard" || view === "team") {
      const result = await api("/dashboard",undefined,false,signal);
      if (ticket !== epoch) return;
      dashboard = result;
      serverDay = dashboard.metrics.day;
      if (!(supervisor() && view === "dashboard")) duty = await api(`/duty?from=${serverDay}&to=${serverDay}`,undefined,false,signal);
      markup =
        view === "dashboard"
          ? supervisor() ? '<div id="managerReports" class="manager-reports"></div>' : renderDashboard()
          : heading(
              "Field team",
              "Sales executives",
              "Shared visit history for every executive. Duty history follows your account permissions.",
            ) +
            `<div class="team-grid">${teamCards()}</div>` +
            `<div class="section">${dutyHistoryPanel(executive() ? "Your working hours" : "Team working hours")}</div>`;
    } else {
      const result = await load(`/${view === "visits" ? "visits" : "shops"}?${query()}`);
      if (ticket !== epoch) return;
      list = result;
      markup =
        view === "visits"
          ? heading(
              "All field activity",
              "Visit history",
              "Searchable arrival, departure, discussion and outcome history.",
            ) +
            panel(
              "Recorded visits",
              "Times are displayed in Asia/Dubai",
              toolbar(true) + visitRows(list.rows) + pages(),
            )
          : renderShops();
    }
    if (ticket !== epoch || !$("content")) return;
    $("content").innerHTML =
      `<p class="error" role="alert" id="saveError" hidden></p>${retryBanner()}${!visitEnabled() ? '<div class="notice section-gap">Visit recording is awaiting approval. You can search shops and read visit history.</div>' : ""}${markup}`;
    if (demo) document.querySelectorAll<HTMLAnchorElement>('a[href^="tel:"]').forEach(a => { a.removeAttribute("href"); a.title="Fictional sample number"; });
    if(demo&&$("collectionWorkspace"))collectionView=demo.mountCollections($("collectionWorkspace"),{request:(p,b)=>api(p,b,b!==undefined),download:downloadReport,manager:supervisor(),staff:meta.team,today:serverDay,record:view==='record-delivery'});
    if(view==='admin'&&!demo&&me.actor.role==='admin'&&!selected){
      adminView=createAdminView({container:$("adminWorkspace"),request:path=>api(path,undefined,false,signal),actorId:me.actor.id,state:adminState,openReports:(id,role)=>{managerState={from:serverDay,to:serverDay,person:id??"",kind:role==="delivery"?"duty":"activity",status:"pending",scope:"outstanding",page:0};view="dashboard";void render();}});
      void adminView.load();
    }
    if (supervisor() && view === "dashboard" && !selected) {
      managerView = createManagerView({
        workspaceLabel:me.actor.role==="admin"?"Company reports":"Sales Manager overview",
        container: $("managerReports"), request: path => load(path), download: downloadReport,
        openShop: id => { selected = id; void render(); window.scrollTo(0, 0); },
        today: serverDay, team: meta.team as { id: string; name: string; role?: string }[],
        state: managerState,
        invalidate: () => screenReads.clear(),
        pdfLabel: demo ? "Print / Save as PDF" : undefined,
        attendanceEnabled: !!demo,
        currentDay: demo?.currentDay,
        collectionSummary: demo ? date => api("/collections?date="+date) : undefined,
      });
      void managerView.load(false);
    }
    if (cursor !== null && $("search")) {
      ($("search") as HTMLInputElement).focus();
      ($("search") as HTMLInputElement).setSelectionRange(cursor, cursor);
    }
  } catch (error) {
    if(ticket===epoch && !signal.aborted) {
      if($("content")?.querySelector(".screen-loading"))$("content").innerHTML=panel("Unable to load this screen","Your saved records have not changed.",`<div class="panel-body"><p class="error" role="alert">${h(error instanceof Error?error.message:"Check your connection and retry.")}</p>${button("Retry","data-refresh",true)}</div>`);
      else showError(error);
    }
  } finally {
    if (ticket === epoch) {
      fetching = false;
      $("screenStatus")?.remove();
      $("content")?.removeAttribute("aria-busy");
    }
  }
}
async function downloadReport(path: string) {
  if (demo) { await demo.download(path); return; }
  let response: Response;
  try { response = await request(path, { credentials: "same-origin" }); }
  catch { throw new Error("The report could not be downloaded. Check your connection and retry."); }
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    if (response.status === 401) loginScreen("Your session has expired. Sign in to download a report.");
    throw new Error(data.error?.message ?? "The report could not be downloaded. Please retry.");
  }
  const blob = await response.blob(), url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = response.headers.get("Content-Disposition")?.match(/filename="([^"]+)"/)?.[1] ?? "emerald-report";
  document.body.append(anchor); anchor.click(); anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  toast("Your report is ready. Download started.");
}
function retryBanner() {
  return unconfirmed && retryOperation ? `<div class="notice section-gap" id="retrySave"><strong>Save not yet confirmed</strong><p>Reconnect, then retry the same save. Your original details are kept for this attempt.</p>${button("Retry save", "data-retry-save", true)}</div>` : "";
}
function field(
  name: string,
  label: string,
  type = "text",
  required = false,
  value = "",
  choices?: [string, string][],
) {
  const max = ({name:160, contact:120, phone:40, area:100, location:300, reason:1000, notes:5000, orderNote:1000, password:128} as Record<string,number>)[name] ?? 300;
  return `<div class="form-field ${type === "textarea" ? "full" : ""}"><label for="field-${name}">${label}${required ? " *" : ""}</label>${choices ? `<select class="select" name="${name}" id="field-${name}" ${required ? "required" : ""}>${options(choices, value)}</select>` : type === "textarea" ? `<textarea name="${name}" id="field-${name}" ${required ? "required" : ""} maxlength="${max}">${h(value)}</textarea>` : `<input class="input" name="${name}" id="field-${name}" type="${type}" value="${h(value)}" ${required ? "required" : ""} ${type === "password" ? 'minlength="14" autocomplete="new-password"' : ""} ${type === "date" ? `min="${serverDay}"` : type === "number" ? 'min="0" step="0.01" max="999999999"' : `maxlength="${max}"`} ${name === "area" ? 'list="known-areas"' : ""}>${name === "area" ? `<datalist id="known-areas">${meta.areas.map(a => `<option value="${h(a)}"></option>`).join("")}</datalist>` : ""}`}</div>`;
}
function dialog(
  title: string,
  description: string,
  body: string,
  actions: string,
) {
  $("dialog").classList.remove("demo-visit-checkout");
  $("dialogDescription").removeAttribute("role");
  $("dialogTitle").textContent = title;
  $("dialogDescription").textContent = description;
  $("dialogBody").innerHTML =
    `<p class="error" id="saveErrorDialog" role="alert" hidden></p>${body}`;
  $("dialogFoot").innerHTML = actions;
  ($("dialog") as HTMLDialogElement).showModal();
}
const submit = (label: string, value = "save") =>
  `<button class="button primary" type="submit" value="${value}">${label}</button>`;
function checkoutForm(id: string) {
  formAction = "checkout";
  formId = id;
  dialog(
    "Complete your visit",
    profile!.shop.name,
    `<div class="form-grid${demo ? " demo-visit-form" : ""}">${field(
      "outcome",
      "Visit outcome",
      "select",
      true,
      "Regular Visit",
      outcomes.map((x) => [x, x]),
    )}${field("notes", demo ? "Visit notes / customer discussion" : "What did you discuss?", "textarea", true)}${field("followUpDate", "Follow-up date (optional)", "date")}</div><details><summary>Confirmed order amount (optional)</summary>${field('orderValue','Confirmed order total · AED','number')}<p class="help">Enter only for a confirmed order. This records the sales value, not money collected. Formal orders stay in Zoho.</p></details><p class="help section">A follow-up date creates a new item for you. Existing follow-ups stay unchanged.</p>`,
    submit(demo ? "Check Out &amp; Save" : "Check Out · Save Visit"),
  );
  if (demo) $("dialog").classList.add("demo-visit-checkout");
  ($('field-orderValue') as HTMLInputElement).min='0.01';
}
function leadForm() {
  formAction = "lead";
  dialog(
    "Add a new shop",
    "Save a discovery with its own history.",
    `<div class="form-grid">${field("name", "Shop name", "text", true)}${field("area", "Area", "text", true)}${field("contact", "Contact person")}${field("phone", "Mobile", "tel")}</div><details class="section"><summary>More shop details (optional)</summary><div class="form-grid section">${field("location", "Location")}${field("notes", "Notes", "textarea")}</div></details><p class="help section">Assigned to ${h(me.actor.name)}. You can check in after saving.</p>`,
    submit("Save New Shop"),
  );
}
function createRecordForm(customer: boolean) {
  const label = customer ? "Customer" : "Enquiry";
  const choices: [string, string][] = [["", "Unassigned"]];
  for (const member of meta.team) {
    if (member.role === "executive") choices.push([member.id, member.name]);
  }
  formAction = customer ? "customer" : "enquiry";
  dialog("Add " + label, "Name and area are required.",
    '<div class="form-grid">' +
    field("name", label + " / Shop Name", "text", true) +
    field("area", "Area", "text", true) +
    field("contact", "Contact Person") +
    field("phone", customer ? "Phone Number" : "Phone / WhatsApp", "tel") +
    (customer ? field("location", "Location / Address") : "") +
    field("assignedExecutiveId", "Assigned Sales Executive", "select", false, "", choices) +
    field("notes", "Notes", "textarea") + "</div>",
    submit("Save " + label) + (customer ? '<button type="submit" class="button" value="another">Save &amp; Add New</button>' : ""));
}
function shopManagementForm(transfer: boolean) {
  const s = profile!.shop;
  formAction = transfer ? "transfer" : "shop-update";
  formId = s.id;
  const label = s.status === "Customer" ? "Customer" : "Enquiry";
  dialog(transfer ? "Transfer shop" : demo ? "Edit shop details" : "Edit "+label, s.name,
    `<div class="form-grid">${transfer ? field("assignedExecutiveId", "Assign shop to", "select", true, s.assigned_executive_id, meta.team.filter(p => p.role === "executive").map(p => [p.id, p.name])) : field("name", demo ? "Shop name" : label+" / Shop Name", "text", true, s.name) + field("contact", "Contact person", "text", false, s.contact) + field("phone", "Mobile", "tel", false, s.phone) + field("area", "Area", "text", !!s.area, s.area) + field("location", demo ? "Location" : "Location / Address", "text", false, s.location) + field("notes", "Shop notes", "textarea", false, s.notes)}${field("reason", "Reason for this change", "textarea", true)}</div>${transfer ? '<p class="help section">Only the shop assignment changes. Past visits and existing follow-ups keep their owners. This transfer is recorded in history.</p>' : ""}`,
    submit(transfer ? "Review transfer" : demo ? "Save shop details" : "Save Changes"));
}
function addFollowupForm() {
  formAction = "followup-create";
  const visits = profile!.visits.filter(v => v.visitor_id === me.actor.id && v.lifecycle === "completed");
  dialog("Add follow-up", profile!.shop.name,
    `<div class="form-grid">${field("dueDate", "Follow-up date", "date", true, serverDay)}${field("visitId", "For your visit on", "select", true, visits[0].id, visits.map(v => [v.id, `${date(v.checked_in_at)} · ${time(v.checked_in_at)}`]))}</div><p class="help section">This adds a new follow-up assigned to you. Other follow-ups stay unchanged.</p>`, submit("Save follow-up"));
}
async function auditHistory(page = 0) {
  const result = await api(`/shops/${profile!.shop.id}/audit?page=${page}`);
  formAction = "";
  const labels: Record<string, string> = {"shop.area.bulk":"Area changed", "customer.create":"Customer created", "lead.create":"Enquiry created", "shop.discover":"Enquiry created", "shop.update":"Shop details changed", "shop.transfer":"Shop transferred", "followup.assign":"Follow-up assigned", "followup.create":"Follow-up added", "followup.complete":"Follow-up completed", "followup.reschedule":"Follow-up rescheduled", "followup.cancel":"Follow-up cancelled", "visit.checkin":"Visit check-in", "visit.checkout":"Visit completed", "shop.create":"Shop created"};
  const rows = result.rows.map((row: Row) => `<article class="followup-item"><strong>${h(labels[row.action] ?? String(row.action).replaceAll(".", " "))}</strong><p>${h(row.actor_name)} · ${date(row.happened_at)} ${time(row.happened_at)}</p>${row.action === "shop.area.bulk" ? `<p>${h(row.details.previousArea)} → ${h(row.details.newArea)}</p>` : ""}${row.details?.reason ? `<p>${h(row.details.reason)}</p>` : ""}</article>`).join("");
  dialog("Record history", profile!.shop.name, rows || '<p class="empty">No changes recorded yet.</p>', button("Previous", `data-audit-page="${page - 1}" ${page === 0 ? "disabled" : ""}`) + button("Next", `data-audit-page="${page + 1}" ${(page + 1) * result.pageSize >= result.total ? "disabled" : ""}`) + button("Close", "data-dismiss"));
}
async function gps() {
  if (demo) return { availability: "not_requested" };
  if (!navigator.geolocation || !isSecureContext)
    return { availability: "unavailable" };
  return new Promise((resolve) =>
    navigator.geolocation.getCurrentPosition(
      (p) =>
        resolve({
          availability: "captured",
          latitude: p.coords.latitude,
          longitude: p.coords.longitude,
          accuracy: p.coords.accuracy,
          capturedAt: new Date(p.timestamp).toISOString(),
        }),
      (e) =>
        resolve({
          availability:
            e.code === 1 ? "denied" : e.code === 3 ? "timeout" : "unavailable",
        }),
      { maximumAge: 60000, timeout: 3500 },
    ),
  );
}
async function mutateWork(work: () => Promise<unknown>, message: string, continueAdding = false) {
  if (submitting) return;
  if (unconfirmed && work !== retryOperation?.work) {
    showError(new Error("Use Retry save to confirm your previous action first."));
    return;
  }
  submitting = true;
  reads.abort(); epoch++;
  retryOperation = { work, message, continueAdding };
  let focusName = false;
  if (continueAdding) $("dialogDescription").textContent = "Name and area are required.";
  const buttons = Array.from(
    document.querySelectorAll<HTMLButtonElement>("button"),
  ).filter((b) => !b.disabled);
  const inputs = Array.from(document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("#dialogForm input, #dialogForm select, #dialogForm textarea")).filter(input => !input.disabled);
  buttons.forEach((b) => (b.disabled = true));
  inputs.forEach(input => input.disabled = true);
  ($("dialog") as HTMLDialogElement).setAttribute("aria-busy", "true");
  const saving = document.createElement("span");
  saving.className = "save-status";
  saving.setAttribute("role", "status");
  saving.textContent = "Saving…";
  (($("dialog") as HTMLDialogElement).open ? $("dialogFoot") : $("toasts")).prepend(saving);
  try {
    await work();
    retryOperation = null;
    if (continueAdding && ($("dialog") as HTMLDialogElement).open && formAction === "customer") {
      for (const name of ["name","contact","phone","location","notes"])
        $<HTMLInputElement | HTMLTextAreaElement>("field-"+name).value = "";
      $("saveErrorDialog").hidden = true;
      $("dialogDescription").setAttribute("role","status");
      $("dialogDescription").textContent = "Customer saved successfully.";
      $("dialogBody").scrollTop = 0;
      refreshAfterEntry = true;
      focusName = true;
      return;
    }
    refreshAfterEntry = false;
    ($("dialog") as HTMLDialogElement).close();
    toast(message);
    await render();
  } catch (error) {
    const alert = $("saveErrorDialog");
    if (alert && ($("dialog") as HTMLDialogElement).open) {
      alert.textContent =
        error instanceof Error ? error.message : "Save not confirmed.";
      alert.hidden = false;
      $("dialogBody").scrollTop = 0;
    } else showError(error);
    if (unconfirmed) {
      if (alert && ($("dialog") as HTMLDialogElement).open)
        alert.insertAdjacentHTML("afterend", retryBanner());
      else if ($("content")) $("content").insertAdjacentHTML("afterbegin", retryBanner());
    } else retryOperation = null;
  } finally {
    submitting = false;
    buttons.forEach((b) => (b.disabled = false));
    if (!unconfirmed) {
      document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("#dialogForm input, #dialogForm select, #dialogForm textarea").forEach(input => input.disabled = false);
      document.querySelectorAll<HTMLButtonElement>("#dialogForm button[type=submit]").forEach(b => b.disabled = false);
    }
    else buttons.filter(b => b.type === "submit" || b.hasAttribute("data-area-confirm")).forEach(b => b.disabled = true);
    ($("dialog") as HTMLDialogElement).removeAttribute("aria-busy");
    saving.remove();
    if (focusName) $("field-name").focus();
  }
}
$("dialog").addEventListener("close", () => {
  clearAreaReview();
  if (refreshAfterEntry && me && !submitting) {
    refreshAfterEntry = false;
    void render();
  }
});
$("dialog").addEventListener("cancel", e => { if (submitting) e.preventDefault(); });
document.addEventListener("click", async (e) => {
  const target = (e.target as Element).closest<HTMLButtonElement>("button");
  if (!target || target.disabled || submitting) return;
  const d = target.dataset;
  try {
    if (demo && d.demoReset !== undefined) {
      if (window.confirm("Reset all demo changes in this browser and restore the fictional sample data?")) { demo.reset(); resetWorkspace(); loginScreen(); }
      return;
    }
    if (demo && d.demoProfile) { demo.select(d.demoProfile); resetWorkspace(); await bootstrap(); return; }
    if (d.retrySave !== undefined && retryOperation) {
      const operation = retryOperation;
      document.querySelectorAll("#retrySave").forEach(node => node.remove());
      await mutateWork(operation.work, operation.message, operation.continueAdding);
      return;
    }
    if (unconfirmed && (d.add !== undefined || d.checkout || d.checkin || d.followup || d.addFollowup !== undefined || d.editShop !== undefined || d.transferShop !== undefined || d.dutyAction || d.convertLead !== undefined || d.leadStatus !== undefined || d.accountAdd !== undefined || d.accountReset || d.accountStatus || d.accountRole)) {
      showError(new Error("Your previous save is unconfirmed. Use Retry save first."));
      return;
    }
    if (d.logout !== undefined) {
      await api("/logout", {});
      resetWorkspace();
      me = undefined as any;
      loginScreen();
      return;
    }
    if (d.dismiss !== undefined) {
      ($("dialog") as HTMLDialogElement).close();
      return;
    }
    if (!demo && supervisor() && (view === "shops" || view === "leads")) {
      if (d.areaNames !== undefined) {
        if (unconfirmed) { showError(new Error("Retry the previous save first.")); return; }
        clearTimeout(searchTimer);
        const ticket = epoch;
        target.disabled = true;
        try {
          const metadata = await api("/metadata",undefined,false,reads.signal);
          if (ticket!==epoch || !target.isConnected) return;
          meta = metadata;
          editAreaNames();
        } finally { target.disabled = false; }
        return;
      }
      if (d.areaStart !== undefined || d.areaExit !== undefined) {
        if (unconfirmed) { showError(new Error("Retry the previous save first.")); return; }
        stopAreaSelection();
        selectingAreas = d.areaStart !== undefined;
        await render();
        return;
      }
      if (d.areaAll !== undefined || d.areaClear !== undefined) {
        if (d.areaAll !== undefined) list.rows.forEach(row=>areaIds.add(row.id));
        else areaIds.clear();
        syncAreaSelection();
        return;
      }
      if (d.areaMode) {
        if (!unconfirmed && !fetching && (d.areaMode === "rename" || areaIds.size)) areaForm(d.areaMode === "rename");
        return;
      }
      if (d.areaConfirm !== undefined) { await confirmArea(); return; }
    }
    if (d.dutyApply !== undefined) {
      const range = activeDutyRange();
      await applyDutyRange(range.from, range.to);
      return;
    }
    if (d.view) {
      stopAreaSelection();
      clearTimeout(searchTimer);
      const startVisit = !demo && executive() && d.visitSearch !== undefined;
      if (!filters.forVisit) {
        savedFilters.set(view,{...filters});
        savedScroll.set(view,window.scrollY);
      }
      view = d.view;
      selected = null;
      filters = startVisit ? {q:"", person:"", area:"", status:"", when:"", from:"", to:"", page:0, forVisit:true}
        : {...(savedFilters.get(view)??{ q: "", person: "", area: "", status: "", when: "", from: "", to: "", page: 0 })};
      await render();
      window.scrollTo(0, startVisit ? 0 : savedScroll.get(view)??0);
      return;
    }
    if (d.clearFilters !== undefined) {
      areaIds.clear();
      clearTimeout(searchTimer);
      filters = { q: "", person: "", area: "", status: "", when: "", from: "", to: "", page: 0, forVisit: filters.forVisit };
      await render();
      return;
    }
    if (d.shop) {
      stopAreaSelection();
      clearTimeout(searchTimer);
      savedScroll.set(view,window.scrollY);
      selected = d.shop;
      await render();
      window.scrollTo(0, 0);
      return;
    }
    if (d.back !== undefined) {
      selected = null;
      await render();
      window.scrollTo(0,savedScroll.get(view)??0);
      return;
    }
    if (d.refresh !== undefined) {
      screenReads.clear();
      await render();
      return;
    }
    if (d.page) {
      filters.page = Number(d.page);
      await render();
      return;
    }
    if (d.person) {
      view = "visits";
      selected = null;
      filters = {
        q: "",
        person: d.person,
        area: "",
        status: "",
        when: "",
        from: "",
        to: "",
        page: 0,
      };
      await render();
      return;
    }
    if (d.applyCustomerAreas !== undefined) {
      filters.areas = [...document.querySelectorAll<HTMLInputElement>("[data-customer-area]:checked")].map(input => input.dataset.customerArea!);
      filters.area = "";
      filters.page = 0;
      areaIds.clear();
      void render();
      return;
    }
    if (d.listExport || d.customerTemplate !== undefined) {
      const path = d.listExport ? `/${view === "visits" ? "visits" : "customers"}/export?${query()}&format=${d.listExport}` : "/customers/template";
      void downloadReport(path).catch(showError);
      return;
    }
    if (d.customerImport !== undefined) {
      if (!unconfirmed && !submitting) $<HTMLInputElement>("customerWorkbook").click();
      return;
    }
    if (d.add !== undefined) {
      clearTimeout(searchTimer);
      if (executive()) leadForm();
      else if (!demo && supervisor() && (view === "shops" || view === "leads")) {
        // Refresh the roster in case an account changed since sign-in.
        const ticket = epoch;
        const label = target.textContent;
        target.disabled = true;
        target.textContent = "Opening…";
        try {
          const metadata = await api("/metadata", undefined, false, reads.signal);
          if (ticket !== epoch || !target.isConnected) return;
          meta = metadata;
          createRecordForm(view === "shops");
        } finally {
          target.disabled = false;
          target.textContent = label;
        }
      }
      return;
    }
    if (d.accountAdd !== undefined && !demo && me.actor.role==="admin") {
      formAction="account-add";formId="";
      dialog("Add staff account","Use a separate account for each person.",`<div class="form-grid">${field("name","Name","text",true)}${field("email","Sign-in email","email",true)}${field("role","Role","select",true,"executive",me.actor.role==="admin"?[["executive","Sales executive"],["manager","Sales Manager"],["admin","Admin"],["delivery","Delivery Person"]]:[["executive","Sales executive"],["delivery","Delivery Person"]])}${field("password","Password (at least 14 characters)","password",true)}</div><p class="help">Share the password privately with this person.</p>`,submit("Create account"));return;
    }
    if (d.accountRole && !demo && me.actor.role==="admin") {
      formAction="account-role";formId=d.accountRole;
      dialog("Change role","The person will be signed out. Complete active work and transfer assignments first.",field("role","New role","select",true,d.currentRole??"executive",me.actor.role==="admin"?[["executive","Sales executive"],["manager","Sales Manager"],["admin","Admin"],["delivery","Delivery Person"]]:[["executive","Sales executive"],["delivery","Delivery Person"]]),submit("Save role"));return;
    }
    if (d.accountReset && !demo && me.actor.role==="admin") {
      formAction="account-reset";formId=d.accountReset;
      dialog("Reset password","This signs the person out on all devices.",field("password","New temporary password (at least 14 characters)","password",true),submit("Reset password"));return;
    }
    if (d.accountStatus && !demo && me.actor.role==="admin") {
      const active=d.nextActive === "true";
      if(!active && !window.confirm("Disable this account and sign it out on all devices?"))return;
      await mutateWork(()=>api(`/accounts/${d.accountStatus}/status`,{active},true),active?"Account enabled.":"Account disabled.");return;
    }
    if (d.editShop !== undefined || d.transferShop !== undefined) {
      shopManagementForm(d.transferShop !== undefined);
      return;
    }
    if (d.convertLead !== undefined && !demo && profile) {
      const id=profile.shop.id, version=profile.shop.version;
      if (!window.confirm("Convert this enquiry to a customer? Its visits and follow-ups will be kept.")) return;
      await mutateWork(() => api(`/leads/${id}/convert`,{version},true), "Enquiry converted to customer.");
      return;
    }
    if (d.leadStatus !== undefined && !demo && profile) {
      formAction="lead-status"; formId=profile.shop.id;
      dialog("Update enquiry status",profile.shop.name,field("status","Status","select",true,profile.shop.status,[["New Lead","New"],["Contacted","Contacted"],["Interested","Interested"],["Not Interested","Not interested"]]),submit("Save status"));
      return;
    }
    if (d.addFollowup !== undefined) { addFollowupForm(); return; }
    if (d.audit !== undefined || d.auditPage !== undefined) {
      await auditHistory(Number(d.auditPage ?? 0));
      return;
    }
    if (d.checkout) {
      checkoutForm(d.checkout);
      return;
    }
    if (d.checkin) {
      const shopId = d.checkin;
      await mutateWork(async () => {
        let body = checkinPayloads.get(shopId);
        if (!body) {
          body = { shopId, location: await gps() };
          checkinPayloads.set(shopId, body);
        }
        const result = await api("/checkin", body, true);
        checkinPayloads.delete(shopId);
        return result;
      }, "Check-in recorded.");
      return;
    }
    if (d.duty !== undefined) {
      const label=target.textContent;target.textContent="Loading…";target.disabled=true;
      const range = activeDutyRange();
      try{duty = await api(`/duty?from=${range.from}&to=${range.to}`);}finally{target.textContent=label;target.disabled=false;}
      formAction = "";
      dialog(
        dutyWorker() ? "Your working hours" : "Team working hours",
        "Daily duty, break and net working totals · Asia/Dubai",
        `${dutyWorker() ? dutyCard() : ""}${dutyHistoryPanel(dutyWorker() ? "Your working hours" : "Team working hours")}`,
        button("Close", "data-dismiss"),
      );
      return;
    }
    if (d.dutyAction) {
      if(document.querySelector("[data-delivery-form]")){toast("Save or cancel the delivery form before changing duty.");return;}
      duty = await api("/duty");
      const current = currentDuty();
      await mutateWork(
        () =>
          api(
            `/duty/${d.dutyAction}`,
            { expectedSessionId: current.session?.id ?? null },
            true,
          ),
        d.dutyAction === "start" ? "Duty started." : d.dutyAction === "rest" ? "Break started." : d.dutyAction === "return" ? "You are back on duty." : "Duty ended.",
      );
      return;
    }
    if (d.followup) {
      formAction = `followup:${d.action}`;
      formId = d.followup;
      const f = profile!.followups.find((f) => f.id === formId)!;
      dialog(
        d.action === "assign" ? "Assign follow-up" : d.action === "complete" ? "Complete follow-up" : d.action === "cancel" ? "Cancel follow-up" : "Reschedule follow-up",
        `${date(f.due_date)} · ${person(f.owner_id)}`,
        `<div class="form-grid">${d.action === "assign" ? field("ownerId", "Assign to executive", "select", true, f.owner_id, meta.team.filter(p => p.role === "executive").map(p => [p.id, p.name])) : d.action === "reschedule" ? field("dueDate", "New due date", "date", true, f.due_date < serverDay ? serverDay : f.due_date) : ""}${field("reason", d.action === "complete" ? "Completion note" : "Reason for this change", "textarea", true, d.action === "complete" ? "Follow-up completed" : d.action === "reschedule" ? "Follow-up rescheduled" : "")}</div>`,
        submit(d.action === "cancel" ? "Review cancellation" : "Save follow-up"),
      );
      return;
    }
  } catch (error) {
    showError(error);
  }
});
let searchTimer: ReturnType<typeof setTimeout>;
document.addEventListener("toggle", (event) => {
  const details = event.target as HTMLDetailsElement;
  if (details.matches?.(".filter-options") && details.isConnected) filtersOpen = details.open;
}, true);
document.addEventListener("input", (e) => {
  const input = e.target as HTMLInputElement;
  if (input.hasAttribute("data-find-area")) {
    const term = input.value.trim().toLowerCase();
    let visible = 0;
    document.querySelectorAll<HTMLInputElement>("[data-original-area]").forEach(box=>{
      const match = box.dataset.originalArea!.toLowerCase().includes(term);
      box.closest("label")!.hidden = !match;
      if (match) visible++;
    });
    $("areaMatches").hidden = visible>0;
    return;
  }
  if (formAction === "area-preview" && input.closest("#dialogForm")) clearAreaReview();
  if (input.id === "search") {
    areaIds.clear();
    syncAreaSelection();
    lockAreaRows();
    reads.abort(); epoch++;
    filters.q = input.value;
    filters.page = 0;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void render(), 220);
  }
});
document.addEventListener("change", (e) => {
  const input = e.target as HTMLSelectElement | HTMLInputElement;
  if (input.id === "customerWorkbook" && supervisor()) {
    const file = (input as HTMLInputElement).files?.[0];
    input.value = "";
    if (!file) return;
    if (!/\.xlsx$/i.test(file.name) || file.size > 500000) {
      showError(new Error("Choose an .xlsx file under 500 KB."));
      return;
    }
    if (!window.confirm(`Import customers from "${file.name}"? This adds new customer records.`)) return;
    const reader = new FileReader();
    reader.onerror = () => showError(new Error("The workbook could not be read."));
    reader.onload = () => {
      const workbook = String(reader.result).split(",")[1];
      void mutateWork(async () => {
        const result = await api("/customers/import", { workbook }, true);
        try { meta = await api("/metadata"); } catch { /* The import is already saved. */ }
        toast(`${result.count} customers imported.`);
      }, "Customer import saved.");
    };
    reader.readAsDataURL(file);
    return;
  }
  if (input.dataset.areaId && selectingAreas && supervisor()) {
    if ((input as HTMLInputElement).checked) areaIds.add(input.dataset.areaId);
    else areaIds.delete(input.dataset.areaId);
    syncAreaSelection();
    return;
  }
  if (input.dataset.filter || input.dataset.rangeDate) { areaIds.clear(); syncAreaSelection(); }
  if (input.dataset.dutyPeriod !== undefined) {
    dutyPeriod = input.value;
    const controls = input.closest(".duty-date-filter");
    if (controls) controls.outerHTML = dutyFilterControls();
    if (dutyPeriod !== "custom") {
      const range = activeDutyRange();
      void applyDutyRange(range.from, range.to);
    }
  } else if (input.dataset.dutyFrom !== undefined) {
    dutyFrom = input.value;
  } else if (input.dataset.dutyTo !== undefined) {
    dutyTo = input.value;
  } else if (input.dataset.filter) {
    (filters as any)[input.dataset.filter] = input.value;
    if (view === "visits" && input.dataset.filter === "when" && input.value !== "custom") {
      filters.from = "";
      filters.to = "";
    }
    filters.page = 0;
    void render();
  } else if (input.dataset.rangeDate === "from" || input.dataset.rangeDate === "to") {
    filters[input.dataset.rangeDate] = input.value;
    filters.page = 0;
    void render();
  }
});
$("dialogForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const form = e.currentTarget as HTMLFormElement;
  if (!form.reportValidity()) return;
  const fd = new FormData(form),
    data = Object.fromEntries(fd) as Record<string, string>;
  const action = formAction, id = formId;
  if (!action) return;
  if (action === "area-preview") {
    if (!submitting && !unconfirmed && !areaReview) void reviewArea(data);
    return;
  }
  const continueAdding = action === "customer" && (e as SubmitEvent).submitter?.getAttribute("value") === "another";
  const version = action.startsWith("followup:") ? profile!.followups.find(f => f.id === id)!.version : profile?.shop.version;
  if (action === "shop-update" && !demo) {
    for (const key of ["name","contact","phone","area","location","notes"]) {
      if (data[key] === (form.elements.namedItem(key) as HTMLInputElement).defaultValue) delete data[key];
    }
    if (Object.keys(data).length===1) {
      $("saveErrorDialog").textContent = "Change at least one detail before saving.";
      $("saveErrorDialog").hidden = false;
      return;
    }
  }
  if (action === "transfer" && !window.confirm(`Transfer ${profile!.shop.name} to ${person(data.assignedExecutiveId)}? Existing visits and follow-ups will keep their owners. The transfer and reason will be recorded.`)) return;
  if (action === "followup:cancel" && !window.confirm("Cancel this follow-up? Its history will be kept.")) return;
  void mutateWork(async () => {
    if (action === "checkout")
      await api(
        `/visits/${id}/checkout`,
        {
          ...data,
          orderStatus: data.orderValue ? "Order Received" : "No Order", orderNote: "", orderValue: data.orderValue ? Number(data.orderValue) : null,
          followUpDate: data.followUpDate || null,
        },
        true,
      );
    if (action === "lead" || action === "customer" || action === "enquiry") {
      const customer = action === "customer";
      const result = await api(
        customer ? "/customers" : "/leads",
        action === "lead" ? {
          ...data,
          assignedExecutiveId: me.actor.id,
          checkIn: false,
          gps: { availability: "not_requested" },
        } : { ...data, assignedExecutiveId: data.assignedExecutiveId || null },
        true,
      );
      if (continueAdding) {
        const area = result.shop.area;
        if (!meta.areas.includes(area)) {
          meta.areas.push(area);
          if ($("known-areas")) $("known-areas").append(new Option(area,area));
        }
        if (formAction === "customer") $<HTMLInputElement>("field-area").value = area;
        return;
      }
      selected = result.shop.id;
      view = customer ? "shops" : "leads";
      if (!demo) {
        // Back to list should find the saved record even after an unrelated search.
        filters = {q:result.shop.name, person:"", area:"", status:"", when:"", from:"", to:"", page:0};
        savedScroll.set(view,0);
        if (!meta.areas.includes(result.shop.area)) meta.areas.push(result.shop.area);
      }
    }
    if (action === "shop-update" || action === "transfer") {
      await api(`/shops/${id}/${action === "transfer" ? "transfer" : "update"}`, {...data, version}, true);
      if (!demo && action==="shop-update" && data.area) {
        try { meta = await api("/metadata"); }
        catch { toast("Changes saved. Refresh to reload the area list."); }
        if (filters.area && filters.area !== data.area) { filters.area=""; filters.page=0; }
      }
    }
    if (action === "lead-status") await api(`/leads/${id}/status`, {...data, version}, true);
    if (action === "account-add") await api("/accounts", data, true);
    if (action === "account-reset") await api(`/accounts/${id}/reset-password`, data, true);
    if (action === "account-role") await api(`/accounts/${id}/role`, data, true);
    if (action === "followup-create")
      await api("/followups", data, true);
    if (action.startsWith("followup:")) {
      await api(
        `/followups/${id}${action === "followup:assign" ? "/assign" : ""}`,
        { ...data, ...(action === "followup:assign" ? {} : {action: action.split(":")[1]}), version },
        true,
      );
    }
  }, action === "shop-update" ? "Changes saved." : action === "customer" ? "Customer saved." : action === "enquiry" ? "Enquiry saved." : action === "checkout" ? "Visit completed and saved." : action === "lead" ? "New shop saved. You can now check in." : action.startsWith("followup") ? "Follow-up saved." : action === "account-add" ? "Staff account created." : action === "account-reset" ? "Password reset. Share it privately." : action === "account-role" ? "Role saved. The staff member has been signed out." : "Shop change saved in record history.", continueAdding);
});
window.addEventListener("focus",()=>screenReads.clear());
window.addEventListener("offline", () =>
  toast(
    demo ? "Demo changes stay in this browser. No server connection is needed for the open demo." : "Connection lost. Reconnect before saving; changes are not stored offline.",
  ),
);
window.addEventListener("online", () =>
  toast(
    demo ? "Connection available. Demo records remain in this browser only." : "Connection available. Refresh history and retry any unconfirmed save.",
  ),
);
// Recalculate from saved timestamps and the actual clock; never increment a synthetic counter.
if (demo) setInterval(() => {
  if (document.hidden || !me) return;
  const dayNow=demo.currentDay();
  if (serverDay && dayNow!==serverDay) {
    serverDay=dayNow;
    dashboard=undefined as any;
    demoDayRefreshPending=executive();
    document.querySelectorAll<HTMLInputElement>('#dialogForm input[type="date"]').forEach(input=>input.min=dayNow);
  }
  if (demoDayRefreshPending && !submitting && !fetching && !document.querySelector("[data-delivery-form]") && !($("dialog") as HTMLDialogElement).open) {
    demoDayRefreshPending=false;void render();return;
  }
  if (submitting || fetching || !document.querySelector("[data-duty-clock], #dutyHistoryResults")) return;
  try {
    const current = demo.dutyNow();
    duty = current;
    document.querySelectorAll<HTMLElement>("[data-duty-clock]").forEach(node => { node.textContent = String(current.today?.[node.dataset.dutyClock!] ?? "0h 00m"); });
    const results = $("dutyHistoryResults");
    if (results) { const range=activeDutyRange(); if(range.from&&range.to)results.innerHTML=dutyTable(range.from,range.to); }
  } catch { /* Explicit reload/save actions present storage errors without repeated timer alerts. */ }
}, 1000);
// Keep the visible daily total current for open sessions without polling the API.
setInterval(() => {
  if (document.hidden || !duty.sessions.some((session) => !session.ended_at)) return;
  const results = $("dutyHistoryResults");
  const range = activeDutyRange();
  if (results && range.from && range.to) results.innerHTML = dutyTable(range.from, range.to);
}, 60_000);
bootstrap().catch((error) =>
  loginScreen(
    error instanceof ApiError && error.status === 401
      ? ""
      : error instanceof Error
        ? error.message
        : "Server unavailable.",
  ),
);
