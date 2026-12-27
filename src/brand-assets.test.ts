import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const projectRoot = path.resolve(__dirname, '..');

interface ArtifactRules {
  BRAND_ASSET_FILES: string[];
  TAURI_ICON_FILES: string[];
  findArtifactContractProblem(): string | null;
}

const dynamicImport = new Function('specifier', 'return import(specifier)') as (
  specifier: string,
) => Promise<ArtifactRules>;

async function loadArtifactRules(): Promise<ArtifactRules> {
  return dynamicImport(pathToFileURL(path.join(projectRoot, 'scripts', 'artifact-rules.mjs')).href);
}

function walkFiles(directory: string, relative = ''): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...walkFiles(path.join(directory, entry.name), rel));
    else files.push(rel);
  }
  return files.sort();
}

function pngDimensions(file: string): { width: number; height: number } {
  const buffer = fs.readFileSync(file);
  assert.equal(buffer.readUInt32BE(0), 0x89504e47, `${file} PNG signature`);
  assert.equal(buffer.toString('ascii', 12, 16), 'IHDR', `${file} IHDR`);
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function icoEntries(file: string): number[] {
  const buffer = fs.readFileSync(file);
  assert.equal(buffer.readUInt16LE(0), 0, 'ICO reserved');
  assert.equal(buffer.readUInt16LE(2), 1, 'ICO type');
  const count = buffer.readUInt16LE(4);
  const sizes: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const base = 6 + index * 16;
    const width = buffer[base] === 0 ? 256 : buffer[base];
    const height = buffer[base + 1] === 0 ? 256 : buffer[base + 1];
    assert.equal(width, height, 'ICO entries must be square');
    sizes.push(width);
    const bytes = buffer.readUInt32LE(base + 8);
    const offset = buffer.readUInt32LE(base + 12);
    assert.equal(offset + bytes <= buffer.length, true, 'ICO entry out of range');
    if (width === 256) {
      assert.equal(buffer.readUInt32BE(offset), 0x89504e47, '256 px ICO entry is PNG');
    } else {
      assert.equal(buffer.readUInt32LE(offset), 40, 'BMP ICO entry header');
    }
  }
  return sizes.sort((a, b) => a - b);
}

