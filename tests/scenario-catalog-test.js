'use strict'
const fs=require('fs'),vm=require('vm'),assert=require('assert')
const {defaults,createRegistry}=require('../receiver/scenario-registry')
const load=require('../receiver/experiment-scenarios')
const catalog={catalogVersion:1,scenarioSet:'experiment',scenarioSha256:'a'.repeat(64),
  profiles:createRegistry(require('../experiments/network-validation/profiles.json')).list()}
assert.equal(catalog.profiles[1].periodSeconds,330)
assert.equal(catalog.profiles[1].label,'Capacity drop and recovery')
assert.deepEqual(catalog.profiles[1].stages.map(s=>s.untilSeconds),[60,120,330])
assert.notEqual(defaults.list()[1].label,catalog.profiles[1].label)
const copy=defaults.list();copy[0].stages[0].fraction=.1
assert.equal(defaults.get(0).stages[0].fraction,1,'Catalog mutation changed the simulator')
const conn={},foreign={};let mutated=0
const context=vm.createContext({functions:{},checkAuth:async()=>1,
 tokens:{owner:{conn,streams:[10]},other:{conn:foreign,streams:[11]}},apps:{},target:{10:{},11:{}},
 receiverScenarioCatalog:catalog,receiverLinks:{stop(){mutated++},configure(){mutated++},supportsProfile:defaults.has}})
const code=fs.readFileSync(require.resolve('../corelink.js'),'utf8')
const start=code.indexOf('  functions.receiverLink = {'),end=code.indexOf('\n  const relayReceiverFeedback',start)
vm.runInContext(code.slice(start,end),context)
;(async()=>{
 const describe={token:'owner',receiverID:10,version:1,describe:true}
 const result=await context.functions.receiverLink.process(describe,'127.0.0.1',conn)
 assert.equal(result.statusCode,0);assert.equal(result.profiles[1].label,'Capacity drop and recovery');assert.equal(mutated,0)
 assert.equal((await context.functions.receiverLink.process({...describe,receiverID:11},'',conn)).statusCode,1)
 assert.equal((await context.functions.receiverLink.process(describe,'',foreign)).statusCode,1)
 assert.equal((await context.functions.receiverLink.process({...describe,version:99},'',conn)).statusCode,1)
 // The read-only probe omits enabled: the old handler rejects it before stop.
 assert.equal(typeof describe.enabled,'undefined')
 assert.equal(mutated,0)
 const modern=context.functions.receiverLink
 vm.runInContext(fs.readFileSync(require.resolve('./fixtures/receiver-link-before-catalog.js'),'utf8'),context)
 assert.equal((await context.functions.receiverLink.process(describe,'',conn)).statusCode,1)
 assert.equal(mutated,0,'Read-only discovery changed legacy link state')
 context.functions.receiverLink=modern
 assert.equal((await context.functions.receiverLink.process({token:'owner',receiverID:10,version:1,enabled:false},'',conn)).statusCode,0)
 assert.equal(mutated,1)
 console.log('PASS actual read-only catalog handler, route ownership, accurate thesis stages and unchanged simulator state')
})().catch(e=>{console.error(e);process.exitCode=1})
