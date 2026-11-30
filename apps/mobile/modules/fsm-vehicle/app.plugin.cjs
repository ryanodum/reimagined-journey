const {withInfoPlist,withEntitlementsPlist,createRunOncePlugin}=require('expo/config-plugins');
function withVehicle(config){
 config=withEntitlementsPlist(config,mod=>{mod.modResults['com.apple.developer.carplay-driving-task']=true;return mod;});
 return withInfoPlist(config,mod=>{
  const info=mod.modResults, manifest=info.UIApplicationSceneManifest??{},scenes=manifest.UISceneConfigurations??{};
  scenes.UIWindowSceneSessionRoleApplication??=[{UISceneConfigurationName:'Default Configuration',UISceneDelegateClassName:'EXExpoAppSceneDelegate'}];
  scenes.CPTemplateApplicationSceneSessionRoleApplication=[{UISceneClassName:'CPTemplateApplicationScene',UISceneConfigurationName:'Fieldwork CarPlay',UISceneDelegateClassName:'FieldworkCarScene'}];
  info.UIApplicationSceneManifest={...manifest,UIApplicationSupportsMultipleScenes:true,UISceneConfigurations:scenes};
  info.LSApplicationQueriesSchemes=[...new Set([...(info.LSApplicationQueriesSchemes??[]),'geo-navigation','tel'])];
  return mod;
 });
}
module.exports=createRunOncePlugin(withVehicle,'fieldwork-vehicle','1.0.0');
