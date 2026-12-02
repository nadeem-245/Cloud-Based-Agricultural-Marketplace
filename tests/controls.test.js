const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const os=require('node:os');const path=require('node:path');const {createApp}=require('../server');
test('cancellation requires a reason and restores stock exactly once',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'harvest-controls-')),app=createApp({dataDir:dir});t.after(()=>{app.db.close();fs.rmSync(dir,{recursive:true,force:true});});
 app.put('users','buyer',{role:'buyer',disabled:false});app.put('products','tomato',{stock:5});app.put('orders','order',{buyerId:'buyer',farmerId:'farmer',status:'Pending',items:[{productId:'tomato',quantity:3}]});
 for(const reason of [undefined,'   ','x'.repeat(501)]){assert.throws(()=>app.dispatch('buyer','orderStatus',{id:'order',status:'Cancelled',reason}));assert.equal(app.get('products','tomato').stock,5);assert.equal(app.get('orders','order').status,'Pending');}
 app.dispatch('buyer','orderStatus',{id:'order',status:'Cancelled',reason:'Pickup plans changed'});assert.equal(app.get('orders','order').cancellationReason,'Pickup plans changed');assert.equal(app.get('products','tomato').stock,8);assert.throws(()=>app.dispatch('buyer','orderStatus',{id:'order',status:'Cancelled',reason:'Again'}));assert.equal(app.get('products','tomato').stock,8);
});
test('admin price limits protect saves, aliases, linked items and checkout',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'harvest-prices-')),app=createApp({dataDir:dir});t.after(()=>{app.db.close();fs.rmSync(dir,{recursive:true,force:true});});
 app.put('users','admin',{role:'admin',disabled:false});app.put('users','farmer',{role:'farmer',approved:true,disabled:false,name:'Farmer'});app.put('users','buyer',{role:'buyer',disabled:false});
 const rule={catalogueId:'tomato',name:'Tomato',aliases:['tomatoes'],maxPrice:50,active:true};assert.throws(()=>app.dispatch('farmer','savePriceRule',rule));const {id}=app.dispatch('admin','savePriceRule',rule);
 const p={catalogueId:'tomato',name:'Vine-ripened TOMATOES',category:'Vegetables',price:51,stock:10,description:'Fresh',location:'Mysuru',available:true};assert.throws(()=>app.dispatch('farmer','saveProduct',p),/maximum ₹50/);const saved=app.dispatch('farmer','saveProduct',{...p,price:50,priceRuleId:id});assert.throws(()=>app.dispatch('farmer','saveProduct',{...p,id:saved.id,name:'Renamed harvest',priceRuleId:''}),/maximum ₹50/);
 app.dispatch('admin','savePriceRule',{...rule,id,maxPrice:40});assert.throws(()=>app.dispatch('buyer','order',{items:[{id:saved.id,quantity:1}],pickupDate:new Date(Date.now()+2*86400000).toISOString().slice(0,10),requestId:'price-checkout-1234'}),/maximum ₹40/);assert.equal(app.get('products',saved.id).stock,10);
 app.dispatch('admin','savePriceRule',{...rule,id,active:false});assert.doesNotThrow(()=>app.dispatch('farmer','saveProduct',{...p,id:saved.id,price:60}));
});
