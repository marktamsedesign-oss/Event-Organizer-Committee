/**
 * PASKO NG ANGKAN 2026 — Google Apps Script API (v2.4; v23 wire compatible)
 * Deploy as Web app: Execute as Me; Who has access: Anyone.
 *
 * WHAT CHANGED IN v2:
 * - PIN replaced with a single shared group password. It is stored ONLY in
 *   Project Settings -> Script properties -> key GROUP_PASSWORD, never in this file.
 * - Directors/Assistant Director can add/edit committees and assign/reassign
 *   multiple heads and support members per committee.
 * - Committee Heads can add tasks for their committee and assign members,
 *   and can add people to support roles in their own committee.
 * - Finance committee can record Cash on Hand / Receivables / Expenses.
 * - Food committee can record food/drink/other items with remarks & assignment.
 * - Persistent, revocable signed-in sessions replace six-hour cache expiration.
 * - Full, validated Google Sheets snapshots and participant registration.
 * - v2.9.2 bulk registration saves (up to 20 per request) with stable IDs and receipts.
 * - v2.9.3 strict directory counts and complete snapshot contract.
 * - v2.9.5 receivable receipt ledger: safe confirmation/reversal, sourced collected funds.
 *
 * SECURITY NOTE: a shared group password is convenience-level protection only.
 * Treat registration names as personal data; restrict spreadsheet sharing.
 * The shared group password is not a substitute for individual authentication.
 */
const APP = {
  NAME: "Pasko ng Angkan 2026",
  EVENT_DATE: "2026-12-13",
  TZ: "Asia/Manila",
  SESSION_DAYS: 365, // rolling renewal; re-authentication if inactive for one year
  API_VERSION: 29,
  SHEETS: {
    Users: ["id","name","position","accessRole","active","createdAt"],
    Committees: ["id","name","description","active","createdAt"],
    CommitteeMembers: ["id","committeeId","userId","name","role","supportRole","active","createdAt"],
    Tasks: ["id","committeeId","title","description","assigneeIds","priority","dueDate","status","progress","latestUpdate","createdBy","updatedAt"],
    TaskUpdates: ["id","taskId","committeeId","actorId","actorName","status","progress","note","timestamp"],
    ActivityLogs: ["id","actorId","actorName","action","message","timestamp"],
    FinanceEntries: ["id","type","amount","description","date","recordedBy","recordedByName","createdAt"],
    FinanceCollections: ["id","receivableId","amount","source","date","receivedBy","receivedByName","createdAt","status","reversedAt","reversedByName"],
    FinancePayouts: ["id","payableId","amount","date","releasedBy","releasedByName","createdAt","status","reversedAt","reversedByName"],
    RegistrationPayments: ["id","registrationId","amount","registrationType","date","receivedBy","receivedByName","createdAt","status","reversedAt","reversedByName"],
    FoodItems: ["id","item","category","quantity","remarks","assignedTo","assignedToName","status","createdAt","updatedAt"],
    // Prevent duplicate changes when the same Sync request is retried after a timeout.
    WriteReceipts: ["requestId","action","result","timestamp"],
    PersistentSessions: ["id","userId","createdAt","lastSeenAt","expiresAt","revoked"],
    Registrations: ["id","name","registrationType","attendeeCount","notes","registeredBy","registeredByName","createdAt","updatedAt","active"]
  }
};

// The password lives only in Script properties so it is never published with
// this file. Sign-in is refused with a clear message until it is set.
function getGroupPassword_() {
  const value = String(PropertiesService.getScriptProperties().getProperty("GROUP_PASSWORD") || "").trim();
  if (!value) throw new Error("Sign-in is not configured: set GROUP_PASSWORD in Apps Script Project Settings → Script properties.");
  return value;
}

function doGet(e) {
  const p = e.parameter || {};
  let result;
  try {
    const action = p.action || "bootstrap";
    if (action === "bootstrap") result = bootstrap_();
    else if (action === "receipt") result = receipt_(p.requestId);
    else if (action === "getData") result = withLock_(()=>getData_(p));
    else if (action === "getMemberCatalog") result = getMemberCatalog_(p);
    else if (action === "getTaskUpdates") result = getTaskUpdates_(p);
    else result = {ok:false,error:"Unknown action"};
  } catch (err) {
    result = {ok:false,error:safeError_(err)};
  }
  return jsonOutput_(result, p.callback);
}

function doPost(e) {
  const p=e.parameter||{};
  const requestId=String(p.requestId||"");
  try {
    if(!/^[a-zA-Z0-9_-]{10,128}$/.test(requestId)) throw new Error("Invalid request identifier.");
    const payload=JSON.parse(p.payload||"{}");
    const action=p.action;
    // The POST is serialized under one lock; retrying with the same requestId
    // returns the saved original result instead of repeating a side effect.
    const result=withLock_(()=>{
      if(action==="login")return login_(payload.userId,payload.password);
      // bootstrap/setup creates the receipt ledger. Avoid schema scans on every edit.
      if(!SpreadsheetApp.getActiveSpreadsheet().getSheetByName("WriteReceipts"))ensureSchema_();
      const prior=readWriteReceipt_(requestId);
      if(prior)return prior;
      const output=routeWrite_(action,payload,requestId)||{ok:true};
      append_("WriteReceipts",{requestId,action,result:JSON.stringify(output),timestamp:now_()});
      return output;
    });
    CacheService.getScriptCache().put("receipt_"+requestId,JSON.stringify({done:true,ok:true,result}),600);
  } catch(err) {
    if(requestId)CacheService.getScriptCache().put("receipt_"+requestId,JSON.stringify({done:true,ok:false,error:safeError_(err)}),600);
  }
  return ContentService.createTextOutput("accepted").setMimeType(ContentService.MimeType.TEXT);
}

function readWriteReceipt_(requestId) {
  const sheet=SpreadsheetApp.getActiveSpreadsheet().getSheetByName("WriteReceipts");
  if(!sheet||sheet.getLastRow()<2)return null;
  const last=sheet.getLastRow();
  // Search most recent first, avoiding a full sheet read for ordinary writes.
  const ids=sheet.getRange(2,1,last-1,1).getValues();
  for(let i=ids.length-1;i>=0;i--){
    if(ids[i][0]===requestId){
      const raw=sheet.getRange(i+2,3).getValue();
      return JSON.parse(String(raw));
    }
  }
  return null;
}

function routeWrite_(action, p, requestId) {
  switch(action) {
    case "saveCommittee": { const u=requireSession_(p.token); requireManager_(u); return saveCommittee_(p.committee,u); }
    case "deleteCommittee":{ const u=requireSession_(p.token); requireManager_(u); return archiveCommittee_(p.id,u); }
    case "restoreCommittee":{ const u=requireSession_(p.token); requireManager_(u); return restoreCommittee_(p.id,u); }
    case "addUser":       { const u=requireSession_(p.token); requireManager_(u); return addUser_(p.user,u); }
    case "saveTask":       { const u=requireSession_(p.token); return saveTask_(p.task,u); }
    case "updateTask":     { const u=requireSession_(p.token); return updateTask_(p.taskId,p.update,u); }
    case "saveMember":     { const u=requireSession_(p.token); return saveMember_(p.member,u); }
    case "removeMember":   { const u=requireSession_(p.token); return removeMember_(p.memberId,u); }
    case "saveFinance":    { const u=requireSession_(p.token); requireFinance_(u); return saveFinance_(p.entry,u); }
    case "deleteFinance":  { const u=requireSession_(p.token); requireFinance_(u); return deleteFinance_(p.id,u); }
    case "receiveFinance": { const u=requireSession_(p.token); requireFinance_(u); return receiveFinance_(p.receivableId,p.source,p.date,u); }
    case "reverseFinanceReceipt": { const u=requireSession_(p.token); requireFinance_(u); return reverseFinanceReceipt_(p.receivableId,u); }
    case "releasePayable": { const u=requireSession_(p.token); requireFinance_(u); return releasePayable_(p.payableId,p.date,u); }
    case "reversePayableRelease": { const u=requireSession_(p.token); requireFinance_(u); return reversePayableRelease_(p.payableId,u); }
    case "receiveRegistration": { const u=requireSession_(p.token); requireFinance_(u); return receiveRegistration_(p.registrationId,p.date,u); }
    case "reverseRegistrationPayment": { const u=requireSession_(p.token); requireFinance_(u); return reverseRegistrationPayment_(p.registrationId,u); }
    case "saveFoodItem":   { const u=requireSession_(p.token); requireFood_(u); return saveFoodItem_(p.item,u); }
    case "deleteFoodItem": { const u=requireSession_(p.token); requireFood_(u); return deleteFoodItem_(p.id,u); }
    case "saveRegistration":{ const u=requireSession_(p.token); return saveRegistration_(p.registration,u); }
    case "saveRegistrationsBatch":{ const u=requireSession_(p.token); return saveRegistrationsBatch_(p.registrations,u,requestId); }
    case "deleteRegistration":{ const u=requireSession_(p.token); return deleteRegistration_(p.id,u); }
    case "logout":          { const u=requireSession_(p.token); return revokeSession_(p.token,u); }
    default: throw new Error("Unknown write action");
  }
}

