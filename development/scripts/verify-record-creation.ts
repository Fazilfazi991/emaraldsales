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
const fixture = await seedSynthetic(db, 36);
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
        assert.equal(await page.locator("[data-add],[data-view=leads],[data-view=shops]").count(),0);
      } else if (role==="executive") {
        await nav("shops");
        assert.equal(await page.locator("[data-add]").innerText(),"＋ Add New Shop");
        await page.locator("[data-add]").click();
        assert.equal(await page.locator("#field-assignedExecutiveId").count(),0);
        await page.locator("#field-name").fill("Self-assigned fixture "+width);
        await page.locator("#field-area").fill("Dubai");
        await page.getByRole("button",{name:"Save New Shop"}).click();
        await page.locator(".hero-shop").waitFor();
        assert.equal(await page.locator(".fact strong").first().innerText(),account.name);
        assert.equal(await page.locator(".fact strong").nth(1).innerText(),"New Lead");
      } else {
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
          if (customer) await page.getByText(/Test address/).waitFor();
          console.log("PASS",role,width,label,"saved, assigned, audited, reopened",lost?"after lost response":"");
        }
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
