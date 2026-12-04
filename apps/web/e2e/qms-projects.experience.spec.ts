import AxeBuilder from '@axe-core/playwright';
import { expect,test,type Locator,type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { journeys } from '../src/lib/guided-journeys';
import type { DocumentImportDraft, EvidenceImportBatch, EvidenceImportReceipt } from '../src/lib/guided-journey-data';
import type { ReviewDecision, ReviewSubmission, ReviewView } from '../src/lib/document-migration-review';
import { sourceManifestTemplate } from '../src/lib/document-migration-reconciliation';
import type { ProjectDetail } from '../src/lib/qms-projects';

test.use({ locale: 'en-US', timezoneId: 'UTC' });

const tenant='10000000-0000-4000-8000-000000000001',actor='20000000-0000-4000-8000-000000000007',unit='30000000-0000-4000-8000-000000000001',id='40000000-0000-4000-8000-000000000001';
const reviewingActor='20000000-0000-4000-8000-000000000008';
const importedId=(base: string,index: number)=>base.slice(0,-1)+String(index+1);
const attachmentPath=(index: number)=>`/documents/${importedId(id,index)}/revisions/${importedId(unit,index)}/file`;
const now='2026-11-18T12:00:00Z';
const evidenceSlot=(index:number)=>`60000000-0000-4000-8000-00000000000${index+1}`;
function sample():ProjectDetail{return {id,tenant_id:tenant,unit_id:unit,code:'QMS-001',name:'Synthetic saved project',journey_key:'initial',catalog_version:'guided-qms-v1',scope_summary:'Synthetic laboratory scope',coordinator_user_id:actor,target_date:null,status:'open',row_version:1,created_by_user_id:actor,created_at:now,updated_at:now,steps:journeys[0].steps.map((s,i)=>({id:`50000000-0000-4000-8000-${String(i+1).padStart(12,'0')}`,tenant_id:tenant,unit_id:unit,project_id:id,step_key:s.id,position:i+1,status:s.productGap?'feature_pending':'not_started',notes:'',assignee_user_id:null,target_date:null,row_version:1,updated_by_user_id:actor,updated_at:now}))};}
async function fixture(page:Page,readOnly=false,withDestination=false,author=false){
 const state={project:sample(),exists:true,writeStatus:200,readStatus:200,writeCount:0,commitThenFail:false,catalogMismatch:false,destinationStatus:200,
  author, importWrites:[] as (DocumentImportDraft & { unit_id:string })[], importStatus:201,
  attachments:0, storedFile:null as Buffer | null, disconnectOnUpload:false, reviewer:false, revokeReview:false,
  otherFiles:new Map<number,Buffer>(), uploadOrder:[] as number[], blockedUpload:-1,
  review:null as ReviewView | null, submits:[] as ReviewSubmission[], decisions:0, dropReviewReply:false,
  evidenceAccess:false, evidenceRequests:[] as (EvidenceImportBatch & {unit_id:string})[],
  evidenceReceipt:null as (EvidenceImportReceipt & {unit_id:string}) | null, dropEvidenceReply:false};
 const caps=['projects.read',...readOnly?[]:['projects.manage'],'processes.read',...withDestination?['documents.read']:[]];
 await page.route('**/api/identity/**',async route=>{
  const req=route.request(),url=new URL(req.url()),path=url.pathname.replace('/api/identity','');
  const currentActor=state.reviewer?reviewingActor:actor;
  const currentCaps=state.reviewer?['projects.read','documents.read',...state.revokeReview?[]:['documents.review']]
   :[...caps,...state.evidenceAccess?['controls.read','control_instances.read','control_instances.manage']:[]];
  const ok=(json:unknown,headers?:Record<string,string>)=>route.fulfill({json,headers});
  if(path==='/auth/me')return ok({id:currentActor,current_tenant_id:tenant,display_name:'Synthetic project coordinator',email:null},{'Set-Cookie':'pm_csrf='+('x'.repeat(40))+'; Path=/; SameSite=Lax'});
  if(path==='/auth/tenants')return ok([{id:tenant,name:'DEMO Project Company',slug:'demo-project',role:'owner'}]);
  if(path==='/qms-access/active-capabilities')return ok({capabilities:currentCaps});
  if(path==='/qms-access/effective')return ok({unit_id:unit,capabilities:[...currentCaps,...state.author&&!state.reviewer?['documents.author']:[]]});
  if(path==='/organization/units')return ok([{id:unit,tenant_id:tenant,code:'LAB',name:'Synthetic laboratory',unit_type:'site',status:'active'}],{'X-Tenant-ID':tenant});
  if(path.startsWith('/organization/units/'))return ok({id:unit,tenant_id:tenant,status:'active',code:'LAB',name:'Synthetic laboratory',unit_type:'site'});
  if(path==='/organization/members')return ok([{id:actor,display_name:'Synthetic coordinator',role:'owner'}],{'X-Tenant-ID':tenant});
  if(path==='/action-center')return ok({scope:'mine',generated_at:now,summary:{total:0,overdue:0,due_soon:0,unassigned:0,by_source:{}},items:[]});
  if(path==='/processes')return ok(withDestination ? [{id,unit_id:unit,code:'PACK',name:'Packing',status:'active'}] : []);
  if(path==='/control-instances' && state.evidenceAccess)return ok([{id,unit_id:unit,process_id:id,code:'IMP-PACK',name:'Packing control',status:'active',implementation_status:'evidence_required'}]);
  if(path==='/control-instance-evidence' && state.evidenceAccess && url.searchParams.get('instance_id')===id) {
   return ok(['Receiving record','Verification record','Existing operator record'].map((name,index)=>({id:evidenceSlot(index),name,sequence:index+1,
    control_instance_id:id,document_id:null,document_revision_id:null,status:'draft',row_version:index===2?2:1,evidence_summary:index===2?'Existing operator summary':''})));
  }
  if(path.startsWith('/control-instance-evidence/import-batches')) {
   if(!state.evidenceAccess)return route.fulfill({status:403,json:{}});
   const headers={'X-Tenant-ID':tenant};
   if(req.method()==='POST') {
    expect(req.headers()['x-csrf-token']).toBeTruthy();
    const body=req.postDataJSON() as EvidenceImportBatch & {unit_id:string};
    state.evidenceRequests.push(body);
    if(state.evidenceReceipt)return ok(state.evidenceReceipt,headers);
    state.evidenceReceipt={batch_id:body.batch_id,unit_id:body.unit_id,control_instance_id:body.control_instance_id,
     entries:body.rows.map((row,index)=>({ordinal:index+1,evidence_id:row.evidence_id,source_id:row.source_id,
      source_control:row.source_control,source_system:body.source_system}))};
    if(state.dropEvidenceReply)return route.abort('connectionreset');
    return route.fulfill({status:201,headers,json:state.evidenceReceipt});
   }
   if(state.evidenceReceipt && path.endsWith(state.evidenceReceipt.batch_id))return ok(state.evidenceReceipt,headers);
   return route.fulfill({status:404,json:{}});
  }
  if(path==='/documents' && withDestination) {
   if(url.searchParams.get('limit')==='100' && state.destinationStatus!==200)return route.fulfill({status:state.destinationStatus,json:{}});
   return ok([{id,tenant_id:tenant,unit_id:unit,code:'LAB-1',title:'Existing',status:'obsolete',current_revision_id:null}]);
  }
  if(path.startsWith('/documents/import-batches')) {
   if(req.method()==='POST') {
    state.importWrites.push(req.postDataJSON());
    if(state.importStatus>=400)return route.fulfill({status:state.importStatus,json:{}});
   }
   const command=state.importWrites.at(-1);
   if(path.endsWith('/files')) {
    if(!state.author || !command || !path.endsWith(`${command.batch_id}/files`))return route.fulfill({status:404,json:{}});
    return ok({batch_id:command.batch_id,unit_id:unit,files:command.rows.map((row,index)=>{
     const file=index===0?state.storedFile:state.otherFiles.get(index);
     return {ordinal:index+1,revision_id:importedId(unit,index),code:row.code,title:row.title,
      file_state:file?'clean':'missing',can_attach:!file,sha256:file?createHash('sha256').update(file).digest('hex'):null,size:file?.length??null};
    })});
   }
   if(!state.author || !command || req.method()==='GET' && !path.endsWith(command.batch_id))return route.fulfill({status:404,json:{}});
   return route.fulfill({status:req.method()==='POST'?state.importStatus:200,json:{batch_id:command.batch_id,unit_id:unit,
    entries:command.rows.map((row,index)=>({ordinal:index+1,source_system:command.source_system,source_id:row.source_id,
     source_revision:row.source_revision,source_process:row.source_process,document_id:importedId(id,index),revision_id:importedId(unit,index)}))}});
  }
  if(/^\/documents\/[^/]+\/revisions\/[^/]+\/file$/.test(path) && req.method()==='PUT') {
   const index=state.importWrites.at(-1)?.rows.findIndex((_row,position)=>path===attachmentPath(position))??-1;
   if(index<0)return route.fulfill({status:404,json:{}});
   state.attachments++;
   state.uploadOrder.push(index);
   if(!state.author || !req.headers()['x-csrf-token'])return route.fulfill({status:403,json:{}});
   if(state.blockedUpload===index)return route.fulfill({status:503,json:{}});
   if(index===0?state.storedFile:state.otherFiles.has(index))return route.fulfill({status:409,json:{}});
   const content=req.postDataBuffer();
   if(!content)return route.fulfill({status:415,json:{}});
   if(index===0)state.storedFile=content;else state.otherFiles.set(index,content);
   if(state.disconnectOnUpload)return route.abort('connectionreset');
   return route.fulfill({status:202,json:{}});
  }
  if(path.startsWith('/documents/import-reviews')) {
   const headers={'X-Tenant-ID':tenant};
   if(path==='/documents/import-reviews' && req.method()==='POST' && state.author && !state.reviewer) {
    const submission=req.postDataJSON() as ReviewSubmission & {unit_id:string};
    state.submits.push(submission);
    if(state.review)return route.fulfill({status:200,headers,json:state.review});
    state.review={id:submission.id,unit_id:submission.unit_id,author_user_id:actor,batch_id:submission.batch_id,manifest_sha256:submission.manifest_sha256,
     submitted_at:now,status:'submitted',reviewer_user_id:null,decided_at:null,reason:null,can_decide:false,
     entries:submission.entries.map(entry=>({...entry,document_id:id,revision_id:unit}))};
    if(state.dropReviewReply)return route.abort('connectionreset');
    return route.fulfill({status:201,headers,json:state.review});
   }
   if(path==='/documents/import-reviews')return ok({items:state.review?[state.review]:[],has_more:false,can_review:state.reviewer},headers);
   if(!state.review || !path.includes(state.review.id))return route.fulfill({status:404,json:{}});
   if(path.endsWith('/decision') && state.reviewer && !state.revokeReview) {
    state.decisions++;
    const decision=req.postDataJSON() as ReviewDecision;
    state.review={...state.review,...decision,reviewer_user_id:currentActor,decided_at:now};
    if(state.dropReviewReply)return route.abort('connectionreset');
   }
   return ok({...state.review,can_decide:state.reviewer&&state.review.status==='submitted'},headers);
  }
  if(!path.startsWith('/qms-projects'))return route.fulfill({status:404,json:{}});
  if(req.method()==='GET'){
   if(state.readStatus!==200)return route.fulfill({status:state.readStatus,json:{}});
   return ok(path==='/qms-projects'?state.exists?[state.project]:[]:{...state.project,catalog_version:state.catalogMismatch?'future-catalog':state.project.catalog_version});
  }
  state.writeCount++;
  if(state.writeStatus!==200&&!state.commitThenFail)return route.fulfill({status:state.writeStatus,json:{detail:'Synthetic rejected write'}});
  const b=req.postDataJSON() as Record<string,unknown>;
  if(path==='/qms-projects'){state.exists=true;state.project={...sample(),...b} as ProjectDetail;}
  else if(path.endsWith('/status')){state.project={...state.project,status:b.target_status as 'open'|'archived',row_version:state.project.row_version+1};}
  else if(path.includes('/steps/')){state.project={...state.project,row_version:state.project.row_version+1,steps:state.project.steps.map(s=>s.id===path.split('/').at(-1)?{...s,...b,row_version:s.row_version+1}:s)} as ProjectDetail;}
  else state.project={...state.project,...b,row_version:state.project.row_version+1} as ProjectDetail;
  if(state.commitThenFail)return route.fulfill({status:state.writeStatus,json:{}});
  return route.fulfill({status:path==='/qms-projects'?201:200,json:state.project});
 });return state;
}
async function open(page:Page){await page.goto('/#implementation-guide-heading');await page.getByRole('combobox',{name:'Organizational unit',exact:true}).selectOption(unit);await page.getByRole('combobox',{name:'Saved project',exact:true}).selectOption(id);await expect(page.getByRole('heading',{name:'Synthetic saved project',exact:true})).toBeVisible();}

test('migration inventory validates a private CSV without uploading it or changing project status', async ({ page }) => {
 const state = await fixture(page);
 const sent: string[] = [];
 page.on('request', request => sent.push(`${request.url()} ${request.postData() ?? ''}`));
 await page.setViewportSize({ width: 390, height: 850 });
 await page.goto('/#implementation-guide-heading');
 await page.getByRole('combobox', { name: 'Organizational unit', exact: true }).selectOption(unit);
 await page.getByRole('tab', { name: /^Move from another/ }).click();
 const tool = page.getByRole('region', { name: 'Check a document inventory' });
 const download = page.waitForEvent('download');
 await tool.getByRole('link', { name: 'Download CSV template' }).click();
 expect((await download).suggestedFilename()).toBe('document-migration-template.csv');
 const csv = Buffer.from('source_id,document_code,title,source_revision,source_process\nS1,LAB-1,PRIVATE-FIXTURE-INVENTORY,A,PACK\nS2,LAB-2,Missing source process,A,');
 await tool.getByLabel('Document inventory CSV').setInputFiles({ name: 'inventory.csv', mimeType: 'text/csv', buffer: csv });
 await expect(tool.getByRole('status')).toHaveText('2 rows checked · 1 valid · 1 need attention');
 await expect(tool.getByRole('list', { name: 'Inventory issues' })).toContainText('Source process must contain');
 await expect(tool.getByRole('list', { name: 'Valid inventory rows' })).toContainText('PRIVATE-FIXTURE-INVENTORY');
 expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
 const scan = await new AxeBuilder({ page }).include('.guide-inventory').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
 expect(scan.violations).toEqual([]);
 await tool.getByRole('button', { name: 'Clear preview' }).click();
 await expect(tool.getByText('PRIVATE-FIXTURE-INVENTORY')).toHaveCount(0);
 await tool.getByLabel('Document inventory CSV').setInputFiles({ name: 'inventory.csv', mimeType: 'text/csv', buffer: csv });
 await expect(tool.getByText('PRIVATE-FIXTURE-INVENTORY', { exact: false })).toBeVisible();
 await page.getByRole('button', { name: 'Next step', exact: true }).click();
 await page.getByRole('button', { name: 'Previous step', exact: true }).click();
 await expect(tool).toBeVisible();
 await expect(tool.getByText('PRIVATE-FIXTURE-INVENTORY')).toHaveCount(0);
 expect(state.writeCount).toBe(0);
 expect(sent.some(request => request.includes('PRIVATE-FIXTURE-INVENTORY'))).toBe(false);
});

test('migration inventory requires project management authority in the selected unit', async ({ page }) => {
 await fixture(page, true);
 await page.goto('/#implementation-guide-heading');
 await page.getByRole('combobox', { name: 'Organizational unit', exact: true }).selectOption(unit);
 await expect(page.getByRole('combobox', { name: 'Saved project', exact: true })).toBeVisible();
 await page.getByRole('tab', { name: /^Move from another/ }).click();
 await expect(page.getByRole('region', { name: 'Check a document inventory' })).toHaveCount(0);
});

for (const view of [{ width: 320, theme: 'dark' }, { width: 1280, theme: 'light' }] as const) {
 test(`destination inventory compares unit codes and clears denied results in ${view.theme} at ${view.width}px`, async ({ page }, testInfo) => {
  const state = await fixture(page, false, true);
  const snapshot = Promise.withResolvers<void>();
  await page.route('**/api/identity/documents?*', async route => {
   if (new URL(route.request().url()).searchParams.get('limit') === '50') await snapshot.promise;
   await route.fallback();
  });
  const sent: string[] = [];
  page.on('request', request => sent.push(request.url() + (request.postData() ?? '')));
  await page.setViewportSize({ width: view.width, height: 900 });
  await page.emulateMedia({ colorScheme: view.theme });
  await page.goto('/#implementation-guide-heading');
  await page.getByRole('combobox', { name: 'Organizational unit', exact: true }).selectOption(unit);
  await page.getByRole('tab', { name: /^Move from another/ }).click();
  const panel = page.getByRole('region', { name: 'Check a document inventory' });
  try {
   await expect(page.getByRole('status').filter({ hasText: 'Checking document migration access' })).toBeVisible();
   await expect(panel.getByLabel('Document inventory CSV')).toHaveCount(0);
  } finally {
   snapshot.resolve();
  }
  await expect(page.getByText('Snapshot updated', { exact: false })).toBeVisible();
  const raw = 'source_id,document_code,title,source_revision,source_process\nS1,LAB-1,DEMO Packing checklist,A,PACK\nS2,LAB-2,DEMO Receiving instruction,A,RECEIVE';
  await panel.getByLabel('Document inventory CSV').setInputFiles({ name: 'inventory.csv', mimeType: 'text/csv', buffer: Buffer.from(raw) });
  await panel.getByRole('button', { name: 'Check destination unit' }).press('Enter');
  await expect(panel.getByText('2 rows compared · 2 need destination review')).toBeVisible();
  await expect(panel.getByText(/Active process code matches · Document code already exists/)).toBeVisible();
  await expect(panel.getByText(/Process code not found in this unit · No matching document code/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  const scan = await new AxeBuilder({ page }).include('.guide-inventory').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(scan.violations).toEqual([]);
  const chrome = page.locator('.qms-app-topbar, .skip-link');
  const styles = await chrome.evaluateAll(elements => elements.map(element => {
   const previous = element.getAttribute('style');
   (element as HTMLElement).style.position = 'static';
   if (element.classList.contains('skip-link')) (element as HTMLElement).style.display = 'none';
   return previous;
  }));
  try {
   await panel.screenshot({ path: testInfo.outputPath(`migration-destination-${view.theme}.png`), animations: 'disabled' });
  } finally {
   await chrome.evaluateAll((elements, previous) => elements.forEach((element, index) => {
    const style = previous[index];
    if (style === null) element.removeAttribute('style'); else element.setAttribute('style', style);
   }), styles);
  }
  state.destinationStatus = 403;
  await panel.getByRole('button', { name: 'Refresh destination check' }).click();
  await expect(panel.getByRole('alert')).toContainText('Destination checks require');
  await expect(panel.getByText(/Document code already exists/)).toHaveCount(0);
  state.destinationStatus = 200;
  await panel.getByRole('button', { name: 'Check destination unit' }).click();
  await expect(panel.getByText('2 rows compared · 2 need destination review')).toBeVisible();
  expect(state.writeCount).toBe(0);
  expect(sent.some(request => request.includes('DEMO Packing checklist') || request.includes('DEMO%20Packing%20checklist'))).toBe(false);
 });
}

async function prepareImport(page: Page, additional: string[] = []) {
 await page.goto('/#implementation-guide-heading');
 await page.getByRole('combobox', { name: 'Organizational unit', exact: true }).selectOption(unit);
 await page.getByRole('tab', { name: /^Move from another/ }).click();
 const panel = page.getByRole('region', { name: 'Check a document inventory' });
 const raw = ['source_id,document_code,title,source_revision,source_process','IMPORT-01,LAB-NEW,DEMO Receiving procedure,B,RECEIVE',...additional].join('\n');
 await panel.getByLabel('Document inventory CSV').setInputFiles({ name: 'inventory.csv', mimeType: 'text/csv', buffer: Buffer.from(raw) });
 await panel.getByRole('button', { name: 'Check destination unit' }).click();
 const importer = panel.getByRole('region', { name: 'Import document drafts' });
 await importer.getByLabel('Source system').fill('Synthetic Odoo export');
 await importer.getByLabel('Document type for this batch').selectOption('procedure');
 await importer.getByLabel('Destination for RECEIVE').selectOption(id);
 await importer.getByRole('button', { name: /^Review \d+ drafts?$/ }).press('Enter');
 await expect(importer.getByRole('heading', { name: 'Confirm the batch' })).toBeFocused();
 return importer;
}

async function captureImporter(page: Page, importer: Locator, path: string) {
 const chrome=page.locator('.qms-app-topbar, .skip-link');
 const styles=await chrome.evaluateAll(elements=>elements.map(element=>{
  const previous=element.getAttribute('style');
  (element as HTMLElement).style.position='static';
  if(element.classList.contains('skip-link'))(element as HTMLElement).style.display='none';
  return previous;
 }));
 try { await importer.screenshot({path,animations:'disabled'}); }
 finally {
  await chrome.evaluateAll((elements,previous)=>elements.forEach((element,index)=>{
   if(previous[index]===null)element.removeAttribute('style');else element.setAttribute('style',previous[index]);
  }),styles);
 }
}

for (const view of [{width:320,theme:'dark'}, {width:1280,theme:'light'}] as const) {
 test(`evidence import maps unused drafts and recovers the receipt at ${view.width}px in ${view.theme}`, async ({page}, testInfo) => {
  const state=await fixture(page);
  state.evidenceAccess=true;
  state.dropEvidenceReply=true;
  const sent: string[]=[];
  page.on('request',req=>sent.push(req.url()+(req.postData()??'')));
  await page.setViewportSize({width:view.width,height:900});
  await page.emulateMedia({colorScheme:view.theme});
  await page.goto('/#implementation-guide-heading');
  await page.getByRole('combobox',{name:'Organizational unit',exact:true}).selectOption(unit);
  await page.getByRole('tab',{name:/^Move from another/}).click();
  if(view.width===320)await page.getByRole('button',{name:'View all steps'}).press('Enter');
  await page.locator('#guide-step-list').getByRole('button',{name:/Implement controls and supply evidence/}).press('Enter');
  const importer=page.getByRole('region',{name:'Import control evidence'});
  await importer.getByRole('textbox',{name:'Find a control by code or name'}).fill('Packing');
  await importer.getByRole('button',{name:'Find controls'}).press('Enter');
  await importer.getByRole('combobox',{name:'Control implementation'}).selectOption(id);
  const input=importer.getByLabel('Source evidence CSV');
  await input.setInputFiles({name:'invalid.csv',mimeType:'text/csv',buffer:Buffer.from('source_id,source_control\nDEMO-1,PACK')});
  await expect(importer.getByRole('alert')).toContainText('Use the three column headers');
  const csv='source_id,source_control,evidence_summary\nDEMO-SOURCE-01,PACK-OLD,Private synthetic receiving summary\nDEMO-SOURCE-02,PACK-OLD,Synthetic verification summary';
  await input.setInputFiles({name:'evidence.csv',mimeType:'text/csv',buffer:Buffer.from(csv)});
  await importer.getByRole('textbox',{name:'Source system',exact:true}).fill('Synthetic legacy QMS');
  const first=importer.getByRole('combobox',{name:'Destination for DEMO-SOURCE-01'});
  const second=importer.getByRole('combobox',{name:'Destination for DEMO-SOURCE-02'});
  await expect(first.locator('option',{hasText:'Existing operator record'})).toHaveCount(0);
  await first.selectOption(evidenceSlot(0));
  await expect(second.locator(`option[value="${evidenceSlot(0)}"]`)).toBeDisabled();
  await second.selectOption(evidenceSlot(1));
  await importer.getByRole('button',{name:'Review evidence mapping'}).press('Enter');
  await expect(importer.getByRole('heading',{name:'Confirm evidence import'})).toBeFocused();
  expect(state.evidenceRequests).toHaveLength(0);
  expect(sent.some(line=>line.includes('Private synthetic receiving summary'))).toBe(false);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-window.innerWidth)).toBeLessThanOrEqual(1);
  expect((await new AxeBuilder({page}).include('.guide-evidence-import').withTags(['wcag2a','wcag2aa','wcag21aa']).analyze()).violations).toEqual([]);
  await captureImporter(page,importer,testInfo.outputPath(`evidence-confirmation-${view.theme}.png`));
  await importer.getByRole('button',{name:'Import evidence drafts'}).press('Enter');
  await expect(importer.getByRole('alert')).toContainText('The import could not be confirmed');
  await importer.getByRole('button',{name:'Retry same evidence import'}).click();
  await expect(importer.getByRole('heading',{name:'Evidence import receipt'})).toBeFocused();
  expect(state.evidenceRequests).toHaveLength(2);
  expect(state.evidenceRequests[0]).toEqual(state.evidenceRequests[1]);
  expect(state.evidenceRequests[0]).toMatchObject({control_instance_id:id,unit_id:unit,
   rows:[{source_id:'DEMO-SOURCE-01',evidence_id:evidenceSlot(0)},{source_id:'DEMO-SOURCE-02',evidence_id:evidenceSlot(1)}]});
  await importer.getByText('View imported evidence',{exact:true}).click();
  await captureImporter(page,importer,testInfo.outputPath(`evidence-receipt-${view.theme}.png`));
  await importer.getByRole('button',{name:'Start another import'}).click();
  await importer.getByText('Find an evidence import receipt',{exact:true}).click();
  await importer.getByRole('textbox',{name:'Evidence batch ID'}).fill(state.evidenceRequests[0].batch_id);
  await importer.getByRole('button',{name:'Find evidence receipt'}).click();
  await expect(importer.getByRole('heading',{name:'Evidence import receipt'})).toBeFocused();
  expect(state.evidenceRequests).toHaveLength(2);
  expect(state.writeCount).toBe(0);
  state.evidenceAccess=false;
  await importer.getByRole('button',{name:'Find evidence receipt'}).click();
  await expect(importer).toHaveCount(0);
  expect(state.evidenceRequests).toHaveLength(2);
 });
}

for (const view of [{width:320,theme:'dark'}, {width:1280,theme:'light'}] as const) {
 test(`document import recovers an idempotent batch in ${view.theme} at ${view.width}px`, async ({ page }, testInfo) => {
  const state=await fixture(page,false,true,true);
  state.importStatus=503;
  await page.setViewportSize({width:view.width,height:900});
  await page.emulateMedia({colorScheme:view.theme});
  const importer=await prepareImport(page);
  expect(state.importWrites).toHaveLength(0);
  await expect(importer.getByText('RECEIVE → PACK · Packing')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  expect((await new AxeBuilder({page}).include('.guide-inventory').withTags(['wcag2a','wcag2aa','wcag21aa']).analyze()).violations).toEqual([]);
  await captureImporter(page, importer, testInfo.outputPath(`import-confirmation-${view.theme}.png`));
  await importer.getByRole('button',{name:'Create document drafts'}).click();
  await expect(importer.getByRole('alert')).toContainText('The outcome could not be confirmed');
  state.importStatus=200;
  await importer.getByRole('button',{name:'Retry same batch'}).click();
  await expect(importer.getByRole('heading',{name:'Import receipt'})).toBeFocused();
  await expect(importer.getByRole('status')).toContainText('1 document draft recorded');
  expect(state.importWrites).toHaveLength(2);
  expect(state.importWrites[0]).toEqual(state.importWrites[1]);
  expect(state.importWrites[0]).toMatchObject({unit_id:unit,source_system:'Synthetic Odoo export',rows:[{process_id:id,code:'LAB-NEW',source_id:'IMPORT-01'}]});
  const batchId=state.importWrites[0].batch_id;
  await captureImporter(page, importer, testInfo.outputPath(`import-receipt-${view.theme}.png`));
  await page.getByRole('button',{name:'Clear preview'}).click();
  await importer.getByText('Find an import receipt').click();
  await importer.getByLabel('Batch ID',{exact:true}).fill(batchId);
  await importer.getByRole('button',{name:'Find receipt'}).press('Enter');
  await expect(importer.getByText(batchId,{exact:true})).toBeVisible();
  expect(state.importWrites).toHaveLength(2);
  expect(state.writeCount).toBe(0);
 });
}

test('document import clears the preview if author authority is revoked before confirmation', async ({page}) => {
 const state=await fixture(page,false,true,true);
 const importer=await prepareImport(page);
 state.author=false;
 await importer.getByRole('button',{name:'Create document drafts'}).click();
 await expect(page.getByRole('alert').filter({hasText:'The session or import access could not be verified'})).toBeVisible();
 await expect(importer).toHaveCount(0);
 await expect(page.getByText('DEMO Receiving procedure')).toHaveCount(0);
 expect(state.importWrites).toHaveLength(0);
});

for (const view of [{width:320,theme:'dark'}, {width:1280,theme:'light'}] as const) {
 test(`imported PDF is confirmed by reconciliation in ${view.theme} at ${view.width}px`, async ({page}, testInfo) => {
  const state=await fixture(page,false,true,true);
  state.disconnectOnUpload=true;
  await page.setViewportSize({width:view.width,height:900});
  await page.emulateMedia({colorScheme:view.theme});
  const importer=await prepareImport(page);
  await importer.getByRole('button',{name:'Create document drafts'}).click();
  const files=importer.getByRole('region',{name:'Source PDFs'});
  await files.getByRole('button',{name:'Check file status'}).press('Enter');
  await expect(files.getByText('0 of 1 PDFs accepted')).toBeVisible();
  const pdf=Buffer.from('%PDF-1.7\nSynthetic Receiving handbook\n%%EOF');
  await files.getByLabel('Source PDF',{exact:true}).setInputFiles({name:'receiving.pdf',mimeType:'application/pdf',buffer:pdf});
  expect(state.attachments).toBe(0);
  await expect(files.getByText('IMPORT-01 · B',{exact:true})).toBeVisible();
  expect((await new AxeBuilder({page}).include('.guide-import-files').withTags(['wcag2a','wcag2aa','wcag21aa']).analyze()).violations).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  await captureImporter(page,files,testInfo.outputPath(`import-file-review-${view.theme}.png`));
  await files.getByRole('button',{name:'Attach selected PDF'}).press('Enter');
  await expect(files.getByText('PDF accepted. This revision still follows document review.')).toBeVisible();
  await expect(files.getByText('1 of 1 PDFs accepted')).toBeVisible();
  await expect(files.getByRole('button',{name:'Attach selected PDF'})).toHaveCount(0);
  expect(state.attachments).toBe(1);
  expect(state.storedFile).toEqual(pdf);
  await captureImporter(page,files,testInfo.outputPath(`import-file-accepted-${view.theme}.png`));
  state.author=false;
  await files.getByRole('button',{name:'Refresh file status'}).press('Enter');
  await expect(page.getByRole('alert').filter({hasText:'The session or import access could not be verified'})).toBeVisible();
  await expect(files).toHaveCount(0);
 });
}

for (const view of [{width:320,theme:'dark'}, {width:1280,theme:'light'}] as const) {
 test(`bulk PDF selection resumes only missing attachments at ${view.width}px in ${view.theme}`, async ({page}, testInfo) => {
  const state=await fixture(page,false,true,true);
  state.disconnectOnUpload=true;
  state.blockedUpload=1;
  await page.setViewportSize({width:view.width,height:900});
  await page.emulateMedia({colorScheme:view.theme});
  const rows=['IMPORT-01,LAB-NEW,DEMO Receiving procedure,B,RECEIVE','IMPORT-02,LAB-SORT,DEMO Sorting procedure,B,RECEIVE','IMPORT-03,LAB-SEAL,DEMO Sealing procedure,B,RECEIVE'];
  const importer=await prepareImport(page,rows.slice(1));
  await importer.getByRole('button',{name:'Create document drafts'}).click();
  const files=rows.map((_row,index)=>Buffer.from(`%PDF-1.7\nSynthetic attachment ${index}\n%%EOF`));
  const csv=sourceManifestTemplate+rows.map((row,index)=>{
   const [source,code,title,rev,process]=row.split(',');
   return ['Synthetic Odoo export',source,rev,process,code,title,createHash('sha256').update(files[index]).digest('hex'),files[index].length].join(',');
  }).join('\n');
  const reconciliation=importer.getByRole('region',{name:'Reconcile with the source'});
  await reconciliation.getByLabel('Source manifest CSV').setInputFiles({name:'manifest.csv',mimeType:'text/csv',buffer:Buffer.from(csv)});
  await reconciliation.getByText('Attach several source PDFs',{exact:true}).click();
  const bulk=reconciliation.getByRole('region',{name:'Attach by manifest'});
  const selected=[...files,Buffer.from('%PDF-1.7\nUNMATCHED\n%%EOF')].map((buffer,index)=>({name:`renamed-${index}.pdf`,mimeType:'application/pdf',buffer}));
  await bulk.getByLabel('Source PDF selection').setInputFiles(selected);
  await bulk.getByRole('button',{name:'Check selected PDFs'}).press('Enter');
  await expect(bulk.getByRole('heading',{name:'PDF matches'})).toBeFocused();
  await expect(bulk.getByText('0 accepted · 3 ready',{exact:true})).toBeVisible();
  await expect(bulk.getByRole('list')).toContainText('File does not match a PDF in the manifest');
  expect(state.attachments).toBe(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-window.innerWidth)).toBeLessThanOrEqual(1);
  expect((await new AxeBuilder({page}).include('.guide-bulk-pdfs').withTags(['wcag2a','wcag2aa','wcag21aa']).analyze()).violations).toEqual([]);
  await bulk.getByRole('button',{name:'Attach matched PDFs'}).press('Enter');
  await expect(bulk.getByRole('heading',{name:'PDF upload results'})).toBeFocused();
  await expect(bulk.getByRole('alert')).toContainText('Remaining files were kept');
  await expect(bulk.getByText('1 accepted · 1 ready',{exact:true})).toBeVisible();
  expect(state.uploadOrder).toEqual([0,1]);
  await captureImporter(page,bulk,testInfo.outputPath(`migration-bulk-pdfs-${view.theme}.png`));
  state.blockedUpload=-1;
  state.disconnectOnUpload=false;
  await bulk.getByRole('button',{name:'Check selected PDFs'}).click();
  await expect(bulk.getByText('1 accepted · 2 ready',{exact:true})).toBeVisible();
  await bulk.getByRole('button',{name:'Attach matched PDFs'}).click();
  await expect(bulk.getByText('3 accepted · 0 ready',{exact:true})).toBeVisible();
  expect(state.uploadOrder).toEqual([0,1,1,2]);
  expect([state.storedFile,state.otherFiles.get(1),state.otherFiles.get(2)]).toEqual(files);
  await reconciliation.getByRole('button',{name:'Compare batch'}).click();
  await expect(reconciliation.getByRole('button',{name:'Send for independent review'})).toBeVisible();
  state.author=false;
  await bulk.getByRole('button',{name:'Check selected PDFs'}).click();
  await expect(page.getByRole('alert').filter({hasText:'The session or import access could not be verified'})).toBeVisible();
  await expect(bulk).toHaveCount(0);
  expect(state.uploadOrder).toEqual([0,1,1,2]);
 });
}

for (const view of [{width:320,theme:'dark'}, {width:1280,theme:'light'}] as const) {
 test(`batch reconciliation keeps the manifest local and exports current results in ${view.theme} at ${view.width}px`, async ({page}, testInfo) => {
  const state=await fixture(page,false,true,true);
  const requests: string[]=[];
  let downloads=0;
  page.on('request',req=>requests.push(req.url()+(req.postData()??'')));
  page.on('download',()=>downloads++);
  await page.setViewportSize({width:view.width,height:900});
  await page.emulateMedia({colorScheme:view.theme});
  const importer=await prepareImport(page);
  await importer.getByRole('button',{name:'Create document drafts'}).click();
  const panel=importer.getByRole('region',{name:'Reconcile with the source'});
  const pdf=Buffer.from('%PDF-1.7\nSynthetic Receiving handbook\n%%EOF');
  const hash=createHash('sha256').update(pdf).digest('hex');
  const csv=sourceManifestTemplate+`Synthetic Odoo export,IMPORT-01,B,RECEIVE,LAB-NEW,DEMO Receiving procedure,${hash},${pdf.length}\nSynthetic Odoo export,LOCAL-MANIFEST-ONLY,C,PACK,LAB-SKIPPED,Private source title,,`;
  await panel.getByLabel('Source manifest CSV').setInputFiles({name:'bad.csv',mimeType:'text/csv',buffer:Buffer.from('invalid,headers')});
  await expect(panel.getByRole('alert')).toContainText('Use all eight columns');
  await panel.getByLabel('Source manifest CSV').setInputFiles({name:'manifest.csv',mimeType:'text/csv',buffer:Buffer.from(csv)});
  await panel.getByRole('button',{name:'Compare batch'}).press('Enter');
  await expect(panel.getByRole('heading',{name:'Reconciliation results'})).toBeFocused();
  await expect(panel.getByRole('status')).toHaveText('0 records match · 2 need review');
  await expect(panel.getByRole('list',{name:'Reconciliation differences'})).toContainText('Expected PDF is missing');
  await expect(panel.getByRole('list',{name:'Reconciliation differences'})).toContainText('Source record missing from the batch');
  expect((await new AxeBuilder({page}).include('.guide-import-reconciliation').withTags(['wcag2a','wcag2aa','wcag21aa']).analyze()).violations).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  await captureImporter(page,panel,testInfo.outputPath(`import-reconciliation-${view.theme}.png`));
  state.storedFile=pdf;
  const pending=page.waitForEvent('download');
  await panel.getByRole('button',{name:'Download reconciliation report'}).press('Enter');
  const download=await pending;
  expect(download.suggestedFilename()).toBe(`document-reconciliation-${state.importWrites[0].batch_id}.json`);
  const stream=await download.createReadStream();
  const chunks=[];
  for await(const chunk of stream) chunks.push(Buffer.from(chunk));
  const result=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  expect(result).toMatchObject({tenant_id:tenant, unit_id:unit, compared_by_user_id:actor,
   source_manifest_sha256:createHash('sha256').update(csv).digest('hex'),
   summary:{source:2,imported:1,matched:1,needs_review:1},
   rows:[{source_id:'IMPORT-01',findings:[]},{source_id:'LOCAL-MANIFEST-ONLY',findings:['missing_from_batch']}]});
  expect(state.importWrites).toHaveLength(1);
  expect(state.attachments).toBe(0);
  expect(state.writeCount).toBe(0);
  expect(requests.some(value=>value.includes('LOCAL-MANIFEST-ONLY'))).toBe(false);
  state.author=false;
  await panel.getByRole('button',{name:'Download reconciliation report'}).click();
  await expect(page.getByRole('alert').filter({hasText:'The session or import access could not be verified'})).toBeVisible();
  await expect(panel).toHaveCount(0);
  expect(downloads).toBe(1);
 });
}

for (const view of [{width:320,theme:'dark'}, {width:1280,theme:'light'}] as const) {
 test(`migration review survives lost responses with separate actors at ${view.width}px in ${view.theme}`, async ({page}, testInfo) => {
  const state=await fixture(page,false,true,true);
  await page.setViewportSize({width:view.width,height:900});
  await page.emulateMedia({colorScheme:view.theme});
  const importer=await prepareImport(page);
  await importer.getByRole('button',{name:'Create document drafts'}).click();
  const reconciliation=importer.getByRole('region',{name:'Reconcile with the source'});
  const csv=sourceManifestTemplate+'Synthetic Odoo export,IMPORT-01,B,RECEIVE,LAB-NEW,DEMO Receiving procedure,,';
  await reconciliation.getByLabel('Source manifest CSV').setInputFiles({name:'manifest.csv',mimeType:'text/csv',buffer:Buffer.from(csv)});
  await reconciliation.getByRole('button',{name:'Compare batch'}).click();
  state.dropReviewReply=true;
  await reconciliation.getByRole('button',{name:'Send for independent review'}).press('Enter');
  await expect(reconciliation.getByRole('alert')).toContainText('The submission could not be confirmed');
  await reconciliation.getByRole('button',{name:'Retry same submission'}).click();
  await expect(reconciliation.getByText(/Review recorded · Awaiting review/)).toBeVisible();
  expect(state.submits).toHaveLength(2);
  expect(state.submits[0]).toEqual(state.submits[1]);
  const own=page.getByRole('region',{name:'My migration reviews'});
  await own.getByRole('button',{name:'Load reviews'}).click();
  await own.getByRole('button',{name:/Awaiting review/}).click();
  await expect(own.getByRole('heading',{name:/Review batch/})).toBeFocused();
  await expect(own.getByRole('button',{name:'Record decision'})).toHaveCount(0);
  await own.getByRole('button',{name:'Back to reviews'}).press('Enter');
  await expect(own.getByRole('button',{name:/Awaiting review/})).toBeFocused();
  state.reviewer=true;
  await page.reload();
  await page.getByRole('combobox',{name:'Organizational unit',exact:true}).selectOption(unit);
  await page.getByRole('tab',{name:/^Move from another/}).click();
  await expect(page.getByRole('region',{name:'Check a document inventory'})).toHaveCount(0);
  const inbox=page.getByRole('region',{name:'Migration review queue'});
  await inbox.getByRole('button',{name:'Load reviews'}).press('Enter');
  const row=inbox.getByRole('button',{name:/Awaiting review/});
  await row.press('Enter');
  await inbox.getByRole('combobox',{name:'Decision',exact:true}).selectOption('accepted');
  await inbox.getByRole('textbox',{name:'Reason',exact:true}).fill('Independent comparison of the synthetic source records');
  await inbox.getByRole('button',{name:'Back to reviews'}).click();
  await expect(row).toBeFocused();
  await row.press('Enter');
  await expect(inbox.getByRole('textbox',{name:'Reason',exact:true})).toHaveValue('Independent comparison of the synthetic source records');
  await inbox.getByText('1 compared record',{exact:true}).click();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-window.innerWidth)).toBeLessThanOrEqual(1);
  expect((await new AxeBuilder({page}).include('.guide-review-register').withTags(['wcag2a','wcag2aa','wcag21aa']).analyze()).violations).toEqual([]);
  await captureImporter(page,inbox,testInfo.outputPath(`migration-review-${view.theme}.png`));
  await inbox.getByRole('button',{name:'Record decision'}).press('Enter');
  await expect(inbox.getByRole('status')).toHaveText('Decision confirmed from the saved review.');
  expect(state.decisions).toBe(1);
  expect(state.review?.reviewer_user_id).toBe(reviewingActor);
  await expect(inbox.getByText('Accepted',{exact:true})).toBeVisible();
  await inbox.getByRole('button',{name:'Back to reviews'}).click();
  await expect(inbox.getByRole('button',{name:/^Accepted/})).toBeFocused();
  state.revokeReview=true;
  await inbox.getByRole('button',{name:'Refresh reviews'}).click();
  await expect(inbox).toHaveCount(0);
 });
}