function bootstrap_() {
  ensureSchema_();
  const users = read_("Users").filter(x=>truthy_(x.active)).map(x=>({
    id:x.id,name:x.name,position:x.position,accessRole:x.accessRole,active:true
  }));
  const committees=read_("Committees").filter(x=>truthy_(x.active));
  const activeIds=new Set(committees.map(x=>x.id));
  return {ok:true,apiVersion:APP.API_VERSION,directoryContract:293,directoryCount:users.length,
    capabilities:{registrationBatch:true,verifiedDirectory:true},event:{name:APP.NAME,date:APP.EVENT_DATE},users,
    committees,members:read_("CommitteeMembers").filter(x=>truthy_(x.active)&&activeIds.has(x.committeeId))};
}

function tokenHash_(token){
  const bytes=Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,String(token),Utilities.Charset.UTF_8);
  return bytes.map(x=>(x<0?x+256:x).toString(16).padStart(2,"0")).join("");
}
function login_(userId,password) {
  ensureSchema_();
  if(!userId) throw new Error("Please select your name.");
  if(!password || String(password).trim().toUpperCase() !== getGroupPassword_().toUpperCase())
    throw new Error("Incorrect group password.");
  const user=read_("Users").find(x=>x.id===userId && truthy_(x.active));
  if(!user) throw new Error("Your profile was not found. Ask the director to add you.");
  const token=Utilities.getUuid().replace(/-/g,"")+Utilities.getUuid().replace(/-/g,"");
  const expiresAt=new Date(Date.now()+APP.SESSION_DAYS*86400000).toISOString();
  append_("PersistentSessions",{id:tokenHash_(token),userId:user.id,createdAt:now_(),lastSeenAt:now_(),expiresAt,revoked:false});
  return {ok:true,user:sessionUser_(user),token,expiresAt};
}
function sessionUser_(user){return {id:user.id,name:user.name,position:user.position,accessRole:user.accessRole};}
function getSessionRow_(token){
  if(!token || !/^[a-f0-9]{64}$/i.test(String(token)))throw new Error("SESSION_INVALID: Sign in again to connect this device.");
  const sh=SpreadsheetApp.getActiveSpreadsheet().getSheetByName("PersistentSessions");
  if(!sh||sh.getLastRow()<2)throw new Error("SESSION_INVALID: Sign in again to connect this device.");
  const hash=tokenHash_(token);
  const found=sh.getRange(2,1,sh.getLastRow()-1,1).createTextFinder(hash).matchEntireCell(true).findNext();
  if(!found)throw new Error("SESSION_INVALID: Sign in again to connect this device.");
  const row=found.getRow();const keys=APP.SHEETS.PersistentSessions;
  const values=sh.getRange(row,1,1,keys.length).getValues()[0];
  return {sh,row,record:Object.fromEntries(keys.map((k,i)=>[k,values[i]]))};
}
function revokeSession_(token,user){
  const found=getSessionRow_(token);
  found.sh.getRange(found.row,6).setValue(true);
  return {ok:true};
}

function readSnapshotSheet_(name){
  const sh=SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if(!sh)throw new Error("SNAPSHOT_INCOMPLETE: Missing sheet "+name+". Run "+
    (["FinanceCollections","RegistrationPayments","FinancePayouts"].includes(name)?"setupFinancePayablesUpgrade()":"setupV29Upgrade()")+" from Apps Script.");
  const rows=sh.getDataRange().getValues();
  const expected=APP.SHEETS[name];
  const actual=rows.length?rows[0].slice(0,expected.length):[];
  if(actual.length!==expected.length || expected.some((h,i)=>actual[i]!==h))
    throw new Error("SNAPSHOT_INCOMPLETE: Unexpected column layout in "+name);
  return rows.slice(1).filter(r=>r.some(v=>v!=="")).map(r=>Object.fromEntries(expected.map((key,i)=>[key,cell_(r[i])])));
}
function getData_(p) {
  const signedIn=requireSession_(p.token);
  // One locked read prevents another app writer from changing one sheet
  // halfway through assembling a multi-sheet snapshot.
  const collections={};
  ["Users","Committees","CommitteeMembers","Tasks","TaskUpdates","ActivityLogs","FinanceEntries","FinanceCollections","RegistrationPayments","FinancePayouts","FoodItems","Registrations"]
    .forEach(name=>{collections[name]=readSnapshotSheet_(name)});
  const committeesAll=collections.Committees;
  const committees=committeesAll.filter(x=>truthy_(x.active));
  const activeIds=new Set(committees.map(c=>c.id));
  const users=collections.Users.filter(x=>truthy_(x.active)).map(sessionUser_);
  const tasks=collections.Tasks.filter(t=>activeIds.has(t.committeeId));
  const updates=collections.TaskUpdates;
  const completionByTask={};
  const activeTaskIds=new Set(tasks.map(t=>t.id));
  updates.forEach(x=>{
    if(x.status!=="Completed"||!activeTaskIds.has(x.taskId))return;
    if(!completionByTask[x.taskId])completionByTask[x.taskId]=[];
    completionByTask[x.taskId].push({actorName:x.actorName,timestamp:x.timestamp});
  });
  Object.keys(completionByTask).forEach(id=>completionByTask[id].sort((a,b)=>String(b.timestamp).localeCompare(String(a.timestamp))));
  const members=collections.CommitteeMembers.filter(x=>truthy_(x.active)&&activeIds.has(x.committeeId));
  const archivedCommittees=isManager_(signedIn)?committeesAll.filter(x=>!truthy_(x.active)):[];
  const registrations=collections.Registrations.filter(x=>truthy_(x.active));
  const activity=collections.ActivityLogs.slice()
    .sort((a,b)=>String(b.timestamp).localeCompare(String(a.timestamp))).slice(0,100);
  const manifest=Object.fromEntries(Object.entries(collections).map(([name,rows])=>[name,rows.length]));
  // Counts for visible (filtered) arrays are separate from raw sheet counts.
  // The frontend will reject an incomplete response rather than showing zero people.
  manifest.contract=293;
  manifest.visible={Users:users.length,Committees:committees.length,
    CommitteeMembers:members.length,Tasks:tasks.length,TaskUpdates:updates.length,
    ActivityLogs:activity.length,FinanceEntries:collections.FinanceEntries.length,
    FinanceCollections:collections.FinanceCollections.length,
    FinancePayouts:collections.FinancePayouts.length,
    RegistrationPayments:collections.RegistrationPayments.length,
    FoodItems:collections.FoodItems.length,Registrations:registrations.length,
    ArchivedCommittees:archivedCommittees.length};
  return {ok:true,apiVersion:APP.API_VERSION,snapshotComplete:true,manifest,
    serverTime:now_(),users,committees,archivedCommittees,members,
    tasks:tasks.map(t=>{
      const history=t.status==="Completed"?(completionByTask[t.id]||[]):[];
      return {...t,assigneeIds:parseArray_(t.assigneeIds),progress:Number(t.progress)||0,
        completedByName:history[0]?.actorName||"",completedAt:history[0]?.timestamp||"",completionHistory:history};
    }),
    updates,finance:collections.FinanceEntries,financeCollections:collections.FinanceCollections,
    financePayouts:collections.FinancePayouts,registrationPayments:collections.RegistrationPayments,foodItems:collections.FoodItems,
    registrations,activity};
}

// Read-only suggestions from the EXISTING "Members" sheet (not CommitteeMembers).
// Never modify its headers/rows. Return DOB-derived age group rather than DOB.
const MEMBER_SHEET_COLUMNS=["ID","First Name","SurName","Middle Name","Suffix","Date of Birth","Invited by","Recorded Date","Status","Remarks"];
function birthdayGroup_(birth){
  if(birth===null||birth===undefined||String(birth).trim()==="")return "";
  let value=birth instanceof Date?Utilities.formatDate(birth,APP.TZ,"yyyy-MM-dd"):String(birth).trim();
  let match=value.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:\D|$)/);
  let year,month,day;
  if(match){year=+match[1];month=+match[2];day=+match[3];}
  else{
    match=value.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if(!match)return "";
    month=+match[1];day=+match[2];year=+match[3];
    // When a text date is unambiguously DD/MM/YYYY, handle PH notation.
    if(month>12 && day<=12){const tmp=month;month=day;day=tmp;}
  }
  const check=new Date(Date.UTC(year,month-1,day));
  if(check.getUTCFullYear()!==year||check.getUTCMonth()+1!==month||check.getUTCDate()!==day)return "";
  const [ey,em,ed]=APP.EVENT_DATE.split("-").map(Number);
  let age=ey-year-((em<month||(em===month&&ed<day))?1:0);
  if(age<0||age>120)return "";
  return age<=12?"Kids":age<=20?"Youth":"Adult";
}
function getMemberCatalog_(p){
  requireSession_(p.token);
  const sh=SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Members");
  if(!sh)throw new Error("Members sheet not found. Name suggestions are optional; registration remains available.");
  const lastRow=sh.getLastRow();
  if(lastRow<1)throw new Error("Members sheet has no header row.");
  const rows=sh.getRange(1,1,lastRow,MEMBER_SHEET_COLUMNS.length).getValues();
  if(MEMBER_SHEET_COLUMNS.some((h,i)=>String(rows[0][i]||"").trim()!==h))
    throw new Error("Members column names/order do not match the expected 10 headers. Nothing was changed.");
  const members=[];const ids=new Set();
  for(const row of rows.slice(1)){
    const id=String(row[0]||"").trim();
    const status=String(row[8]||"").trim().toLowerCase();
    if(!id||["inactive","archived","removed","deleted","deceased"].includes(status)||ids.has(id))continue;
    const name=[row[1],row[3],row[2],row[4]].map(x=>String(x||"").trim()).filter(Boolean).join(" ");
    if(!name)continue;
    ids.add(id);
    members.push({id,name,ageGroup:birthdayGroup_(row[5])});
  }
  return {ok:true,catalogVersion:1,count:members.length,members};
}

