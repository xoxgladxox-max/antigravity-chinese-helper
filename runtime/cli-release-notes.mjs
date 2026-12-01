import { readFileSync } from 'node:fs';
import { CliCompatibilityError } from './cli-compatibility.mjs';
import { relocateStatusLiteralGroup } from './cli-panel-status-profiles.mjs';
import { pageAddress } from './native-strings.mjs';

let notes;
function releaseNotes() {
  if (!notes) {
    const {releases = {}, ...historical} = JSON.parse(readFileSync(new URL('./cli-release-notes.zh-CN.json', import.meta.url), 'utf8'));
    const sections = Object.entries(releases);
    const translations = new Map(Object.entries(historical));
    for (const [, section] of sections) {
      for (const [source, translated] of Object.entries(section.notes)) translations.set(source, translated);
    }
    notes = {sections, translations};
  }
  return notes;
}

export function localizeCliReleaseNoteLine(line, {markdown = false, missing} = {}) {
  if (markdown && line === '# Antigravity CLI Changelog') return '# Antigravity CLI 更新说明';
  if (markdown && line === 'The terminal-first surface to interact with Antigravity agents. Stay in your flow without context switching.') {
    return '在终端与 Antigravity 代理协作，无需切换工作环境。';
  }
  const bullet = (markdown ? /^(- )(.+?)(\r?)$/u : /^(· )(.+?)(\r?)$/u).exec(line);
  if (!bullet) return line;
  const translated = releaseNotes().translations.get(bullet[2]);
  if (typeof translated === 'string') return bullet[1] + translated + bullet[3];
  missing?.add(bullet[2]);
  return line;
}

// The official online Markdown adds one release section at a time above the
// embedded history. Compose known snapshots in the same order the releases
// were published so both an older cache and the current online file match.
export function cliChangelogDocuments(embedded) {
  const heading = /^## (\d+\.\d+\.\d+)$/m.exec(embedded);
  if (!heading) return [embedded];
  const documents = [embedded], intro = embedded.slice(0, heading.index);
  let version = heading[1], history = embedded.slice(heading.index);
  for (const [next, {after, notes}] of releaseNotes().sections) {
    if (after !== version) continue;
    const bullets = Object.keys(notes).map(source => '- ' + source).join('\n');
    history = `## ${next}\n\n${bullets}\n\n${history}`;
    version = next;
    documents.push(intro + history);
  }
  return documents;
}

// The standalone command prints bullets, while /changelog renders the source
// Markdown. Read the Go string's actual length from its embedded-data header.
function embeddedChangelog(binary, metadata) {
  const section = (segment, name) => metadata.segments.find(s => s.name === segment)?.sections.find(s => s.name === name);
  const text = section('__TEXT', '__rodata'), data = section('__DATA', '__data');
  if (!text || !data) return null;
  const rodata = binary.subarray(text.fileOffset, text.fileOffset + text.size);
  const title = '# Antigravity CLI Changelog\n';
  const offset = rodata.indexOf(title);
  if (offset < 0 || rodata.indexOf(title, offset + title.length) >= 0) return null;
  const pointer = Buffer.alloc(8);
  pointer.writeBigUInt64LE(BigInt(text.address + offset));
  const globals = binary.subarray(data.fileOffset, data.fileOffset + data.size);
  const header = globals.indexOf(pointer);
  if (header < 0 || header % 8 !== 0 || header + 16 > globals.length) return null;
  const length = Number(globals.readBigUInt64LE(header + 8));
  if (length <= title.length || length > rodata.length - offset) return null;
  return {fileOffset:text.fileOffset + offset, address:text.address + offset, length,
    headerFileOffset:data.fileOffset + header, original:rodata.toString('utf8', offset, offset + length)};
}

