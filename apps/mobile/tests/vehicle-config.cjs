// Run from any directory after pnpm install. Checks the normal Expo autolinker and config plugin.
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const {spawnSync}=require('node:child_process');
const app=path.resolve(__dirname,'..');
const expo=path.dirname(require.resolve('expo/package.json',{paths:[app]}));
function run(script,args){
 const p=spawnSync(process.execPath,[script,...args],{cwd:app,env:{...process.env,EXPO_NO_TELEMETRY:'1'},encoding:'utf8',maxBuffer:8*1024*1024});
 assert.equal(p.status,0,p.stderr);return JSON.parse(p.stdout);
}
const config=run(path.join(expo,'bin/cli'),['config','--type','introspect','--json']);
const ios=config._internal.modResults.ios;
assert.equal(ios.entitlements['com.apple.developer.carplay-driving-task'],true);
assert.equal(ios.entitlements['com.apple.developer.proximity-reader.payment.acceptance'],true);
const scenes=ios.infoPlist.UIApplicationSceneManifest.UISceneConfigurations;
assert(scenes.UIWindowSceneSessionRoleApplication[0].UISceneDelegateClassName);
assert.equal(scenes.CPTemplateApplicationSceneSessionRoleApplication[0].UISceneDelegateClassName,'FieldworkCarScene');
const pkg=require.resolve('expo-modules-autolinking/package.json',{paths:[expo]});
const binary=path.join(path.dirname(pkg),require(pkg).bin['expo-modules-autolinking']);
for(const os of ['android','apple']){
 const linked=run(binary,['resolve','--platform',os,'--json']).modules.find(m=>m.packageName==='fieldwork-vehicle');
 assert(linked,'Vehicle module must be autolinked for '+os);
 if(os==='android'){
  assert(linked.projects[0].modules.some(m=>m.classifier==='com.fieldwork.vehicle.FieldVehicleModule'));
  const manifest=fs.readFileSync(path.join(linked.projects[0].sourceDir,'src/main/AndroidManifest.xml'),'utf8');
  assert.match(manifest,/androidx.car.app.category.POI/);assert.match(manifest,/com.fieldwork.vehicle.FieldworkCarService/);
 }else{
  assert.equal(linked.pods[0].podName,'FieldVehicle');assert(linked.modules.some(m=>m.class==='FieldVehicleModule'));
 }
}
console.log('Verified Expo phone and CarPlay scenes, entitlements, Android Auto service registration and both native module registries.');