for (const view of [{ width: 375, theme: 'light', name: 'mobile' }, { width: 1280, theme: 'dark', name: 'desktop-dark' }] as const) {
 test(`the ${view.name} roadmap separates reported work and recommends a blocked step`, async ({ page, browserName }) => {
  await page.setViewportSize({ width: view.width, height: 900 });
  await page.emulateMedia({ colorScheme: view.theme });
  const s = await fixture(page);
  s.project.steps[0] = { ...s.project.steps[0], status: 'in_progress' };
  s.project.steps[2] = { ...s.project.steps[2], status: 'blocked', notes: 'Awaiting approved procedures.' };
  s.project.steps[3] = { ...s.project.steps[3], status: 'reported', notes: 'Evidence to be reviewed.' };
  await open(page);
  const guide = page.getByRole('region', { name: 'Implementation guide', exact: true });
  const journey = guide.getByRole('region', { name: 'Build a QMS from the beginning', exact: true });
  const progress = journey.getByRole('region', { name: 'Project progress', exact: true });
  await expect(progress.locator('dl [data-state="reported"] dd')).toHaveText('1');
  await expect(progress.locator('dl [data-state="blocked"] dd')).toHaveText('1');
  await expect(progress.getByText('Reported work awaits verification. Unit records are shown separately.')).toBeVisible();
  await expect(guide.getByRole('tablist', { name: 'QMS journeys' })).toHaveCount(0);
  const suggested = progress.getByRole('button', { name: 'Prepare controlled information', exact: true });
  await suggested.press('Enter');
  await expect(journey.getByRole('heading', { name: 'Prepare controlled information', exact: true })).toBeFocused();
  await expect(journey.getByText('Step 3 of 8', { exact: true })).toBeVisible();
  await expect(journey.getByText('Awaiting approved procedures.', { exact: true })).toBeVisible();
  const scan = await new AxeBuilder({ page }).include('#guide-journey-panel').withTags(['wcag2a','wcag2aa','wcag21aa']).analyze();
  expect(scan.violations).toEqual([]);
  await page.evaluate(() => document.fonts.ready);
  if (browserName === 'chromium') {
   const chrome = page.locator('.qms-app-topbar, .skip-link');
   const originalStyles = await chrome.evaluateAll(elements => elements.map((element) => {
    const style = element.getAttribute('style');
    (element as HTMLElement).style.position = 'static';
    if (element.classList.contains('skip-link')) (element as HTMLElement).style.display = 'none';
    return style;
   }));
   const capture = await journey.screenshot({ animations: 'disabled' }).finally(async () => {
    await chrome.evaluateAll((elements, styles) => elements.forEach((element, index) => {
     if (styles[index] === null) element.removeAttribute('style');
     else element.setAttribute('style', styles[index]);
    }), originalStyles);
   });
   expect(capture).toMatchSnapshot(`implementation-roadmap-${view.name}.png`, { maxDiffPixelRatio: 0.02 });
  }

  if (view.width === 375) await page.setViewportSize({ width: 320, height: 750 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  await journey.getByRole('button', { name: 'Update step follow-up', exact: true }).click();
  await expect(suggested).toBeDisabled();
  await journey.getByRole('button', { name: 'Cancel step editing', exact: true }).click();
  await guide.getByRole('button', { name: 'Unit registers', exact: true }).press('Enter');
  await expect(guide.getByRole('heading', { name: 'Unit registers', exact: true })).toBeFocused();
  await guide.getByRole('button', { name: 'Back to journey', exact: true }).press('Enter');
  await expect(journey.getByRole('heading', { name: 'Build a QMS from the beginning', exact: true })).toBeFocused();
  expect(s.writeCount).toBe(0);
 });
}

test('a saved project resumes reported work without marking it verified',async({page})=>{
 const s=await fixture(page);s.exists=false;
 await page.goto('/#implementation-guide-heading');await page.getByRole('combobox',{name:'Organizational unit',exact:true}).selectOption(unit);await page.getByRole('button',{name:'New project',exact:true}).click();
 const form=page.getByRole('form',{name:'New project',exact:true});await form.getByLabel('Code',{exact:true}).fill('QMS-001');await form.getByLabel('Name',{exact:true}).fill('Synthetic saved project');await form.getByLabel('Scope and boundaries').fill('Scope prepared for independent review');await form.getByRole('button',{name:'Create project',exact:true}).click();
 await page.getByRole('button',{name:'Update step follow-up',exact:true}).click();const step=page.getByRole('form',{name:'Step follow-up',exact:true});await step.getByLabel('Work status').selectOption('reported');await step.getByLabel('Follow-up notes').fill('Work reported, evidence acceptance pending');await step.getByRole('button',{name:'Save step follow-up',exact:true}).click();
 await expect(page.getByText('Work reported · pending verification',{exact:true})).toBeVisible();await page.reload();await page.getByRole('combobox',{name:'Organizational unit',exact:true}).selectOption(unit);await page.getByRole('combobox',{name:'Saved project',exact:true}).selectOption(id);await expect(page.getByText('Work reported, evidence acceptance pending',{exact:true})).toBeVisible();
});
test('step conflict and failed reconciliation preserve the mounted draft',async({page})=>{
 const s=await fixture(page);await open(page);await page.getByRole('button',{name:'Update step follow-up',exact:true}).click();const form=page.getByRole('form',{name:'Step follow-up',exact:true});await form.getByLabel('Follow-up notes').fill('Keep this draft after a failed reload');s.writeStatus=409;await form.getByRole('button',{name:'Save step follow-up',exact:true}).click();await expect(form.getByRole('button',{name:'Save step follow-up',exact:true})).toBeDisabled();
 s.readStatus=500;await form.getByRole('button',{name:'Reload step, keep draft',exact:true}).click();await expect(form.getByLabel('Follow-up notes')).toHaveValue('Keep this draft after a failed reload');await expect(page.getByRole('status').filter({hasText:'could not be verified'})).toBeVisible();
 s.readStatus=200;await form.getByRole('button',{name:'Reload step, keep draft',exact:true}).click();await form.getByRole('button',{name:'Use current versions for this draft',exact:true}).click();s.writeStatus=200;await form.getByRole('button',{name:'Save step follow-up',exact:true}).click();await expect(page.getByText('Keep this draft after a failed reload',{exact:true})).toBeVisible();
});
test('ambiguous 502 commit requires reconciliation before a retry',async({page})=>{
 const s=await fixture(page);await open(page);await page.getByRole('button',{name:'Edit project',exact:true}).click();const form=page.getByRole('form',{name:'Edit project',exact:true});await form.getByLabel('Name',{exact:true}).fill('Saved before proxy failed');s.writeStatus=502;s.commitThenFail=true;await form.getByRole('button',{name:'Save project changes',exact:true}).click();await expect(form.getByRole('button',{name:'Save project changes',exact:true})).toBeDisabled();await expect(page.getByRole('alert').filter({hasText:'may have reached the server'})).toBeVisible();expect(s.writeCount).toBe(1);await expect(form.getByLabel('Name',{exact:true})).toHaveValue('Saved before proxy failed');
});
test('metadata and step drafts lock inline, sidebar and scope navigation',async({page})=>{
 await fixture(page);await open(page);
 for(const kind of ['metadata','step']){
  await page.getByRole('button',{name:kind==='metadata'?'Edit project':'Update step follow-up',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'Current organization',exact:true})).toBeDisabled();await expect(page.getByRole('combobox',{name:'Organizational unit',exact:true})).toBeDisabled();await expect(page.getByRole('button',{name:'Open Processes',exact:true})).toBeDisabled();await expect(page.getByRole('link',{name:'Processes',exact:true})).toHaveAttribute('aria-disabled','true');
  await page.getByRole('link',{name:'Processes',exact:true}).click({force:true});await expect(page.getByRole('form',{name:kind==='metadata'?'Edit project':'Step follow-up',exact:true})).toBeVisible();
  await page.getByRole('button',{name:kind==='metadata'?'Cancel editing':'Cancel step editing',exact:true}).click();
 }
});
test('catalog incompatibility is explained without claiming lost permissions',async({page})=>{const s=await fixture(page);s.catalogMismatch=true;await page.goto('/#implementation-guide-heading');await page.getByRole('combobox',{name:'Organizational unit',exact:true}).selectOption(unit);await page.getByRole('combobox',{name:'Saved project',exact:true}).selectOption(id);await expect(page.getByRole('alert').filter({hasText:'incompatible guide catalog'})).toBeVisible();await expect(page.getByRole('combobox',{name:'Organizational unit',exact:true})).toHaveValue(unit);await expect(page.getByRole('button',{name:'Update step follow-up',exact:true})).toHaveCount(0);});
for(const status of [401,403])test(`project HTTP${status} clears project and unit observations`,async({page})=>{const s=await fixture(page);await open(page);await page.getByRole('button',{name:'Edit project',exact:true}).click();s.writeStatus=status;await page.getByRole('form',{name:'Edit project',exact:true}).getByRole('button',{name:'Save project changes',exact:true}).click();await expect(page.getByRole('heading',{name:'Synthetic saved project',exact:true})).toHaveCount(0);await expect(page.getByRole('button',{name:'Open Processes',exact:true})).toHaveCount(0);await expect(page.getByText(status===401?'Your session has expired':'Access required',{exact:true}).first()).toBeVisible();});
test('read-only planning never offers mutations and gaps cannot be reported',async({page})=>{await fixture(page,true);await open(page);await expect(page.getByRole('button',{name:'New project',exact:true})).toHaveCount(0);await expect(page.getByRole('button',{name:'Update step follow-up',exact:true})).toHaveCount(0);await page.getByRole('button',{name:'Confirm the standard, edition and applicability Feature pending',exact:true}).click();await expect(page.getByRole('region',{name:'Saved project follow-up',exact:true}).getByText('Product feature pending',{exact:true})).toBeVisible();});
for(const width of [375,1280])test(`project planning responsive and accessibility ${width}`,async({page},info)=>{await fixture(page);await page.setViewportSize({width,height:900});await open(page);expect(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)).toBeLessThanOrEqual(1);const a=await new AxeBuilder({page}).include('.qms-project-planner').include('.project-step-plan').withTags(['wcag2a','wcag2aa','wcag21aa']).analyze();expect(a.violations).toEqual([]);await info.attach('saved-project',{body:await page.screenshot({fullPage:true}),contentType:'image/png'});});

