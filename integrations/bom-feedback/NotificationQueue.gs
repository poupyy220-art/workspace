// CANDIDATE ONLY. Persistent notifications, separate from all business operations.
const NQ_SHEET = 'LINE Notification Outbox';
const NQ_CONTROL_KEY = 'config-notification-v1';
const NQ_OBSERVATION_TTL_MS = 30000;
function nqTimestamp_(value) {
  if(typeof value!=='string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value))return NaN;
  const at=Date.parse(value);
  return Number.isFinite(at) && new Date(at).toISOString().replace('.000Z','Z')===value.replace('.000Z','Z')?at:NaN;
}
// No endpoint can initialize or enable delivery. Owner-reviewed setup only.
function nqControl_(records) {
  const matches=records.filter(function(x){return x.key===NQ_CONTROL_KEY;});
  if(matches.length!==1)return null;
  const c=matches[0], at=nqTimestamp_(c.cutoverAt);
  return c.type==='config' && c.schema===1 && Number.isFinite(at) && at<=Date.now() &&
    typeof c.deliveryEnabled==='boolean' ? c : null;
}
function nqInitialize_() {
  return withLock_(function(){
    const sheet=nqStore_(), records=nqRead_(sheet);
    if(records.some(function(x){return x.key===NQ_CONTROL_KEY;}))throw new Error('Control already exists; do not reset cutover');
    // Existing events/batches never acquire eligibility merely by initializing.
    records.forEach(function(x){
      if(x.type==='event' && x.state!=='sent'){x.state='held_legacy';x.holdReason='preexisting_queue';nqSave_(sheet,x);}
      if(x.type==='batch' && x.state!=='sent'){x.state='review';x.error='preexisting_batch';nqSave_(sheet,x);}
    });
    nqSave_(sheet,{key:NQ_CONTROL_KEY,type:'config',schema:1,cutoverAt:new Date().toISOString(),deliveryEnabled:false});
  });
}
function nqBlockedId_(eventId,ref) {
  return String(ref&&ref.id||'').trim().toUpperCase()==='U014' || /(^|[^A-Z0-9])U0*14([^0-9]|$)/i.test(String(eventId));
}
function nqOriginReason_(control,origin) {
  if(!control)return 'cutover_not_initialized';
  if(!origin || ['row_created','github_commit','cloudflare_deployment'].indexOf(origin.source)<0 || !Array.isArray(origin.times) || !origin.times.length)return 'source_age_unknown';
  if(origin.source==='cloudflare_deployment'&&!newSiteOriginValid_(origin,origin.versionId,false))return 'source_age_unknown';
  const cutoff=nqTimestamp_(control.cutoverAt), now=Date.now();
  for(let i=0;i<origin.times.length;i++){
    const at=nqTimestamp_(origin.times[i]);
    if(!Number.isFinite(at)||at>now)return 'source_age_unknown';
    if(at<=cutoff)return 'source_before_cutover';
  }
  return '';
}
function nqRowOrigin_(sheet,row,id,reply) {
  const value=sheet.getRange(row,2).getValue();
  const origin={source:'row_created',times:[value instanceof Date?value.toISOString():String(value||'')]};
  // PR completion text needs the actual merge date, not the later scan time.
  if(/PR #\d+/.test(reply)){
    const records=nqRead_(nqStore_()), key='origin-'+sha256_(JSON.stringify([id,reply]));
    const source=records.find(function(x){return x.key===key && x.type==='origin';});
    origin.times.push(source?source.mergedAt:'');
  }
  return origin;
}
function nqRememberMerge_(id,reply,mergedAt) {
  const sheet=nqStore_(), records=nqRead_(sheet),key='origin-'+sha256_(JSON.stringify([id,reply]));
  if(!records.some(function(x){return x.key===key;}))nqSave_(sheet,{key:key,type:'origin',mergedAt:mergedAt});
}
function nqStore_() {
  const book = SpreadsheetApp.openById(requiredProperty_('SPREADSHEET_ID'));
  let sheet = book.getSheetByName(NQ_SHEET);
  if (!sheet) { sheet = book.insertSheet(NQ_SHEET); sheet.getRange(1, 1, 1, 2).setValues([['Key', 'Notification state JSON']]); }
  const header=sheet.getRange(1,1,1,2).getValues()[0];
  if(header[0]!=='Key'||header[1]!=='Notification state JSON')throw new Error('Notification queue schema mismatch');
  return sheet;
}
function nqRead_(sheet) {
  const last = sheet.getLastRow();
  const seen=Object.create(null);
  return last < 2 ? [] : sheet.getRange(2, 1, last - 1, 2).getValues().map(function(r, i) {
    if (!r[0] && !r[1]) return null;
    const value = JSON.parse(String(r[1]));
    if (value.key !== r[0]) throw new Error('Notification queue integrity error');
    if(seen[value.key])throw new Error('Duplicate notification queue key');
    seen[value.key]=true;
    value.row = i + 2; return value;
  }).filter(Boolean);
}
function nqSave_(sheet, value) {
  const stored = Object.assign({}, value); delete stored.row;
  const json = JSON.stringify(stored);
  if (json.length > 40000) throw new Error('Notification record too large');
  if (!value.row) value.row = Math.max(2, sheet.getLastRow() + 1);
  sheet.getRange(value.row, 1, 1, 2).setValues([[value.key, json]]);
  SpreadsheetApp.flush();
}
function nqEnqueueLocked_(group, eventId, text, kind, ref, card, origin) {
  if (!isAllowedLineGroup_(group)) return {ok:false,error:'group_not_allowed'};
  text = String(text || '').trim();
  if (!text || text.length > 5000 || !eventId) return {ok:false,error:'invalid_notification'};
  kind = kind === 'decision' || kind === 'exception' ? kind : 'normal';
  const sheet = nqStore_(), records = nqRead_(sheet);
  const fingerprint = sha256_(JSON.stringify([text,card||null]));
  const key = 'event-' + sha256_(JSON.stringify([group, eventId, fingerprint]));
  const existing = records.find(function(x) {return x.key === key;});
  if (existing) return {ok:true,queued:existing.state !== 'sent',sent:existing.state === 'sent',held:existing.state==='held_legacy',holdReason:existing.holdReason||'',duplicate:true,notificationKey:key};
  const reason=nqBlockedId_(eventId,ref)?'u014_auto_notification_blocked':nqOriginReason_(nqControl_(records),origin);
  const item = {key:key,type:'event',group:group,eventId:eventId,text:text,kind:kind,ref:ref || null,card:card||null,origin:origin||null,state:reason?'held_legacy':'pending',holdReason:reason,createdAt:new Date().toISOString()};
  nqSave_(sheet,item);
  return {ok:true,queued:true,sent:false,held:!!reason,holdReason:reason,duplicate:false,notificationKey:key};
}
function nqEnqueue_(group,eventId,text,kind,ref,origin) {
  return withLock_(function(){return nqEnqueueLocked_(group,eventId,text,kind,ref,null,origin);});
}
function nqDay_(now) {return new Date(now.getTime()+8*3600000).toISOString().slice(0,10);}
// 2026-11-17 改週五保底（原每個平日17點）：有新事件時 reply 附帶多半已經送達，這裡只當保底，避免額度被天天扣。
function nqDigestTime_(now) {const p=taipeiParts_(now);return p.weekday===5 && p.hour===17;}
function nqCommitRefs_(sheet,records,batch) {
  batch.items.forEach(function(key) {
    const item=records.find(function(x){return x.key===key;});
    if(!item) throw new Error('Notification batch missing event');
    if(item.state!=='sent'){item.state='sent';item.sentAt=batch.sentAt;nqSave_(sheet,item);}
    if(!item.ref) return;
    const ref=item.ref, book=SpreadsheetApp.openById(requiredProperty_('SPREADSHEET_ID'));
    const target=book.getSheetByName(ref.sheet);
    if(!target) return;
    const row=findFeedbackRow_(target,ref.id);
    if(!row) return;
    // Never overwrite a newer reply, a moved group, or a colleague's confirmation.
    const columns=ref.id.charAt(0)==='U'?DATA_COLUMNS:LINE_COLUMNS;
    if(String(target.getRange(row,columns.group).getValue())!==item.group) return;
    if(String(target.getRange(row,columns.reply).getValue()).trim()!==ref.reply) return;
    const old=String(target.getRange(row,columns.replyStatus).getValue());
    if(old==='同事已確認') return;
    if(ref.reminder){target.getRange(row,FEEDBACK_EXTRA_COLUMNS.remindedAt).setValue(new Date(batch.sentAt));return;}
    target.getRange(row,columns.replyStatus).setValue(ref.fixed?'修好已通知':'已發送');
    target.getRange(row,columns.replyTime).setValue(new Date(batch.sentAt));
  });
}
function nqGroupCost_(group) {
  const response=UrlFetchApp.fetch('https://api.line.me/v2/bot/group/'+encodeURIComponent(group)+'/members/count',{
    headers:{Authorization:'Bearer '+requiredProperty_('LINE_CHANNEL_ACCESS_TOKEN')},muteHttpExceptions:true});
  if(response.getResponseCode()!==200) return null;
  const n=Number(JSON.parse(response.getContentText()).count);
  return Number.isSafeInteger(n)&&n>0?n:null;
}
// Fresh local GET observations do not guarantee the provider's approximate usage is current.
function nqObserveLimits_() {
  const startedAt=Date.now();
  const quota=getLineQuota_(), quotaObservedAt=Date.now();
  return {quota:quota,startedAt:startedAt,quotaObservedAt:quotaObservedAt};
}
function nqObservationFresh_(observation,at) {
  return observation && [observation.startedAt,observation.quotaObservedAt,observation.countObservedAt,at].every(Number.isFinite) &&
    observation.startedAt<=observation.quotaObservedAt && observation.quotaObservedAt<=observation.countObservedAt &&
    observation.countObservedAt<=at && at-observation.startedAt<=NQ_OBSERVATION_TTL_MS;
}
function nqHoldQuotaReview_(sheet,batch,reason) {
  batch.state='review';batch.error=reason;batch.reviewRequiredAt=new Date().toISOString();
  // No scheduler or quota recovery releases review. Owner approval must explicitly restore pending.
  nqSave_(sheet,batch);
}
function nqDeliverLocked_(sheet,records,batch,now,releaseScope) {
  if(!isAllowedLineGroup_(batch.group)) return;
  if(batch.state==='sent'){nqCommitRefs_(sheet,records,batch);return;}
  const control=nqControl_(records);
  const hasRelease=batch.kind==='release'||Array.isArray(batch.items)&&batch.items.some(function(k){return records.some(function(x){return x.key===k&&x.type==='event'&&/^release:/.test(x.eventId||'');});});
  if(hasRelease&&!newSiteRecoveryScopeValid_(releaseScope,batch,records))return;
  if(!control || control.deliveryEnabled!==true&&!newSiteRecoveryScopeValid_(releaseScope,batch,records))return;
  if(!Array.isArray(batch.items) || !batch.items.length || batch.items.some(function(key){
    const item=records.find(function(x){return x.key===key && x.type==='event';});
    return !item || item.state==='held_legacy' || nqBlockedId_(item.eventId,item.ref) || nqOriginReason_(control,item.origin);
  })){batch.state='review';batch.error='batch_source_not_eligible';nqSave_(sheet,batch);return;}
  if(batch.state==='review') return;
  if(['quota_insufficient','quota_or_members_unknown','quota_observation_expired','line_http_429'].indexOf(batch.error)>=0){
    nqHoldQuotaReview_(sheet,batch,batch.error);return;
  }
  if(batch.firstAttempt && now.getTime()-Date.parse(batch.firstAttempt)>=23*3600000){
    if(batch.state==='pending' && batch.httpStatus===429 && !batch.uncertainSeen){batch.firstAttempt=null;batch.retryKey=Utilities.getUuid();}
    else {batch.state='review';batch.error='retry_window_expired';nqSave_(sheet,batch);return;}
  }
  let observation,quota,cost;
  try{observation=nqObserveLimits_();quota=observation.quota;cost=nqGroupCost_(batch.group);observation.countObservedAt=Date.now();}catch(_){quota=null;}
  if(!quota || !Number.isSafeInteger(quota.used) || quota.used<0 || cost===null || cost===undefined ||
    (quota.limit!==null && (!Number.isSafeInteger(quota.limit)||quota.limit<0))){nqHoldQuotaReview_(sheet,batch,'quota_or_members_unknown');return;}
  if(!nqObservationFresh_(observation,Date.now())){nqHoldQuotaReview_(sheet,batch,'quota_observation_expired');return;}
  const month=nqDay_(now).slice(0,7), ledgerKey='quota-'+month;
  let ledger=records.find(function(x){return x.key===ledgerKey;});
  if(!ledger){ledger={key:ledgerKey,type:'quota',floor:quota.used};records.push(ledger);}
  const used=Math.max(quota.used,ledger.floor);
  // A retry reuses exactly the same payload and retry key. Still fail closed when remaining quota is uncertain.
  if(quota.limit!==null && quota.limit-used<cost){nqHoldQuotaReview_(sheet,batch,'quota_insufficient');return;}
  if(!batch.firstAttempt) batch.firstAttempt=now.toISOString();
  batch.state='sending';batch.attempts=(batch.attempts||0)+1;batch.error='';nqSave_(sheet,batch);
  if(!nqObservationFresh_(observation,Date.now())){nqHoldQuotaReview_(sheet,batch,'quota_observation_expired');return;}
  let response;
  try {response=UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push',{
    method:'post',contentType:'application/json',headers:{Authorization:'Bearer '+requiredProperty_('LINE_CHANNEL_ACCESS_TOKEN'),'X-Line-Retry-Key':batch.retryKey},
    payload:JSON.stringify({to:batch.group,messages:[{type:'text',text:batch.text}]}),muteHttpExceptions:true});}
  catch(_){batch.state='uncertain';batch.uncertainSeen=true;batch.error='transport_outcome_unknown';if(!batch.reserved){ledger.floor=used+cost;batch.reserved=true;nqSave_(sheet,ledger);}nqSave_(sheet,batch);return;}
  const code=response.getResponseCode(), headers=response.getAllHeaders();
  const accepted=Object.keys(headers).some(function(k){return k.toLowerCase()==='x-line-accepted-request-id'&&!!headers[k];});
  batch.httpStatus=code;
  // Do not persist raw response bodies, headers, tokens, or destination identifiers in diagnostics.
  if(code===200 || (code===409 && accepted)){
    if(!batch.reserved){ledger.floor=used+cost;batch.reserved=true;nqSave_(sheet,ledger);}
    batch.state='sent';batch.sentAt=now.toISOString();batch.sentDay=nqDay_(now);batch.error='';nqSave_(sheet,batch);
    nqCommitRefs_(sheet,records,batch);
  } else {
    batch.state=code>=500?'uncertain':'review';
    batch.error='line_http_'+code;
    if(code===429)batch.reviewRequiredAt=new Date().toISOString();
    if(code>=500){batch.uncertainSeen=true;if(!batch.reserved){ledger.floor=used+cost;batch.reserved=true;nqSave_(sheet,ledger);}}
    nqSave_(sheet,batch);
  }
}
function nqFlush_(now,urgentOnly) {
  return withLock_(function(){
    const sheet=nqStore_(), records=nqRead_(sheet), today=nqDay_(now);
    const control=nqControl_(records);
    // Only notification delivery is gated; business processing and Reply remain independent.
    if(!control || control.deliveryEnabled!==true)return;
    records.filter(function(x){return x.type==='event' && x.state==='pending' && !/^release:/.test(x.eventId||'');}).forEach(function(item){
      const reason=nqBlockedId_(item.eventId,item.ref)?'u014_auto_notification_blocked':nqOriginReason_(control,item.origin);
      if(reason){item.state='held_legacy';item.holdReason=reason;nqSave_(sheet,item);}
    });
    // Repair receipts after a prior crash before planning anything new.
    records.filter(function(x){return x.type==='batch'&&x.state==='sent';}).forEach(function(b){nqCommitRefs_(sheet,records,b);});
    const groups=String(PropertiesService.getScriptProperties().getProperty('LINE_GROUP_IDS')||'').split(',').map(function(x){return x.trim();}).filter(Boolean);
    groups.forEach(function(group){
      ['urgent','digest'].forEach(function(kind){
        if(kind==='digest' && (urgentOnly || !nqDigestTime_(now))) return;
        if(kind==='digest' && records.some(function(x){return x.type==='batch'&&x.group===group&&x.kind==='digest'&&x.state==='sent'&&x.sentDay===today;})) return;
        let batch=records.find(function(x){return x.type==='batch'&&x.group===group&&x.kind===kind&&x.state!=='sent';});
        if(!batch){
          const items=records.filter(function(x){return x.type==='event'&&x.group===group&&x.state==='pending'&&!/^release:/.test(x.eventId||'')&&(kind==='urgent'?x.kind!=='normal':x.kind==='normal');}).slice(0,kind==='urgent'?1:20);
          if(!items.length)return;
          const text=kind==='urgent'?items[0].text:'📋 今日新增處理結果（'+today+'）\n'+items.map(function(x){return '・'+x.text.replace(/\s+/g,' ').slice(0,200);}).join('\n')+'\n完整回覆請輸入「查 U編號」或「查 F編號」。';
          batch={key:'batch-'+Utilities.getUuid(),type:'batch',group:group,kind:kind,items:items.map(function(x){return x.key;}),text:text,state:'pending',retryKey:Utilities.getUuid(),createdAt:now.toISOString()};
          nqSave_(sheet,batch);records.push(batch);
          items.forEach(function(x){x.state='batched';x.batchKey=batch.key;nqSave_(sheet,x);});
        }
        nqDeliverLocked_(sheet,records,batch,now);
      });
    });
  });
}
function nqQuery_(event,group,id) {
  const data=id.charAt(0)==='U',columns=data?DATA_COLUMNS:LINE_COLUMNS;
  const sheet=data?SpreadsheetApp.openById(requiredProperty_('SPREADSHEET_ID')).getSheetByName(DATA_REQUEST_SHEET):getSheet_(FEEDBACK_SHEET);
  const row=sheet?findFeedbackRow_(sheet,id):0;
  if(!row || String(sheet.getRange(row,columns.group).getValue())!==group){lineReply_(event.replyToken,'此群組查無該編號。');return;}
  const status=String(sheet.getRange(row,columns.status).getValue()), replyStatus=String(sheet.getRange(row,columns.replyStatus).getValue());
  const reply=String(sheet.getRange(row,columns.reply).getValue());
  // F drafts remain private until approval; status queries do not publish them.
  const approved=['核准發送','待摘要','待即時通知','已發送','修好待通知','修好待摘要','修好已通知','發送失敗'].indexOf(replyStatus)>=0;
  if(approved){
    const queue=SpreadsheetApp.openById(requiredProperty_('SPREADSHEET_ID')).getSheetByName(NQ_SHEET);
    const item=queue?nqRead_(queue).reverse().find(function(x){return x.type==='event'&&x.group===group&&x.ref&&x.ref.id===id&&x.ref.reply===reply&&x.card;}):null;
    if(item){lineReplyMessages_(event.replyToken,[{type:'flex',altText:(id+'｜'+status+'｜'+reply).slice(0,390),contents:buildDataUpdateCard_(id,item.card)}]);return;}
  }
  lineReply_(event.replyToken,(id+'｜'+status+'\n通知：'+replyStatus+(approved&&reply?'\n'+reply:'')).slice(0,5000));
}