function getTaskUpdates_(p) {
  const user=requireSession_(p.token);
  const task=read_("Tasks").find(t=>t.id===p.taskId);
  if(!task || !read_("Committees").some(c=>c.id===task.committeeId&&truthy_(c.active))) throw new Error("Task not found in an active committee.");
  if(!isManager_(user) && !isCommitteeMember_(user.id,task.committeeId)) throw new Error("You are not a member of this committee.");
  return {ok:true,updates:read_("TaskUpdates").filter(x=>x.taskId===p.taskId).sort((a,b)=>String(b.timestamp).localeCompare(String(a.timestamp)))};
}

/* ---------- Committees & members ---------- */

function saveCommittee_(data,user) {
  if(!data || !String(data.name||"").trim()) throw new Error("Committee name is required.");
  const id=data.id||newId_();
  const old=read_("Committees").find(c=>c.id===id);
  upsert_("Committees",{id,name:String(data.name).trim(),description:String(data.description||""),active:true,createdAt:old?old.createdAt:now_()});
  log_(user,"SAVE_COMMITTEE","Saved committee: "+data.name);
  return {ok:true,id};
}

// Archive, do not physically delete: members, tasks and update history survive for restoration.
function archiveCommittee_(id,user) {
  const committee=read_("Committees").find(c=>c.id===id&&truthy_(c.active));
  if(!committee)throw new Error("Active committee not found.");
  committee.active=false;
  upsert_("Committees",committee);
  log_(user,"ARCHIVE_COMMITTEE","Archived committee: "+committee.name);
  return {ok:true,id};
}
function restoreCommittee_(id,user) {
  const committee=read_("Committees").find(c=>c.id===id&&!truthy_(c.active));
  if(!committee)throw new Error("Archived committee not found.");
  committee.active=true;
  upsert_("Committees",committee);
  log_(user,"RESTORE_COMMITTEE","Restored committee: "+committee.name);
  return {ok:true,id};
}

// New users are members by default; public shared-password login must not grant a new admin role.
// Promotion to Director is intentionally not available through this web interface.
function addUser_(data,user) {
  const name=String(data&&data.name||"").trim();
  const position=String(data&&data.position||"").trim();
  if(!name||name.length>120)throw new Error("Enter a name of up to 120 characters.");
  if(position.length>160)throw new Error("Position must be 160 characters or fewer.");
  const users=read_("Users");
  if(users.some(u=>truthy_(u.active)&&String(u.name||"").trim().toLocaleLowerCase()===name.toLocaleLowerCase()))
    throw new Error("An active user with this name already exists.");
  const record={id:newId_(),name,position,accessRole:"Committee Member",active:true,createdAt:now_()};
  append_("Users",record);
  log_(user,"ADD_USER","Added new user: "+name);
  return {ok:true,id:record.id,user:record};
}

// Directors may edit any committee membership; committee heads may manage their own committee.
function saveMember_(data,user) {
  if(!data||!data.committeeId||!data.userId)throw new Error("Choose a committee and a person.");
  const committee=read_("Committees").find(c=>c.id===data.committeeId&&truthy_(c.active));
  if(!committee)throw new Error("Committee not found.");
  if(!isManager_(user)&&!isHeadOf_(user.id,data.committeeId))
    throw new Error("Only Directors and this committee's Head can assign members.");
  const target=read_("Users").find(u=>u.id===data.userId&&truthy_(u.active));
  if(!target)throw new Error("User not found or inactive.");
  const role=["Head","Support"].includes(data.role)?data.role:"Support";
  if(role==="Head"&&!isManager_(user))throw new Error("Only Directors can assign committee Heads.");

  const members=read_("CommitteeMembers");
  // Edit by the ORIGINAL assignment's ID, not by the newly selected person's userId.
  // Changing the selected person replaces that SAME spreadsheet row, never adds a new one.
  let original=data.id?members.find(m=>m.id===data.id):members.find(m=>m.committeeId===data.committeeId&&m.userId===data.userId&&truthy_(m.active))||null;
  if(data.id && !original && !String(data.id).startsWith("WEB-"))
    throw new Error("Original membership no longer exists. Refresh and try again.");
  if(original&&original.committeeId!==data.committeeId)
    throw new Error("Cannot move an assignment to another committee through Edit.");
  if(original&&original.role==="Head"&&!isManager_(user))
    throw new Error("Only Directors may replace or change an existing committee Head.");
  const duplicate=members.find(m=>m.id!==original?.id&&m.committeeId===data.committeeId&&m.userId===data.userId&&truthy_(m.active));
  if(duplicate)throw new Error("That person is already assigned to this committee. Choose a different person.");

  // Reuse an inactive row for the same person only when creating a new assignment;
  // updates keep their original ID, preserving the original record's identity.
  if(!original&&!data.id)original=members.find(m=>m.committeeId===data.committeeId&&m.userId===data.userId&&!truthy_(m.active))||null;
  const previousName=original?.name||"";
  const row={id:original?.id||data.id||newId_(),committeeId:data.committeeId,userId:data.userId,
    name:target.name,role,supportRole:String(data.supportRole||target.position||""),
    active:true,createdAt:original?.createdAt||now_()};
  upsert_("CommitteeMembers",row);
  log_(user,"SAVE_MEMBER",(previousName&&previousName!==target.name?"Replaced "+previousName+" with "+target.name:"Assigned "+target.name)+" in "+committee.name+" ("+role+")");
  return {ok:true,id:row.id};
}

function removeMember_(memberId,user) {
  const m=read_("CommitteeMembers").find(x=>x.id===memberId && truthy_(x.active));
  if(!m||!isActiveCommittee_(m.committeeId)) throw new Error("Active assignment not found.");
  if(!isManager_(user) && !isHeadOf_(user.id,m.committeeId))
    throw new Error("Only event management or this committee's head can remove members.");
  if(m.role==="Head" && !isManager_(user)) throw new Error("Only the Director or Assistant Director can remove a committee head.");
  m.active=false;upsert_("CommitteeMembers",m);
  const c=read_("Committees").find(x=>x.id===m.committeeId);
  log_(user,"REMOVE_MEMBER","Removed "+m.name+" from "+(c?c.name:m.committeeId));
  return {ok:true};
}

/* ---------- Tasks ---------- */

function saveTask_(data,user) {
  if(!data || !String(data.title||"").trim()) throw new Error("Task title is required.");
  const committee=read_("Committees").find(c=>c.id===data.committeeId && truthy_(c.active));
  if(!committee) throw new Error("Choose a valid committee.");
  // Permission: managers can touch any task; committee heads can create/edit tasks for their own committee.
  const old=data.id?read_("Tasks").find(t=>t.id===data.id):null;
  if(!isManager_(user) && !isHeadOf_(user.id,committee.id))
    throw new Error("Only event management or this committee's head can add or edit tasks here.");
  if(old && !isManager_(user) && old.committeeId!==committee.id)
    throw new Error("Only event management can move a task between committees.");
  const assignees=Array.isArray(data.assigneeIds)?data.assigneeIds:[];
  const validUsers=read_("Users").filter(u=>truthy_(u.active)).map(u=>u.id);
  if(assignees.some(id=>!validUsers.includes(id))) throw new Error("One or more assigned users are invalid.");
  const row={id:data.id||newId_(),committeeId:committee.id,title:String(data.title).trim(),
    description:String(data.description||""),assigneeIds:JSON.stringify(assignees),
    priority:["Low","Normal","High","Urgent"].includes(data.priority)?data.priority:"Normal",
    dueDate:String(data.dueDate||""),status:old?old.status:"Pending",progress:old?Number(old.progress)||0:0,
    latestUpdate:old?old.latestUpdate:"",createdBy:old?old.createdBy:user.id,updatedAt:now_()};
  // Default opt-in: when tasks are assigned to new people, add them as active support
  // members of this committee. Never override an existing Head / Support assignment.
  if(data.addAssigneesAsSupport !== false && data.addAssigneesAsSupport !== "false") {
    const existingMembers=read_("CommitteeMembers");
    const usersById=Object.fromEntries(read_("Users").map(u=>[u.id,u]));
    assignees.forEach(userId=>{
      if(existingMembers.some(m=>m.committeeId===committee.id&&m.userId===userId&&truthy_(m.active))) return;
      const target=usersById[userId];
      // Re-activate prior inactive membership rather than create a duplicate.
      const prior=existingMembers.find(m=>m.committeeId===committee.id&&m.userId===userId);
      upsert_("CommitteeMembers",{
        id:prior?prior.id:newId_(),committeeId:committee.id,userId,
        name:target.name,role:"Support",supportRole:prior?prior.supportRole||target.position||"":target.position||"",
        active:true,createdAt:prior?prior.createdAt:now_()
      });
    });
  }
  upsert_("Tasks",row);log_(user,"SAVE_TASK","Saved task: "+row.title+" ("+committee.name+")");
  return {ok:true,id:row.id};
}

