import { randomUUID } from "node:crypto";
import { z } from "zod";
import { hashToken } from "./auth.js";
import { readQuery, type Queryable } from "./database.js";
import { Fault, management, type Actor } from "./domain.js";
import type { CRM } from "./service.js";

const destination = z.string().trim().min(1).max(100);
const kind = z.enum(["customer", "lead"]);
const change = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("names"), scope: z.enum(["customer","lead","both"]),
    names: z.array(z.object({oldArea:z.string().min(1).max(100),newArea:destination}).strict())
      .min(1).refine(items => new Set(items.map(item=>item.oldArea)).size === items.length),
  }).strict(),
  z.object({
    mode: z.literal("selected"), scope: kind, newArea: destination,
    ids: z.array(z.string().uuid()).min(1).max(5000)
      .refine(ids => new Set(ids).size === ids.length),
  }).strict(),
  z.object({
    mode: z.literal("rename"), scope: z.enum(["customer", "lead", "both"]),
    oldArea: z.string().min(1), newArea: destination,
  }).strict(),
]);
type Change = z.infer<typeof change>;
type Target = {id: string; version: number; area: string; status: string; name: string};
const stale = () => new Fault(409, "STALE_PREVIEW", "Records changed. Review a fresh preview before saving.");

async function snapshot(db: Queryable, actor: Actor, plan: Change, lock: boolean) {
  const names = new Map(plan.mode === "names" ? plan.names.map(item=>[item.oldArea,item.newArea] as const) : []);
  const selected = plan.mode === "selected";
  const {rows} = await readQuery<Target>(db,
    `SELECT id,version,area,status,name FROM shops
     WHERE organization_id=$1 AND ($2::text='both' OR (status='Customer')=($2='customer'))
       AND ${selected ? "id=ANY($3::uuid[])" : plan.mode === "names" ? "area=ANY($3::text[])" : "area=$3"}
     ORDER BY id ${lock ? "FOR UPDATE" : ""}`,
    [actor.organizationId, plan.scope, selected ? plan.ids : plan.mode==="names" ? [...names.keys()] : plan.oldArea]);
  if (selected && rows.length !== plan.ids.length) throw stale();
  // Include unchanged selections too: a later edit must invalidate the entire preview.
  const token = hashToken(JSON.stringify([actor.organizationId, actor.id, plan,
    rows.map(r => [r.id,r.version,r.area,r.status])]));
  // Resolve from the original area once, even when a destination is itself renamed.
  const targets = rows.map(row=>({...row,newArea:plan.mode==="names" ? names.get(row.area)! : plan.newArea}))
    .filter(row=>row.area!==row.newArea);
  const customers = targets.filter(row => row.status === "Customer").length;
  const counts = { customers, enquiries: targets.length - customers, total: targets.length };
  return {token, targets, counts};
}

export async function previewArea(crm: CRM, actor: Actor, body: unknown) {
  management(actor);
  const plan = change.parse(body);
  const {token, targets, counts} = await snapshot(crm.db, actor, plan, false);
  if (plan.mode === "names") {
    const changes = plan.names.map(item=>({...item,customers:0,enquiries:0}));
    const byName = new Map(changes.map(item=>[item.oldArea,item]));
    for (const row of targets) byName.get(row.area)![row.status==="Customer"?"customers":"enquiries"]++;
    return {...counts,token,changes};
  }
  return {...counts, token, newArea: plan.newArea,
    examples: targets.slice(0,5).map(({name,area})=>({name,area}))};
}

export function applyArea(crm: CRM, actor: Actor, key: string | undefined, body: unknown) {
  management(actor);
  const data = z.object({plan: change, token: z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(body);
  return crm.mutate(actor,key,"shop.area.bulk",data,async tx => {
    const {token, targets, counts} = await snapshot(tx,actor,data.plan,true);
    if (token !== data.token) throw stale();
    if (!targets.length) throw new Fault(422,"NO_CHANGE","No records need this change.");
    const batchId = randomUUID();
    // Only locked, previewed IDs can change. Insert one event per profile in the same statement.
    const result = await tx.query<{count:number}>(`
      WITH original AS (
        SELECT * FROM jsonb_to_recordset($1::jsonb) AS r(id uuid, version int, area text, destination text)
      ), changed AS (
        UPDATE shops s SET area=r.destination, version=s.version+1, updated_at=now()
        FROM original r WHERE s.organization_id=$2 AND s.id=r.id AND s.version=r.version AND s.area=r.area
        RETURNING s.id, s.organization_id, s.version, r.area AS previous, s.area AS current_area
      ), logged AS (
        INSERT INTO audit_events(id,organization_id,actor_id,action,entity_type,entity_id,details)
        SELECT gen_random_uuid(),organization_id,$3,'shop.area.bulk','shop',id,
          jsonb_build_object('batchId',$4::uuid,'previousArea',previous,'newArea',current_area,'version',version)
        FROM changed RETURNING entity_id
      ) SELECT count(*)::int AS count FROM logged`,
      [JSON.stringify(targets.map(({id,version,area,newArea})=>({id,version,area,destination:newArea}))),
        actor.organizationId,actor.id,batchId]);
    if (result.rows[0].count !== counts.total) throw stale();
    return {...counts,batchId};
  });
}
