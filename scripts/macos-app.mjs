import {buildMacLauncher} from './build-mac-launcher.mjs';
import {buildIconPng} from '../launcher/windows/icon.mjs';
import {appVersion} from '../src/app-version.mjs';

export const MAC_APP_NAME='鹰谷记录.app';
export const MAC_EXECUTABLE='InELN';
export const MAC_BUNDLE_ID='local.ineln.assistant';
const iconName=MAC_EXECUTABLE+'.icns';

// Each size in Apple's iconset has a 1x and a 2x representation. Entries
// with the same pixel dimensions still have distinct point sizes in Finder.
const iconTypes=[
  ['icp4',16],['ic11',32],['icp5',32],['ic12',64],['ic07',128],
  ['ic13',256],['ic08',256],['ic14',512],['ic09',512],['ic10',1024],
];
function iconChunk(type,data) {
  const header=Buffer.alloc(8);
  header.write(type,0,'ascii');
  header.writeUInt32BE(data.length+8,4);
  return Buffer.concat([header,data]);
}
export function buildIcns() {
  const images=new Map();
  const chunks=iconTypes.map(([type,size])=>{
    if(!images.has(size))images.set(size,buildIconPng(size));
    return iconChunk(type,images.get(size));
  });
  return iconChunk('icns',Buffer.concat(chunks));
}

export function infoPlist(version,{app=MAC_APP_NAME,bundle=MAC_BUNDLE_ID,executable=MAC_EXECUTABLE}={}) {
  const match=typeof version==='string'&&/^([1-9]\d?)\.(0|[1-9]\d?)\.(0|[1-9]\d?)(?:-beta\.([1-9]\d?))?$/.exec(version);
  if(!match||match[4]==='99')throw Error('Mac 应用版本号格式无效。');
  const [,major,minor,patch,beta]=match;
  const release=[major,minor,patch].join('.');
  // Finder requires a numeric build. Reserve the last build for the stable
  // release so that a beta upgrade increases the number without using a date.
  const build=[Number(major)*100+Number(minor),patch,beta??'99'].join('.');
  const name=app.slice(0,-4);
  const strings={
    CFBundleDevelopmentRegion:'zh-Hans',
    CFBundleDisplayName:name,CFBundleName:name,CFBundleIdentifier:bundle,
    CFBundleExecutable:executable,CFBundleIconFile:iconName,
    CFBundleInfoDictionaryVersion:'6.0',CFBundlePackageType:'APPL',
    CFBundleShortVersionString:release,CFBundleVersion:build,InELNVersion:version,
    LSMinimumSystemVersion:'13.5.0',
  };
  return Buffer.from([
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    ...Object.entries(strings).map(([key,value])=>'  <key>'+key+'</key><string>'+value+'</string>'),
    '  <key>LSUIElement</key><true/>',
    '</dict></plist>','',
  ].join('\n'));
}

// Archive names start at the .app. The outer packager contributes the
// application modules and both official runtimes under Contents/Resources.
export function buildMacAppEntries({version=appVersion,launcher=buildMacLauncher()}={}) {
  if(!Buffer.isBuffer(launcher)||launcher.length<48||launcher.readUInt32BE(0)!==0xcafebabe||
     launcher.readUInt32BE(4)!==2)throw Error('Mac 主入口必须是双架构的原生程序。');
  const prefix=MAC_APP_NAME+'/Contents/';
  return [
    {name:prefix+'Info.plist',data:infoPlist(version),mode:0o100644},
    {name:prefix+'MacOS/'+MAC_EXECUTABLE,data:launcher,mode:0o100755},
    {name:prefix+'Resources/'+iconName,data:buildIcns(),mode:0o100644},
  ];
}
