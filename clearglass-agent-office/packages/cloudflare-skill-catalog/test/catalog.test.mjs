import test from 'node:test';
import assert from 'node:assert/strict';
import { DISTRICTS, loadDistrictCatalog, prepareSkillTurn } from '../src/catalog.mjs';

const mandatory = 'Existing ClearGlass policy: deny by default; operator approval required.';
test('each existing district has exactly its own approved skill', async () => {
  assert.equal(Object.keys(DISTRICTS).length, 8);
  for (const [district, name] of Object.entries(DISTRICTS)) {
    const catalog = await loadDistrictCatalog(district);
    assert.deepEqual(catalog.skills.map(e => e.skill.name), [name]);
    assert.deepEqual(catalog.diagnostics, []);
    assert.ok(catalog.prompt().includes(name));
    assert.ok(!catalog.prompt().includes(catalog.skills[0].skill.body));
    assert.equal(catalog.activate(name).ok, true);
  }
});
test('unknown district fails closed', async () => {
  await assert.rejects(loadDistrictCatalog('constructor'), /unknown district/i);
  await assert.rejects(loadDistrictCatalog(''), /unknown district/i);
});
test('cross-district activation unavailable; path traversal fails', async () => {
  const catalog = await loadDistrictCatalog('finance-guard');
  assert.equal(catalog.activate(DISTRICTS['revenue-pipeline']).ok, false);
  assert.equal((await catalog.readResource({name:DISTRICTS['finance-guard'],path:'../secret'})).ok, false);
  assert.equal((await catalog.readResource({name:DISTRICTS['finance-guard'],path:'references/checklist.md'})).ok, true);
});
test('turn preserves base policy and tools; no script execution', async () => {
  const baseTool = { description:'Already authorized evidence reader' };
  const turn = await prepareSkillTurn({district:'evidence-and-claims',system:mandatory,tools:{evidence_read:baseTool}});
  assert.ok(turn.system.startsWith(mandatory));
  assert.equal(turn.tools.evidence_read,baseTool);
  assert.deepEqual(Object.keys(turn.tools).sort(), ['activate_skill','evidence_read','read_skill_resource']);
  assert.equal(typeof turn.tools.activate_skill.execute,'function');
  assert.equal(typeof turn.tools.read_skill_resource.execute,'function');
  const result = await turn.tools.activate_skill.execute({name:DISTRICTS['evidence-and-claims']},{});
  assert.ok(JSON.stringify(result).includes('VERIFIED'));
  await assert.rejects(turn.tools.activate_skill.execute({name:DISTRICTS['finance-guard']},{}));
});
test('missing base policy and collisions fail closed', async () => {
  await assert.rejects(prepareSkillTurn({district:'intake-and-scoping',system:''}), /system policy/i);
  await assert.rejects(prepareSkillTurn({district:'intake-and-scoping',system:mandatory,tools:{activate_skill:{}}}), /collision/i);
});
test('the reviewed roles are exactly the proposed eight districts', () => {
  assert.deepEqual(Object.keys(DISTRICTS).sort(),[
    'architecture-analysis','evidence-and-claims','finance-guard','intake-and-scoping',
    'report-writing','revenue-pipeline','risk-register','threat-modeling'
  ]);
});
test('the SDK resource tool returns a real checklist, rejects an unknown path',async()=>{
  const {tools}=await prepareSkillTurn({district:'finance-guard',system:mandatory});
  const name=DISTRICTS['finance-guard'];
  const result=await tools.read_skill_resource.execute({name,path:'references/checklist.md'},{});
  assert.ok(JSON.stringify(result).includes('VERIFIED'));
  await assert.rejects(tools.read_skill_resource.execute({name,path:'references/missing.md'},{}));
});
