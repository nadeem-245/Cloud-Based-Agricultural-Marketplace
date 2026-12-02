const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const os=require('node:os');const path=require('node:path');const {createApp}=require('../server');const C=require('../catalogue');
test('catalogue matches known legacy names without guessing ambiguous ones',()=>{assert.equal(C.infer('Fresh green chillies').id,'chilli');assert.equal(C.infer('chilly').id,'chilli');assert.equal(C.infer('Sona Masoori rice').id,'rice');assert.equal(C.infer('Tomato and potato mix'),null);assert.equal(C.infer('Mystery crop'),null);});
test('catalogue selection controls category and price independent of title; low-stock alerts deduplicate and rearm',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'harvest-catalogue-'));const app=createApp({dataDir:dir});t.after(()=>{app.db.close();fs.rmSync(dir,{recursive:true,force:true});});
 app.put('users','f',{role:'farmer',approved:true,disabled:false,name:'Farm'});app.put('users','b',{role:'buyer',disabled:false,name:'Buyer'});app.put('users','a',{role:'admin',disabled:false});
 const product={catalogueId:'tomato',name:'My special harvest',category:'Fruits',price:40,stock:12,lowStockThreshold:10,description:'Fresh',location:'Mysuru',available:true};
 assert.throws(()=>app.dispatch('f','saveProduct',{...product,catalogueId:'unknown'}));assert.throws(()=>app.dispatch('f','saveProduct',{...product,lowStockThreshold:-1}));
 app.dispatch('a','savePriceRule',{catalogueId:'tomato',maxPrice:45,active:true,aliases:[]});assert.throws(()=>app.dispatch('f','saveProduct',{...product,price:46}),/maximum ₹45/);
 const {id}=app.dispatch('f','saveProduct',product);assert.equal(app.get('products',id).category,'Vegetables');assert.equal(app.get('products',id).catalogueName,'Tomato');assert.throws(()=>app.dispatch('f','saveProduct',{...product,id,catalogueId:'rice'}),/cannot be changed/);
 const order=q=>app.dispatch('b','order',{items:[{id,quantity:q}],pickupDate:new Date(Date.now()+2*86400000).toISOString().slice(0,10),requestId:require('node:crypto').randomUUID()});
 const alerts=()=>app.list('notifications').filter(n=>n.productId===id);
 const first=order(2);assert.equal(alerts().length,1);assert.match(alerts()[0].message,/Low stock/);order(1);assert.equal(alerts().length,1);order(9);assert.equal(alerts().length,2);assert.match(alerts()[1].message,/sold out/);
 assert.throws(()=>order(1),/insufficient stock/);
 app.dispatch('f','saveProduct',{...product,id,stock:20});assert.equal(C.stockState(app.get('products',id)),'healthy');order(10);assert.equal(alerts().length,3);
 app.dispatch('b','orderStatus',{id:first.orderIds[0],status:'Cancelled',reason:'Plans changed'});assert.equal(app.get('products',id).stock,12);assert.equal(C.stockState(app.get('products',id)),'healthy');
});
