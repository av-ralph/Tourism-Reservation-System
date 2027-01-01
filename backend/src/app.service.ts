import { BadRequestException, ConflictException, Injectable, NotFoundException, UnauthorizedException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { randomUUID, randomBytes, timingSafeEqual, createHash, createCipheriv, createDecipheriv } from 'node:crypto';
import { RecordStore } from './record-store.js';
import type { Row, Store } from './record-store.js';
import { facilityCatalog } from './facility-catalog.js';
import { inventoryCatalog } from './inventory-catalog.js';
import {sendBookingEmail} from './booking-email.js';

@Injectable()
export class AppService {
 private file=resolve(process.env.HM_DATA_FILE||'data/records.json');
 constructor(private readonly storage:RecordStore = new RecordStore()){}
 getHello(){return 'HM Laboratory reservation service';}
 private reservationStatus(row:Row){return row.status==='Awaiting signature'?(row.instructorDecision==='Approved'?'Awaiting admin':row.instructorDecision==='Declined'?'Rejected':'Awaiting instructor'):row.status;}
 private instructorName(data:Store,key:Row){return data.adminProfiles.find(row=>row.id===this.staffProfileId(key.hash)||row.id==='profile-'+key.hash)?.name||key.name||'';}
 private publicReservation(row:Row,data?:Store):Row{const result:Row={...row,status:this.reservationStatus(row)!};if(data&&row.instructorKeyId){const key=data.adminKeys.find(entry=>entry.id===row.instructorKeyId);if(key)result.instructor=this.instructorName(data,key);}delete result.owner;delete result.recoveryHash;delete result.owners;return result;}
 private ownsReservation(row:Row,owner:string){if(row.owner===owner)return true;try{return (JSON.parse(row.owners||'[]') as unknown[]).includes(owner)}catch{return false}}
 async records(data?:Store){data??=await this.storage.read();return {reservations:data.reservations.map(row=>this.publicReservation(row,data)),reports:data.reports,utilization:data.utilization,facilities:this.facilitiesFrom(data).map(f=>this.facilityWithPhotoUrl(f as Row))};}
 async adminRecords(authorization?:string){const data=await this.storage.read();const identity=await this.adminIdentity(authorization,data);if(identity.role==='instructor')throw new ForbiddenException('Instructor keys cannot access administrator actions.');return {...await this.records(data),...identity};}
 async publicContact(){
  const data=await this.storage.readStaff();
  const contactName='cristian jay m. pechon';
  const contactEmail='cjpechon@cec.edu.ph';
  const matches=(name:string)=>name.trim().replace(/\s+/g,' ').toLocaleLowerCase('en-PH')===contactName;
  const admins=data.adminKeys.filter(key=>key.role!=='instructor').map(key=>({key,profile:data.adminProfiles.find(row=>row.id===this.staffProfileId(key.hash)||row.id==='profile-'+key.hash)})).filter(entry=>entry.profile?.photo);
  const contact=admins.find(entry=>matches(entry.key.name||'')||matches(entry.profile?.name||'')||entry.profile?.email?.toLowerCase()===contactEmail);
  return {photo:contact?.profile?.photo||(admins.length===1?admins[0].profile?.photo:'')||''};
 }
 async publicContactPhoto(){const {photo}=await this.publicContact();if(!photo)throw new NotFoundException('Contact photo has not been uploaded.');return Buffer.from(photo.split(',')[1]!,'base64');}
 async adminInventory(){return this.inventoryFrom(await this.storage.read());}
 private inventoryFrom(data:Store){return [...inventoryCatalog.map(item=>({...item,...data.inventory.find(row=>row.id===item.id)})),...data.inventory.filter(row=>!inventoryCatalog.some(item=>item.id===row.id))].filter(item=>item.deleted!=='true');}
 async listInventory(){return this.inventoryFrom(await this.storage.read()).filter(item=>item.status==='Available'&&Number(item.quantity)>0).map(({id,name,category,model,quantity,unit})=>({id,name,category,model,quantity,unit:unit==='not recorded'?'item':unit}));}
 private validateInventory(input:unknown):Row{
  if(!input||typeof input!=='object'||Array.isArray(input))throw new BadRequestException('Invalid inventory item.');
  const raw=input as Record<string,unknown>, row:Row={};
  for(const [key,max] of [['name',120],['category',100],['unit',30]] as const){if(typeof raw[key]!=='string'||!raw[key].trim()||raw[key].length>max)throw new BadRequestException('Enter a valid '+key+'.');row[key]=raw[key].trim();}
  for(const [key,max] of [['model',120],['serial',120],['notes',500]] as const){if(raw[key]!==undefined&&(typeof raw[key]!=='string'||raw[key].length>max))throw new BadRequestException('Invalid '+key+'.');row[key]=typeof raw[key]==='string'?raw[key].trim():'';}
  if(!/^(0|[1-9]\d{0,4})$/.test(String(raw.quantity)))throw new BadRequestException('Quantity must be a whole number from 0 to 99999.');
  row.quantity=String(raw.quantity);
  if(!['Draft','Available','Unavailable'].includes(String(raw.status)))throw new BadRequestException('Choose Draft, Available, or Unavailable.');
  if(raw.status==='Available'&&Number(row.quantity)===0)throw new BadRequestException('Available items need a quantity above zero.');
  if(raw.status==='Available'&&row.unit==='not recorded'&&!(typeof raw.id==='string'&&inventoryCatalog.some(item=>item.id===raw.id&&Number(item.reportActualQuantity)>0)))throw new BadRequestException('Set a verified unit before making this item available.');
  row.status=String(raw.status);return row;
 }
 createInventory(input:unknown){return this.storage.mutate(data=>{const row={...this.validateInventory(input),id:randomUUID(),createdAt:new Date().toISOString()};data.inventory.push(row);return row;});}
 updateInventory(id:string,input:unknown){if(!input||typeof input!=='object'||Array.isArray(input))throw new BadRequestException('Invalid inventory item.');return this.storage.mutate(data=>{const old=this.inventoryFrom(data).find(row=>row.id===id);if(!old)throw new NotFoundException('Inventory item not found.');const row={...old,...this.validateInventory({...old,...input}),updatedAt:new Date().toISOString()};data.inventory=data.inventory.filter(item=>item.id!==id);data.inventory.push(row);return row;});}
 deleteInventory(id:string){return this.storage.mutate(data=>{const old=this.inventoryFrom(data).find(row=>row.id===id);if(!old)throw new NotFoundException('Inventory item not found.');if(data.reservations.some(r=>r.inventorySelection?.includes('"'+id+'"')))throw new ConflictException('This item is used in a reservation. Mark it unavailable instead.');data.inventory=data.inventory.filter(row=>row.id!==id);if(inventoryCatalog.some(row=>row.id===id))data.inventory.push({...old,deleted:'true'});return {success:true};});}
 private facilitiesFrom(data:Store){return [...facilityCatalog.map(f=>({...f,...data.facilities.find(row=>row.id===f.id)})),...data.facilities.filter(row=>!facilityCatalog.some(f=>f.id===row.id))].filter(f=>(f as Row).deleted!=='true');}
 async listFacilities(){return this.facilitiesFrom(await this.storage.read()).map(f=>this.facilityWithPhotoUrl(f as Row));}
 private facilityWithPhotoUrl(row:Row){const {photo,...details}=row;return {...details,photo:photo?`/api/facilities/${encodeURIComponent(row.id!)}/photo?v=${createHash('sha256').update(photo).digest('hex').slice(0,16)}`:''};}
 async listInstructors(){const data=await this.storage.read();return data.adminKeys.filter(row=>row.role==='instructor').map(row=>({id:row.id,name:this.instructorName(data,row)})).sort((a,b)=>a.name.localeCompare(b.name));}
 async facilityPhoto(id:string){const facility=this.facilitiesFrom(await this.storage.read()).find(f=>f.id===id) as Row|undefined;if(!facility?.photo)throw new NotFoundException('Facility photo not found.');return Buffer.from(facility.photo.split(',')[1]!,'base64');}
 async collegeOrganization(){const row=(await this.storage.read()).organization.find(item=>item.id==='college-organization');return {groups:row?JSON.parse(row.content!):null};}
 async bookingSubjects(){const row=(await this.storage.read()).organization.find(item=>item.id==='booking-subjects');return row?JSON.parse(row.content!):['Culinary Arts practical','Front Office operations','Food and Beverage service','Housekeeping practice','Event or meeting','Other'];}
 async saveBookingSubjects(input:unknown){
  const raw=(input as {subjects?:unknown})?.subjects;
  if(!Array.isArray(raw)||raw.length<1||raw.length>100)throw new BadRequestException('Keep between 1 and 100 subject choices.');
  const subjects=raw.map(value=>{if(typeof value!=='string'||!value.trim()||value.trim().length>100)throw new BadRequestException('Each subject choice must be 1 to 100 characters.');return value.trim();});
  if(new Set(subjects.map(value=>value.toLocaleLowerCase())).size!==subjects.length)throw new BadRequestException('Subject choices must be unique.');
  await this.storage.mutate(data=>{const old=data.organization.find(row=>row.id==='booking-subjects');data.organization=data.organization.filter(row=>row.id!=='booking-subjects');data.organization.push({id:'booking-subjects',content:JSON.stringify(subjects),createdAt:old?.createdAt||new Date().toISOString(),updatedAt:new Date().toISOString()});});
  return subjects;
 }
 async collegeContent(){const row=(await this.storage.read()).organization.find(item=>item.id==='college-content');return {sections:row?JSON.parse(row.content!):null};}
 async saveCollegeContent(input:unknown){
  if(!input||typeof input!=='object'||Array.isArray(input))throw new BadRequestException('Invalid college content.');
  const sections=(input as Record<string,unknown>).sections;
  if(!Array.isArray(sections)||sections.length<1||sections.length>30)throw new BadRequestException('Add between 1 and 30 document sections.');
  const titles=new Set<string>();
  const cleaned=sections.map(section=>{
   if(!section||typeof section!=='object'||Array.isArray(section))throw new BadRequestException('Invalid document section.');
   const raw=section as Record<string,unknown>;
   if(typeof raw.title!=='string'||!raw.title.trim()||raw.title.trim().length>120)throw new BadRequestException('Enter a section title of up to 120 characters.');
   const title=raw.title.trim(),key=title.toLowerCase();
   if(titles.has(key))throw new BadRequestException('Section titles must be unique.');
   titles.add(key);
   const lines=(value:unknown,label:string)=>{
    if(value===undefined)return undefined;
    if(!Array.isArray(value)||value.length>30||value.some(line=>typeof line!=='string'||!line.trim()||line.trim().length>2000))throw new BadRequestException(`Enter up to 30 ${label}, each between 1 and 2000 characters.`);
    return value.map(line=>(line as string).trim());
   };
   const paragraphs=lines(raw.paragraphs,'paragraphs'),items=lines(raw.items,'list items');
   if(!paragraphs?.length&&!items?.length)throw new BadRequestException('Each section needs a paragraph or list item.');
   if(raw.note!==undefined&&(typeof raw.note!=='string'||raw.note.length>500))throw new BadRequestException('Notes must be under 500 characters.');
   if(raw.source!==undefined&&(typeof raw.source!=='string'||raw.source.length>120))throw new BadRequestException('Invalid source document.');
   return {title,...(paragraphs?{paragraphs}:{}),...(items?{items}:{}),...(raw.note?{note:(raw.note as string).trim()}:{}),...(raw.source?{source:(raw.source as string).trim()}:{} )};
  });
  if(JSON.stringify(cleaned).length>100000)throw new BadRequestException('The document text is too long.');
  await this.storage.mutate(data=>{const old=data.organization.find(row=>row.id==='college-content');data.organization=data.organization.filter(row=>row.id!=='college-content');data.organization.push({id:'college-content',content:JSON.stringify(cleaned),createdAt:old?.createdAt||new Date().toISOString(),updatedAt:new Date().toISOString()});});
  return {sections:cleaned};
 }
 async saveCollegeOrganization(input:unknown){
  if(!input||typeof input!=='object'||Array.isArray(input))throw new BadRequestException('Invalid college organization.');
  const groups=(input as Record<string,unknown>).groups;
  if(!Array.isArray(groups)||groups.length<1)throw new BadRequestException('Add at least one organization group.');
  const titles=new Set<string>();
  const cleaned=groups.map(group=>{
   if(!group||typeof group!=='object'||Array.isArray(group))throw new BadRequestException('Invalid organization group.');
   const raw=group as Record<string,unknown>,title=raw.title;
   if(typeof title!=='string'||!title.trim()||title.trim().length>120)throw new BadRequestException('Enter a group name of up to 120 characters.');
   if(titles.has(title.trim().toLowerCase()))throw new BadRequestException('Organization group names must be unique.');
   titles.add(title.trim().toLowerCase());
   const mayBeEmpty=['The Founders','Faculty and Staff'].includes(title.trim());
   if(!Array.isArray(raw.items)||(!mayBeEmpty&&raw.items.length<1))throw new BadRequestException('Each group needs at least one person, except The Founders and Faculty and Staff.');
   const items=raw.items.map(item=>{
    if(!item||typeof item!=='object'||Array.isArray(item))throw new BadRequestException('Invalid organization person.');
    const person=item as Record<string,unknown>,name=person.name,personTitle=person.title,photo=person.photo;
    if(typeof name!=='string'||!name.trim()||name.trim().length>160)throw new BadRequestException('Enter each person’s name, up to 160 characters.');
    if(personTitle!==undefined&&(typeof personTitle!=='string'||personTitle.trim().length>160))throw new BadRequestException('Enter a title of up to 160 characters.');
    if(typeof photo!=='string'||photo.length>30000||(photo!==''&&!/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(photo)))throw new BadRequestException('Choose a valid JPEG portrait under 22 KB.');
    return {name:name.trim(),...(personTitle!==undefined?{title:(personTitle as string).trim()}:{}),photo};
   });
   return {title:title.trim(),items};
  });
  if(JSON.stringify(cleaned).length>3500000)throw new BadRequestException('The organization data is too large to save at once. Try smaller photos.');
  await this.storage.mutate(data=>{const old=data.organization.find(row=>row.id==='college-organization');data.organization=data.organization.filter(row=>row.id!=='college-organization');data.organization.push({id:'college-organization',content:JSON.stringify(cleaned),createdAt:old?.createdAt||new Date().toISOString(),updatedAt:new Date().toISOString()});});
  return {groups:cleaned};
 }

 updateFacility(id:string,input:unknown){if(!input||typeof input!=='object'||Array.isArray(input))throw new BadRequestException('Invalid facility.');return this.storage.mutate(data=>{const original=this.facilitiesFrom(data).find(f=>f.id===id);if(!original)throw new NotFoundException('Facility not found.');const fields=this.validateFacility({...original,...(input&&typeof input==='object'?input:{})});if(this.facilitiesFrom(data).some(f=>f.id!==id&&f.name.toLowerCase()===fields.name!.toLowerCase()))throw new ConflictException('A facility with this name already exists.');if(fields.name!==original.name&&[...data.reservations,...data.reports,...data.utilization].some(r=>r.facility===original.name))throw new ConflictException('Facilities with existing records cannot be renamed.');const updated={...original,...fields,updatedAt:new Date().toISOString()};data.facilities=data.facilities.filter(f=>f.id!==id);data.facilities.push(updated);return updated;});}
 private adminKey(): string {
  if(process.env.HM_ADMIN_KEY) return process.env.HM_ADMIN_KEY;
  if(process.env.VERCEL)throw new ServiceUnavailableException('Administrator access has not been configured.');
  const keyFile=resolve(dirname(this.file),'admin-access-key.txt');
  if(!existsSync(keyFile)){mkdirSync(dirname(keyFile),{recursive:true});writeFileSync(keyFile,randomBytes(32).toString('hex'),{mode:0o600});}
  return readFileSync(keyFile,'utf8').trim();
 }
 private keyHash(key:string){return createHash('sha256').update(key).digest('hex');}
 private validateStaffPassword(key:unknown){
  if(typeof key!=='string'||key.length<10||key.length>32||!/^[A-Za-z0-9!@#$%^&*_-]+$/.test(key)||!/[a-z]/.test(key)||!/[A-Z]/.test(key)||!/[0-9]/.test(key)||!/[!@#$%^&*_-]/.test(key))throw new BadRequestException('Use 10–32 characters with an uppercase letter, a lowercase letter, a number, and a symbol (! @ # $ % ^ & * _ -).');
  return key;
 }
 async authorizeStaff(authorization?:string,data?:Store){
  const value=(authorization||'').replace(/^Bearer /,''),expected=Buffer.from(this.adminKey()),actual=Buffer.from(value);
  if(actual.length===expected.length&&timingSafeEqual(actual,expected))return 'superadmin';
  if(!value||value.length>256)throw new UnauthorizedException('Enter a valid administrator access key.');
  const hash=this.keyHash(value),records=data??await this.storage.read();
  const staff=records.adminKeys.find(row=>row.hash===hash);
  if(staff)return staff.role==='instructor'?'instructor':'admin';
  throw new UnauthorizedException('Enter a valid administrator access key.');
 }
 async authorizeAdmin(authorization?:string){const role=await this.authorizeStaff(authorization);if(role==='instructor')throw new ForbiddenException('Instructor keys cannot access administrator actions.');return role;}
 async authorizeInstructor(authorization?:string){const role=await this.authorizeStaff(authorization);if(role!=='instructor')throw new ForbiddenException('Enter an instructor access key.');return role;}
 // hm_records.id is VARCHAR(36); a full SHA-256 hex digest would exceed it.
 private staffProfileId(hash:string){return 'profile-'+hash.slice(0,28);}
 private profileId(role:string,authorization?:string){return role==='superadmin'?'super-admin-profile':this.staffProfileId(this.keyHash((authorization||'').replace(/^Bearer /,'')));}
 async adminIdentity(authorization?:string,data?:Store){
  data??=await this.storage.read();
  const role=await this.authorizeStaff(authorization,data),hash=this.keyHash((authorization||'').replace(/^Bearer /,''));
  const profile=data.adminProfiles.find(row=>row.id===this.profileId(role,authorization)||row.id==='profile-'+hash);
  const admin=data.adminKeys.find(row=>row.hash===hash);
  if(role!=='superadmin'&&!admin)throw new UnauthorizedException('Enter a valid administrator access key.');
  return {role,adminName:profile?.name||(role==='superadmin'?'Super admin':admin!.name),adminPhoto:profile?.photo||'',adminEmail:profile?.email||'',savedSignature:profile?.signature||''};
 }
 async updateAdminProfile(authorization:string|undefined,input:unknown){
  const role=await this.authorizeStaff(authorization);
  if(!input||typeof input!=='object'||Array.isArray(input))throw new BadRequestException('Invalid profile.');
  const {name,email,photo,clearSavedSignature}=input as Record<string,unknown>;
  if(typeof name!=='string'||!name.trim()||name.length>80)throw new BadRequestException('Enter a name of up to 80 characters.');
  if(typeof email!=='string'||email.length>254||(email!==''&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))throw new BadRequestException('Enter a valid email address or leave it blank.');
  if(typeof photo!=='string'||photo.length>220000||(photo!==''&&!/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(photo)))throw new BadRequestException('Choose a valid JPEG profile photo under 165 KB.');
  const id=this.profileId(role,authorization);
  const savedSignature=await this.storage.mutate(data=>{const hash=this.keyHash((authorization||'').replace(/^Bearer /,''));const staff=data.adminKeys.find(row=>row.hash===hash);if(role!=='superadmin'&&!staff)throw new UnauthorizedException('Admin access has been revoked.');const displayName=name.trim();if(role==='instructor'&&data.adminKeys.some(row=>row.id!==staff?.id&&row.role==='instructor'&&this.instructorName(data,row).toLowerCase()===displayName.toLowerCase()))throw new ConflictException('Another instructor already uses this display name.');const previous=data.adminProfiles.find(row=>row.id===id||row.id==='profile-'+hash);const signature=clearSavedSignature===true?'':previous?.signature||'';data.adminProfiles=data.adminProfiles.filter(row=>row.id!==id&&row.id!=='profile-'+hash);data.adminProfiles.push({id,name:displayName,email:email.trim(),photo,signature,updatedAt:new Date().toISOString()});if(staff){staff.name=displayName;staff.updatedAt=new Date().toISOString();}return signature;});
  return {role,adminName:name.trim(),adminPhoto:photo,adminEmail:email.trim(),savedSignature};
 }
 private rememberSignature(data:Store,authorization:string|undefined,identity:{role:string;adminName:string},signature:string){
  const id=this.profileId(identity.role,authorization),profile=data.adminProfiles.find(row=>row.id===id);
  if(profile){profile.signature=signature;profile.updatedAt=new Date().toISOString();}
  else data.adminProfiles.push({id,name:identity.adminName,email:'',photo:'',signature,updatedAt:new Date().toISOString()});
 }
 async changeStaffKey(authorization:string|undefined,input:unknown){
  const role=await this.authorizeStaff(authorization);
  if(role==='superadmin')throw new ForbiddenException('The super administrator key is managed in server settings.');
  if(!input||typeof input!=='object'||Array.isArray(input))throw new BadRequestException('Enter your current and new access keys.');
  const {currentKey,newKey}=input as Record<string,unknown>;
  if(typeof currentKey!=='string'||typeof newKey!=='string')throw new BadRequestException('Enter your current and new access keys.');
  const value=(authorization||'').replace(/^Bearer /,'');
  if(currentKey!==value)throw new UnauthorizedException('Your current access key is incorrect.');
  this.validateStaffPassword(newKey);
  if(newKey===currentKey)throw new BadRequestException('Choose a different access key.');
  const oldHash=this.keyHash(currentKey),newHash=this.keyHash(newKey);
  if(newHash===this.keyHash(this.adminKey()))throw new ConflictException('This access key is already in use.');
  await this.storage.mutate(data=>{
   // Older administrator rows may not have a role field; authorization treats
   // those rows as admins, so key rotation must use the same default.
   const row=data.adminKeys.find(entry=>entry.hash===oldHash&&(entry.role||'admin')===role);
   if(!row)throw new UnauthorizedException('Your access key is no longer valid.');
   if(data.adminKeys.some(entry=>entry.hash===newHash))throw new ConflictException('This access key is already in use.');
   const profile=data.adminProfiles.find(entry=>entry.id===this.staffProfileId(oldHash)||entry.id==='profile-'+oldHash);
   if(profile)profile.id=this.staffProfileId(newHash);
   row.hash=newHash;
   row.encryptedKey=this.encryptAdminKey(newKey);
   row.updatedAt=new Date().toISOString();
  });
  return {success:true};
 }
 async authorizeSuperAdmin(authorization?:string){if(await this.authorizeAdmin(authorization)!=='superadmin')throw new ForbiddenException('Only the super admin can manage access keys.');}
 private encryptAdminKey(key:string){
  const iv=randomBytes(12),secret=createHash('sha256').update(this.adminKey()).digest(),cipher=createCipheriv('aes-256-gcm',secret,iv);
  const encrypted=Buffer.concat([cipher.update(key,'utf8'),cipher.final()]);
  return [iv,cipher.getAuthTag(),encrypted].map(value=>value.toString('base64')).join('.');
 }
 private decryptAdminKey(value?:string){
  if(!value)return null;
  try{const [iv,tag,encrypted]=value.split('.').map(part=>Buffer.from(part,'base64')),secret=createHash('sha256').update(this.adminKey()).digest(),decipher=createDecipheriv('aes-256-gcm',secret,iv!);decipher.setAuthTag(tag!);return Buffer.concat([decipher.update(encrypted!),decipher.final()]).toString('utf8');}catch{return null;}
 }
 async listAdminKeys(){const data=await this.storage.read();return data.adminKeys.map(row=>({id:row.id,name:this.instructorName(data,row),role:row.role||'admin',createdAt:row.createdAt,key:this.decryptAdminKey(row.encryptedKey)}));}
 async listStaffKeys(authorization?:string){const role=await this.authorizeAdmin(authorization);const keys=await this.listAdminKeys();return role==='superadmin'?keys:keys.filter(row=>row.role==='instructor');}
 async createStaffKey(input:unknown,authorization?:string){const role=await this.authorizeAdmin(authorization);if(role!=='superadmin'&&(!input||typeof input!=='object'||Array.isArray(input)||(input as Record<string,unknown>).role!=='instructor'))throw new ForbiddenException('Administrators can create instructor keys only.');return this.createAdminKey(input);}
 async revokeStaffKey(id:string,authorization?:string){const role=await this.authorizeAdmin(authorization);return this.revokeAdminKey(id,role);}
 async instructorRecords(authorization?:string){const data=await this.storage.read(),identity=await this.adminIdentity(authorization,data);if(identity.role!=='instructor')throw new ForbiddenException('Enter an instructor access key.');const hash=this.keyHash((authorization||'').replace(/^Bearer /,'')),instructor=data.adminKeys.find(row=>row.hash===hash);return {...identity,reservations:data.reservations.filter(row=>row.requesterType!=='department'&&(!row.instructorKeyId||row.instructorKeyId===instructor?.id)).map(row=>this.publicReservation(row,data)),facilities:this.facilitiesFrom(data).map(facility=>{const details={...facility} as Row;delete details.photo;return details;})};}
 private validateSignature(value:unknown){
  if(value&&typeof value==='object'&&!Array.isArray(value)&&(value as Record<string,unknown>).type==='image'){
   const data=(value as Record<string,unknown>).data;
   if(typeof data!=='string'||data.length>700000||!/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(data))throw new BadRequestException('Upload a valid signature image before approving.');
   const bytes=Buffer.from(data.slice('data:image/png;base64,'.length),'base64');
   if(bytes.length<100||bytes.length>525000||!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))||bytes.toString('ascii',12,16)!=='IHDR'||bytes.readUInt32BE(16)!==600||bytes.readUInt32BE(20)!==180)throw new BadRequestException('Upload a valid signature image before approving.');
   return JSON.stringify({type:'image',data});
  }
  if(!Array.isArray(value)||value.length<1||value.length>80)throw new BadRequestException('Draw your signature before approving the request.');
  let count=0,length=0,minX=600,maxX=0,minY=180,maxY=0;
  for(const stroke of value){
   if(!Array.isArray(stroke)||stroke.length<2||stroke.length>700)throw new BadRequestException('Draw a complete signature before approving.');
   count+=stroke.length;
   if(count>8000)throw new BadRequestException('The signature is too detailed. Clear it and try again.');
   for(let index=0;index<stroke.length;index++){
    const point=stroke[index];
    if(!Array.isArray(point)||point.length!==2||!point.every((coordinate:unknown)=>typeof coordinate==='number'&&Number.isInteger(coordinate))||point[0]<0||point[0]>600||point[1]<0||point[1]>180)throw new BadRequestException('Signature points are invalid. Clear it and try again.');
    minX=Math.min(minX,point[0]);maxX=Math.max(maxX,point[0]);minY=Math.min(minY,point[1]);maxY=Math.max(maxY,point[1]);
    if(index)length+=Math.hypot(point[0]-stroke[index-1][0],point[1]-stroke[index-1][1]);
   }
  }
  if(count<8||maxX-minX<25||maxY-minY<8||length<75)throw new BadRequestException('Draw a fuller signature before approving the request.');
  return JSON.stringify(value);
 }
 async reviewAsInstructor(id:string,input:unknown,authorization?:string){
  const identity=await this.adminIdentity(authorization);
  if(identity.role!=='instructor')throw new ForbiddenException('Enter an instructor access key.');
  if(!input||typeof input!=='object'||Array.isArray(input))throw new BadRequestException('Invalid instructor review.');
  const {decision,note,signature}=input as Record<string,unknown>;
  if(!['Approved','Declined'].includes(String(decision)))throw new BadRequestException('Choose approve or decline.');
  if(typeof note!=='string'||note.length>1000||(decision==='Declined'&&!note.trim()))throw new BadRequestException('Explain why the request was declined.');
  const validatedSignature=decision==='Approved'?this.validateSignature(signature):'';
  const saved=await this.storage.mutate(data=>{
   const reservation=data.reservations.find(row=>row.id===id);
   if(!reservation)throw new NotFoundException('Reservation not found.');
   const hash=this.keyHash((authorization||'').replace(/^Bearer /,'')),instructor=data.adminKeys.find(row=>row.hash===hash);
   if(reservation.instructorKeyId&&reservation.instructorKeyId!==instructor?.id)throw new ForbiddenException('This request belongs to another instructor.');
   if(this.reservationStatus(reservation)!=='Awaiting instructor')throw new ConflictException('Only requests awaiting instructor review can be reviewed.');
   reservation.instructorDecision=String(decision);reservation.instructorNote=note.trim();reservation.instructorReviewedBy=identity.adminName;reservation.instructorReviewedAt=new Date().toISOString();
   reservation.instructorSignature=validatedSignature;
   if(decision==='Approved')this.rememberSignature(data,authorization,identity,validatedSignature);
   reservation.status=decision==='Approved'?'Awaiting admin':'Rejected';
   if(decision==='Declined')reservation.reviewNote=note.trim();
   return {response:{id:reservation.id,status:reservation.status,instructorDecision:reservation.instructorDecision,instructorNote:reservation.instructorNote,instructorReviewedBy:reservation.instructorReviewedBy,instructorReviewedAt:reservation.instructorReviewedAt},reservation:{...reservation}};
  });
  const emailNotification=await sendBookingEmail(saved.reservation,decision==='Approved'?'instructor-approved':'instructor-declined');
  return {...saved.response,emailNotification};
 }
 createAdminKey(input:unknown){
  if(!input||typeof input!=='object'||Array.isArray(input))throw new BadRequestException('Invalid access key details.');
  const {name,key}=input as Record<string,unknown>;
  const role=(input as Record<string,unknown>).role??'admin';
  if(!['admin','instructor'].includes(String(role)))throw new BadRequestException('Choose an administrator or instructor role.');
  if(typeof name!=='string'||!name.trim()||name.trim().length>80)throw new BadRequestException('Enter a staff name of up to 80 characters.');
  const validatedKey=this.validateStaffPassword(key);
  const hash=this.keyHash(validatedKey);
  if(hash===this.keyHash(this.adminKey()))throw new ConflictException('This access key is already in use.');
  return this.storage.mutate(data=>{
   if(data.adminKeys.some(row=>row.hash===hash||this.instructorName(data,row).toLowerCase()===name.trim().toLowerCase()))throw new ConflictException('This admin name or key is already in use.');
   const row={id:randomUUID(),name:name.trim(),hash,role:String(role),encryptedKey:this.encryptAdminKey(validatedKey),createdAt:new Date().toISOString()};data.adminKeys.push(row);
   return {id:row.id,name:row.name,role:row.role,createdAt:row.createdAt};
  });
 }
 revokeAdminKey(id:string,callerRole:'admin'|'superadmin'='superadmin'){return this.storage.mutate(data=>{const row=data.adminKeys.find(row=>row.id===id);if(!row)throw new NotFoundException('Staff key not found.');if(callerRole!=='superadmin'&&row.role!=='instructor')throw new ForbiddenException('Administrators can revoke instructor keys only.');data.adminProfiles=data.adminProfiles.filter(profile=>profile.id!==this.staffProfileId(row.hash)&&profile.id!=='profile-'+row.hash);data.adminKeys=data.adminKeys.filter(entry=>entry.id!==id);return {success:true};});}
 userToken(token?:string){if(!token||!/^[-a-zA-Z0-9]{36}$/.test(token))throw new UnauthorizedException('User session is missing.');return token;}
 async userRecords(token?:string){const owner=this.userToken(token),data=await this.storage.read();return {reservations:data.reservations.filter(r=>this.ownsReservation(r,owner)).map(row=>this.publicReservation(row,data)),reports:data.reports.filter(r=>r.owner===owner),utilization:data.utilization.filter(r=>r.owner===owner)};}
 async schedule(){const data=await this.storage.read();return data.reservations.filter(row=>!['Cancelled','Rejected'].includes(this.reservationStatus(row)!)).map(row=>({id:row.id,facility:row.facility,date:row.date,start:row.start,end:row.end,status:this.reservationStatus(row)}));}
 createForUser(kind:'reservations'|'reports'|'utilization',input:unknown,token?:string){const owner=this.userToken(token);return this.create(kind,input,owner,kind!=='utilization');}
 cancelForUser(id:string,token?:string){const owner=this.userToken(token);return this.storage.mutate(data=>{const r=data.reservations.find(r=>r.id===id);if(!r)throw new NotFoundException('Reservation not found.');if(!this.ownsReservation(r,owner))throw new ForbiddenException('You can only cancel your own reservations.');if(['Rejected','Cancelled'].includes(this.reservationStatus(r)!))throw new BadRequestException('This request is already closed.');r.status='Cancelled';return {success:true};});}
 recoverReservation(input:unknown,token?:string){const owner=this.userToken(token);if(!input||typeof input!=='object'||Array.isArray(input))throw new BadRequestException('Enter a booking reference and private recovery code.');const {id,code}=input as Record<string,unknown>;if(typeof id!=='string'||typeof code!=='string'||!/^[0-9a-f-]{36}$/i.test(id)||!/^[0-9a-f]{32}$/i.test(code))throw new BadRequestException('Enter a valid booking reference and recovery code.');return this.storage.mutate(data=>{const row=data.reservations.find(reservation=>reservation.id===id);const hash=createHash('sha256').update(code.toLowerCase()).digest('hex');if(!row?.recoveryHash||!timingSafeEqual(Buffer.from(row.recoveryHash,'hex'),Buffer.from(hash,'hex')))throw new NotFoundException('Booking reference or recovery code not found.');let owners:string[];try{owners=JSON.parse(row.owners||'[]')}catch{owners=[]}if(!this.ownsReservation(row,owner)){owners.push(owner);row.owners=JSON.stringify(owners)}return this.publicReservation(row)});}

 async reviewReservation(id:string,input:unknown,authorization?:string){const identity=await this.adminIdentity(authorization);if(identity.role==='instructor')throw new ForbiddenException('Instructors cannot make final administrator decisions.');const saved=await this.storage.mutate(data=>{
  if(!input||typeof input!=='object')throw new BadRequestException('Invalid review.');
  const {action,note,signatureConfirmed,adminSignature,laboratoryEntries,skipInstructorReview}=input as Record<string,unknown>;
  const r=data.reservations.find(r=>r.id===id);if(!r)throw new NotFoundException('Reservation not found.');
  const stage=this.reservationStatus(r);
  const override=action==='Approved'&&stage==='Awaiting instructor'&&skipInstructorReview===true;
  if(skipInstructorReview===true&&!override)throw new ConflictException('The request review status changed. Refresh before approving.');
  if(!['Awaiting instructor','Awaiting admin','Approved','Reserved'].includes(stage!)||(action!=='Cancelled'&&stage!=='Awaiting admin'&&!override))throw new BadRequestException('Only instructor-endorsed requests or explicit administrator exceptions can receive a final decision.');
  if(!['Approved','Rejected','Cancelled'].includes(String(action)))throw new BadRequestException('Invalid decision.');
  if(typeof note!=='string'||note.length>1000||(['Rejected','Cancelled'].includes(String(action))&&!note.trim()))throw new BadRequestException('Provide a rejection reason or a valid review note.');
  if(override&&!note.trim())throw new BadRequestException('Explain why the instructor review is being waived.');
  if(action==='Approved'&&this.facilitiesFrom(data).find(f=>f.name===r.facility)?.status==='Unavailable')throw new ConflictException('This facility is currently unavailable.');
  if(action==='Approved'&&!override&&r.instructorDecision!=='Approved'&&r.requesterType!=='department')throw new BadRequestException('An instructor must endorse this request before final approval.');
  if(action==='Approved'&&signatureConfirmed!==true)throw new BadRequestException(override?'Confirm the administrator exception before approval.':'Confirm the instructor signature before approval.');
  if(action==='Approved'&&r.inventorySelection){
   let selected:{id:string;quantity:number}[];
   try{selected=JSON.parse(r.inventorySelection)}catch{throw new BadRequestException('The reservation equipment list is invalid. Edit it before approval.');}
   for(const pick of selected){
    const item=this.inventoryFrom(data).find(row=>row.id===pick.id&&row.status==='Available');
    if(!item)throw new ConflictException('A requested equipment item is unavailable. Edit the form before approval.');
    const reserved=data.reservations.filter(row=>row.id!==id&&!['Cancelled','Rejected'].includes(this.reservationStatus(row)!)&&row.date===r.date&&row.start!<r.end!&&row.end!>r.start!).reduce((total,row)=>{try{return total+(JSON.parse(row.inventorySelection||'[]') as {id:string;quantity:number}[]).filter(entry=>entry.id===pick.id).reduce((sum,entry)=>sum+entry.quantity,0)}catch{return total}},0);
    if(pick.quantity+reserved>Number(item.quantity))throw new ConflictException(`${item.name} has insufficient stock for this request. Edit the form before approval.`);
   }
  }
  const validatedSignature=action==='Approved'?this.validateSignature(adminSignature):'';
  const updated:Row={...r,status:String(action),reviewNote:note.trim(),reviewedAt:new Date().toISOString()};
  if(action==='Approved'){updated.adminSignature=validatedSignature;updated.adminReviewedBy=identity.adminName;updated.adminReviewedAt=updated.reviewedAt;updated.laboratoryEntries=this.validateLaboratoryEntries(laboratoryEntries,r);this.rememberSignature(data,authorization,identity,validatedSignature);if(override){updated.adminOverride='true';updated.adminOverrideReason=note.trim();}}
  else {delete updated.adminSignature;delete updated.adminReviewedBy;delete updated.adminReviewedAt;}
  data.reservations=data.reservations.map(x=>x.id===id?updated:x);return updated;
 });if(saved.status!=='Approved'&&saved.status!=='Rejected')return saved;
 // The endorsing instructor hears about the final decision too, at the email saved in their profile.
 const instructorEmail=saved.instructorDecision==='Approved'?await this.instructorEmail(saved.instructorKeyId):'';
 const events=saved.status==='Approved'?['admin-approved','staff-admin-approved'] as const:['admin-rejected','staff-admin-rejected'] as const;
 const emailNotificationPromise=sendBookingEmail(saved,events[0]);
 const instructorEmailNotificationPromise=instructorEmail&&instructorEmail.toLowerCase()!==String(saved.email||'').toLowerCase()?sendBookingEmail(saved,events[1],instructorEmail):Promise.resolve(undefined);
 const [emailNotification,instructorEmailNotification]=await Promise.all([emailNotificationPromise,instructorEmailNotificationPromise]);
 return {...saved,emailNotification,...(instructorEmailNotification?{instructorEmailNotification}:{})};}
 private async instructorEmail(keyId?:string){
  if(!keyId)return '';
  const data=await this.storage.read(),staff=data.adminKeys.find(row=>row.id===keyId&&row.role==='instructor');
  if(!staff)return '';
  const profile=data.adminProfiles.find(row=>row.id===this.staffProfileId(staff.hash!)||row.id==='profile-'+staff.hash);
  return String(profile?.email||'').trim();
 }
 private validateLaboratoryEntries(value:unknown,reservation:Row){
  let requestedQuantities:number[]=[];
  try{const selected=JSON.parse(reservation.inventorySelection||'[]');if(Array.isArray(selected)&&selected.length)requestedQuantities=selected.map(entry=>Number(entry.quantity));}catch{/* Legacy text-only equipment list. */}
  if(!requestedQuantities.length)requestedQuantities=String(reservation.equipment||'').split(/\r?\n/).filter(line=>line.trim()&&line.trim()!=='None').map(line=>Number(line.match(/^\s*(\d+)\s*\|/)?.[1]||0));
  if(value===undefined)value=requestedQuantities.map(()=>({released:'',remarks:'',returned:'',condition:''}));
  if(!Array.isArray(value)||value.length!==requestedQuantities.length||value.length>500)throw new BadRequestException('The laboratory table does not match the requested equipment. Reopen the form and try again.');
  const entries=value.map((entry:unknown,index:number)=>{
   if(!entry||typeof entry!=='object'||Array.isArray(entry))throw new BadRequestException('Enter valid laboratory table details.');
   const row=entry as Record<string,unknown>;
   const released=String(row.released??'').trim(),remarks=String(row.remarks??'').trim(),returned=String(row.returned??'').trim(),condition=String(row.condition??'').trim();
   if(released&&!/^[1-9]\d{0,5}$/.test(released))throw new BadRequestException(`Row ${index+1}: quantity released must be a positive whole number.`);
   if(released&&requestedQuantities[index]>0&&Number(released)>requestedQuantities[index])throw new BadRequestException(`Row ${index+1}: quantity released exceeds the requested quantity.`);
   if(remarks.length>120)throw new BadRequestException(`Row ${index+1}: remarks must be 120 characters or fewer.`);
   if(returned&&(!/^\d{4}-\d{2}-\d{2}$/.test(returned)||Number.isNaN(Date.parse(returned))||new Date(returned).toISOString().slice(0,10)!==returned))throw new BadRequestException(`Row ${index+1}: enter a valid return date.`);
   if(!['','Good order','Lost','Damaged'].includes(condition))throw new BadRequestException(`Row ${index+1}: choose a valid condition.`);
   return {released,remarks,returned,condition};
  });
  return JSON.stringify(entries);
 }
 updateReservationLaboratory(id:string,input:unknown){return this.storage.mutate(data=>{
  const reservation=data.reservations.find(row=>row.id===id);if(!reservation)throw new NotFoundException('Reservation not found.');
  if(!['Awaiting admin','Approved'].includes(this.reservationStatus(reservation)!))throw new BadRequestException('Laboratory details can only be edited during or after final review.');
  reservation.laboratoryEntries=this.validateLaboratoryEntries((input as {entries?:unknown})?.entries,reservation);
  reservation.updatedAt=new Date().toISOString();return reservation;
 });}
 async createAsInstructor(input:unknown,authorization?:string){
  const identity=await this.adminIdentity(authorization);
  if(identity.role!=='instructor')throw new ForbiddenException('Enter an instructor access key.');
  if(!input||typeof input!=='object'||Array.isArray(input))throw new BadRequestException('Invalid request.');
  const hash=this.keyHash((authorization||'').replace(/^Bearer /,'')),staff=(await this.storage.read()).adminKeys.find(row=>row.hash===hash&&row.role==='instructor');
  if(!staff)throw new UnauthorizedException('Instructor access has been revoked.');
  const signature=this.validateSignature((input as Record<string,unknown>).signature);
  // The instructor endorses their own booking by signing it, so it goes straight to the administrator.
  const saved=await this.create('reservations',{...input as object,requesterType:'instructor',instructorKeyId:staff.id,instructor:identity.adminName},undefined,true,{name:identity.adminName,signature});
  await this.storage.mutate(data=>{this.rememberSignature(data,authorization,identity,signature);});
  return saved;
 }
 async updateItemsAsInstructor(id:string,input:unknown,authorization?:string){
  const identity=await this.adminIdentity(authorization);
  if(identity.role!=='instructor')throw new ForbiddenException('Enter an instructor access key.');
  const saved=await this.updateReservationItems(id,input,{hash:this.keyHash((authorization||'').replace(/^Bearer /,'')),name:identity.adminName});
  return this.publicReservation(saved);
 }
 updateReservationItems(id:string,input:unknown,editor?:{hash:string;name:string}){return this.storage.mutate(data=>{
  const reservation=data.reservations.find(row=>row.id===id);if(!reservation)throw new NotFoundException('Reservation not found.');
  if(editor){
   // Instructors may adjust only their own requests, and only before they sign them.
   const instructor=data.adminKeys.find(row=>row.hash===editor.hash&&row.role==='instructor');
   if(!instructor||(reservation.instructorKeyId&&reservation.instructorKeyId!==instructor.id))throw new ForbiddenException('This request belongs to another instructor.');
   if(this.reservationStatus(reservation)!=='Awaiting instructor')throw new ConflictException('Items can only be changed while the request is awaiting your review.');
  }
  if(['Cancelled','Rejected'].includes(this.reservationStatus(reservation)!))throw new BadRequestException('Closed reservations cannot be edited.');
  const raw=(input as {items?:unknown})?.items;if(!Array.isArray(raw))throw new BadRequestException('Choose a valid equipment list.');
  if(raw.length>this.inventoryFrom(data).length)throw new BadRequestException('Too many equipment items were selected.');
  const seen=new Set<string>(),selection:{id:string;quantity:number;name:string}[]=[];
  for(const entry of raw){
   if(!entry||typeof entry!=='object'||Array.isArray(entry))throw new BadRequestException('Invalid equipment item.');
   const {id,quantity}=entry as {id?:unknown;quantity?:unknown};
   if(typeof id!=='string'||typeof quantity!=='number'||!Number.isSafeInteger(quantity)||quantity<1||seen.has(id))throw new BadRequestException('Choose each equipment item once with a positive whole-number quantity.');
   const item=this.inventoryFrom(data).find(row=>row.id===id&&row.status==='Available');
   if(!item)throw new ConflictException('A selected item is unavailable. Remove it or refresh the inventory.');
   const reserved=data.reservations.filter(row=>row.id!==reservation.id&&!['Cancelled','Rejected'].includes(this.reservationStatus(row)!)&&row.date===reservation.date&&row.start!<reservation.end!&&row.end!>reservation.start!).reduce((total,row)=>{try{return total+(JSON.parse(row.inventorySelection||'[]') as {id:string;quantity:number}[]).filter(pick=>pick.id===id).reduce((sum,pick)=>sum+pick.quantity,0)}catch{return total}},0);
   if(quantity+reserved>Number(item.quantity))throw new ConflictException(`${item.name} has only ${Math.max(0,Number(item.quantity)-reserved)} ${item.unit} available at that time.`);
   seen.add(id);selection.push({id,quantity,name:item.name});
  }
  const previous=reservation.inventorySelection||'';
  const next=JSON.stringify(selection);
  if(previous===next)return reservation;
  reservation.inventorySelection=next;
  reservation.equipment=selection.map(item=>`${item.quantity} | ${item.name}`).join('\n')||'None';
  reservation.updatedAt=new Date().toISOString();reservation.status=reservation.requesterType==='department'?'Awaiting admin':'Awaiting instructor';
  for(const field of ['instructorDecision','instructorNote','instructorReviewedBy','instructorReviewedAt','instructorSignature','reviewNote','reviewedAt','adminSignature','adminReviewedBy','adminReviewedAt','adminOverride','adminOverrideReason','laboratoryEntries'])delete reservation[field];
  if(editor){reservation.itemsEditedBy=editor.name;reservation.itemsEditedAt=reservation.updatedAt;}
  return reservation;
 });}
 resolveReport(id:string,input:unknown){return this.storage.mutate(data=>{const r=data.reports.find(r=>r.id===id);if(!r)throw new NotFoundException('Report not found.');const note=(input as {note?:unknown})?.note;if(typeof note!=='string'||!note.trim()||note.length>1000)throw new BadRequestException('Enter resolution details.');if(r.status==='Resolved')throw new BadRequestException('Report is already resolved.');const updated={...r,status:'Resolved',resolution:note.trim(),resolvedAt:new Date().toISOString()};data.reports=data.reports.map(x=>x.id===id?updated:x);return updated;});}

 private validateRecord(kind:'reservations'|'reports'|'utilization',input:unknown,data:Store,excludeId?:string,requireInstructor=false):Row{
  if(!input||typeof input!=='object'||Array.isArray(input))throw new BadRequestException('Invalid request.');
  let raw=input as Record<string,unknown>;const r:Row={};
  // Requester concern reports carry the acknowledgement form fields; older and admin-entered reports may not.
  const reportItems=kind==='reports'?this.reportItems(raw.reportItems,requireInstructor&&!excludeId):undefined;
  if(reportItems)raw={...raw,type:reportItems.every(item=>item.condition==='Lost')?'Loss':'Damage'};
  const closedEdit=excludeId&&data.reservations.some(x=>x.id===excludeId&&['Cancelled','Rejected'].includes(x.status!));
  const keys=['facility','name','date',...(kind==='reports'?['type','details']:['start','end','purpose']),...(kind==='utilization'?['attendees']:[]),...(kind==='reservations'?['subject',...(raw.requesterType==='department'?[]:['instructor']),'equipment']:[])];
  for(const k of keys){const v=raw[k];if(typeof v!=='string'||!v.trim()||v.length>(k==='equipment'?100000:k==='details'?2000:k==='purpose'?1000:100))throw new BadRequestException('Please provide a valid '+k+'.');r[k]=v.trim();}
  {
   if(raw.studentId!==undefined&&(typeof raw.studentId!=='string'||raw.studentId.length>40))throw new BadRequestException('ID number must be 40 characters or fewer.');
   r.studentId=typeof raw.studentId==='string'?raw.studentId.trim():'';
   if(typeof raw.email!=='string'||raw.email.trim().length>254||! /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw.email.trim()))throw new BadRequestException('Please enter a valid email address.');
   r.email=raw.email.trim();
   if(kind==='reservations'&&!/^[^\s@]+@cec\.edu\.ph$/i.test(r.email))throw new BadRequestException('Please use your @cec.edu.ph email address for bookings.');
   if(kind==='reservations'){if(raw.termsAccepted!==true)throw new BadRequestException('Please agree to the Terms and Conditions before booking.');r.termsAccepted='true';r.termsAcceptedAt=new Date().toISOString();r.termsVersion='hm-laboratory-2026-10-09';}
  }
  if(kind==='reservations'&&raw.requesterType==='department'){
   // Other offices (e.g. HR) name their department head instead of choosing an instructor account.
   const head=raw.departmentHead;if(typeof head!=='string'||!head.trim()||head.trim().length>80)throw new BadRequestException('Enter the full name of your department head.');r.departmentHead=head.trim();
   if(raw.department!==undefined&&raw.department!==''){if(typeof raw.department!=='string'||raw.department.trim().length>80)throw new BadRequestException('Office or department must be 80 characters or fewer.');r.department=raw.department.trim();}
   r.requesterType='department';r.instructor=r.departmentHead!;r.instructorKeyId='';
  }
  else if(kind==='reservations'){
   const selectedId=typeof raw.instructorKeyId==='string'?raw.instructorKeyId.trim():'';
   const selected=requireInstructor&&selectedId?data.adminKeys.find(row=>row.role==='instructor'&&row.id===selectedId):data.adminKeys.find(row=>row.role==='instructor'&&this.instructorName(data,row).toLowerCase()===r.instructor!.toLowerCase());
   if(requireInstructor&&!selected)throw new BadRequestException('Choose a listed instructor before sending this request.');
   if(selected)r.instructor=this.instructorName(data,selected);
   r.instructorKeyId=selected?.id||'';
  }
  if(!this.facilitiesFrom(data).some(f=>f.name===r.facility))throw new BadRequestException('Select a listed facility.');
  if(kind==='reservations'&&!closedEdit&&this.facilitiesFrom(data).find(f=>f.name===r.facility)?.status==='Unavailable')throw new ConflictException('This facility is currently unavailable. Please choose another space.');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(r.date!)||!Number.isFinite(Date.parse(r.date!))||new Date(r.date!).toISOString().slice(0,10)!==r.date)throw new BadRequestException('Invalid date.');
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Manila'}).format(new Date());
  const earliest = new Date(today+'T00:00:00Z'); earliest.setUTCDate(earliest.getUTCDate()+2);
  if(kind==='reservations'&&r.date!<earliest.toISOString().slice(0,10)&&(!excludeId||data.reservations.find(x=>x.id===excludeId)?.date!==r.date))throw new BadRequestException('Reservations must be made at least two days before the laboratory activity.');
  if(kind==='reports'&&r.date!>today)throw new BadRequestException('Incident date cannot be in the future.');
  if(kind==='utilization'&&r.date!>today)throw new BadRequestException('Utilization must describe a completed session.');
  if(kind!=='reports'){
   if(![r.start,r.end].every(t=>/^([01]\d|2[0-3]):[0-5]\d$/.test(t!))||r.end!<=r.start!)throw new BadRequestException('End time must be after start time.');
   if(kind==='reservations'){
    const now=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Manila',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date());
    if(r.date===today&&r.start!<=now)throw new BadRequestException('Choose a future start time.');
    if(!closedEdit&&data.reservations.some(x=>x.id!==excludeId&&!['Cancelled','Rejected'].includes(this.reservationStatus(x)!)&&x.facility===r.facility&&x.date===r.date&&x.start!<r.end!&&x.end!>r.start!))throw new ConflictException('This facility is already reserved during that time. Choose another time.');
   }
  }
  if(kind==='reports'&&!['Damage','Loss'].includes(r.type!))throw new BadRequestException('Invalid report type.');
  if(kind==='reports'){
   const complete=requireInstructor&&!excludeId;
   if(reportItems)r.reportItems=JSON.stringify(reportItems);
   for(const [k,max] of [['subject',80],['purpose',1000],['instructor',100]] as const){const v=raw[k];if(v===undefined||v===''){if(complete&&k!=='instructor')throw new BadRequestException('Please provide a valid '+k+'.');continue;}if(typeof v!=='string'||!v.trim()||v.length>max)throw new BadRequestException('Please provide a valid '+k+'.');r[k]=v.trim();}
   if(complete||raw.start!==undefined||raw.end!==undefined){if(![raw.start,raw.end].every(t=>typeof t==='string'&&/^([01]\d|2[0-3]):[0-5]\d$/.test(t))||(raw.end as string)<=(raw.start as string))throw new BadRequestException('End time must be after start time.');r.start=raw.start as string;r.end=raw.end as string;}
  }
  if(kind==='utilization'&&(!/^\d+$/.test(r.attendees!)||Number(r.attendees)<1||Number(r.attendees)>500))throw new BadRequestException('Participants must be between 1 and 500.');
  return r;
 }
 private reportItems(value:unknown,required:boolean){
  if(value===undefined||value===''){if(required)throw new BadRequestException('List at least one damaged or lost item.');return undefined;}
  let items:unknown=value;
  if(typeof value==='string'){try{items=JSON.parse(value);}catch{throw new BadRequestException('List valid damaged or lost items.');}}
  if(!Array.isArray(items)||!items.length||items.length>30)throw new BadRequestException('List between 1 and 30 damaged or lost items.');
  return items.map((item,index)=>{
   const {quantity,description,condition}=(item&&typeof item==='object'?item:{}) as Record<string,unknown>;
   const count=typeof quantity==='string'&&/^\d+$/.test(quantity.trim())?Number(quantity):quantity;
   if(!Number.isSafeInteger(count)||(count as number)<1||(count as number)>999)throw new BadRequestException(`Item ${index+1}: quantity must be between 1 and 999.`);
   if(typeof description!=='string'||!description.trim()||description.trim().length>200)throw new BadRequestException(`Item ${index+1}: describe the item in 200 characters or fewer.`);
   if(!['Broke','Lost','Damaged'].includes(condition as string))throw new BadRequestException(`Item ${index+1}: choose Broke, Lost or Damaged.`);
   return {quantity:count as number,description:description.trim(),condition:condition as string};
  });
 }
 async create(kind:'reservations'|'reports'|'utilization',input:unknown,owner?:string,requireInstructor=false,endorsement?:{name:string;signature:string}){const saved=await this.storage.mutate(data=>{
  const r=this.validateRecord(kind,input,data,undefined,requireInstructor);
  if(kind==='reservations'&&(owner||endorsement)){
   const raw=(input as Record<string,unknown>).inventoryItems;
   if(!Array.isArray(raw))throw new BadRequestException('Choose listed inventory items.');
   const selected=new Set<string>(),lines:string[]=[],selection:{id:string;quantity:number;name:string}[]=[];
   for(const entry of raw){
    if(!entry||typeof entry!=='object'||Array.isArray(entry))throw new BadRequestException('Invalid equipment selection.');
    const item=entry as Record<string,unknown>,id=item.id,quantity=Number(item.quantity);
    if(typeof id!=='string'||!Number.isSafeInteger(quantity)||quantity<1||selected.has(id))throw new BadRequestException('Choose each equipment item once with a valid quantity.');
    const available=this.inventoryFrom(data).find(row=>row.id===id&&row.status==='Available');
    if(!available)throw new BadRequestException('An equipment item is no longer available. Please refresh the list.');
    const reserved=data.reservations.filter(row=>!['Cancelled','Rejected'].includes(this.reservationStatus(row)!)&&row.date===r.date&&row.start!<r.end!&&row.end!>r.start!).reduce((total,row)=>{try{return total+(JSON.parse(row.inventorySelection||'[]') as {id:string;quantity:number}[]).filter(pick=>pick.id===id).reduce((sum,pick)=>sum+pick.quantity,0)}catch{return total}},0);
    if(quantity+reserved>Number(available.quantity))throw new ConflictException(`${available.name} has only ${Math.max(0,Number(available.quantity)-reserved)} ${available.unit} available at that time.`);
    selected.add(id);selection.push({id,quantity,name:available.name});lines.push(`${quantity} | ${available.name}`);
   }
   r.equipment=lines.join('\n')||'None';r.inventorySelection=JSON.stringify(selection);
  }
  r.id=randomUUID();r.createdAt=new Date().toISOString();if(owner)r.owner=owner;if(kind==='reservations')r.status=r.requesterType==='department'?'Awaiting admin':'Awaiting instructor';
  if(kind==='reservations'&&endorsement){r.requesterType='instructor';r.instructorDecision='Approved';r.instructorNote='';r.instructorReviewedBy=endorsement.name;r.instructorReviewedAt=r.createdAt;r.instructorSignature=endorsement.signature;r.status='Awaiting admin';}
  if(kind==='reports')r.status='Open';const recoveryCode=kind==='reservations'&&owner?randomBytes(16).toString('hex'):undefined;if(recoveryCode)r.recoveryHash=createHash('sha256').update(recoveryCode).digest('hex');data[kind].push(r);return {...this.publicReservation(r),...(recoveryCode?{recoveryCode}:{})};
 });if(kind!=='reservations')return saved;const emailNotification=await sendBookingEmail(saved,'booking-submitted');return {...saved,emailNotification};}
 private recordKind(kind:string):'reservations'|'reports'|'utilization'{if(!['reservations','reports','utilization'].includes(kind))throw new BadRequestException('Invalid record type.');return kind as 'reservations'|'reports'|'utilization';}
 adminCreate(kind:string,input:unknown){const type=this.recordKind(kind);return this.create(type,input,undefined,type==='reservations');}
 adminUpdate(kind:string,id:string,input:unknown){const type=this.recordKind(kind);return this.storage.mutate(data=>{const old=data[type].find(r=>r.id===id);if(!old)throw new NotFoundException('Record not found.');if(!input||typeof input!=='object'||Array.isArray(input))throw new BadRequestException('Invalid record.');const current=type==='reservations'?this.publicReservation(old,data):old;const r=this.validateRecord(type,{...current,...input as object,termsAccepted:old.termsAccepted==='true'},data,id);const updated:Row={...old,...r,updatedAt:new Date().toISOString()};if(type==='reservations'){
   updated.termsAcceptedAt=old.termsAcceptedAt!;updated.termsVersion=old.termsVersion!;
   const signedFields=['facility','name','email','studentId','date','start','end','purpose','subject','instructor','equipment'];
   if((old.instructorDecision==='Approved'||old.adminOverride==='true'||old.status==='Approved')&&signedFields.some(field=>current[field]!==updated[field])){
    updated.status='Awaiting instructor';
    for(const field of ['instructorDecision','instructorNote','instructorReviewedBy','instructorReviewedAt','instructorSignature','reviewNote','reviewedAt','adminSignature','adminReviewedBy','adminReviewedAt','adminOverride','adminOverrideReason','laboratoryEntries'])delete updated[field];
   }
   if(old.equipment!==updated.equipment)delete updated.inventorySelection;
  }data[type]=data[type].map(row=>row.id===id?updated:row);return updated;});}
 adminDelete(kind:string,id:string){const type=this.recordKind(kind);return this.storage.mutate(data=>{if(!data[type].some(r=>r.id===id))throw new NotFoundException('Record not found.');data[type]=data[type].filter(r=>r.id!==id);return {success:true};});}
 createFacility(input:unknown){return this.storage.mutate(data=>{const fields=this.validateFacility(input);if(this.facilitiesFrom(data).some(f=>f.name.toLowerCase()===fields.name!.toLowerCase()))throw new ConflictException('A facility with this name already exists.');const row={...fields,id:randomUUID(),createdAt:new Date().toISOString()};data.facilities.push(row);return row;});}
 private validateFacility(input:unknown):Row{if(!input||typeof input!=='object'||Array.isArray(input))throw new BadRequestException('Invalid facility.');const raw=input as Record<string,unknown>,row:Row={};for(const [key,max] of [['name',100],['category',100],['description',1000]] as const){if(typeof raw[key]!=='string'||!raw[key].trim()||raw[key].length>max)throw new BadRequestException('Provide a valid facility '+key+'.');row[key]=raw[key].trim();}if(!['Available','Unavailable'].includes(String(raw.status)))throw new BadRequestException('Choose a valid availability status.');row.status=String(raw.status);if(typeof raw.reason!=='string'||raw.reason.length>500||(row.status==='Unavailable'&&!raw.reason.trim()))throw new BadRequestException('Provide a reason when unavailable.');row.reason=raw.reason.trim();if(raw.photo!==undefined){if(typeof raw.photo!=='string'||raw.photo.length>220000||(raw.photo!==''&&!/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(raw.photo)))throw new BadRequestException('Provide a valid JPEG facility photo under 165 KB.');row.photo=raw.photo;}return row;}
 deleteFacility(id:string){return this.storage.mutate(data=>{const facility=this.facilitiesFrom(data).find(f=>f.id===id);if(!facility)throw new NotFoundException('Facility not found.');if([...data.reservations,...data.reports,...data.utilization].some(r=>r.facility===facility.name))throw new ConflictException('This facility has existing records. Mark it unavailable instead.');data.facilities=data.facilities.filter(f=>f.id!==id);if(facilityCatalog.some(f=>f.id===id))data.facilities.push({...facility,deleted:'true'});return {success:true};});}
 cancel(id:string){return this.storage.mutate(data=>{const r=data.reservations.find(r=>r.id===id);if(!r)throw new NotFoundException('Reservation not found.');r.status='Cancelled';return {success:true};});}
}