function updateTask_(taskId,update,user) {
  const task=read_("Tasks").find(t=>t.id===taskId);
  if(!task||!isActiveCommittee_(task.committeeId)) throw new Error("Task not found in an active committee.");
  // A task has only two user actions: Edit details and Complete.
  if(!isManager_(user) && !isCommitteeMember_(user.id,task.committeeId))
    throw new Error("Only members of this committee can complete this task.");
  if(!update||update.status!=="Completed") throw new Error("Only task completion is supported. Edit task details separately.");
  if(task.status==="Completed") return {ok:true,alreadyCompleted:true};
  task.status="Completed";
  task.progress=100; // Retain legacy spreadsheet column for backwards compatibility.
  task.latestUpdate="Marked completed";
  task.updatedAt=now_();
  upsert_("Tasks",task);
  append_("TaskUpdates",{id:newId_(),taskId,committeeId:task.committeeId,
    actorId:user.id,actorName:user.name,status:"Completed",progress:100,
    note:task.latestUpdate,timestamp:now_()});
  log_(user,"COMPLETE_TASK","Completed task: "+task.title);
  return {ok:true};
}

/* ---------- Finance (Finance committee + directors) ---------- */

function saveFinance_(data,user) {
  const old=data.id?read_("FinanceEntries").find(e=>e.id===data.id):null;
  const allowed=["Opening Balance","Cash on Hand","Receivables","Payable","Expense",
    "Registration Collected","Solicitation Collected","Donation","Other Received"];
  if(old&&old.type==="Receivables"&&activeFinanceCollection_(old.id))
    throw new Error("This receivable is already received. Reopen it before editing.");
  if(old&&old.type==="Payable"&&activeFinancePayout_(old.id))
    throw new Error("This payable was already released. Undo the release before editing.");
  // Historical Income rows remain untouched and may still be edited as legacy rows.
  if(old&&old.type==="Income")allowed.push("Income");
  const type=allowed.includes(data.type)?data.type:null;
  const amount=Number(data.amount);
  if(!type) throw new Error("Choose an approved finance entry type.");
  if(!(amount>0)) throw new Error("Enter an amount greater than zero.");
  if(!String(data.description||"").trim()) throw new Error("Please describe the entry.");
  const row={id:data.id||newId_(),type,amount,description:String(data.description).trim(),
    date:String(data.date||now_().slice(0,10)),recordedBy:old?old.recordedBy:user.id,
    recordedByName:old?old.recordedByName:user.name,createdAt:old?old.createdAt:now_()};
  upsert_("FinanceEntries",row);
  log_(user,"SAVE_FINANCE",type+" ₱"+amount.toFixed(2)+" — "+row.description);
  return {ok:true,id:row.id};
}

function deleteFinance_(id,user) {
  const rows=read_("FinanceEntries");
  const entry=rows.find(x=>x.id===id);
  if(!entry) throw new Error("Entry not found.");
  if(entry.recordedBy!==user.id && !isManager_(user)) throw new Error("Only the recorder or event management can delete an entry.");
  if(entry.type==="Receivables"&&activeFinanceCollection_(id))
    throw new Error("Cannot delete a received receivable. Reverse its receipt first.");
  if(entry.type==="Payable"&&activeFinancePayout_(id))
    throw new Error("Cannot delete a paid payable. Undo its release first.");
  const sh=SpreadsheetApp.getActiveSpreadsheet().getSheetByName("FinanceEntries");
  sh.deleteRow(findRowById_(sh,id));
  log_(user,"DELETE_FINANCE","Deleted "+entry.type+" ₱"+Number(entry.amount).toFixed(2));
  return {ok:true};
}

/* ---------- Finance receipts (audited, separate from original receivables) ---------- */
function activeFinanceCollection_(receivableId){
  return read_("FinanceCollections").find(c=>String(c.receivableId)===String(receivableId)&&
    c.status!=="Reversed"&&c.status!=="Cancelled")||null;
}
function receiveFinance_(receivableId,source,date,user){
  const existing=activeFinanceCollection_(receivableId);
  if(existing)return {ok:true,alreadyReceived:true,collection:existing};
  const entry=read_("FinanceEntries").find(x=>String(x.id)===String(receivableId));
  if(!entry||entry.type!=="Receivables")throw new Error("The receivable is missing or is not awaiting collection.");
  const allowed=["Registration","Solicitation","Donation","Other"];
  if(!allowed.includes(source))throw new Error("Choose Registration, Solicitation, Donation or Other as the receipt source.");
  const collectedOn=String(date||now_().slice(0,10));
  if(!/^\d{4}-\d{2}-\d{2}$/.test(collectedOn))throw new Error("Enter a valid collection date.");
  const amount=Number(entry.amount);
  if(!(Number.isFinite(amount)&&amount>0))throw new Error("The receivable amount must be greater than zero.");
  const collection={id:newId_(),receivableId:entry.id,amount,source,date:collectedOn,
    receivedBy:user.id,receivedByName:user.name,createdAt:now_(),status:"Received",reversedAt:"",reversedByName:""};
  append_("FinanceCollections",collection);
  log_(user,"RECEIVE_FINANCE","Received "+source+" "+amount.toFixed(2)+" for "+entry.description);
  return {ok:true,collection};
}
function reverseFinanceReceipt_(receivableId,user){
  const collection=activeFinanceCollection_(receivableId);
  if(!collection)return {ok:true,alreadyReversed:true};
  const reversed={...collection,status:"Reversed",reversedAt:now_(),reversedByName:user.name};
  upsert_("FinanceCollections",reversed);
  log_(user,"REVERSE_FINANCE_RECEIPT","Reversed receipt for receivable "+receivableId);
  return {ok:true,collection:reversed};
}

/* ---------- Payables: event obligations, not receivables ---------- */
function activeFinancePayout_(payableId){
  return read_("FinancePayouts").find(p=>String(p.payableId)===String(payableId)&&
    p.status!=="Reversed"&&p.status!=="Cancelled")||null;
}
function releasePayable_(payableId,date,user){
  const existing=activeFinancePayout_(payableId);
  if(existing)return {ok:true,alreadyReleased:true,payout:existing};
  const entry=read_("FinanceEntries").find(x=>String(x.id)===String(payableId));
  if(!entry||entry.type!=="Payable")throw new Error("The unpaid payable was not found.");
  const releasedOn=String(date||now_().slice(0,10));
  if(!/^\d{4}-\d{2}-\d{2}$/.test(releasedOn))throw new Error("Enter a valid payment date.");
  const amount=Number(entry.amount);
  if(!(Number.isFinite(amount)&&amount>0))throw new Error("Payable amount must exceed zero.");
  const payout={id:newId_(),payableId:entry.id,amount,date:releasedOn,
    releasedBy:user.id,releasedByName:user.name,createdAt:now_(),
    status:"Released",reversedAt:"",reversedByName:""};
  append_("FinancePayouts",payout);
  log_(user,"RELEASE_PAYABLE","Paid "+amount.toFixed(2)+" for "+entry.description);
  return {ok:true,payout};
}
function reversePayableRelease_(payableId,user){
  const payout=activeFinancePayout_(payableId);
  if(!payout)return {ok:true,alreadyReversed:true};
  const reversed={...payout,status:"Reversed",reversedAt:now_(),reversedByName:user.name};
  upsert_("FinancePayouts",reversed);
  log_(user,"UNDO_PAYABLE_RELEASE","Reversed payment for payable "+payableId);
  return {ok:true,payout:reversed};
}

/* ---------- Food list (Food committee + directors) ---------- */

function saveFoodItem_(data,user) {
  if(!String(data.item||"").trim()) throw new Error("Item name is required.");
  const category=["Food","Drink","Other"].includes(data.category)?data.category:"Other";
  const validUsers=read_("Users").filter(u=>truthy_(u.active));
  let assignedToName="";
  if(data.assignedTo){
    const a=validUsers.find(u=>u.id===data.assignedTo);
    if(!a) throw new Error("Assignee not found.");
    assignedToName=a.name;
  }
  const row={id:data.id||newId_(),item:String(data.item).trim(),category,
    quantity:String(data.quantity||""),remarks:String(data.remarks||""),
    assignedTo:data.assignedTo||"",assignedToName,status:["Todo","Done"].includes(data.status)?data.status:"Todo",
    createdAt:now_(),updatedAt:now_()};
  const old=data.id?read_("FoodItems").find(x=>x.id===data.id):null;
  if(old)row.createdAt=old.createdAt;
  upsert_("FoodItems",row);
  log_(user,"SAVE_FOOD_ITEM",(old?"Updated":"Added")+" food item: "+row.item+" ("+row.category+")");
  return {ok:true,id:row.id};
}

