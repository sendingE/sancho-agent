// Verify the synthetic native-drag fixture before/after its creating GUI exits.
// A controlled receiving copy verifies that cleanup preserves the destination bytes.
import {readFile,readdir,writeFile,copyFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {ClipStore} from '../dist/context/clip-store.js';
import {StorageMaintenance} from '../dist/storage/maintenance.js';
const phase=process.argv[2];assert.ok(['before','after'].includes(phase));
const output='build/qa/drag-retention';
const fixture=JSON.parse(await readFile('build/qa/context-file-drag/native-fixture.json','utf8')),home=join(fixture.root,'home');
const expected=await readFile(fixture.expectedPng),clipStore=new ClipStore(home),clip=await clipStore.get(fixture.imageId);
const original=async()=>{const url=await clipStore.imageUrl(clip.image);return Buffer.from(url.slice(url.indexOf(',')+1),'base64');};
const alive=pid=>{try{process.kill(pid,0);return true;}catch(error){if(error.code==='ESRCH')return false;throw error;}};
const verifyOriginal=async()=>assert.deepEqual(await original(),expected);
if(phase==='before'){
  const owners=join(home,'storage','temporary-owners');let selected;
  for(const name of await readdir(owners)){const owner=JSON.parse(await readFile(join(owners,name),'utf8'));if(owner.kind==='drag'&&owner.file?.name==='Finder验收.png'){selected={owner,ownerPath:join(owners,name)};break;}}
  assert.ok(selected);assert.ok(alive(selected.owner.pid));await verifyOriginal();
  const intermediate=join(selected.owner.path,selected.owner.file.name);assert.deepEqual(await readFile(intermediate),expected);
  const controlledCopy=join(fixture.root,'retention-control-copy.png');await copyFile(intermediate,controlledCopy);
  const usedAt=Date.parse(selected.owner.lastUsedAt);
  for(const offset of [24*3600000-1,25*3600000]){
    const maintenance=new StorageMaintenance(home,{now:()=>usedAt+offset}),preview=await maintenance.preview(),item=preview.items.find(item=>item.path===selected.owner.path);
    assert.ok(item);assert.equal(item.eligible,false);const result=await maintenance.clean({...preview,items:[item]});assert.equal(result.removed.length,0);
  }
  const receipt={fixture,home,owner:selected.owner,ownerPath:selected.ownerPath,intermediate,controlledCopy,hash:createHash('sha256').update(expected).digest('hex'),bytes:expected.length,
    checks:['Context Tray original and actual intermediate match original bytes','fresh intermediate survives cleanup','expired intermediate remains while actual creating GUI is alive'],
    actualFinderCopy:'Finder destination outside the scope of this comparison',scope:'Native source, registered ownership and live creator; simulated cleanup clock and controlled receiving copy'};
  await writeFile(join(output,'native-before.json'),JSON.stringify(receipt,null,2)+'\n');console.log(JSON.stringify(receipt.checks));
}else{
  const before=JSON.parse(await readFile(join(output,'native-before.json'),'utf8'));assert.equal(alive(before.owner.pid),false);
  const usedAt=Date.parse(before.owner.lastUsedAt);
  const freshMaintenance=new StorageMaintenance(home,{now:()=>usedAt+24*3600000-1}),fresh=await freshMaintenance.preview(),freshItem=fresh.items.find(item=>item.path===before.owner.path);
  assert.ok(freshItem);assert.equal(freshItem.eligible,false);assert.equal((await freshMaintenance.clean({...fresh,items:[freshItem]})).removed.length,0);
  const expiredMaintenance=new StorageMaintenance(home,{now:()=>usedAt+24*3600000}),expired=await expiredMaintenance.preview(),item=expired.items.find(item=>item.path===before.owner.path);
  assert.ok(item);assert.equal(item.eligible,true);const result=await expiredMaintenance.clean({...expired,items:[item]});assert.deepEqual(result.failed,[]);assert.ok(result.removed.some(item=>item.path===before.intermediate));
  await assert.rejects(readFile(before.intermediate),{code:'ENOENT'});await verifyOriginal();assert.deepEqual(await readFile(before.controlledCopy),expected);
  const receipt={checks:[...before.checks,'actual creating GUI has exited','fresh intermediate remains after creator exit','at 24h next successful cleanup removes only registered intermediate','Context Tray original and controlled receiving copy remain byte-identical'],bytes:expected.length,hash:before.hash,clock:'simulated lastUsedAt+24h; did not wait 24 wall-clock hours',actualFinderCopy:before.actualFinderCopy,scope:'Native-created intermediate, actual creator exit and controlled receiving copy',cleanup:result};
  await writeFile(join(output,'native-results.json'),JSON.stringify(receipt,null,2)+'\n');console.log(JSON.stringify(receipt,null,2));
}
