/**
 * Paid HitPay rows written by the trusted /pay backend.
 * Add to the existing Apps Script project; leave manual doPost unchanged.
 * Never expose this processor via a public web app action.
 * The gateway columns must be writable only by trusted server/staff.
 * Dry run first. No email is sent until explicitly enabled in Script Properties.
 */
function hitpayColEligibility_(r, amounts, since) {
  const str = v => String(v == null ? '' : v).trim();
  const lower = v => str(v).toLowerCase();
  if (lower(r[28]) !== 'hitpay') return 'not-hitpay';
  if (!['paid','completed','verified','successful','success'].includes(lower(r[34]))) return 'not-paid';
  if (!['','new','pending','pending col','payment verified','paid','pending processing','payment received','hitpay paid'].includes(lower(r[21]))) return 'existing-processing-status';
  if (str(r[22])) return 'existing-col-or-remarks-review';
  if (![1,2,3,4,5,6,7,8,10,29,30,31,33].every(i => str(r[i]))) return 'missing-required-data';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(str(r[5]))) return 'invalid-email';
  if (!/^GRANTED\b/i.test(str(r[23])) || !/channels:WhatsApp,email/i.test(str(r[23]))) return 'missing-consent';
  const amount = Number(str(r[32]).replace(/,/g,''));
  const expected = amounts[lower(r[7])];
  if (!Number.isFinite(amount) || !Number.isFinite(expected) || amount <= 0 ||
      Math.round(amount*100) !== Math.round(expected*100)) return 'amount-review';
  const paid = r[33] instanceof Date ? r[33] : new Date(str(r[33]));
  if (!Number.isFinite(paid.getTime()) || paid.getTime() < since || paid.getTime() > Date.now()+300000) return 'paid-date-review';
  return 'eligible';
}
function hitpayColConfig_() {
  const props = PropertiesService.getScriptProperties();
  const source = JSON.parse(props.getProperty('HITPAY_COL_AMOUNTS_JSON') || '{}');
  const amounts = {};
  Object.keys(source).forEach(k => { amounts[k.trim().toLowerCase()] = Number(source[k]); });
  const since = Date.parse(props.getProperty('HITPAY_COL_START_AT') || '');
  if (!Number.isFinite(since) || !Object.keys(amounts).length ||
      Object.keys(amounts).some(k=>!Number.isFinite(amounts[k]) || amounts[k]<=0))
    throw new Error('Configure HITPAY_COL_START_AT and HITPAY_COL_AMOUNTS_JSON first.');
  return {props,amounts,since};
}
function hitpayColSheet_() {
  const sh = SpreadsheetApp.openById(BRIEFING_SHEET_ID).getSheetByName(BRIEFING_SHEET_NAME);
  if (!sh || sh.getMaxColumns()<36) throw new Error('Missing payment columns');
  const h = sh.getRange(1,1,1,36).getDisplayValues()[0];
  const required={1:'Registration Reference',3:'IC / Passport',5:'Email Address',7:'Programme',21:'Processing Status',22:'Remarks',23:'WhatsApp & Email Contact Consent',28:'Payment Gateway',29:'Payment Reference',30:'HitPay Payment ID',31:'Payment Method',32:'Amount (MYR)',33:'Paid At',34:'Gateway Status',35:'Receipt URL'};
  Object.keys(required).forEach(i=>{if(h[i]!==required[i])throw new Error('Unexpected header in column '+(Number(i)+1));});
  return sh;
}
function hitpayIdentity_(r) {
  return String(r[3]||'').trim().replace(/[\s-]/g,'').toUpperCase()+'|'+String(r[5]||'').trim().toLowerCase();
}
function hitpayColDecision_(row, rows, index, cfg) {
  const eligibility=hitpayColEligibility_(row,cfg.amounts,cfg.since);
  if(eligibility!=='eligible') return eligibility;
  const str=v=>String(v||'').trim();
  const id=hitpayIdentity_(row).split('|')[0];
  if(rows.some((other,i)=>i!==index && (
     (str(other[29]) && str(other[29])===str(row[29])) ||
     (str(other[30]) && str(other[30])===str(row[30])) ||
     (str(other[1]) && str(other[1])===str(row[1])) ||
     (id && hitpayIdentity_(other).split('|')[0]===id)
  ))) return 'duplicate-or-identity-review';
  const key='DONE_'+str(row[5]).toLowerCase()+'_'+str(row[3]);
  if(cfg.props.getProperty(key)) return 'already-completed';
  return 'eligible';
}
// Read-only; output includes row numbers and decisions, not applicant PII.
function previewHitPayColRows() {
  const cfg=hitpayColConfig_(), sh=hitpayColSheet_(), n=sh.getLastRow()-1;
  if(n<1) return [];
  const rows=sh.getRange(2,1,n,36).getValues();
  const display=sh.getRange(2,1,n,36).getDisplayValues();
  rows.forEach((r,i)=>{r[3]=display[i][3];r[4]=display[i][4];});
  const result=rows.map((r,i)=>({row:i+2,decision:hitpayColDecision_(r,rows,i,cfg)})).filter(x=>x.decision!=='not-hitpay');
  console.log(JSON.stringify(result));
  return result;
}
function processHitPayColRows() {
  const cfg=hitpayColConfig_();
  if(cfg.props.getProperty('HITPAY_COL_ENABLED')!=='YES') return;
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(1000)) return;
  try {
    const sh=hitpayColSheet_(), n=sh.getLastRow()-1;
    if(n<1) return;
    const rows=sh.getRange(2,1,n,36).getValues();
    const display=sh.getRange(2,1,n,36).getDisplayValues();
    rows.forEach((r,i)=>{r[3]=display[i][3];r[4]=display[i][4];});
    let processed=0;
    for(let i=0;i<rows.length && processed<5;i++){
      const r=rows[i];
      if(hitpayColDecision_(r,rows,i,cfg)!=='eligible') continue;
      processed++;
      try { issueHitPayColForRow_(sh,i+2,r,cfg.props); }
      catch(err) {
        // An ambiguous email failure must not trigger automatic resend.
        sh.getRange(i+2,22).setValue('HitPay COL - Review Required');
        SpreadsheetApp.flush();
        console.error('HitPay COL row '+(i+2)+' needs review');
      }
    }
  } finally { lock.releaseLock(); }
}
function issueHitPayColForRow_(sh,row,r,props) {
  if(typeof sendColEmail_!=='function') throw new Error('Existing COL email helper missing');
  const s=v=>String(v==null?'':v).trim();
  const p={fullName:s(r[2]),ic:s(r[3]),phone:s(r[4]),email:s(r[5]),address:s(r[6]),
    programme:s(r[7]),intake:s(r[8]),studyMode:s(r[9])||'Full Time',paymentMethod:s(r[10]),
    applicantType:s(r[19]),country:s(r[20]),contactConsent:true};
  const ref=s(r[1]), key='DONE_'+p.email.toLowerCase()+'_'+p.ic;
  const duration=getDuration_(p.programme);
  if(!duration)throw new Error('Unknown programme duration');
  sh.getRange(row,22).setValue('HitPay COL - Processing');
  SpreadsheetApp.flush();
  const root=DriveApp.getFolderById(ROOT_FOLDER_ID);
  const safe=p.fullName.replace(/[^A-Za-z0-9_-]+/g,'_');
  const folder=root.createFolder(safe+'_'+p.ic);
  folder.createFolder('01_Application_Documents');
  const offers=folder.createFolder('02_Offer_Letter');
  const copy=DriveApp.getFileById(TEMPLATE_DOC_ID).makeCopy('TEMP_COL_'+safe,offers);
  const doc=DocumentApp.openById(copy.getId()), body=doc.getBody();
  const map={'{{FULL_NAME}}':p.fullName,'{{IC}}':p.ic,'{{PERMANENT_ADDRESS}}':formatAddress_(p.address),
    '{{PROGRAM}}':p.programme,'{{STUDY_MODE}}':p.studyMode,'{{PROGRAMME_DURATION}}':duration,
    '{{INTAKE}}':p.intake,'{{DATE_ISSUED}}':Utilities.formatDate(new Date(),'GMT+8','dd MMMM yyyy')};
  Object.keys(map).forEach(k=>body.replaceText(k,map[k]||''));
  doc.saveAndClose();
  const pdf=offers.createFile(copy.getAs(MimeType.PDF)).setName('COL_'+safe+'_'+p.ic+'.pdf');
  copy.setTrashed(true);
  // Update only processing status and COL link, preserve the payment row/columns.
  sh.getRange(row,23).setFormula('=HYPERLINK("'+pdf.getUrl()+'","View COL")');
  sh.getRange(row,22).setValue('HitPay COL - Email Sending');
  SpreadsheetApp.flush();
  sendColEmail_(p,duration,pdf,ref);
  props.setProperty(key,ref);
  sh.getRange(row,22).setValue('COL Issued & Emailed');
  SpreadsheetApp.flush();
}
function installHitPayColTrigger() {
  const cfg=hitpayColConfig_();
  if(cfg.props.getProperty('HITPAY_COL_ENABLED')!=='YES') throw new Error('Enable only after dry-run and live verification.');
  hitpayColSheet_();
  if(!ScriptApp.getProjectTriggers().some(t=>t.getHandlerFunction()==='processHitPayColRows'))
    ScriptApp.newTrigger('processHitPayColRows').timeBased().everyMinutes(1).create();
}
