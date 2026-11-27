import fs from "node:fs/promises";
import {createHash} from "node:crypto";
import {join,resolve} from "node:path";
import assert from "node:assert/strict";
const root="/Users/wwatsch/Documents/development/pqe";
const tmp=resolve(import.meta.dirname,"..");
const sha=b=>createHash("sha256").update(b).digest("hex");
const bytes=p=>fs.readFile(join(root,p));
const json=async p=>JSON.parse(await bytes(p));
const dir="artifacts/images/3fb53e18-6ee1-4587-8c15-a7e59a5748df";
const m=await json(dir+"/manifest.json");
const {validateProductionImageManifest}=await import("../execution/tests/pro/runtime-artifacts.ts");
const {loadBaseAttributionDirectory}=await import("../execution/scripts/qualification/base-attribution.mjs");
validateProductionImageManifest(m);
const checked=await loadBaseAttributionDirectory(await bytes(dir+"/base-os-notices.json"),join(tmp,"execution/ops/containers/base-attribution"));
const rows=(await bytes(dir+"/SHA256SUMS")).toString().trimEnd().split("\n");
const paths=new Set();
for(const row of rows){
 const match=/^([a-f0-9]{64})  (.+)$/.exec(row);assert.ok(match);
 const [_,hash,path]=match; assert.ok(!path.startsWith("/")&&!path.split("/").some(x=>["","..","."].includes(x)));assert.ok(!paths.has(path));paths.add(path);
 const p=join(dir,path);assert.ok((await fs.lstat(join(root,p))).isFile());assert.equal(sha(await bytes(p)),hash,p);
}
async function walk(path,prefix=""){
 const out={};
 for(const e of await fs.readdir(join(root,path),{withFileTypes:true})){
  if(e.name===".DS_Store")continue;
  const p=join(path,e.name),name=prefix+e.name;const s=await fs.lstat(join(root,p));
  assert.ok(!s.isSymbolicLink());if(s.isDirectory())Object.assign(out,await walk(p,name+"/"));else {assert.ok(s.isFile());out[name]=sha(await bytes(p));}
 }return Object.fromEntries(Object.entries(out).sort(([a],[b])=>a.localeCompare(b)));
}
const all=await walk(dir);assert.deepEqual([...paths].sort(),Object.keys(all).filter(p=>p!=="SHA256SUMS").sort());
const roles=[];
const inv=await json(dir+"/base-os-notices.json");
for(const image of m.images){
 assert.deepEqual(await walk(dir+"/"+image.role),image.contextHashes);
 const recipe={role:image.role,packageSha256:m.packageSha256,base:m.base,buildProfile:m.buildProfile,contextHashes:image.contextHashes};assert.equal(sha(Buffer.from(JSON.stringify(recipe))),image.artifactHash);
 assert.equal((await bytes(dir+"/"+image.role+".iid")).toString().trim(),image.configId);
 assert.equal((await bytes(dir+"/"+image.role+"-rebuild.iid")).toString().trim(),image.configId);
 assert.equal(image.imageId,image.independentRebuildImageId);
 for(const f of checked.files)assert.equal(sha(await bytes(dir+"/"+image.role+"/runtime/third-party-notices/base/"+f.path)),f.sha256);
 const sbom=await json(dir+"/"+image.role+".sbom.cdx.json");
 assert.equal(sbom.metadata.component.version,image.imageId);
 const props=new Map(sbom.metadata.component.properties.map(x=>[x.name,x.value]));
 assert.equal(props.get("pqe:base-attribution-manifest-sha256"),checked.manifestSha256);assert.equal(props.get("pqe:legal-assurance"),"not claimed");
 const components=sbom.components.filter(x=>x["bom-ref"]?.startsWith("pqe-base-package:"));assert.equal(components.length,146);
 const refset=new Set(sbom.components.map(x=>x["bom-ref"]).filter(Boolean));
 for(const c of components){const p=new Map(c.properties.map(x=>[x.name,x.value]));assert.equal(p.get("pqe:base-inventory-sha256"),m.baseInventorySha256);assert.equal(p.get("pqe:notice-manifest-sha256"),checked.manifestSha256);const original=inv.embeddedPackageInventory.packages.find(x=>x.path===p.get("pqe:installed-path"));assert.ok(original);assert.equal(c.version,original.version);assert.equal(c.hashes[0].content,original.manifest.sha256);const deps=sbom.dependencies.find(x=>x.ref===c["bom-ref"]);assert.ok(deps);assert.ok(deps.dependsOn.every(x=>refset.has(x)));}
 assert.equal(sbom.components.filter(x=>x["bom-ref"]?.startsWith("pqe-base-bundle:")).length,10);
 assert.equal(sbom.components.filter(x=>x.type==="operating-system").length,88);
 roles.push({role:image.role,imageId:image.imageId,artifactHash:image.artifactHash,contextFiles:Object.keys(image.contextHashes).length,noticeFiles:checked.files.length,noticeBytes:checked.totalBytes});
}
const prior=await json("docs/security/2026-10-26-integrated/source-and-archive-hashes.json");
const graph=await json("docs/security/2026-10-26-integrated/production-graph.json");
const old=new Map(prior.files.map(x=>[x.path,x.sha256]));
for(const x of graph)assert.equal(sha(await bytes(x.path)),old.get(x.path),x.path);
const distEntries=prior.files.filter(x=>x.path.startsWith("dist/"));
for(const x of distEntries)assert.equal(sha(await bytes(x.path)),x.sha256,x.path);
assert.equal(sha(await bytes("artifacts/distribution/2026-10-26T20-23-45.830Z/progressive-query-engine-0.1.0.tgz")),m.packageSha256);
const outcome=await json("docs/evidence/pro/2026-10-26T20-48-07.089Z-observability/outcome.json");
assert.ok(outcome.passed&&outcome.cleanupConfirmed&&outcome.steps.every(x=>x.passed));
for(const [p,h]of Object.entries(outcome.sourceHashes))assert.equal(sha(await bytes(p)),h,p);
const source=await json(".runtime/security-final-candidate/source-manifest.json"); assert.equal(source.sha256,"567ff39f50a3bd359f143e796320a2773dce7dd4251305b77905c72d8bb8eb94");const frozen=source.files;
for(const [p,h]of Object.entries(frozen)){assert.equal(sha(await bytes(p)),h,p);assert.equal(sha(await bytes(".runtime/security-final-candidate/source/"+p)),h,p);}
const result={status:"passed",recordedChecksumPaths:paths.size,roles,productionSourceModulesUnchanged:graph.length,compiledFilesUnchanged:distEntries.length,packageSha256:m.packageSha256,attributionManifestSha256:checked.manifestSha256,inventorySha256:checked.inventorySha256,parentPromtoolEvidence:outcome.runId,independentlyExecutedDocker:false,legalAssurance:false,sourceSha256:source.sha256,inputFilesUnchanged:Object.keys(frozen).length};
await fs.writeFile(join(tmp,"independent-audit.json"),JSON.stringify(result,null,2)+"\n");process.stdout.write(JSON.stringify(result)+"\n");
