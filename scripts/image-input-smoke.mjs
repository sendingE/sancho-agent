// Exercise the image decoder from the actual installed/package module tree.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const base=resolve(process.argv[2]??'.'),require=createRequire(join(base,'package.json'));
const sharp=require('sharp');
const {ClipStore}=await import(pathToFileURL(join(base,'dist/context/clip-store.js')).href);
const {imagePolicyForModel}=await import(pathToFileURL(join(base,'dist/context/image-policy.js')).href);
const root=await mkdtemp(join(tmpdir(),'sancho-packaged-image-'));
try{
 const notices=join(base,'dist/third-party'),manifest=JSON.parse(await readFile(join(notices,'image-runtime.json'),'utf8'));
 assert.equal(manifest.sharp,sharp.versions.sharp);
 assert.match(await readFile(join(notices,'sharp-LICENSE.txt'),'utf8'),/Apache License/);
 assert.match(await readFile(join(notices,'LGPL-3.0.txt'),'utf8'),/GNU LESSER GENERAL PUBLIC LICENSE/);
 assert.match(await readFile(join(notices,'GPL-3.0.txt'),'utf8'),/GNU GENERAL PUBLIC LICENSE/);
 if(process.platform==='darwin')assert.ok(manifest.native.some(item=>item.name===`@img/sharp-libvips-darwin-${process.arch}`));
 for(const item of manifest.native){const prefix=item.name.slice('@img/'.length);const versions=JSON.parse(await readFile(join(notices,prefix+'-versions.json'),'utf8'));assert.equal(versions.vips,sharp.versions.vips);assert.match(await readFile(join(notices,prefix+'-notices.md'),'utf8'),/Licensing/);}
 const pixels=await sharp({create:{width:2048,height:2048,channels:4,background:{r:21,g:98,b:183,alpha:0.5}}}).png().toBuffer();
 const store=new ClipStore(root),clip=await store.save({kind:'image',title:'synthetic.png',base64:pixels.toString('base64')});
 const prepared=await store.prepareForModel(clip.image,imagePolicyForModel('gpt-5.6-sol'));
 const metadata=await sharp(Buffer.from(prepared.url.split(',')[1],'base64')).metadata();
 assert.equal(metadata.width,1600);assert.equal(metadata.height,1600);assert.equal(metadata.hasAlpha,true);
 assert.deepEqual(await readFile(join(root,'context-tray','assets',clip.image.assetId+'.bin')),pixels);
 console.log('Image input smoke passed: package decoder, bounded pixels, alpha, preserved original and dependency notices.');
}finally{await rm(root,{recursive:true,force:true});}