function deleteFoodItem_(id,user) {
  const rows=read_("FoodItems");
  const item=rows.find(x=>x.id===id);
  if(!item) throw new Error("Item not found.");
  const sh=SpreadsheetApp.getActiveSpreadsheet().getSheetByName("FoodItems");
  sh.deleteRow(findRowById_(sh,id));
  log_(user,"DELETE_FOOD_ITEM","Removed food item: "+item.item);
  return {ok:true};
}

/* ---------- Registration (active records retained for audit) ---------- */
const REGISTRATION_TYPES=["Family","Working Adult","Non-Working Adult","Youth","Kids","Visitors"];
// One charge PER registration record. A Family registration covers that family,
// not its attendeeCount. Visitors are free until a rate is explicitly configured.
const REGISTRATION_FEES={Family:300,"Working Adult":100,"Non-Working Adult":50,Youth:50,Kids:0,Visitors:0};
function registrationFee_(type){
  if(!Object.prototype.hasOwnProperty.call(REGISTRATION_FEES,type))
    throw new Error("Unknown registration type.");
  return REGISTRATION_FEES[type];
}
function activeRegistrationPayment_(registrationId){
  return read_("RegistrationPayments").find(p=>String(p.registrationId)===String(registrationId)&&
    p.status!=="Reversed"&&p.status!=="Cancelled")||null;
}
function reverseRegistrationPayment_(registrationId,user){
  const existing=activeRegistrationPayment_(registrationId);
  if(!existing)return {ok:true,alreadyReversed:true};
  const reversed={...existing,status:"Reversed",reversedAt:now_(),reversedByName:user.name};
  upsert_("RegistrationPayments",reversed);
  log_(user,"REVERSE_REGISTRATION_PAYMENT","Reversed registration payment for "+registrationId);
  return {ok:true,payment:reversed};
}
function receiveRegistration_(registrationId,date,user){
  const r=read_("Registrations").find(x=>String(x.id)===String(registrationId)&&truthy_(x.active));
  if(!r)throw new Error("Registration does not exist or has been removed.");
  const amount=registrationFee_(r.registrationType);
  if(amount<=0)throw new Error("This registration is free; no payment is needed.");
  const previous=activeRegistrationPayment_(registrationId);
  if(previous)return {ok:true,alreadyReceived:true,payment:previous};
  const paidOn=String(date||now_().slice(0,10));
  if(!/^\d{4}-\d{2}-\d{2}$/.test(paidOn))throw new Error("Invalid payment date.");
  const payment={id:newId_(),registrationId:r.id,amount,registrationType:r.registrationType,
    date:paidOn,receivedBy:user.id,receivedByName:user.name,createdAt:now_(),
    status:"Received",reversedAt:"",reversedByName:""};
  append_("RegistrationPayments",payment);
  log_(user,"RECEIVE_REGISTRATION","Collected ₱"+amount+" from "+r.name+" ("+r.registrationType+")");
  return {ok:true,payment};
}
// Compare full names without case, accents, punctuation or token order.
// Family units are distinct from individual registrations. Near matches are
// warnings only in the frontend and are deliberately never rejected here.
function registrationNameKey_(name,type){
  const str=String(name||"").normalize("NFKD").replace(/[̀-ͯ]/g,"")
    .toLowerCase().replace(/[^a-z0-9]+/g," ").trim().replace(/\s+/g," ");
  const parts=str.split(" ").filter(Boolean).map(x=>type==="Family"&&x==="household"?"family":x);
  return parts.sort().join(" ");
}
function assertUniqueRegistration_(name,type,id,records){
  const key=registrationNameKey_(name,type);
  const match=records.find(r=>r&&String(r.id)!==String(id)&&truthy_(r.active)&&
    (r.registrationType==="Family")===(type==="Family")&&
    registrationNameKey_(r.name,r.registrationType)===key);
  if(match)throw new Error("Already registered: "+match.name+". This entry was not saved.");
}
function saveRegistration_(data,user){
  if(!data)throw new Error("Registration details are required.");
  const name=String(data.name||"").trim();
  const registrationType=String(data.registrationType||"");
  const attendeeCount=Number(data.attendeeCount);
  const notes=String(data.notes||"").trim();
  if(!name||name.length>120)throw new Error("Enter participant or family name (up to 120 characters).");
  if(!REGISTRATION_TYPES.includes(registrationType))throw new Error("Choose a registration type.");
  if(!Number.isInteger(attendeeCount)||attendeeCount<1||attendeeCount>100)throw new Error("Attendee count must be between 1 and 100.");
  if(registrationType!=="Family"&&attendeeCount!==1)throw new Error("Only Family registrations may include multiple attendees.");
  if(notes.length>350)throw new Error("Notes must be 350 characters or fewer.");
  const existingRegistrations=read_("Registrations");
  const original=data.id?existingRegistrations.find(r=>r.id===data.id):null;
  assertUniqueRegistration_(name,registrationType,data.id||"",existingRegistrations);
  if(original&&!truthy_(original.active))throw new Error("Registration has been removed; create a new registration instead.");
  const old=original;
  if(data.id&&!old&&!String(data.id).startsWith("WEB-"))throw new Error("Registration not found. Refresh and try again.");
  if(old&&!isManager_(user)&&old.registeredBy!==user.id)throw new Error("Only the original registrar or Directors can edit this entry.");
  if(old&&activeRegistrationPayment_(old.id)&&old.registrationType!==registrationType)
    throw new Error("Payment already received. Reverse the payment before changing registration type.");
  const row={id:old?.id||data.id||newId_(),name,registrationType,attendeeCount,notes,
    registeredBy:old?.registeredBy||user.id,registeredByName:old?.registeredByName||user.name,
    createdAt:old?.createdAt||now_(),updatedAt:now_(),active:true};
  upsert_("Registrations",row);
  log_(user,old?"UPDATE_REGISTRATION":"ADD_REGISTRATION",(old?"Updated":"Registered")+" "+name+" ("+registrationType+")");
  return {ok:true,id:row.id};
}

// One Sheets read + batched writes for a burst of quick registrations.
// All records are checked BEFORE any sheet mutation, so an invalid entry does
// not partially save the rest. Identical client IDs are upserted, not appended.
// doPost's WriteReceipts ledger safely replays the same batch request ID.
function saveRegistrationsBatch_(registrations,user,requestId){
  if(!Array.isArray(registrations)||!registrations.length||registrations.length>20)
    throw new Error("Registration batch must contain 1–20 records.");
  const sh=SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Registrations");
  if(!sh)throw new Error("Registrations sheet not found. Run setupV29Upgrade first.");
  const headers=APP.SHEETS.Registrations;
  const last=sh.getLastRow();
  const oldRows=last>1?sh.getRange(2,1,last-1,headers.length).getValues():[];
  const pos=new Map(oldRows.map((r,i)=>[String(r[0]),i]));
  const seen=new Set(), changes=[], additions=[];
  // One payment-ledger read per registration batch instead of one per record.
  const paidIds=new Set(read_("RegistrationPayments").filter(p=>p.status!=="Reversed"&&p.status!=="Cancelled").map(p=>String(p.registrationId)));
  const incomingIds=new Set(registrations.map(r=>String(r?.id||"")));
  const uniquenessPool=oldRows.filter(r=>truthy_(r[9])&&!incomingIds.has(String(r[0])))
    .map(r=>({id:String(r[0]),name:String(r[1]),registrationType:String(r[2]),active:true}));
  const stamp=now_();
  for(const data of registrations){
    if(!data||typeof data!=="object")throw new Error("Invalid registration in batch.");
    const id=String(data.id||"").trim();
    const name=String(data.name||"").trim(), registrationType=String(data.registrationType||"");
    const attendeeCount=Number(data.attendeeCount),notes=String(data.notes||"").trim();
    if(!/^WEB-[a-zA-Z0-9_-]{6,128}$/.test(id))throw new Error("Invalid registration ID.");
    if(seen.has(id))throw new Error("Duplicate registration ID in batch: "+id);
    seen.add(id);
    if(!name||name.length>120)throw new Error("Enter participant or family name (up to 120 characters).");
    if(!REGISTRATION_TYPES.includes(registrationType))throw new Error("Choose a registration type.");
    if(!Number.isInteger(attendeeCount)||attendeeCount<1||attendeeCount>100)
      throw new Error("Attendee count must be between 1 and 100.");
    if(registrationType!=="Family"&&attendeeCount!==1)
      throw new Error("Only Family registrations may include multiple attendees.");
    if(notes.length>350)throw new Error("Notes must be 350 characters or fewer.");
    assertUniqueRegistration_(name,registrationType,id,uniquenessPool);
    uniquenessPool.push({id,name,registrationType,active:true});
    const idx=pos.has(id)?pos.get(id):-1;
    const old=idx>=0?oldRows[idx]:null;
    if(old&&!truthy_(old[9]))throw new Error("Registration archived; refresh before editing.");
    if(old&&!isManager_(user)&&String(old[5])!==user.id)
      throw new Error("Only the original registrar or Directors can edit this entry.");
    if(old&&String(old[2])!==registrationType&&paidIds.has(id))
      throw new Error("Payment already received. Reverse it before changing registration type.");
    const row={id,name,registrationType,attendeeCount,notes,
      registeredBy:old?old[5]:user.id,registeredByName:old?old[6]:user.name,
      createdAt:old?old[7]:stamp,updatedAt:stamp,active:true};
    const values=headers.map(h=>row[h]===undefined?"":row[h]);
    if(idx>=0)changes.push({idx,values});else additions.push(values);
  }
  // Collapse adjacent edits into larger setValues writes when possible.
  changes.sort((a,b)=>a.idx-b.idx);
  for(let i=0;i<changes.length;){
    const block=[changes[i].values],start=changes[i].idx;
    i++;
    while(i<changes.length&&changes[i].idx===start+block.length){block.push(changes[i].values);i++;}
    sh.getRange(start+2,1,block.length,headers.length).setValues(block);
  }
  if(additions.length){
    const needed=last+additions.length;
    if(needed>sh.getMaxRows())sh.insertRowsAfter(sh.getMaxRows(),needed-sh.getMaxRows());
    sh.getRange(last+1,1,additions.length,headers.length).setValues(additions);
  }
  // One stable audit entry per batch, rather than 20 slow appendRow calls.
  // Using the original request ID avoids duplicate audit entries on retry.
  upsert_("ActivityLogs",{id:"REG_BATCH_"+requestId,actorId:user.id,actorName:user.name,
    action:"BATCH_REGISTRATION",message:"Saved "+registrations.length+" registration(s)",timestamp:stamp});
  return {ok:true,count:registrations.length,ids:registrations.map(r=>r.id)};
}

