const path=require("path");const {serve,DocStore,launch,newContext,watch}=require("./harness.cjs");
(async()=>{const site=await serve(path.resolve(__dirname,"..","source"));const b=await launch();
for (const [name,opts] of [["desktop",{}],["phone",{viewport:{width:390,height:844},isMobile:true,hasTouch:true}]]){
const ctx=await newContext(b,new DocStore(),{}, opts);const p=await ctx.newPage();const errs=watch(p);
await p.goto(site.url,{waitUntil:"load"});
await p.waitForFunction(()=>/3 read OK/.test(document.querySelector("#resolver").textContent),null,{timeout:15000});
await p.click('.dock [data-view="grid"]');await p.waitForTimeout(300);
const row=await p.$('#panel-body [data-agent], #panel-body button');await row.click();await p.waitForTimeout(500);
const st=await p.evaluate(()=>({insp:getComputedStyle(document.querySelector("#inspector")).display,title:document.querySelector("#inspector h2, #inspector .insp-title")?.textContent}));
await p.screenshot({path:path.join(__dirname,"out",`inspector-${name}.png`)});
console.log(name, JSON.stringify(st), "errors:", errs.filter(e=>!/404/.test(e)).length);await ctx.close();}
// a runtime whose db namespace lacks the expected methods must not break the page
const ctx=await newContext(b,new DocStore(),{});await ctx.addInitScript(()=>{const u=window.claude.use;Object.defineProperty(window,"claude",{value:Object.freeze({use:async(n)=>n==="db"?Object.freeze({}):u(n)})});});
const p=await ctx.newPage();const errs=watch(p);await p.goto(site.url,{waitUntil:"load"});
await p.waitForFunction(()=>/3 read OK/.test(document.querySelector("#resolver").textContent),null,{timeout:15000});
await p.click('.dock [data-view="logs"]');await p.waitForTimeout(400);
console.log("mismatched db:", await p.evaluate(()=>document.querySelector(".persist-line span")?.textContent), "page errors:", errs.filter(e=>!/404/.test(e)));
await b.close();site.close();})().catch(e=>{console.error(e);process.exit(1)});
