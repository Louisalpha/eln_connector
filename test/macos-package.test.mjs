import assert from 'node:assert/strict';
import {test} from 'node:test';
import {inflateRawSync} from 'node:zlib';
import {buildMacArchive,macFiles} from '../scripts/package-macos.mjs';
import {inspectZipBuffer,createZipBuffer,MAC_FOLDER} from '../scripts/release-zip.mjs';

test('Mac package is reproducible, includes the shared model and section code, and keeps UNIX launcher permissions',()=>{
  const zip=buildMacArchive();
  assert.ok(buildMacArchive().equals(zip));
  const entries=inspectZipBuffer(zip,{macOS:true});
  assert.deepEqual(entries.map(e=>e.name).sort(),macFiles.map(f=>MAC_FOLDER+'/'+f).sort());
  assert.ok(macFiles.includes('src/ai-transport.mjs') && macFiles.includes('src/record-sections.mjs'));
  assert.ok(macFiles.includes('launcher/keychain.js'));
  assert.doesNotMatch(macFiles.join(' '),/\.exe|\.bat|api\.txt|base_url|password|\.docx|\.log|\.har\b/i);
  let central=zip.readUInt32LE(zip.length-6);
  for (const e of entries) {
    const launcher=e.name.endsWith('.command');
    assert.equal(zip.readUInt16LE(central+4),0x0314);
    assert.equal(zip.readUInt16LE(central+40),launcher?0o100755:0o100644);
    if (launcher) {
      const body=inflateRawSync(zip.subarray(e.dataOffset,e.dataOffset+e.compressedSize)).toString('utf8');
      assert.match(body,/^#!\/bin\/zsh\n/);
      assert.doesNotMatch(body,/\r/);
      const corrupt=Buffer.from(zip);
      corrupt.writeUInt16LE(0o100644,central+40);
      assert.throws(()=>inspectZipBuffer(corrupt,{macOS:true}),/权限/);
    }
    central+=46+Buffer.byteLength(e.name);
  }
  assert.throws(()=>inspectZipBuffer(zip));
  assert.throws(()=>createZipBuffer([{name:MAC_FOLDER+'/../personal.txt',data:Buffer.of(0)}],{macOS:true}));
});
