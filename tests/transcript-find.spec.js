// @ts-check
// #834 - the by-name transcript lookup runs synchronously on the server's loop. A recursive walk of a real
// ~/.claude/projects (5,500 folders) held it for seconds at a time, and the close-out CLI's 5 s ran out.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createBasenameFinder } = require('../lib/transcript-find');

const ID = '11111111-1111-1111-1111-111111111111.jsonl';

function tree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-834-'));
  // what a real root holds: project folders, each with transcripts and a conversation's own subfolders
  for (const p of ['proj-a', 'proj-b']) fs.mkdirSync(path.join(root, p, 'conv', 'subagents'), { recursive: true });
  return root;
}

/** The real fs, counting what the finder asks of it. */
function counted() {
  const calls = { readdir: [] };
  return { calls, fs: { ...fs, existsSync: fs.existsSync, readdirSync: (d, o) => { calls.readdir.push(d); return fs.readdirSync(d, o); } } };
}

test('it finds the transcript of another project folder, listing the root and nothing below it', () => {
  const root = tree();
  fs.writeFileSync(path.join(root, 'proj-b', ID), '');
  const io = counted();
  expect(createBasenameFinder({ fs: io.fs })(root, ID)).toBe(path.join(root, 'proj-b', ID));
  expect(io.calls.readdir).toEqual([root]);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a miss is not searched again until its time is up, and then the new file is seen', () => {
  const root = tree();
  const io = counted();
  let t = 1000;
  const find = createBasenameFinder({ fs: io.fs, now: () => t, missTtlMs: 5000 });
  expect(find(root, ID)).toBe('');
  fs.writeFileSync(path.join(root, 'proj-a', ID), '');
  t += 4999;
  expect(find(root, ID)).toBe('');
  expect(io.calls.readdir).toHaveLength(1);
  t += 1;
  expect(find(root, ID)).toBe(path.join(root, 'proj-a', ID));
  fs.rmSync(root, { recursive: true, force: true });
});

test('one miss never answers for another name or another root; a missing root is a miss', () => {
  const root = tree();
  const other = tree();
  fs.writeFileSync(path.join(other, 'proj-a', ID), '');
  const find = createBasenameFinder({ now: () => 0 });
  expect(find(root, ID)).toBe('');
  const second = '22222222-2222-2222-2222-222222222222.jsonl';
  fs.writeFileSync(path.join(root, 'proj-b', second), '');
  expect(find(root, second), 'another name, same root, same tick').toBe(path.join(root, 'proj-b', second));
  expect(find(root, ''), 'no name').toBe('');
  expect(find(other, ID)).toBe(path.join(other, 'proj-a', ID));
  expect(find(path.join(root, 'nope'), ID)).toBe('');
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(other, { recursive: true, force: true });
});

test('a name that is a path finds nothing, though the file it points at exists', () => {
  const root = tree();
  fs.writeFileSync(path.join(root, 'proj-b', ID), '');
  expect(createBasenameFinder()(root, `../proj-b/${ID}`)).toBe('');
  fs.rmSync(root, { recursive: true, force: true });
});

test('the server\'s transcript io uses it', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  expect(src).toContain('findByBasename: (name) => findTranscriptByName(root, name),');
});