function deleteRegistration_(id,user){
  const row=read_("Registrations").find(r=>r.id===id);
  if(!row)throw new Error("Registration not found.");
  if(!isManager_(user)&&row.registeredBy!==user.id)throw new Error("Only the registrar or Directors may remove this registration.");
  // Idempotent: a network retry after successful archive is safe, even if the
  // request-receipt append was interrupted. Reverse any outstanding payment too.
  const wasActive=truthy_(row.active);
  const reversal=reverseRegistrationPayment_(id,user);
  if(wasActive){
    row.active=false;row.updatedAt=now_();upsert_("Registrations",row);
    log_(user,"REMOVE_REGISTRATION","Archived registration and removed receivable of "+row.name);
  }
  return {ok:true,id,alreadyRemoved:!wasActive,payment:reversal.payment||null};
}

/* ---------- Session & permission helpers ---------- */

function requireSession_(token) {
  const found=getSessionRow_(token),session=found.record;
  if(truthy_(session.revoked)||!session.expiresAt||Date.parse(String(session.expiresAt))<=Date.now())
    throw new Error("SESSION_INVALID: Sign in again to connect this device.");
  const user=read_("Users").find(u=>u.id===session.userId&&truthy_(u.active));
  if(!user)throw new Error("SESSION_INVALID: This user is no longer active.");
  // Rolling renewal only when the end of the year approaches. No per-request writes.
  if(Date.parse(String(session.expiresAt))-Date.now()<90*86400000){
    found.sh.getRange(found.row,4,1,2).setValues([[now_(),new Date(Date.now()+APP.SESSION_DAYS*86400000).toISOString()]]);
  }
  return sessionUser_(user);
}
function requireManager_(user){if(!isManager_(user))throw new Error("Only the Director or Assistant Director can perform this action.");}
function requireFinance_(user){if(!isManager_(user)&&!isHeadOf_(user.id,"COM-FIN"))throw new Error("Only the Finance committee head or event management can record finances.");}
function requireFood_(user){if(!isManager_(user)&&!isHeadOf_(user.id,"COM-FOOD"))throw new Error("Only the Food committee head or event management can manage the food list.");}
function isManager_(user){return ["Director","Assistant Director"].includes(user.accessRole);}
function isCommitteeMember_(userId,committeeId){return isActiveCommittee_(committeeId)&&read_("CommitteeMembers").some(m=>m.userId===userId&&m.committeeId===committeeId&&truthy_(m.active));}
function isHeadOf_(userId,committeeId){return isActiveCommittee_(committeeId)&&read_("CommitteeMembers").some(m=>m.userId===userId&&m.committeeId===committeeId&&m.role==="Head"&&truthy_(m.active));}
function isActiveCommittee_(id){return read_("Committees").some(c=>c.id===id&&truthy_(c.active));}

function receipt_(id) {
  if(!id||!/^[a-zA-Z0-9_-]{10,128}$/.test(id))return {done:false};
  const raw=CacheService.getScriptCache().get("receipt_"+id);
  if(raw)return JSON.parse(raw);
  // A cache eviction cannot erase the confirmation of an already completed write.
  const committed=readWriteReceipt_(id);
  return committed?{done:true,ok:true,result:committed}:{done:false};
}

function ensureSchema_() {
  const ss=SpreadsheetApp.getActiveSpreadsheet();
  if(!ss) throw new Error("No active spreadsheet. Open the Apps Script project bound to your Google Sheet.");
  Object.keys(APP.SHEETS).forEach(name=>{
    let sh=ss.getSheetByName(name);
    if(!sh) sh=ss.insertSheet(name);
    const expected=APP.SHEETS[name];
    if(sh.getLastRow()===0){
      sh.appendRow(expected);
    }else{
      const actual=sh.getRange(1,1,1,Math.max(sh.getLastColumn(),expected.length)).getValues()[0];
      const matches=actual.length===expected.length && expected.every((h,i)=>actual[i]===h);
      if(!matches){
        // Never clear sheets as a "migration": that could destroy real records.
        throw new Error("Unexpected headers in sheet "+name+". Found: "+actual.join(" | ")+
          ". Expected: "+expected.join(" | ")+
          (name==="Users"?". Run migrateRemovePinColumn() first if pinHash is still present.":". Fix the header mismatch after making a backup."));
      }
    }
    sh.setFrozenRows(1);
  });
}

/**
 * SAFE v2.9 upgrade for an EXISTING database.
 * Only creates/validates the three system sheets needed by recent releases.
 * Never modifies an existing committee, user, task, finance or food record.
 * Run this function from the editor instead of setupDatabase() when upgrading.
 */
function setupV29Upgrade() {
  const ss=SpreadsheetApp.getActiveSpreadsheet();
  if(!ss) throw new Error("No active spreadsheet. Open Apps Script from Extensions in the correct Google Sheet.");
  const names=["WriteReceipts","PersistentSessions","Registrations"];
  const messages=[];
  names.forEach(name=>{
    const expected=APP.SHEETS[name];
    let sh=ss.getSheetByName(name);
    if(!sh){
      sh=ss.insertSheet(name);
      sh.getRange(1,1,1,expected.length).setValues([expected]);
      sh.setFrozenRows(1);
      messages.push(name+": created");
      return;
    }
    if(sh.getLastRow()===0){
      sh.getRange(1,1,1,expected.length).setValues([expected]);
      sh.setFrozenRows(1);
      messages.push(name+": header initialized");
      return;
    }
    const actual=sh.getRange(1,1,1,Math.max(expected.length,sh.getLastColumn())).getValues()[0];
    const matches=expected.every((h,i)=>actual[i]===h)&&actual.slice(expected.length).every(v=>v==="");
    if(!matches){
      throw new Error("Schema mismatch in "+name+". Found ["+actual.join(" | ")+"] — no records were cleared or overwritten.");
    }
    messages.push(name+": already ready ("+Math.max(0,sh.getLastRow()-1)+" data rows)");
  });
  SpreadsheetApp.flush();
  const result="v2.9 upgrade finished. "+messages.join("; ");
  Logger.log(result);
  return result;
}

/** Safe v2.9.5 finance/registration payment upgrade. No existing data is cleared. */
function setupFinanceUpgrade(){
  const ss=SpreadsheetApp.getActiveSpreadsheet();
  if(!ss)throw new Error("Open Apps Script from the correct Google Spreadsheet.");
  const reports=[];
  for(const name of ["FinanceCollections","RegistrationPayments"]){
    const expected=APP.SHEETS[name];
    let sh=ss.getSheetByName(name);
    if(!sh)sh=ss.insertSheet(name);
    if(sh.getLastRow()===0){
      sh.getRange(1,1,1,expected.length).setValues([expected]);sh.setFrozenRows(1);
    }else{
      const actual=sh.getRange(1,1,1,Math.max(expected.length,sh.getLastColumn())).getValues()[0];
      if(expected.some((h,i)=>actual[i]!==h)||actual.slice(expected.length).some(v=>v!==""))
        throw new Error(name+" headers do not match. Back up and inspect before changing anything.");
    }
    reports.push(name+": "+Math.max(0,sh.getLastRow()-1)+" existing record(s)");
  }
  const result="Payment ledgers ready; existing FinanceEntries and Registrations untouched. "+reports.join("; ");
  Logger.log(result);return result;
}