function sha256(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

test('brand assets match the exact approved public and Tauri icon allowlists', async () => {
  const rules = await loadArtifactRules();
  assert.equal(rules.findArtifactContractProblem(), null);

  const brandRoot = path.join(projectRoot, 'public', 'assets');
  const actualBrand = [
    ...walkFiles(path.join(brandRoot, 'brand')).map((file) => `brand/${file}`),
    ...walkFiles(path.join(brandRoot, 'fonts')).map((file) => `fonts/${file}`),
  ].sort();
  const expectedBrand = rules.BRAND_ASSET_FILES
    .map((file) => file.replace(/^assets\//, ''))
    .sort();
  assert.deepEqual(actualBrand, expectedBrand);

  const iconsRoot = path.join(projectRoot, 'src-tauri', 'icons');
  assert.deepEqual(walkFiles(iconsRoot), [...rules.TAURI_ICON_FILES].sort());
});

test('brand PNG exports keep the approved dimensions and formats', () => {
  const expected: Array<[string, number, number]> = [
    ['public/assets/brand/OABC-logo-light.png', 1680, 1320],
    ['public/assets/brand/OABC-logo-dark.png', 1680, 1320],
    ['public/assets/brand/OABC-app-icon.png', 512, 512],
    ['public/assets/brand/OABC-splash-light.png', 1280, 800],
    ['public/assets/brand/OABC-splash-dark.png', 1280, 800],
    ['docs/brand/github-social-preview.png', 1280, 640],
    ['src-tauri/icons/32x32.png', 32, 32],
    ['src-tauri/icons/128x128.png', 128, 128],
    ['src-tauri/icons/128x128@2x.png', 256, 256],
    ['src-tauri/icons/icon.png', 512, 512],
    ['src-tauri/icons/tray-16.png', 16, 16],
    ['src-tauri/icons/tray-24.png', 24, 24],
    ['src-tauri/icons/tray-32.png', 32, 32],
  ];
  for (const [file, width, height] of expected) {
    assert.deepEqual(
      pngDimensions(path.join(projectRoot, file)),
      { width, height },
      file,
    );
  }
});

test('Windows ICO carries the approved 16-256 px multi-size set', () => {
  assert.deepEqual(icoEntries(path.join(projectRoot, 'src-tauri', 'icons', 'icon.ico')), [
    16, 24, 32, 48, 64, 128, 256,
  ]);
});

test('logo SVGs use only the approved #FF5C16 accent and keep the kit geometry', () => {
  const files: Array<[string, number]> = [
    ['public/assets/brand/OABC-logo-light.svg', 2],
    ['public/assets/brand/OABC-logo-dark.svg', 2],
  ];
  for (const [file, accents] of files) {
    const source = fs.readFileSync(path.join(projectRoot, file), 'utf8');
    assert.equal(/14B8A6/i.test(source), false, `${file} still references teal`);
    assert.equal((source.match(/#FF5C16/g) ?? []).length, accents, `${file} accent count`);
    assert.match(source, /viewBox="0 0 (?:512 512|560 440)"/, `${file} viewBox`);
    assert.match(source, /#0A1628/, `${file} Deep Ink`);
  }
  const icon = fs.readFileSync(path.join(projectRoot, 'public/assets/brand/OABC-app-icon.svg'), 'utf8');
  assert.match(icon, /viewBox="0 0 51 51"/);
  assert.match(icon, /shape-rendering="crispEdges"/);
  assert.doesNotMatch(icon, /<script|href=|url\(/);
  const light = fs.readFileSync(path.join(projectRoot, 'public/assets/brand/OABC-logo-light.svg'), 'utf8');
  const dark = fs.readFileSync(path.join(projectRoot, 'public/assets/brand/OABC-logo-dark.svg'), 'utf8');
  assert.match(light, /fill="#FFFFFF"/);
  assert.match(dark, /fill="#0A1628"/);
});

test('splash and social preview use the approved themed backdrops', () => {
  const light = fs.readFileSync(path.join(projectRoot, 'public/assets/brand/OABC-splash-light.svg'), 'utf8');
  const dark = fs.readFileSync(path.join(projectRoot, 'public/assets/brand/OABC-splash-dark.svg'), 'utf8');
  const social = fs.readFileSync(path.join(projectRoot, 'docs/brand/github-social-preview.svg'), 'utf8');
  assert.match(light, /width="1280" height="800"/);
  assert.match(light, /fill="#F6F6F6"/);
  assert.match(dark, /width="1280" height="800"/);
  assert.match(dark, /fill="#0A1628"/);
  assert.match(social, /width="1280" height="640"/);
  assert.match(social, /fill="#0A1628"/);
  for (const source of [light, dark, social]) {
    assert.equal(/14B8A6/i.test(source), false);
    assert.match(source, /#FF5C16/);
  }
});

test('Chakra Petch font bytes and SIL OFL notice are unchanged and documented', () => {
  const fonts = path.join(projectRoot, 'public/assets/fonts');
  for (const [file, digest] of [
    ['ChakraPetch-Medium.ttf', 'd480f4f97405fac3600652e2e14fd0b14339031c0af4da11582994878f04d919'],
    ['ChakraPetch-SemiBold.ttf', '45264de3204ddbd5fb3e14a2402acd5c630d16650ae5fc221d2c52da46a6734b'],
    ['ChakraPetch-Bold.ttf', '65fbf76d95651697275e19db4d717c0e95a789ddd3476478b05292104db278a0'],
  ]) assert.equal(sha256(path.join(fonts, file)), digest, file);
  const license = fs.readFileSync(path.join(fonts, 'ChakraPetch-OFL.txt'), 'utf8');
  assert.match(license, /Copyright 2018 The Chakra Petch Project Authors/);
  const notice = fs.readFileSync(path.join(projectRoot, 'THIRD_PARTY_NOTICES.txt'), 'utf8').replaceAll('\r\n', '\n');
  assert.ok(notice.includes(license.replaceAll('\r\n', '\n').trim()), 'the notice carries the full licence text');
});

test('Space Grotesk font bytes and SIL OFL notice are unchanged and documented', () => {
  const font = path.join(projectRoot, 'public/assets/fonts/SpaceGrotesk-VariableFont_wght.ttf');
  const buffer = fs.readFileSync(font);
  assert.equal(buffer.readUInt32BE(0), 0x00010000, 'TrueType sfnt signature');
  assert.equal(sha256(font), 'acad6de1fc93436f5c0f1f4137751ef04f1aea3063e7036535970ffcfbd79f72');
  const license = fs.readFileSync(
    path.join(projectRoot, 'public/assets/fonts/SpaceGrotesk-OFL.txt'),
    'utf8',
  );
  assert.match(license, /SIL OPEN FONT LICENSE Version 1\.1 - 26 February 2007/);
  assert.match(license, /Copyright 2020 The Space Grotesk Project Authors/);

  const notice = fs.readFileSync(path.join(projectRoot, 'THIRD_PARTY_NOTICES.txt'), 'utf8');
  assert.match(notice, /Space Grotesk/);
  assert.match(notice, /SIL Open Font License 1\.1/);
  const guide = fs.readFileSync(path.join(projectRoot, 'docs/brand/OABC-design.md'), 'utf8');
  assert.match(guide, /\| OABC Orange \| `#FF5C16` \|/);
  assert.match(guide, /Space Grotesk \(Google Fonts, SIL Open Font License 1\.1\)/);
});

test('public favicon is derived from the approved OABC app icon and notices cover MPL-2.0 crates', () => {
  const favicon = path.join(projectRoot, 'public', 'favicon.ico');
  assert.deepEqual(icoEntries(favicon), [32]);
  assert.equal(sha256(favicon), '6bccde8b37f79e0ce1c6f8d5518e7d322acd2634fddfe9e940cbf9e9bb3ad314');
  assert.equal(
    sha256(path.join(projectRoot, 'public', 'assets', 'brand', 'OABC-app-icon.png')),
    'c2a91aef016e0d37e6384807c3f23948b4fe8187ee2572dc483f440b1041d470',
  );

  const guide = fs.readFileSync(path.join(projectRoot, 'docs', 'brand', 'OABC-design.md'), 'utf8');
  assert.match(guide, /not affiliated with, endorsed by, or sponsored by StablyAI/);
  assert.match(guide, /public\/favicon\.ico/);
  assert.match(guide, /under the MIT License/);
  const readme = fs.readFileSync(path.join(projectRoot, 'README.md'), 'utf8');
  assert.match(readme, /not affiliated with, endorsed by, or sponsored by StablyAI/);
  assert.match(readme, /OABC-app-icon\.png/);

  const notice = fs.readFileSync(path.join(projectRoot, 'THIRD_PARTY_NOTICES.txt'), 'utf8');
  for (const [name, version, repo] of [
    ['cssparser', '0.37.0', 'https://github.com/servo/rust-cssparser'],
    ['cssparser-macros', '0.7.1', 'https://github.com/servo/rust-cssparser'],
    ['dtoa-short', '0.3.5', 'https://github.com/upsuper/dtoa-short'],
    ['option-ext', '0.2.0', 'https://github.com/soc/option-ext'],
    ['selectors', '0.38.0', 'https://github.com/servo/stylo'],
  ]) {
    assert.match(notice, new RegExp(`${name} ${version.replaceAll('.', '\\.')} \\(MPL-2\\.0\\)`));
    assert.ok(notice.includes(repo), `${name} upstream repository`);
  }
  assert.match(notice, /Mozilla Public License,\s+v\. 2\.0/);
});
