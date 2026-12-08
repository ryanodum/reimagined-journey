import { minor } from '../components/quotes/model.ts';
export type Column = {header:string;field:string};
const normalize=(s:string)=>s.toLowerCase().replace(/[^a-z0-9]/g,'');
const aliases:Record<string,string>={name:'displayName',clientname:'displayName',customername:'displayName',fullname:'displayName',
  firstname:'firstName',lastname:'lastName',companyname:'companyName',company:'companyName',emailaddress:'email',email1:'email',phone1:'phone',
  phonenumber:'phone',mobilenumber:'phone',mobilephone:'phone',street:'addressLine',streetaddress:'addressLine',address:'addressLine',
  state:'region',province:'region',zip:'postalCode',zipcode:'postalCode',country:'countryCode',balance:'openingBalance',openingbalance:'openingBalance',
  balanceowed:'openingBalance',accountbalance:'openingBalance'};
const presets:Record<string,Record<string,string>>={
  jobber:{billingstreet1:'addressLine',billingcity:'city',billingprovince:'region',billingzipcode:'postalCode',billingcountry:'countryCode',
    propertystreet1:'addressLine',propertycity:'city',propertyprovince:'region',propertystate:'region',propertyzipcode:'postalCode',propertycountry:'countryCode',
    clientfirstname:'firstName',clientlastname:'lastName',clientcompanyname:'companyName',mainphone:'phone',mainemail:'email'},
  housecall:{address1:'addressLine',serviceaddress:'addressLine',servicecity:'city',servicestate:'region',servicezip:'postalCode',mobile:'phone',customeremail:'email',customerphone:'phone'},
};
export function mapColumns(headers:string[], fields:string[], preset:string):Column[] {
  const keys=Object.fromEntries(fields.map(f=>[normalize(f),f]));
  const mapped=headers.map(header=>({header,field:presets[preset]?.[normalize(header)] ?? keys[normalize(header)] ?? aliases[normalize(header)] ?? ''}));
  if(preset==='jobber') {
    const serviceFields=new Set(mapped.filter(col=>normalize(col.header).startsWith('property')).map(col=>col.field));
    for(const col of mapped) if(normalize(col.header).startsWith('billing') && serviceFields.has(col.field)) col.field='';
  }
  return mapped;
}
export function clientRows(table:string[][], mapping:Column[], currency:string) {
  const [headers=[],...data]=table;
  return data.map((values,index)=>{
    const errors:string[]=[], row:Record<string,string>={};
    if(values.length!==headers.length)errors.push('Column count differs from header.');
    for(const col of mapping){
      const value=values[headers.indexOf(col.header)] || '';
      if(!col.field || !value)continue;
      if(row[col.field]) errors.push('Map only one column to '+col.field+'.');
      row[col.field]=value;
    }
    if(row.encoding==='spreadsheet-safe-v1') {
      for(const [field,value] of Object.entries(row)) if(value.startsWith("'") && /^(?:\s*[=+@-]|['\t\r\n])/.test(value.slice(1))) row[field]=value.slice(1);
      delete row.encoding;
    }
    row.displayName ||= [row.firstName,row.lastName].filter(Boolean).join(' ') || row.companyName || '';
    if(!row.kind && row.companyName && row.displayName===row.companyName)row.kind='company';
    delete row.firstName;delete row.lastName;delete row.companyName;
    if(!row.displayName) errors.push('Missing customer name.');
    if(row.kind && !['person','company'].includes(row.kind)) errors.push('Invalid customer kind.');
    if(row.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email))errors.push('Invalid email.');
    if(row.phone && !/^(?:\+[1-9]\d{6,14}|\d{7,15})$/.test(row.phone.replace(/[\s().-]/g,'')))errors.push('Invalid phone number.');
    if(row.countryCode) {
      const countries:Record<string,string>={unitedstates:'US',unitedstatesofamerica:'US',usa:'US',canada:'CA',unitedkingdom:'GB',australia:'AU'};
      row.countryCode=countries[normalize(row.countryCode)] || row.countryCode.toUpperCase();
    }
    if(row.openingBalance) {
      const amount = row.openingBalance.trim();
      try {
        if (!currency || !/^-?\$?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(amount)) throw Error();
        row.openingBalanceMinor = minor(amount.replace(/[$,]/g, ''), currency);
      } catch {
        errors.push('Invalid opening balance. Use a decimal point and group thousands in threes.');
      }
      delete row.openingBalance;
    }
    if(row.openingBalanceMinor && !/^-?\d{1,16}$/.test(row.openingBalanceMinor)) errors.push('Invalid minor-unit amount.');
    if(row.addressLine && (!row.city || !/^[a-z]{2}$/i.test(row.countryCode||'')))errors.push('Service address needs city and two-letter country code.');
    for(const field of ['contacts','properties','customFields']) if(row[field])try{
      const list=JSON.parse(row[field]);
      if(!Array.isArray(list) || list.some(value=>!value || typeof value!=='object' || Array.isArray(value))) errors.push(field+' must contain a list of records.');
    }catch{errors.push('Invalid JSON in '+field+'.');}
    if(row.tags?.startsWith('['))try{
      const tags=JSON.parse(row.tags);
      if(!Array.isArray(tags) || tags.some(t=>typeof t!=='string' || !t.trim() || t.length>100))errors.push('Invalid tags.');
    }catch{errors.push('Invalid tags.');}
    return {number:index+2,row,values,errors};
  });
}