/** Upgrade only the payout ledger. Safe to rerun; existing finance records untouched. */
function setupFinancePayablesUpgrade(){
  const ss=SpreadsheetApp.getActiveSpreadsheet();
  if(!ss)throw new Error("Open Apps Script from the correct spreadsheet.");
  const name="FinancePayouts",headers=APP.SHEETS[name];
  let sh=ss.getSheetByName(name);
  if(!sh)sh=ss.insertSheet(name);
  if(sh.getLastRow()===0){sh.getRange(1,1,1,headers.length).setValues([headers]);sh.setFrozenRows(1);}
  else {
    const actual=sh.getRange(1,1,1,Math.max(headers.length,sh.getLastColumn())).getValues()[0];
    if(headers.some((h,i)=>actual[i]!==h)||actual.slice(headers.length).some(v=>v!==""))
      throw new Error("FinancePayouts headers differ from expected. No data changed; inspect a backup.");
  }
  const summary="FinancePayouts ready: "+Math.max(0,sh.getLastRow()-1)+" existing rows. All other sheets unchanged.";
  Logger.log(summary);return summary;
}

/** Batch-initialize only empty sheets; one setValues call instead of dozens of appendRow calls. */
function appendSeedBatch_(sheetName,objects) {
  if(!objects.length)return;
  const sh=SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);
  if(!sh)throw new Error("Missing sheet: "+sheetName);
  if(sh.getLastRow()>1)throw new Error("Not initializing "+sheetName+": sheet contains records.");
  const headers=APP.SHEETS[sheetName];
  const values=objects.map(obj=>headers.map(h=>obj[h]===undefined?"":obj[h]));
  const needed=values.length+1;
  if(sh.getMaxRows()<needed)sh.insertRowsAfter(sh.getMaxRows(),needed-sh.getMaxRows());
  sh.getRange(2,1,values.length,headers.length).setValues(values);
  Logger.log("Seeded "+values.length+" rows in "+sheetName);
}

function setupDatabase() {
  ensureSchema_();
  const users=read_("Users");
  if(users.length===0) {
    const rows=[
      {id:"USR-DIRECTOR",name:"Mark Tamse",position:"Event Director",accessRole:"Director",active:true,createdAt:now_()},
      {id:"USR-ASSISTANT",name:"Jezreel Von Jawili",position:"Assistant Director",accessRole:"Assistant Director",active:true,createdAt:now_()},
      {id:"USR-JOHN",name:"Kuya John O.",position:"Program Coordinator",accessRole:"Committee Member",active:true,createdAt:now_()},
      {id:"USR-JEFFREY",name:"Jeffrey S.",position:"Worship Leader",accessRole:"Committee Member",active:true,createdAt:now_()},
      {id:"USR-JEZREELJ",name:"Jezreel J.",position:"Emcee / Usher",accessRole:"Committee Member",active:true,createdAt:now_()},
      {id:"USR-ERON",name:"Eron D.",position:"Emcee / Games",accessRole:"Committee Member",active:true,createdAt:now_()},
      {id:"USR-ERMIN",name:"Bro. Ermin",position:"Baptism / Sound",accessRole:"Committee Member",active:true,createdAt:now_()},
      {id:"USR-DOREEN",name:"Doreen",position:"Food / Kids",accessRole:"Committee Member",active:true,createdAt:now_()},
      {id:"USR-MADHYL",name:"Ate Madhyl",position:"Food Committee",accessRole:"Committee Member",active:true,createdAt:now_()},
      {id:"USR-JAY",name:"Jay Ar. T.",position:"Logistics",accessRole:"Committee Member",active:true,createdAt:now_()},
      {id:"USR-MICHAEL",name:"Michael",position:"Logistics",accessRole:"Committee Member",active:true,createdAt:now_()},
      {id:"USR-ANGELINE",name:"Angeline",position:"Finance",accessRole:"Committee Member",active:true,createdAt:now_()},
      {id:"USR-BRITCHELLE",name:"Britchelle",position:"Finance",accessRole:"Committee Member",active:true,createdAt:now_()},
      {id:"USR-VON",name:"Von P.",position:"PWT / Sound",accessRole:"Committee Member",active:true,createdAt:now_()},
      {id:"USR-GRACE",name:"Grace",position:"Kids Presentation",accessRole:"Committee Member",active:true,createdAt:now_()},
      {id:"USR-ANGIE",name:"Ate Angie P.",position:"Dance Presentation",accessRole:"Committee Member",active:true,createdAt:now_()},
      {id:"USR-BEBE",name:"Ate Bebe",position:"Usher",accessRole:"Committee Member",active:true,createdAt:now_()},
      {id:"USR-DJ",name:"DJ",position:"Opening Salvo / Logistics",accessRole:"Committee Member",active:true,createdAt:now_()},
      {id:"USR-PJ",name:"PJ",position:"Opening Salvo / Logistics",accessRole:"Committee Member",active:true,createdAt:now_()},
      {id:"USR-JEFFREYS",name:"Jeffrey Sinfuego",position:"Tokens",accessRole:"Committee Member",active:true,createdAt:now_()}
    ];
    appendSeedBatch_("Users",rows);
  }
  const committees=read_("Committees");
  if(!committees.length){
    const cs=[
      ["COM-EXEC","Executive Management","Event direction and coordination"],
      ["COM-PROG","Program & Worship","Program flow, worship, emcees, baptism and child dedication"],
      ["COM-STAGE","Stage & Decoration","Stage design, decorations and venue preparation"],
      ["COM-FOOD","Food & Fellowship","Menu, purchasing, preparation and serving"],
      ["COM-GAMES","Games & Entertainment","Games, opening salvo and entertainment"],
      ["COM-TOKEN","Tokens & Giveaways","Tokens, prizes and distribution"],
      ["COM-FIN","Finance & Procurement","Budget, purchasing, receipts and liquidation"],
      ["COM-TECH","Documentation & Technology","Photography, video, presentation and technical support"],
      ["COM-LOG","Logistics & Transportation","Transport, setup, equipment and physical arrangements"],
      ["COM-HOSP","Ushers & Hospitality","Registration, welcoming and seating"],
      ["COM-PRES","Presentations & Performances","Kids and dance presentations"],
      ["COM-SAFETY","Safety & Clean-up","First aid, safety and venue restoration"],
      ["COM-PWT","PWT","PWT responsibilities to be confirmed"],
      ["COM-SOUND","Sound System","Audio setup and operation"]
    ];
    appendSeedBatch_("Committees",cs.map(x=>({id:x[0],name:x[1],description:x[2],active:true,createdAt:now_()})));
  }
  const members=read_("CommitteeMembers");
  if(!members.length){
    const map=[
      ["COM-EXEC","USR-DIRECTOR","Head","Event Director"],["COM-EXEC","USR-ASSISTANT","Support","Assistant Director"],
      ["COM-PROG","USR-JOHN","Head","Program Coordinator"],["COM-PROG","USR-JEFFREY","Support","Worship Leader"],["COM-PROG","USR-JEZREELJ","Support","Emcee Part 1"],["COM-PROG","USR-ERON","Support","Emcee Part 2"],["COM-PROG","USR-ERMIN","Support","Baptism and Child Dedication"],
      ["COM-STAGE","USR-JOHN","Head","Stage and venue preparation"],
      ["COM-FOOD","USR-DOREEN","Head","Food Committee"],["COM-FOOD","USR-MADHYL","Head","Food Committee"],
      ["COM-GAMES","USR-ERON","Head","Games"],["COM-GAMES","USR-DJ","Support","Opening Salvo"],["COM-GAMES","USR-PJ","Support","Opening Salvo"],
      ["COM-TOKEN","USR-JEFFREYS","Head","Tokens and giveaways"],
      ["COM-FIN","USR-ANGELINE","Head","Finance"],["COM-FIN","USR-BRITCHELLE","Head","Finance"],
      ["COM-TECH","USR-DIRECTOR","Head","Documentation and Technology"],["COM-TECH","USR-JEZREELJ","Support","Documentation"],
      ["COM-LOG","USR-JAY","Head","Physical details and transportation"],["COM-LOG","USR-MICHAEL","Head","Physical details and transportation"],["COM-LOG","USR-DJ","Support","All guys"],["COM-LOG","USR-PJ","Support","All guys"],
      ["COM-HOSP","USR-JEZREELJ","Head","Ushers and Usherettes"],["COM-HOSP","USR-BEBE","Head","Ushers and Usherettes"],
      ["COM-PRES","USR-GRACE","Support","Kids Presentation"],["COM-PRES","USR-DOREEN","Support","Kids Presentation"],["COM-PRES","USR-ANGIE","Head","Dance Presentation"],
      ["COM-PWT","USR-VON","Head","PWT"],["COM-SOUND","USR-VON","Head","Sound System"],["COM-SOUND","USR-ERMIN","Support","Sound System"]
    ];
    const usersById=Object.fromEntries(read_("Users").map(u=>[u.id,u]));
    appendSeedBatch_("CommitteeMembers",map.map(x=>{
      const u=usersById[x[1]];
      return u?{id:newId_(),committeeId:x[0],userId:x[1],name:u.name,role:x[2],supportRole:x[3],active:true,createdAt:now_()}:null;
    }).filter(Boolean));
  }
  const tasks=read_("Tasks");
  if(!tasks.length){
    const seed=[
      ["COM-PROG","Finalize master program sequence","Confirm order, time allocation and transitions","USR-JOHN","High","2026-12-05"],
      ["COM-PROG","Prepare emcee scripts","Prepare scripts for both emcees","USR-JEZREELJ","High","2026-12-07"],
      ["COM-PROG","Confirm worship songs and team","Coordinate worship set and participants","USR-JEFFREY","Normal","2026-12-07"],
      ["COM-PROG","Confirm baptism and child dedication requirements","Coordinate with church leadership and families","USR-ERMIN","High","2026-12-05"],
      ["COM-STAGE","Prepare stage and Christmas backdrop","Submit layout and decoration requirements","USR-JOHN","High","2026-12-07"],
      ["COM-FOOD","Finalize menu and food quantities","Confirm attendance estimate and menu","USR-DOREEN","High","2026-11-29"],
      ["COM-FOOD","Prepare food purchasing list","List ingredients, quantity and estimated cost","USR-MADHYL","High","2026-12-02"],
      ["COM-GAMES","Prepare games and mechanics","Include kids, youth and adult games","USR-ERON","Normal","2026-12-05"],
      ["COM-GAMES","Prepare opening salvo","Coordinate opening performance","USR-DJ","Normal","2026-12-05"],
      ["COM-TOKEN","Prepare tokens and giveaways","Finalize recipient count and purchase list","USR-JEFFREYS","Normal","2026-12-07"],
      ["COM-FIN","Consolidate event budget","Collect committee estimates and approve budget","USR-ANGELINE","High","2026-11-24"],
      ["COM-FIN","Track contributions and expenses","Maintain receipts and financial record","USR-BRITCHELLE","Normal","2026-12-13"],
      ["COM-TECH","Prepare presentation and technical checklist","Laptop, projector, audio, slides and backup","USR-DIRECTOR","High","2026-12-10"],
      ["COM-TECH","Prepare photo and video coverage plan","Assign documentation coverage","USR-JEZREELJ","Normal","2026-12-10"],
      ["COM-LOG","Prepare transportation and venue equipment list","Tables, chairs, extensions and transport","USR-JAY","High","2026-12-10"],
      ["COM-LOG","Coordinate loading and physical setup","Confirm manpower and setup schedule","USR-MICHAEL","High","2026-12-12"],
      ["COM-HOSP","Prepare attendance and registration process","Prepare guest list and registration materials","USR-JEZREELJ","Normal","2026-12-10"],
      ["COM-HOSP","Prepare seating and guest assistance","Plan assistance for elderly and children","USR-BEBE","Normal","2026-12-12"],
      ["COM-PRES","Rehearse kids presentation","Confirm participants, music and duration","USR-GRACE","Normal","2026-12-10"],
      ["COM-PRES","Rehearse dance presentation","Confirm music, costumes and stage cues","USR-ANGIE","Normal","2026-12-10"],
      ["COM-SOUND","Test microphones and speakers","Conduct full sound check and backup test","USR-VON","High","2026-12-12"],
      ["COM-SAFETY","Prepare first aid and emergency contacts","Identify safety lead and nearest medical support","USR-ASSISTANT","High","2026-12-07"],
      ["COM-SAFETY","Prepare venue cleanup and inventory plan","Assign cleanup and equipment return","USR-ASSISTANT","Normal","2026-12-12"]
    ];
    appendSeedBatch_("Tasks",seed.map(x=>({id:newId_(),committeeId:x[0],title:x[1],description:x[2],assigneeIds:JSON.stringify([x[3]]),priority:x[4],dueDate:x[5],status:"Pending",progress:0,latestUpdate:"",createdBy:"SYSTEM",updatedAt:now_()})));
  }
  SpreadsheetApp.flush();
  const msg="Database setup complete. Existing nonempty sheets were not reseeded. GROUP_PASSWORD is managed in Script properties.";
  Logger.log(msg);
  return msg;
}