test('archiving and restoring keep project steps and their notes',async({page})=>{
 const s=await fixture(page);s.project.steps[0].notes='Retain this planning history';await open(page);
 await page.getByRole('button',{name:'Archive project',exact:true}).click();await page.getByRole('textbox',{name:'Reason for archiving',exact:true}).fill('Pause planning for scope review');await page.getByRole('button',{name:'Save status decision',exact:true}).click();await expect(page.getByRole('button',{name:'Update step follow-up',exact:true})).toHaveCount(0);await expect(page.getByText('Retain this planning history',{exact:true})).toBeVisible();
 await page.getByRole('button',{name:'Restore project',exact:true}).click();await page.getByRole('textbox',{name:'Reason for restoring',exact:true}).fill('Resume after scope review');await page.getByRole('button',{name:'Save status decision',exact:true}).click();await expect(page.getByRole('button',{name:'Update step follow-up',exact:true})).toBeVisible();await expect(page.getByText('Retain this planning history',{exact:true})).toBeVisible();
});
test('a product gap can carry planning notes but cannot be reported implemented',async({page})=>{
 await fixture(page);await open(page);await page.getByRole('button',{name:'Confirm the standard, edition and applicability Feature pending',exact:true}).click();await page.getByRole('button',{name:'Update step follow-up',exact:true}).click();const form=page.getByRole('form',{name:'Step follow-up',exact:true});await expect(form.getByRole('combobox',{name:'Work status',exact:true})).toBeDisabled();await expect(form.getByRole('combobox',{name:'Work status',exact:true})).toHaveValue('feature_pending');await form.getByLabel('Follow-up notes').fill('Prepare applicability rationale with the quality professional');await form.getByRole('button',{name:'Save step follow-up',exact:true}).click();await expect(form).toHaveCount(0);await expect(page.getByRole('region',{name:'Saved project follow-up',exact:true}).getByText('Product feature pending',{exact:true})).toBeVisible();
});