// The display copy can move this specific Go embed string to its read-only
// translation pool. Keep partial pages at both boundaries with their neighbors.
// A second static pointer or an instruction addressing the bytes we reuse
// would still consume the old location and precludes the move.
export function inspectCliChangelogStorage(binary, metadata) {
  const text = metadata.segments.find(s => s.name === '__TEXT');
  if (text?.protection !== 5 || text.maximumProtection !== 5) return null;
  const asset = embeddedChangelog(binary, metadata);
  if (!asset || !Buffer.from(asset.original).equals(binary.subarray(asset.fileOffset, asset.fileOffset + asset.length))) return null;
  const end = asset.address + asset.length;
  const codeAddress = Math.ceil(asset.address / 4096) * 4096;
  const codeEnd = Math.floor(end / 4096) * 4096;
  if (codeAddress >= codeEnd) return null;
  for (const segment of metadata.segments) {
    for (let p = segment.fileOffset; p + 8 <= segment.fileOffset + segment.fileSize; p += 8) {
      const value = binary.readUInt32LE(p + 4) * 0x100000000 + binary.readUInt32LE(p);
      if (value >= asset.address && value < end && p !== asset.headerFileOffset) return null;
    }
  }
  const firstPage = Math.floor(asset.address / 4096) * 4096;
  for (const section of text.sections.filter(s => ['__text', '__stubs', '__stub_helper'].includes(s.name))) {
    for (let off = 0; off + 4 <= section.size; off += 4) {
      const word = binary.readUInt32LE(section.fileOffset + off);
      if ((word & 0x1f000000) !== 0x10000000) continue;
      const pc = section.address + off;
      if (word >>> 31) {
        const address = pageAddress(word, pc);
        if (address >= firstPage && address < codeEnd) return null;
      } else {
        const immediate = ((word >>> 5) & 0x7ffff) * 4 + ((word >>> 29) & 3);
        const delta = (immediate << 11) >> 11;
        const address = pc + delta;
        if (address >= asset.address && address < codeEnd) return null;
      }
    }
  }
  return {...asset, codeAddress, codeFileOffset:asset.fileOffset + codeAddress - asset.address,
    capacity:codeEnd - codeAddress};
}

const model = 'google3/third_party/jetski/cli/model/model.ChangelogModel.Init.func1';
const sharedRenderer = 'google3/third_party/jetski/cli/model/model.renderChangelog';
const render = 'google3/third_party/jetski/cli/render/render.Markdown';
const cached = 'google3/third_party/jetski/cli/changelog/changelog.readCachedChangelog';

// Since 1.5.14 both initialization paths delegate Markdown rendering to the same function.
function markdownOwner(metadata) {
  return metadata.functions.has(sharedRenderer) ? sharedRenderer : model;
}

export function releaseNoteProfiles(metadata) {
  return [
    ...[[markdownOwner(metadata), 'Warning: Markdown rendering failed: '], [model, 'Error loading changelog: ']]
      .map(([name, text]) => ({
        name, allVariants:true, literals:[[0,-16,1,2,text]], verifiedCalls:[[8,'runtime.concatstring2']],
      })),
    ...[
      ['failed to get cache path and no fallback available: %w', 0x40, 0x78, 0x58],
      ['failed to read cache and no fallback available: %w. See online changelog at: %s', 0x108, 0x13c, 0x11c],
    ].map(([text, first, second, call]) => ({
      name:cached, literals:[[first, first + 8, 0, 1, text],[second, second + 8, 3, 4, text]], verifiedCalls:[[call,'fmt.errorf']],
    })),
  ].map(profile => ({...profile, optional:true, resolve:relocateStatusLiteralGroup}));
}

// The model calls Markdown with the changelog in X0/X1. The three zero
// arguments just before that call neither use nor need any lookup scratch
// registers. This site excludes arbitrary Markdown from user conversations.
export function collectCliReleaseNotes(binary, dictionary, metadata) {
  const owner = markdownOwner(metadata);
  const variants = metadata.functionVariants?.get(owner) ?? [metadata.functions.get(owner)].filter(Boolean);
  const markdown = metadata.functions.get(render);
  const original = embeddedChangelog(binary, metadata)?.original;
  if (!variants.length || !markdown || !original || metadata.ambiguousFunctions?.has(render)) {
    throw new CliCompatibilityError('CLI 更新说明或其 Markdown 显示入口未找到');
  }
  const sites = [];
  for (const fn of variants) {
    const before = sites.length;
    for (let i = 12; i + 4 <= fn.size; i += 4) {
      const pos = fn.fileOffset + i, call = binary.readUInt32LE(pos);
      if (call >>> 26 !== 0x25 || fn.rva + i + (call << 6 >> 6) * 4 !== markdown.rva) continue;
      if (binary.readUInt32LE(pos - 12) !== 0xaa1f03e6 || binary.readUInt32LE(pos - 8) !== 0xaa1f03e7 ||
          binary.readUInt32LE(pos - 4) !== 0xaa1f03e8) continue;
      sites.push({functionName:owner, rva:fn.rva + i - 4, fileOffset:pos - 4, word:0xaa1f03e8,
        pointerRegister:0, lengthRegister:1, contextFileOffset:pos - 12,
        originalContext:Buffer.from(binary.subarray(pos - 12, pos + 4))});
    }
    if (sites.length !== before + 1) throw new CliCompatibilityError('CLI 更新说明 Markdown 显示入口已变化');
  }

  const missing = new Set();
  const entries = cliChangelogDocuments(original).map(document => ({
    original:document,
    translated:document.split('\n').map(line => localizeCliReleaseNoteLine(line, {markdown:true, missing})).join('\n'),
    sourceLength:Buffer.byteLength(document),
  }));
  return {imageBase:metadata.imageBase, entries,
    sites, matchContent:true, missing:[...missing].map(original => ({original, functionName:owner}))};
}