// Optional migration helper: removes the old pinHash column from the Users sheet.
// Run ONCE from the Apps Script editor after pasting this v2 code. Safe: it only deletes the pinHash column.
function migrateRemovePinColumn() {
  // Do NOT call ensureSchema_() here: the old Users sheet still has pinHash!
  // Back up the spreadsheet before running this one-time migration.
  const ss=SpreadsheetApp.getActiveSpreadsheet();
  if(!ss) throw new Error("No active spreadsheet.");
  const sh=ss.getSheetByName("Users");
  if(!sh || sh.getLastRow()<1) throw new Error("Users sheet or header row not found.");
  const headers=sh.getRange(1,1,1,sh.getLastColumn()).getValues()[0];
  const idx=headers.indexOf("pinHash");
  const remaining=headers.filter(h=>h!=="pinHash");
  const expected=APP.SHEETS.Users;
  if(JSON.stringify(remaining)!==JSON.stringify(expected))
    throw new Error("Users columns are not as expected. Found: "+headers.join(" | ")+
      ". Expected after migration: "+expected.join(" | ")+". No changes were made.");
  if(idx<0) return "Already migrated: no pinHash column found.";
  sh.deleteColumn(idx+1);
  return "Success: removed pinHash. Existing user rows were preserved.";
}

function addOrUpdateUser(name,position,accessRole,id) {
  // Run manually from Apps Script editor by the spreadsheet owner to create/edit user profiles.
  // No PIN/password parameter anymore — everyone signs in with the shared group password.
  ensureSchema_();
  if(!name)throw new Error("Provide a name.");
  const userId=id||newId_();
  const existing=read_("Users").find(u=>u.id===userId);
  upsert_("Users",{id:userId,name,position:position||"",accessRole:accessRole||"Committee Member",active:true,createdAt:existing?existing.createdAt:now_()});
  return userId;
}
function setUserInactive(userId) {
  const u=read_("Users").find(x=>x.id===userId);if(!u)throw new Error("User not found.");
  u.active=false;upsert_("Users",u);return "User deactivated.";
}

/* ---------- Storage helpers ---------- */

function read_(sheetName) {
  const sh=SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);
  if(!sh||sh.getLastRow()<2)return [];
  const vals=sh.getDataRange().getValues(),headers=vals.shift();
  return vals.filter(r=>r.some(v=>v!=="")).map(r=>Object.fromEntries(headers.map((h,i)=>[h,cell_(r[i])])));
}
function append_(sheetName,obj) {
  const sh=SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);
  const headers=APP.SHEETS[sheetName];
  sh.appendRow(headers.map(h=>obj[h]===undefined?"":obj[h]));
}
function findRowById_(sh,id) {
  const last=sh.getLastRow();
  if(last<2) throw new Error("Record not found: "+id);
  const ids=sh.getRange(2,1,last-1,1).getValues();
  const idx=ids.findIndex(r=>String(r[0])===String(id));
  if(idx<0) throw new Error("Record not found: "+id);
  return idx+2;
}
function upsert_(sheetName,obj) {
  const sh=SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);
  const headers=APP.SHEETS[sheetName];
  const values=headers.map(h=>obj[h]===undefined?"":obj[h]);
  const last=sh.getLastRow();
  if(last<2){sh.appendRow(values);return;}
  const ids=sh.getRange(2,1,last-1,1).getValues();
  const index=ids.findIndex(r=>String(r[0])===String(obj.id));
  if(index<0)sh.appendRow(values);
  else sh.getRange(index+2,1,1,headers.length).setValues([values]);
}

function log_(user,action,message){append_("ActivityLogs",{id:newId_(),actorId:user.id,actorName:user.name,action,message,timestamp:now_()});}
function withLock_(fn){const lock=LockService.getScriptLock();lock.waitLock(20000);try{return fn();}finally{lock.releaseLock();}}
function jsonOutput_(obj,callback){
  const json=JSON.stringify(obj);
  if(callback && /^[A-Za-z_$][\w$]*$/.test(callback))return ContentService.createTextOutput(callback+"("+json+");").setMimeType(ContentService.MimeType.JAVASCRIPT);
  return ContentService.createTextOutput(json).setMimeType(ContentService.MimeType.JSON);
}
function parseArray_(s){try{return Array.isArray(s)?s:JSON.parse(s||"[]");}catch(e){return [];}}
function truthy_(v){return v===true||String(v).toLowerCase()==="true"||v===1||v==="1";}
function cell_(v){return v instanceof Date?Utilities.formatDate(v,APP.TZ,"yyyy-MM-dd HH:mm:ss"):v;}
function now_(){return Utilities.formatDate(new Date(),APP.TZ,"yyyy-MM-dd HH:mm:ss");}
function newId_(){return Utilities.getUuid();}
function safeError_(e){return e&&e.message?e.message:String(e);}
