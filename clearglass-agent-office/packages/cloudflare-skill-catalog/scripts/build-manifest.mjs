import { readFile, writeFile, readdir } from 'node:fs/promises';
import { parseSkill } from 'agents/skills';
const root = new URL('../skills/', import.meta.url);
const target = new URL('../src/generated-manifest.mjs', import.meta.url);
const dirs = await readdir(root, {withFileTypes:true});
const entries = [];
for (const dir of dirs.sort((a,b)=>a.name.localeCompare(b.name))) {
  if (!dir.isDirectory()) throw new Error('Unexpected catalog entry: '+dir.name);
  const folder = new URL(dir.name+'/',root);
  const children = await readdir(folder,{withFileTypes:true});
  if (children.length !== 2 || !children.some(x=>x.isFile()&&x.name==='SKILL.md') || !children.some(x=>x.isDirectory()&&x.name==='references')) throw new Error('Only SKILL.md and reference folder allowed: '+dir.name);
  const refs = await readdir(new URL('references/',folder),{withFileTypes:true});
  if (refs.length !== 1 || !refs[0].isFile() || refs[0].name !== 'checklist.md') throw new Error('Only checklist reference allowed: '+dir.name);
  const result = parseSkill(await readFile(new URL('SKILL.md',folder),'utf8'),{directory:dir.name});
  if (!result.ok || result.warnings.length) throw new Error('Invalid skill: '+dir.name);
  const s = result.value;
  if (s.allowedTools.length || Object.keys(s.extraFields).length || s.disableModelInvocation || s.name!==dir.name || s.metadata.classification!=='INTERNAL' || typeof s.metadata.district!=='string') throw new Error('Disallowed skill fields: '+dir.name);
  entries.push({name:s.name,description:s.description,body:s.body,metadata:s.metadata,resources:[{path:'references/checklist.md',content:await readFile(new URL('references/checklist.md',folder),'utf8')}]});
}
if (entries.length!==8 || new Set(entries.map(s=>s.metadata.district)).size!==8) throw new Error('Expected eight distinct governed districts');
const generated = '// Generated from reviewed SKILL.md files by scripts/build-manifest.mjs.\nexport default '+JSON.stringify(entries,null,2)+';\n';
if(process.argv.includes('--check')) {
  if(await readFile(target,'utf8')!==generated) throw new Error('Manifest drift: regenerate and review');
  console.log('Eight skill definitions validated (zero SDK warnings); manifest unchanged.');
} else {
  await writeFile(target,generated);
  console.log('Generated eight validated skill definitions.');
}
