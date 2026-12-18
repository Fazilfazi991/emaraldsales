/** Browser checks against a private, disposable local fixture only. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { migrate, openDatabase } from "../src/database.js";
import { seedSynthetic } from "../src/fixtures.js";
import { createAccount } from "../src/auth.js";
import { application } from "../src/server.js";
import type { Config } from "../src/config.js";

const db = await openDatabase();
await migrate(db);
const fixture = await seedSynthetic(db, 160);
const delivery = {email:"delivery@local.invalid",password:randomUUID(),name:"Test Delivery",role:"delivery" as const};
await createAccount(db,fixture.organizationId,delivery.email,delivery.name,delivery.role,delivery.password);
const config: Config = {host:"127.0.0.1", port:0, origin:"http://127.0.0.1", secure:false,
  dataDir:"", visitPolicy:"approved-v2", dutyPolicy:"approved-v1"};
const server = application(db,config);
await new Promise<void>(resolve=>server.listen(0,config.host,resolve));
config.origin += ":" + (server.address() as {port:number}).port;
const browser = await chromium.launch({channel:process.platform === "win32" ? "msedge" : undefined,headless:true});
const executives = fixture.accounts.filter(a=>a.role==="executive");
try {
  for (const width of [390,1440]) {
    for (const role of ["admin","manager","executive","delivery"]) {
      const account = role==="delivery" ? delivery : fixture.accounts.find(a=>a.role===role)!;
      const page = await browser.newPage({viewport:{width,height:844}});
      const errors: string[] = [];
      page.on("pageerror",e=>errors.push(e.message));
      page.setDefaultTimeout(12000);
      const nav = async (view:string) => {
        await page.locator('nav:visible [data-view="'+view+'"]').click();
        await page.locator("#search").waitFor();
        await page.waitForFunction(()=>!document.querySelector("#content[aria-busy]"));
      };
      await page.goto(config.origin);
      await page.locator("#email").fill(account.email);
      await page.locator("#password").fill(account.password);
      await page.getByRole("button",{name:"Sign in",exact:true}).click();
      await page.locator("nav:visible [data-view=dashboard]").waitFor();
      if (role==="delivery") {
        await page.getByRole("heading",{name:"Your duty",exact:true}).waitFor();
        assert.equal(await page.locator("[data-add],[data-view=leads],[data-view=shops],[data-area-start]").count(),0);
      } else if (role==="executive") {
        await nav("shops");
        assert.equal(await page.locator("[data-add]").innerText(),"＋ Add New Shop");
        assert.equal(await page.locator("[data-area-start]").count(),0);
        await page.locator("[data-add]").click();
        assert.equal(await page.locator("#field-assignedExecutiveId").count(),0);
        await page.locator("#field-name").fill("Self-assigned fixture "+width);
        await page.locator("#field-area").fill("Dubai");
        await page.getByRole("button",{name:"Save New Shop"}).click();
        await page.locator(".hero-shop").waitFor();
        assert.equal(await page.locator(".fact strong").first().innerText(),account.name);
        assert.equal(await page.locator(".fact strong").nth(1).innerText(),"New Lead");
      } else {
        await nav("shops");
        const prefix = "Batch "+role+" "+width;
        const originalArea = prefix+" NORTH";
        const nextArea = prefix+" North";
        const modal = page.locator("#dialog[open]");
        const again = modal.getByRole("button",{name:"Save & Add New",exact:true});
        const current = async () => (await db.query<any>(`SELECT
          (SELECT count(*)::int FROM shops WHERE status='Customer') customers,
          (SELECT count(*)::int FROM shops WHERE status<>'Customer') enquiries,
          (SELECT count(*)::int FROM visits) visits`)).rows[0];
        const before = await current();
        await page.locator("[data-add]").click();
        await modal.locator("#field-area").fill(originalArea);
        await modal.locator("#field-assignedExecutiveId").selectOption(executives[0].id);
        const clearFields = ["name","contact","phone","location","notes"];
        for(let i=1;i<=5;i++) {
          const values = [prefix+" "+i,"Contact "+i,"0001234","Test address","Fixture notes"];
          for(const [index,key] of clearFields.entries()) await modal.locator("#field-"+key).fill(values[index]);
          if (i===1) {
            await modal.locator("#field-phone").fill("invalid");
            await again.click();
            await modal.locator("#saveErrorDialog").waitFor();
            assert.equal(await modal.locator("#field-name").inputValue(),values[0]);
            await modal.locator("#field-phone").fill(values[2]);
          }
          if (i===2) {
            await page.route("**/api/customers",async route=>{
              const response = await route.fetch();
              assert.equal(response.status(),200);
              await route.abort("failed");
            },{times:1});
            await again.click();
            await modal.locator("[data-retry-save]").waitFor();
            for(const [index,key] of clearFields.entries()) assert.equal(await modal.locator("#field-"+key).inputValue(),values[index]);
            await modal.locator("[data-retry-save]").click();
          } else if(i===3) {
            await again.evaluate(b=>{(b as HTMLButtonElement).click();(b as HTMLButtonElement).click();});
          } else await again.click();
          await page.waitForFunction(()=>document.activeElement?.id==="field-name" && !(document.activeElement as HTMLInputElement).value);
          await modal.getByText("Customer saved successfully.",{exact:true}).waitFor();
          for(const key of clearFields) assert.equal(await modal.locator("#field-"+key).inputValue(),"");
          assert.equal(await modal.locator("#field-area").inputValue(),originalArea);
          assert.equal(await modal.locator("#field-assignedExecutiveId").inputValue(),executives[0].id);
        }
        assert.deepEqual(await current(),{...before,customers:before.customers+5});
        await modal.locator("[data-dismiss]").first().click();
        await page.waitForFunction(()=>!document.querySelector("#content[aria-busy]"));
        await page.locator("[data-area-start]").click();
        await page.locator("[data-area-all]").click();
        await page.getByText("40 selected",{exact:true}).waitFor();
        await page.locator('[data-page="1"]').click();
        await page.locator('[data-page="0"]:enabled').waitFor();
        assert.equal(await page.locator("[data-area-id]:checked").count(),0);
        await page.locator("[data-area-id]").first().check();
        await page.getByText("41 selected",{exact:true}).waitFor();
        await page.locator("#search").fill(prefix);
        await page.locator(".results").filter({hasText:"5 shops"}).waitFor();
        await page.getByText("0 selected",{exact:true}).waitFor();
        await page.locator("[data-area-all]").click();
        await page.locator("[data-area-clear]").click();
        await page.getByText("0 selected",{exact:true}).waitFor();
        await page.locator("[data-area-all]").click();
        await page.getByText("5 selected",{exact:true}).waitFor();
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        await page.locator('[data-area-mode="selected"]').click();
        await modal.locator("#field-area").fill(nextArea);
        await modal.getByText("Preview changes").click();
        await modal.getByText("5 to update · 5 customers · 0 enquiries").waitFor();
        if (role==="admin" && width===390) {
          await db.query("UPDATE shops SET version=version+1 WHERE name=$1",[prefix+" 1"]);
          await modal.locator("[data-area-confirm]").click();
          await modal.getByText(/Records changed/).waitFor();
          assert.equal((await db.query("SELECT id FROM shops WHERE area=$1",[nextArea])).rows.length,0);
          await modal.getByText("Preview changes").click();
          await modal.getByText("5 to update · 5 customers · 0 enquiries").waitFor();
        }
        await modal.locator("[data-area-confirm]").click();
        await page.locator("[data-area-start]").waitFor();
        await page.locator('[data-label="AREA"]').filter({hasText:nextArea}).first().waitFor();
        assert.deepEqual(await page.locator('[data-label="AREA"]').allTextContents(),Array(5).fill(nextArea));
        await nav("leads");
        await page.locator("[data-add]").click();
        await modal.locator("#field-name").fill(prefix+" Enquiry");
        await modal.locator("#field-area").fill(nextArea);
        await modal.getByText("Save Enquiry",{exact:true}).click();
        await page.locator("[data-back]").click();
        await page.locator("[data-area-start]").click();
        await page.locator('[data-area-mode="rename"]').click();
        await modal.locator("#field-oldArea").selectOption(nextArea);
        await modal.locator("#field-scope").selectOption("both");
        await modal.locator("#field-area").fill(originalArea);
        await modal.getByText("Preview changes").click();
        await modal.getByText("6 to update · 5 customers · 1 enquiry").waitFor();
        const loseRename = role==="manager" && width===1440;
        if (loseRename) await page.route("**/api/areas/apply",async route=>{
          assert.equal((await route.fetch()).status(),200);
          await route.abort("failed");
        },{times:1});
        await modal.locator("[data-area-confirm]").click();
        if (loseRename) await modal.locator("[data-retry-save]").click();
        await modal.waitFor({state:"hidden"});
        await page.locator("[data-area-start]").waitFor();
        assert.equal(await page.locator('[data-label="AREA"]').innerText(),originalArea);
        const areaOptions = await page.locator('[data-filter="area"] option').allTextContents();
        assert.ok(areaOptions.includes(originalArea) && !areaOptions.includes(nextArea));
        const moved = await db.query("SELECT id FROM shops WHERE area=$1",[originalArea]);
        assert.equal(moved.rows.length,6);
        console.log("PASS",role,width,"five consecutive saves, validation, lost response, double click, selection, both scopes");
        for (const customer of [true,false]) {
          const label = customer ? "Customer" : "Enquiry";
          const view = customer ? "shops" : "leads";
          const name = [label,role,width,"Fictional"].join(" ");
          await nav(view);
          const add = page.getByRole("button",{name:"+ Add "+label,exact:true});
          await add.click();
          const form = page.locator("#dialog[open]");
          await form.waitFor();
          assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
          assert.ok(await form.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
          assert.equal(await form.locator("[required]").count(),2);
          await form.getByLabel(label+" / Shop Name").fill(name);
          await form.getByLabel("Area").fill("Dubai");
          await form.getByLabel("Contact Person").fill("Test contact");
          await form.getByLabel(customer?"Phone Number":"Phone / WhatsApp").fill("000123456");
          if (customer) await form.getByLabel("Location / Address").fill("Test address");
          else assert.equal(await form.locator("#field-location").count(),0);
          const assigned = form.getByLabel("Assigned Sales Executive");
          assert.deepEqual((await assigned.locator("option").allTextContents()).sort(),
            ["Unassigned",...executives.map(a=>a.name)].sort());
          const owner = executives[customer?0:1];
          await assigned.selectOption(owner.id);
          await form.getByLabel("Notes").fill("Fixture discussion");
          const lost = width===390 && role==="manager" && customer;
          if (lost) await page.route("**/api/customers",async route=>{
            const reply=await route.fetch();
            assert.equal(reply.status(),200);
            await route.abort("failed");
          },{times:1});
          await form.getByRole("button",{name:"Save "+label,exact:true}).click();
          if (lost) await form.locator("[data-retry-save]").click();
          await page.getByText(label+" saved.",{exact:true}).waitFor();
          await page.getByRole("heading",{name,exact:true}).waitFor();
          assert.equal(await page.locator("[data-checkin]").count(),0);
          assert.equal(await page.locator(".fact strong").first().innerText(),owner.name);
          assert.equal(await page.locator(".fact strong").nth(1).innerText(),customer?"Customer":"New Lead");
          await page.getByText("Added by "+account.name,{exact:true}).waitFor();
          await page.locator("[data-audit]").click();
          await form.getByText(label+" created",{exact:true}).waitFor();
          await form.locator("[data-dismiss]").first().click();
          await page.locator("[data-back]").click();
          await page.getByRole("button",{name,exact:true}).waitFor();
          assert.equal(await page.locator("[data-shop]").count(),1);
          await page.reload();
          await nav(view);
          await page.locator("#search").fill(name);
          await page.locator(".results").filter({hasText:/^1 (shops|leads)$/}).waitFor();
          await page.getByRole("button",{name,exact:true}).click();
          await page.getByText("Fixture discussion",{exact:true}).waitFor();
          if (customer) await page.getByText("Test address",{exact:true}).waitFor();
          await page.getByRole("button",{name:"Edit "+label,exact:true}).click();
          const address = "Updated address "+name;
          await form.getByLabel("Location / Address").fill(address);
          await form.getByLabel("Reason for this change").fill("Correct address");
          await form.getByRole("button",{name:"Save Changes",exact:true}).click();
          await page.getByText(address,{exact:true}).waitFor();
          await page.reload();
          await nav(view);
          await page.locator("#search").fill(name);
          await page.getByRole("button",{name,exact:true}).click();
          await page.getByText(address,{exact:true}).waitFor();
          await page.locator("[data-audit]").click();
          await form.getByText("Shop details changed",{exact:true}).waitFor();
          await form.locator("[data-dismiss]").first().click();
          console.log("PASS",role,width,label,"saved, assigned, audited, reopened",lost?"after lost response":"");
        }
      }
      if (role==="admin" || role==="manager") {
        const prefix = "Batch "+role+" "+width;
        const original = prefix+" NORTH";
        const second = prefix+" EAST";
        await db.query("UPDATE shops SET area=$1 WHERE name=$2",[second,prefix+" Enquiry"]);
        await nav("shops");
        await page.getByRole("button",{name:"Edit Area Names",exact:true}).click();
        const form = page.locator("#dialog[open]");
        await form.getByLabel("Find an area").fill(original);
        await form.getByLabel("New name for "+original,{exact:true}).fill(prefix+" North");
        await form.getByLabel("Find an area").fill(second);
        await form.getByLabel("New name for "+second,{exact:true}).fill(prefix+" East");
        assert.ok(await form.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
        await form.getByText("Preview changes",{exact:true}).click();
        await form.getByText("6 to update · 5 customers · 1 enquiry").waitFor();
        await form.locator("[data-area-confirm]").click();
        await form.waitFor({state:"hidden"});
        await page.locator("[data-area-names]").waitFor();
        const areas=await page.locator('[data-filter="area"] option').allTextContents();
        assert.ok(areas.includes(prefix+" North") && areas.includes(prefix+" East"));
        assert.ok(!areas.includes(original) && !areas.includes(second));
        console.log("PASS",role,width,"address edits after reload and two area name corrections in one save");
      }
      assert.deepEqual(errors,[]);
      await page.close();
      console.log("PASS",role,width,"permissions");
    }
  }
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise<void>(resolve=>server.close(()=>resolve()));
  await db.close();
}
