const items=require('./dist/catalogue.json');
const normal=s=>String(s||'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
function infer(name){const matches=items.filter(i=>[i.name,...i.aliases].some(n=>(' '+normal(name)+' ').includes(' '+normal(n)+' ')));return matches.length===1?matches[0]:null;}
function stockState(p){return p.stock===0?'sold-out':p.stock<=(p.lowStockThreshold??10)?'low':'healthy';}
module.exports={items,infer,stockState};
