import {requestTiming,timing,flushProfiles} from "./performance.js";
import {
  createServer,
  type IncomingMessage,
  type RequestListener,
} from "node:http";
import { isIP } from "node:net";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { ZodError, z } from "zod";
import { openDatabase, readQuery, type Database } from "./database.js";
import { config, type Config } from "./config.js";
import { readSession, login, hashToken } from "./auth.js";
import {Administration} from "./admin.js";
import { CRM, audit } from "./service.js";
import { applyArea, previewArea } from "./area-changes.js";
import { Reports, type ReportKind } from "./reports.js";
import { Fault, type DutyAction } from "./domain.js";

async function jsonBody(req: IncomingMessage, limit = 32768) {
  if (!req.headers["content-type"]?.startsWith("application/json"))
    throw new Fault(415, "JSON_REQUIRED", "Use application/json.");
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit)
      throw new Fault(413, "TOO_LARGE", "Request exceeds " + limit / 1024 + "KB.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Fault(400, "INVALID_JSON", "Invalid JSON body.");
  }
}
export function application(db: Database, settings: Config) {
  return createServer(requestHandler(db, settings));
}
export function requestHandler(db: Database, settings: Config): RequestListener {
  const crm = new CRM(db, settings);
  const reports = new Reports(db);
  const cookie = (value: string, age = 43200) =>
    `emerald_session=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${settings.secure ? "; Secure" : ""}`;
  return (req, res) => requestTiming(req,res,async () => {
    const requestId = randomUUID();
    res.setHeader("X-Request-Id", requestId);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    res.setHeader(
      "Permissions-Policy",
      "geolocation=(self), camera=(), microphone=()",
    );
    const send = async (status: number, data: unknown) => {
      await flushProfiles();
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify(data));
    };
    try {
      const url = new URL(req.url ?? "/", settings.origin),
        path = url.pathname,
        method = req.method;
      // A single exact origin for local access also prevents cross-site writes and DNS rebinding.
      if (req.headers.host !== new URL(settings.origin).host)
        throw new Fault(
          403,
          "INVALID_HOST",
          "Use the configured application URL.",
        );
      if (
        method !== "GET" &&
        method !== "HEAD" &&
        req.headers.origin !== settings.origin
      )
        throw new Fault(
          403,
          "ORIGIN_DENIED",
          "Use this application to submit changes.",
        );
      if (!path.startsWith("/api/")) {
        if (method !== "GET" && method !== "HEAD")
          throw new Fault(405, "METHOD_NOT_ALLOWED", "Method not allowed.");
        const assets: Record<string, [string, string]> = {
          "/": ["index.html", "text/html; charset=utf-8"],
          "/app.js": ["emerald-client.js", "text/javascript; charset=utf-8"],
          "/style.css": ["style.css", "text/css; charset=utf-8"],
          "/brand.png": ["brand.png", "image/png"],
          "/favicon.svg": ["favicon.svg", "image/svg+xml"],
        };
        const publicAsset=path.match(/^\/assets\/(emerald-(?:client-[a-f0-9]{12}\.js|style-[a-f0-9]{12}\.css))$/);
        const asset = assets[path] ?? (publicAsset ? [`../public/assets/${publicAsset[1]}`,path.endsWith('.js')?'text/javascript; charset=utf-8':'text/css; charset=utf-8'] : undefined);
        if (!asset) throw new Fault(404, "NOT_FOUND", "Page not found.");
        res.setHeader("Content-Type", asset[1]);
        const bytes = await readFile(
          new URL(`../dist/${asset[0]}`, import.meta.url),
        );
        res.end(method === "HEAD" ? undefined : bytes);
        return;
      }
      if (path === "/api/login" && method === "POST") {
        const body = z
          .object({
            email: z.string().email().max(254),
            password: z.string().min(1).max(128),
          })
          .strict()
          .parse(await jsonBody(req));
        const session = await login(
          db,
          body.email,
          body.password,
          clientAddress(req, settings),
        );
        res.setHeader("Set-Cookie", cookie(session.token));
        await send(200, { csrf: session.csrf });
        return;
      }
      const session = await readSession(db, req.headers.cookie);
      if (method !== "GET" && req.headers["x-csrf-token"] !== session.csrf)
        throw new Fault(
          403,
          "CSRF_DENIED",
          "Your form session is invalid. Reload and try again.",
        );
      const key =
        typeof req.headers["idempotency-key"] === "string"
          ? req.headers["idempotency-key"]
          : undefined;
      const actor = session.actor;
      const perf=timing();if(perf)perf.allowed=perf.requested&&(actor.role==="manager"||actor.role==="admin")&&!path.endsWith("/export");
      if (actor.role === "delivery" && !["/api/me","/api/metadata","/api/logout","/api/duty","/api/duty/start","/api/duty/rest","/api/duty/return","/api/duty/end"].includes(path))
        throw new Fault(403, "FORBIDDEN", "This account currently supports duty attendance only.");
      if (path === "/api/customers/import" && method === "POST") {
        if (actor.role !== "admin" && actor.role !== "manager") throw new Fault(403,"FORBIDDEN","Only Admin and Sales Manager can import customers.");
        await send(200, await crm.importCustomers(actor, key, await jsonBody(req, 704000)));
        return;
      }
      const listDownload = path.match(/^\/api\/(customers|visits)\/(export|template)$/);
      if (method === "GET" && listDownload) {
        if (actor.role !== "admin" && actor.role !== "manager") throw new Fault(403,"FORBIDDEN","Only Admin and Sales Manager can download these files.");
        const customers = listDownload[1] === "customers";
        const template = customers && listDownload[2] === "template";
        if (!template && listDownload[2] !== "export") throw new Fault(404,"NOT_FOUND","File not found.");
        const format = template ? "xlsx" : z.enum(["xlsx","pdf"]).parse(url.searchParams.get("format"));
        let bytes: Buffer;
        if (template) {
          bytes = await (await import("./customer-workbook.js")).customerTemplate();
        } else {
          const params = url.searchParams;
          params.set("kind", "customer");
          const { rows, total } = customers ? await crm.listShops(actor, params, true) : await crm.visits(actor, params, db, true);
          if (total > 2000) throw new Fault(422,"EXPORT_TOO_LARGE","Narrow the filters to 2,000 records or fewer.");
          const asOf = new Date();
          const keys = customers
            ? [["name","Customer"],["area","Area"],["contact","Contact person"],["phone","Phone"],["location","Address"],["visit_count","Visits"]]
            : [["shop_name","Shop"],["area","Area"],["visitor_name","Employee"],["checked_in_at","Check in (UAE)"],["checked_out_at","Check out (UAE)"],["outcome","Outcome"],["notes","Notes"]];
          const time = new Intl.DateTimeFormat("en-AE",{timeZone:"Asia/Dubai",dateStyle:"medium",timeStyle:"short"});
          const report = {
            kind:listDownload[1], title:customers ? "Customer report" : "Visit history",
            from:params.get("from") || "Any date",to:params.get("to") || "Any date",
            person:null,timeZone:"Asia/Dubai",asOf,total,
            notes:params.getAll("area").length ? [`Areas: ${params.getAll("area").join(", ")}`] : [],
            columns:keys.map(([key,label])=>({key,label})),
            rows:customers ? rows : rows.map(row=>({...row,
              checked_in_at:time.format(new Date(row.checked_in_at)),
              checked_out_at:row.checked_out_at ? time.format(new Date(row.checked_out_at)) : "Ongoing",
            })),
          };
          const { excelReport, pdfReport } = await import("./report-downloads.js");
          bytes = format === "xlsx" ? await excelReport(report) : await pdfReport(report);
          await db.transaction(tx => audit(tx,actor,"report.download","report",randomUUID(),{kind:report.kind,format,records:total}));
        }
        res.setHeader("Content-Type",format === "xlsx" ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "application/pdf");
        res.setHeader("Content-Disposition",`attachment; filename="emerald-${template ? "customer-template" : listDownload[1]}.${format}"`);
        res.end(bytes);
        return;
      }
      const reportRoute = path.match(/^\/api\/reports\/(activity|duty|followups)(\/export)?$/);
      if (reportRoute && method === "GET") {
        const kind = reportRoute[1] as ReportKind;
        if (reportRoute[2]) {
          const format = z.enum(["xlsx", "pdf"]).parse(url.searchParams.get("format"));
          const data = await reports.exportRows(actor, kind, url.searchParams);
          const {excelReport,pdfReport}=await import("./report-downloads.js");
          const bytes = format === "xlsx" ? await excelReport(data) : await pdfReport(data);
          await db.transaction(tx => audit(tx, actor, "report.download", "report", randomUUID(), { kind, format, from: data.from, to: data.to, person: data.person, scope: url.searchParams.get("scope") ?? "range", records: data.total }));
          res.setHeader("Content-Type", format === "xlsx" ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "application/pdf");
          res.setHeader("Content-Disposition", `attachment; filename="emerald-${kind}-${data.from}-${data.to}.${format}"`);
          res.setHeader("Content-Length", bytes.length);
          res.end(bytes);
        } else {
          await send(200, await reports[kind](actor, url.searchParams));
        }
        return;
      }
      if (path === "/api/me" && method === "GET") {
        await send(200, {
          actor,
          csrf: session.csrf,
          policies: { visit: settings.visitPolicy, duty: settings.dutyPolicy },
          timezone: "Asia/Dubai",
        });
        return;
      }
      if (path === "/api/logout" && method === "POST") {
        await db.query("DELETE FROM sessions WHERE token_hash=$1", [
          hashToken(session.token),
        ]);
        res.setHeader("Set-Cookie", cookie("", 0));
        await send(200, { ok: true });
        return;
      }
      if (path === "/api/dashboard" && method === "GET") {
        await send(200, await crm.dashboard(actor,url.searchParams.get("summary")==="true"&&(actor.role==="manager"||actor.role==="admin")));
        return;
      }
      if (path === "/api/metadata" && method === "GET") {
        if(actor.role==="delivery"){await send(200,{team:[{id:actor.id,name:actor.name,role:actor.role}],areas:[]});return;}
        const data=(await readQuery<{team:unknown[];areas:string[]}>(db,`SELECT
          COALESCE((SELECT jsonb_agg(to_jsonb(t) ORDER BY t.name) FROM (SELECT u.id,u.name,m.role FROM users u JOIN memberships m ON m.user_id=u.id WHERE m.organization_id=$1 AND u.active) t),'[]'::jsonb) AS team,
          COALESCE((SELECT jsonb_agg(a.area ORDER BY a.area) FROM (SELECT DISTINCT area FROM shops WHERE organization_id=$1) a),'[]'::jsonb) AS areas`,[actor.organizationId])).rows[0];
        await send(200,data);return;
      }
      if (method === "POST" && (path === "/api/areas/preview" || path === "/api/areas/apply")) {
        const body = await jsonBody(req, 256 * 1024);
        await send(200, path.endsWith("/preview") ? await previewArea(crm,actor,body) : await applyArea(crm,actor,key,body));
        return;
      }
      if (path === "/api/shops" && method === "GET") {
        await send(200, await crm.listShops(actor, url.searchParams));
        return;
      }
      const shop = path.match(/^\/api\/shops\/([^/]+)$/);
      if (shop && method === "GET") {
        await send(200, await crm.profile(actor, z.string().uuid().parse(shop[1])));
        return;
      }
      const shopAudit = path.match(/^\/api\/shops\/([^/]+)\/audit$/);
      if (shopAudit && method === "GET") {
        await send(200, await crm.shopAudit(actor, z.string().uuid().parse(shopAudit[1]), url.searchParams));
        return;
      }
      const shopChange = path.match(/^\/api\/shops\/([^/]+)\/(update|transfer)$/);
      if (shopChange && method === "POST") {
        const id = z.string().uuid().parse(shopChange[1]);
        const body = await jsonBody(req);
        await send(200, shopChange[2] === "update" ? await crm.updateShop(actor, key, id, body) : await crm.transferShop(actor, key, id, body));
        return;
      }
      if (path === "/api/visits" && method === "GET") {
        await send(200, await crm.visits(actor, url.searchParams));
        return;
      }
      if (path === "/api/checkin" && method === "POST") {
        await send(200, await crm.checkin(actor, key, await jsonBody(req)));
        return;
      }
      const checkout = path.match(/^\/api\/visits\/([^/]+)\/checkout$/);
      if (checkout && method === "POST") {
        await send(
          200,
          await crm.checkout(
            actor,
            key,
            z.string().uuid().parse(checkout[1]),
            await jsonBody(req),
          ),
        );
        return;
      }
      if (path === "/api/customers" && method === "POST") {
        await send(200, await crm.customer(actor, key, await jsonBody(req)));
        return;
      }
      if (path === "/api/leads" && method === "POST") {
        await send(200, await crm.lead(actor, key, await jsonBody(req)));
        return;
      }
      const conversion = path.match(/^\/api\/leads\/([^/]+)\/convert$/);
      if (conversion && method === "POST") {
        await send(200, await crm.convertLead(actor, key, z.string().uuid().parse(conversion[1]), await jsonBody(req)));
        return;
      }
      const leadStatus = path.match(/^\/api\/leads\/([^/]+)\/status$/);
      if (leadStatus && method === "POST") {
        await send(200, await crm.updateLeadStatus(actor, key, z.string().uuid().parse(leadStatus[1]), await jsonBody(req)));
        return;
      }
      const followup = path.match(/^\/api\/followups\/([^/]+)$/);
      if (path === "/api/followups" && method === "POST") {
        await send(200, await crm.createFollowup(actor, key, await jsonBody(req)));
        return;
      }
      const followupAssign = path.match(/^\/api\/followups\/([^/]+)\/assign$/);
      if (followupAssign && method === "POST") {
        await send(200, await crm.assignFollowup(actor, key, z.string().uuid().parse(followupAssign[1]), await jsonBody(req)));
        return;
      }
      if (followup && method === "POST") {
        await send(
          200,
          await crm.updateFollowup(
            actor,
            key,
            z.string().uuid().parse(followup[1]),
            await jsonBody(req),
          ),
        );
        return;
      }
      if (path === "/api/duty" && method === "GET") {
        await send(
          200,
          await crm.dutyHistory(
            actor,
            url.searchParams.get("person") ?? undefined,
            url.searchParams.get("from") ?? undefined,
            url.searchParams.get("to") ?? undefined,
          ),
        );
        return;
      }
      const duty = path.match(/^\/api\/duty\/(start|rest|return|end)$/);
      if (duty && method === "POST") {
        await send(
          200,
          await crm.duty(
            actor,
            key,
            duty[1] as DutyAction,
            await jsonBody(req),
          ),
        );
        return;
      }
      if (path.startsWith('/api/admin/') && method==='GET') {
        const admin=new Administration(db);
        if(path==='/api/admin/overview') await send(200,await admin.overview(actor,url.searchParams));
        else if(path==='/api/admin/employees') await send(200,await admin.employees(actor,url.searchParams));
        else if(path==='/api/admin/history') await send(200,await admin.history(actor,url.searchParams));
        else throw new Fault(404,'NOT_FOUND','Admin page not found.');
        return;
      }
      if (path === "/api/accounts" && method === "GET") {
        await send(200, await crm.accounts(actor,url.searchParams));
        return;
      }
      if (path === "/api/accounts" && method === "POST") {
        await send(200, await crm.addAccount(actor, key, await jsonBody(req)));
        return;
      }
      const accountChange=path.match(/^\/api\/accounts\/([^/]+)\/(status|reset-password|role)$/);
      if(accountChange && method === "POST") {
        const id=z.string().uuid().parse(accountChange[1]), body=await jsonBody(req);
        await send(200,accountChange[2]==="status" ? await crm.setAccountActive(actor,key,id,body) : accountChange[2]==="role" ? await crm.setAccountRole(actor,key,id,body) : await crm.resetAccountPassword(actor,key,id,body));
        return;
      }
      // Corrections, generic exports/imports and lead conversion still need explicit policies.
      if (
        /^\/api\/(imports|exports|corrections|assignments|conversions)(\/|$)/.test(
          path,
        )
      )
        throw new Fault(
          409,
          "POLICY_PENDING",
          "This operation is unavailable pending its business policy and implementation.",
        );
      throw new Fault(404, "NOT_FOUND", "API route not found.");
    } catch (error) {
      if (error instanceof Fault) {
        await send(error.status, {
          error: { code: error.code, message: error.message },
          requestId,
        });
        return;
      }
      if (error instanceof ZodError) {
        await send(422, {
          error: {
            code: "VALIDATION",
            message: "Please check the submitted fields.",
            fields: error.issues.map((i) => ({
              path: i.path.join("."),
              message: i.message,
            })),
          },
          requestId,
        });
        return;
      }
      // No request bodies, cookies, passwords or location coordinates in logs.
      console.error(
        JSON.stringify({
          requestId,
          error: "REQUEST_FAILED",
        }),
      );
      await send(500, {
        error: {
          code: "INTERNAL",
          message:
            "The server could not confirm this action. Retry with the same request key.",
        },
        requestId,
      });
    }
  });
}
export function clientAddress(req: IncomingMessage, settings: Config) {
  if (settings.trustedProxy !== "vercel") return req.socket.remoteAddress ?? "unknown";
  // Trusted only inside the explicitly gated Vercel runtime; the edge overwrites this header.
  const value = req.headers["x-vercel-forwarded-for"];
  if (typeof value !== "string" || !isIP(value.trim()))
    throw new Fault(503, "CLIENT_ADDRESS_UNAVAILABLE", "Sign-in is temporarily unavailable. Please try again shortly.");
  return value.trim();
}
if (!process.env.VERCEL && process.argv[1] === fileURLToPath(import.meta.url)) {
  const settings = config(),
    db = await openDatabase(settings.dataDir);
  const applied = (
    await db.query<{ name: string }>(
      "SELECT name FROM schema_migrations WHERE name='003_phase2_visits_and_shop_versions.sql'",
    )
  ).rows;
  if (!applied.length) {
    await db.close();
    throw new Error("Run pnpm db:migrate first.");
  }
  const server = application(db, settings);
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.listen(settings.port, settings.host, () =>
    console.log(`Emerald CRM: ${settings.origin} (synthetic local workspace)`),
  );
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () =>
      server.close(() => {
        void db.close().then(() => process.exit(0));
      }),
    );
}
