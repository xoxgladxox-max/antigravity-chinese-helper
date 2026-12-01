import assert from 'node:assert/strict';
import test from 'node:test';
import { cliSiteReachesCodeSpace, partitionCliDisplaySites } from '../runtime/cli-code-space.mjs';
import { applyCliDisplayStrings } from '../runtime/cli-display.mjs';
import { cliChangelogDocuments, inspectCliChangelogStorage, localizeCliReleaseNoteLine } from '../runtime/cli-release-notes.mjs';
import { addressInstructions, pageAddress } from '../runtime/cli-localization.mjs';

test('larger CLI text drops only display sites that cannot reach the owned reservation', () => {
  const imageBase = 0x100000000;
  const early = {rva:15133832}, near = {rva:40000000};
  const space = {codeAddress:imageBase + 154199488, capacity:6720};
  const source = {imageBase, sites:[early, near], site:early};
  const result = partitionCliDisplaySites(source, space);
  assert.deepEqual(result.skippedSites, [early]);
  assert.deepEqual(result.plan.sites, [near]);
  assert.equal(result.plan.site, near);
  assert.equal(source.site, early);

  const sourceWithCall = {...near, callRva:near.rva + 8, targetAddress:imageBase + 220000000};
  assert.equal(cliSiteReachesCodeSpace(imageBase, sourceWithCall, space), false);
});

test('the distant ANSI entry replays its stack comparison and returns to the original conditional branch', () => {
  const imageBase = 0x100000000, codeAddress = imageBase + 0x9000220;
  const buffer = Buffer.alloc(1024);
  const prologue = [0xf9400b90, 0xd10143f1, 0xeb10023f];
  prologue.forEach((word, i) => buffer.writeUInt32LE(word, i * 4));
  const site = {rva:0x1030, fileOffset:0, word:prologue[0], pointerRegister:1, lengthRegister:2,
    wideEntry:Buffer.from(buffer.subarray(0,12))};
  const space = {codeAddress, capacity:512};
  const {plan, skippedSites} = partitionCliDisplaySites({imageBase, entries:[], sites:[site]}, space);
  assert.deepEqual(skippedSites, []);
  const placement = {...space, codeFileOffset:128, tableAddress:codeAddress + 4096};
  const target = (offset, pc) => pageAddress(buffer.readUInt32LE(offset), pc) + ((buffer.readUInt32LE(offset + 4) >>> 10) & 4095);
  const {codeSize} = applyCliDisplayStrings(buffer, plan, placement);
  const end = placement.codeFileOffset + codeSize;
  assert.equal(target(0, imageBase + site.rva), codeAddress);
  assert.equal(buffer.readUInt32LE(8), 0xd61f0120);
  assert.ok(buffer.subarray(end - 24, end - 12).equals(site.wideEntry));
  assert.equal(target(end - 12, codeAddress + codeSize - 12), imageBase + site.rva + 12);
  assert.equal(buffer.readUInt32LE(end - 4), 0xd61f0120);
  site.wideEntry.copy(buffer);
  buffer.writeUInt32LE(0, 8);
  assert.throws(() => applyCliDisplayStrings(buffer, plan, placement), /显示入口已变化/);
});

test('only exclusively owned, executable embedded changelog pages are available to the CLI display copy', () => {
  const imageBase = 0x100000000, buffer = Buffer.alloc(32768);
  const makeSection = (name, fileOffset, size) => ({name, fileOffset, size, address:imageBase + fileOffset});
  const code = makeSection('__text', 512, 128), rodata = makeSection('__rodata', 4096, 18000);
  const globals = makeSection('__data', 24576, 512);
  const textSegment = {name:'__TEXT', fileOffset:0, fileSize:24576, protection:5, maximumProtection:5, sections:[code,rodata]};
  const metadata = {segments:[textSegment,{name:'__DATA',fileOffset:24576,fileSize:8192,sections:[globals]}]};
  const offset = rodata.fileOffset + 19, address = imageBase + offset;
  const original = '# Antigravity CLI Changelog\n' + 'a'.repeat(15500);
  buffer.write(original,offset);
  buffer.writeBigUInt64LE(BigInt(address),globals.fileOffset);
  buffer.writeBigUInt64LE(BigInt(original.length),globals.fileOffset + 8);

  const storage = inspectCliChangelogStorage(buffer,metadata);
  assert.equal(storage.original,original);
  assert.equal(storage.codeFileOffset,8192);
  assert.equal(storage.capacity,8192);
  assert.equal(storage.headerFileOffset,globals.fileOffset);

  buffer.writeBigUInt64LE(BigInt(address + 5),globals.fileOffset + 16);
  assert.equal(inspectCliChangelogStorage(buffer,metadata),null);
  buffer.writeBigUInt64LE(0n,globals.fileOffset + 16);
  const [reference] = addressInstructions(2,storage.codeAddress,code.address);
  buffer.writeUInt32LE(reference,code.fileOffset);
  assert.equal(inspectCliChangelogStorage(buffer,metadata),null);
});

test('interactive changelog accepts both its embedded history and newer official release sections', () => {
  const intro = '# Antigravity CLI Changelog\n\n<!-- preserve this comment -->\n\n';
  const history = '## 1.5.19\n\n- An untranslated release note.\n';
  const embedded = intro + history;
  const documents = cliChangelogDocuments(embedded);
  assert.equal(documents[0], embedded);
  assert.ok(documents[1].startsWith(intro + '## 1.5.20\n\n- Added `agy conversations compact`'));
  assert.ok(documents[2].startsWith(intro + '## 1.5.21\n\n- Added mouse support to `/diff`'));
  assert.ok(documents.every(document => document.endsWith(history)));
  assert.deepEqual(cliChangelogDocuments(embedded.replace('1.5.19','9.0.0')), [intro + history.replace('1.5.19','9.0.0')]);

  const note = documents[2].split('\n').find(line => line.startsWith('- Added mouse support to `/diff`'));
  assert.match(localizeCliReleaseNoteLine(note,{markdown:true}), /^- `\/diff`.*鼠标操作/);
  assert.match(localizeCliReleaseNoteLine(note.replace(/^- /,'· ')), /^· `\/diff`.*鼠标操作/);
  assert.equal(localizeCliReleaseNoteLine('- An untranslated release note.',{markdown:true}), '- An untranslated release note.');
});