test('a definite creation conflict permits correcting values without losing the draft',async({page})=>{
 const s=await fixture(page);await page.goto('/#implementation-guide-heading');await page.getByRole('combobox',{name:'Organizational unit',exact:true}).selectOption(unit);await page.getByRole('button',{name:'New project',exact:true}).click();const form=page.getByRole('form',{name:'New project',exact:true});await form.getByLabel('Code',{exact:true}).fill('QMS-001');await form.getByLabel('Name',{exact:true}).fill('Keep this new project draft');s.writeStatus=409;await form.getByRole('button',{name:'Create project',exact:true}).click();await expect(form.getByLabel('Name',{exact:true})).toHaveValue('Keep this new project draft');await expect(form.getByRole('button',{name:'Create project',exact:true})).toBeEnabled();await form.getByLabel('Code',{exact:true}).fill('QMS-002');s.writeStatus=200;await form.getByRole('button',{name:'Create project',exact:true}).click();await expect(page.getByRole('heading',{name:'Keep this new project draft',exact:true})).toBeVisible();
});

test('Unicode API-sized text remains readable and editable with character limits',async({page})=>{
 await page.setViewportSize({width:375,height:812});
 const s=await fixture(page),name='\u{1F9EA}'.repeat(160),notes='\u{1F4CB}'.repeat(2000);
 s.project.name=name;s.project.scope_summary='\u{1F30D}'.repeat(4000);s.project.row_version=2;s.project.steps[0]={...s.project.steps[0],row_version:2,status:'reported',notes};
 await page.goto('/#implementation-guide-heading');await page.getByRole('combobox',{name:'Organizational unit',exact:true}).selectOption(unit);await page.getByRole('combobox',{name:'Saved project',exact:true}).selectOption(id);
 await expect(page.getByRole('heading',{name,exact:true})).toBeVisible();await expect(page.getByText(notes,{exact:true})).toBeVisible();
 await page.getByRole('button',{name:'Edit project',exact:true}).click();const metadata=page.getByRole('form',{name:'Edit project',exact:true});
 await metadata.getByLabel('Name',{exact:true}).fill('x'.repeat(161));await metadata.getByRole('button',{name:'Save project changes',exact:true}).click();await expect(metadata.getByLabel('Name',{exact:true})).toHaveAttribute('aria-invalid','true');await expect(page.getByRole('status').filter({hasText:'Use up to 40 characters'})).toBeVisible();expect(s.writeCount).toBe(0);
 await metadata.getByLabel('Name',{exact:true}).fill(name);await metadata.getByRole('button',{name:'Save project changes',exact:true}).click();await expect(metadata).toHaveCount(0);await expect(page.getByRole('heading',{name,exact:true})).toBeVisible();expect(s.writeCount).toBe(1);
 await page.getByRole('button',{name:'Update step follow-up',exact:true}).click();const step=page.getByRole('form',{name:'Step follow-up',exact:true});await step.getByLabel('Follow-up notes').fill('x'.repeat(2001));await step.getByRole('button',{name:'Save step follow-up',exact:true}).click();await expect(step.getByLabel('Follow-up notes')).toHaveAttribute('aria-invalid','true');await expect(page.getByRole('status').filter({hasText:'Enter follow-up notes'})).toBeVisible();expect(s.writeCount).toBe(1);
 await step.getByLabel('Follow-up notes').fill(notes);await step.getByRole('button',{name:'Save step follow-up',exact:true}).click();await expect(step).toHaveCount(0);await expect(page.getByText(notes,{exact:true})).toBeVisible();expect(s.writeCount).toBe(2);
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
});
