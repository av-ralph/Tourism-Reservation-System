import type {Row} from './record-store.js';
import nodemailer from 'nodemailer';
import {createBookingEmail, type BookingEmailEvent} from './booking-email-template.js';

export type BookingEmailStatus='sent'|'not_configured'|'failed';
export type {BookingEmailEvent};

function setting(name:string,stripWhitespace=false){
 let value=process.env[name]?.trim()||'';
 if((value.startsWith('"')&&value.endsWith('"'))||(value.startsWith("'")&&value.endsWith("'")))value=value.slice(1,-1).trim();
 return stripWhitespace?value.replace(/\s+/g,''):value;
}

export async function sendBookingEmail(row:Row,event:BookingEmailEvent,to:string=row.email||''):Promise<BookingEmailStatus>{
 const from=setting('GMAIL_SMTP_USER'),password=setting('GMAIL_SMTP_APP_PASSWORD',true);
 if(!from||!password)return 'not_configured';
 if(!to||!row.id)return 'failed';
 try{
  const transport=nodemailer.createTransport({host:'smtp.gmail.com',port:465,secure:true,auth:{user:from,pass:password},connectionTimeout:15000,greetingTimeout:15000,socketTimeout:15000});
  try{await transport.sendMail({from:`Cristal e-College HM Laboratory <${from}>`,to,...createBookingEmail(row,event)});}
  finally{transport.close();}
  return 'sent';
 }catch(error){
  const code=typeof error==='object'&&error&&'code' in error?String(error.code):'';
  console.error(`Booking email delivery failed (${event})${code?` [${code}]`:''}:`,error instanceof Error?error.message:'unknown error');
  return 'failed';
 }
}
